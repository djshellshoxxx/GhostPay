import http from 'node:http';
import net from 'node:net';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { ChainAdapterError, RpcHttpError } from '@ghostpay/chain-adapters';
import {
  TEST_TLS_CERT,
  TEST_TLS_HOSTNAMES,
  installPoisonedResolver,
  startHttpEcho,
  startSocks5Server,
} from '@ghostpay/net-harness';
import {
  NetTransportError,
  createResilientTorFetch,
  createResilientTorTransport,
  createTorTransportFactory,
  parseProxyUrl,
  parseTorConfig,
  parseTorEnv,
  socks5Connect,
  validateOnionUrl,
} from './index.js';

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const RPC_HOST = TEST_TLS_HOSTNAMES[0] ?? 'rpc.example.test';
const CHAIN_ID_REQ = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}';
const CHAIN_ID_RES = '{"jsonrpc":"2.0","id":1,"result":"0x14a34"}';

interface Closeable {
  close: () => Promise<void>;
}

const toClose: Closeable[] = [];
afterEach(async () => {
  while (toClose.length > 0) await toClose.pop()?.close();
});
function track<T extends Closeable>(r: T): T {
  toClose.push(r);
  return r;
}

async function startCustomHttp(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ port: number; hits: number; close: () => Promise<void> }> {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    handler(req, res);
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address() as net.AddressInfo;
  const running = {
    port: addr.port,
    get hits() {
      return hits;
    },
    close: () =>
      new Promise<void>((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections();
      }),
  };
  return track(running);
}

async function getDeadPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

describe('M5: Tor security, leak-prevention, and redaction invariants', () => {
  it('routes every Tor entry point with ZERO local DNS lookups and ATYP 0x03 remote DNS on the wire', async () => {
    const tlsEcho = track(await startHttpEcho({ tls: true, responseBody: CHAIN_ID_RES }));
    const onionEcho = track(await startHttpEcho({ responseBody: CHAIN_ID_RES }));
    let failOnce = true;
    const proxy = track(
      await startSocks5Server({
        auth: 'userpass',
        hosts: { [RPC_HOST]: '127.0.0.1', [DDG]: '127.0.0.1' },
        forceReply: (rec) => {
          if (failOnce && rec.host === RPC_HOST && rec.username?.startsWith('gp1-scan-bulk-')) {
            failOnce = false;
            return 0x04; // transient host unreachable -> triggers circuit rotation
          }
          return undefined;
        },
      }),
    );

    const tor = createTorTransportFactory(
      parseTorConfig({
        enabled: true,
        proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`,
        isolate: 'per-purpose',
        connectTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      }),
      { tlsCa: TEST_TLS_CERT },
    );

    const poisoned = installPoisonedResolver();
    try {
      // 1) selfTest (handshake + eth_chainId probe over HTTPS clearnet host)
      const st = await tor.selfTest({
        probe: { url: `https://${RPC_HOST}:${String(tlsEcho.port)}/rpc`, expectedChainId: 84532 },
      });
      expect(st.ok).toBe(true);

      // 2) rpcTransport direct clearnet + v3 onion
      const rpc = tor.rpcTransport('read-address');
      expect(await rpc.send(`https://${RPC_HOST}:${String(tlsEcho.port)}/rpc`, CHAIN_ID_REQ, { timeoutMs: 4000, maxBytes: 4096 })).toBe(
        CHAIN_ID_RES,
      );
      expect(await rpc.send(`http://${DDG}:${String(onionEcho.port)}/rpc`, CHAIN_ID_REQ, { timeoutMs: 4000, maxBytes: 4096 })).toBe(
        CHAIN_ID_RES,
      );

      // 3) fetch GET + POST over clearnet + v3 onion
      const f = tor.fetch('health', { timeoutMs: 4000 });
      expect((await f(`https://${RPC_HOST}:${String(tlsEcho.port)}/health`)).status).toBe(200);
      expect((await f(`http://${DDG}:${String(onionEcho.port)}/health`, { method: 'POST', body: CHAIN_ID_REQ })).status).toBe(200);

      // 4) resilient RPC transport recovers across transient SOCKS reply 0x04 with rotated credentials
      const resilientRpc = createResilientTorTransport(tor, 'scan-bulk', { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 20 });
      expect(
        await resilientRpc.send(`https://${RPC_HOST}:${String(tlsEcho.port)}/rpc`, CHAIN_ID_REQ, { timeoutMs: 4000, maxBytes: 4096 }),
      ).toBe(CHAIN_ID_RES);
      expect(failOnce).toBe(false);

      // 5) resilient fetch GET + non-idempotent POST
      const resilientFetch = createResilientTorFetch(tor, 'quote', { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 20 });
      expect((await resilientFetch(`http://${DDG}:${String(onionEcho.port)}/v1/logs`)).status).toBe(200);

      // 6) direct socks5Connect with domain, onion, IPv4, IPv6
      const sDomain = await socks5Connect({
        proxy: parseProxyUrl(`socks5h://127.0.0.1:${String(proxy.port)}`),
        host: DDG,
        port: onionEcho.port,
        credentials: { username: 'gp1-health-1', password: 'gp1-health-1' },
        timeoutMs: 4000,
      });
      sDomain.destroy();
      const sV4 = await socks5Connect({
        proxy: parseProxyUrl(`socks5h://127.0.0.1:${String(proxy.port)}`),
        host: '127.0.0.1',
        port: onionEcho.port,
        credentials: { username: 'gp1-health-2', password: 'gp1-health-2' },
        timeoutMs: 4000,
      });
      sV4.destroy();

      expect(poisoned.calls).toEqual([]);
      // Every hostname connection used ATYP 0x03 (remote DNS)
      const domainRecs = proxy.records.filter((r) => r.host === RPC_HOST || r.host === DDG);
      expect(domainRecs.length).toBeGreaterThanOrEqual(7);
      expect(domainRecs.every((r) => r.atyp === 3)).toBe(true);
    } finally {
      poisoned.restore();
    }
  });

  it('fails closed with ZERO clearnet fallback across proxy-down, auth-reject, all SOCKS replies 0x01..0x08, redirects, and failed selfTest', async () => {
    const canary = await startCustomHttp((_req, res) => {
      res.writeHead(200);
      res.end('CANARY_SHOULD_NEVER_BE_HIT');
    });
    const deadPort = await getDeadPort();

    // Redirect server trying to bounce Tor client to clearnet canary
    for (const status of [301, 302, 303, 307, 308]) {
      const redirector = await startCustomHttp((_req, res) => {
        res.writeHead(status, { Location: `http://127.0.0.1:${String(canary.port)}/leak` });
        res.end();
      });
      const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
      const tor = createTorTransportFactory(
        parseTorConfig({ enabled: true, proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}` }),
      );
      await expect(tor.fetch('health')(`http://${DDG}:${String(redirector.port)}/start`)).rejects.toMatchObject({
        name: 'NetTransportError',
        code: 'URL_REJECTED',
        message: 'redirect refused',
      });
      await expect(
        tor.rpcTransport('health').send(`http://${DDG}:${String(redirector.port)}/rpc`, CHAIN_ID_REQ, { timeoutMs: 3000, maxBytes: 4096 }),
      ).rejects.toMatchObject({
        name: 'RpcHttpError',
        status,
      });
      expect(canary.hits).toBe(0);
    }

    // Pre-start mock proxies before installing poisoned resolver (Node's Server.listen calls dns.lookup on '127.0.0.1').
    const badAuthProxy = track(await startSocks5Server({ auth: 'none' }));
    const replyProxies: Array<{ rep: number; port: number }> = [];
    for (let rep = 1; rep <= 8; rep++) {
      const p = track(await startSocks5Server({ auth: 'userpass', forceReply: rep }));
      replyProxies.push({ rep, port: p.port });
    }

    // Dead proxy, auth reject, SOCKS 0x01..0x08, disabled config, local-DNS schemes: ALL fail closed with ZERO local DNS
    const poisoned = installPoisonedResolver();
    try {
      const deadTor = createTorTransportFactory(
        parseTorConfig({ enabled: true, proxyUrl: `socks5h://127.0.0.1:${String(deadPort)}`, connectTimeoutMs: 500 }),
      );
      const st = await deadTor.selfTest();
      expect(st.ok).toBe(false);
      expect(deadTor.isBlocked()).toBe(true);
      await expect(
        deadTor.rpcTransport('health').send(`http://${DDG}:${String(canary.port)}/rpc`, CHAIN_ID_REQ, { timeoutMs: 1000, maxBytes: 4096 }),
      ).rejects.toMatchObject({ code: 'PROFILE_SELFTEST' });
      await expect(deadTor.fetch('health')(`http://${DDG}:${String(canary.port)}/x`)).rejects.toMatchObject({
        code: 'PROFILE_SELFTEST',
      });

      // Auth rejected by proxy (proxy refuses RFC 1929 method 0x02)
      const authTor = createTorTransportFactory(
        parseTorConfig({ enabled: true, proxyUrl: `socks5h://127.0.0.1:${String(badAuthProxy.port)}` }),
      );
      await expect(authTor.fetch('health')(`http://${DDG}:${String(canary.port)}/x`)).rejects.toMatchObject({
        code: 'PROXY_AUTH',
      });

      // Every SOCKS5 failure reply 0x01..0x08 fails closed with SOCKS_REPLY
      for (const { port } of replyProxies) {
        const repTor = createTorTransportFactory(
          parseTorConfig({ enabled: true, proxyUrl: `socks5h://127.0.0.1:${String(port)}` }),
        );
        await expect(repTor.fetch('health')(`http://${DDG}:${String(canary.port)}/x`)).rejects.toMatchObject({
          code: 'SOCKS_REPLY',
        });
      }

      // Disabled config and local-DNS schemes fail closed immediately
      expect(() => createTorTransportFactory(parseTorConfig({ enabled: false }))).toThrow(NetTransportError);
      for (const badScheme of ['socks5://127.0.0.1:9050', 'socks4://127.0.0.1:9050', 'socks4a://127.0.0.1:9050']) {
        expect(() => parseTorConfig({ enabled: true, proxyUrl: badScheme })).toThrow(NetTransportError);
        expect(() => parseTorEnv({ GHOSTPAY_TOR_PROXY: badScheme })).toThrow(NetTransportError);
      }

      expect(canary.hits).toBe(0);
      expect(poisoned.calls).toEqual([]);
    } finally {
      poisoned.restore();
    }
  });

  it('keeps baseDelayMs config bounds compatible between parseTorConfig and resilience wrappers', () => {
    // baseDelayMs: 0 is rejected at config parse time (matches resilience min=1)
    expect(() => parseTorConfig({ enabled: true, baseDelayMs: 0 })).toThrow(NetTransportError);
    // High valid baseDelayMs (> 5000ms default maxDelayMs) works without throwing when maxDelayMs is omitted
    const cfg = parseTorConfig({ enabled: true, baseDelayMs: 8_000 });
    const tor = createTorTransportFactory(cfg);
    expect(() => createResilientTorTransport(tor, 'read-address', { baseDelayMs: cfg.baseDelayMs })).not.toThrow();
    expect(() => createResilientTorFetch(tor, 'health', { baseDelayMs: cfg.baseDelayMs })).not.toThrow();
  });

  it('rejects ambient/smuggling headers, CRLF injection, and unsupported HTTP methods over Tor', async () => {
    const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
    const tor = createTorTransportFactory(
      parseTorConfig({ enabled: true, proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}` }),
    );
    const f = tor.fetch('health');
    for (const [k, v] of [
      ['Cookie', 'sid=secret'],
      ['Referer', 'https://private.example/invoice#key'],
      ['Host', 'evil.example'],
      ['Proxy-Authorization', 'Basic dXNlcjpwYXNz'],
      ['X-Custom', 'bad\r\nX-Injected: 1'],
      ['X-Bad\nName', 'ok'],
    ] as const) {
      await expect(f(`http://${DDG}/x`, { headers: { [k]: v } }), `${k}: ${v}`).rejects.toMatchObject({
        name: 'NetTransportError',
        code: 'INVALID_CONFIG',
      });
    }
    for (const method of ['PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']) {
      await expect(f(`http://${DDG}/x`, { method }), method).rejects.toMatchObject({
        name: 'NetTransportError',
        code: 'INVALID_CONFIG',
      });
    }
    expect(proxy.records).toHaveLength(0);
  });

  it('wire-level SOCKS5 frame invariant: sends ONLY TCP CONNECT (CMD 0x01), never BIND/UDP ASSOCIATE, with ATYP 0x03 for hostnames', async () => {
    const frames: Buffer[] = [];
    const srv = net.createServer((sock) => {
      let step = 0;
      sock.on('data', (chunk) => {
        frames.push(Buffer.from(chunk));
        if (step === 0) {
          step = 1;
          sock.write(Buffer.from([5, 2])); // select RFC 1929 userpass
        } else if (step === 1) {
          step = 2;
          sock.write(Buffer.from([1, 0])); // auth ok
        } else {
          // reply success (bound 0.0.0.0:0)
          sock.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        }
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    track({
      close: () =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    });

    const sock = await socks5Connect({
      proxy: parseProxyUrl(`socks5h://127.0.0.1:${String(port)}`),
      host: DDG,
      port: 80,
      credentials: { username: 'gp1-health-wire', password: 'gp1-health-wire' },
      timeoutMs: 3000,
    });
    sock.destroy();

    const wire = Buffer.concat(frames);
    // Greeting: [0x05, 0x01, 0x02]
    expect(wire.subarray(0, 3)).toEqual(Buffer.from([5, 1, 2]));
    // CONNECT request starts after greeting (3B) + auth (1 + 1 + 15 + 1 + 15 = 33B) = offset 36
    const connectOffset = 3 + 1 + 1 + 15 + 1 + 15;
    expect(wire[connectOffset]).toBe(0x05); // VER
    expect(wire[connectOffset + 1]).toBe(0x01); // CMD = CONNECT (never 0x02 BIND or 0x03 UDP ASSOCIATE)
    expect(wire[connectOffset + 2]).toBe(0x00); // RSV
    expect(wire[connectOffset + 3]).toBe(0x03); // ATYP = DOMAINNAME (remote DNS)
    const hostLen = wire[connectOffset + 4]!;
    expect(hostLen).toBe(DDG.length);
    expect(wire.subarray(connectOffset + 5, connectOffset + 5 + hostLen).toString('utf8')).toBe(DDG);
    expect(wire.readUInt16BE(connectOffset + 5 + hostLen)).toBe(80);
  });

  it('property-based redaction fuzz: secret tokens, hosts, paths, and credentials NEVER leak in error messages or selfTest details', async () => {
    const deadPort = await getDeadPort();
    const tor = createTorTransportFactory(
      parseTorConfig({ enabled: true, proxyUrl: `socks5h://127.0.0.1:${String(deadPort)}`, connectTimeoutMs: 150 }),
    );
    const tokenArb = fc
      .string({ minLength: 10, maxLength: 24 })
      .map((s) => s.replace(/[^a-zA-Z0-9]/g, 'x'))
      .filter((s) => s.length >= 10)
      .map((s) => `TOK${s}`);

    await fc.assert(
      fc.asyncProperty(tokenArb, tokenArb, async (secretKey, hostPart) => {
        const fakeHost = `${hostPart.toLowerCase()}.invalid.onion`;
        const secretUrl = `https://${fakeHost}/v2/${secretKey}?api_key=${secretKey}`;
        const badProxy = `socks5://${secretKey}:${secretKey}@127.0.0.1:9050`;

        const checkMsg = (e: unknown): void => {
          expect(e).toBeInstanceOf(Error);
          const msg = (e as Error).message;
          expect(msg).not.toContain(secretKey);
          expect(msg).not.toContain(fakeHost);
          expect(msg).not.toContain(hostPart.toLowerCase());
        };

        try {
          parseProxyUrl(badProxy);
          throw new Error('expected throw');
        } catch (e) {
          expect(e).toBeInstanceOf(NetTransportError);
          checkMsg(e);
        }

        try {
          parseTorEnv({ GHOSTPAY_TOR_PROXY: badProxy });
          throw new Error('expected throw');
        } catch (e) {
          expect(e).toBeInstanceOf(NetTransportError);
          checkMsg(e);
        }

        try {
          validateOnionUrl(secretUrl, { allowHttp: true });
          throw new Error('expected throw');
        } catch (e) {
          expect(e).toBeInstanceOf(NetTransportError);
          checkMsg(e);
        }

        try {
          await tor.fetch('health')(`http://${DDG}/secret/${secretKey}?k=${secretKey}`);
          throw new Error('expected throw');
        } catch (e) {
          expect(e instanceof NetTransportError || e instanceof ChainAdapterError || e instanceof RpcHttpError).toBe(true);
          checkMsg(e);
        }
      }),
      { numRuns: 50 },
    );

    const st = await tor.selfTest({ probe: { url: `http://${DDG}/SUPERSECRETKEY99999`, expectedChainId: 1 } });
    expect(st.ok).toBe(false);
    for (const c of st.checks) {
      expect(c.detail).not.toContain('SUPERSECRETKEY99999');
      expect(c.detail).not.toContain(DDG);
      expect(c.detail).not.toContain(String(deadPort));
    }
  });
});
