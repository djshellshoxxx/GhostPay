// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WalletAttempts } from './WalletAttempts';
import { WalletDisclosureProvider } from './WalletDisclosure';
import { ServicesContext } from '../lib/services';
import { ATTEMPT_JOURNAL_KEY, beginAttempt, finishReturnedAttempt, readAttempts, readReturnedAttempts, retryReturnedAttempts, withAttemptJournal } from '../lib/duplicateAttemptJournal';
import { notifyAppLock } from '../lib/appLock';
import { clearSession } from '../lib/session';
import { type WalletSession } from '../lib/wallet';
import { MockWallet } from '../test/mockWallet';
import { makeServices } from '../test/render';
import { approveWalletDisclosure } from '../test/walletDisclosure';
import { mockRpc } from '../test/mockRpc';

const accountA = `0x${'1'.repeat(40)}` as const;
const accountB = `0x${'2'.repeat(40)}` as const;
const hashA = `0x${'a'.repeat(64)}`;
const hashB = `0x${'b'.repeat(64)}`;
class EventWallet extends MockWallet {
  readonly listeners = new Map<string, Set<() => void>>();
  on(event: string, listener: () => void): void { const set = this.listeners.get(event) ?? new Set<() => void>(); set.add(listener); this.listeners.set(event, set); }
  removeListener(event: string, listener: () => void): void { this.listeners.get(event)?.delete(listener); }
  emit(event: string): void { for (const listener of [...(this.listeners.get(event) ?? [])]) listener(); }
}
function session(account: WalletSession['account'], chainId = 84532): WalletSession & { readonly wallet: { readonly provider: EventWallet } } {
  return { account, chainId, wallet: { id: account, name: 'Recovery wallet', kind: 'injected', provider: new EventWallet({ account, chainId }) } };
}
async function recorded(account: string, hash: string, chainId = 84532): Promise<void> {
  const attempt = await withAttemptJournal((store) => beginAttempt({ account, chainId, key: hash, kind: 'payment' }, store));
  await finishReturnedAttempt(attempt, hash);
}
beforeEach(() => { clearSession(); localStorage.clear(); sessionStorage.clear(); });
afterEach(async () => { cleanup(); vi.restoreAllMocks(); await retryReturnedAttempts(); clearSession(); });

it('hides disconnected and other-account or other-chain entries without deleting journal evidence', async () => {
  await recorded(accountA, hashA); await recorded(accountB, hashB); await recorded(accountA, `0x${'c'.repeat(64)}`, 1);
  const before = localStorage.getItem(ATTEMPT_JOURNAL_KEY);
  const owner = session(accountA);
  const view = render(<WalletAttempts />);
  expect(await screen.findByText('Connect the relevant wallet account and chain to reveal its attempts.')).toBeTruthy();
  expect(document.body.textContent).not.toContain(accountA);
  expect(document.body.textContent).not.toContain(hashA);
  expect(screen.queryByRole('button', { name: 'Clear this attempt after checking my wallet' })).toBeNull();
  view.rerender(<WalletAttempts wallet={owner} />);
  expect(await screen.findByText(hashA)).toBeTruthy();
  expect(document.body.textContent).not.toContain(accountB);
  expect(document.body.textContent).not.toContain(hashB);
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  act(() => { notifyAppLock('manual'); });
  expect(document.body.textContent).not.toContain(accountA);
  expect(document.body.textContent).not.toContain(hashA);
  expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(before);
});

it('revokes a pending status lookup before its RPC can read a hash and does not revive the supplied wallet', async () => {
  await recorded(accountA, hashA);
  const owner = session(accountA);
  const rpc = mockRpc(84532, () => { throw new Error('No lookup expected'); });
  const request = vi.spyOn(rpc, 'request');
  let release!: (value: typeof rpc) => void;
  const held = new Promise<typeof rpc>((resolve) => { release = resolve; });
  const getRpc = vi.fn(() => held);
  const view = render(<WalletAttempts wallet={owner} getRpc={getRpc} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check status on my RPC' }));
  act(() => { owner.wallet.provider.emit('accountsChanged'); });
  await act(async () => { release(rpc); await held; });
  expect(request).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain(hashA);
  expect(screen.queryByRole('status')).toBeNull();
  view.rerender(<WalletAttempts wallet={owner} getRpc={getRpc} />);
  expect(document.body.textContent).not.toContain(hashA);
  view.rerender(<WalletAttempts wallet={session(accountA)} getRpc={getRpc} />);
  expect(await screen.findByText(hashA)).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
});

it('stops before rechecking the receipt block when the wallet disconnects during the head read', async () => {
  await recorded(accountA, hashA);
  const owner = session(accountA);
  let release!: (value: string) => void;
  const held = new Promise<string>((resolve) => { release = resolve; });
  const block = { blockNumber: '0x1', blockHash: hashB };
  const rpc = mockRpc(84532, (method) => {
    switch (method) {
      case 'eth_chainId': return '0x14a34';
      case 'eth_getTransactionByHash':
        return { hash: hashA, from: accountA, to: accountB, nonce: '0x1', input: '0x', value: '0x0', chainId: '0x14a34', ...block };
      case 'eth_getTransactionReceipt': return { transactionHash: hashA, to: accountB, status: '0x1', ...block };
      case 'eth_getBlockByNumber': return { hash: hashB, parentHash: hashA };
      case 'eth_blockNumber': return held;
      default: throw new Error('unexpected RPC method');
    }
  });
  render(<WalletAttempts wallet={owner} getRpc={() => Promise.resolve(rpc)} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check status on my RPC' }));
  await waitFor(() => { expect(rpc.calls.at(-1)?.method).toBe('eth_blockNumber'); });
  act(() => { owner.wallet.provider.emit('disconnect'); });
  await act(async () => { release('0x80'); await held; });
  expect(rpc.calls.map(({ method }) => method)).toEqual([
    'eth_chainId', 'eth_getTransactionByHash', 'eth_chainId', 'eth_getTransactionReceipt',
    'eth_getBlockByNumber', 'eth_blockNumber',
  ]);
  expect(screen.queryByRole('status')).toBeNull();
  expect(readAttempts()).toMatchObject([{ hash: hashA, status: 'submitted' }]);
});

it.each(['receipt', 'final chain check'] as const)('discards a stale status during the %s before a storage event arrives', async (stage) => {
  await recorded(accountA, hashA);
  const owner = session(accountA);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let checks = 0;
  const rpc = mockRpc(84532, (method) => {
    if (method === 'eth_chainId') return ++checks === 3 ? held.then(() => '0x14a34') : '0x14a34';
    if (method === 'eth_getTransactionByHash') return null;
    if (method === 'eth_getTransactionReceipt') return stage === 'receipt' ? held.then(() => null) : null;
    throw new Error('unexpected RPC method');
  });
  render(<WalletAttempts wallet={owner} getRpc={() => Promise.resolve(rpc)} />);
  const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Check status on my RPC' });
  fireEvent.click(button);
  const expected = ['eth_chainId', 'eth_getTransactionByHash', 'eth_chainId', 'eth_getTransactionReceipt'];
  if (stage === 'final chain check') expected.push('eth_chainId');
  await waitFor(() => { expect(rpc.calls.map(({ method }) => method)).toEqual(expected); });
  expect(button.disabled).toBe(true);
  // The peer linked a replacement or removed the row. Its mirror write precedes the notification.
  const [row] = readAttempts();
  const changed = stage === 'receipt' ? [{ ...row, nonce: 1, replacements: [hashB] }] : [];
  localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(changed));
  await act(async () => { release(); await held; });
  await waitFor(() => { expect(button.disabled).toBe(false); });
  expect(rpc.calls.map(({ method }) => method)).toEqual(expected);
  expect(screen.queryByRole('status')).toBeNull();
  expect(readAttempts()).toEqual(changed);
  expect(owner.wallet.provider.calls).toEqual([]);
});

it('shows the status of the replacement linked by this check', async () => {
  await recorded(accountA, hashA);
  const owner = session(accountA);
  let linked = false;
  const rpc = mockRpc(84532, (method, params) => {
    if (method === 'eth_chainId') return '0x14a34';
    if (method === 'eth_getTransactionReceipt') return null;
    if (method === 'eth_getTransactionByHash') {
      if (params[0] === hashA && linked) return null;
      if (params[0] === hashB) linked = true;
      return { hash: params[0], from: accountA, to: accountB, nonce: '0x1', input: '0x', value: '0x0',
        chainId: '0x14a34', blockNumber: null, blockHash: null };
    }
    throw new Error('unexpected RPC method');
  });
  render(<WalletAttempts wallet={owner} getRpc={() => Promise.resolve(rpc)} />);
  fireEvent.click(await screen.findByText('Link a replacement transaction'));
  fireEvent.change(screen.getByLabelText('Replacement transaction hash'), { target: { value: hashB } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify and link' }));
  expect(await screen.findByText(hashB)).toBeTruthy();
  expect(screen.getByRole('status').textContent).toMatch(/Linked replacement.*Pending/);
  expect(readAttempts()).toMatchObject([{ hash: hashA, nonce: 1, replacements: [hashB] }]);
  expect(owner.wallet.provider.calls).toEqual([]);
});

it('uses an explicitly approved recovery wallet and never resurrects an older revoked parent wallet', async () => {
  await recorded(accountA, hashA); await recorded(accountB, hashB);
  const old = session(accountA); const next = session(accountB);
  const discoverWallets = vi.fn(() => Promise.resolve([next.wallet]));
  const services = makeServices({ discoverWallets });
  const wrapper = ({ children }: { readonly children: ReactNode }): ReactNode =>
    <ServicesContext.Provider value={services}><WalletDisclosureProvider scope="recovery-test">{children}</WalletDisclosureProvider></ServicesContext.Provider>;
  const view = render(<WalletAttempts wallet={old} />, { wrapper });
  expect(await screen.findByText(hashA)).toBeTruthy();
  act(() => { old.wallet.provider.emit('disconnect'); });
  expect(document.body.textContent).not.toContain(hashA);
  expect(discoverWallets).not.toHaveBeenCalled();
  expect(next.wallet.provider.calls).toEqual([]);
  const user = userEvent.setup();
  await user.selectOptions(screen.getByLabelText('Network for wallet history'), '84532');
  await user.click(screen.getByRole('button', { name: 'Find wallet for history' }));
  await user.click(await screen.findByRole('button', { name: 'Connect Recovery wallet' }));
  expect(next.wallet.provider.calls).toEqual([]);
  await approveWalletDisclosure(user, 'eth_requestAccounts');
  expect(await screen.findByText(hashB)).toBeTruthy();
  expect(document.body.textContent).not.toContain(hashA);
  act(() => { next.wallet.provider.emit('disconnect'); });
  view.rerender(<WalletAttempts wallet={old} />);
  expect(document.body.textContent).not.toContain(hashA);
  expect(document.body.textContent).not.toContain(hashB);
  expect(next.wallet.provider.calls.filter(({ method }) => method.startsWith('eth_send') || method.startsWith('eth_sign'))).toEqual([]);
  expect(readAttempts()).toHaveLength(2);
});

it('shows an unsaved hash only for its owner and retries persistence without wallet or RPC activity', async () => {
  const attempt = await withAttemptJournal((store) => beginAttempt({ account: accountA, chainId: 84532, key: hashA, kind: 'payment' }, store));
  const writeLocal = localStorage.setItem.bind(localStorage);
  const writeSession = sessionStorage.setItem.bind(sessionStorage);
  const failed = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (this === localStorage && key === ATTEMPT_JOURNAL_KEY) throw new Error('synthetic write refusal');
    (this === localStorage ? writeLocal : writeSession)(key, value);
  });
  await expect(finishReturnedAttempt(attempt, hashA)).rejects.toThrow(/journal/i);
  const owner = session(accountA); const other = session(accountB);
  const getRpc = vi.fn(() => Promise.resolve(undefined));
  const view = render(<WalletAttempts wallet={other} getRpc={getRpc} />);
  expect(document.body.textContent).not.toContain(hashA);
  view.rerender(<WalletAttempts wallet={owner} getRpc={getRpc} />);
  expect(await screen.findByText(hashA)).toBeTruthy();
  expect(screen.getByText(/only in this open tab until storage succeeds/)).toBeTruthy();
  expect(JSON.parse(localStorage.getItem(ATTEMPT_JOURNAL_KEY) ?? '[]')).toEqual([attempt]);
  failed.mockRestore();
  fireEvent.click(screen.getByRole('button', { name: 'Retry saving returned hashes' }));
  await waitFor(() => { expect(readReturnedAttempts()).toEqual([]); });
  expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toContain(hashA);
  expect(getRpc).not.toHaveBeenCalled();
  expect(owner.wallet.provider.calls).toEqual([]);
  expect(other.wallet.provider.calls).toEqual([]);
});
