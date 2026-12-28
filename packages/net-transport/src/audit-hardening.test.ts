import net from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  NetTransportError,
  createDirectProfile,
  createFetchTransport,
  createI2pOutproxyProfile,
  createNymMixFetchProfile,
  createNymSocksProfile,
  createOhttpProfile,
  createOnionProfile,
  createTorBrowserProfile,
  createTorSocksProfile,
  createTorTransportFactory,
  encodeBhttpResponse,
  encodeKeyConfigs,
  gatewayDecapsulate,
  httpConnect,
  isIdempotentJsonRpcBody,
  parseTargetUrl,
  parseTorConfig,
  requestOverTunnel,
  type FetchLike,
  type GatewayKey,
  type NetworkRef,
  type OhttpConfig,
  type OhttpHpke,
  type OhttpKeyConfig,
  type RelayPost,
  type RelayResponse,
} from './index.js';
import { MAX_CONNECT_HEAD } from './httpConnect.js';
import { FAKE_PUBLIC_KEY, counterRandom, fakeHpke } from './fakeHpke.testutil.js';

const NET: NetworkRef = { kind: 'evm', chainId: 11155111 };
const TARGET_URL = 'https://rpc.example.test/v1';
const RPC_BODY = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}';

const KEY_CONFIG: OhttpKeyConfig = {
  keyId: 7,
  kemId: 0x0020,
  publicKey: FAKE_PUBLIC_KEY,
  suites: [
    { kdfId: 0x0001, aeadId: 0x0001 },
    { kdfId: 0x0001, aeadId: 0x0003 },
  ],
};
const KEYS = encodeKeyConfigs([KEY_CONFIG]);

function baseOhttpConfig(overrides: Partial<OhttpConfig> = {}): OhttpConfig {
  return {
    id: 'ohttp',
    network: NET,
    relayUrl: 'https://relay.one.test/relay',
    gatewayOrigin: 'https://gw.two.test',
    keyConfig: KEYS,
    targetBase: 'https://rpc.example.test',
    hpke: fakeHpke(counterRandom(11)),
    experimentalAck: true,
    ...overrides,
  };
}

async function makeEncryptedResponse(
  msg: Uint8Array,
  innerBody = '{"jsonrpc":"2.0","id":1,"result":"0xaa36a7"}',
): Promise<RelayResponse> {
  const gwKeys: GatewayKey[] = [{ config: KEY_CONFIG, recipient: FAKE_PUBLIC_KEY }];
  const g = await gatewayDecapsulate(msg, gwKeys, fakeHpke(counterRandom(99)));
  const resp = await g.respond(
    encodeBhttpResponse(
      {
        status: 200,
        headers: [['content-type', 'application/json']],
        content: new TextEncoder().encode(innerBody),
      },
      64,
    ),
  );
  return { status: 200, contentType: 'message/ohttp-res', body: resp };
}

describe('net-transport audit hardening (Lane B)', () => {
  it('createI2pOutproxyProfile rejects trailing-dot .onion hosts with ONION_URL without contacting the proxy', async () => {
    const connectSpy = vi.spyOn(net, 'connect').mockImplementation(() => {
      throw new Error('proxy must not be contacted');
    });
    try {
      const profile = createI2pOutproxyProfile({
        id: 'i2p-outproxy',
        network: NET,
        proxyUrl: 'http://127.0.0.1:4444',
      });
      const transport = profile.transport('quote');
      for (const badUrl of [
        'https://example.onion./rpc',
        'https://example.onion../rpc',
        'https://EXAMPLE.ONION./rpc',
      ]) {
        await expect(transport.send(badUrl, RPC_BODY, { timeoutMs: 2_000, maxBytes: 4_096 })).rejects.toMatchObject({
          name: 'NetTransportError',
          code: 'ONION_URL',
        });
      }
      expect(connectSpy).not.toHaveBeenCalled();
    } finally {
      connectSpy.mockRestore();
    }
  });

  it('createOhttpProfile rejects invalid timeoutMs and maxBytes with INVALID_CONFIG and caps relay maxBytes safely', async () => {
    let seenMaxBytes: number | undefined;
    const relayPost = vi.fn<RelayPost>((_url, msg, opts) => {
      seenMaxBytes = opts.maxBytes;
      return makeEncryptedResponse(msg);
    });
    const transport = createOhttpProfile(baseOhttpConfig({ relayPost })).transport('quote');

    const invalidLimits: { timeoutMs: number; maxBytes: number }[] = [
      { timeoutMs: 0, maxBytes: 1024 },
      { timeoutMs: -5, maxBytes: 1024 },
      { timeoutMs: 1.5, maxBytes: 1024 },
      { timeoutMs: Number.NaN, maxBytes: 1024 },
      { timeoutMs: 2_147_483_648, maxBytes: 1024 },
      { timeoutMs: Number.POSITIVE_INFINITY, maxBytes: 1024 },
      { timeoutMs: 1000, maxBytes: 0 },
      { timeoutMs: 1000, maxBytes: -1 },
      { timeoutMs: 1000, maxBytes: 1.5 },
      { timeoutMs: 1000, maxBytes: Number.NaN },
      { timeoutMs: 1000, maxBytes: Number.MAX_SAFE_INTEGER + 1 },
    ];
    for (const limits of invalidLimits) {
      await expect(transport.send(TARGET_URL, RPC_BODY, limits)).rejects.toSatisfy(
        (err: unknown) => err instanceof NetTransportError && err.code === 'INVALID_CONFIG',
      );
    }
    expect(relayPost).not.toHaveBeenCalled();

    await expect(
      transport.send(TARGET_URL, RPC_BODY, { timeoutMs: 5_000, maxBytes: 1_000 }),
    ).resolves.toContain('0xaa36a7');
    expect(seenMaxBytes).toBe(5_096);

    await expect(
      transport.send(TARGET_URL, RPC_BODY, { timeoutMs: 5_000, maxBytes: Number.MAX_SAFE_INTEGER }),
    ).resolves.toContain('0xaa36a7');
    expect(seenMaxBytes).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('createOhttpProfile handles pre-aborted signals, aborts noncompliant relayPost without unhandled rejections, and cleans up listeners', async () => {
    const uncaught: unknown[] = [];
    const onUnhandled = (err: unknown): void => {
      uncaught.push(err);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // 1) Already aborted: never invokes relayPost.
      const relayUnused = vi.fn<RelayPost>(() => Promise.reject(new Error('should not run')));
      const preCtl = new AbortController();
      preCtl.abort(new Error('secret-reason'));
      await expect(
        createOhttpProfile(baseOhttpConfig({ relayPost: relayUnused }))
          .transport('quote')
          .send(TARGET_URL, RPC_BODY, { timeoutMs: 5_000, maxBytes: 4_096, signal: preCtl.signal }),
      ).rejects.toMatchObject({ name: 'AbortError', message: 'request aborted' });
      expect(relayUnused).not.toHaveBeenCalled();

      // 2) In-flight abort when relayPost ignores ctl.signal and rejects late.
      let relaySignal: AbortSignal | undefined;
      let rejectLate: ((err: Error) => void) | undefined;
      const hangPost = vi.fn<RelayPost>((_url, _msg, opts) => {
        relaySignal = opts.signal;
        return new Promise<RelayResponse>((_resolve, reject) => {
          rejectLate = reject;
        });
      });
      const ctlHang = new AbortController();
      const addHang = vi.spyOn(ctlHang.signal, 'addEventListener');
      const remHang = vi.spyOn(ctlHang.signal, 'removeEventListener');
      const started = Date.now();
      const pendingHang = createOhttpProfile(baseOhttpConfig({ relayPost: hangPost }))
        .transport('quote')
        .send(TARGET_URL, RPC_BODY, { timeoutMs: 60_000, maxBytes: 4_096, signal: ctlHang.signal });
      setTimeout(() => {
        ctlHang.abort();
      }, 15);
      await expect(pendingHang).rejects.toMatchObject({ name: 'AbortError', message: 'request aborted' });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(relaySignal?.aborted).toBe(true);
      expect(addHang).toHaveBeenCalledTimes(1);
      expect(remHang).toHaveBeenCalledTimes(1);

      rejectLate?.(new Error('late relay rejection'));
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });
      expect(uncaught).toHaveLength(0);

      // 3) Compliant relayPost rejecting after ctl.signal abort maps to AbortError (not RPC_FAILURE).
      const ctlCompliant = new AbortController();
      const compliantPost = vi.fn<RelayPost>(
        (_url, _msg, opts) =>
          new Promise<RelayResponse>((_resolve, reject) => {
            opts.signal.addEventListener(
              'abort',
              () => {
                reject(new Error('aborted by signal'));
              },
              { once: true },
            );
          }),
      );
      const pendingCompliant = createOhttpProfile(baseOhttpConfig({ relayPost: compliantPost }))
        .transport('quote')
        .send(TARGET_URL, RPC_BODY, { timeoutMs: 60_000, maxBytes: 4_096, signal: ctlCompliant.signal });
      setTimeout(() => {
        ctlCompliant.abort();
      }, 10);
      await expect(pendingCompliant).rejects.toMatchObject({ name: 'AbortError', message: 'request aborted' });

      // 4) Abort occurring in the same turn that relayPost resolves still rejects with AbortError.
      const ctlSameTurn = new AbortController();
      const sameTurnPost = vi.fn<RelayPost>((_url, msg) => {
        ctlSameTurn.abort();
        return makeEncryptedResponse(msg);
      });
      await expect(
        createOhttpProfile(baseOhttpConfig({ relayPost: sameTurnPost }))
          .transport('quote')
          .send(TARGET_URL, RPC_BODY, { timeoutMs: 5_000, maxBytes: 4_096, signal: ctlSameTurn.signal }),
      ).rejects.toMatchObject({ name: 'AbortError', message: 'request aborted' });

      // 5) Abort during encapsulateRequest stops before calling relayPost.
      const ctlEncap = new AbortController();
      const innerEncapHpke = fakeHpke(counterRandom(21));
      const abortOnSealHpke: OhttpHpke = {
        ...innerEncapHpke,
        sealRequest(args) {
          ctlEncap.abort();
          return innerEncapHpke.sealRequest(args);
        },
      };
      const postAfterEncap = vi.fn<RelayPost>(() => Promise.reject(new Error('should not run')));
      await expect(
        createOhttpProfile(baseOhttpConfig({ hpke: abortOnSealHpke, relayPost: postAfterEncap }))
          .transport('quote')
          .send(TARGET_URL, RPC_BODY, { timeoutMs: 5_000, maxBytes: 4_096, signal: ctlEncap.signal }),
      ).rejects.toMatchObject({ name: 'AbortError', message: 'request aborted' });
      expect(postAfterEncap).not.toHaveBeenCalled();

      // 6) Abort during decapsulateResponse still rejects with AbortError.
      const ctlDecap = new AbortController();
      const innerDecapHpke = fakeHpke(counterRandom(31));
      const abortOnOpenHpke: OhttpHpke = {
        ...innerDecapHpke,
        openResponse(args) {
          ctlDecap.abort();
          return innerDecapHpke.openResponse(args);
        },
      };
      const decapPost = vi.fn<RelayPost>((_url, msg) => makeEncryptedResponse(msg));
      await expect(
        createOhttpProfile(baseOhttpConfig({ hpke: abortOnOpenHpke, relayPost: decapPost }))
          .transport('quote')
          .send(TARGET_URL, RPC_BODY, { timeoutMs: 5_000, maxBytes: 4_096, signal: ctlDecap.signal }),
      ).rejects.toMatchObject({ name: 'AbortError', message: 'request aborted' });

      // 7) Normal completion with an AbortSignal cleans up its abort listener.
      const ctlOk = new AbortController();
      const addOk = vi.spyOn(ctlOk.signal, 'addEventListener');
      const remOk = vi.spyOn(ctlOk.signal, 'removeEventListener');
      const okPost = vi.fn<RelayPost>((_url, msg) => makeEncryptedResponse(msg));
      await expect(
        createOhttpProfile(baseOhttpConfig({ relayPost: okPost }))
          .transport('quote')
          .send(TARGET_URL, RPC_BODY, { timeoutMs: 5_000, maxBytes: 4_096, signal: ctlOk.signal }),
      ).resolves.toContain('0xaa36a7');
      expect(addOk).toHaveBeenCalledTimes(1);
      expect(remOk).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('isIdempotentJsonRpcBody rejects duplicate object keys at any depth while preserving valid RPC payloads', () => {
    // Duplicate "method" in both orderings and via unicode escape
    expect(
      isIdempotentJsonRpcBody(
        '{"jsonrpc":"2.0","id":1,"method":"eth_sendRawTransaction","method":"eth_blockNumber","params":["0x01"]}',
      ),
    ).toBe(false);
    expect(
      isIdempotentJsonRpcBody(
        '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","method":"eth_sendRawTransaction","params":["0x01"]}',
      ),
    ).toBe(false);
    expect(
      isIdempotentJsonRpcBody('{"jsonrpc":"2.0","id":1,"method":"eth_sendRawTransaction","\\u006dethod":"eth_blockNumber"}'),
    ).toBe(false);

    // Duplicate "jsonrpc", nested object keys, batch element duplicates, and duplicate __proto__
    expect(isIdempotentJsonRpcBody('{"jsonrpc":"2.0","jsonrpc":"2.0","id":1,"method":"eth_blockNumber"}')).toBe(false);
    expect(
      isIdempotentJsonRpcBody('{"jsonrpc":"2.0","id":1,"method":"eth_call","params":[{"to":"0x1","to":"0x2"}]}'),
    ).toBe(false);
    expect(
      isIdempotentJsonRpcBody('{"jsonrpc":"2.0","id":1,"method":{"a":1,"a":2}}'),
    ).toBe(false);
    expect(
      isIdempotentJsonRpcBody(
        '[{"jsonrpc":"2.0","id":1,"method":"eth_chainId"},{"jsonrpc":"2.0","id":2,"method":"eth_sendRawTransaction","method":"eth_blockNumber"}]',
      ),
    ).toBe(false);
    expect(
      isIdempotentJsonRpcBody('{"method":"eth_call","params":[{"__proto__":1,"__proto__":2}]}'),
    ).toBe(false);

    // Valid single calls, batches, sibling objects sharing keys, escapes, numbers, booleans, null, and __proto__ once
    expect(
      isIdempotentJsonRpcBody(' \t\r\n{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]} \n'),
    ).toBe(true);
    expect(
      isIdempotentJsonRpcBody(
        '[{"jsonrpc":"2.0","id":1,"method":"eth_chainId"},{"jsonrpc":"2.0","id":2,"method":"eth_getLogs","params":[{"topics":[]},{"topics":[]}]}]',
      ),
    ).toBe(true);
    expect(
      isIdempotentJsonRpcBody(
        '{"method":"eth_call","params":[{},{},true,false,null,0,-0,42,3.14,1e5,1E-2,2e+3,"a\\"b\\\\c\\/d\\b\\f\\n\\r\\t\\u0041"]}',
      ),
    ).toBe(true);
    expect(
      isIdempotentJsonRpcBody('{"method":"eth_call","params":[{"__proto__":{"polluted":1},"constructor":2,"toString":3}]}'),
    ).toBe(true);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(isIdempotentJsonRpcBody(new TextEncoder().encode('{"method":"eth_chainId"}'))).toBe(true);
    expect(isIdempotentJsonRpcBody(new TextEncoder().encode('{"method":"eth_chainId"}').buffer)).toBe(true);
    expect(isIdempotentJsonRpcBody(new DataView(new TextEncoder().encode('{"method":"eth_chainId"}').buffer))).toBe(true);

    // Non-object / non-string method / deep nesting / malformed RFC 8259 inputs
    const deepArray = `{"method":"eth_call","params":${'['.repeat(65)}${']'.repeat(65)}}`;
    const deepObject = `{"method":"eth_call","params":${'{"a":'.repeat(65)}1${'}'.repeat(65)}}`;
    for (const bad of [
      '',
      '   ',
      '[]',
      '{}',
      '123',
      '"eth_chainId"',
      '[123]',
      '[{"method":123}]',
      '[{"method":"eth_chainId"}',
      '[{"method":"eth_chainId"},]',
      '{"method":"eth_chainId",}',
      '{"method":"eth_chainId"} trailing',
      '{"method":"eth_chainId',
      '{"method":"eth_chain\\xId"}',
      '{"method":"eth_chain\\u00ZZ"}',
      '{"method":"eth_chain\\u00"}',
      '{"method":"eth_chain\\',
      '{"method":"eth_chain\nId"}',
      '{"method" "eth_chainId"}',
      '{"method":"eth_chainId" 1}',
      '{"method":"eth_chainId","params":[01]}',
      '{"method":"eth_chainId","params":[-]}',
      '{"method":"eth_chainId","params":[1.]}',
      '{"method":"eth_chainId","params":[1e]}',
      '{"method":"eth_chainId","params":[1e+]}',
      '{"method":"eth_chainId","params":[tru]}',
      '{"method":"eth_chainId","params":[+1]}',
      '{"method":"eth_chainId","params":[1',
      '{"method":"eth_chainId","params":',
      '\uFEFF{"method":"eth_chainId"}',
      deepArray,
      deepObject,
    ]) {
      expect(isIdempotentJsonRpcBody(bad), bad).toBe(false);
    }
    expect(isIdempotentJsonRpcBody(null)).toBe(false);
    expect(isIdempotentJsonRpcBody(undefined)).toBe(false);
    expect(isIdempotentJsonRpcBody(new FormData())).toBe(false);
  });

  it('N1: httpConnect bounds oversized single-chunk responses, validates timeoutMs, and forbids local DNS via lookup', async () => {
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, 2_147_483_648]) {
      await expect(
        httpConnect({ proxy: { host: '127.0.0.1', port: 4444, remoteDns: true }, host: 'example.test', port: 443, timeoutMs }),
      ).rejects.toMatchObject({ name: 'NetTransportError', code: 'INVALID_CONFIG' });
    }

    const serverSockets = new Set<net.Socket>();
    const oversized = net.createServer((sock) => {
      serverSockets.add(sock);
      sock.on('close', () => {
        serverSockets.delete(sock);
      });
      sock.on('error', () => undefined);
      sock.resume();
      sock.write(Buffer.alloc(MAX_CONNECT_HEAD + 1, 0x41));
    });
    await new Promise<void>((resolve) => {
      oversized.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });
    try {
      const port = (oversized.address() as net.AddressInfo).port;
      await expect(
        httpConnect({ proxy: { host: '127.0.0.1', port, remoteDns: true }, host: 'example.test', port: 443, timeoutMs: 2_000 }),
      ).rejects.toMatchObject({ name: 'NetTransportError', code: 'HTTP_PROXY' });
    } finally {
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((resolve) => {
        oversized.close(() => {
          resolve();
        });
      });
    }

    const fakeSock = new net.Socket();
    let capturedOpts: net.NetConnectOpts | undefined;
    const connectSpy = vi.spyOn(net, 'connect').mockImplementation(((opts: net.NetConnectOpts) => {
      capturedOpts = opts;
      queueMicrotask(() => {
        fakeSock.destroy(new Error('stop'));
      });
      return fakeSock;
    }) as typeof net.connect);
    try {
      await expect(
        httpConnect({ proxy: { host: 'proxy.invalid', port: 4444, remoteDns: true }, host: 'example.test', port: 443, timeoutMs: 500 }),
      ).rejects.toMatchObject({ name: 'NetTransportError', code: 'PROXY_CONNECT' });
      let lookupErr: unknown;
      if (capturedOpts !== undefined && 'lookup' in capturedOpts && typeof capturedOpts.lookup === 'function') {
        capturedOpts.lookup('proxy.invalid', {}, (err) => {
          lookupErr = err;
        });
      }
      expect(lookupErr).toBeInstanceOf(NetTransportError);
      expect(lookupErr).toMatchObject({ code: 'PROXY_LOCAL_DNS' });
    } finally {
      connectSpy.mockRestore();
      fakeSock.destroy();
    }
  });

  it('N2: non-I2P profiles and transports reject .i2p, .I2P, .i2p., and bare i2p hosts without network I/O', async () => {
    const i2pUrls = [
      'https://example.i2p/rpc',
      'https://EXAMPLE.I2P/rpc',
      'https://example.i2p./rpc',
      'https://example.b32.i2p/rpc',
      'https://i2p/rpc',
      'https://i2p./rpc',
    ];
    const fetchImpl = vi.fn<FetchLike>(() => Promise.reject(new Error('fetch must not be called')));
    const relayPost = vi.fn<RelayPost>(() => Promise.reject(new Error('relay must not be called')));
    const connectSpy = vi.spyOn(net, 'connect').mockImplementation(() => {
      throw new Error('proxy must not be contacted');
    });
    try {
      const fetchTransports = [
        createFetchTransport({ fetchImpl }),
        createDirectProfile({ id: 'direct', network: NET, fetchImpl }).transport('quote'),
        createTorBrowserProfile({ id: 'tor-browser', network: NET, fetchImpl }).transport('quote'),
        createNymMixFetchProfile({ id: 'nym-mixfetch', network: NET, mixFetch: fetchImpl, experimentalAck: true }).transport('quote'),
      ];
      const proxyTransports = [
        createTorSocksProfile({ id: 'tor-socks', network: NET, proxyUrl: 'socks5h://127.0.0.1:9050' }).transport('quote'),
        createTorSocksProfile({ id: 'tor-socks', network: NET, proxyUrl: 'socks5h://127.0.0.1:9050', allowOnion: true }).transport('quote'),
        createNymSocksProfile({ id: 'nym-socks5', network: NET, proxyUrl: 'socks5h://127.0.0.1:9050', experimentalAck: true }).transport('quote'),
      ];
      const onionTransport = createOnionProfile({ id: 'onion', network: NET, proxyUrl: 'socks5h://127.0.0.1:9050' }).transport('quote');
      const ohttpTransport = createOhttpProfile(baseOhttpConfig({ relayPost })).transport('quote');
      const torFactory = createTorTransportFactory(parseTorConfig({ enabled: true, proxyUrl: 'socks5h://127.0.0.1:9050' }));
      const torRpc = torFactory.rpcTransport('quote');
      const torFetch = torFactory.fetch('quote');

      for (const badUrl of i2pUrls) {
        for (const t of [...fetchTransports, ...proxyTransports, ohttpTransport, torRpc]) {
          await expect(t.send(badUrl, RPC_BODY, { timeoutMs: 2_000, maxBytes: 4_096 }), badUrl).rejects.toMatchObject({
            name: 'NetTransportError',
            code: 'URL_REJECTED',
          });
        }
        await expect(torFetch(badUrl), badUrl).rejects.toMatchObject({
          name: 'NetTransportError',
          code: 'URL_REJECTED',
        });
        await expect(onionTransport.send(badUrl, RPC_BODY, { timeoutMs: 2_000, maxBytes: 4_096 }), badUrl).rejects.toMatchObject({
          name: 'NetTransportError',
          code: 'ONION_URL',
        });
        expect(() => createOhttpProfile(baseOhttpConfig({ relayUrl: badUrl, relayPost })), badUrl).toThrow(
          expect.objectContaining({ name: 'NetTransportError', code: 'URL_REJECTED' }),
        );
        expect(() => createOhttpProfile(baseOhttpConfig({ targetBase: badUrl, relayPost })), badUrl).toThrow(
          expect.objectContaining({ name: 'NetTransportError', code: 'URL_REJECTED' }),
        );
      }

      expect(fetchImpl).not.toHaveBeenCalled();
      expect(relayPost).not.toHaveBeenCalled();
      expect(connectSpy).not.toHaveBeenCalled();

      // Clearnet hosts containing "i2p" as a non-TLD label remain allowed.
      const okFetch = vi.fn<FetchLike>(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          body: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode('{}'));
              c.close();
            },
          }),
        }),
      );
      await expect(
        createFetchTransport({ fetchImpl: okFetch }).send('https://i2p.example.test/rpc', RPC_BODY, { timeoutMs: 2_000, maxBytes: 4_096 }),
      ).resolves.toBe('{}');
      expect(okFetch).toHaveBeenCalledTimes(1);
    } finally {
      connectSpy.mockRestore();
    }
  });

  it('N4: rejects timeoutMs above 2_147_483_647 across profiles, torFactory.fetch, and requestOverTunnel', async () => {
    const tooLarge = 2_147_483_648;
    expect(() =>
      createTorSocksProfile({ id: 'tor-socks', network: NET, proxyUrl: 'socks5h://127.0.0.1:9050', connectTimeoutMs: tooLarge }),
    ).toThrow(expect.objectContaining({ name: 'NetTransportError', code: 'INVALID_CONFIG' }));
    expect(() =>
      createOnionProfile({ id: 'onion', network: NET, proxyUrl: 'socks5h://127.0.0.1:9050', connectTimeoutMs: tooLarge }),
    ).toThrow(expect.objectContaining({ name: 'NetTransportError', code: 'INVALID_CONFIG' }));
    expect(() =>
      createNymSocksProfile({
        id: 'nym-socks5',
        network: NET,
        proxyUrl: 'socks5h://127.0.0.1:9050',
        connectTimeoutMs: tooLarge,
        experimentalAck: true,
      }),
    ).toThrow(expect.objectContaining({ name: 'NetTransportError', code: 'INVALID_CONFIG' }));
    expect(() =>
      createI2pOutproxyProfile({ id: 'i2p-outproxy', network: NET, proxyUrl: 'http://127.0.0.1:4444', connectTimeoutMs: tooLarge }),
    ).toThrow(expect.objectContaining({ name: 'NetTransportError', code: 'INVALID_CONFIG' }));

    const torFactory = createTorTransportFactory(parseTorConfig({ enabled: true, proxyUrl: 'socks5h://127.0.0.1:9050' }));
    expect(() => torFactory.fetch('quote', { timeoutMs: tooLarge })).toThrow(
      expect.objectContaining({ name: 'NetTransportError', code: 'INVALID_CONFIG' }),
    );

    await expect(
      requestOverTunnel(
        parseTargetUrl(TARGET_URL),
        { method: 'GET', timeoutMs: tooLarge, maxBytes: 1_024 },
        () => Promise.reject(new Error('must not dial')),
      ),
    ).rejects.toMatchObject({ name: 'NetTransportError', code: 'INVALID_CONFIG' });
  });
});
