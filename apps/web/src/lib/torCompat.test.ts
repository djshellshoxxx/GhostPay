import { describe, expect, it, vi } from 'vitest';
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
} from './scanPrivacy';
import { requestQuote, submitSweep, type FetchFn } from './relayerClient';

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

  it('validates canonical v3 .onion RPC and relayer URLs only when allowOnionHttp is enabled, and rejects malformed .onion always', () => {
    // Clearnet default rejects plain http://*.onion (prevents mixed-content/clearnet downgrade)
    expect(() => checkRpcUrl(`http://${DDG}/rpc`)).toThrow();
    expect(() => checkRelayerUrl(`http://${DDG}`)).toThrow();
    // Explicit onion context accepts canonical v3 http://*.onion and https://*.onion
    expect(checkRpcUrl(`http://${DDG}/rpc`, { allowOnionHttp: true })).toBe(`http://${DDG}/rpc`);
    expect(checkRelayerUrl(`http://${DDG}/api/`, { allowOnionHttp: true })).toBe(`http://${DDG}/api`);
    expect(checkRelayerUrl(`https://${DDG}/`, { allowOnionHttp: true })).toBe(`https://${DDG}`);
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
      expect(() => checkRelayerUrl(bad, { allowOnionHttp: true }), bad).toThrow();
    }
    const sanitized = sanitizeSettings(
      { rpcUrls: { '84532': `http://${DDG}/rpc` }, relayerUrl: `http://${DDG}/relay/` },
      { allowOnionHttp: true },
    );
    expect(sanitized.rpcUrls['84532']).toBe(`http://${DDG}/rpc`);
    expect(sanitized.relayerUrl).toBe(`http://${DDG}/relay`);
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
    const fetchImpl: FetchFn = (url) => {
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

  it('honors custom Tor-aware timeoutMs in requestQuote and submitSweep without auto-retrying submitSweep', async () => {
    vi.useFakeTimers();
    try {
      let quoteAttempts = 0;
      const hangingFetch: FetchFn = (_url, init) => {
        quoteAttempts++;
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      };
      const qPromise = requestQuote(
        'https://relay.example',
        {
          chainId: 84532,
          token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
          owner: '0x5555555555555555555555555555555555555555',
          destination: '0x6666666666666666666666666666666666666666',
          amount: 1000n,
        },
        hangingFetch,
        { timeoutMs: 25_000 },
      );
      let quoteSettled = false;
      const qCaught = qPromise.catch((e: unknown) => {
        quoteSettled = true;
        return e;
      });
      // Should NOT have timed out at clearnet 15s (or 20s)
      await vi.advanceTimersByTimeAsync(20_000);
      expect(quoteSettled).toBe(false);
      expect(quoteAttempts).toBe(1);
      // Times out at 25s
      await vi.advanceTimersByTimeAsync(6_000);
      expect(quoteSettled).toBe(true);
      expect(await qCaught).toBeInstanceOf(Error);
      expect(quoteAttempts).toBe(1);

      let sweepAttempts = 0;
      const sweepFetch: FetchFn = (_url, init) => {
        sweepAttempts++;
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      };
      const sPromise = submitSweep(
        'https://relay.example',
        {
          chainId: 84532,
          sweep: {
            token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
            owner: '0x5555555555555555555555555555555555555555',
            destination: '0x6666666666666666666666666666666666666666',
            feeTo: '0x7777777777777777777777777777777777777777',
            amount: 1000n,
            fee: 10n,
            deadline: 1_900_000_000n,
            nonce: 1n,
          },
          sweepSig: `0x${'11'.repeat(65)}`,
          quoteToken: 'tok',
        },
        sweepFetch,
        { timeoutMs: 30_000 },
      );
      const sCaught = sPromise.catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await sCaught).toBeInstanceOf(Error);
      // Must NEVER auto-retry a timed-out sweep submission
      expect(sweepAttempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
