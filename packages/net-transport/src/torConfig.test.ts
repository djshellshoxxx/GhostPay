import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { installPoisonedResolver, startHttpEcho, startSocks5Server, type Running } from '@ghostpay/net-harness';
import {
  DEFAULT_TOR_CONFIG,
  NetTransportError,
  createTorSocksProfile,
  parseTorConfig,
  parseTorEnv,
  socks5Connect,
  type NetworkRef,
} from './index.js';

const NET: NetworkRef = { kind: 'evm', chainId: 84532 };
const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const JSON_BODY = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}';
const CHAIN_ID_RESPONSE = '{"jsonrpc":"2.0","id":1,"result":"0x14a34"}';

const toClose: Running[] = [];
afterEach(async () => {
  while (toClose.length > 0) await toClose.pop()?.close();
});
function track<T extends Running>(r: T): T {
  toClose.push(r);
  return r;
}

describe('M1: Tor configuration schema and environment parser', () => {
  it('defaults to disabled direct mode with safe Tor defaults ready when enabled', () => {
    expect(DEFAULT_TOR_CONFIG).toEqual({
      enabled: false,
      strict: false,
      proxyUrl: 'socks5h://127.0.0.1:9050',
      isolate: 'per-purpose',
      connectTimeoutMs: 30_000,
      requestTimeoutMs: 45_000,
      retries: 3,
      baseDelayMs: 500,
      allowOnion: true,
      allowNonLoopbackProxy: false,
    });
    expect(parseTorConfig(undefined)).toEqual(DEFAULT_TOR_CONFIG);
    expect(parseTorConfig({})).toEqual(DEFAULT_TOR_CONFIG);
  });

  it('defaults strict to true when enabled is true (fail-closed)', () => {
    const cfg = parseTorConfig({ enabled: true });
    expect(cfg.enabled).toBe(true);
    expect(cfg.strict).toBe(true);
    expect(cfg.proxyUrl).toBe('socks5h://127.0.0.1:9050');
    expect(cfg.isolate).toBe('per-purpose');
  });

  it('parses GHOSTPAY_TOR_* environment variables strictly', () => {
    expect(parseTorEnv({})).toEqual(DEFAULT_TOR_CONFIG);
    const enabled = parseTorEnv({
      GHOSTPAY_TOR_ENABLED: '1',
      GHOSTPAY_TOR_PROXY: 'socks5h://127.0.0.1:9150',
      GHOSTPAY_TOR_ISOLATE: 'per-request',
      GHOSTPAY_TOR_CONNECT_TIMEOUT_MS: '20000',
      GHOSTPAY_TOR_REQUEST_TIMEOUT_MS: '60000',
      GHOSTPAY_TOR_RETRIES: '4',
      GHOSTPAY_TOR_BASE_DELAY_MS: '750',
      GHOSTPAY_TOR_ALLOW_ONION: '1',
    });
    expect(enabled).toEqual({
      enabled: true,
      strict: true,
      proxyUrl: 'socks5h://127.0.0.1:9150',
      isolate: 'per-request',
      connectTimeoutMs: 20_000,
      requestTimeoutMs: 60_000,
      retries: 4,
      baseDelayMs: 750,
      allowOnion: true,
      allowNonLoopbackProxy: false,
    });
  });

  it('enables Tor when GHOSTPAY_TOR_PROXY is provided and GHOSTPAY_TOR_ENABLED is omitted', () => {
    const cfg = parseTorEnv({ GHOSTPAY_TOR_PROXY: 'socks5h://127.0.0.1:9150' });
    expect(cfg.enabled).toBe(true);
    expect(cfg.strict).toBe(true);
    expect(cfg.proxyUrl).toBe('socks5h://127.0.0.1:9150');
  });

  it('rejects local-DNS proxy schemes with PROXY_LOCAL_DNS without echoing URLs', () => {
    for (const bad of ['socks5://127.0.0.1:9050', 'socks4://127.0.0.1:9050', 'socks4a://127.0.0.1:9050']) {
      try {
        parseTorConfig({ enabled: true, proxyUrl: bad });
        throw new Error('expected throw');
      } catch (e) {
        expect(e).toBeInstanceOf(NetTransportError);
        expect((e as NetTransportError).code).toBe('PROXY_LOCAL_DNS');
        expect((e as Error).message).not.toContain('9050');
        expect((e as Error).message).not.toContain('127.0.0.1');
      }
      expect(() => parseTorEnv({ GHOSTPAY_TOR_PROXY: bad })).toThrow(NetTransportError);
    }
  });

  it('rejects contradictory strict=true with enabled=false and non-loopback proxies without opt-in', () => {
    expect(() => parseTorConfig({ enabled: false, strict: true })).toThrow(NetTransportError);
    expect(() => parseTorEnv({ GHOSTPAY_TOR_ENABLED: '0', GHOSTPAY_TOR_STRICT: '1' })).toThrow(NetTransportError);
    expect(() => parseTorConfig({ enabled: true, proxyUrl: 'socks5h://10.0.0.2:9050' })).toThrow(NetTransportError);
    const nonLoop = parseTorConfig({ enabled: true, proxyUrl: 'socks5h://10.0.0.2:9050', allowNonLoopbackProxy: true });
    expect(nonLoop.allowNonLoopbackProxy).toBe(true);
    const nonLoopEnv = parseTorEnv({ GHOSTPAY_TOR_PROXY: 'socks5h://10.0.0.2:9050', GHOSTPAY_TOR_ALLOW_NON_LOOPBACK_PROXY: '1' });
    expect(nonLoopEnv.allowNonLoopbackProxy).toBe(true);
  });

  it('rejects unknown keys, invalid types, and out-of-range timeouts or retries', () => {
    expect(() => parseTorConfig({ unknownField: true })).toThrow(NetTransportError);
    expect(() => parseTorConfig('bad')).toThrow(NetTransportError);
    expect(() => parseTorConfig({ enabled: true, connectTimeoutMs: 0 })).toThrow(NetTransportError);
    expect(() => parseTorConfig({ enabled: true, requestTimeoutMs: 999_999_999 })).toThrow(NetTransportError);
    expect(() => parseTorConfig({ enabled: true, retries: 99 })).toThrow(NetTransportError);
    expect(() => parseTorConfig({ enabled: true, isolate: 'bogus' })).toThrow(NetTransportError);
    expect(() => parseTorEnv({ GHOSTPAY_TOR_ENABLED: 'maybe' })).toThrow(NetTransportError);
    expect(() => parseTorEnv({ GHOSTPAY_TOR_ENABLED: '1', GHOSTPAY_TOR_RETRIES: '-1' })).toThrow(NetTransportError);
    expect(() => parseTorEnv({ GHOSTPAY_TOR_PROXY: '   ' })).toThrow(NetTransportError);
    expect(parseTorEnv({ GHOSTPAY_TOR_PROXY: '' }).enabled).toBe(false);
  });
});

describe('M1: SOCKS5h, SocketReader, and Host header hardening', () => {
  it('caps buffered handshake bytes from a misbehaving proxy without OOM', async () => {
    const flooder = net.createServer((sock) => {
      sock.once('data', () => {
        // Flood > 4096 bytes in a single chunk with a valid SOCKS5 header prefix so SocketReader's cap trips first
        const flood = Buffer.alloc(8192, 0x00);
        flood[0] = 0x05;
        flood[1] = 0x00;
        sock.write(flood);
      });
    });
    await new Promise<void>((resolve) => flooder.listen(0, '127.0.0.1', () => resolve()));
    const port = (flooder.address() as net.AddressInfo).port;
    toClose.push({
      host: '127.0.0.1',
      port,
      close: () => new Promise<void>((r) => { flooder.close(() => r()); }),
    });
    await expect(
      socks5Connect({ proxy: { host: '127.0.0.1', port, remoteDns: true }, host: 'rpc.example.test', port: 443, timeoutMs: 2000 }),
    ).rejects.toMatchObject({ name: 'NetTransportError', code: 'SOCKS_REPLY', message: 'proxy handshake exceeded size limit' });
  });

  it('allows valid v3 .onion http and https destinations on tor-socks when allowOnion is true', async () => {
    const echo = track(await startHttpEcho({ responseBody: CHAIN_ID_RESPONSE }));
    const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
    const poisoned = installPoisonedResolver();
    try {
      const p = createTorSocksProfile({
        id: 'tor-socks',
        network: NET,
        proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`,
        allowOnion: true,
      });
      const out = await p.transport('quote').send(`http://${DDG}:${String(echo.port)}/rpc`, JSON_BODY, { timeoutMs: 5000, maxBytes: 100_000 });
      expect(out).toBe(CHAIN_ID_RESPONSE);
      expect(poisoned.calls).toEqual([]);
      expect(proxy.records[0]).toMatchObject({ atyp: 3, host: DDG, port: echo.port });
      // Plain clearnet http is still refused even when allowOnion is true
      await expect(p.transport('quote').send(`http://clearnet.example.test:${String(echo.port)}/rpc`, JSON_BODY, { timeoutMs: 5000, maxBytes: 100_000 })).rejects.toMatchObject({ code: 'URL_REJECTED' });
      // Invalid v2 .onion is still rejected
      await expect(p.transport('quote').send(`http://propub3r6espa33w.onion:${String(echo.port)}/rpc`, JSON_BODY, { timeoutMs: 5000, maxBytes: 100_000 })).rejects.toMatchObject({ code: 'ONION_URL' });
    } finally {
      poisoned.restore();
    }
  });

  it('omits default :443/:80 from the Host header and preserves non-default ports', async () => {
    const { postOverTunnel } = await import('./request.js');
    const { parseTargetUrl } = await import('./url.js');
    const echo = track(await startHttpEcho({ responseBody: CHAIN_ID_RESPONSE }));
    const dialEcho = (): Promise<net.Socket> =>
      new Promise((resolve, reject) => {
        const s = net.connect({ host: '127.0.0.1', port: echo.port }, () => resolve(s));
        s.once('error', reject);
      });
    // Default port 80 omits :80 from Host header
    const t80 = parseTargetUrl(`http://${DDG}/rpc`, { allowPlainHttp: true });
    await postOverTunnel(t80, JSON_BODY, { timeoutMs: 5000, maxBytes: 100_000 }, dialEcho);
    expect(echo.records[0]?.headers['host']).toBe(DDG);
    // Non-default port keeps :port in Host header
    const tCustom = parseTargetUrl(`http://${DDG}:${String(echo.port)}/rpc`, { allowPlainHttp: true });
    await postOverTunnel(tCustom, JSON_BODY, { timeoutMs: 5000, maxBytes: 100_000 }, dialEcho);
    expect(echo.records[1]?.headers['host']).toBe(`${DDG}:${String(echo.port)}`);
  });
});
