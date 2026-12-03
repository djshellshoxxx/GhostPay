// @vitest-environment jsdom
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { WalletInfo } from '../lib/wallet';
import type { Services } from '../lib/services';
import { NOW, makeParsed } from '../test/invoiceFixtures';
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

const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const loaded = (id: number): Services['loadManifest'] => () => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const walletInfo = (w: MockWallet): WalletInfo => ({ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: w });
const sendButton = (): HTMLElement => screen.getByRole('button', { name: /send payment in my wallet/i });
/** A way back to a fresh prepared payment: the Prepare button, or the review's Continue. */
const recoveryControl = (): HTMLElement | null =>
  screen.queryByRole('button', { name: 'Prepare payment' }) ?? screen.queryByRole('button', { name: 'Continue' });

function chainSeeing(wallet: MockWallet) {
  return mockRpc(84532, (method, params) => {
    if (method === 'eth_getTransactionByHash') {
      const s = wallet.sent;
      return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
    }
    if (method === 'eth_getTransactionReceipt') return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: wallet.sent?.['to'] };
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_call' && (params[0] as { to?: unknown }).to === '0x420000000000000000000000000000000000000F') return `0x${'0'.repeat(64)}`;
    throw new Error(`unexpected ${method}`);
  });
}

// Regression: bug hunt 2026-12-03 #4 (source branch nodata/keen-babbage-gklp72, c7621908).
describe('Pay: a send-time expiry of the prepared payment leaves a way to prepare it again (Pay.tsx:1185)', () => {
  it('native invoice: after the 20-minute router deadline passes, Send refuses and a Prepare/Continue control returns', async () => {
    const wallet = new MockWallet();
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    let clock = NOW * 1000;
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    setHash(fragment);
    renderApp(makeServices({
      nowMs: () => clock,
      loadManifest: loaded(84532),
      createRpc: () => Promise.resolve(withManifestChain(mockRpc(84532, (m) => (m === 'eth_getTransactionByHash' || m === 'eth_getTransactionReceipt' ? null : '0x')))),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });

    // The payer reads the final preview for longer than the router deadline; the invoice itself is still valid (24 h).
    clock = (NOW + 20 * 60 + 1) * 1000;
    await user.click(sendButton());
    await screen.findByText(/prepared payment has expired/i);
    expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
    // Even after a review tick, the payer must be able to prepare the payment again.
    await act(async () => { await new Promise((r) => setTimeout(r, 5_500)); });
    const buttons = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(recoveryControl(), `buttons left: ${JSON.stringify(buttons)}`).not.toBeNull();
    // Fail-closed: the stale preview is gone, and preparing again builds a fresh one with a new deadline.
    expect(screen.queryByRole('button', { name: /send payment in my wallet/i })).toBeNull();
    const again = recoveryControl() as HTMLElement;
    if (again.textContent === 'Continue') await user.click(again);
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  }, 30_000);

  it('buffered ERC-20 invoice: after the 60 s gas-buffer TTL passes, Send refuses and a Prepare/Continue control returns', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const base = chainSeeing(wallet);
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_call') return `0x${'0'.repeat(64)}`;
      if (method === 'eth_estimateGas') return '0xfde8';
      return base.request(method, params);
    });
    let clock = NOW * 1000;
    setHash(fragment);
    renderApp(makeServices({ nowMs: () => clock, loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText(/Add a gas buffer/, undefined, { timeout: 5000 }));
    await screen.findByText(/Extra 0\.00024 ETH/);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });

    clock = (NOW + 61) * 1000;
    await user.click(screen.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' }));
    await screen.findByText(/gas buffer quote expired/i);
    expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
    const buttons = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(recoveryControl(), `buttons left: ${JSON.stringify(buttons)}`).not.toBeNull();
  }, 30_000);

  it('exact-approval ERC-20 invoice: a passed router deadline refuses before the approval prompt, and Prepare returns', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const base = chainSeeing(wallet);
    // Allowance 0 and an undecodable name(): the permit domain is unverifiable, so the exact-approval path is used.
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_call') return `0x${'0'.repeat(64)}`;
      if (method === 'eth_estimateGas') return '0xfde8';
      return base.request(method, params);
    });
    let clock = NOW * 1000;
    setHash(fragment);
    renderApp(makeServices({ nowMs: () => clock, loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });

    clock = (NOW + 20 * 60 + 1) * 1000;
    await user.click(screen.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' }));
    await screen.findByText(/prepared payment has expired/i);
    // No wallet prompt at all on stale state: not even for the approval.
    expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
    const buttons = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(recoveryControl(), `buttons left: ${JSON.stringify(buttons)}`).not.toBeNull();
  }, 30_000);

  /** Buffered ERC-20 flow whose approval confirms while the 60 s buffer TTL passes: the stale build is dropped. */
  async function toStaleWithConfirmedApproval(): Promise<{ user: ReturnType<typeof userEvent.setup>; wallet: MockWallet; allowance: () => bigint }> {
    const { fragment } = await makeParsed();
    let clock = NOW * 1000;
    class ClockWallet extends MockWallet {
      public override async request(args: Parameters<MockWallet['request']>[0]): Promise<unknown> {
        const result = await super.request(args);
        // The approval prompt takes longer than the buffer quote's 60 s.
        if (args.method === 'eth_sendTransaction' && this.calls.filter((c) => c.method === 'eth_sendTransaction').length === 1) clock = (NOW + 61) * 1000;
        return result;
      }
    }
    const wallet = new ClockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' }, delayMinSec: 30, delayMaxSec: 60 }));
    let allowance = 0n;
    const rpc = mockRpc(84532, (method, params) => {
      const sent = wallet.sent;
      if (method === 'eth_call') return `0x${allowance.toString(16).padStart(64, '0')}`;
      if (method === 'eth_getTransactionByHash') {
        if (sent === undefined) return null;
        if (String(sent['to']).toLowerCase() === USDC) allowance = BigInt(`0x${String(sent['data']).slice(-64)}`);
        return { hash: params[0], from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'], chainId: '0x14a34' };
      }
      if (method === 'eth_getTransactionReceipt') return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: sent?.['to'] };
      if (method === 'eth_gasPrice') return '0x3b9aca00';
      if (method === 'eth_estimateGas') return '0xfde8';
      throw new Error(`unexpected ${method}`);
    });
    setHash(fragment);
    renderApp(makeServices({ nowMs: () => clock, loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText(/Add a gas buffer/, undefined, { timeout: 5000 }));
    await screen.findByText(/Extra 0\.00024 ETH/);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' }));
    await screen.findByText(/approval was confirmed.*but no payment was sent/i, undefined, { timeout: 5000 });
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
    await screen.findByRole('button', { name: 'Revoke approval' });
    return { user, wallet, allowance: () => allowance };
  }

  it('after a stale drop, Revoke is unavailable while the payment delay is waiting', async () => {
    const t = await toStaleWithConfirmedApproval();
    // The buffer-kind stale drop returns to the review; start the optional payment delay there.
    await t.user.click(screen.getByLabelText(/Wait a random time first/));
    await t.user.click(screen.getByRole('button', { name: 'Start the delay' }));
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Revoke approval' })).toHaveProperty('disabled', true); });
    expect(t.wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  }, 30_000);

  it('after a stale drop, a verified revoke returns to the review it came from', async () => {
    const t = await toStaleWithConfirmedApproval();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy();
    await t.user.click(screen.getByRole('button', { name: 'Revoke approval' }));
    await waitFor(() => { expect(t.allowance()).toBe(0n); }, { timeout: 5000 });
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull(); }, { timeout: 5000 });
    // The buffer can be quoted again from the review: Continue is offered, not a bare prepared state.
    expect(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByLabelText(/Add a gas buffer/)).toBeTruthy();
  }, 30_000);
});
