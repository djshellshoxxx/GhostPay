import type { Hex } from '@ghostpay/chain-adapters';
import { updateSweepSnapshot } from './attemptJournalStorage';
import { salvageSweepJournal } from './sweepJournalSalvage';
import type { AttemptLockManager } from './duplicateAttemptJournal';
import { UserFacingError } from './errors';
import type { SweepLock } from './sweep';
import {
  encodeSweepJournal,
  inspectSweepJournalText,
  isUnresolvedSweepLock,
  MAX_OTHER_HASHES,
  MAX_SWEEP_ATTEMPTS,
  parseSweepJournal,
  readSweepAttempts,
  reconcileSweepJournals,
  retainSweepHistory,
  sameDirectNonce,
  sameSweepAttempt,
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
 * Authority: the IndexedDB snapshot in the existing wallet journal database, read and written in one `strict`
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
 * conflict, mirror write or read-back failure) disarms signing until a successful retry or recovery after review.
 */

export interface SweepJournalAccess {
  /** Durable mirror (`localStorage`); undefined outside a browser. */
  readonly storage: () => SweepJournalStorage | undefined;
  /** Pre-durable tab-scoped store (`sessionStorage`) merged once; undefined where none exists. */
  readonly legacy: () => SweepJournalLegacyStorage | undefined;
  /** Cross-tab exclusive lock manager (production: bounded `navigator.locks`); may throw when unavailable. */
  readonly locks?: () => AttemptLockManager;
  /** Wires the mirror-refresh handler to the platform's `storage` event; called once on first hydration. */
  readonly listen?: (handler: (key: string | null) => void) => void;
}

type JournalProblem = 'unreadable' | 'write-failed';

export type SweepResolveOutcome = 'recorded' | 'changed' | 'unavailable';

/** Uncommitted rollback or conflicting receipt evidence vetoes signing in this tab. Never serialize the marker. */
export interface SweepAttemptView extends SweepLock {
  readonly awaitingRecheck?: 'submitted' | 'unknown-after-handoff';
}

export interface SweepAttemptStore {
  /**
   * Admits a sweep: commits `attempt` (projected onto the lock fields) to the authoritative snapshot and resolves only
   * after the transaction completed. Rejects `error.sweepState.pending` while another unresolved lock holds the key.
   * `replaces` takes over exactly that lock with the same owner nonce (L2-F2, B-R5). Records nothing on rejection, except
   * that a mirror failure after the commit keeps the durable lock and latches the journal broken.
   */
  begin(attempt: SweepLock, replaces?: SweepLock): Promise<SweepLock>;
  /** Keep this exact inclusion visible through eviction while its RPC check is running. Always release in finally. */
  holdStatusCheck(target: SweepAttemptView): () => void;
  /** CAS against `from`, or a fresh rollback check on this tab's exact evicted inclusion. Never throws. */
  resolve(from: SweepLock, next: SweepLock, stillCurrent?: () => boolean): Promise<SweepResolveOutcome>;
  /**
   * Releases a lock this execution committed but never handed off (SI-P1-d i): by compare-and-swap, restores `previous`
   * (the lock a re-sign replaced), else the record this lock replaced when `begin` committed it (a resolved outcome),
   * else deletes the key. A foreign or changed lock is left alone. Never throws.
   */
  abandon(lock: SweepLock, previous?: SweepLock): Promise<void>;
  /** Unconditional per-key write under the lock (tests and tooling only; no production caller). Fails like every operation. */
  record(attempt: SweepLock): Promise<void>;
  /** The saved pending and unresolved locks of one chain, read under the lock for the encrypted sweep record file. */
  unresolved(chainId: number): Promise<readonly SweepLock[]>;
  /**
   * Merges locks from an encrypted sweep record file in one transaction, all or nothing (GP-1229-S6-SWEEPBACKUP).
   * Local evidence wins: a file adds a lock for a free address, or same-nonce hashes to the matching record, and never
   * downgrades or reopens a local record. A different pending attempt refuses the restore without latching the journal.
   */
  restore(records: readonly SweepLock[]): Promise<void>;
  /** Advisory view of the lock for (chain, owner). */
  get(chainId: number, owner: string): SweepAttemptView | undefined;
  isBroken(): boolean;
  subscribe(listener: () => void): () => void;
  problem(): JournalProblem | undefined;
  /** Re-read persisted locks after a write failure. Never removes locks. */
  retryRead(): Promise<boolean>;
  /** After explicit review, recover every legible address from all copies before removing corrupt data. */
  discard(): Promise<{ readonly kept: number } | undefined>;
  /** One authoritative refresh (coalesced); never rejects. */
  refresh(): Promise<void>;
  waitForRefresh(): Promise<void>;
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

type JournalOp<T> = (draft: Map<string, SweepLock>) => T;

interface Committed<T> {
  readonly result: T;
  readonly records: readonly SweepLock[];
}

const keyOf = (a: Pick<SweepLock, 'chainId' | 'owner'>): string => sweepAttemptKey(a.chainId, a.owner);

function readRaw(storage: SweepJournalStorage | undefined): string | null {
  if (storage === undefined) return null;
  try { return storage.getItem(SWEEP_JOURNAL_KEY); } catch { throw new SweepJournalUnavailableError(); }
}

/** A lagging mirror may reintroduce a predecessor that never knew the later primary hash. */
function sameInclusion(held: SweepLock, candidate: SweepLock): boolean {
  return candidate.status === 'included' && (sameDirectNonce(held, candidate) || sameSweepAttempt(held, candidate));
}

/** A same-nonce successor can change the primary hash, but must retain the entire replacement history. */
function coversAttempt(prior: SweepLock, candidate: SweepLock): boolean {
  if (!sameSweepAttempt(prior, candidate)) return false;
  // Both records came through the journal codec, which canonicalizes hashes.
  const hashes = new Set([candidate.expectedHash, ...(candidate.otherHashes ?? [])]);
  return [prior.expectedHash, ...(prior.otherHashes ?? [])].every((hash) => hash === undefined || hashes.has(hash));
}

/**
 * True when a mirror write that appeared while IndexedDB committed is already represented in `records` (a lagging
 * tab seeing another tab's earlier commit late, HD-5): either the exact serialized snapshot or a strictly earlier
 * unresolved copy of the same attempt with no extra hashes. Anything else (empty array, foreign keys, different
 * attempts, conflicting hashes, newer statuses, resolved mismatches, clears or corrupt text) still fails closed.
 */
function mirrorAlreadyCovered(
  currentMirror: string | null,
  next: string | null,
  records: readonly SweepLock[],
): boolean {
  if (records.length === 0 || currentMirror === null || next === null) return false;
  if (currentMirror === next) return true;
  let mirrorLocks: readonly SweepLock[];
  try {
    mirrorLocks = parseSweepJournal(currentMirror);
  } catch {
    return false;
  }
  if (mirrorLocks.length === 0) return false;
  const byKey = new Map<string, SweepLock>(records.map((r) => [keyOf(r), r]));
  for (const local of mirrorLocks) {
    const held = byKey.get(keyOf(local));
    if (held === undefined) return false;
    if (sameLock(local, held)) continue;
    if (!coversAttempt(local, held)) return false;
    if (!isUnresolvedSweepLock(local)) return false;
    if (local.status === 'submitted' && held.status === 'unknown-after-handoff') return false;
  }
  return true;
}

/** Older builds write outside the Web Lock. Never replace evidence that changed while IndexedDB committed. */
function publishSnapshot(
  storage: SweepJournalStorage & Partial<Pick<Storage, 'removeItem'>>,
  legacy: SweepJournalLegacyStorage | undefined,
  mirrorRaw: string | null,
  legacyRaw: string | null,
  next: string | null,
  records: readonly SweepLock[] = [],
): void {
  const checkCopies = (mirror: string | null): void => {
    if (readRaw(legacy) !== legacyRaw || readRaw(storage) !== mirror) throw new SweepJournalUnavailableError();
  };
  if (readRaw(legacy) !== legacyRaw) throw new SweepJournalUnavailableError();
  const currentMirror = readRaw(storage);
  if (currentMirror !== mirrorRaw && !mirrorAlreadyCovered(currentMirror, next, records)) {
    throw new SweepJournalUnavailableError();
  }
  if (currentMirror !== next) {
    if (next === null) {
      if (storage.removeItem === undefined) throw new SweepJournalUnavailableError();
      storage.removeItem(SWEEP_JOURNAL_KEY);
    } else storage.setItem(SWEEP_JOURNAL_KEY, next);
    // A synchronous storage listener may also have changed the legacy copy during the mirror write.
    checkCopies(next);
  }
  if (legacy !== undefined && legacyRaw !== null) {
    legacy.removeItem(SWEEP_JOURNAL_KEY);
    if (readRaw(legacy) !== null || readRaw(storage) !== next) throw new SweepJournalUnavailableError();
  }
}

/**
 * Only a direct lock (an owner nonce, no relayed order) whose handoff outcome is unknown may be replaced, and only with
 * that same nonce. A submitted transaction was accepted by the node, which would refuse a replacement without a fee bump.
 */
function sameNonceReplacement(existing: SweepLock, next: SweepLock): boolean {
  return existing.status === 'unknown-after-handoff' && sameDirectNonce(existing, next);
}

/** Retains earlier same-nonce hashes, excluding the new primary hash. */
function mergeOtherHashes(existing: SweepLock, primary: Hex | undefined, additional: readonly Hex[] = []): readonly Hex[] {
  const seen = new Set<Hex>([
    ...(existing.otherHashes ?? []),
    ...(existing.expectedHash === undefined ? [] : [existing.expectedHash]),
    ...additional,
  ]);
  if (primary !== undefined) seen.delete(primary);
  return [...seen];
}

function withOtherHashes(lock: SweepLock, otherHashes: readonly Hex[]): SweepLock {
  const { otherHashes: _prev, ...base } = lock;
  void _prev;
  return otherHashes.length === 0 ? base : { ...base, otherHashes };
}

/** Without the authoritative snapshot, a surviving copy may add evidence but cannot release or downgrade a lock. */
function preservesPendingEvidence(held: SweepLock, candidate: SweepLock): boolean {
  return isUnresolvedSweepLock(candidate)
    && (held.status !== 'submitted' || candidate.status === 'submitted')
    && coversAttempt(held, candidate);
}

export function sameLock(a: SweepLock, b: SweepLock): boolean {
  return a.status === b.status
    && a.nonce === b.nonce
    && a.expectedHash?.toLowerCase() === b.expectedHash?.toLowerCase()
    && [...(a.otherHashes ?? [])].map((h) => h.toLowerCase()).sort().join() === [...(b.otherHashes ?? [])].map((h) => h.toLowerCase()).sort().join()
    && a.order?.relayer.toLowerCase() === b.order?.relayer.toLowerCase()
    && a.order?.nonce === b.order?.nonce
    && a.order?.deadline === b.order?.deadline;
}

/** Mined at this owner nonce, so every lower nonce of the owner is spent too. */
const MINED: readonly string[] = ['included', 'reverted', 'replaced'];

/** One file record against the local one. Undefined is a conflict that refuses the whole restore. */
function mergeRestored(local: SweepLock | undefined, file: SweepLock): SweepLock | undefined {
  if (local === undefined) return file;
  if (sameSweepAttempt(file, local) || sameSweepAttempt(local, file) || sameDirectNonce(local, file)) {
    try { return retainSweepHistory(local, file); } catch { return undefined; }
  }
  if (isUnresolvedSweepLock(local)) return undefined;
  if (MINED.includes(local.status) && local.order === undefined && file.order === undefined
    && local.nonce !== undefined && file.nonce !== undefined && file.nonce < local.nonce) return local;
  // As for a lagging mirror: a pending record for another attempt blocks the address until a status check.
  return file;
}

export function createSweepAttemptStore(access: SweepJournalAccess): SweepAttemptStore {
  const memory = new Map<string, SweepAttemptView>();
  // These holds are local only. No Web Lock, database transaction or timer spans an RPC request.
  const checks = new Map<string, { targets: Map<SweepAttemptView, number>; omitted: boolean; sawConflict: boolean }>();
  const listeners = new Set<() => void>();
  let hydrated = false;
  let problem: JournalProblem | undefined;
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

  const latchBroken = (cause: JournalProblem = 'unreadable'): void => {
    if (problem === cause) return;
    problem = cause;
    notify();
  };

  /** Replace the journal view, keeping unrecorded rollbacks and stable identities for `useSyncExternalStore`. */
  function apply(records: readonly SweepLock[], gen = generation, verifiedKey?: string): void {
    if (gen !== generation) return;
    const next = new Map<string, SweepAttemptView>();
    for (const a of records) {
      const key = keyOf(a);
      const prev = memory.get(key);
      // Reading the same old inclusion from disk cannot confirm it. A fresh, committed check can.
      if (prev?.awaitingRecheck !== undefined && key !== verifiedKey && sameInclusion(prev, a)) {
        next.set(key, sameLock(prev, a) ? prev : { ...a, awaitingRecheck: prev.awaitingRecheck });
      } else {
        next.set(key, prev !== undefined && prev.awaitingRecheck === undefined && sameLock(prev, a) ? prev : a);
      }
    }
    // The on-disk inclusion is eligible for eviction. Its absence is not a new chain observation.
    // A live check also needs its exact target until it can commit or be cancelled.
    // Neither kind of hold puts a missing row back on disk during refresh or admission.
    for (const [key, held] of memory) {
      const check = checks.get(key);
      const incoming = next.get(key);
      if (check !== undefined) {
        // A different attempt supersedes every older lookup. A confirmed inclusion of
        // this nonce must not release a second live check, even if its primary changed.
        if (incoming !== undefined && !sameInclusion(held, incoming)) checks.delete(key);
        else check.omitted = incoming === undefined;
      }
      if ((held.awaitingRecheck !== undefined || checks.has(key)) && incoming === undefined) next.set(key, held);
    }
    // Only inclusions can become warnings. Bound this cache to the current journal plus one
    // journal of displaced inclusions, trimming oldest ordinary inclusions first, never vetoes.
    const inclusionLimit = 2 * MAX_SWEEP_ATTEMPTS;
    if (next.size > inclusionLimit) {
      const inclusions = [...next].filter(([, view]) => view.status === 'included');
      let excess = inclusions.length - inclusionLimit;
      for (const [key, view] of inclusions) {
        if (excess <= 0) break;
        if (view.awaitingRecheck !== undefined || checks.has(key)) continue;
        next.delete(key);
        excess--;
      }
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
    const mirrorRaw = readRaw(storage);
    const mirror = parseSweepJournal(mirrorRaw);
    const legacy = access.legacy();
    const legacyRaw = readRaw(legacy);
    const legacyLocks = parseSweepJournal(legacyRaw);
    let updated: { readonly result: Committed<T>; readonly snapshot: string };
    try {
      updated = await updateSweepSnapshot((saved) => {
        if (saved !== undefined && typeof saved !== 'string') throw new SweepJournalUnavailableError();
        const authority = saved === undefined ? undefined : parseSweepJournal(saved);
        const draft = new Map<string, SweepLock>();
        for (const a of reconcileSweepJournals(authority, mirror, legacyLocks)) draft.set(keyOf(a), a);
        // A dropped database and stale browser mirror must never turn a known pending lock into a free slot.
        if (saved === undefined) {
          for (const [key, held] of memory) {
            if (!isUnresolvedSweepLock(held) && held.awaitingRecheck === undefined) continue;
            const now = draft.get(key);
            if (now === undefined || !(held.awaitingRecheck === undefined ? preservesPendingEvidence(held, now) : sameLock(held, now))) {
              throw new SweepJournalUnavailableError();
            }
          }
        }
        // A cached predecessor may be the only row that survived eviction. Retain all known
        // same-nonce hashes before CAS or admission. Never add an absent key, transfer a veto
        // to another nonce, or truncate an over-cap history to make it fit.
        for (const [key, held] of memory) {
          if (held.awaitingRecheck === undefined && !checks.has(key)) continue;
          const now = draft.get(key);
          if (now !== undefined && sameDirectNonce(held, now)) draft.set(key, retainSweepHistory(now, held));
        }
        const result = op(draft);
        const snapshot = encodeSweepJournal([...draft.values()]);
        // Reject invalid proposals before committing them to the store.
        return { result: { result, records: parseSweepJournal(snapshot) }, snapshot };
      });
    } catch (e) {
      if (e instanceof UserFacingError) throw e;
      throw new SweepJournalStoreUnreachableError();
    }
    const { records } = updated.result;
    try {
      publishSnapshot(storage, legacy, mirrorRaw, legacyRaw, mirrorRaw === null && records.length === 0 ? null : updated.snapshot, records);
    } catch {
      throw new SweepMirrorWriteError(records);
    }
    return updated.result;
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
    if (error instanceof SweepJournalUnavailableError && gen === generation) {
      latchBroken(error instanceof SweepMirrorWriteError ? 'write-failed' : 'unreadable');
    }
  }

  async function refreshOnce(retry = false): Promise<boolean> {
    const gen = generation;
    try {
      const committed = await withJournal(() => {
        if (gen !== generation) throw new SweepJournalStoreUnreachableError();
      });
      if (gen !== generation) return false;
      apply(committed.records, gen);
      if (retry && problem !== undefined) {
        problem = undefined;
        notify();
      }
      return problem === undefined;
    } catch (error) {
      failed(error, gen);
      return false;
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
   * class). Keep held locks pending until the authority decides. Retain strictly additive same-nonce history
   * immediately so a second event cannot erase evidence while the authoritative refresh is waiting.
   */
  function loadMirror(): void {
    let mirror: readonly SweepLock[];
    let legacyLocks: readonly SweepLock[] = [];
    try {
      const storage = access.storage();
      if (storage === undefined) return;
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
      const now = seen.get(key);
      // A stale mirror cannot swap the hash being checked. Let the locked refresh merge
      // its history first. An omitted row is handled by apply, including on cancellation.
      const check = checks.get(key);
      if (check !== undefined && now !== undefined && sameInclusion(held, now) && !sameLock(held, now)) {
        // If the lock is unavailable through the end of the lookup, the discrepancy
        // still matters even though memory keeps showing the original primary.
        if (sameDirectNonce(held, now) && held.expectedHash !== now.expectedHash) check.sawConflict = true;
        discrepancy = true;
        seen.set(key, held);
        continue;
      }
      if (!isUnresolvedSweepLock(held) && held.awaitingRecheck === undefined) continue;
      if (now === undefined || !sameLock(held, now)) {
        discrepancy = true;
        const addsHistory = held.awaitingRecheck === undefined && now !== undefined && sameDirectNonce(held, now)
          && (now.otherHashes?.length ?? 0) > (held.otherHashes?.length ?? 0)
          && preservesPendingEvidence(held, now);
        if (!addsHistory) seen.set(key, held);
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
    holdStatusCheck(target) {
      const key = keyOf(target);
      if (target.status !== 'included' || memory.get(key) !== target) return () => {};
      const check = checks.get(key) ?? { targets: new Map<SweepAttemptView, number>(), omitted: false, sawConflict: false };
      check.targets.set(target, (check.targets.get(target) ?? 0) + 1);
      checks.set(key, check);
      let released = false;
      return () => {
        if (released || checks.get(key) !== check) return;
        released = true;
        const count = check.targets.get(target)!;
        if (count > 1) check.targets.set(target, count - 1);
        else check.targets.delete(target);
        if (check.targets.size !== 0) return;
        checks.delete(key);
        if (check.omitted && memory.get(key)?.awaitingRecheck === undefined) {
          memory.delete(key);
          notify();
        }
      };
    },

    async begin(attempt, replaces) {
      hydrate();
      if (problem !== undefined) throw new SweepJournalUnavailableError();
      const gen = generation;
      const proposed = toSweepLock(attempt);
      const key = keyOf(proposed);
      const replaced = replaces === undefined ? undefined : toSweepLock(replaces);
      let committed: Committed<{ readonly lock: SweepLock } | { readonly refused: UserFacingError }>;
      try {
        committed = await withJournal((draft) => {
          // A concurrent refresh could have latched a failure while this call waited for the lock.
          if (gen !== generation) throw new SweepJournalStoreUnreachableError();
          if (problem !== undefined) return { refused: new SweepJournalUnavailableError() };
          // A rollback this tab observed but could not save can only refuse, never grant, admission.
          if (memory.get(key)?.awaitingRecheck !== undefined || checks.has(key)) {
            return { refused: new UserFacingError({ key: 'error.sweepState.pending' }) };
          }
          // Admission requires the authoritative snapshot, never the mirror or memory (SI-P1-a).
          const existing = draft.get(key);
          let lock = proposed;
          if (replaced !== undefined) {
            if (existing === undefined || keyOf(replaced) !== key || !sameLock(existing, replaced) || !sameNonceReplacement(existing, proposed)) {
              return { refused: new UserFacingError({ key: 'error.sweepState.replacementChanged' }) };
            }
          } else if (existing !== undefined && isUnresolvedSweepLock(existing)) {
            return { refused: new UserFacingError({ key: 'error.sweepState.pending' }) };
          }
          // Even a resolved sweep may be reorged out. Keep the earlier hashes when reusing its nonce.
          if (existing !== undefined && sameDirectNonce(existing, proposed)) {
            // For an explicit replacement the journal alone supplies the history.
            const otherHashes = mergeOtherHashes(existing, proposed.expectedHash, replaced === undefined ? proposed.otherHashes : undefined);
            if (otherHashes.length > MAX_OTHER_HASHES) return { refused: new UserFacingError({ key: 'error.sweepState.replacementLimit' }) };
            lock = withOtherHashes(proposed, otherHashes);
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

    async resolve(from, next, stillCurrent) {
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
      // A changed mined hash or terminal result also contradicts the displayed success.
      // Do not present an uncommitted outcome as final, or release signing based on it.
      const rollback = start.status === 'included' && (outcome.status !== 'included' || outcome.expectedHash !== start.expectedHash)
        ? (outcome.status === 'submitted' ? 'submitted' : 'unknown-after-handoff') : undefined;
      const retainRollback = (): void => {
        const held = memory.get(key);
        if (gen !== generation || held === undefined) return;
        const check = checks.get(key);
        const active = check?.targets.has(from) === true && sameInclusion(start, held);
        if (!sameLock(held, start) && !active) return;
        // A receipt can confirm the original primary while the authority has restored
        // a sibling. Preserve that authority, but never present the sibling as verified.
        const conflict = active && sameDirectNonce(start, held) && (check.sawConflict || held.expectedHash !== outcome.expectedHash);
        const reason = rollback ?? (conflict ? 'unknown-after-handoff' : undefined);
        // Never downgrade a stronger 'submitted' mempool observation to 'unknown-after-handoff',
        // which would allow un-bumped same-nonce replacement after discard().
        if (
          reason === undefined
          || held.awaitingRecheck === reason
          || (held.awaitingRecheck === 'submitted' && reason === 'unknown-after-handoff')
          || stillCurrent?.() === false
        ) return;
        memory.set(key, { ...held, awaitingRecheck: reason });
        notify();
      };
      try {
        const committed = await withJournal((draft): SweepResolveOutcome => {
          const current = draft.get(key);
          if (current === undefined) {
            // Eviction can race the first rollback check or its retry. Only a live check on the
            // exact view and hash set can fill the empty slot. Existing rows always require CAS.
            const held = memory.get(key);
            if (held === undefined || held !== from || (rollback === undefined && held.awaitingRecheck === undefined) ||
                !coversAttempt(start, outcome) || !coversAttempt(outcome, start) || stillCurrent?.() !== true) return 'changed';
          } else if (!sameLock(current, start) || stillCurrent?.() === false) return 'changed';
          // A stale mirror may still contribute the old inclusion on top of a full pending snapshot.
          // The codec would evict the confirmed result itself, or reject an additional pending lock.
          if (start.status === 'included' && draft.size >= MAX_SWEEP_ATTEMPTS &&
              [...draft.values()].filter(isUnresolvedSweepLock).length >= MAX_SWEEP_ATTEMPTS) return 'unavailable';
          draft.delete(key);
          draft.set(key, retainSweepHistory(outcome, current ?? start));
          return 'recorded';
        });
        // At capacity the refreshed journal may already omit the inclusion we just checked.
        if (committed.result === 'unavailable') retainRollback();
        apply(committed.records, gen, committed.result === 'recorded' ? key : undefined);
        // A changed primary fails CAS and can itself be evicted before the check finishes.
        // Only a check that survived the new snapshot can still veto this nonce.
        if (committed.result === 'changed' && checks.get(key)?.targets.has(from)) retainRollback();
        return committed.result;
      } catch (error) {
        // A failed mirror publish can still apply a committed snapshot which evicted this
        // inclusion. Mark the observed rollback before that snapshot replaces the tab's view.
        retainRollback();
        failed(error, gen);
        // A committed snapshot may be our first view of a different included primary.
        if (error instanceof SweepMirrorWriteError) retainRollback();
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

    async unresolved(chainId) {
      hydrate();
      if (problem !== undefined) throw new SweepJournalUnavailableError();
      const gen = generation;
      let committed: Committed<readonly SweepLock[]>;
      try {
        committed = await withJournal((draft) => {
          if (gen !== generation) throw new SweepJournalStoreUnreachableError();
          return [...draft.values()].filter((lock) => lock.chainId === chainId && isUnresolvedSweepLock(lock));
        });
      } catch (error) {
        failed(error, gen);
        throw error;
      }
      apply(committed.records, gen);
      return committed.result;
    },

    async restore(records) {
      hydrate();
      if (problem !== undefined) throw new SweepJournalUnavailableError();
      const gen = generation;
      const incoming = records.map((lock) => toSweepLock(lock));
      const conflict = new UserFacingError({ key: 'sweep.backup.conflict' });
      let committed: Committed<UserFacingError | undefined>;
      try {
        committed = await withJournal((draft) => {
          if (gen !== generation) throw new SweepJournalStoreUnreachableError();
          if (problem !== undefined) return new SweepJournalUnavailableError();
          const next = new Map(draft);
          for (const lock of incoming) {
            const key = keyOf(lock);
            // An unsaved rollback or a running status check in this tab still decides this address.
            if (memory.get(key)?.awaitingRecheck !== undefined || checks.has(key)) return conflict;
            const merged = mergeRestored(next.get(key), lock);
            if (merged === undefined) return conflict;
            next.set(key, merged);
          }
          if ([...next.values()].filter(isUnresolvedSweepLock).length > MAX_SWEEP_ATTEMPTS) {
            return new UserFacingError({ key: 'error.sweepAttemptJournal.tooManySweepsAreStillPendingInThisTabCheck' });
          }
          draft.clear();
          for (const [key, lock] of next) draft.set(key, lock);
          return undefined;
        });
      } catch (error) {
        failed(error, gen);
        throw error;
      }
      apply(committed.records, gen);
      if (committed.result !== undefined) throw committed.result;
    },

    get(chainId, owner) {
      hydrate();
      return memory.get(sweepAttemptKey(chainId, owner));
    },

    isBroken() {
      hydrate();
      return problem !== undefined;
    },

    problem() {
      hydrate();
      return problem;
    },

    retryRead() {
      return refreshOnce(true);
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
        if (storage === undefined || typeof storage.removeItem !== 'function') return undefined;
        return await locks.request(SWEEP_JOURNAL_LOCK, async () => {
          const legacy = access.legacy();
          const mirror = readRaw(storage);
          const previous = readRaw(legacy);
          // Re-read inside the lock. Preserve any readable pending address, including those written by another
          // tab since the user opened recovery. An over-cap pending set aborts before any copy is changed.
          const { result: records, snapshot } = await updateSweepSnapshot((saved) => {
            // Only a fully valid authority can confirm that another tab settled this exact history.
            // A missing lock, a malformed row or a resolution missing a held hash is insufficient.
            const authority = inspectSweepJournalText(saved);
            const resolved = new Map<string, SweepLock>();
            if (authority.status === 'valid') {
              for (const lock of authority.locks) if (!isUnresolvedSweepLock(lock)) resolved.set(keyOf(lock), lock);
            }
            const pendingInMemory: SweepLock[] = [];
            if (gen === generation) for (const held of memory.values()) {
              const settled = resolved.get(keyOf(held));
              if (held.awaitingRecheck !== undefined && (settled === undefined || sameInclusion(held, settled))) {
                pendingInMemory.push({ ...held, status: held.awaitingRecheck });
              } else if (isUnresolvedSweepLock(held) && (settled === undefined || !coversAttempt(held, settled))) {
                pendingInMemory.push(held);
              }
            }
            const memoryCopy = pendingInMemory.length === 0 ? null : encodeSweepJournal(pendingInMemory);
            const retained = salvageSweepJournal(typeof saved === 'string' ? saved : null, mirror, previous, memoryCopy).map((lock) => {
              // A resolved memory entry may supply missing hashes, but must never recreate a discarded lock.
              const held = gen === generation ? memory.get(keyOf(lock)) : undefined;
              return held === undefined || isUnresolvedSweepLock(held) ? lock : retainSweepHistory(lock, held);
            });
            const snapshot = encodeSweepJournal(retained);
            return { result: parseSweepJournal(snapshot), snapshot };
          });
          publishSnapshot(storage, legacy, mirror, previous, records.length === 0 ? null : snapshot);
          if (gen !== generation) return undefined;
          problem = undefined;
          apply(records, gen);
          notify();
          return { kept: records.length };
        });
      } catch {
        // Leave the failure latched. An unavailable store is never proof of an unreadable journal.
        return undefined;
      }
    },

    refresh,
    waitForRefresh: () => refreshing ?? Promise.resolve(),

    handleStorageEvent(key) {
      if (key !== null && key !== SWEEP_JOURNAL_KEY) return;
      if (!hydrated) { hydrate(); return; }
      loadMirror();
    },

    reset(opts = {}) {
      generation += 1;
      checks.clear();
      memory.clear();
      hydrated = false;
      problem = undefined;
      refreshAgain = false;
      if (opts.keepStorage !== true) {
        try {
          (access.storage() as Partial<Storage> | undefined)?.removeItem?.(SWEEP_JOURNAL_KEY);
          access.legacy()?.removeItem(SWEEP_JOURNAL_KEY);
        } catch { /* test helper: best effort */ }
      }
      notify();
    },
  };
  return store;
}

// i18n-use: error.sweepState.replacementChanged error.sweepState.replacementLimit error.sweepState.pending error.sweepAttemptJournal.tooManySweepsAreStillPendingInThisTabCheck sweep.backup.conflict
