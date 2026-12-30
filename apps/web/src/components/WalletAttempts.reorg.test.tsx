// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AttemptResolution } from '../lib/attemptStatus';
import {
  ATTEMPT_JOURNAL_KEY,
  attemptTxDigest,
  beginAttempt,
  finishAttempt,
  readAttempts,
  retryReturnedAttempts,
  type WalletAttempt,
} from '../lib/duplicateAttemptJournal';
import { clearSession } from '../lib/session';
import type { WalletSession } from '../lib/wallet';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { WalletAttempts } from './WalletAttempts';

const ACCOUNT_A = `0x${'1'.repeat(40)}` as const;
const ACCOUNT_B = `0x${'2'.repeat(40)}` as const;
const ROUTER = `0x${'3'.repeat(40)}` as const;
const HASH_ORIG = `0x${'a'.repeat(64)}` as const;
const HASH_CANCEL = `0x${'b'.repeat(64)}` as const;
const HASH_OTHER_ACCT = `0x${'c'.repeat(64)}` as const;
const BLOCK_FORK = `0x${'d'.repeat(64)}` as const;
const BLOCK_CANON = `0x${'e'.repeat(64)}` as const;
const PARENT_HASH = `0x${'0'.repeat(64)}` as const;

class EventWallet extends MockWallet {
  readonly listeners = new Map<string, Set<() => void>>();
  on(event: string, listener: () => void): void {
    const set = this.listeners.get(event) ?? new Set<() => void>();
    set.add(listener);
    this.listeners.set(event, set);
  }
  removeListener(event: string, listener: () => void): void {
    this.listeners.get(event)?.delete(listener);
  }
  emit(event: string): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener();
  }
}

function makeSession(account: WalletSession['account'], chainId = 1): WalletSession & { readonly wallet: { readonly provider: EventWallet } } {
  return {
    account,
    chainId,
    wallet: { id: `${account}:${chainId}`, name: 'Fixture wallet', kind: 'injected', provider: new EventWallet({ account, chainId }) },
  };
}

function seedSubmittedAttempt(opts: {
  readonly account?: string;
  readonly chainId?: number;
  readonly hash?: string;
  readonly to?: string;
  readonly input?: string;
  readonly value?: bigint;
  readonly replacements?: readonly string[];
} = {}): WalletAttempt {
  const account = opts.account ?? ACCOUNT_A;
  const chainId = opts.chainId ?? 1;
  const hash = opts.hash ?? HASH_ORIG;
  const to = opts.to ?? ROUTER;
  const input = opts.input ?? '0x1234';
  const value = opts.value ?? 1n;
  const attempt = beginAttempt(
    {
      key: hash,
      chainId,
      account,
      kind: 'payment',
      txDigest: attemptTxDigest(chainId, account, to, input, value),
    },
    window.localStorage,
  );
  finishAttempt(attempt, hash, window.localStorage);
  if (opts.replacements !== undefined) {
    const stored = JSON.parse(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY) ?? '[]') as Record<string, unknown>[];
    const updated = stored.map((entry) => (entry['id'] === attempt.id ? { ...entry, replacements: [...opts.replacements!] } : entry));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(updated));
  }
  return attempt;
}

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await retryReturnedAttempts();
  clearSession();
});

describe('WalletAttempts reorg truthfulness & HD-6 resolution propagation', () => {
  it('updates away from included when a subsequent check sees a reorged-out pending tx, notifies onResolved, and never auto-resubmits', async () => {
    seedSubmittedAttempt();
    const owner = makeSession(ACCOUNT_A, 1);
    let phase: 'included' | 'reorged-pending' = 'included';

    const rpc = mockRpc(1, (method) => {
      switch (method) {
        case 'eth_chainId':
          return '0x1';
        case 'eth_getTransactionByHash':
          return {
            hash: HASH_ORIG, from: ACCOUNT_A, to: ROUTER, value: '0x1', input: '0x1234',
            chainId: '0x1', nonce: '0x1', blockNumber: '0x1', blockHash: BLOCK_FORK,
          };
        case 'eth_getTransactionReceipt':
          return { transactionHash: HASH_ORIG, from: ACCOUNT_A, to: ROUTER, status: '0x1', blockNumber: '0x1', blockHash: BLOCK_FORK };
        case 'eth_getBlockByNumber':
          return { hash: phase === 'included' ? BLOCK_FORK : BLOCK_CANON, parentHash: PARENT_HASH };
        case 'eth_blockNumber':
          return '0x1';
        case 'eth_getTransactionCount':
          return '0x1';
        default:
          throw new Error(`unexpected method ${method}`);
      }
    });

    const resolved: Array<{ hash: string; outcome: AttemptResolution }> = [];
    render(
      <WalletAttempts
        wallet={owner}
        getRpc={() => Promise.resolve(rpc)}
        onResolved={(hash, outcome) => { resolved.push({ hash, outcome }); }}
      />,
    );

    const checkBtn = await screen.findByRole('button', { name: 'Check status on my RPC' });
    fireEvent.click(checkBtn);

    const includedText = (await screen.findByRole('status')).textContent ?? '';
    expect(includedText).toContain('Included in a canonical block');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.hash).toBe(HASH_ORIG);
    expect(resolved[0]?.outcome).toMatchObject({ state: 'confirmed', confirmations: 1n, blockHash: BLOCK_FORK });

    // Reorg: canonical block at height 1 now has BLOCK_CANON, while receipt still references BLOCK_FORK and nonce is unused.
    phase = 'reorged-pending';
    fireEvent.click(checkBtn);

    await waitFor(() => {
      const text = screen.getByRole('status').textContent ?? '';
      expect(text).toMatch(/^Outcome unknown\./);
      expect(text).not.toMatch(/Included in a canonical block|confirmed execution/i);
    });
    expect(resolved).toHaveLength(2);
    expect(resolved[1]).toEqual({
      hash: HASH_ORIG,
      outcome: { state: 'pending', reorged: true, nonce: 1 },
    });
    // Never auto-resubmits or calls the wallet provider.
    expect(owner.wallet.provider.calls).toEqual([]);
    expect(readAttempts()).toMatchObject([{ hash: HASH_ORIG, status: 'submitted' }]);
  });

  it('withdraws confirmed status when a linked cancel replacement (different-call) is mined instead', async () => {
    seedSubmittedAttempt();
    const owner = makeSession(ACCOUNT_A, 1);
    let phase: 'confirmed' | 'replaced-cancel' = 'confirmed';

    const rpc = mockRpc(1, (method, params) => {
      const arg0 = typeof params[0] === 'string' ? params[0].toLowerCase() : '';
      switch (method) {
        case 'eth_chainId':
          return '0x1';
        case 'eth_getTransactionByHash':
          if (arg0 === HASH_ORIG) {
            return phase === 'confirmed'
              ? { hash: HASH_ORIG, from: ACCOUNT_A, to: ROUTER, value: '0x1', input: '0x1234', chainId: '0x1', nonce: '0x1', blockNumber: '0x1', blockHash: BLOCK_FORK }
              : null;
          }
          if (arg0 === HASH_CANCEL) {
            return { hash: HASH_CANCEL, from: ACCOUNT_A, to: ACCOUNT_A, value: '0x0', input: '0x', chainId: '0x1', nonce: '0x1', blockNumber: '0x2', blockHash: BLOCK_CANON };
          }
          return null;
        case 'eth_getTransactionReceipt':
          if (arg0 === HASH_ORIG && phase === 'confirmed') {
            return { transactionHash: HASH_ORIG, from: ACCOUNT_A, to: ROUTER, status: '0x1', blockNumber: '0x1', blockHash: BLOCK_FORK };
          }
          if (arg0 === HASH_CANCEL) {
            return { transactionHash: HASH_CANCEL, from: ACCOUNT_A, to: ACCOUNT_A, status: '0x1', blockNumber: '0x2', blockHash: BLOCK_CANON };
          }
          return null;
        case 'eth_getBlockByNumber':
          return { hash: phase === 'confirmed' ? BLOCK_FORK : BLOCK_CANON, parentHash: PARENT_HASH };
        case 'eth_blockNumber':
          return '0x80';
        case 'eth_getTransactionCount':
          return '0x2';
        default:
          throw new Error(`unexpected method ${method}`);
      }
    });

    const resolved: Array<{ hash: string; outcome: AttemptResolution }> = [];
    render(
      <WalletAttempts
        wallet={owner}
        getRpc={() => Promise.resolve(rpc)}
        onResolved={(hash, outcome) => { resolved.push({ hash, outcome }); }}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Check status on my RPC' }));
    expect(await screen.findByText('The RPC confirmed execution of this transaction.')).toBeTruthy();
    expect(resolved.at(-1)?.hash).toBe(HASH_ORIG);
    expect(resolved.at(-1)?.outcome).toMatchObject({ state: 'confirmed' });

    // Reorg + cancel replacement at same nonce.
    phase = 'replaced-cancel';
    fireEvent.change(screen.getByLabelText('Replacement transaction hash'), { target: { value: HASH_CANCEL } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify and link' }));

    await waitFor(() => {
      const text = screen.getByRole('status').textContent ?? '';
      expect(text).toContain('runs a different call, for example a cancel');
      expect(text).toContain('The original action did not run in this transaction');
    });
    expect(resolved.at(-1)?.hash).toBe(HASH_ORIG);
    expect(resolved.at(-1)?.outcome).toMatchObject({ state: 'replaced', hash: HASH_CANCEL, kind: 'different-call' });
    expect(owner.wallet.provider.calls).toEqual([]);
  });

  it('updates truthfully on nonce-consumed and on RPC failure after an earlier included check', async () => {
    seedSubmittedAttempt();
    const owner = makeSession(ACCOUNT_A, 1);
    let mode: 'included' | 'nonce-consumed' | 'rpc-error' | 'getRpc-reject' = 'included';

    const rpc = mockRpc(1, (method) => {
      if (mode === 'rpc-error') throw new Error('upstream node timeout');
      switch (method) {
        case 'eth_chainId':
          return '0x1';
        case 'eth_getTransactionByHash':
          return mode === 'included'
            ? { hash: HASH_ORIG, from: ACCOUNT_A, to: ROUTER, value: '0x1', input: '0x1234', chainId: '0x1', nonce: '0x1', blockNumber: '0x1', blockHash: BLOCK_FORK }
            : null;
        case 'eth_getTransactionReceipt':
          return mode === 'included'
            ? { transactionHash: HASH_ORIG, from: ACCOUNT_A, to: ROUTER, status: '0x1', blockNumber: '0x1', blockHash: BLOCK_FORK }
            : null;
        case 'eth_getBlockByNumber':
          return { hash: BLOCK_FORK, parentHash: PARENT_HASH };
        case 'eth_blockNumber':
          return '0x1';
        case 'eth_getTransactionCount':
          return '0x2';
        default:
          throw new Error(`unexpected method ${method}`);
      }
    });

    const onResolved = vi.fn();
    const getRpc = vi.fn(() => (mode === 'getRpc-reject' ? Promise.reject(new Error('rpc factory unavailable')) : Promise.resolve(rpc)));
    render(<WalletAttempts wallet={owner} getRpc={getRpc} onResolved={onResolved} />);

    const checkBtn = await screen.findByRole('button', { name: 'Check status on my RPC' });

    // 1. Initially included (also persists observed nonce=1 in the journal).
    fireEvent.click(checkBtn);
    expect((await screen.findByRole('status')).textContent).toContain('Included in a canonical block');

    // 2. Original tx gone & account nonce advanced -> nonce-consumed.
    mode = 'nonce-consumed';
    fireEvent.click(checkBtn);
    await waitFor(() => {
      const text = screen.getByRole('status').textContent ?? '';
      expect(text).toMatch(/^Outcome unknown\..*already used its nonce/);
      expect(text).not.toMatch(/Included|confirmed execution/i);
    });
    expect(onResolved).toHaveBeenLastCalledWith(HASH_ORIG, { state: 'nonce-consumed', nonce: 1, accountNonce: 2n });

    // 3. RPC failure inside resolveAttempt -> rpc-error (unresolved).
    mode = 'rpc-error';
    fireEvent.click(checkBtn);
    await waitFor(() => {
      const text = screen.getByRole('status').textContent ?? '';
      expect(text).toMatch(/^Outcome unknown\. Keep tracking/);
    });
    expect(onResolved).toHaveBeenLastCalledWith(HASH_ORIG, { state: 'rpc-error' });

    // 4. Re-include, then getRpc itself rejects -> clears stale included status and shows unresolved error notice.
    mode = 'included';
    fireEvent.click(checkBtn);
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('Included in a canonical block'); });

    const callsBeforeReject = onResolved.mock.calls.length;
    mode = 'getRpc-reject';
    fireEvent.click(checkBtn);
    await waitFor(() => {
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.getByText(/Outcome unknown\. Keep tracking this attempt/)).toBeTruthy();
    });
    expect(onResolved).toHaveBeenCalledTimes(callsBeforeReject);
    expect(owner.wallet.provider.calls).toEqual([]);
  });

  it('clears stale outcome immediately on account or chain switch (#286 item 3) and suppresses late onResolved', async () => {
    seedSubmittedAttempt({ account: ACCOUNT_A, chainId: 1, hash: HASH_ORIG });
    seedSubmittedAttempt({ account: ACCOUNT_B, chainId: 1, hash: HASH_OTHER_ACCT });

    const ownerA = makeSession(ACCOUNT_A, 1);
    const ownerB = makeSession(ACCOUNT_B, 1);
    const ownerAChain84532 = makeSession(ACCOUNT_A, 84532);

    let releaseLate!: (val: string) => void;
    let heldBlock: Promise<string> | undefined;
    let holdBlockNumber = false;

    const rpc = mockRpc(1, (method) => {
      switch (method) {
        case 'eth_chainId':
          return '0x1';
        case 'eth_getTransactionByHash':
          return { hash: HASH_ORIG, from: ACCOUNT_A, to: ROUTER, value: '0x1', input: '0x1234', chainId: '0x1', nonce: '0x1', blockNumber: '0x1', blockHash: BLOCK_FORK };
        case 'eth_getTransactionReceipt':
          return { transactionHash: HASH_ORIG, from: ACCOUNT_A, to: ROUTER, status: '0x1', blockNumber: '0x1', blockHash: BLOCK_FORK };
        case 'eth_getBlockByNumber':
          return { hash: BLOCK_FORK, parentHash: PARENT_HASH };
        case 'eth_blockNumber':
          if (!holdBlockNumber) return '0x80';
          heldBlock = new Promise<string>((resolve) => { releaseLate = resolve; });
          return heldBlock;
        default:
          throw new Error(`unexpected method ${method}`);
      }
    });

    const onResolved = vi.fn();
    const view = render(<WalletAttempts wallet={ownerA} getRpc={() => Promise.resolve(rpc)} onResolved={onResolved} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Check status on my RPC' }));
    expect(await screen.findByText('The RPC confirmed execution of this transaction.')).toBeTruthy();
    expect(onResolved).toHaveBeenCalledTimes(1);

    // Switching to another account clears the previous status immediately.
    view.rerender(<WalletAttempts wallet={ownerB} getRpc={() => Promise.resolve(rpc)} onResolved={onResolved} />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(await screen.findByText(HASH_OTHER_ACCT)).toBeTruthy();

    // Switching to another chain clears status immediately.
    view.rerender(<WalletAttempts wallet={ownerAChain84532} getRpc={() => Promise.resolve(rpc)} onResolved={onResolved} />);
    expect(screen.queryByRole('status')).toBeNull();

    // Return to ownerA with a fresh session, start a check, then emit chainChanged mid-flight: late result must NOT invoke onResolved.
    const ownerAFresh = makeSession(ACCOUNT_A, 1);
    holdBlockNumber = true;
    view.rerender(<WalletAttempts wallet={ownerAFresh} getRpc={() => Promise.resolve(rpc)} onResolved={onResolved} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check status on my RPC' }));
    await waitFor(() => { expect(rpc.calls.at(-1)?.method).toBe('eth_blockNumber'); });

    act(() => { ownerAFresh.wallet.provider.emit('chainChanged'); });
    await act(async () => { releaseLate('0x80'); await heldBlock; });

    expect(screen.queryByRole('status')).toBeNull();
    expect(onResolved).toHaveBeenCalledTimes(1);
  });

  it('clears stale included outcome when another tab links a replacement to the same attempt', async () => {
    const seeded = seedSubmittedAttempt({ account: ACCOUNT_A, chainId: 1, hash: HASH_ORIG });
    const owner = makeSession(ACCOUNT_A, 1);
    const rpc = mockRpc(1, (method) => {
      switch (method) {
        case 'eth_chainId':
          return '0x1';
        case 'eth_getTransactionByHash':
          return { hash: HASH_ORIG, from: ACCOUNT_A, to: ROUTER, value: '0x1', input: '0x1234', chainId: '0x1', nonce: '0x1', blockNumber: '0x1', blockHash: BLOCK_FORK };
        case 'eth_getTransactionReceipt':
          return { transactionHash: HASH_ORIG, from: ACCOUNT_A, to: ROUTER, status: '0x1', blockNumber: '0x1', blockHash: BLOCK_FORK };
        case 'eth_getBlockByNumber':
          return { hash: BLOCK_FORK, parentHash: PARENT_HASH };
        case 'eth_blockNumber':
          return '0x1';
        default:
          throw new Error(`unexpected method ${method}`);
      }
    });

    render(<WalletAttempts wallet={owner} getRpc={() => Promise.resolve(rpc)} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check status on my RPC' }));
    expect((await screen.findByRole('status')).textContent).toContain('Included in a canonical block');

    // Another tab adds a replacement hash to the exact same attempt record.
    const stored = JSON.parse(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY) ?? '[]') as Record<string, unknown>[];
    const updated = stored.map((entry) => (entry['id'] === seeded.id ? { ...entry, replacements: [HASH_CANCEL] } : entry));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(updated));
    fireEvent(window, new StorageEvent('storage', { key: ATTEMPT_JOURNAL_KEY }));

    await waitFor(() => {
      expect(screen.queryByRole('status')).toBeNull();
    });
  });

  it('does not report or show a result when another tab changes the record before the check ends', async () => {
    seedSubmittedAttempt();
    const owner = makeSession(ACCOUNT_A, 1);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const rpc = mockRpc(1, (method) => {
      switch (method) {
        case 'eth_chainId':
          return '0x1';
        case 'eth_getTransactionByHash':
          return { hash: HASH_ORIG, from: ACCOUNT_A, to: ROUTER, value: '0x1', input: '0x1234', chainId: '0x1', nonce: '0x1', blockNumber: '0x1', blockHash: BLOCK_FORK };
        case 'eth_getTransactionReceipt':
          return { transactionHash: HASH_ORIG, from: ACCOUNT_A, to: ROUTER, status: '0x1', blockNumber: '0x1', blockHash: BLOCK_FORK };
        case 'eth_getBlockByNumber':
          return { hash: BLOCK_FORK, parentHash: PARENT_HASH };
        case 'eth_blockNumber':
          return held.then(() => '0x80');
        default:
          throw new Error(`unexpected method ${method}`);
      }
    });

    const onResolved = vi.fn();
    render(<WalletAttempts wallet={owner} getRpc={() => Promise.resolve(rpc)} onResolved={onResolved} />);
    const checkBtn = await screen.findByRole<HTMLButtonElement>('button', { name: 'Check status on my RPC' });
    fireEvent.click(checkBtn);
    await waitFor(() => { expect(rpc.calls.at(-1)?.method).toBe('eth_blockNumber'); });

    // The other tab's journal write lands before its storage event, so this row has not re-rendered yet.
    const [row] = readAttempts();
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([{ ...row, nonce: 1, replacements: [HASH_CANCEL] }]));
    await act(async () => { release(); await held; });
    await waitFor(() => { expect(checkBtn.disabled).toBe(false); });

    expect(onResolved).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
    expect(owner.wallet.provider.calls).toEqual([]);
  });
});
