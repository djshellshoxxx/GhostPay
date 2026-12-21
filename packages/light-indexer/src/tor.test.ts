import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { parseTorConfig } from '@ghostpay/net-transport';
import { ConfigError, parseConfig } from './config.js';
import { Indexer } from './ingest.js';
import { createTorChainReader, RpcError } from './rpc.js';
import { createLogsServer, listenLogsServer } from './server.js';
import { LogStore } from './store.js';
import { ANNOUNCER, FakeChain, fakeAnn } from './fake.testutil.js';

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const V2_ONION = 'propub3r6espa33w.onion';
const BAD_ONION = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion';
const RPC_HOST = TEST_TLS_HOSTNAMES[0] ?? 'rpc.example.test';

const BASE_ENV = {
  GHOSTPAY_INDEXER_RPC_URL: 'https://sepolia.example.org/v3/secret',
  GHOSTPAY_INDEXER_CHAIN_ID: '11155111',
  GHOSTPAY_INDEXER_ANNOUNCER: '0x55649E01B5Df198D18D95b5cc5051630cfD45564',
  GHOSTPAY_INDEXER_START_BLOCK: '1000',
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});
function track<T extends Running>(r: T): T {
  cleanups.push(() => r.close());
  return r;
}

function unixGet(socketPath: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.once('error', reject);
    req.end();
  });
}

async function startRpc(handler: (req: { id: number; method: string; params?: unknown[] }) => unknown, tls = false): Promise<Running> {
  const listener: http.RequestListener = (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] };
      const out = handler(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: out }));
    });
  };
  const srv = tls ? https.createServer({ cert: TEST_TLS_CERT, key: TEST_TLS_KEY }, listener) : http.createServer(listener);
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

describe('light-indexer Tor egress and onion hidden service support (M9)', () => {
  it('validates GHOSTPAY_TOR_*, v3 .onion RPC URLs, v3 .onion CORS origins, and GHOSTPAY_INDEXER_UNIX strictly', () => {
    // Default config unchanged when Tor / Unix env vars are absent
    const base = parseConfig(BASE_ENV);
    expect(base.tor).toBeUndefined();
    expect(base.listenUnix).toBeUndefined();

    // .onion RPC URL rejected unless Tor is enabled and allowOnion=true
    expect(() => parseConfig({ ...BASE_ENV, GHOSTPAY_INDEXER_RPC_URL: `http://${DDG}:8545` })).toThrow(ConfigError);
    expect(() =>
      parseConfig({ ...BASE_ENV, GHOSTPAY_INDEXER_RPC_URL: `http://${DDG}:8545`, GHOSTPAY_TOR_ENABLED: '1', GHOSTPAY_TOR_ALLOW_ONION: '0' }),
    ).toThrow(ConfigError);

    // Valid Tor + v3 .onion RPC + v3 .onion CORS + Unix socket
    const cfg = parseConfig({
      ...BASE_ENV,
      GHOSTPAY_INDEXER_RPC_URL: `http://${DDG}:8545/rpc`,
      GHOSTPAY_INDEXER_CORS_ORIGINS: `http://${DDG}, https://${DDG}`,
      GHOSTPAY_INDEXER_UNIX: '/tmp/gp-indexer.sock',
      GHOSTPAY_TOR_PROXY: 'socks5h://127.0.0.1:9050',
    });
    expect(cfg.listenUnix).toBe('/tmp/gp-indexer.sock');
    expect(cfg.tor?.enabled).toBe(true);
    expect(cfg.tor?.proxyUrl).toBe('socks5h://127.0.0.1:9050');
    expect(cfg.allowedOrigins).toEqual([`http://${DDG}`, `https://${DDG}`]);

    // Rejects v2/bad-checksum/trailing-dot .onion RPC & CORS origins, local-DNS proxy, and invalid/conflicting UNIX socket
    const badEnvs: Record<string, string>[] = [
      { GHOSTPAY_TOR_PROXY: 'socks5://127.0.0.1:9050' },
      { GHOSTPAY_TOR_ENABLED: '1', GHOSTPAY_INDEXER_RPC_URL: `http://${V2_ONION}:8545` },
      { GHOSTPAY_TOR_ENABLED: '1', GHOSTPAY_INDEXER_RPC_URL: `http://${BAD_ONION}:8545` },
      { GHOSTPAY_TOR_ENABLED: '1', GHOSTPAY_INDEXER_RPC_URL: `http://${DDG}.:8545` },
      { GHOSTPAY_INDEXER_CORS_ORIGINS: `http://${V2_ONION}` },
      { GHOSTPAY_INDEXER_CORS_ORIGINS: `http://${BAD_ONION}` },
      { GHOSTPAY_INDEXER_CORS_ORIGINS: `http://${DDG}.` },
      { GHOSTPAY_INDEXER_UNIX: 'relative.sock' },
      { GHOSTPAY_INDEXER_UNIX: '/tmp/dir/' },
      { GHOSTPAY_INDEXER_UNIX: `/${'a'.repeat(110)}.sock` },
      { GHOSTPAY_INDEXER_UNIX: '/tmp/gp-idx.sock', GHOSTPAY_INDEXER_HOST: '127.0.0.1' },
      { GHOSTPAY_INDEXER_UNIX: '/tmp/gp-idx.sock', GHOSTPAY_INDEXER_PORT: '8787' },
    ];
    for (const extra of badEnvs) {
      expect(() => parseConfig({ ...BASE_ENV, ...extra }), JSON.stringify(extra)).toThrow(ConfigError);
    }
  });

  it('routes JsonRpcChainReader over Tor SOCKS5h (ATYP 0x03), recovers across transient Tor drops with fresh circuits, and fails closed when proxy is down', async () => {
    const onionRpc = await startRpc((req) => {
      if (req.method === 'eth_chainId') return '0xaa36a7';
      if (req.method === 'eth_blockNumber') return '0x3e8';
      return null;
    });
    const tlsRpc = await startRpc((req) => {
      if (req.method === 'eth_chainId') return '0xaa36a7';
      return null;
    }, true);

    let failOnce = true;
    const proxy = track(
      await startSocks5Server({
        auth: 'userpass',
        hosts: { [DDG]: '127.0.0.1', [RPC_HOST]: '127.0.0.1' },
        forceReply: (rec) => {
          if (failOnce && rec.host === DDG) {
            failOnce = false;
            return 0x04;
          }
          return undefined;
        },
      }),
    );
    const dead = await startHttpEcho();
    const deadPort = dead.port;
    await dead.close();

    const poisoned = installPoisonedResolver();
    try {
      // Unreachable proxy fails closed during createTorChainReader selfTest()
      await expect(
        createTorChainReader(
          `http://${DDG}:${String(onionRpc.port)}`,
          parseTorConfig({ enabled: true, proxyUrl: `socks5h://127.0.0.1:${String(deadPort)}`, connectTimeoutMs: 500 }),
        ),
      ).rejects.toThrow(RpcError);

      // Valid proxy recovers across transient 0x04 drop with rotated Tor circuit credentials & zero local DNS
      const torCfg = parseTorConfig({
        enabled: true,
        proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`,
        retries: 2,
        baseDelayMs: 10,
        connectTimeoutMs: 4_000,
        requestTimeoutMs: 4_000,
      });
      const onionReader = await createTorChainReader(`http://${DDG}:${String(onionRpc.port)}/rpc`, torCfg);
      expect(await onionReader.chainId()).toBe(11155111);
      expect(await onionReader.blockNumber()).toBe(1000n);
      expect(failOnce).toBe(false);

      const tlsReader = await createTorChainReader(`https://${RPC_HOST}:${String(tlsRpc.port)}/rpc`, torCfg, { tlsCa: TEST_TLS_CERT });
      expect(await tlsReader.chainId()).toBe(11155111);

      expect(poisoned.calls).toEqual([]);
      const ddgRecs = proxy.records.filter((r) => r.host === DDG);
      expect(ddgRecs.length).toBeGreaterThanOrEqual(2);
      expect(ddgRecs.every((r) => r.atyp === 3)).toBe(true);
      expect(ddgRecs[0]?.reply).toBe(0x04);
      expect(ddgRecs[1]?.reply).toBe(0x00);
      expect(ddgRecs[1]?.username).not.toBe(ddgRecs[0]?.username);
    } finally {
      poisoned.restore();
    }
  });

  it('binds a mode-0600 Unix domain socket for hidden service hosting, refuses non-socket/symlink targets, serves /v1/status & /v1/logs with v3 .onion CORS, and cleans up on close()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp-idx-unix-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sockPath = join(dir, 'indexer.sock');

    const chain = new FakeChain();
    chain.mine(1999, (n) => (n === 1500n ? [fakeAnn(1)] : []));
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());
    const ix = new Indexer({ store, reader: chain, chainId: 31337, announcer: ANNOUNCER, batchBlocks: 1000 });
    for (let k = ''; k !== 'idle'; k = (await ix.syncOnce()).kind) if (k === 'halted') throw new Error('halted');

    // Refuses regular files and symlinks
    const regular = join(dir, 'not-a-socket');
    writeFileSync(regular, 'keep', { mode: 0o600 });
    const link = join(dir, 'link.sock');
    symlinkSync(regular, link);
    for (const badPath of [regular, link]) {
      const { server } = createLogsServer({ store, chainId: 31337, announcer: ANNOUNCER, torInbound: true });
      await expect(listenLogsServer(server, { unix: badPath })).rejects.toThrow(/not a socket/);
    }

    const { server } = createLogsServer({
      store,
      chainId: 31337,
      announcer: ANNOUNCER,
      allowedOrigins: [`http://${DDG}`],
      torInbound: true,
    });
    expect(server.headersTimeout).toBe(20_000);
    expect(server.requestTimeout).toBe(30_000);

    const bound = await listenLogsServer(server, { unix: sockPath });
    try {
      expect(statSync(sockPath).mode & 0o777).toBe(0o600);
      const st = await unixGet(sockPath, '/v1/status', { Origin: `http://${DDG}` });
      expect(st.status).toBe(200);
      expect(st.headers['access-control-allow-origin']).toBe(`http://${DDG}`);

      const logs = await unixGet(sockPath, '/v1/logs?chainId=31337&from=1000&to=1999&pageSize=1000', { Origin: `http://${DDG}` });
      expect(logs.status).toBe(200);
      expect(logs.headers['access-control-allow-origin']).toBe(`http://${DDG}`);
      const page = JSON.parse(logs.body) as { announcements: unknown[] };
      expect(page.announcements).toHaveLength(1);
    } finally {
      await bound.close();
    }
    expect(existsSync(sockPath)).toBe(false);

    // TCP loopback target also binds and closes cleanly
    const tcpSvc = createLogsServer({ store, chainId: 31337, announcer: ANNOUNCER });
    const tcpBound = await listenLogsServer(tcpSvc.server, { host: '127.0.0.1', port: 0 });
    await tcpBound.close();
  });
});
