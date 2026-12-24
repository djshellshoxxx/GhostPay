import { describe, expect, it } from 'vitest';
import { CHAINS } from '@ghostpay/chain-adapters';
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
});
