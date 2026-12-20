import { afterEach, describe, expect, it } from 'vitest';
import { installPoisonedResolver, startHttpEcho, startSocks5Server, type Running } from '@ghostpay/net-harness';
import {
  NetTransportError,
  createTorTransportFactory,
  parseTorConfig,
  requestOverTunnel,
  parseTargetUrl,
} from './index.js';
import net from 'node:net';

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const RPC_HOST = 'rpc.example.test';
const CHAIN_RESP = '{"jsonrpc":"2.0","id":1,"result":"0xaa36a7"}';

const toClose: Running[] = [];
afterEach(async () => {
  while (toClose.length > 0) await toClose.pop()?.close();
});
function track<T extends Running>(r: T): T {
  toClose.push(r);
  return r;
}

describe('M2: centralized Tor transport factory (GET/POST, RPC, Fetch, fail-closed)', () => {
  it('refuses disabled config so a caller cannot silently fall back to clearnet', () => {
    expect(() => createTorTransportFactory(parseTorConfig({ enabled: false }))).toThrow(NetTransportError);
  });

  it('routes HTTPS RPC, .onion HTTP RPC, and GET/POST fetch with custom headers through SOCKS5h with zero local DNS', async () => {
    const tlsEcho = track(await startHttpEcho({ tls: true, responseBody: CHAIN_RESP }));
    const onionEcho = track(await startHttpEcho({ responseBody: '{"status":"ok"}' }));
    const proxy = track(
      await startSocks5Server({
        auth: 'userpass',
        hosts: { [RPC_HOST]: '127.0.0.1', [DDG]: '127.0.0.1' },
      }),
    );
    const poisoned = installPoisonedResolver();
    try {
      const cfg = parseTorConfig({
        enabled: true,
        strict: true,
        proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`,
        isolate: 'per-purpose',
        connectTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      });
      const tor = createTorTransportFactory(cfg, { tlsCa: tlsEcho.ca });
      const check = await tor.selfTest({ probe: { url: `https://${RPC_HOST}:${String(tlsEcho.port)}/rpc`, expectedChainId: 11155111 } });
      expect(check.ok).toBe(true);
      expect(tor.isBlocked()).toBe(false);

      // 1) RpcTransport over HTTPS clearnet hostname -> ATYP 3
      const rpcOut = await tor.rpcTransport('scan-bulk').send(
        `https://${RPC_HOST}:${String(tlsEcho.port)}/v1`,
        '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}',
        { timeoutMs: 5_000, maxBytes: 16_384 },
      );
      expect(rpcOut).toBe(CHAIN_RESP);

      // 2) RpcTransport over v3 .onion http:// -> ATYP 3
      const onionRpc = await tor.rpcTransport('read-address').send(
        `http://${DDG}:${String(onionEcho.port)}/rpc`,
        '{"jsonrpc":"2.0","id":2,"method":"eth_chainId","params":[]}',
        { timeoutMs: 5_000, maxBytes: 16_384 },
      );
      expect(onionRpc).toBe('{"status":"ok"}');

      // 3) fetch() GET over v3 .onion with custom header
      const torFetch = tor.fetch('health');
      const getRes = await torFetch(`http://${DDG}:${String(onionEcho.port)}/healthz`, {
        method: 'GET',
        headers: { 'x-probe': 'tor' },
      });
      expect(getRes.status).toBe(200);
      expect(await getRes.text()).toBe('{"status":"ok"}');
      expect(onionEcho.records[1]?.method).toBe('GET');
      expect(onionEcho.records[1]?.headers['x-probe']).toBe('tor');
      expect(onionEcho.records[1]?.headers['cookie']).toBeUndefined();

      // 4) fetch() POST with webhook signature headers over TLS
      const postRes = await tor.fetch('submit')(`https://${RPC_HOST}:${String(tlsEcho.port)}/hook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gp-signature': 'sha256=deadbeef', 'idempotency-key': 'deadbeef' },
        body: '{"event":"breaker_open"}',
      });
      expect(postRes.status).toBe(200);
      expect(tlsEcho.records[2]?.headers['x-gp-signature']).toBe('sha256=deadbeef');
      expect(tlsEcho.records[2]?.headers['idempotency-key']).toBe('deadbeef');

      // Zero local DNS calls across every request
      expect(poisoned.calls).toEqual([]);
      // Distinct credentials between scan-bulk and read-address
      const scanUser = proxy.records.find((r) => r.username?.includes('-scan-bulk-'))?.username;
      const addrUser = proxy.records.find((r) => r.username?.includes('-read-address-'))?.username;
      expect(scanUser).toBeDefined();
      expect(addrUser).toBeDefined();
      expect(scanUser).not.toBe(addrUser);
    } finally {
      poisoned.restore();
    }
  });

  it('fails closed on 3xx redirects, blocked selfTest, unreachable proxy, and aborted signals', async () => {
    const redirectServer = track(await startHttpEcho({ status: 302, responseBody: '' }));
    const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
    const cfg = parseTorConfig({
      enabled: true,
      strict: true,
      proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`,
      connectTimeoutMs: 3_000,
      requestTimeoutMs: 3_000,
    });
    const tor = createTorTransportFactory(cfg);

    // 3xx redirect is ALWAYS refused (never followed to clearnet)
    await expect(tor.fetch('health')(`http://${DDG}:${String(redirectServer.port)}/redirect`, { method: 'GET' })).rejects.toMatchObject({
      name: 'NetTransportError',
      code: 'URL_REJECTED',
    });

    // Already-aborted signal never dispatches
    const countBefore = proxy.records.length;
    const ctl = new AbortController();
    ctl.abort();
    await expect(tor.fetch('health')(`http://${DDG}:${String(redirectServer.port)}/healthz`, { method: 'GET', signal: ctl.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(proxy.records.length).toBe(countBefore);

    // Rejects smuggled headers (cookie, CRLF, host)
    await expect(
      tor.fetch('health')(`http://${DDG}:${String(redirectServer.port)}/healthz`, {
        method: 'GET',
        headers: { 'x-bad': 'ok\r\nInjected: yes' },
      }),
    ).rejects.toMatchObject({ name: 'NetTransportError', code: 'INVALID_CONFIG' });

    // Failed selfTest blocks all transports in strict mode
    const closedEcho = await startHttpEcho();
    const deadPort = closedEcho.port;
    await closedEcho.close();
    const deadTor = createTorTransportFactory(
      parseTorConfig({ enabled: true, strict: true, proxyUrl: `socks5h://127.0.0.1:${String(deadPort)}`, connectTimeoutMs: 500 }),
    );
    const badCheck = await deadTor.selfTest();
    expect(badCheck.ok).toBe(false);
    expect(deadTor.isBlocked()).toBe(true);
    await expect(deadTor.fetch('health')(`http://${DDG}:80/healthz`)).rejects.toMatchObject({
      name: 'NetTransportError',
      code: 'PROFILE_SELFTEST',
    });
  });

  it('requestOverTunnel aborts an in-flight slow request promptly and destroys late tunnels', async () => {
    const slow = track(await startHttpEcho({ delayMs: 5_000, responseBody: 'late' }));
    const dial = (): Promise<net.Socket> =>
      new Promise((resolve, reject) => {
        const s = net.connect({ host: '127.0.0.1', port: slow.port }, () => resolve(s));
        s.once('error', reject);
      });
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 60);
    const target = parseTargetUrl(`http://${DDG}:${String(slow.port)}/slow`, { allowPlainHttp: true });
    await expect(
      requestOverTunnel(target, { method: 'GET', timeoutMs: 5_000, maxBytes: 4096, signal: ctl.signal }, dial),
    ).rejects.toMatchObject({ name: 'AbortError' });

    // Abort while open() is still pending -> socket is destroyed when open() later resolves
    const ctl2 = new AbortController();
    let destroyed = false;
    const lateDial = async (): Promise<net.Socket> => {
      await new Promise((r) => setTimeout(r, 40));
      const s = await dial();
      s.once('close', () => {
        destroyed = true;
      });
      return s;
    };
    setTimeout(() => ctl2.abort(), 10);
    await expect(
      requestOverTunnel(target, { method: 'GET', timeoutMs: 5_000, maxBytes: 4096, signal: ctl2.signal }, lateDial),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise((r) => setTimeout(r, 80));
    expect(destroyed).toBe(true);

    // Invalid limits and GET-with-body reject immediately
    await expect(
      requestOverTunnel(target, { method: 'GET', timeoutMs: 0, maxBytes: 4096 }, dial),
    ).rejects.toMatchObject({ name: 'NetTransportError', code: 'INVALID_CONFIG' });
    await expect(
      requestOverTunnel(target, { method: 'GET', body: 'x', timeoutMs: 5_000, maxBytes: 4096 }, dial),
    ).rejects.toMatchObject({ name: 'NetTransportError', code: 'INVALID_CONFIG' });

    // Declared Content-Length exceeding maxBytes fails closed with RESPONSE_TOO_LARGE
    const large = track(await startHttpEcho({ responseBody: 'x'.repeat(2048) }));
    const largeTarget = parseTargetUrl(`http://${DDG}:${String(large.port)}/big`, { allowPlainHttp: true });
    const largeDial = (): Promise<net.Socket> =>
      new Promise((resolve, reject) => {
        const s = net.connect({ host: '127.0.0.1', port: large.port }, () => resolve(s));
        s.once('error', reject);
      });
    await expect(
      requestOverTunnel(largeTarget, { method: 'GET', timeoutMs: 5_000, maxBytes: 128 }, largeDial),
    ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
  });

  it('covers Headers/tuples, Request/URL inputs, binary bodies, 204/404 status, onion policy, and selfTest failure modes', async () => {
    const okEcho = track(await startHttpEcho({ responseBody: '{"ok":true}' }));
    const noContentEcho = track(await startHttpEcho({ status: 204, responseBody: '' }));
    const notFoundEcho = track(await startHttpEcho({ status: 404, responseBody: '{"error":"not_found"}' }));
    const slowEcho = track(await startHttpEcho({ delayMs: 2_000, responseBody: CHAIN_RESP }));
    const wrongChainEcho = track(await startHttpEcho({ responseBody: '{"jsonrpc":"2.0","id":1,"result":"0x1"}' }));
    const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
    const baseCfg = {
      enabled: true,
      strict: true,
      proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`,
      connectTimeoutMs: 3_000,
      requestTimeoutMs: 3_000,
    } as const;
    const tor = createTorTransportFactory(parseTorConfig(baseCfg));
    const torFetch = tor.fetch('submit');

    // Headers instance + URL input + Uint8Array body
    const h = new Headers({ 'x-one': '1' });
    const r1 = await torFetch(new URL(`http://${DDG}:${String(okEcho.port)}/u8`), {
      method: 'POST',
      headers: h,
      body: new TextEncoder().encode('{"a":1}'),
    });
    expect(r1.status).toBe(200);
    expect(okEcho.records[0]?.headers['x-one']).toBe('1');
    expect(okEcho.records[0]?.body.toString('utf8')).toBe('{"a":1}');

    // Tuple headers + ArrayBuffer body + DataView body
    const r2 = await torFetch(`http://${DDG}:${String(okEcho.port)}/ab`, {
      method: 'POST',
      headers: [['x-two', '2']],
      body: new TextEncoder().encode('{"b":2}').buffer,
    });
    expect(r2.status).toBe(200);
    expect(okEcho.records[1]?.headers['x-two']).toBe('2');

    const r3 = await torFetch(`http://${DDG}:${String(okEcho.port)}/dv`, {
      method: 'POST',
      body: new DataView(new TextEncoder().encode('{"c":3}').buffer),
    });
    expect(r3.status).toBe(200);
    expect(okEcho.records[2]?.body.toString('utf8')).toBe('{"c":3}');

    // Request object with body & headers
    const reqObj = new Request(`http://${DDG}:${String(okEcho.port)}/req`, {
      method: 'POST',
      headers: { 'x-req': 'yes' },
      body: '{"d":4}',
    });
    const r4 = await torFetch(reqObj);
    expect(r4.status).toBe(200);
    expect(okEcho.records[3]?.headers['x-req']).toBe('yes');
    expect(okEcho.records[3]?.body.toString('utf8')).toBe('{"d":4}');

    // 204 No Content and 404 Not Found pass through fetch() without throwing
    const r204 = await torFetch(`http://${DDG}:${String(noContentEcho.port)}/empty`, { method: 'GET' });
    expect(r204.status).toBe(204);
    const r404 = await torFetch(`http://${DDG}:${String(notFoundEcho.port)}/missing`, { method: 'GET' });
    expect(r404.status).toBe(404);
    expect(await r404.text()).toBe('{"error":"not_found"}');

    // Unsupported HTTP method, unknown purpose, unsupported body type, invalid RPC URL
    await expect(torFetch(`http://${DDG}:${String(okEcho.port)}/del`, { method: 'DELETE' })).rejects.toMatchObject({
      name: 'NetTransportError',
      code: 'INVALID_CONFIG',
    });
    expect(() => tor.rpcTransport('bogus' as never)).toThrow(NetTransportError);
    await expect(
      torFetch(`http://${DDG}:${String(okEcho.port)}/fd`, { method: 'POST', body: new FormData() }),
    ).rejects.toMatchObject({ name: 'NetTransportError', code: 'INVALID_CONFIG' });
    await expect(
      tor.rpcTransport('health').send('ftp://example.test/rpc', '{}', { timeoutMs: 1_000, maxBytes: 1024 }),
    ).rejects.toMatchObject({ name: 'NetTransportError', code: 'URL_REJECTED' });

    // allowOnion: false rejects .onion URLs
    const noOnion = createTorTransportFactory(parseTorConfig({ ...baseCfg, allowOnion: false }));
    await expect(
      noOnion.rpcTransport('health').send(`http://${DDG}:${String(okEcho.port)}/rpc`, '{}', { timeoutMs: 1_000, maxBytes: 1024 }),
    ).rejects.toMatchObject({ name: 'NetTransportError', code: 'ONION_URL' });

    // selfTest: wrong chainId -> fails & blocks rpcTransport too
    const mismatch = await tor.selfTest({ probe: { url: `http://${DDG}:${String(wrongChainEcho.port)}/rpc`, expectedChainId: 11155111 } });
    expect(mismatch.ok).toBe(false);
    expect(tor.isBlocked()).toBe(true);
    await expect(
      tor.rpcTransport('health').send(`http://${DDG}:${String(okEcho.port)}/rpc`, '{}', { timeoutMs: 1_000, maxBytes: 1024 }),
    ).rejects.toMatchObject({ name: 'NetTransportError', code: 'PROFILE_SELFTEST' });

    // selfTest: already aborted signal
    const preAborted = new AbortController();
    preAborted.abort();
    const resAborted = await tor.selfTest({
      probe: { url: `http://${DDG}:${String(slowEcho.port)}/rpc`, expectedChainId: 11155111 },
      signal: preAborted.signal,
    });
    expect(resAborted.ok).toBe(false);
    expect(resAborted.checks.find((c) => c.id === 'probe-chain-id')?.detail).toBe('aborted');

    // selfTest: mid-flight abort
    const midAbort = new AbortController();
    setTimeout(() => midAbort.abort(), 40);
    const resMid = await tor.selfTest({
      probe: { url: `http://${DDG}:${String(slowEcho.port)}/rpc`, expectedChainId: 11155111 },
      signal: midAbort.signal,
    });
    expect(resMid.ok).toBe(false);
    expect(resMid.checks.find((c) => c.id === 'probe-chain-id')?.detail).toBe('aborted');

    // selfTest: probe RPC error (bad onion URL)
    const resErr = await tor.selfTest({
      probe: { url: 'http://propub3r6espa33w.onion/rpc', expectedChainId: 11155111 },
    });
    expect(resErr.ok).toBe(false);
    expect(resErr.checks.find((c) => c.id === 'probe-chain-id')?.detail).toBe('failed: ONION_URL');

    // Subsequent passing selfTest unblocks the factory
    const recovered = await tor.selfTest();
    expect(recovered.ok).toBe(true);
    expect(tor.isBlocked()).toBe(false);
  });
});
