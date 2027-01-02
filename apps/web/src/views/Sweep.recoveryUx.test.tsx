// @vitest-environment jsdom
import type { Address, Hex, RpcClient } from '@ghostpay/chain-adapters';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserAttemptLocks } from '../lib/duplicateAttemptJournal';
import { MemoryKeyVaultStore, setKeyVaultStoreForTests } from '../lib/keyVault';
import type { ScanMatch } from '../lib/scanClient';
import { ServicesContext } from '../lib/services';
import { clearSession, generateSession } from '../lib/session';
import { DEFAULT_SETTINGS, SETTINGS_KEY } from '../lib/settings';
import * as sweepLib from '../lib/sweep';
import { MAX_SWEEP_ATTEMPTS, SWEEP_JOURNAL_KEY } from '../lib/sweepAttemptJournal';
import * as appState from '../state';
import { AppContext, beginSweepAttempt, getSweepAttempt, refreshSweepAttemptsForTests, resetSweepAttemptsForTests, type AppState } from '../state';
import type { SweepAttemptView } from '../lib/sweepAttemptStore';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { makeServices } from '../test/render';
import { createSweepOrigin, journalRecords, type SweepOrigin } from '../test/sweepTabs';
import { Sweep } from './Sweep';

const CHAIN = 84532;
const OWNER = '0x5555555555555555555555555555555555555555' as Address;
const DEST = '0x6666666666666666666666666666666666666666' as Address;
const HASH_1: Hex = `0x${'aa'.repeat(32)}`;
const HASH_2: Hex = `0x${'bb'.repeat(32)}`;
const BLOCK = { number: '0x10', hash: `0x${'f1'.repeat(32)}` };
const HALF_ETH = 500_000_000_000_000_000n;
const FORGOTTEN_RE = /The configured RPC no longer reports any recorded transaction/;
const LOST_REPLY_RE = /may already have been broadcast/;
const EXPLORER_CAVEAT_RE = /Check it on your RPC or a block explorer you trust before relying on it\./;
const NO_ADDRESS_OR_HASH_RE = /0x[0-9a-f]{40,}/i;
const NO_AMOUNT_RE = /\d+(?:[.,]\d+)?\s*(?:ETH|USDC|USD)\b/;

interface RpcBehavior {
  balance?: bigint;
  receipt?: unknown;
  receiptFor?: (hash: unknown) => unknown;
  txByHash?: unknown;
  finalizedNonce?: string;
}

function mountSweep(behavior: RpcBehavior = {}, options: { readonly noRpc?: boolean } = {}) {
  const calls: { method: string; params: readonly unknown[] }[] = [];
  const announced: string[] = [];
  const inner: RpcClient = {
    chainId: CHAIN,
    request: (method, params) => {
      calls.push({ method, params });
      if (method === 'eth_getBalance') return Promise.resolve(`0x${(behavior.balance ?? HALF_ETH).toString(16)}`);
      if (method === 'eth_getTransactionReceipt') {
        return Promise.resolve(behavior.receiptFor === undefined ? behavior.receipt ?? null : behavior.receiptFor(params[0]));
      }
      if (method === 'eth_getBlockByNumber') {
        if (params[0] === BLOCK.number) return Promise.resolve(BLOCK);
        return Promise.resolve(null);
      }
      if (method === 'eth_getTransactionCount') return Promise.resolve(behavior.finalizedNonce ?? '0x0');
      if (method === 'eth_getTransactionByHash') return Promise.resolve(behavior.txByHash ?? null);
      return Promise.resolve(null);
    },
    blockNumber: () => Promise.resolve(0n),
    getBlock: () => Promise.resolve(null),
    getLogs: () => Promise.resolve([]),
  };
  const rpc = withManifestChain(inner);
  const match = {
    chainId: CHAIN,
    stealthAddress: OWNER,
    viaRouter: false,
    tagMatches: true,
    receipt: 'claimed',
    metadata: { kind: 'native' },
    announcement: {},
  } as unknown as ScanMatch;
  const app: AppState = {
    view: 'sweep',
    setView: () => undefined,
    settings: { ...DEFAULT_SETTINGS, rpcUrls: options.noRpc === true ? {} : { [String(CHAIN)]: 'https://rpc.example/' } },
    updateSettings: () => true,
    session: generateSession(),
    fragment: undefined,
    setFragment: () => undefined,
    matches: [match],
    setMatches: () => undefined,
    sweepTarget: { match, chainId: CHAIN },
    selectForSweep: () => undefined,
    getRpc: () => Promise.resolve(options.noRpc === true ? undefined : rpc),
    getSecondaryRpc: () => Promise.resolve(undefined),
    announce: (message) => { announced.push(message); },
  };
  const services = makeServices({
    loadManifest: (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) }),
  });
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, rpcUrls: app.settings.rpcUrls }));
  const tree = (mounted: boolean) => (
    <ServicesContext.Provider value={services}>
      <AppContext.Provider value={app}>
        {mounted && <Sweep />}
      </AppContext.Provider>
    </ServicesContext.Provider>
  );
  const { rerender } = render(tree(true));
  return { calls, announced, remount: () => { rerender(tree(false)); rerender(tree(true)); } };
}

function mockDirectReview(): void {
  vi.spyOn(sweepLib, 'reviewDirectSweep').mockImplementation(({ target, destination, amount }) =>
    Promise.resolve<sweepLib.DirectSweepReview>({
      owner: target.owner,
      destination,
      sent: amount,
      feeBudget: 42_000_000_000_000n,
      gas: 21_000n,
      maxFeePerGas: 2_000_000_000n,
      maxGasCost: 42_000_000_000_000n,
      reviewedAt: 1_800_000_000,
      digest: HASH_1,
      simulation: 'ok',
    }),
  );
}

beforeEach(async () => {
  await refreshSweepAttemptsForTests(true);
  clearSession();
  setKeyVaultStoreForTests(new MemoryKeyVaultStore());
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetSweepAttemptsForTests();
  await refreshSweepAttemptsForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  clearSession();
  setKeyVaultStoreForTests(undefined);
});

describe.each(['unknown-after-handoff', 'refused'] as const)('Sweep relayed deadline for %s', (status) => {
  it.each([
    [1_700_000_000, '2023-11-14T22:13:20.000Z'],
    [8_640_000_000_000, '+275760-09-13T00:00:00.000Z'],
    [8_640_000_000_001, 'invalid time'],
    [Number.MAX_SAFE_INTEGER, 'invalid time'],
  ] as const)('renders %s seconds without changing the recorded outcome', async (deadline, display) => {
    const lock = await beginSweepAttempt({
      chainId: CHAIN, owner: OWNER, expectedHash: HASH_1, status,
      order: { relayer: DEST, nonce: 7n, deadline },
    });
    const m = mountSweep();
    const unknown = status === 'unknown-after-handoff';
    const notice = screen.getByText(unknown ? 'Outcome unknown' : 'Relayer refused the order').closest('[role="note"]');
    expect(notice?.textContent).toContain(unknown ? `It can execute until ${display}.` : `the signed order stays valid until ${display}.`);
    expect(notice?.textContent).toContain(HASH_1);
    expect(notice?.textContent).toContain('reported by the relayer, not verified');
    expect(screen.queryByRole('button', { name: 'Check status' }) !== null).toBe(unknown);
    expect(m.calls).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('0.5 ETH');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(unknown);
    expect(getSweepAttempt(CHAIN, OWNER)).toEqual(lock);
  });
});

describe('HD-3 Sweep receipt interleavings', () => {
  const included = { chainId: CHAIN, owner: OWNER, nonce: 7, expectedHash: HASH_1, status: 'included' } as const;
  const next = { ...included, nonce: 8, expectedHash: `0x${'cc'.repeat(32)}`, status: 'unknown-after-handoff' } as const;
  const receipt = (transactionHash: Hex) => ({ transactionHash, status: '0x1', blockNumber: BLOCK.number, blockHash: BLOCK.hash });
  const lookup = (hash: Hex) => ({ method: 'eth_getTransactionReceipt', params: [hash] });
  const canonical = { method: 'eth_getBlockByNumber', params: [BLOCK.number, false] };
  const check = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Check status' });
  const review = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' });
  let origin: SweepOrigin;

  beforeEach(() => {
    origin = createSweepOrigin();
    vi.stubGlobal('indexedDB', origin.indexedDB);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  async function startHeldCheck(hash: Hex) {
    let resolveReceipt!: (value: ReturnType<typeof receipt>) => void;
    const held = new Promise<ReturnType<typeof receipt>>((resolve) => { resolveReceipt = resolve; });
    const behavior: RpcBehavior = { receipt: held };
    const mounted = mountSweep(behavior);
    expect(screen.getByText('Included on chain').closest('[role="note"]')?.textContent).toContain(hash);
    fireEvent.click(check());
    await waitFor(() => expect(mounted.calls).toEqual([lookup(hash)]));
    expect(check().disabled).toBe(true);
    const reply = async (value: ReturnType<typeof receipt>) => {
      await act(async () => { resolveReceipt(value); await held; });
    };
    return { ...mounted, behavior, reply };
  }

  async function expectJournal(lock: sweepLib.SweepLock, neighbors: readonly sweepLib.SweepLock[] = []) {
    for (const text of [await origin.readSnapshot(), window.localStorage.getItem(SWEEP_JOURNAL_KEY)]) {
      const rows = journalRecords(text);
      expect(rows.filter((row) => row['owner'] === OWNER)).toEqual([lock]);
      expect(rows.filter((row) => row['owner'] !== OWNER)).toEqual(neighbors);
    }
  }

  it('never reports the restored H1 as freshly included after checking only H2', async () => {
    const successor = { ...included, expectedHash: HASH_2, otherHashes: [HASH_1] };
    const restored = { ...included, otherHashes: [HASH_2] };
    const lagging = origin.openTab({ lagging: true, locks: browserAttemptLocks });
    await lagging.store.begin(included);
    await lagging.store.waitForRefresh();

    // As in evictSuccessor: the peer evicts H2, then restoring H1 consumes the last resolved slot.
    const pending = Array.from({ length: MAX_SWEEP_ATTEMPTS - 2 }, (_, i): sweepLib.SweepLock => ({
      ...included, owner: `0x${(i + 1).toString(16).padStart(40, '0')}`, status: 'submitted',
      expectedHash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
    }));
    const full = JSON.stringify([successor, { ...included, owner: DEST }, ...pending]);
    await origin.writeSnapshot(full);
    origin.shared.set(SWEEP_JOURNAL_KEY, full);
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, full);
    const m = await startHeldCheck(HASH_2);
    await refreshSweepAttemptsForTests(true);

    // Bridge the peer tabs' shared mirror into the real app's storage listener.
    async function deliverMirror() {
      await act(async () => {
        window.localStorage.setItem(SWEEP_JOURNAL_KEY, origin.shared.get(SWEEP_JOURNAL_KEY)!);
        window.dispatchEvent(new StorageEvent('storage', { key: SWEEP_JOURNAL_KEY }));
        await refreshSweepAttemptsForTests(true);
      });
    }
    const peer = origin.openTab({ locks: browserAttemptLocks });
    const extra = await peer.store.begin({ ...next, owner: '0x7777777777777777777777777777777777777777' });
    await deliverMirror();
    expect(journalRecords(await origin.readSnapshot()).some((row) => row['owner'] === OWNER)).toBe(false);
    expect(getSweepAttempt(CHAIN, OWNER)).toEqual(successor);
    await lagging.store.refresh();
    await deliverMirror();
    const neighbors = [...pending, extra];
    await expectJournal(restored, neighbors);
    expect(m.calls).toEqual([lookup(HASH_2)]);

    await m.reply(receipt(HASH_2));
    await waitFor(() => expect(check().disabled).toBe(false));
    expect(m.calls).toEqual([lookup(HASH_2), canonical]);
    expect(screen.queryByText('Included on chain')).toBeNull();
    expect(getSweepAttempt(CHAIN, OWNER)).toEqual({ ...restored, awaitingRecheck: 'unknown-after-handoff' });
    expect(screen.getByText('Outcome unknown')).toBeTruthy();
    expect(screen.getByText(/Check again\.|Try again\./)).toBeTruthy();
    await act(async () => { await refreshSweepAttemptsForTests(); });
    await expectJournal(restored, neighbors);
    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('0.5 ETH');
    expect(review().disabled).toBe(true);
    await expect(beginSweepAttempt(next)).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } });

    // Only a new lookup of the restored primary and its mined sibling may clear the veto.
    m.behavior.receiptFor = (hash) => hash === HASH_2 ? receipt(HASH_2) : null;
    const beforeRetry = m.calls.length;
    fireEvent.click(check());
    await waitFor(() => expect(check().disabled).toBe(false));
    expect(m.calls.slice(beforeRetry)).toEqual([lookup(HASH_1), lookup(HASH_2), canonical]);
    expect(screen.getByText('Included on chain').closest('[role="note"]')?.textContent).toContain(HASH_2);
    expect(review().disabled).toBe(false);
    expect(getSweepAttempt(CHAIN, OWNER)).toEqual(successor);
    await expectJournal(successor, neighbors);
    await act(async () => { await expect(beginSweepAttempt(next)).resolves.toEqual(next); });
    await expectJournal(next, neighbors);
  });

  it('hides replacement review and signing when an unknown-after-handoff lock has awaitingRecheck set', async () => {
    const unknownLock: sweepLib.SweepLock = { ...included, status: 'unknown-after-handoff' };
    const text = JSON.stringify([unknownLock]);
    await origin.writeSnapshot(text);
    origin.shared.set(SWEEP_JOURNAL_KEY, text);
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, text);
    await refreshSweepAttemptsForTests(true);
    const heldView: SweepAttemptView = { ...unknownLock, awaitingRecheck: 'unknown-after-handoff' };
    const viewSpy = vi.spyOn(appState, 'useSweepAttempt').mockReturnValue(heldView);
    const getSpy = vi.spyOn(appState, 'getSweepAttempt').mockReturnValue(heldView);
    try {
      mountSweep({ balance: HALF_ETH });
      expect(appState.isSweepJournalBroken()).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
      await screen.findByText('0.5 ETH');
      expect(review().disabled).toBe(true);
      expect(screen.queryByRole('button', { name: 'Review replacement' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Sign a replacement with the same nonce' })).toBeNull();
    } finally {
      viewSpy.mockRestore();
      getSpy.mockRestore();
    }
  });

  it('releases a cancelled check before its receipt returns and ignores the late result after admission', async () => {
    await beginSweepAttempt(included);
    const m = await startHeldCheck(HASH_1);
    try {
      await expect(beginSweepAttempt(next)).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } });
      m.remount();
      m.behavior.receipt = receipt(HASH_1);
      fireEvent.click(check());
      await waitFor(() => expect(check().disabled).toBe(false));
      expect(m.calls).toEqual([lookup(HASH_1), lookup(HASH_1), canonical]);
      expect(screen.getByText('Included on chain')).toBeTruthy();
      await expectJournal(included);
      fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
      await screen.findByText('0.5 ETH');
      expect(review().disabled).toBe(false);
      await act(async () => { await expect(beginSweepAttempt(next)).resolves.toEqual(next); });
      await expectJournal(next);
    } finally {
      await m.reply({ ...receipt(HASH_1), status: '0x0' });
    }
    expect(m.calls).toEqual([lookup(HASH_1), lookup(HASH_1), canonical, { method: 'eth_getBalance', params: [OWNER, 'latest'] }]);
    expect(getSweepAttempt(CHAIN, OWNER)).toEqual(next);
    await expectJournal(next);
    expect(screen.getByText('Outcome unknown').closest('[role="note"]')?.textContent).toContain(next.expectedHash);
    expect(screen.queryByText('Included on chain')).toBeNull();
    expect(review().disabled).toBe(true);
  });
});

describe('Sweep recovery & UX fixes (HD-3, HD-7, HD-8, S1, S2, S3)', () => {
  it('re-locks a legacy order after an orphaned receipt without suggesting same-nonce recovery', async () => {
    const legacy = { chainId: CHAIN, owner: OWNER, expectedHash: HASH_1, status: 'included' } as const;
    await beginSweepAttempt(legacy);
    const behavior: RpcBehavior = { receipt: null };
    mountSweep(behavior);
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    expect(await screen.findByText('Outcome unknown')).toBeTruthy();
    expect(getSweepAttempt(CHAIN, OWNER)).toEqual({ ...legacy, status: 'unknown-after-handoff' });
    expect(screen.getByText(HASH_1)).toBeTruthy();
    expect(screen.queryByText(/replacement|same nonce/i)).toBeNull();
    expect(screen.queryByText('Included on chain')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('0.5 ETH');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(true);
    behavior.receipt = { transactionHash: HASH_1, status: '0x1', blockNumber: BLOCK.number, blockHash: BLOCK.hash };
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    expect(await screen.findByText('Included on chain')).toBeTruthy();
    expect(getSweepAttempt(CHAIN, OWNER)).toEqual(legacy);
  });

  it('HD-3: keeps Check status and explorer caveat on an included attempt without auto-reading RPC, and updates on reorg', async () => {
    await beginSweepAttempt({ chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: HASH_1, status: 'included' });
    const behavior: RpcBehavior = {
      receipt: { transactionHash: HASH_1, status: '0x1', blockNumber: BLOCK.number, blockHash: BLOCK.hash },
    };
    const m = mountSweep(behavior);
    expect(screen.getByText('Included on chain')).toBeTruthy();
    expect(screen.getByText(HASH_1)).toBeTruthy();
    expect(screen.getByText(EXPLORER_CAVEAT_RE)).toBeTruthy();
    expect(m.calls).toEqual([]);

    const checkBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Check status' });
    fireEvent.click(checkBtn);
    expect(checkBtn.getAttribute('aria-busy')).toBe('true');
    await waitFor(() => {
      expect(m.calls.some((c) => c.method === 'eth_getTransactionReceipt')).toBe(true);
      expect(checkBtn.disabled).toBe(false);
      expect(checkBtn.getAttribute('aria-busy')).toBe('false');
    });
    expect(screen.getByText('Included on chain')).toBeTruthy();
    expect(screen.queryByText(/No receipt found/)).toBeNull();

    // Simulate a reorg that orphaned the transaction.
    behavior.receipt = null;
    behavior.txByHash = null;
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    expect(await screen.findByText('Outcome unknown')).toBeTruthy();
    expect(screen.getByText(HASH_1)).toBeTruthy();
    const note = screen.getByText(FORGOTTEN_RE);
    expect(note.getAttribute('role')).toBe('status');
    expect(note.getAttribute('aria-live')).toBe('polite');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
  });

  it('HD-3: downgrades a reorged included attempt still in the mempool to Submitted', async () => {
    await beginSweepAttempt({ chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: HASH_1, status: 'included' });
    mountSweep({ receipt: null, txByHash: { hash: HASH_1 } });
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    expect(await screen.findByText('Submitted')).toBeTruthy();
    expect(screen.getByText(HASH_1)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
  });

  it('HD-7: clears the stale unknown-outcome alert once Check status resolves the transaction', async () => {
    mockDirectReview();
    const behavior: RpcBehavior = { receipt: null };
    vi.spyOn(sweepLib, 'directSweep').mockImplementation(async (input) => {
      const attempted: sweepLib.DirectSweepAttempt = {
        chainId: CHAIN, owner: OWNER, nonce: 0, destination: input.destination, asset: 'native',
        amount: input.amount, expectedHash: HASH_1, status: 'unknown-after-handoff',
      };
      await input.onBeforeHandoff?.(attempted);
      throw new sweepLib.DirectSweepOutcomeUnknownError({ key: 'transaction.sweep.unknown' }, attempted, 'ok');
    });
    mountSweep(behavior);
    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('0.5 ETH');
    fireEvent.change(screen.getByLabelText(/^Destination address/), { target: { value: DEST } });
    fireEvent.click(screen.getByRole('button', { name: 'Review direct sweep' }));
    await screen.findByRole('region', { name: 'Review direct sweep' });
    fireEvent.click(screen.getByRole('button', { name: 'Sign and broadcast directly' }));

    expect(await screen.findByText('Outcome unknown')).toBeTruthy();
    expect(screen.getAllByRole('alert').some((a) => LOST_REPLY_RE.test(a.textContent ?? ''))).toBe(true);

    // Still pending: the alert stays visible.
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    expect(await screen.findByText(/No receipt found/)).toBeTruthy();
    expect(screen.getAllByRole('alert').some((a) => LOST_REPLY_RE.test(a.textContent ?? ''))).toBe(true);

    // Mined: the stale unknown-outcome alert clears.
    behavior.receipt = { transactionHash: HASH_1, status: '0x1', blockNumber: BLOCK.number, blockHash: BLOCK.hash };
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    expect(await screen.findByText('Included on chain')).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryAllByRole('alert').some((a) => LOST_REPLY_RE.test(a.textContent ?? ''))).toBe(false);
    });
  });

  it('HD-8: clears the RPC-forgot note when a same-nonce replacement is submitted', async () => {
    await beginSweepAttempt({ chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: HASH_1, status: 'submitted' });
    mockDirectReview();
    vi.spyOn(sweepLib, 'directSweep').mockImplementation(async (input) => {
      const attempted: sweepLib.DirectSweepAttempt = {
        chainId: CHAIN, owner: OWNER, nonce: 0, destination: input.destination, asset: 'native',
        amount: input.amount, expectedHash: HASH_2, status: 'unknown-after-handoff',
      };
      await input.onBeforeHandoff?.(attempted);
      return { hash: HASH_2, sent: input.amount, maxGasCost: 42_000_000_000_000n, attempt: { ...attempted, status: 'submitted' }, simulation: 'ok' };
    });
    mountSweep({ receipt: null, txByHash: null });

    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    expect(await screen.findByText('Outcome unknown')).toBeTruthy();
    expect(screen.getByText(FORGOTTEN_RE)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('0.5 ETH');
    fireEvent.change(screen.getByLabelText(/^Destination address/), { target: { value: DEST } });
    fireEvent.click(screen.getByRole('button', { name: 'Review replacement', description: /one-time address.*destination.*RPC provider/ }));
    await screen.findByRole('region', { name: 'Review replacement' });
    fireEvent.click(screen.getByRole('button', { name: 'Sign a replacement with the same nonce' }));

    // The journal first publishes HASH_2 with an unknown outcome, then records submission.
    expect(await screen.findByText('Submitted')).toBeTruthy();
    expect(screen.getByText(HASH_2)).toBeTruthy();
    expect(screen.queryByText('Outcome unknown')).toBeNull();
    expect(screen.queryByText(FORGOTTEN_RE)).toBeNull();
  });

  it('S1 & S2: moves focus cleanly (never to Sign) and announces balance read and review opening without sensitive values', async () => {
    mockDirectReview();
    vi.spyOn(sweepLib, 'directSweep').mockImplementation(async (input) => {
      const attempted: sweepLib.DirectSweepAttempt = {
        chainId: CHAIN, owner: OWNER, nonce: 0, destination: input.destination, asset: 'native',
        amount: input.amount, expectedHash: HASH_1, status: 'unknown-after-handoff',
      };
      await input.onBeforeHandoff?.(attempted);
      return { hash: HASH_1, sent: input.amount, maxGasCost: 42_000_000_000_000n, attempt: { ...attempted, status: 'submitted' }, simulation: 'ok' };
    });
    const m = mountSweep();

    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('0.5 ETH');
    expect(m.announced.some((msg) => /balance/i.test(msg))).toBe(true);

    fireEvent.change(screen.getByLabelText(/^Destination address/), { target: { value: DEST } });
    fireEvent.click(screen.getByRole('button', { name: 'Review direct sweep' }));
    const reviewRegion = await screen.findByRole('region', { name: 'Review direct sweep' });
    const signBtn = screen.getByRole('button', { name: 'Sign and broadcast directly' });
    expect(reviewRegion.getAttribute('tabindex')).toBe('-1');
    await waitFor(() => {
      expect(document.activeElement).toBe(reviewRegion);
      expect(document.activeElement).not.toBe(signBtn);
    });
    expect(m.announced.some((msg) => /review/i.test(msg))).toBe(true);

    fireEvent.click(signBtn);
    expect(await screen.findByText('Submitted')).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).not.toBe(signBtn);
      expect(document.activeElement?.textContent).toContain('Submitted');
    });

    for (const msg of m.announced) {
      expect(msg).not.toMatch(NO_ADDRESS_OR_HASH_RE);
      expect(msg).not.toMatch(NO_AMOUNT_RE);
    }
  });

  it('S2: does not announce a balance read when no RPC is configured', async () => {
    const m = mountSweep({}, { noRpc: true });
    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    expect(await screen.findByText(/No RPC is configured for this chain in Settings/)).toBeTruthy();
    expect(m.announced.some((msg) => /balance/i.test(msg))).toBe(false);
  });

  it('S3: explains near the disabled Review direct sweep button that balance must be read first, without auto-reading', async () => {
    const behavior: RpcBehavior = { balance: HALF_ETH };
    const m = mountSweep(behavior);
    const reviewBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' });
    expect(reviewBtn.disabled).toBe(true);
    expect(m.calls).toEqual([]);
    const describedBy = reviewBtn.getAttribute('aria-describedby');
    if (describedBy === null) throw new Error('expected aria-describedby on disabled Review direct sweep button');
    const note = document.getElementById(describedBy);
    expect(note?.textContent).toMatch(/balance/i);
    expect(reviewBtn.closest('.stack')?.contains(note)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('0.5 ETH');
    expect(reviewBtn.disabled).toBe(false);
    expect(document.getElementById(describedBy)).toBeNull();
    expect(document.getElementById(reviewBtn.getAttribute('aria-describedby') ?? '')?.textContent).toMatch(/one-time address.*destination.*RPC provider/);

    // Zero balance disables review without falsely asking to read balance first.
    behavior.balance = 0n;
    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('0 ETH');
    expect(reviewBtn.disabled).toBe(true);
    expect(document.getElementById(describedBy)).toBeNull();
    expect(reviewBtn.getAttribute('aria-describedby')).toBeNull();
  });
});
