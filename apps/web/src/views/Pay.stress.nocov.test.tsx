// @vitest-environment jsdom
import { PERMIT_TYPES, eip712DomainSeparator, erc20MetadataAbi, type Address } from '@ghostpay/chain-adapters';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionResult } from 'viem/utils';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvalGenerationCount, clearAllApprovalGenerations } from '../lib/approvalGeneration';
import { ATTEMPT_JOURNAL_KEY, clearAttempt, readAttempts, withAttemptJournal } from '../lib/duplicateAttemptJournal';
import type { Services } from '../lib/services';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { WalletInfo } from '../lib/wallet';
import { FAKE_ROUTER } from '../test/fakeManifest';
import { NOW, USDC_84532, makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { MOCK_ACCOUNT, MockWallet } from '../test/mockWallet';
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

useAutoApprovedWalletDisclosures();

const APPROVE = 'Approve exactly, then send payment in my wallet';
const SEND = 'Send payment in my wallet';
const USDC_ADDR = USDC_84532 as Address;
const OTHER_ACCOUNT = '0x9999999999999999999999999999999999999999' as Address;
const loaded = (id: number): Services['loadManifest'] => () => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const walletInfo = (w: MockWallet, name = 'Mock Wallet'): WalletInfo => ({
  id: name.toLowerCase().replace(/\s+/g, '-'),
  name,
  kind: 'eip6963',
  provider: w,
});

const word = (v: bigint): string => `0x${v.toString(16).padStart(64, '0')}`;

async function clickEnabled(user: ReturnType<typeof userEvent.setup>, name: string | RegExp): Promise<void> {
  let btn!: HTMLButtonElement;
  await waitFor(() => {
    const found = screen.getByRole<HTMLButtonElement>('button', { name });
    expect(found.disabled).toBe(false);
    btn = found;
  }, { timeout: 5000 });
  await user.click(btn);
}

let sharedFragment = '';
const permitPayer = privateKeyToAccount(`0x${'cd'.repeat(32)}`);
let permitSig: `0x${string}` = '0x';

beforeAll(async () => {
  const { fragment } = await makeParsed();
  sharedFragment = fragment;
  permitSig = await permitPayer.signTypedData({
    domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_ADDR },
    types: PERMIT_TYPES,
    primaryType: 'Permit',
    message: {
      owner: permitPayer.address,
      spender: FAKE_ROUTER,
      value: 100_000_000n,
      nonce: 0n,
      deadline: BigInt(NOW + 20 * 60),
    },
  });
});

beforeEach(() => {
  clearAllApprovalGenerations();
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
});

afterEach(() => {
  cleanup();
  clearAllApprovalGenerations();
  clearSession();
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
  vi.restoreAllMocks();
});

describe('M07 React/jsdom Pay checkout stress cycles', () => {
  it('completes 25 overlapping mount/unmount, settings-change, account-switch, offline-corrupt-journal, and permit-fallback stress cycles cleanly', async () => {
    const t0 = performance.now();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const TOTAL_CYCLES = 25;

    for (let cycle = 0; cycle < TOTAL_CYCLES; cycle++) {
      clearAllApprovalGenerations();
      clearSession();
      window.localStorage.clear();
      window.sessionStorage.clear();
      await withAttemptJournal((durable) => {
        for (const entry of readAttempts(durable)) clearAttempt(entry.key, true, durable);
      });
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
      setHash(sharedFragment);

      const user = userEvent.setup({ delay: null });
      const variant = cycle % 5;

      if (variant === 0) {
        // 1. Unmount during held eth_call prepare, then resolve late without state errors or wallet sends.
        const wallet = new MockWallet();
        let releaseCall!: () => void;
        let inCall!: () => void;
        let armed = false;
        let prepareEntered = false;
        const held = new Promise<void>((resolve) => { releaseCall = resolve; });
        const entered = new Promise<void>((resolve) => { inCall = resolve; });
        const rpc = mockRpc(84532, (method) => {
          if (method === 'eth_call') {
            if (armed && !prepareEntered) {
              prepareEntered = true;
              inCall();
              return held.then(() => word(0n));
            }
            return word(0n);
          }
          if (method === 'eth_gasPrice') return '0x3b9aca00';
          throw new Error(`unexpected ${method}`);
        });
        const view = renderApp(makeServices({
          loadManifest: loaded(84532),
          createRpc: () => Promise.resolve(withManifestChain(rpc)),
          discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
        }));
        await clickEnabled(user, 'Continue');
        await clickEnabled(user, /Connect Mock Wallet/);
        armed = true;
        await clickEnabled(user, 'Prepare payment');
        await entered;
        view.unmount();
        await act(async () => {
          releaseCall();
          await Promise.resolve();
        });
        expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
      } else if (variant === 1) {
        // 2. Revoke -> same-tab Settings change -> Pay reapproval without duplicate rejection.
        const wallet = new MockWallet();
        let allowance = 0n;
        let paymentReverts = true;
        const rpc = mockRpc(84532, (method, params) => {
          const s = wallet.sent;
          if (method === 'eth_call') {
            const call = params[0] as { to?: string };
            if (call.to?.toLowerCase() === FAKE_ROUTER.toLowerCase() && paymentReverts) throw new Error('execution reverted');
            return word(allowance);
          }
          if (method === 'eth_getTransactionByHash') {
            if (s === undefined) return null;
            if (String(s['to']).toLowerCase() === USDC_ADDR.toLowerCase()) {
              allowance = BigInt(`0x${String(s['data']).slice(-64)}`);
            }
            return { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
          }
          if (method === 'eth_getTransactionReceipt') return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: s?.['to'] };
          if (method === 'eth_gasPrice') return '0x3b9aca00';
          if (method === 'eth_estimateGas') return '0xfde8';
          throw new Error(`unexpected ${method}`);
        });
        const view = renderApp(makeServices({
          loadManifest: loaded(84532),
          createRpc: () => Promise.resolve(withManifestChain(rpc)),
          discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
        }));
        await clickEnabled(user, 'Continue');
        await clickEnabled(user, /Connect Mock Wallet/);
        await clickEnabled(user, 'Prepare payment');
        await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
        await clickEnabled(user, APPROVE);
        await screen.findByText(/approval was confirmed.*but no payment was sent/i, undefined, { timeout: 5000 });
        await clickEnabled(user, 'Revoke approval');
        await waitFor(() => {
          expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull();
          expect(approvalGenerationCount()).toBe(1);
        }, { timeout: 5000 });
        await user.click(screen.getByRole('button', { name: 'Settings' }));
        const rpcInput = await screen.findByLabelText('Base Sepolia RPC URL', { selector: 'input' }, { timeout: 5000 });
        await user.clear(rpcInput);
        await user.type(rpcInput, `https://rpc-${cycle}.test`);
        await user.click(screen.getByRole('button', { name: 'Save settings' }));
        await screen.findByText('Settings saved.');
        await user.click(screen.getByRole('button', { name: 'Pay' }));
        paymentReverts = false;
        await clickEnabled(user, 'Continue');
        await clickEnabled(user, /Connect Mock Wallet/);
        await clickEnabled(user, 'Prepare payment');
        await clickEnabled(user, APPROVE);
        await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
        view.unmount();
      } else if (variant === 2) {
        // 3. Account switch mid-flight clears stale prepared checkout.
        const walletA = new EventWallet({ account: MOCK_ACCOUNT });
        let releaseCall!: () => void;
        let inCall!: () => void;
        let armed = false;
        let paused = false;
        const held = new Promise<void>((resolve) => { releaseCall = resolve; });
        const entered = new Promise<void>((resolve) => { inCall = resolve; });
        const rpc = mockRpc(84532, (method) => {
          if (method === 'eth_call') {
            if (armed && !paused) {
              paused = true;
              inCall();
              return held.then(() => word(0n));
            }
            return word(0n);
          }
          if (method === 'eth_gasPrice') return '0x3b9aca00';
          throw new Error(`unexpected ${method}`);
        });
        const view = renderApp(makeServices({
          loadManifest: loaded(84532),
          createRpc: () => Promise.resolve(withManifestChain(rpc)),
          discoverWallets: () => Promise.resolve([walletInfo(walletA, 'Wallet A')]),
        }));
        await clickEnabled(user, 'Continue');
        await clickEnabled(user, /Connect Wallet A/);
        armed = true;
        await clickEnabled(user, 'Prepare payment');
        await entered;
        act(() => { walletA.emit('accountsChanged', [OTHER_ACCOUNT]); });
        await act(async () => {
          releaseCall();
          await Promise.resolve();
        });
        expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull();
        expect(walletA.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
        view.unmount();
      } else if (variant === 3) {
        // 4. Offline + corrupt journal fails closed on Pay recovery actions, then cleans up cleanly.
        const wallet = new MockWallet();
        let online = true;
        Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => online });
        const rpc = mockRpc(84532, (method, params) => {
          if (method === 'eth_call') return word(0n);
          if (method === 'eth_gasPrice') return '0x3b9aca00';
          if (method === 'eth_estimateGas') return '0xfde8';
          if (method === 'eth_getTransactionByHash') return wallet.sent === undefined ? null : { hash: params[0], from: wallet.sent['from'], to: wallet.sent['to'], input: wallet.sent['data'], value: wallet.sent['value'], chainId: '0x14a34' };
          if (method === 'eth_getTransactionReceipt') return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: wallet.sent?.['to'] };
          throw new Error(`unexpected ${method}`);
        });
        const view = renderApp(makeServices({
          loadManifest: loaded(84532),
          createRpc: () => Promise.resolve(withManifestChain(rpc)),
          discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
        }));
        await clickEnabled(user, 'Continue');
        await clickEnabled(user, /Connect Mock Wallet/);
        await clickEnabled(user, 'Prepare payment');
        await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
        window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, '{corrupt');
        online = false;
        act(() => { window.dispatchEvent(new Event('offline')); });
        await waitFor(() => {
          expect(screen.queryByRole('button', { name: APPROVE })).toBeNull();
          expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);
        }, { timeout: 5000 });
        expect(screen.queryByRole('heading', { name: 'Submitted' })).toBeNull();
        expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
        view.unmount();
      } else {
        // 5. Permit prepare -> send-time nonce change drops stale permit without silent downgrade -> explicit fallback succeeds.
        const wallet = new MockWallet({ account: permitPayer.address, typedDataSignature: permitSig });
        const domain = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_ADDR } as const;
        let nonce = 0n;
        let allowance = 0n;
        const rpc = mockRpc(84532, (method, params) => {
          const s = wallet.sent;
          if (method === 'eth_call') {
            const data = (params[0] as { data?: string }).data ?? '';
            if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
            if (data.startsWith('0x3644e515')) return eip712DomainSeparator(domain);
            if (data.startsWith('0x7ecebe00')) return word(nonce);
            if (data.startsWith('0xd505accf')) return '0x';
            return word(allowance);
          }
          if (method === 'eth_getTransactionByHash') {
            if (s === undefined) return null;
            if (String(s['to']).toLowerCase() === USDC_ADDR.toLowerCase()) allowance = BigInt(`0x${String(s['data']).slice(-64)}`);
            return { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
          }
          if (method === 'eth_getTransactionReceipt') return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: s?.['to'] };
          if (method === 'eth_gasPrice') return '0x3b9aca00';
          if (method === 'eth_estimateGas') return '0xfde8';
          throw new Error(`unexpected ${method}`);
        });
        const view = renderApp(makeServices({
          loadManifest: loaded(84532),
          createRpc: () => Promise.resolve(withManifestChain(rpc)),
          discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
        }));
        await clickEnabled(user, 'Continue');
        await clickEnabled(user, /Connect Mock Wallet/);
        await clickEnabled(user, 'Prepare payment');
        await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
        expect(screen.getByText('payERC20WithPermit')).toBeTruthy();
        nonce = 1n;
        await clickEnabled(user, SEND);
        await waitFor(() => expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull(), { timeout: 5000 });
        expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
        await clickEnabled(user, 'Prepare payment');
        await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
        expect(screen.getByText('payERC20')).toBeTruthy();
        await clickEnabled(user, APPROVE);
        await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
        view.unmount();
      }

      cleanup();
      expect(approvalGenerationCount()).toBeLessThanOrEqual(64);
    }

    const consoleErrors = errorSpy.mock.calls.filter((args) => /unmounted|not wrapped in act|Uncaught/i.test(args.map(String).join(' ')));
    expect(consoleErrors).toEqual([]);
    console.info('C06_STRESS_UI_CYCLES', JSON.stringify({
      cycles: TOTAL_CYCLES,
      durationMs: Math.round(performance.now() - t0),
    }));
  }, 90_000);
});
