// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import type { RpcClient } from '@ghostpay/chain-adapters';
import { beforeEach, describe, expect, it } from 'vitest';
import en from '../../locales/en.json' with { type: 'json' };
import ar from '../../locales/ar.json' with { type: 'json' };
import es from '../../locales/es.json' with { type: 'json' };
import ja from '../../locales/ja.json' with { type: 'json' };
import { SECURITY_KEYS } from '../i18n/securityKeys';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { SCAN_PRIVACY_KEY } from '../lib/scanPrivacy';
import type { Services } from '../lib/services';
import { NOW, makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { makeServices, renderApp, setHash } from '../test/render';

// Pay's automatic deployment check (and, for a fiat-priced invoice, its price-feed reads) uses the Settings RPC
// directly even when the scan's private path is required: privatePathForbidsDirect routes only Scan through the proxy.
// The page must say so rather than imply the proxy covers it.
const TITLE = 'Paying does not use the scan proxy';
const SETTINGS_RPC = 'https://rpc.test';
/** Base Sepolia ETH / USD price feed (packages/chain-adapters/src/quote.ts). */
const ETH_USD_FEED = '0x4adc67696ba383f43dd60a9e78f2c97fbbfc7cb1';
const SEL_DECIMALS = '0x313ce567';
const SEL_LATEST_ROUND = '0xfeaf968c';
const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const word = (n: bigint): string => n.toString(16).padStart(64, '0');

interface Recorded { readonly url: string; readonly method: string; readonly params: readonly unknown[] }

/** One recording client per RPC URL, covering every RpcClient entry point, not only request(). */
function recorderFor(url: string, log: Recorded[]): RpcClient {
  const inner = withManifestChain(mockRpc(84532, (method, params) => {
    if (method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt') return null;
    const call = params[0] as { to?: string; data?: string } | undefined;
    if (method === 'eth_call' && call?.to?.toLowerCase() === ETH_USD_FEED) {
      if (call.data === SEL_DECIMALS) return `0x${word(8n)}`;
      if (call.data === SEL_LATEST_ROUND) return `0x${word(1n)}${word(3_000n * 10n ** 8n)}${word(BigInt(NOW))}${word(BigInt(NOW))}${word(1n)}`;
    }
    return '0x';
  }));
  const record = (method: string, params: readonly unknown[]): void => { log.push({ url, method, params }); };
  return {
    chainId: inner.chainId,
    request: (method, params) => { record(method, params); return inner.request(method, params); },
    blockNumber: () => { record('eth_blockNumber', []); return inner.blockNumber(); },
    getBlock: (n) => { record('eth_getBlockByNumber', [n]); return inner.getBlock(n); },
    getLogs: (f) => { record('eth_getLogs', [f]); return inner.getLogs(f); },
  };
}

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

async function openPay(patch: Parameters<typeof makeParsed>[0] = { token: 'native', tokenAmount: '0.5' }): Promise<Recorded[]> {
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': SETTINGS_RPC } }));
  const log: Recorded[] = [];
  const { fragment } = await makeParsed(patch);
  setHash(fragment);
  renderApp(makeServices({ loadManifest: loaded, createRpc: (_chain, url) => Promise.resolve(recorderFor(url, log)) }));
  await screen.findByRole('heading', { level: 2, name: 'Review payment' }, { timeout: 15_000 });
  // The review is complete only once the automatic check has run: wait for the payment context, not just the heading.
  await screen.findByText('Seller receives (net)', {}, { timeout: 15_000 });
  return log;
}

/** Every eth_call target and eth_getCode address is a public GhostPay deployment contract (or an allowed extra). */
function expectPublicContractReads(log: readonly Recorded[], extra: readonly string[] = []): void {
  const m = backedManifest(84532);
  const allowed = new Set([m.router, m.sweepRelayer, m.announcer, ...(m.policy === undefined ? [] : [m.policy.implementation, m.policy.factory]), ...extra]
    .map((a) => a.toLowerCase()));
  expect(new Set(log.map((r) => r.url))).toEqual(new Set([`${SETTINGS_RPC}/`])); // the normalized Settings RPC only
  expect(new Set(log.map((r) => r.method))).toEqual(new Set(['eth_call', 'eth_getCode']));
  for (const r of log) {
    const target = r.method === 'eth_call' ? (r.params[0] as { to: string }).to : (r.params[0] as string);
    expect(allowed.has(target.toLowerCase()), `${r.method} ${target}`).toBe(true);
  }
}

describe('Pay discloses that paying does not use the required scan proxy', () => {
  it('shows the disclosure when the scan proxy is required, and the check reads only public contracts', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'local-proxy', requireProxy: true, endpoints: { '84532': 'http://127.0.0.1:8545' } }));
    const log = await openPay();
    expect(screen.getByText(TITLE)).toBeTruthy();
    expect(screen.getByText(/only scanning uses it/)).toBeTruthy();
    // A fixed-token invoice: three router reads and the code checks the disclosure names, nothing else.
    expect(log.filter((r) => r.method === 'eth_call')).toHaveLength(3);
    expect(log.some((r) => r.method === 'eth_getCode')).toBe(true);
    expectPublicContractReads(log);
  });

  it('for a fiat-priced invoice also discloses and makes exactly the two price-feed reads it names', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'local-proxy', requireProxy: true, endpoints: { '84532': 'http://127.0.0.1:8545' } }));
    const log = await openPay({ amountMode: 'fiat_quote', token: 'native' });
    expect(screen.getByText(TITLE)).toBeTruthy();
    const calls = log.filter((r) => r.method === 'eth_call');
    expect(calls).toHaveLength(5);
    const feed = calls.filter((r) => (r.params[0] as { to: string }).to.toLowerCase() === ETH_USD_FEED);
    expect(feed.map((r) => (r.params[0] as { data: string }).data).sort()).toEqual([SEL_DECIMALS, SEL_LATEST_ROUND].sort());
    expectPublicContractReads(log, [ETH_USD_FEED]);
  });

  it('shows the same disclosure when the saved scan privacy settings are unreadable (treated as required)', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, '{broken');
    const log = await openPay();
    expect(screen.getByText(TITLE)).toBeTruthy();
    // Pinned like the required-proxy case. The stub client skips the real client's eth_chainId check (rpc.ts checkChain).
    expect(log.filter((r) => r.method === 'eth_call')).toHaveLength(3);
    expectPublicContractReads(log);
  });

  it('does not show it when the scan proxy is not required', async () => {
    await openPay();
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getByText('What becomes public')).toBeTruthy();
  });

  it('has the keys in every catalog and classifies them as security disclosures', () => {
    for (const key of ['pay.manifestCheck.title', 'pay.manifestCheck.body'] as const) {
      for (const catalog of [en, es, ja, ar]) expect(typeof catalog.messages[key], key).toBe('string');
      expect(SECURITY_KEYS.has(key), key).toBe(true);
    }
    expect(en.messages['pay.manifestCheck.body']).not.toMatch(/anonym|unlinkab|private path protects|hidden from/i);
  });
});
