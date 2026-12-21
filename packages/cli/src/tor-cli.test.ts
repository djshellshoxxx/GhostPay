import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TEST_TLS_CERT,
  TEST_TLS_HOSTNAMES,
  TEST_TLS_KEY,
  installPoisonedResolver,
  startHttpEcho,
  startSocks5Server,
  type Running,
} from '@ghostpay/net-harness';
import { createTorTransportFactory } from '@ghostpay/net-transport';
import { run } from './run.js';
import { G, makeIo, stdoutJson } from './fixtures.testutil.js';
import { PIN, paymentWorld } from './payment-fixtures.testutil.js';

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const RPC_HOST = TEST_TLS_HOSTNAMES[0] ?? 'rpc.example.test';

const toClose: Running[] = [];
afterEach(async () => {
  while (toClose.length > 0) await toClose.pop()?.close();
});
function track<T extends Running>(r: T): T {
  toClose.push(r);
  return r;
}

async function startRpcServer(
  handler: (body: string) => Promise<string> | string,
  tls = false,
): Promise<Running> {
  const listener: http.RequestListener = (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void Promise.resolve(handler(Buffer.concat(chunks).toString('utf8'))).then((out) => {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(out);
      });
    });
  };
  const srv = tls
    ? https.createServer({ cert: TEST_TLS_CERT, key: TEST_TLS_KEY }, listener)
    : http.createServer(listener);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as AddressInfo;
  return track({
    host: '127.0.0.1',
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  });
}

describe('CLI Tor compatibility (M2b)', () => {
  it('routes diagnostics rpc over SOCKS5h with remote DNS (ATYP 3), supports v3 .onion, and leaks zero endpoints', async () => {
    let seen = 0;
    const rpcHandler = (body: string): string => {
      seen++;
      const req = JSON.parse(body) as { id: number; method: string; params?: unknown[] };
      if (req.method === 'eth_chainId') return JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0xaa36a7' });
      if (req.method === 'eth_blockNumber') return JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0xc8' });
      if (req.method === 'eth_getBlockByNumber') {
        return JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: { number: '0xc8', hash: `0x${'ab'.repeat(32)}`, parentHash: `0x${'11'.repeat(32)}`, timestamp: '0x69000000' },
        });
      }
      return JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'unsupported' } });
    };
    const onionRpc = await startRpcServer(rpcHandler, false);
    const tlsRpc = await startRpcServer(rpcHandler, true);
    const proxy = track(
      await startSocks5Server({
        auth: 'userpass',
        hosts: { [DDG]: '127.0.0.1', [RPC_HOST]: '127.0.0.1' },
      }),
    );
    const poisoned = installPoisonedResolver();
    try {
      const onionUrl = `http://${DDG}:${String(onionRpc.port)}/secret-onion-token`;
      const httpsUrl = `https://${RPC_HOST}:${String(tlsRpc.port)}/secret-https-token`;
      let directCalled = false;
      const io = Object.assign(makeIo({ 'onion.txt': onionUrl, 'https.txt': httpsUrl }), {
        rpcTransport: {
          send: () => {
            directCalled = true;
            return Promise.reject(new Error('clearnet transport must NEVER be called when Tor is enabled'));
          },
        },
        createTorTransport: (cfg: Parameters<typeof createTorTransportFactory>[0]) =>
          createTorTransportFactory(cfg, { tlsCa: TEST_TLS_CERT }),
      });

      const code = await run(
        [
          'diagnostics',
          'rpc',
          '--chain',
          '11155111',
          '--online',
          '--rpc-file',
          'onion.txt',
          '--secondary-rpc-file',
          'https.txt',
          '--tor',
          '--tor-proxy',
          `socks5h://127.0.0.1:${String(proxy.port)}`,
          '--tor-timeout-ms',
          '10000',
          '--json',
        ],
        io,
      );
      expect(code).toBe(0);
      expect(directCalled).toBe(false);
      expect(seen).toBeGreaterThanOrEqual(4);
      expect(poisoned.calls).toEqual([]);
      const out = stdoutJson(io);
      expect(out).toMatchObject({ ok: true, reachable: true, providers: 2, providersAgree: true });
      const combined = io.out.join('') + io.err.join('');
      expect(combined).not.toContain('secret-onion-token');
      expect(combined).not.toContain('secret-https-token');
      expect(combined).not.toContain(DDG);
      // Primary and secondary providers must not share SOCKS credentials (isolated circuits)
      const onionRec = proxy.records.find((r) => r.host === DDG);
      const httpsRec = proxy.records.find((r) => r.host === RPC_HOST);
      expect(onionRec?.atyp).toBe(3);
      expect(httpsRec?.atyp).toBe(3);
      expect(onionRec?.username).toBeDefined();
      expect(httpsRec?.username).toBeDefined();
      expect(onionRec?.username).not.toBe(httpsRec?.username);
    } finally {
      poisoned.restore();
    }
  });

  it('fails closed on socks5:// (local DNS), unreachable Tor proxy, missing Tor for .onion, and unavailable Tor runtime', async () => {
    const deadServer = await startHttpEcho();
    const deadPort = deadServer.port;
    await deadServer.close();
    let directCalled = false;
    const baseIo = (files: Record<string, string>, env: Record<string, string> = {}) =>
      Object.assign(makeIo(files), {
        env,
        rpcTransport: {
          send: () => {
            directCalled = true;
            return Promise.reject(new Error('must never fall back to clearnet'));
          },
        },
        createTorTransport: (cfg: Parameters<typeof createTorTransportFactory>[0]) => createTorTransportFactory(cfg),
      });

    // 1) socks5:// rejected with PROXY_LOCAL_DNS (exit 6)
    const io1 = baseIo({ 'rpc.txt': 'https://rpc.example.test' });
    const c1 = await run(
      ['diagnostics', 'rpc', '--chain', '11155111', '--online', '--rpc-file', 'rpc.txt', '--tor-proxy', 'socks5://127.0.0.1:9050', '--json'],
      io1,
    );
    expect(c1).toBe(6);
    expect(JSON.parse(io1.err.join(''))).toMatchObject({ ok: false, error: { code: 'PROXY_LOCAL_DNS' } });

    // 2) .onion without --tor fails closed with TOR_REQUIRED_FOR_ONION (exit 6)
    const io2 = baseIo({ 'rpc.txt': `http://${DDG}/rpc` });
    const c2 = await run(['diagnostics', 'rpc', '--chain', '11155111', '--online', '--rpc-file', 'rpc.txt', '--json'], io2);
    expect(c2).toBe(6);
    expect(JSON.parse(io2.err.join(''))).toMatchObject({ ok: false, error: { code: 'TOR_REQUIRED_FOR_ONION' } });

    // 3) Unreachable Tor proxy via GHOSTPAY_TOR_ENABLED=1 + GHOSTPAY_TOR_PROXY fails closed (exit 4) with zero clearnet fallback
    const io3 = baseIo(
      { 'rpc.txt': 'https://rpc.example.test' },
      { GHOSTPAY_TOR_ENABLED: '1', GHOSTPAY_TOR_PROXY: `socks5h://127.0.0.1:${String(deadPort)}`, GHOSTPAY_TOR_CONNECT_TIMEOUT_MS: '1000' },
    );
    const c3 = await run(['diagnostics', 'rpc', '--chain', '11155111', '--online', '--rpc-file', 'rpc.txt', '--json'], io3);
    expect(c3).toBe(4);
    expect(JSON.parse(io3.err.join(''))).toMatchObject({ ok: false, error: { code: 'TOR_PROXY_UNREACHABLE' } });

    // 4) Runtime lacking createTorTransport refuses Tor instead of falling back to clearnet
    const io4 = Object.assign(makeIo({ 'rpc.txt': 'https://rpc.example.test' }), {
      rpcTransport: {
        send: () => {
          directCalled = true;
          return Promise.reject(new Error('must never fall back'));
        },
      },
    });
    const c4 = await run(['diagnostics', 'rpc', '--chain', '11155111', '--online', '--rpc-file', 'rpc.txt', '--tor', '--json'], io4);
    expect(c4).toBe(4);
    expect(JSON.parse(io4.err.join(''))).toMatchObject({ ok: false, error: { code: 'TOR_UNAVAILABLE' } });

    expect(directCalled).toBe(false);
  });

  it('supports diagnostics tor command (offline consent guard, proxy probe, optional RPC probe, no secret echo)', async () => {
    const rpc = await startRpcServer((body) => {
      const parsed = JSON.parse(body) as { id: number };
      return JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0xaa36a7' });
    });
    const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));

    // Requires explicit --online consent
    const ioOffline = makeIo();
    expect(await run(['diagnostics', 'tor', '--json'], ioOffline)).toBe(2);
    expect(JSON.parse(ioOffline.err.join(''))).toMatchObject({ ok: false, error: { code: 'ONLINE_REQUIRED' } });

    // Proxy + RPC probe succeeds
    const ioOk = Object.assign(makeIo({ 'onion.txt': `http://${DDG}:${String(rpc.port)}/private-path` }), {
      createTorTransport: (cfg: Parameters<typeof createTorTransportFactory>[0]) => createTorTransportFactory(cfg),
    });
    const cOk = await run(
      [
        'diagnostics',
        'tor',
        '--online',
        '--tor-proxy',
        `socks5h://127.0.0.1:${String(proxy.port)}`,
        '--chain',
        '11155111',
        '--rpc-file',
        'onion.txt',
        '--json',
      ],
      ioOk,
    );
    expect(cOk).toBe(0);
    expect(stdoutJson(ioOk)).toMatchObject({
      ok: true,
      transport: 'socks5h',
      proxyReachable: true,
      remoteDnsEnforced: true,
      rpcChecked: true,
      rpcChainMatches: true,
      providerTrustEstablished: false,
    });
    expect(ioOk.out.join('') + ioOk.err.join('')).not.toContain('private-path');
    expect(ioOk.out.join('') + ioOk.err.join('')).not.toContain(DDG);

    // Proxy-only probe (no RPC) with --out succeeds
    const ioProxyOnly = Object.assign(makeIo(), {
      createTorTransport: (cfg: Parameters<typeof createTorTransportFactory>[0]) => createTorTransportFactory(cfg),
    });
    expect(
      await run(
        ['diagnostics', 'tor', '--online', '--tor-proxy', `socks5h://127.0.0.1:${String(proxy.port)}`, '--out', 'tor-diag.json'],
        ioProxyOnly,
      ),
    ).toBe(0);
    expect(ioProxyOnly.files.has('tor-diag.json')).toBe(true);
    expect(ioProxyOnly.out.join('')).toContain('Tor SOCKS5h self-test passed');

    // Unavailable Tor runtime fails closed (exit 4)
    expect(await run(['diagnostics', 'tor', '--online', '--json'], makeIo())).toBe(4);

    // Dead proxy causes diagnostics tor to return exit 1 (ok: false)
    const dead = await startHttpEcho();
    const deadPort = dead.port;
    await dead.close();
    const ioDead = Object.assign(makeIo(), {
      createTorTransport: (cfg: Parameters<typeof createTorTransportFactory>[0]) => createTorTransportFactory(cfg),
    });
    expect(
      await run(
        ['diagnostics', 'tor', '--online', '--tor-proxy', `socks5h://127.0.0.1:${String(deadPort)}`, '--tor-timeout-ms', '1000', '--json'],
        ioDead,
      ),
    ).toBe(1);
    expect(stdoutJson(ioDead)).toMatchObject({ ok: false, proxyReachable: false, remoteDnsEnforced: false });
  });

  it('uses read-address purpose for payment verify and scan-bulk purpose for scan run over Tor', async () => {
    const world = paymentWorld();
    const fixtureTransport = world.io.rpcTransport;
    const rpc = await startRpcServer((body) =>
      fixtureTransport.send('https://primary.test', body, { timeoutMs: 5_000, maxBytes: 1_048_576 }),
    );
    const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
    const onionUrl = `http://${DDG}:${String(rpc.port)}/rpc`;
    const io = Object.assign(world.io, {
      createTorTransport: (cfg: Parameters<typeof createTorTransportFactory>[0]) => createTorTransportFactory(cfg),
    });
    io.files.set('rpc.txt', onionUrl);
    io.files.set('view.key', `${'00'.repeat(31)}02`);
    io.files.set('spend.pub', G);

    const verifyCode = await run(
      [
        'payment',
        'verify',
        '--in',
        'claim.json',
        '--manifest',
        'manifest.json',
        '--manifest-digest',
        PIN,
        '--online',
        '--rpc-file',
        'rpc.txt',
        '--tor',
        '--tor-strict',
        '--tor-isolate',
        'per-purpose',
        '--tor-proxy',
        `socks5h://127.0.0.1:${String(proxy.port)}`,
        '--json',
      ],
      io,
    );
    expect(verifyCode).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ ok: true, status: 'verified', paymentVerified: true });
    expect(proxy.records.some((r) => r.username?.includes('-read-address-'))).toBe(true);

    io.out.length = 0;
    io.err.length = 0;
    const scanCode = await run(
      [
        'scan',
        'run',
        '--chain',
        '11155111',
        '--from-block',
        '100',
        '--to-block',
        '105',
        '--manifest',
        'manifest.json',
        '--manifest-digest',
        PIN,
        '--online',
        '--rpc-file',
        'rpc.txt',
        '--view-key-file',
        'view.key',
        '--spend-public-file',
        'spend.pub',
        '--out',
        'scan.json',
        '--tor',
        '--tor-proxy',
        `socks5h://127.0.0.1:${String(proxy.port)}`,
        '--json',
      ],
      io,
    );
    expect(scanCode).toBe(0);
    expect(proxy.records.some((r) => r.username?.includes('-scan-bulk-'))).toBe(true);
  });

  it('recovers across transient SOCKS5h circuit drops by rotating Tor credentials (fresh circuit) with zero local DNS', async () => {
    const rpcHandler = (body: string): string => {
      const req = JSON.parse(body) as { id: number; method: string };
      if (req.method === 'eth_chainId') return JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0xaa36a7' });
      if (req.method === 'eth_blockNumber') return JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0xc8' });
      if (req.method === 'eth_getBlockByNumber') {
        return JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: { number: '0xc8', hash: `0x${'cd'.repeat(32)}`, parentHash: `0x${'11'.repeat(32)}`, timestamp: '0x69000000' },
        });
      }
      return JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'unsupported' } });
    };
    const onionRpc = await startRpcServer(rpcHandler, false);
    let failFirstConnect = true;
    const proxy = track(
      await startSocks5Server({
        auth: 'userpass',
        hosts: { [DDG]: '127.0.0.1' },
        forceReply: (rec) => {
          if (failFirstConnect && rec.host === DDG) {
            failFirstConnect = false;
            return 0x04; // transient host unreachable -> must rotate circuit & retry
          }
          return undefined;
        },
      }),
    );
    const poisoned = installPoisonedResolver();
    try {
      const io = Object.assign(makeIo({ 'onion.txt': `http://${DDG}:${String(onionRpc.port)}/rpc` }), {
        env: { GHOSTPAY_TOR_BASE_DELAY_MS: '10', GHOSTPAY_TOR_RETRIES: '2' },
        createTorTransport: (cfg: Parameters<typeof createTorTransportFactory>[0]) => createTorTransportFactory(cfg),
      });
      const code = await run(
        [
          'diagnostics',
          'rpc',
          '--chain',
          '11155111',
          '--online',
          '--rpc-file',
          'onion.txt',
          '--tor',
          '--tor-proxy',
          `socks5h://127.0.0.1:${String(proxy.port)}`,
          '--json',
        ],
        io,
      );
      expect(code).toBe(0);
      expect(failFirstConnect).toBe(false);
      expect(poisoned.calls).toEqual([]);
      const ddgRecs = proxy.records.filter((r) => r.host === DDG);
      expect(ddgRecs.length).toBeGreaterThanOrEqual(2);
      // First attempt failed with 0x04; retry MUST have rotated RFC 1929 credentials for a fresh circuit
      expect(ddgRecs[0]?.reply).toBe(0x04);
      expect(ddgRecs[1]?.reply).toBe(0x00);
      expect(ddgRecs[0]?.username).toBeDefined();
      expect(ddgRecs[1]?.username).toBeDefined();
      expect(ddgRecs[1]?.username).not.toBe(ddgRecs[0]?.username);
    } finally {
      poisoned.restore();
    }
  });
});
