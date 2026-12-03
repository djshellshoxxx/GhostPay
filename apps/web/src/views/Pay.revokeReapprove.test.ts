// @vitest-environment jsdom
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { WalletInfo } from '../lib/wallet';
import type { Services } from '../lib/services';
import { readAttempts } from '../lib/duplicateAttemptJournal';
import { FAKE_ROUTER } from '../test/fakeManifest';
import { makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { MockWallet } from '../test/mockWallet';
import { mockRpc } from '../test/mockRpc';
import { makeServices, renderApp, setHash } from '../test/render';
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

useAutoApprovedWalletDisclosures();

const APPROVE = 'Approve exactly, then send payment in my wallet';
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const loaded = (id: number): Services['loadManifest'] => () => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const walletInfo = (w: MockWallet): WalletInfo => ({ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: w });

// Regression: bug hunt 2026-12-03 #5 (source branch nodata/keen-babbage-gklp72, c7621908).
describe('Pay: re-approval after a revoke on the exact-approval path', () => {
  it('the offered "Approve exactly, then send" after a verified revoke reaches the wallet instead of being refused as a duplicate', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    // The token allowance follows the last approve(router, amount) the wallet sent to the token.
    let allowance = 0n;
    // While true, the router dry run reverts (for example, the payer's balance is short).
    let paymentReverts = false;
    const rpc = mockRpc(84532, (method, params) => {
      const s = wallet.sent;
      if (method === 'eth_call') {
        const call = params[0] as { to?: string };
        if (call.to?.toLowerCase() === FAKE_ROUTER.toLowerCase() && paymentReverts) throw new Error('execution reverted');
        // Every other call answers with the allowance word: name() cannot decode, so the permit domain is
        // unverifiable and the exact-approval path is used (spec 04).
        return `0x${allowance.toString(16).padStart(64, '0')}`;
      }
      if (method === 'eth_getTransactionByHash') {
        if (s === undefined) return null;
        if (String(s['to']).toLowerCase() === USDC) allowance = BigInt(`0x${String(s['data']).slice(-64)}`);
        return { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
      }
      if (method === 'eth_getTransactionReceipt') return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: s?.['to'] };
      if (method === 'eth_gasPrice') return '0x3b9aca00';
      if (method === 'eth_estimateGas') return '0xfde8';
      throw new Error(`unexpected ${method}`);
    });
    const sends = (): number => wallet.calls.filter((c) => c.method === 'eth_sendTransaction').length;
    setHash(fragment);
    renderApp(makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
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

    // Correct behaviour: the action the view offers is not refused as a duplicate of the earlier, confirmed approval;
    // the wallet is asked for the new approval.
    await waitFor(() => {
      const text = document.body.textContent ?? '';
      if (/previous wallet attempt for this action already exists/i.test(text)) throw new Error(`refused as duplicate: sends=${sends()} journal=${JSON.stringify(readAttempts().map((a) => [a.kind, a.status]))}`);
      expect(sends()).toBeGreaterThanOrEqual(3);
    }, { timeout: 5000 });
    expect(document.body.textContent).not.toMatch(/previous wallet attempt for this action already exists/i);
  });

  it('keeps the post-revoke approval generation across a settings save in another tab (bug hunt #5 known limit)', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    const base = { rpcUrls: { '84532': 'https://rpc.test' } };
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(base));
    let allowance = 0n;
    let paymentReverts = false;
    const rpc = mockRpc(84532, (method, params) => {
      const s = wallet.sent;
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
      if (method === 'eth_getTransactionReceipt') return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: s?.['to'] };
      if (method === 'eth_gasPrice') return '0x3b9aca00';
      if (method === 'eth_estimateGas') return '0xfde8';
      throw new Error(`unexpected ${method}`);
    });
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
      if (/previous wallet attempt for this action already exists/i.test(text)) throw new Error(`refused as duplicate: journal=${JSON.stringify(readAttempts().map((a) => [a.kind, a.status]))}`);
      expect(sends()).toBeGreaterThanOrEqual(3);
    }, { timeout: 5000 });
  }, 30_000);
});
