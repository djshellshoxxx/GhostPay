// @vitest-environment jsdom
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { invoiceDigest } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { Address } from '@ghostpay/chain-adapters';
import { notifyAppLock } from '../lib/appLock';
import {
  approvalGenerationCount,
  approvalGenerationKey,
  clearAllApprovalGenerations,
  readApprovalGeneration,
} from '../lib/approvalGeneration';
import { clearSession, generateSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { WalletInfo } from '../lib/wallet';
import type { Services } from '../lib/services';
import { readAttempts } from '../lib/duplicateAttemptJournal';
import { FAKE_ROUTER } from '../test/fakeManifest';
import { makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { MOCK_ACCOUNT, MockWallet } from '../test/mockWallet';
import { mockRpc } from '../test/mockRpc';
import { makeServices, renderApp, setHash } from '../test/render';
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';

class EventWallet extends MockWallet {
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();
  public on(event: string, listener: (payload: unknown) => void): void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
  }
  public removeListener(event: string, listener: (payload: unknown) => void): void {
    this.listeners.get(event)?.delete(listener);
  }
  public emit(event: string, payload: unknown): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(payload);
  }
}

beforeEach(() => {
  clearAllApprovalGenerations();
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

useAutoApprovedWalletDisclosures();

const APPROVE = 'Approve exactly, then send payment in my wallet';
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const OTHER_ACCOUNT = '0x9999999999999999999999999999999999999999' as Address;
const loaded = (id: number): Services['loadManifest'] => () => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const walletInfo = (w: MockWallet, name = 'Mock Wallet'): WalletInfo => ({ id: name.toLowerCase().replace(/\s+/g, '-'), name, kind: 'eip6963', provider: w });

function makeRevokeTestRpc(wallet: MockWallet, getPaymentReverts: () => boolean, getAllowance: () => bigint, setAllowance: (next: bigint) => void) {
  return mockRpc(84532, (method, params) => {
    const s = wallet.sent;
    if (method === 'eth_chainId') return '0x14a34';
    if (method === 'eth_call') {
      const call = params[0] as { to?: string };
      if (call.to?.toLowerCase() === FAKE_ROUTER.toLowerCase() && getPaymentReverts()) throw new Error('execution reverted');
      return `0x${getAllowance().toString(16).padStart(64, '0')}`;
    }
    if (method === 'eth_getTransactionByHash') {
      if (s === undefined) return null;
      if (String(s['to']).toLowerCase() === USDC) setAllowance(BigInt(`0x${String(s['data']).slice(-64)}`));
      return { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
    }
    if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], s);
    if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_estimateGas') return '0xfde8';
    throw new Error(`unexpected ${method}`);
  });
}

// Regression: bug hunt 2026-12-03 #5 + M01 generation store & navigation continuity.
describe('Pay: re-approval after a revoke on the exact-approval path', () => {
  it('the offered "Approve exactly, then send" after a verified revoke reaches the wallet instead of being refused as a duplicate', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    let allowance = 0n;
    let paymentReverts = false;
    const rpc = makeRevokeTestRpc(wallet, () => paymentReverts, () => allowance, (v) => { allowance = v; });
    const sends = (): number => wallet.calls.filter((c) => c.method === 'eth_sendTransaction').length;
    setHash(fragment);
    renderApp(makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    const user = userEvent.setup();
    const continueButton = await waitFor(() => {
      const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' });
      expect(button.disabled).toBe(false);
      return button;
    }, { timeout: 5000 });
    await user.click(continueButton);
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.getByText('payERC20')).toBeTruthy();

    // 1. The exact approval is confirmed, then the payment dry run reverts before the wallet is asked to pay.
    paymentReverts = true;
    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/approval was confirmed.*but no payment was sent/i, undefined, { timeout: 5000 });
    expect(sends()).toBe(1);
    expect(allowance).toBeGreaterThan(0n);

    // 2. The payer revokes; the revoke is confirmed and verified as allowance 0.
    await user.click(screen.getByRole('button', { name: 'Revoke approval' }));
    await waitFor(() => expect(sends()).toBe(2), { timeout: 5000 });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull(), { timeout: 5000 });
    expect(allowance).toBe(0n);

    // 3. The payer fixes the cause; the view offers "Approve exactly, then send" again and the payer presses it.
    paymentReverts = false;
    const offered = await screen.findByRole('button', { name: APPROVE }, { timeout: 5000 });
    await user.click(offered);

    await waitFor(() => {
      const text = document.body.textContent ?? '';
      if (/previous wallet attempt for this action already exists/i.test(text)) {
        throw new Error(`refused as duplicate: sends=${sends()} journal=${JSON.stringify(readAttempts().map((a) => [a.kind, a.status]))}`);
      }
      expect(sends()).toBeGreaterThanOrEqual(3);
    }, { timeout: 5000 });
    expect(document.body.textContent).not.toMatch(/previous wallet attempt for this action already exists/i);
  });

  it('keeps the post-revoke approval generation across a settings save in another tab (bug hunt #5)', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    const base = { rpcUrls: { '84532': 'https://rpc.test' } };
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(base));
    let allowance = 0n;
    let paymentReverts = false;
    const rpc = makeRevokeTestRpc(wallet, () => paymentReverts, () => allowance, (v) => { allowance = v; });
    const sends = (): number => wallet.calls.filter((c) => c.method === 'eth_sendTransaction').length;
    setHash(fragment);
    renderApp(makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    paymentReverts = true;
    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/approval was confirmed.*but no payment was sent/i, undefined, { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: 'Revoke approval' }));
    await waitFor(() => { expect(sends()).toBe(2); }, { timeout: 5000 });
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull(); }, { timeout: 5000 });
    expect(allowance).toBe(0n);

    // Another tab saves settings: the prepared payment is dropped and checkout returns to the review.
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc2.test' } }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
    await waitFor(() => { expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull(); }, { timeout: 5000 });
    paymentReverts = false;
    await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: APPROVE }, { timeout: 5000 }));
    await waitFor(() => {
      const text = document.body.textContent ?? '';
      if (/previous wallet attempt for this action already exists/i.test(text)) {
        throw new Error(`refused as duplicate: journal=${JSON.stringify(readAttempts().map((a) => [a.kind, a.status]))}`);
      }
      expect(sends()).toBeGreaterThanOrEqual(3);
    }, { timeout: 5000 });
  }, 30_000);

  it('keeps the post-revoke approval generation across a same-tab Pay -> Settings -> Pay navigation', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    let allowance = 0n;
    let paymentReverts = false;
    const rpc = makeRevokeTestRpc(wallet, () => paymentReverts, () => allowance, (v) => { allowance = v; });
    const sends = (): number => wallet.calls.filter((c) => c.method === 'eth_sendTransaction').length;
    setHash(fragment);
    renderApp(makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });

    paymentReverts = true;
    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/approval was confirmed.*but no payment was sent/i, undefined, { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: 'Revoke approval' }));
    await waitFor(() => { expect(sends()).toBe(2); }, { timeout: 5000 });
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull(); }, { timeout: 5000 });
    expect(allowance).toBe(0n);
    expect(approvalGenerationCount()).toBe(1);

    // Navigate in the same tab to Settings (unmounts Pay), update RPC URL, save, and navigate back to Pay.
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const rpcInput = await screen.findByLabelText('Base Sepolia RPC URL', { selector: 'input' }, { timeout: 5000 });
    await user.clear(rpcInput);
    await user.type(rpcInput, 'https://rpc2.test');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText('Settings saved.');

    await user.click(screen.getByRole('button', { name: 'Pay' }));
    paymentReverts = false;
    await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    await user.click(await screen.findByRole('button', { name: APPROVE }, { timeout: 5000 }));
    await waitFor(() => {
      const text = document.body.textContent ?? '';
      if (/previous wallet attempt for this action already exists/i.test(text)) {
        throw new Error(`refused as duplicate after same-tab Settings navigation`);
      }
      expect(sends()).toBeGreaterThanOrEqual(4);
    }, { timeout: 5000 });
  }, 30_000);

  it('isolates approval generations per wallet account and clears them on app lock or session switch', async () => {
    const { parsed, fragment } = await makeParsed();
    const walletA = new EventWallet({ account: MOCK_ACCOUNT });
    const walletB = new EventWallet({ account: OTHER_ACCOUNT });
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    let allowance = 0n;
    let paymentReverts = false;
    let activeWallet: EventWallet = walletA;
    const rpc = mockRpc(84532, (method, params) => {
      const s = activeWallet.sent;
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_call') {
        const call = params[0] as { to?: string };
        if (call.to?.toLowerCase() === FAKE_ROUTER.toLowerCase() && paymentReverts) throw new Error('execution reverted');
        return `0x${allowance.toString(16).padStart(64, '0')}`;
      }
      if (method === 'eth_getTransactionByHash') {
        if (s === undefined) return null;
        if (String(s['to']).toLowerCase() === USDC) allowance = BigInt(`0x${String(s['data']).slice(-64)}`);
        return { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
      }
      if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], s);
      if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
      if (method === 'eth_gasPrice') return '0x3b9aca00';
      if (method === 'eth_estimateGas') return '0xfde8';
      throw new Error(`unexpected ${method}`);
    });
    setHash(fragment);
    renderApp(makeServices({
      loadManifest: loaded(84532),
      createRpc: () => Promise.resolve(withManifestChain(rpc)),
      discoverWallets: () => Promise.resolve([walletInfo(walletA, 'Wallet A'), walletInfo(walletB, 'Wallet B')]),
    }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: /Connect Wallet A/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    paymentReverts = true;
    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/approval was confirmed.*but no payment was sent/i, undefined, { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: 'Revoke approval' }));
    await waitFor(() => expect(walletA.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(2), { timeout: 5000 });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull(), { timeout: 5000 });
    await waitFor(() => expect(approvalGenerationCount()).toBe(1), { timeout: 5000 });

    const digestHex = bytesToHex(invoiceDigest(parsed.invoice));
    const keyA = approvalGenerationKey(84532, MOCK_ACCOUNT, digestHex, USDC, FAKE_ROUTER);
    const keyB = approvalGenerationKey(84532, OTHER_ACCOUNT, digestHex, USDC, FAKE_ROUTER);
    expect(readApprovalGeneration(keyA)).toMatch(/^0x[0-9a-f]{64}$/);
    expect(readApprovalGeneration(keyB)).toBeUndefined();

    // Switching wallet account isolates generation per account: Wallet A revoking clears checkout connection,
    // and locking/regenerating the app session wipes all stored in-memory generations.
    act(() => { walletA.emit('accountsChanged', [OTHER_ACCOUNT]); });
    activeWallet = walletB;
    expect(approvalGenerationCount()).toBe(1);
    expect(readApprovalGeneration(keyB)).toBeUndefined();
    act(() => { notifyAppLock('manual'); });
    expect(approvalGenerationCount()).toBe(0);
    expect(readApprovalGeneration(keyA)).toBeUndefined();

    // Session regeneration also wipes any stored generations.
    act(() => { generateSession(); });
    expect(approvalGenerationCount()).toBe(0);
  }, 30_000);
});
