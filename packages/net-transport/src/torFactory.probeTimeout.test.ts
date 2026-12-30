import { afterEach, describe, expect, it } from 'vitest';
import { startHttpEcho, startSocks5Server, type Running } from '@ghostpay/net-harness';
import { createTorTransportFactory, parseTorConfig } from './index.js';

/**
 * HD-2: the self-test `eth_chainId` probe used a fixed 30 s limit, so `diagnostics tor --tor-timeout-ms 1000`
 * against a hanging RPC took about 32 s. The probe now uses the factory's `requestTimeoutMs`.
 */

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const SECRET_PATH = '/secret-probe-token-91c3';
const CHAIN_RESP = '{"jsonrpc":"2.0","id":1,"result":"0xaa36a7"}';
const CHAIN_ID = 11155111;

const toClose: Running[] = [];
afterEach(async () => {
  while (toClose.length > 0) await toClose.pop()?.close();
});
function track<T extends Running>(r: T): T {
  toClose.push(r);
  return r;
}

async function factoryFor(
  extra: Record<string, unknown>,
): Promise<{ readonly tor: ReturnType<typeof createTorTransportFactory>; readonly proxyPort: number }> {
  const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
  const cfg = parseTorConfig({ enabled: true, strict: true, proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`, ...extra });
  return { tor: createTorTransportFactory(cfg), proxyPort: proxy.port };
}

function expectNoEndpointEcho(result: unknown, port: number): void {
  const text = JSON.stringify(result);
  for (const secret of [DDG, SECRET_PATH, String(port)]) expect(text).not.toContain(secret);
}

describe('selfTest probe time limit follows the factory request timeout (HD-2)', () => {
  it('a hanging probe endpoint with requestTimeoutMs 1000 fails the probe-chain-id check in about 1 to 2 s, without echoing the endpoint', async () => {
    const hang = track(await startHttpEcho({ hang: true }));
    const { tor } = await factoryFor({ connectTimeoutMs: 1_000, requestTimeoutMs: 1_000 });
    const t0 = Date.now();
    const result = await tor.selfTest({ probe: { url: `http://${DDG}:${String(hang.port)}${SECRET_PATH}`, expectedChainId: CHAIN_ID } });
    const elapsed = Date.now() - t0;
    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => c.id === 'proxy-handshake')?.ok).toBe(true);
    expect(result.checks.find((c) => c.id === 'probe-chain-id')).toMatchObject({ ok: false });
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(3_500);
    expectNoEndpointEcho(result, hang.port);
    // A failed probe still blocks the factory, as before.
    expect(tor.isBlocked()).toBe(true);
  }, 40_000);

  it('the limit is the configured one in both directions: a 1.5 s answer fails at 1 s and passes at 5 s', async () => {
    const slow = track(await startHttpEcho({ delayMs: 1_500, responseBody: CHAIN_RESP }));
    const url = `http://${DDG}:${String(slow.port)}${SECRET_PATH}`;

    const tight = await factoryFor({ connectTimeoutMs: 1_000, requestTimeoutMs: 1_000 });
    const t0 = Date.now();
    const failed = await tight.tor.selfTest({ probe: { url, expectedChainId: CHAIN_ID } });
    expect(failed.ok).toBe(false);
    expect(failed.checks.find((c) => c.id === 'probe-chain-id')).toMatchObject({ ok: false });
    expect(Date.now() - t0).toBeLessThan(1_500 + 1_000);
    expectNoEndpointEcho(failed, slow.port);

    const roomy = await factoryFor({ connectTimeoutMs: 1_000, requestTimeoutMs: 5_000 });
    const passed = await roomy.tor.selfTest({ probe: { url, expectedChainId: CHAIN_ID } });
    expect(passed.ok).toBe(true);
    expect(passed.checks.find((c) => c.id === 'probe-chain-id')).toMatchObject({ ok: true });
  }, 40_000);

  it('the default configuration keeps working: a prompt probe endpoint passes and the default request timeout is unchanged', async () => {
    const ok = track(await startHttpEcho({ responseBody: CHAIN_RESP }));
    const { tor } = await factoryFor({});
    expect(tor.config.requestTimeoutMs).toBe(45_000);
    const result = await tor.selfTest({ probe: { url: `http://${DDG}:${String(ok.port)}${SECRET_PATH}`, expectedChainId: CHAIN_ID } });
    expect(result.ok).toBe(true);
    expect(result.checks.map((c) => c.id)).toEqual(['proxy-handshake', 'remote-dns', 'probe-chain-id']);
    expect(tor.isBlocked()).toBe(false);
  });
});
