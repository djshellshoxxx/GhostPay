// @vitest-environment jsdom
// C5-NET-3: once the consent for a direct connection has ended, the RPC client's own retry must not send the request again.
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, fetchTransport, RpcHttpError } from '@ghostpay/chain-adapters';
import { DEFAULT_SCAN_PRIVACY, SCAN_PRIVACY_KEY } from '../lib/scanPrivacy';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { makeParsed } from '../test/invoiceFixtures';
import { backedManifest } from '../test/manifestChain';
import { makeServices, renderApp, setHash } from '../test/render';
import en from '../../locales/en.json';

const privacy = (endpoint: string): string => JSON.stringify({ ...DEFAULT_SCAN_PRIVACY, transport: 'local-proxy', endpoints: { '84532': endpoint }, requireProxy: true });
const GIVEN = privacy('http://127.0.0.1:1/');
const CHANGED = privacy('http://127.0.0.1:2/');

beforeEach(() => {
  clearSession();
  localStorage.clear();
  sessionStorage.clear();
  setHash('');
});
afterEach(() => { vi.restoreAllMocks(); });

describe('Pay: consent that ends while a chain request is out', () => {
  it.each([
    ['stays as it was', false],
    ['changes in another tab, before its event arrives', false],
    ['changes in another tab', true],
  ] as const)('the scan privacy setting %s', async (what, delivered) => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    localStorage.setItem(SCAN_PRIVACY_KEY, GIVEN);
    let fail: ((error: Error) => void) | undefined;
    const sent: string[] = [];
    vi.spyOn(fetchTransport, 'send').mockImplementation((_url, body) => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      sent.push(method);
      // The first read after the handshake stays unanswered until the test lets it fail.
      if (method !== 'eth_chainId' && fail === undefined) return new Promise((_, reject) => { fail = reject; });
      return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0x14a34' : '0x' }));
    });
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    setHash(fragment);
    renderApp(makeServices({
      createRpc: (chain, url, options) => createClient(chain, url, { ...options, sleep: () => Promise.resolve() }),
      loadManifest: () => Promise.resolve({ status: 'loaded', manifest: backedManifest(84532) }),
      discoverWallets: () => Promise.resolve([]),
    }));
    expect(sent).toEqual([]);
    await userEvent.setup().click(await screen.findByRole('button', { name: en.messages['pay.direct.button'] }));
    await waitFor(() => { expect(fail).toBeDefined(); });
    const before = sent.length;

    const changes = what !== 'stays as it was';
    if (changes) localStorage.setItem(SCAN_PRIVACY_KEY, CHANGED);
    if (delivered) act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SCAN_PRIVACY_KEY, oldValue: GIVEN, newValue: CHANGED })); });
    await act(async () => { fail?.(new RpcHttpError(503)); await new Promise((resolve) => setTimeout(resolve, 50)); });

    // Without a change the client asks again, so the two refusals below are not just a missing retry.
    if (changes) expect(sent.slice(before)).toEqual([]);
    else expect(sent.slice(before)).toContain(sent[before - 1]);
  });
});
