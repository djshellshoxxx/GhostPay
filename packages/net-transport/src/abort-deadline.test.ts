import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChainAdapterError } from '@ghostpay/chain-adapters';
import {
  NetTransportError,
  createOhttpProfile,
  createTorTransportFactory,
  encodeKeyConfigs,
  httpConnect,
  parseProxyUrl,
  parseTargetUrl,
  parseTorConfig,
  requestOverTunnel,
  socks5Connect,
  type NetworkRef,
  type OhttpKeyConfig,
} from './index.js';
import { FAKE_PUBLIC_KEY, counterRandom, fakeHpke } from './fakeHpke.testutil.js';

const NET: NetworkRef = { kind: 'evm', chainId: 11155111 };
const KEY_CONFIG: OhttpKeyConfig = {
  keyId: 7,
  kemId: 0x0020,
  publicKey: FAKE_PUBLIC_KEY,
  suites: [{ kdfId: 0x0001, aeadId: 0x0001 }],
};
const KEYS = encodeKeyConfigs([KEY_CONFIG]);

const servers: net.Server[] = [];

async function startSilentProxy(): Promise<{ port: number; sockets: net.Socket[] }> {
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => {
    sockets.push(s);
    s.on('error', () => undefined);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;
  return { port: addr.port, sockets };
}

afterEach(async () => {
  vi.useRealTimers();
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe('net-transport AbortSignal and deadline propagation', () => {
  it('aborts socks5Connect immediately before dial and during a silent handshake', async () => {
    const { port, sockets } = await startSilentProxy();
    const proxy = parseProxyUrl(`socks5h://127.0.0.1:${String(port)}`);

    const pre = new AbortController();
    pre.abort();
    const preErr = await socks5Connect({ proxy, host: 'rpc.example.test', port: 443, timeoutMs: 30_000, signal: pre.signal }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(preErr).toBeInstanceOf(NetTransportError);
    expect((preErr as NetTransportError).code).toBe('PROXY_CONNECT');

    const ac = new AbortController();
    const pending = socks5Connect({ proxy, host: 'rpc.example.test', port: 443, timeoutMs: 30_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    const err = await pending.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(NetTransportError);
    expect((err as NetTransportError).code).toBe('PROXY_CONNECT');
    for (const s of sockets) s.destroy();
  });

  it('aborts httpConnect promptly during a silent CONNECT handshake', async () => {
    const { port, sockets } = await startSilentProxy();
    const ac = new AbortController();
    const pending = httpConnect({ proxy: { host: '127.0.0.1', port, remoteDns: true }, host: 'rpc.example.test', port: 443, timeoutMs: 30_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    const err = await pending.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(NetTransportError);
    expect((err as NetTransportError).code).toBe('PROXY_CONNECT');
    for (const s of sockets) s.destroy();
  });

  it('forwards AbortSignal into requestOverTunnel open() on caller abort and timeout', async () => {
    let abortSignal: AbortSignal | undefined;
    const ac = new AbortController();
    const pendingAbort = requestOverTunnel(
      parseTargetUrl('https://rpc.example.test/v1'),
      { method: 'POST', timeoutMs: 30_000, maxBytes: 1024, body: '{}', signal: ac.signal },
      (_host, _port, _timeoutMs, signal) => {
        abortSignal = signal;
        return new Promise<net.Socket>(() => undefined);
      },
    );
    ac.abort();
    await expect(pendingAbort).rejects.toMatchObject({ name: 'AbortError' });
    expect(abortSignal?.aborted).toBe(true);

    vi.useFakeTimers();
    let timeoutSignal: AbortSignal | undefined;
    const pendingTimeout = requestOverTunnel(
      parseTargetUrl('https://rpc.example.test/v1'),
      { method: 'POST', timeoutMs: 25, maxBytes: 1024, body: '{}' },
      (_host, _port, _timeoutMs, signal) => {
        timeoutSignal = signal;
        return new Promise<net.Socket>(() => undefined);
      },
    );
    const check = expect(pendingTimeout).rejects.toBeInstanceOf(ChainAdapterError);
    await vi.advanceTimersByTimeAsync(25);
    await check;
    expect(timeoutSignal?.aborted).toBe(true);
  });

  it('aborts torFactory selfTest socks5Probe promptly when signal fires', async () => {
    const { port, sockets } = await startSilentProxy();
    const factory = createTorTransportFactory(
      parseTorConfig({ enabled: true, proxyUrl: `socks5h://127.0.0.1:${String(port)}`, connectTimeoutMs: 30_000 }),
    );
    const ac = new AbortController();
    const pending = factory.selfTest({ signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    const res = await pending;
    expect(res.ok).toBe(false);
    expect(res.checks[0]?.detail).toBe('aborted');
    for (const s of sockets) s.destroy();
  });

  it('times out createOhttpProfile when relayPost ignores AbortSignal', async () => {
    vi.useFakeTimers();
    let seenSignal: AbortSignal | undefined;
    const transport = createOhttpProfile({
      id: 'ohttp',
      network: NET,
      relayUrl: 'https://relay.one.test/relay',
      gatewayOrigin: 'https://gw.two.test',
      keyConfig: KEYS,
      targetBase: 'https://rpc.example.test',
      hpke: fakeHpke(counterRandom(19)),
      experimentalAck: true,
      relayPost: (_url, _body, opts) => {
        seenSignal = opts.signal;
        return new Promise(() => undefined);
      },
    }).transport('quote');

    const pending = transport.send('https://rpc.example.test/v1', '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', {
      timeoutMs: 25,
      maxBytes: 4096,
    });
    const check = expect(pending).rejects.toMatchObject({ code: 'RPC_FAILURE' });
    await vi.advanceTimersByTimeAsync(25);
    await check;
    expect(seenSignal?.aborted).toBe(true);
  });
});
