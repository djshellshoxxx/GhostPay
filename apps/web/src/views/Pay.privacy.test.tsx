// @vitest-environment jsdom
// Behind a required private path, checkout contacts the Settings RPC only after an explicit click, for that invoice and
// the RPC and scan privacy settings it was given under.
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';
import en from '../../locales/en.json';

const RPC = 'https://rpc.test';
const BASE = { rpcUrls: { '84532': RPC }, rpcUrlsSecondary: { '84532': 'https://second.test' } };
const PRIVATE: Partial<ScanPrivacySettings> = { transport: 'local-proxy', endpoints: { '84532': 'http://127.0.0.1:1/' }, requireProxy: true };
const ALLOW = en.messages['pay.direct.button'];
const WARNING = en.messages['pay.direct.warning'];
const BLOCKED = en.messages['pay.direct.blocked'];
const NATIVE: Partial<InvoiceForm> = { token: 'native', tokenAmount: '0.5' };

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});
useAutoApprovedWalletDisclosures();

const requirePrivatePath = (): void => { window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ ...DEFAULT_SCAN_PRIVACY, ...PRIVATE })); };
const settle = (): Promise<void> => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
const continueButton = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' });

/** What this tab sees when another one saves `key`. */
const saveElsewhere = (key: string, value: object): void => {
  window.localStorage.setItem(key, JSON.stringify(value));
  window.dispatchEvent(new StorageEvent('storage', { key }));
};
const savePrivacy = (patch: Partial<ScanPrivacySettings>): void => { saveElsewhere(SCAN_PRIVACY_KEY, { ...DEFAULT_SCAN_PRIVACY, ...PRIVATE, ...patch }); };

async function open(form: Partial<InvoiceForm> = NATIVE, secondUnavailable = false) {
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(BASE));
  const { fragment } = await makeParsed(form);
  const wallet = new MockWallet();
  const requests: string[] = [];
  const createRpc = vi.fn<Services['createRpc']>((_chain, url) => {
    if (secondUnavailable && url === 'https://second.test/') return Promise.reject(new Error('secondary unavailable'));
    const rpc = withManifestChain(mockRpc(84532, (m) => (m === 'eth_getTransactionByHash' || m === 'eth_getTransactionReceipt' ? null : '0x')));
    return Promise.resolve({ ...rpc, request: (method: string, params: readonly unknown[]) => { requests.push(method); return rpc.request(method, params); } });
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
  it('contacts no Settings RPC when an invoice link is opened and shows the direct-connection warning', async () => {
    requirePrivatePath();
    const m = await open();
    expect(await screen.findByText(WARNING, { exact: false })).toBeTruthy();
    await settle();
    expect(m.opened()).toEqual([]);
    expect(m.requests).toEqual([]);
    expect(continueButton().disabled).toBe(true);
  });

  it('holds back too when the path is required but the transport is still direct', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ ...DEFAULT_SCAN_PRIVACY, transport: 'direct', requireProxy: true }));
    const m = await open();
    expect(await screen.findByText(WARNING, { exact: false })).toBeTruthy();
    await settle();
    expect(m.opened()).toEqual([]);
    expect(m.requests).toEqual([]);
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
