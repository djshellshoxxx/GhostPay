// @vitest-environment jsdom
import { screen } from '@testing-library/react';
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
import { makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { makeServices, renderApp, setHash } from '../test/render';

// Pay's automatic deployment check uses the Settings RPC directly even when the scan's private path is required
// (privatePathForbidsDirect gates Scan only). The page must say so rather than imply the proxy covers it.
const TITLE = 'This check does not use the scan proxy';
const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

async function openPay(): Promise<string[]> {
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
  const methods: string[] = [];
  const rpc = withManifestChain(mockRpc(84532, (m) => (m === 'eth_getTransactionByHash' || m === 'eth_getTransactionReceipt' ? null : '0x')));
  const recorded = { ...rpc, request: (m: string, p: readonly unknown[]) => { methods.push(m); return rpc.request(m, p); } };
  const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
  setHash(fragment);
  renderApp(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(recorded) }));
  await screen.findByRole('heading', { level: 2, name: 'Review payment' }, { timeout: 15_000 });
  return methods;
}

describe('Pay discloses that its manifest check does not use the required scan proxy', () => {
  it('shows the disclosure when the scan proxy is required, and the check reads only public contracts', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'local-proxy', requireProxy: true, endpoints: { '84532': 'http://127.0.0.1:8545' } }));
    const methods = await openPay();
    expect(screen.getByText(TITLE)).toBeTruthy();
    expect(screen.getByText(/applies to scanning only/)).toBeTruthy();
    // The automatic check's reads are the ones the disclosure names: contract reads and code checks, nothing else.
    expect(methods).toContain('eth_call');
    expect(methods).toContain('eth_getCode');
    expect(methods.filter((m) => m === 'eth_call')).toHaveLength(3);
    expect(new Set(methods)).toEqual(new Set(methods.filter((m) => m === 'eth_call' || m === 'eth_getCode')));
  });

  it('shows the same disclosure when the saved scan privacy settings are unreadable (treated as required)', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, '{broken');
    await openPay();
    expect(screen.getByText(TITLE)).toBeTruthy();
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
