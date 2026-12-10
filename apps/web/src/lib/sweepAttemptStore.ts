import { updateJournalSnapshot } from './attemptJournalStorage';
import type { AttemptLockManager } from './duplicateAttemptJournal';
import { UserFacingError } from './errors';
import type { SweepLock } from './sweep';
import {
  encodeSweepJournal,
  isUnresolvedSweepLock,
  MAX_OTHER_HASHES,
  MAX_SWEEP_ATTEMPTS,
  parseSweepJournal,
  readSweepAttempts,
  reconcileSweepJournals,
  sameSweepAttempt,
  SWEEP_JOURNAL_DATABASE,
  SWEEP_JOURNAL_KEY,
  SWEEP_JOURNAL_LOCK,
  sweepAttemptKey,
  SweepJournalStoreUnreachableError,
  SweepJournalUnavailableError,
  toSweepLock,
  type SweepJournalLegacyStorage,
  type SweepJournalStorage,
} from './sweepAttemptJournal';

/*
 * Per-tab holder for sweep signing locks (GP-SWEEP-OUTCOME-01; FABLE-P1 / INV-C08, spec
 * docs/handoffs/GP-SYSTEM-INVARIANTS/FABLE_RESOLUTION.md). Every tab (and every simulated tab in tests) owns one
 * instance: its in-memory map, listeners, hydration flag and broken latch are never shared.
 *
 * Authority: the IndexedDB snapshot in database `ghostpay-sweep-attempt-journal`, read and written in one `strict`
 * readwrite transaction while this browser's exclusive Web Lock `ghostpay:durable-sweep-attempts:v1` is held. Every
 * admission (begin), outcome (resolve), abandon and discard is a read-modify-write of that snapshot under the lock, so
 * two tabs can never both admit a sweep for one (chain, owner) and no write drops another key's record (SI-P1-a, b).
 * `begin` resolves only after the transaction completed, so the lock is durable before any signed bytes leave the page
 * (SI-P1-c). `localStorage` is a mirror written after each commit, and it, its `storage` events and this map are
 * advisory only (SI-P1-f). The lock body is one IndexedDB transaction plus a synchronous mirror write: no RPC, relayer,
 * signing or other lock inside (Ordering 8), and it never nests with the wallet journal lock.
 *
 * Failure classes. *Unavailable* ({@link SweepJournalStoreUnreachableError}: no Web Locks or IndexedDB, lock wait
 * timeout, database open error/timeout/blocked, aborted transaction) fails the operation closed and the next one retries;
 * it never latches. *Invalid* ({@link SweepJournalUnavailableError}: malformed snapshot, mirror or legacy copy, reconcile
 * conflict, mirror write or read-back failure) latches `broken` until the user discards after review or reloads.
 */

export interface SweepJournalAccess {
  /** Durable mirror (`localStorage`); undefined outside a browser. */
  readonly storage: () => SweepJournalStorage | undefined;
  /** Pre-durable tab-scoped store (`sessionStorage`) merged once; undefined where none exists. */
  readonly legacy: () => SweepJournalLegacyStorage | undefined;
  /** Cross-tab exclusive lock manager (production: bounded `navigator.locks`); may throw when unavailable. */
  readonly locks?: () => AttemptLockManager;
  /** IndexedDB database holding the authoritative snapshot (tests stub the global `indexedDB`). */
  readonly database?: string;
  /** Wires the mirror-refresh handler to the platform's `storage` event; called once on first hydration. */
  readonly listen?: (handler: (key: string | null) => void) => void;
}

export type SweepResolveOutcome = 'recorded' | 'changed' | 'unavailable';

export interface SweepAttemptStore {
  /**
   * Admits a sweep: commits `attempt` (projected onto the lock fields) to the authoritative snapshot and resolves only
   * after the transaction completed. Rejects `error.sweepState.pending` while another unresolved lock holds the key.
   * `replaces` takes over exactly that lock with the same owner nonce (L2-F2, B-R5). Records nothing on rejection, except
   * that a mirror failure after the commit keeps the durable lock and latches the journal broken.
   */
  begin(attempt: SweepLock, replaces?: SweepLock): Promise<SweepLock>;
  /** Compare-and-swap outcome: `next` replaces the stored lock only while it is still `from`. Never throws. */
  resolve(from: SweepLock, next: SweepLock): Promise<SweepResolveOutcome>;
  /**
   * Releases a lock this execution committed but never handed off (SI-P1-d i): by compare-and-swap, restores `previous`
   * (the lock a re-sign replaced), else the record this lock replaced when `begin` committed it (a resolved outcome),
   * else deletes the key. A foreign or changed lock is left alone. Never throws.
   */
  abandon(lock: SweepLock, previous?: SweepLock): Promise<void>;
  /** Unconditional per-key write under the lock (tests and tooling only; no production caller). Fails like every operation. */
  record(attempt: SweepLock): Promise<void>;
  /** Advisory view of the lock for (chain, owner). */
  get(chainId: number, owner: string): SweepLock | undefined;
  isBroken(): boolean;
  subscribe(listener: () => void): () => void;
  /**
   * The user's explicit whole-journal discard after review (the stated exception to SI-P1-b): empties the snapshot under
   * the lock without parsing it, then removes the mirror and legacy copies. False (nothing re-armed) on any failure.
   */
  discard(): Promise<boolean>;
  /** One authoritative refresh (coalesced); never rejects. */
  refresh(): Promise<void>;
  /** Mirror-refresh handler for a `storage` event (`key === null` is `clear()`). */
  handleStorageEvent(key: string | null): void;
  reset(opts?: { readonly keepStorage?: boolean }): void;
}

/** A mirror write or read-back failed after the snapshot committed: the invalid class, carrying what was committed. */
class SweepMirrorWriteError extends SweepJournalUnavailableError {
  public constructor(public readonly records: readonly SweepLock[]) {
    super();
  }
}

type JournalOp<T> = (draft: Map<string, SweepLock>, context: { readonly snapshotMissing: boolean }) => T;

interface Committed<T> {
  readonly result: T;
  readonly records: readonly SweepLock[];
  /** No snapshot existed before this transaction (first run, or IndexedDB evicted). */
  readonly snapshotMissing: boolean;
}

const keyOf = (a: Pick<SweepLock, 'chainId' | 'owner'>): string => sweepAttemptKey(a.chainId, a.owner);

/**
 * Only a direct lock (an owner nonce, no relayed order) whose handoff outcome is unknown may be replaced, and only with
 * that same nonce. A submitted transaction was accepted by the node, which would refuse a replacement without a fee bump.
 */
function sameNonceReplacement(existing: SweepLock, next: SweepLock): boolean {
  return existing.status === 'unknown-after-handoff' && existing.order === undefined && next.order === undefined && existing.nonce !== undefined && next.nonce === existing.nonce;
}

export function sameLock(a: SweepLock, b: SweepLock): boolean {
  return a.status === b.status
    && a.nonce === b.nonce
    && a.expectedHash?.toLowerCase() === b.expectedHash?.toLowerCase()
    && (a.otherHashes ?? []).join().toLowerCase() === (b.otherHashes ?? []).join().toLowerCase()
    && a.order?.relayer.toLowerCase() === b.order?.relayer.toLowerCase()
    && a.order?.nonce === b.order?.nonce
    && a.order?.deadline === b.order?.deadline;
}

export function createSweepAttemptStore(access: SweepJournalAccess): SweepAttemptStore {
  const database = access.database ?? SWEEP_JOURNAL_DATABASE;
  const memory = new Map<string, SweepLock>();
  const listeners = new Set<() => void>();
  let hydrated = false;
  let broken = false;
  let listening = false;
  let generation = 0;
  let refreshing: Promise<void> | undefined;
  let refreshAgain = false;

  let hydrating = false;
  let notifyQueued = false;
  const notifyNow = (): void => { for (const l of listeners) l(); };
  // Hydration runs inside a React getSnapshot (render): its notifications are deferred so no subscriber updates while
  // another component renders.
  const notify = (): void => {
    if (!hydrating) { notifyNow(); return; }
    if (notifyQueued) return;
    notifyQueued = true;
    queueMicrotask(() => { notifyQueued = false; notifyNow(); });
  };
  /** The record each committed lock replaced (by object identity), so an abandon without `previous` restores it. */
  const replacedBy = new WeakMap<SweepLock, SweepLock>();

  const latchBroken = (): void => {
    if (broken) return;
    broken = true;
    notify();
  };

  /** Replaces memory with `records`; unchanged entries keep their identity for `useSyncExternalStore`. */
  function apply(records: readonly SweepLock[], gen = generation): void {
    if (gen !== generation) return;
    const next = new Map<string, SweepLock>();
    for (const a of records) {
      const key = keyOf(a);
      const prev = memory.get(key);
      next.set(key, prev !== undefined && sameLock(prev, a) ? prev : a);
    }
    const changed = next.size !== memory.size || [...next].some(([key, a]) => memory.get(key) !== a);
    if (!changed) return;
    memory.clear();
    for (const [key, a] of next) memory.set(key, a);
    notify();
  }

  function lockManager(): AttemptLockManager {
    if (access.locks === undefined) throw new SweepJournalStoreUnreachableError();
    try {
      return access.locks();
    } catch {
      throw new SweepJournalStoreUnreachableError();
    }
  }

  /** The lock body: one IndexedDB transaction, then the synchronous mirror write. No other await. */
  async function lockedUpdate<T>(op: JournalOp<T>, storage: SweepJournalStorage): Promise<Committed<T>> {
    const mirror = readSweepAttempts(storage);
    const legacy = access.legacy();
    let legacyRaw: string | null = null;
    let legacyLocks: readonly SweepLock[] = [];
    if (legacy !== undefined) {
      try { legacyRaw = legacy.getItem(SWEEP_JOURNAL_KEY); } catch { throw new SweepJournalUnavailableError(); }
      if (legacyRaw !== null) legacyLocks = parseSweepJournal(legacyRaw);
    }
    let snapshotMissing = false;
    let updated: { readonly result: T; readonly snapshot: string };
    try {
      updated = await updateJournalSnapshot((saved) => {
        if (saved !== undefined && typeof saved !== 'string') throw new SweepJournalUnavailableError();
        snapshotMissing = saved === undefined;
        const authority = saved === undefined ? undefined : parseSweepJournal(saved);
        const draft = new Map<string, SweepLock>();
        for (const a of reconcileSweepJournals(authority, mirror, legacyLocks)) draft.set(keyOf(a), a);
        const result = op(draft, { snapshotMissing: saved === undefined });
        return { result, snapshot: encodeSweepJournal([...draft.values()]) };
      }, database);
    } catch (e) {
      if (e instanceof UserFacingError) throw e;
      throw new SweepJournalStoreUnreachableError();
    }
    const records = parseSweepJournal(updated.snapshot);
    try {
      if (storage.getItem(SWEEP_JOURNAL_KEY) !== updated.snapshot) {
        storage.setItem(SWEEP_JOURNAL_KEY, updated.snapshot);
        if (storage.getItem(SWEEP_JOURNAL_KEY) !== updated.snapshot) throw new Error('mirror read-back');
      }
      if (legacy !== undefined && legacyRaw !== null) {
        legacy.removeItem(SWEEP_JOURNAL_KEY);
        if (legacy.getItem(SWEEP_JOURNAL_KEY) !== null) throw new Error('legacy read-back');
      }
    } catch {
      throw new SweepMirrorWriteError(records);
    }
    return { result: updated.result, records, snapshotMissing };
  }

  /** Runs `op` on the reconciled authoritative journal under the sweep Web Lock and commits its changes. */
  async function withJournal<T>(op: JournalOp<T>): Promise<Committed<T>> {
    const locks = lockManager();
    const storage = access.storage();
    if (storage === undefined) throw new SweepJournalStoreUnreachableError();
    let inner: { readonly error: unknown } | undefined;
    try {
      return await locks.request(SWEEP_JOURNAL_LOCK, async () => {
        try {
          return await lockedUpdate(op, storage);
        } catch (error) {
          inner = { error };
          throw error;
        }
      });
    } catch {
      // A failure of the lock manager itself (no Web Locks, wait timeout, abort) is the unavailable class.
      if (inner !== undefined) throw inner.error;
      throw new SweepJournalStoreUnreachableError();
    }
  }

  /** Records an operation failure: the invalid class latches (keeping what a commit wrote), the unavailable class never. */
  function failed(error: unknown, gen: number): void {
    if (error instanceof SweepMirrorWriteError) apply(error.records, gen);
    if (error instanceof SweepJournalUnavailableError && gen === generation) latchBroken();
  }

  async function refreshOnce(): Promise<void> {
    const gen = generation;
    try {
      const committed = await withJournal((draft, { snapshotMissing }) => {
        // Today's vanished-lock rule, judged against the authority: with no snapshot, the reconciled view (the mirror)
        // lacking an unresolved lock this tab holds is never read as "no pending attempt". The transaction aborts, so
        // nothing without that lock is committed (the invalid class latches below).
        if (!snapshotMissing || gen !== generation) return;
        for (const [key, held] of memory) {
          if (!isUnresolvedSweepLock(held)) continue;
          const now = draft.get(key);
          if (now === undefined || !sameSweepAttempt(held, now)) throw new SweepJournalUnavailableError();
        }
      });
      apply(committed.records, gen);
    } catch (error) {
      failed(error, gen);
    }
  }

  function refresh(): Promise<void> {
    if (refreshing !== undefined) {
      refreshAgain = true;
      return refreshing;
    }
    const run = async (): Promise<void> => {
      try {
        do {
          refreshAgain = false;
          await refreshOnce();
        } while (refreshAgain);
      } finally {
        refreshing = undefined;
      }
    };
    refreshing = run();
    return refreshing;
  }

  /**
   * Advisory reload from the mirror (hydration, `storage` events). A malformed mirror or legacy copy latches (invalid
   * class). A discrepancy for an unresolved lock this tab holds (missing, back to its predecessor, or another attempt
   * that is not its same-nonce successor or outcome) never latches and never releases it from memory: memory keeps it
   * and one authoritative refresh decides.
   */
  function loadMirror(): void {
    const storage = access.storage();
    if (storage === undefined) return;
    let mirror: readonly SweepLock[];
    let legacyLocks: readonly SweepLock[] = [];
    try {
      mirror = readSweepAttempts(storage);
      const legacy = access.legacy();
      if (legacy !== undefined) legacyLocks = readSweepAttempts(legacy);
    } catch {
      latchBroken();
      return;
    }
    const seen = new Map<string, SweepLock>();
    for (const a of [...mirror, ...legacyLocks]) if (!seen.has(keyOf(a))) seen.set(keyOf(a), a);
    let discrepancy = false;
    for (const [key, held] of memory) {
      if (!isUnresolvedSweepLock(held)) continue;
      const now = seen.get(key);
      if (now === undefined || !sameSweepAttempt(held, now)) {
        discrepancy = true;
        seen.set(key, held);
      }
    }
    apply([...seen.values()]);
    if (discrepancy) void refresh();
  }

  function hydrate(): void {
    if (hydrated) return;
    hydrated = true;
    hydrating = true;
    try { loadMirror(); } finally { hydrating = false; }
    if (!listening && access.listen !== undefined) {
      listening = true;
      access.listen((key) => { store.handleStorageEvent(key); });
    }
    // Migrates a legacy copy, repairs the mirror and loads memory from the authority.
    void refresh();
  }

  const store: SweepAttemptStore = {
    async begin(attempt, replaces) {
      hydrate();
      if (broken) throw new SweepJournalUnavailableError();
      const gen = generation;
      const key = keyOf(attempt);
      const proposed = toSweepLock(attempt);
      const replaced = replaces === undefined ? undefined : toSweepLock(replaces);
      let committed: Committed<{ readonly lock: SweepLock } | { readonly refused: UserFacingError }>;
      try {
        committed = await withJournal((draft) => {
          // Decided on the authoritative snapshot only, never on the mirror or memory (SI-P1-a).
          const existing = draft.get(key);
          let lock = proposed;
          if (replaced !== undefined) {
            if (existing === undefined || keyOf(replaced) !== key || !sameLock(existing, replaced) || !sameNonceReplacement(existing, proposed)) {
              return { refused: new UserFacingError({ key: 'error.sweepState.replacementChanged' }) };
            }
            const otherHashes = [...(existing.otherHashes ?? []), ...(existing.expectedHash === undefined ? [] : [existing.expectedHash])].filter((h) => h !== lock.expectedHash);
            if (otherHashes.length > MAX_OTHER_HASHES) return { refused: new UserFacingError({ key: 'error.sweepState.replacementLimit' }) };
            lock = { ...lock, ...(otherHashes.length === 0 ? {} : { otherHashes }) };
          } else if (existing !== undefined && isUnresolvedSweepLock(existing)) {
            return { refused: new UserFacingError({ key: 'error.sweepState.pending' }) };
          }
          if (existing === undefined && draft.size >= MAX_SWEEP_ATTEMPTS && [...draft.values()].every(isUnresolvedSweepLock)) {
            return { refused: new UserFacingError({ key: 'error.sweepAttemptJournal.tooManySweepsAreStillPendingInThisTabCheck' }) };
          }
          draft.delete(key);
          draft.set(key, lock);
          if (existing !== undefined) replacedBy.set(lock, existing);
          return { lock };
        });
      } catch (error) {
        failed(error, gen);
        throw error;
      }
      // The refusing tab now shows the lock that blocked it.
      apply(committed.records, gen);
      if ('refused' in committed.result) throw committed.result.refused;
      return committed.result.lock;
    },

    async resolve(from, next) {
      hydrate();
      const gen = generation;
      let start: SweepLock;
      let outcome: SweepLock;
      try {
        start = toSweepLock(from);
        outcome = toSweepLock(next);
      } catch {
        return 'unavailable';
      }
      const key = keyOf(start);
      if (keyOf(outcome) !== key) return 'changed';
      try {
        const committed = await withJournal((draft): SweepResolveOutcome => {
          const current = draft.get(key);
          if (current === undefined || !sameLock(current, start)) return 'changed';
          draft.delete(key);
          draft.set(key, outcome);
          return 'recorded';
        });
        apply(committed.records, gen);
        return committed.result;
      } catch (error) {
        failed(error, gen);
        return 'unavailable';
      }
    },

    async abandon(lock, previous) {
      hydrate();
      const gen = generation;
      try {
        const own = toSweepLock(lock);
        const replaced = previous ?? replacedBy.get(lock);
        const restore = replaced === undefined ? undefined : toSweepLock(replaced);
        const key = keyOf(own);
        if (restore !== undefined && keyOf(restore) !== key) return;
        const committed = await withJournal((draft) => {
          const current = draft.get(key);
          if (current === undefined || !sameLock(current, own)) return;
          draft.delete(key);
          if (restore !== undefined) draft.set(key, restore);
        });
        apply(committed.records, gen);
      } catch (error) {
        failed(error, gen);
      }
    },

    async record(attempt) {
      hydrate();
      const gen = generation;
      const lock = toSweepLock(attempt);
      try {
        const committed = await withJournal((draft) => {
          draft.delete(keyOf(lock));
          draft.set(keyOf(lock), lock);
        });
        apply(committed.records, gen);
      } catch (error) {
        // The invalid class latches (as every operation); the unavailable class records nothing and never latches.
        failed(error, gen);
      }
    },

    get(chainId, owner) {
      hydrate();
      return memory.get(sweepAttemptKey(chainId, owner));
    },

    isBroken() {
      hydrate();
      return broken;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    async discard() {
      const gen = generation;
      try {
        const locks = lockManager();
        const storage = access.storage() as (SweepJournalStorage & Partial<Pick<Storage, 'removeItem'>>) | undefined;
        if (storage === undefined || typeof storage.removeItem !== 'function') return false;
        const remove = storage.removeItem.bind(storage);
        await locks.request(SWEEP_JOURNAL_LOCK, async () => {
          // No parse and no reconcile: this works on a malformed snapshot or mirror and on a reconcile conflict.
          await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }), database);
          const legacy = access.legacy();
          remove(SWEEP_JOURNAL_KEY);
          legacy?.removeItem(SWEEP_JOURNAL_KEY);
          if (storage.getItem(SWEEP_JOURNAL_KEY) !== null || (legacy !== undefined && legacy.getItem(SWEEP_JOURNAL_KEY) !== null)) {
            throw new Error('discard read-back');
          }
          if (gen === generation) {
            memory.clear();
            broken = false;
          }
        });
      } catch {
        return false;
      }
      notify();
      return true;
    },

    refresh,

    handleStorageEvent(key) {
      if (key !== null && key !== SWEEP_JOURNAL_KEY) return;
      if (!hydrated) { hydrate(); return; }
      loadMirror();
    },

    reset(opts = {}) {
      generation += 1;
      memory.clear();
      hydrated = false;
      broken = false;
      refreshAgain = false;
      if (opts.keepStorage !== true) {
        try {
          (access.storage() as Partial<Storage> | undefined)?.removeItem?.(SWEEP_JOURNAL_KEY);
          access.legacy()?.removeItem(SWEEP_JOURNAL_KEY);
          (globalThis as { indexedDB?: IDBFactory }).indexedDB?.deleteDatabase(database);
        } catch { /* test helper: best effort */ }
      }
      notify();
    },
  };
  return store;
}

// i18n-use: error.sweepState.replacementChanged error.sweepState.replacementLimit error.sweepState.pending error.sweepAttemptJournal.tooManySweepsAreStillPendingInThisTabCheck
