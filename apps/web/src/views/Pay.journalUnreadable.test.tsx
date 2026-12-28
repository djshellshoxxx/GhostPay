// @vitest-environment jsdom
// Regression: an unreadable attempt journal after an offline refusal must fail closed (OFFLINE-JOURNAL-UNKNOWN-20261204).
// Scenario and expectations adapted from donor PRs #847 (fix/pay-bughunt-20261203) and #885 (feat/c06-wallet-authorization).
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoiceDigest } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ATTEMPT_JOURNAL_KEY } from '../lib/duplicateAttemptJournal';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { Services } from '../lib/services';
import { paymentAttemptKey, type WalletInfo } from '../lib/wallet';
import { makeParsed, NOW } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { MOCK_ACCOUNT, MockWallet } from '../test/mockWallet';
import { mockRpc } from '../test/mockRpc';
import { makeServices, renderApp, setHash } from '../test/render';
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';

let online = true;
beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
  online = true;
  vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
});
afterEach(() => { vi.restoreAllMocks(); });

useAutoApprovedWalletDisclosures();

const loaded = (id: number): Services['loadManifest'] => () => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const walletInfo = (w: MockWallet): WalletInfo => ({ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: w });
const sendButton = (): HTMLElement => screen.getByRole('button', { name: /send payment in my wallet/i });
const walletSends = (w: MockWallet): number => w.calls.filter((c) => c.method === 'eth_sendTransaction' || c.method === 'eth_signTypedData_v4').length;

type Mode = 'corrupt-with-prior' | 'readable-empty' | 'readable-present';

/** Holds the send-time simulation open, changes the journal, then goes offline so the refusal path runs. */
async function busyOfflineRefusal(mode: Mode): Promise<{ wallet: MockWallet; rpcCalls: () => number }> {
  const { parsed, fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
  const wallet = new MockWallet();
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const enteredSimulation = new Promise<void>((resolve) => { entered = resolve; });
  let simCalls = 0;
  const rpc = mockRpc(84532, (method) => {
    if (method === 'eth_chainId') return '0x14a34';
    if (method === 'eth_call') {
      simCalls += 1;
      entered();
      return held.then(() => '0x');
    }
    if (method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt') return null;
    return '0x';
  });
  setHash(fragment);
  renderApp(makeServices({
    loadManifest: loaded(84532),
    createRpc: () => Promise.resolve(withManifestChain(rpc)),
    discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
  }));
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
  await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
  await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
  await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });

  // Another tab's submitted payment for this exact invoice (synthetic fixture).
  const prior = [{
    id: '00000000-0000-4000-8000-000000000001', // validAttempt requires a 36-char id
    key: paymentAttemptKey(84532, bytesToHex(invoiceDigest(parsed.invoice))),
    chainId: 84532,
    account: MOCK_ACCOUNT.toLowerCase(),
    kind: 'payment',
    createdAt: NOW,
    status: 'submitted',
    hash: `0x${'8'.repeat(64)}`,
  }];
  if (mode !== 'readable-empty') window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(prior));

  await user.click(sendButton());
  await enteredSimulation;
  // The journal becomes unreadable while the record may still exist elsewhere.
  if (mode === 'corrupt-with-prior') window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, '{corrupt');
  online = false;
  act(() => { window.dispatchEvent(new Event('offline')); });
  act(() => { release(); });
  return { wallet, rpcCalls: () => simCalls + rpc.calls.length };
}

describe('Pay: an unreadable attempt journal after an offline refusal fails closed', () => {
  it('does not return to review or offer preparing again when the journal cannot be read', async () => {
    const s = await busyOfflineRefusal('corrupt-with-prior');
    // Let the refusal settle; a fail-open path would drop the final check and go back to the chain check.
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    expect(screen.getByRole('heading', { name: 'Final check before your wallet' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Prepare payment' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry chain verification' })).toBeNull();
    expect(walletSends(s.wallet)).toBe(0);

    // Reconnecting does not resume anything by itself.
    const before = s.rpcCalls();
    online = true;
    act(() => { window.dispatchEvent(new Event('online')); });
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    expect(s.rpcCalls()).toBe(before);
    expect(screen.queryByRole('button', { name: 'Prepare payment' })).toBeNull();
  });

  it('control: a readable, empty journal still returns to review with nothing sent', async () => {
    const s = await busyOfflineRefusal('readable-empty');
    await waitFor(() => { expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull(); });
    expect(screen.getByRole('heading', { name: 'Review payment' })).toBeTruthy();
    expect(walletSends(s.wallet)).toBe(0);
  });

  it('control: a readable journal holding a prior attempt stays blocked with nothing sent', async () => {
    const s = await busyOfflineRefusal('readable-present');
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    expect(screen.getByRole('heading', { name: 'Final check before your wallet' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Prepare payment' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry chain verification' })).toBeNull();
    expect(walletSends(s.wallet)).toBe(0);
  });
});
