// @vitest-environment jsdom
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoiceDigest } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ATTEMPT_JOURNAL_KEY } from '../lib/duplicateAttemptJournal';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { paymentAttemptKey, type WalletInfo } from '../lib/wallet';
import type { Services } from '../lib/services';
import { NOW, makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { MOCK_ACCOUNT, MockWallet } from '../test/mockWallet';
import { mockRpc } from '../test/mockRpc';
import { makeServices, renderApp, setHash } from '../test/render';
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

afterEach(() => {
  vi.restoreAllMocks();
});

useAutoApprovedWalletDisclosures();

const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const APPROVE = 'Approve exactly, then send payment in my wallet';
const loaded = (id: number): Services['loadManifest'] => () => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const walletInfo = (w: MockWallet): WalletInfo => ({ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: w });
const sendButton = (): HTMLElement => screen.getByRole('button', { name: /send payment in my wallet/i });
const recoveryControl = (): HTMLElement | null =>
  screen.queryByRole('button', { name: 'Prepare payment' }) ?? screen.queryByRole('button', { name: 'Continue' });

function chainSeeing(wallet: MockWallet) {
  return mockRpc(84532, (method, params) => {
    if (method === 'eth_chainId') return '0x14a34';
    if (method === 'eth_getTransactionByHash') {
      const s = wallet.sent;
      return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
    }
    if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], wallet.sent);
    if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_call' && (params[0] as { to?: unknown }).to === '0x420000000000000000000000000000000000000F') return `0x${'0'.repeat(64)}`;
    throw new Error(`unexpected ${method}`);
  });
}

// Regressions: bug hunt 2026-12-03 #4, W-K followup 4421aadf86, and OFFLINE-JOURNAL-UNKNOWN-20261204.
describe('Pay: send-time stale recovery, revoke interactions, and unreadable-journal offline containment (M04)', () => {
  it('native invoice: after the 20-minute router deadline passes, Send refuses and a Prepare/Continue control returns', async () => {
    const wallet = new MockWallet();
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    let clock = NOW * 1000;
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    setHash(fragment);
    renderApp(makeServices({
      nowMs: () => clock,
      loadManifest: loaded(84532),
      createRpc: () => Promise.resolve(withManifestChain(mockRpc(84532, (m) => (m === 'eth_chainId' ? '0x14a34' : m === 'eth_getTransactionByHash' || m === 'eth_getTransactionReceipt' ? null : '0x')))),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });

    clock = (NOW + 20 * 60 + 1) * 1000;
    await user.click(sendButton());
    await screen.findByText(/prepared payment has expired/i);
    expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
    await act(async () => { await new Promise((r) => setTimeout(r, 5_500)); });
    const buttons = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(recoveryControl(), `buttons left: ${JSON.stringify(buttons)}`).not.toBeNull();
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
    await user.click(screen.getByRole('button', { name: APPROVE }));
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
    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/prepared payment has expired/i);
    expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
    const buttons = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(recoveryControl(), `buttons left: ${JSON.stringify(buttons)}`).not.toBeNull();
  }, 30_000);

  it('buffered ERC-20 invoice: rising gas price before initial approval drops stale build and asks wallet for nothing', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const base = chainSeeing(wallet);
    let gasPriceHex = '0x3b9aca00'; // 1 gwei at prepare
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_call') return `0x${'0'.repeat(64)}`;
      if (method === 'eth_estimateGas') return '0xfde8';
      if (method === 'eth_gasPrice') return gasPriceHex;
      return base.request(method, params);
    });
    setHash(fragment);
    renderApp(makeServices({ nowMs: () => NOW * 1000, loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText(/Add a gas buffer/, undefined, { timeout: 5000 }));
    await screen.findByText(/Extra 0\.00024 ETH/);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });

    gasPriceHex = '0x12a05f200'; // 5 gwei > buffered 1.2x margin
    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/gas prices rose/i);
    expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
    expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy();
  }, 30_000);

  async function toStaleWithConfirmedApproval(): Promise<{ user: ReturnType<typeof userEvent.setup>; wallet: MockWallet; allowance: () => bigint }> {
    const { fragment } = await makeParsed();
    let clock = NOW * 1000;
    class ClockWallet extends MockWallet {
      public override async request(args: Parameters<MockWallet['request']>[0]): Promise<unknown> {
        const result = await super.request(args);
        if (args.method === 'eth_sendTransaction' && this.calls.filter((c) => c.method === 'eth_sendTransaction').length === 1) clock = (NOW + 61) * 1000;
        return result;
      }
    }
    const wallet = new ClockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' }, delayMinSec: 30, delayMaxSec: 60 }));
    let allowance = 0n;
    const rpc = mockRpc(84532, (method, params) => {
      const sent = wallet.sent;
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_call') return `0x${allowance.toString(16).padStart(64, '0')}`;
      if (method === 'eth_getTransactionByHash') {
        if (sent === undefined) return null;
        if (String(sent['to']).toLowerCase() === USDC) allowance = BigInt(`0x${String(sent['data']).slice(-64)}`);
        return { hash: params[0], from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'], chainId: '0x14a34' };
      }
      if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], sent);
      if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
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
    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/approval was confirmed.*but no payment was sent/i, undefined, { timeout: 5000 });
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
    await screen.findByRole('button', { name: 'Revoke approval' });
    return { user, wallet, allowance: () => allowance };
  }

  it('after a stale drop, Revoke is unavailable while the payment delay is waiting', async () => {
    const t = await toStaleWithConfirmedApproval();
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
    expect(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByLabelText(/Add a gas buffer/)).toBeTruthy();
  }, 30_000);

  describe('OFFLINE-JOURNAL-UNKNOWN-20261204: corrupt/unreadable journal + offline refusal while busy', () => {
    async function runBusyOfflineScenario(mode: 'corrupt-with-prior' | 'readable-empty' | 'readable-present') {
      const { parsed, fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
      const wallet = new MockWallet();
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
      let online = true;
      vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
      let releaseSimulation!: () => void;
      let simulationEntered!: () => void;
      const heldSimulation = new Promise<void>((resolve) => { releaseSimulation = resolve; });
      const enteredSimulation = new Promise<void>((resolve) => { simulationEntered = resolve; });
      let simCalls = 0;
      const rpc = mockRpc(84532, (method) => {
        if (method === 'eth_chainId') return '0x14a34';
        if (method === 'eth_call') {
          simCalls += 1;
          simulationEntered();
          return heldSimulation.then(() => '0x');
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

      const priorKey = paymentAttemptKey(84532, bytesToHex(invoiceDigest(parsed.invoice)));
      const priorRecord = [{
        id: 'other-tab-attempt',
        key: priorKey,
        chainId: 84532,
        account: MOCK_ACCOUNT.toLowerCase(),
        kind: 'payment',
        createdAt: NOW,
        status: 'submitted',
        hash: `0x${'8'.repeat(64)}`,
      }];
      if (mode === 'readable-present' || mode === 'corrupt-with-prior') {
        window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(priorRecord));
      }

      await user.click(sendButton());
      await enteredSimulation;
      if (mode === 'corrupt-with-prior') {
        window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, '{corrupt');
      }
      online = false;
      act(() => { window.dispatchEvent(new Event('offline')); });
      act(() => { releaseSimulation(); });

      return { user, wallet, setOnline: (v: boolean) => { online = v; }, getRpcCalls: () => simCalls + rpc.calls.length };
    }

    it('corrupt/unreadable journal preserves truthful unknown outcome, blocks fresh prepare/resume and automatic resumption', async () => {
      const s = await runBusyOfflineScenario('corrupt-with-prior');
      await screen.findByText(/unknown outcome and may already have been submitted/i);
      expect(screen.getByRole('heading', { name: 'Final check before your wallet' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Prepare payment' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry chain verification' })).toBeNull();
      expect(document.body.textContent).not.toMatch(/Nothing was sent/i);
      expect(s.wallet.calls.filter((c) => c.method === 'eth_sendTransaction' || c.method === 'eth_signTypedData_v4')).toHaveLength(0);

      const callsOffline = s.getRpcCalls();
      s.setOnline(true);
      act(() => { window.dispatchEvent(new Event('online')); });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      expect(s.getRpcCalls()).toBe(callsOffline);
      expect(screen.queryByRole('button', { name: 'Prepare payment' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    });

    it('control readable-empty journal resets to review and permits explicit chain recheck without auto-resuming', async () => {
      const s = await runBusyOfflineScenario('readable-empty');
      await waitFor(() => { expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull(); });
      expect(screen.getByRole('heading', { name: 'Review payment' })).toBeTruthy();
      expect(s.wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);

      const callsBeforeReconnect = s.getRpcCalls();
      s.setOnline(true);
      act(() => { window.dispatchEvent(new Event('online')); });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      expect(s.getRpcCalls()).toBe(callsBeforeReconnect);
      expect(screen.getByRole('button', { name: 'Retry chain verification' })).toBeTruthy();
    });

    it('control readable-present journal stays blocked with unknown outcome and zero wallet sends', async () => {
      const s = await runBusyOfflineScenario('readable-present');
      await screen.findByText(/unknown outcome and may already have been submitted/i);
      expect(screen.queryByRole('button', { name: 'Prepare payment' })).toBeNull();
      expect(s.wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);
    });
  });

  it('account and chain switches invalidate the prepared authorization cleanly with nothing sent', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    class SwitchableWallet extends MockWallet {
      private listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      public override get account(): string {
        return this.switchedAccount ?? super.account;
      }
      public switchedAccount: string | undefined;
      public on(event: string, listener: (...args: unknown[]) => void): void {
        const set = this.listeners.get(event) ?? new Set<(...args: unknown[]) => void>();
        set.add(listener);
        this.listeners.set(event, set);
      }
      public removeListener(event: string, listener: (...args: unknown[]) => void): void {
        this.listeners.get(event)?.delete(listener);
      }
      public switchAccount(next: string): void {
        this.switchedAccount = next;
        for (const l of this.listeners.get('accountsChanged') ?? []) l([next]);
      }
    }
    const wallet = new SwitchableWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    setHash(fragment);
    renderApp(makeServices({
      loadManifest: loaded(84532),
      createRpc: () => Promise.resolve(withManifestChain(mockRpc(84532, (m) => (m === 'eth_chainId' ? '0x14a34' : '0x')))),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });

    act(() => { wallet.switchAccount('0x2222222222222222222222222222222222222222'); });
    await screen.findByText(/wallet account, network or provider changed/i);
    expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull();
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);
  });

  it('wallet rejection during approval records ambiguous attempt and refuses blind retry without sending payment', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet({ rejectSend: true });
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const base = chainSeeing(wallet);
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_call') return `0x${'0'.repeat(64)}`;
      if (method === 'eth_estimateGas') return '0xfde8';
      return base.request(method, params);
    });
    setHash(fragment);
    renderApp(makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });

    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/rejected the request in your wallet/i);
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/previous wallet attempt for this action already exists/i);
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  });
});
