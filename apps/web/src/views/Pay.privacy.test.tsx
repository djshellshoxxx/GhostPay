// @vitest-environment jsdom
// Behind a required private path, checkout contacts the Settings RPCs only after an explicit click, for that invoice and
// the RPC and scan privacy settings it was given under.
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readAttempts } from '../lib/duplicateAttemptJournal';
import type { InvoiceForm } from '../lib/invoiceCreate';
import { DEFAULT_SCAN_PRIVACY, SCAN_PRIVACY_KEY, type ScanPrivacySettings } from '../lib/scanPrivacy';
import type { Services } from '../lib/services';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { WalletInfo } from '../lib/wallet';
import { makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { makeServices, renderApp, setHash } from '../test/render';
import { approveWalletDisclosure, useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';
import en from '../../locales/en.json';

const RPC = 'https://rpc.test';
const BASE = { rpcUrls: { '84532': RPC }, rpcUrlsSecondary: { '84532': 'https://second.test' } };
const PRIVATE: Partial<ScanPrivacySettings> = { transport: 'local-proxy', endpoints: { '84532': 'http://127.0.0.1:1/' }, requireProxy: true };
const ALLOW = en.messages['pay.direct.button'];
const ALLOW_SECOND = en.messages['pay.direct.buttonSecond'];
const WARNING = en.messages['pay.direct.warning'];
const WARNING_SECOND = en.messages['pay.direct.warningSecond'];
const BLOCKED = en.messages['pay.direct.blocked'];
const NATIVE: Partial<InvoiceForm> = { token: 'native', tokenAmount: '0.5' };

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

const requirePrivatePath = (): void => { window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ ...DEFAULT_SCAN_PRIVACY, ...PRIVATE })); };
const settle = (): Promise<void> => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
const continueButton = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' });

/** What this tab sees when another one saves `key`. */
const saveElsewhere = (key: string, value: object): void => {
  window.localStorage.setItem(key, JSON.stringify(value));
  window.dispatchEvent(new StorageEvent('storage', { key }));
};
const savePrivacy = (patch: Partial<ScanPrivacySettings>): void => { saveElsewhere(SCAN_PRIVACY_KEY, { ...DEFAULT_SCAN_PRIVACY, ...PRIVATE, ...patch }); };

async function open(form: Partial<InvoiceForm> = NATIVE, secondUnavailable = false, onRequest?: (url: string) => void) {
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(BASE));
  const { fragment } = await makeParsed(form);
  const wallet = new MockWallet();
  const requests: string[] = [];
  const createRpc = vi.fn<Services['createRpc']>((_chain, url) => {
    if (secondUnavailable && url === 'https://second.test/') return Promise.reject(new Error('secondary unavailable'));
    const rpc = withManifestChain(mockRpc(84532, (m) => m === 'eth_chainId' ? '0x14a34' : (m === 'eth_getTransactionByHash' || m === 'eth_getTransactionReceipt' ? null : '0x')));
    return Promise.resolve({ ...rpc, request: (method: string, params: readonly unknown[]) => { requests.push(method); onRequest?.(url); return rpc.request(method, params); } });
  });
  const info: WalletInfo = { id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: wallet };
  setHash(fragment);
  const view = renderApp(makeServices({ createRpc, loadManifest: () => Promise.resolve({ status: 'loaded', manifest: backedManifest(84532) }), discoverWallets: () => Promise.resolve([info]) }));
  return { view, wallet, requests, user: userEvent.setup(), opened: (): string[] => createRpc.mock.calls.map((call) => call[1]) };
}

async function toWallet(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await waitFor(() => { expect(continueButton().disabled).toBe(false); });
  await user.click(continueButton());
  await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
  await screen.findByRole('button', { name: 'Prepare payment' });
}

describe('Pay behind a required private path', () => {
  useAutoApprovedWalletDisclosures();

  it('contacts no Settings RPC when an invoice link is opened and shows the direct-connection warning', async () => {
    requirePrivatePath();
    const m = await open();
    expect(await screen.findByText(WARNING, { exact: false })).toBeTruthy();
    await settle();
    expect(m.opened()).toEqual([]);
    expect(m.requests).toEqual([]);
    expect(continueButton().disabled).toBe(true);
  });

  it('holds back too on a direct transport, and keeps the second RPC cross-check that its warning names', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ ...DEFAULT_SCAN_PRIVACY, transport: 'direct', requireProxy: true }));
    const m = await open();
    expect(await screen.findByText(WARNING_SECOND, { exact: false })).toBeTruthy();
    await settle();
    expect(m.opened()).toEqual([]);
    expect(m.requests).toEqual([]);
    await m.user.click(screen.getByRole('button', { name: ALLOW_SECOND }));
    await waitFor(() => { expect(continueButton().disabled).toBe(false); });
    expect(m.opened()).toEqual([`${RPC}/`, 'https://second.test/']);
  });

  it('does not use a one-provider warning to authorize two before the storage event arrives', async () => {
    requirePrivatePath();
    const m = await open();
    const allow = await screen.findByRole('button', { name: ALLOW });
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ ...DEFAULT_SCAN_PRIVACY, transport: 'direct', requireProxy: true }));
    fireEvent.click(allow);
    await settle();
    expect(m.opened()).toEqual([]);
    expect(screen.getByText(WARNING_SECOND, { exact: false })).toBeTruthy();
    expect(continueButton().disabled).toBe(true);
  });

  it('stops a second client mid-check if consent changes before the storage event', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ ...DEFAULT_SCAN_PRIVACY, requireProxy: true }));
    let secondCalls = 0;
    const m = await open(NATIVE, false, (url) => {
      if (url === 'https://second.test/' && ++secondCalls === 1) requirePrivatePath();
    });
    await m.user.click(await screen.findByRole('button', { name: ALLOW_SECOND }));
    await waitFor(() => { expect(secondCalls).toBeGreaterThan(0); });
    await settle();
    expect(secondCalls).toBe(1);
    expect(continueButton().disabled).toBe(true);
  });

  it('does not reuse a proxy-only check for a direct payment when the second provider is unavailable', async () => {
    requirePrivatePath();
    const m = await open(NATIVE, true);
    await m.user.click(await screen.findByRole('button', { name: ALLOW }));
    await toWallet(m.user);
    await m.user.click(screen.getByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    act(() => { savePrivacy({ transport: 'direct', endpoints: {} }); });
    expect(m.opened()).toEqual([`${RPC}/`]);
    await m.user.click(await screen.findByRole('button', { name: ALLOW_SECOND }));
    const send = screen.queryByRole('button', { name: 'Send payment in my wallet' });
    if (send) await m.user.click(send);
    await waitFor(() => { expect(m.opened()).toContain('https://second.test/'); });
    await settle();
    expect(m.wallet.sent).toBeUndefined();
    expect(readAttempts()).toHaveLength(0);
  });

  it('sends nothing more on an already built client once another tab removes the Settings RPC', async () => {
    requirePrivatePath();
    let removed = false;
    const m = await open(NATIVE, false, () => {
      if (removed) return;
      removed = true;
      saveElsewhere(SETTINGS_KEY, { ...BASE, rpcUrls: {} });
    });
    await m.user.click(await screen.findByRole('button', { name: ALLOW }));
    await waitFor(() => { expect(m.requests.length).toBeGreaterThan(0); });
    await settle();
    expect(m.requests).toHaveLength(1);
  });

  it('checks the chain through the Settings RPC only after the click, never the second RPC, and saves nothing', async () => {
    requirePrivatePath();
    const m = await open();
    const stored = JSON.stringify([{ ...window.localStorage }, { ...window.sessionStorage }]);
    await m.user.click(await screen.findByRole('button', { name: ALLOW }));
    await waitFor(() => { expect(continueButton().disabled).toBe(false); });
    expect(m.opened()).toEqual([`${RPC}/`]);
    expect(m.requests.length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: ALLOW })).toBeNull();
    expect(JSON.stringify([{ ...window.localStorage }, { ...window.sessionStorage }])).toBe(stored);
  });

  it('asks again for a different invoice', async () => {
    requirePrivatePath();
    const m = await open();
    await m.user.click(await screen.findByRole('button', { name: ALLOW }));
    await waitFor(() => { expect(continueButton().disabled).toBe(false); });
    const sent = m.requests.length;
    const other = await makeParsed({ ...NATIVE, tokenAmount: '0.7' });
    act(() => { setHash(other.fragment); window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(await screen.findByRole('button', { name: ALLOW })).toBeTruthy();
    await settle();
    expect(m.requests).toHaveLength(sent);
    expect(continueButton().disabled).toBe(true);
  });

  it('asks again when the Settings RPC changes', async () => {
    requirePrivatePath();
    const m = await open();
    await m.user.click(await screen.findByRole('button', { name: ALLOW }));
    await waitFor(() => { expect(continueButton().disabled).toBe(false); });
    const sent = m.requests.length;
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...BASE, rpcUrls: { '84532': 'https://other.test' } }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
    expect(await screen.findByRole('button', { name: ALLOW })).toBeTruthy();
    await settle();
    expect(m.opened()).toEqual([`${RPC}/`]);
    expect(m.requests).toHaveLength(sent);
  });

  it('does not quote a gas buffer before the click', async () => {
    requirePrivatePath();
    const m = await open({});
    await screen.findByRole('button', { name: ALLOW });
    fireEvent.click(screen.getByRole('checkbox', { name: en.messages['pay.buffer.label'] }));
    await settle();
    expect(m.opened()).toEqual([]);
    expect(m.requests).toEqual([]);
  });

  it('refuses Prepare once another tab requires the private path, until the click', async () => {
    const m = await open();
    await toWallet(m.user);
    const sent = m.requests.length;
    requirePrivatePath();
    await m.user.click(screen.getByRole('button', { name: 'Prepare payment' }));
    expect(await screen.findByText(BLOCKED)).toBeTruthy();
    expect(m.requests).toHaveLength(sent);
    await m.user.click(screen.getByRole('button', { name: ALLOW }));
    await m.user.click(screen.getByRole('button', { name: 'Prepare payment' }));
    expect(await screen.findByRole('heading', { name: 'Final check before your wallet' })).toBeTruthy();
  });

  it('refuses Send once another tab requires the private path, without asking the wallet', async () => {
    const m = await open();
    await toWallet(m.user);
    await m.user.click(screen.getByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    const sent = m.requests.length;
    requirePrivatePath();
    await m.user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    expect(await screen.findByText(BLOCKED)).toBeTruthy();
    expect(screen.getByRole('button', { name: ALLOW })).toBeTruthy();
    expect(m.requests).toHaveLength(sent);
    expect(m.wallet.sent).toBeUndefined();
  });

  it('runs the chain check by itself when another tab turns the requirement off', async () => {
    requirePrivatePath();
    await open();
    await screen.findByRole('button', { name: ALLOW });
    act(() => { savePrivacy({ requireProxy: false }); });
    await waitFor(() => { expect(continueButton().disabled).toBe(false); });
    expect(screen.queryByRole('button', { name: ALLOW })).toBeNull();
  });

  it('does not revive a click when another tab turns the requirement off and on again', async () => {
    requirePrivatePath();
    const m = await open();
    await m.user.click(await screen.findByRole('button', { name: ALLOW }));
    await waitFor(() => { expect(continueButton().disabled).toBe(false); });
    act(() => { savePrivacy({ requireProxy: false }); savePrivacy({}); });
    expect(await screen.findByRole('button', { name: ALLOW })).toBeTruthy();
  });

  it('keeps the click when another tab saves an RPC for a different chain', async () => {
    requirePrivatePath();
    const m = await open();
    await m.user.click(await screen.findByRole('button', { name: ALLOW }));
    await waitFor(() => { expect(continueButton().disabled).toBe(false); });
    const next = JSON.stringify({ ...BASE, rpcUrls: { ...BASE.rpcUrls, '11155111': 'https://other.test' } });
    act(() => {
      window.localStorage.setItem(SETTINGS_KEY, next);
      window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY, oldValue: JSON.stringify(BASE), newValue: next }));
    });
    await settle();
    expect(screen.queryByRole('button', { name: ALLOW })).toBeNull();
  });

  it.each([true, false])('requires a new two-provider review before sending when the private exception ends (event delivered: %s)', async (delivered) => {
    requirePrivatePath();
    const m = await open(NATIVE, true);
    await m.user.click(await screen.findByRole('button', { name: ALLOW }));
    await toWallet(m.user);
    await m.user.click(screen.getByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    expect(m.opened()).toEqual([`${RPC}/`]);
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ ...DEFAULT_SCAN_PRIVACY, transport: 'tor-browser', requireProxy: true }));
    if (delivered) act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SCAN_PRIVACY_KEY })); });
    const send = screen.queryByRole('button', { name: 'Send payment in my wallet' });
    if (send) await m.user.click(send);
    await settle();
    expect(m.wallet.sent).toBeUndefined();
    await waitFor(() => { expect(m.opened()).toContain('https://second.test/'); });
    expect(screen.queryByRole('button', { name: 'Send payment in my wallet' })).toBeNull();
    expect(continueButton().disabled).toBe(true);
  });

  it('keeps checking automatically when the private path is not required', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ ...DEFAULT_SCAN_PRIVACY, ...PRIVATE, requireProxy: false }));
    const m = await open();
    await waitFor(() => { expect(continueButton().disabled).toBe(false); });
    expect(m.requests.length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: ALLOW })).toBeNull();
  });
});

describe('Pay while the transaction disclosure is open', () => {
  const twoProviders = { ...DEFAULT_SCAN_PRIVACY, transport: 'tor-browser', requireProxy: true };

  async function connect(route: 'private' | 'both' | 'rechecked') {
    if (route !== 'both') requirePrivatePath();
    const m = await open(NATIVE, route === 'private');
    if (route !== 'both') await m.user.click(await screen.findByRole('button', { name: ALLOW }));
    await waitFor(() => { expect(continueButton().disabled).toBe(false); });
    if (route === 'rechecked') {
      act(() => { saveElsewhere(SCAN_PRIVACY_KEY, twoProviders); });
      await waitFor(() => { expect(m.opened()).toContain('https://second.test/'); });
      await waitFor(() => { expect(continueButton().disabled).toBe(false); });
    }
    await m.user.click(continueButton());
    await m.user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await approveWalletDisclosure(m.user, 'eth_requestAccounts');
    return m;
  }

  async function pendingPayment(route: 'private' | 'both' | 'rechecked' = 'private') {
    const m = await connect(route);
    await m.user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    expect(m.opened().includes('https://second.test/')).toBe(route !== 'private');
    await m.user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    await screen.findByRole('dialog', { name: 'Review wallet disclosure' });
    expect(m.wallet.sent).toBeUndefined();
    return m;
  }

  async function expectRefusal(m: Awaited<ReturnType<typeof pendingPayment>>) {
    const before = m.requests.length;
    await approveWalletDisclosure(m.user, 'eth_sendTransaction');
    const warning = en.messages['pay.error.reviewChanged'];
    await waitFor(() => { expect(m.wallet.sent !== undefined || screen.queryByText(warning) !== null).toBe(true); });
    expect(m.wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(0);
    expect(screen.getByText(warning)).toBeTruthy();
    expect(m.requests).toHaveLength(before);
    expect(readAttempts()).toHaveLength(0);
  }

  it.each([
    ['a second provider becomes required', 'private', SCAN_PRIVACY_KEY, twoProviders],
    ['the primary changes', 'both', SETTINGS_KEY, { ...BASE, rpcUrls: { '84532': 'https://other.test' } }],
    ['the secondary changes', 'both', SETTINGS_KEY, { ...BASE, rpcUrlsSecondary: { '84532': 'https://other.test' } }],
    ['the private path becomes required', 'both', SCAN_PRIVACY_KEY, { ...DEFAULT_SCAN_PRIVACY, ...PRIVATE }],
  ] as const)('refuses when %s before the storage event arrives', async (_change, route, key, value) => {
    const m = await pendingPayment(route);
    // The new value is readable before this tab receives the storage event.
    window.localStorage.setItem(key, JSON.stringify(value));
    await expectRefusal(m);
  });

  it('checks again if the second provider becomes required during the final wallet account check', async () => {
    const m = await pendingPayment();
    const request = m.wallet.request.bind(m.wallet);
    vi.spyOn(m.wallet, 'request').mockImplementation((args) => {
      if (args.method === 'eth_accounts') window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify(twoProviders));
      return request(args);
    });
    await expectRefusal(m);
  });

  it('blocks checkout with the unreadable privacy settings notice before offering direct connection and recovers once saved', async () => {
    const unreadable = en.messages['scanPrivacy.blocked.settingsUnreadable'];
    window.localStorage.setItem(SCAN_PRIVACY_KEY, '{');
    const m = await open();
    expect(await screen.findByText(unreadable)).toBeTruthy();
    expect(screen.queryByRole('button', { name: ALLOW })).toBeNull();
    expect(screen.queryByRole('button', { name: ALLOW_SECOND })).toBeNull();
    await settle();
    expect(m.opened()).toEqual([]);
    expect(m.requests).toEqual([]);
    expect(continueButton().disabled).toBe(true);

    act(() => { saveElsewhere(SCAN_PRIVACY_KEY, { ...DEFAULT_SCAN_PRIVACY, requireProxy: false }); });
    await waitFor(() => { expect(continueButton().disabled).toBe(false); });
    expect(screen.queryByText(unreadable)).toBeNull();
  });

  it('refuses a stale direct-connection click if scan privacy becomes unreadable before the storage event arrives', async () => {
    requirePrivatePath();
    const m = await open();
    const allow = await screen.findByRole('button', { name: ALLOW });
    window.localStorage.setItem(SCAN_PRIVACY_KEY, '{');
    fireEvent.click(allow);
    expect(await screen.findByText(en.messages['scanPrivacy.blocked.settingsUnreadable'])).toBeTruthy();
    await settle();
    expect(m.opened()).toEqual([]);
    expect(m.requests).toEqual([]);
    expect(continueButton().disabled).toBe(true);
  });

  it.each([SETTINGS_KEY, SCAN_PRIVACY_KEY])('refuses if the browser stops allowing reads of %s', async (key) => {
    const m = await pendingPayment();
    const local = window.localStorage.getItem.bind(window.localStorage);
    const session = window.sessionStorage.getItem.bind(window.sessionStorage);
    const blocked = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
      if (this === window.sessionStorage) return session(k);
      if (k === key) throw new DOMException('unavailable', 'SecurityError');
      return local(k);
    });
    try { await expectRefusal(m); } finally { blocked.mockRestore(); }
  });

  it.each([
    ['the unchanged private route', 'private'],
    ['the same two providers after a theme-only save', 'both'],
    ['two providers after a fresh review', 'rechecked'],
  ] as const)('allows %s', async (_scenario, route) => {
    const m = await pendingPayment(route);
    if (route === 'both') window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...BASE, theme: 'light' }));
    await approveWalletDisclosure(m.user, 'eth_sendTransaction');
    await screen.findByRole('heading', { name: 'Submitted' });
    expect(m.wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it('keeps the hash when the second provider becomes eligible after dispatch', async () => {
    const m = await pendingPayment();
    const request = m.wallet.request.bind(m.wallet);
    vi.spyOn(m.wallet, 'request').mockImplementation((args) => {
      const response = request(args);
      if (args.method === 'eth_sendTransaction') window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify(twoProviders));
      return response;
    });
    await approveWalletDisclosure(m.user, 'eth_sendTransaction');
    const hash = `0x${'9'.repeat(64)}`;
    await waitFor(() => { expect(document.body.textContent).toContain(hash); });
    expect(readAttempts().filter((attempt) => attempt.hash === hash)).toHaveLength(1);
    expect(m.wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
  });
});
