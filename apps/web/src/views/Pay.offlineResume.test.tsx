// @vitest-environment jsdom
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppLean } from '../AppLean';
import { readAttempts } from '../lib/duplicateAttemptJournal';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { MockWallet } from '../test/mockWallet';
import { mockRpc } from '../test/mockRpc';
import { makeServices, renderWith, setHash } from '../test/render';
import { approveWalletDisclosure } from '../test/walletDisclosure';

const send = 'Send payment in my wallet';
const retry = 'Retry chain verification';
const proceed = (): HTMLButtonElement => screen.getByRole('button', { name: 'Continue' });
let online: boolean;

beforeEach(() => {
  clearSession();
  localStorage.clear();
  sessionStorage.clear();
  online = true;
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
});
afterEach(() => { vi.restoreAllMocks(); clearSession(); });

// No native offline event arrives while the page is suspended.
function sample(event: 'pageshow' | 'focus' | 'visibilitychange' | 'resume', connected: boolean): void {
  online = connected;
  const target = event === 'resume' || event === 'visibilitychange' ? document : window;
  target.dispatchEvent(new Event(event));
}

async function openCheckout(ready = Promise.resolve()) {
  const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5', encrypt: false });
  const wallet = new MockWallet();
  const rpc = withManifestChain(mockRpc(84532, (method) =>
    method === 'eth_chainId' ? '0x14a34' : method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt' ? null : '0x'));
  const request = vi.spyOn(rpc, 'request');
  const createRpc = vi.fn(async () => { await ready; return rpc; });
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
  setHash(fragment);
  renderWith(<AppLean />, makeServices({
    createRpc, loadManifest: () => Promise.resolve({ status: 'loaded', manifest: backedManifest(84532) }),
    discoverWallets: () => Promise.resolve([{ id: 'mock', kind: 'eip6963', name: 'Mock Wallet', provider: wallet }]),
  }));
  return { user: userEvent.setup(), wallet, request, createRpc };
}

async function prepare() {
  const checkout = await openCheckout();
  const { user } = checkout;
  await waitFor(() => { expect(proceed().disabled).toBe(false); });
  await user.click(proceed());
  await user.click(await screen.findByRole('button', { name: 'Connect Mock Wallet' }));
  await approveWalletDisclosure(user, 'eth_requestAccounts');
  await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
  await screen.findByRole('button', { name: send });
  return checkout;
}

it.each(['resume', 'focus'] as const)('withdraws an unsent public payment on offline %s and requires a new chain check', async (event) => {
  const { user, wallet, request } = await prepare();
  const reads = request.mock.calls.length;
  act(() => { sample('focus', true); });
  expect(screen.getByRole<HTMLButtonElement>('button', { name: send }).disabled).toBe(false);
  act(() => { sample(event, false); });
  expect(screen.getByText(/Your browser is offline/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: send })).toBeNull();
  expect(screen.queryByRole('button', { name: retry })).toBeNull();
  act(() => { sample('pageshow', true); });
  expect(proceed().disabled).toBe(true);
  expect(request).toHaveBeenCalledTimes(reads);
  await user.click(screen.getByRole('button', { name: retry }));
  await waitFor(() => { expect(proceed().disabled).toBe(false); });
  expect(request.mock.calls.length).toBeGreaterThan(reads);
  expect(wallet.sent).toBeUndefined();
  expect(readAttempts()).toEqual([]);
});

it('rejects a disclosure spanning an offline sample even if connectivity returns before React renders', async () => {
  const { user, wallet } = await prepare();
  await user.click(screen.getByRole('button', { name: send }));
  await screen.findByRole('dialog', { name: 'Review wallet disclosure' });
  act(() => { sample('visibilitychange', false); sample('focus', true); });
  await approveWalletDisclosure(user, 'eth_sendTransaction');
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  // Closing the disclosure precedes the asynchronous pre-send checks. Wait for their outcome.
  await waitFor(() => { expect(wallet.sent !== undefined || screen.queryByRole('button', { name: retry }) !== null).toBe(true); });
  expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toEqual([]);
  expect(readAttempts()).toEqual([]);
  expect(await screen.findByRole('button', { name: retry })).toBeTruthy();
  expect(proceed().disabled).toBe(true);
});

it('discards an in-flight chain check if the page returns offline before the result arrives', async () => {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const { createRpc, request } = await openCheckout(ready);
  await waitFor(() => { expect(createRpc).toHaveBeenCalled(); });
  act(() => { sample('pageshow', false); sample('focus', true); });
  await act(async () => { release(); await ready; });
  expect(request).not.toHaveBeenCalled();
  expect(proceed().disabled).toBe(true);
  expect(screen.getByRole('button', { name: retry })).toBeTruthy();
});

it('preserves a submitted payment and its attempt across offline focus and recovery', async () => {
  const { user, wallet } = await prepare();
  await user.click(screen.getByRole('button', { name: send }));
  await approveWalletDisclosure(user, 'eth_sendTransaction');
  const submitted = await screen.findByRole('heading', { name: 'Submitted' });
  const attempts = readAttempts();
  expect(attempts).toHaveLength(1);
  act(() => { sample('focus', false); });
  expect(screen.getByRole('heading', { name: 'Submitted' })).toBe(submitted);
  act(() => { sample('resume', true); });
  expect(screen.getByRole('heading', { name: 'Submitted' })).toBe(submitted);
  expect(screen.queryByRole('button', { name: retry })).toBeNull();
  expect(screen.queryByRole('button', { name: send })).toBeNull();
  expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
  expect(readAttempts()).toEqual(attempts);
});
