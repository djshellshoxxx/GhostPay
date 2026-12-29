import { describe, expect, it } from 'vitest';
import { ANNOUNCEMENT_TOPIC, CHAINS } from '@ghostpay/chain-adapters';
import {
  checkRelayerUrl,
  checkRpcUrl,
  isOnionPageOrigin,
  sanitizeSettings,
} from './settings';
import {
  DEFAULT_SCAN_PRIVACY,
  TOR_RPC_BASE_DELAY_MS,
  TOR_RPC_RETRIES,
  TOR_RPC_TIMEOUT_MS,
  checkIndexerUrl,
  checkScanEndpoint,
  fetchHttpTransport,
  openScanClients,
  planScan,
  torAwareRpcOptions,
  type OpenScanOptions,
} from './scanPrivacy';

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const V2_ONION = 'propub3r6espa33w.onion';
const BAD_CHECKSUM = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion';
const CHAIN = CHAINS.find((c) => c.chainId === 84532)!;
const ANNOUNCER = '0x55649E01B5Df198D18D95b5cc5051630cfD45564' as const;

describe('browser Tor & v3 .onion compatibility (M2c)', () => {
  it('detects canonical v3 .onion page origins and rejects clearnet, v2, bad checksum, and trailing dot', () => {
    expect(isOnionPageOrigin(`http://${DDG}`)).toBe(true);
    expect(isOnionPageOrigin(`https://${DDG}`)).toBe(true);
    expect(isOnionPageOrigin(`http://${DDG}:8080`)).toBe(true);
    expect(isOnionPageOrigin('https://ghostpay.example')).toBe(false);
    expect(isOnionPageOrigin(`http://${V2_ONION}`)).toBe(false);
    expect(isOnionPageOrigin(`http://${BAD_CHECKSUM}`)).toBe(false);
    expect(isOnionPageOrigin(`http://${DDG}.`)).toBe(false);
    expect(isOnionPageOrigin('not-a-url')).toBe(false);
  });

  it('validates canonical v3 .onion RPC URLs only when allowOnionHttp is enabled, and rejects malformed .onion always', () => {
    // Clearnet default (jsdom origin is not an onion) rejects plain http://*.onion (prevents a clearnet downgrade)
    expect(isOnionPageOrigin()).toBe(false);
    expect(() => checkRpcUrl(`http://${DDG}/rpc`)).toThrow();
    // Explicit onion context accepts canonical v3 http://*.onion and https://*.onion
    expect(checkRpcUrl(`http://${DDG}/rpc`, { allowOnionHttp: true })).toBe(`http://${DDG}/rpc`);
    expect(checkRpcUrl(`https://${DDG}/rpc`, { allowOnionHttp: true })).toBe(`https://${DDG}/rpc`);
    // No relayer in the beta: the relayer URL stays https-only even on an onion origin
    expect(() => checkRelayerUrl(`http://${DDG}`)).toThrow();
    // Always rejects clearnet http://, v2 .onion, bad-checksum .onion, trailing-dot .onion., credentials, query/fragment
    for (const bad of [
      'http://clearnet.example/rpc',
      `http://${V2_ONION}/rpc`,
      `https://${V2_ONION}/rpc`,
      `http://${BAD_CHECKSUM}/rpc`,
      `https://${BAD_CHECKSUM}/rpc`,
      `http://${DDG}./rpc`,
      `http://user:pass@${DDG}/rpc`,
    ]) {
      expect(() => checkRpcUrl(bad, { allowOnionHttp: true }), bad).toThrow();
    }
    const sanitized = sanitizeSettings(
      { rpcUrls: { '84532': `http://${DDG}/rpc` }, rpcUrlsSecondary: { '84532': `http://${DDG}/rpc2` } },
      { allowOnionHttp: true },
    );
    expect(sanitized.rpcUrls['84532']).toBe(`http://${DDG}/rpc`);
    expect(sanitized.rpcUrlsSecondary['84532']).toBe(`http://${DDG}/rpc2`);
    // Stored http onion endpoints are dropped again when the page is not an onion origin
    expect(sanitizeSettings({ rpcUrls: { '84532': `http://${DDG}/rpc` } }).rpcUrls['84532']).toBeUndefined();
  });

  it('supports canonical v3 .onion scan endpoints and indexers in tor-browser/onion mode with Tor-resilient timeouts', async () => {
    expect(() => checkScanEndpoint(`http://${DDG}/rpc`, 'tor-browser', { allowOnionHttp: false })).toThrow();
    expect(checkScanEndpoint(`http://${DDG}/rpc`, 'tor-browser', { allowOnionHttp: true })).toBe(`http://${DDG}/rpc`);
    expect(() => checkScanEndpoint(`http://${V2_ONION}/rpc`, 'tor-browser', { allowOnionHttp: true })).toThrow();

    expect(() => checkIndexerUrl(`http://${DDG}/idx`, 'tor-browser', { allowOnionHttp: false })).toThrow();
    expect(checkIndexerUrl(`http://${DDG}/idx/`, 'tor-browser', { allowOnionHttp: true })).toBe(`http://${DDG}/idx`);
    expect(() => checkIndexerUrl(`https://${BAD_CHECKSUM}/idx`, 'tor-browser', { allowOnionHttp: true })).toThrow();
    expect(() => checkIndexerUrl(`http://${DDG}/idx`, 'local-proxy', { allowOnionHttp: true })).toThrow();

    expect(torAwareRpcOptions('direct', { allowOnionHttp: false })).toEqual({});
    expect(torAwareRpcOptions('tor-browser', { allowOnionHttp: false })).toEqual({
      timeoutMs: TOR_RPC_TIMEOUT_MS,
      retries: TOR_RPC_RETRIES,
      baseDelayMs: TOR_RPC_BASE_DELAY_MS,
    });
    expect(torAwareRpcOptions('tor-browser', { allowOnionHttp: true })).toEqual({
      timeoutMs: TOR_RPC_TIMEOUT_MS,
      retries: TOR_RPC_RETRIES,
      baseDelayMs: TOR_RPC_BASE_DELAY_MS,
      allowOnionHttp: true,
    });

    const plan = planScan(
      {
        ...DEFAULT_SCAN_PRIVACY,
        transport: 'tor-browser',
        endpoints: { '84532': `http://${DDG}/rpc` },
      },
      CHAIN,
      { allowOnionHttp: true },
    );
    expect(plan.kind).toBe('ready');
    if (plan.kind !== 'ready') throw new Error('expected ready plan');
    expect(plan.allowOnionHttp).toBe(true);
    expect(plan.torResilient).toBe(true);

    const calls: string[] = [];
    const fetchImpl: OpenScanOptions['fetchImpl'] = (url) => {
      calls.push(url);
      return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x14a34' }), { status: 200 }));
    };
    const clients = await openScanClients({
      plan,
      chain: CHAIN,
      announcer: ANNOUNCER,
      appRpc: () => Promise.resolve(undefined),
      fetchImpl,
      sleep: () => Promise.resolve(),
    });
    expect(clients).toBeDefined();
    expect(calls).toEqual([`http://${DDG}/rpc`]);
  });

  it('allows canonical v3 .onion HTTP indexers only when allowOnionHttp is opted in', async () => {
    const okFetch: OpenScanOptions['fetchImpl'] = () =>
      Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await expect(
      fetchHttpTransport(okFetch).request({ url: `http://${DDG}/idx/v1/logs`, method: 'GET', timeoutMs: 5000, maxBytes: 1024 }),
    ).rejects.toThrow();
    await expect(
      fetchHttpTransport(okFetch, { allowOnionHttp: true }).request({ url: `http://${DDG}/idx/v1/logs`, method: 'GET', timeoutMs: 5000, maxBytes: 1024 }),
    ).resolves.toMatchObject({ status: 200 });
    for (const bad of [`http://${V2_ONION}/idx/v1/logs`, `http://${BAD_CHECKSUM}/idx/v1/logs`, 'http://clearnet.example/idx/v1/logs']) {
      await expect(
        fetchHttpTransport(okFetch, { allowOnionHttp: true }).request({ url: bad, method: 'GET', timeoutMs: 5000, maxBytes: 1024 }),
      ).rejects.toThrow();
    }

    const plan = planScan(
      {
        ...DEFAULT_SCAN_PRIVACY,
        transport: 'tor-browser',
        source: 'indexer',
        endpoints: { '84532': `http://${DDG}/rpc` },
        indexerUrls: { '84532': `http://${DDG}/idx` },
      },
      CHAIN,
      { allowOnionHttp: true },
    );
    expect(plan.kind).toBe('ready');
    if (plan.kind !== 'ready') throw new Error('expected ready plan');
    expect(plan.allowOnionHttp).toBe(true);
    expect(plan.indexerUrl).toBe(`http://${DDG}/idx`);

    const calls: string[] = [];
    const blockHashFor = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
    const fetchImpl: OpenScanOptions['fetchImpl'] = (url, init) => {
      calls.push(url);
      if (url === `http://${DDG}/rpc`) {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { id?: number; method?: string; params?: unknown[] };
        if (body.method === 'eth_chainId') {
          return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: '0x14a34' }), { status: 200 }));
        }
        if (body.method === 'eth_blockNumber') {
          return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: '0x1' }), { status: 200 }));
        }
        if (body.method === 'eth_getBlockByNumber') {
          const [tag] = body.params ?? [];
          const n = Number(BigInt(typeof tag === 'string' ? tag : '0x0'));
          return Promise.resolve(new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { number: `0x${n.toString(16)}`, hash: blockHashFor(n), parentHash: blockHashFor(n === 0 ? 0 : n - 1), timestamp: '0x1' },
          }), { status: 200 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: null }), { status: 200 }));
      }
      const u = new URL(url);
      const from = Number(u.searchParams.get('from'));
      const to = Math.min(Number(u.searchParams.get('to')), 1);
      const headers = [];
      for (let n = from; n <= to; n++) {
        headers.push({ number: String(n), hash: blockHashFor(n), parentHash: blockHashFor(n === 0 ? 0 : n - 1) });
      }
      return Promise.resolve(new Response(JSON.stringify({ announcements: [], headers }), { status: 200 }));
    };
    const clients = await openScanClients({
      plan,
      chain: CHAIN,
      announcer: ANNOUNCER,
      appRpc: () => Promise.resolve(undefined),
      fetchImpl,
      sleep: () => Promise.resolve(),
    });
    expect(clients).toBeDefined();
    if (clients === undefined) throw new Error('expected clients');
    const logs = await clients.scan.getLogs({
      address: ANNOUNCER,
      topics: [ANNOUNCEMENT_TOPIC, `0x${'1'.padStart(64, '0')}`],
      fromBlock: 0n,
      toBlock: 1n,
    });
    expect(logs).toEqual([]);
    expect(calls.some((u) => u.startsWith(`http://${DDG}/idx/v1/logs?chainId=84532`))).toBe(true);
  });
});
