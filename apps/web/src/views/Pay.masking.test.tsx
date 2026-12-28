// @vitest-environment jsdom
// Adapted from 74dccc419 for the detached privacy portal and explicit wallet disclosures.
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLean } from '../AppLean';
import * as payExec from '../lib/payExec';
import { resetPrivacyModeForTests } from '../lib/privacyMode';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { makeServices, renderWith, setHash } from '../test/render';
import { approveWalletDisclosure } from '../test/walletDisclosure';

const FINAL = 'Final check before your wallet';
const SEND = 'Send payment in my wallet';

beforeEach(() => {
  clearSession();
  resetPrivacyModeForTests();
  localStorage.clear();
  sessionStorage.clear();
  setHash('');
});
afterEach(() => { vi.restoreAllMocks(); resetPrivacyModeForTests(); clearSession(); });

async function connected() {
  const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
  const wallet = new MockWallet();
  const inner = mockRpc(84532, (method) =>
    method === 'eth_chainId' ? '0x14a34' :
    method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt' ? null : '0x');
  const rpc = withManifestChain(inner);
  const requests = vi.spyOn(rpc, 'request');
  const createRpc = vi.fn(() => Promise.resolve(rpc));
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test/' } }));
  setHash(fragment);
  renderWith(<AppLean />, makeServices({
    loadManifest: () => Promise.resolve({ status: 'loaded', manifest: backedManifest(84532) }),
    createRpc,
    discoverWallets: () => Promise.resolve([{ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: wallet }]),
  }));
  const user = userEvent.setup();
  const proceed = await screen.findByRole<HTMLButtonElement>('button', { name: 'Continue' });
  await waitFor(() => { expect(proceed.disabled).toBe(false); });
  await user.click(proceed);
  await user.click(await screen.findByRole('button', { name: 'Connect Mock Wallet' }));
  await approveWalletDisclosure(user, 'eth_requestAccounts');
  const prepareButton = await screen.findByRole('button', { name: 'Prepare payment' });
  const review = screen.getByRole('region', { name: 'Review payment' });
  // The manifest wrapper answers some requests itself. Other RPC methods use the inner client directly.
  const calls = () => ({
    opens: createRpc.mock.calls.length, requests: requests.mock.calls.length,
    inner: inner.calls.length, wallet: [...wallet.calls],
  });
  return { user, wallet, prepareButton, review, calls };
}

async function maskAndReveal({ user, wallet, review, calls }: Awaited<ReturnType<typeof connected>>, finishWhileHidden?: () => Promise<void>) {
  const before = calls();
  expect(before.requests).toBeGreaterThan(0);
  expect(before.wallet.some((call) => call.method === 'eth_requestAccounts')).toBe(true);
  const settings = localStorage.getItem(SETTINGS_KEY);
  const banner = within(screen.getByRole('banner'));
  await user.click(banner.getByRole('switch', { name: 'Privacy mode' }));
  expect(review.isConnected).toBe(false);
  expect(calls()).toEqual(before);
  await finishWhileHidden?.();
  // The same portal can finish preparing while absent from the live document.
  const heading = within(review).getByText(FINAL);
  expect(heading.isConnected).toBe(false);
  expect(screen.queryByText(FINAL)).toBeNull();
  expect(screen.queryByRole('button', { name: SEND })).toBeNull();
  expect(calls()).toEqual(before);
  await user.click(banner.getByRole('button', { name: 'Reveal details for 30 seconds' }));
  expect(screen.getByRole('heading', { name: FINAL })).toBe(heading);
  expect(calls()).toEqual(before);
  expect(localStorage.getItem(SETTINGS_KEY)).toBe(settings);
  expect(wallet.sent).toBeUndefined();
  expect(screen.queryByRole('dialog')).toBeNull();
}

describe('Pay presentation privacy and prepared authority', () => {
  it('keeps the exact prepared payment across hide and reveal until explicit wallet approval', async () => {
    const prepare = vi.spyOn(payExec, 'preparePayment');
    const checkout = await connected();
    const { user, wallet } = checkout;
    await user.click(checkout.prepareButton);
    const heading = await screen.findByRole('heading', { name: FINAL });
    const first = prepare.mock.results[0];
    if (first?.type !== 'return') throw new Error('Expected the original preparation result');
    const prepared = await first.value;
    await maskAndReveal(checkout);
    expect(screen.getByRole('heading', { name: FINAL })).toBe(heading);
    expect(prepare).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: SEND }));
    await screen.findByRole('dialog', { name: 'Review wallet disclosure' });
    expect(wallet.sent).toBeUndefined();
    await approveWalletDisclosure(user, 'eth_sendTransaction');
    await screen.findByRole('heading', { name: 'Submitted' });
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
    expect(wallet.sent).toMatchObject({ to: prepared.tx.to, data: prepared.tx.data, value: `0x${prepared.tx.value.toString(16)}` });
  });

  it.each(['privacy preference', 'RPC settings'] as const)('handles a pending preparation after changing %s', async (change) => {
    const checkout = await connected();
    const original = payExec.preparePayment;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let ready = false;
    const prepare = vi.spyOn(payExec, 'preparePayment').mockImplementation(async (...args) => {
      const prepared = await original(...args);
      ready = true;
      await gate;
      return prepared;
    });
    const finish = async (): Promise<void> => { await act(async () => { release(); await gate; }); };
    try {
      await checkout.user.click(checkout.prepareButton);
      await waitFor(() => { expect(ready).toBe(true); });
      expect(screen.queryByText(FINAL)).toBeNull();
      if (change === 'privacy preference') {
        await maskAndReveal(checkout, finish);
      } else {
        act(() => {
          localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://different.test/' } }));
          window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY, storageArea: localStorage }));
        });
        await finish();
        expect(await screen.findByText(/Check the details again/)).toBeTruthy();
        expect(screen.queryByText(FINAL)).toBeNull();
        expect(screen.queryByRole('button', { name: SEND })).toBeNull();
      }
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(checkout.wallet.sent).toBeUndefined();
      expect(checkout.wallet.calls.some((call) => call.method === 'eth_sendTransaction')).toBe(false);
    } finally { release(); }
  });
});
