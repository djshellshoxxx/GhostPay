import { UserFacingError } from './errors';
import type { AttemptLockManager } from './duplicateAttemptJournal';
import type { SweepLock } from './sweep';
import {
  MAX_OTHER_HASHES,
  migrateLegacySweepJournal,
  readSweepAttempts,
  SWEEP_JOURNAL_KEY,
  sweepAttemptKey,
  SweepJournalUnavailableError,
  toSweepLock,
  writeSweepAttempt,
  type SweepJournalLegacyStorage,
  type SweepJournalStorage,
} from './sweepAttemptJournal';

/*
 * Per-tab holder for sweep attempts (GP-SWEEP-OUTCOME-01, FABLE-P1 test seam). Every simulated tab gets its own
 * instance, so two tabs never share the in-memory map, listeners, hydration flag or broken latch. The exported
 * functions in state.tsx delegate to one default browser instance.
 */

export interface SweepJournalAccess {
  /** Durable journal store (`localStorage`); undefined outside a browser. */
  readonly storage: () => SweepJournalStorage | undefined;
  /** Pre-durable tab-scoped store (`sessionStorage`) merged once; undefined where none exists. */
  readonly legacy: () => SweepJournalLegacyStorage | undefined;
  /** Cross-tab exclusive lock manager. */
  readonly locks?: () => AttemptLockManager;
  /** IndexedDB database holding the authoritative snapshot. */
  readonly database?: string;
  /** Wires the mirror-refresh handler to the platform's `storage` event; called once on first hydration. */
  readonly listen?: (handler: (key: string | null) => void) => void;
}

export interface SweepAttemptStore {
  begin(attempt: SweepLock, replaces?: SweepLock): SweepLock;
  record(attempt: SweepLock): void;
  resolve(from: SweepLock, next: SweepLock): boolean;
  get(chainId: number, owner: string): SweepLock | undefined;
  isBroken(): boolean;
  subscribe(listener: () => void): () => void;
  discard(): boolean;
  /** Mirror-refresh handler for a `storage` event (`key === null` is `clear()`). */
  handleStorageEvent(key: string | null): void;
  reset(opts?: { readonly keepStorage?: boolean }): void;
}

function isUnresolved(a: SweepLock): boolean {
  return a.status === 'submitted' || a.status === 'unknown-after-handoff';
}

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
  const sweepAttempts = new Map<string, SweepLock>();
  const listeners = new Set<() => void>();
  let hydrated = false;
  let broken = false;
  let listening = false;

  const notify = (): void => { for (const l of listeners) l(); };

  /**
   * Re-reads the durable journal into memory (after merging a legacy tab-scoped one). Entries that did not change keep
   * their object identity so `useSyncExternalStore` snapshots stay stable. Throws on any storage or format problem, and
   * when an unresolved lock held in memory is gone from storage: that is never read as "no pending attempt".
   * Returns whether memory changed.
   */
  function load(): boolean {
    const storage = access.storage();
    if (storage === undefined) return false;
    const legacy = access.legacy();
    if (legacy !== undefined) migrateLegacySweepJournal(storage, legacy);
    const next = new Map<string, SweepLock>();
    for (const a of readSweepAttempts(storage)) {
      const key = sweepAttemptKey(a.chainId, a.owner);
      const prev = sweepAttempts.get(key);
      next.set(key, prev !== undefined && sameLock(prev, a) ? prev : a);
    }
    for (const [key, prev] of sweepAttempts) if (!next.has(key) && isUnresolved(prev)) throw new SweepJournalUnavailableError();
    const changed = next.size !== sweepAttempts.size || [...next].some(([key, a]) => sweepAttempts.get(key) !== a);
    if (changed) {
      sweepAttempts.clear();
      for (const [key, a] of next) sweepAttempts.set(key, a);
    }
    return changed;
  }

  /** Picks up what another tab recorded. A journal that cannot be read disarms signing; it is never ignored. */
  function refresh(): void {
    let changed: boolean;
    try { changed = load(); } catch { changed = !broken; broken = true; }
    if (changed) notify();
  }

  function hydrate(): void {
    if (hydrated) return;
    hydrated = true;
    try { load(); } catch { broken = true; }
    if (!listening && access.listen !== undefined) {
      listening = true;
      access.listen((key) => { store.handleStorageEvent(key); });
    }
  }

  function record(attempt: SweepLock): void {
    hydrate();
    sweepAttempts.set(sweepAttemptKey(attempt.chainId, attempt.owner), toSweepLock(attempt));
    try {
      const storage = access.storage();
      if (storage !== undefined) writeSweepAttempt(attempt, storage);
    } catch {
      broken = true;
    }
    notify();
  }

  const store: SweepAttemptStore = {
    begin(attempt, replaces) {
      hydrate();
      refresh();
      if (broken) throw new SweepJournalUnavailableError();
      // Re-checked here, after the signing awaits, so a lock taken meanwhile is never overwritten.
      const key = sweepAttemptKey(attempt.chainId, attempt.owner);
      const existing = sweepAttempts.get(key);
      let lock = toSweepLock(attempt);
      if (replaces !== undefined) {
        if (existing === undefined || sweepAttemptKey(replaces.chainId, replaces.owner) !== key || !sameLock(existing, toSweepLock(replaces)) || !sameNonceReplacement(existing, attempt)) {
          throw new UserFacingError({ key: 'error.sweepState.replacementChanged' });
        }
        const otherHashes = [...(existing.otherHashes ?? []), ...(existing.expectedHash === undefined ? [] : [existing.expectedHash])].filter((h) => h !== lock.expectedHash);
        if (otherHashes.length > MAX_OTHER_HASHES) {
          throw new UserFacingError({ key: 'error.sweepState.replacementLimit' });
        }
        lock = { ...lock, ...(otherHashes.length === 0 ? {} : { otherHashes }) };
      } else if (existing !== undefined && isUnresolved(existing)) {
        throw new UserFacingError({ key: 'error.sweepState.pending' });
      }
      const storage = access.storage();
      if (storage === undefined) throw new SweepJournalUnavailableError();
      try {
        writeSweepAttempt(lock, storage);
      } catch (e) {
        if (e instanceof SweepJournalUnavailableError) { broken = true; notify(); }
        throw e;
      }
      sweepAttempts.set(key, lock);
      notify();
      return lock;
    },
    record,
    resolve(from, next) {
      hydrate();
      refresh();
      const current = sweepAttempts.get(sweepAttemptKey(from.chainId, from.owner));
      if (current === undefined || !sameLock(current, toSweepLock(from))) return false;
      record(next);
      return true;
    },
    get(chainId, owner) {
      hydrate();
      return sweepAttempts.get(sweepAttemptKey(chainId, owner));
    },
    isBroken() {
      hydrate();
      return broken;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    discard() {
      try {
        const storage = access.storage();
        const legacy = access.legacy();
        (storage as Storage | undefined)?.removeItem(SWEEP_JOURNAL_KEY);
        legacy?.removeItem(SWEEP_JOURNAL_KEY);
        if (storage?.getItem(SWEEP_JOURNAL_KEY) != null || legacy?.getItem(SWEEP_JOURNAL_KEY) != null) return false;
      } catch {
        return false;
      }
      sweepAttempts.clear();
      broken = false;
      notify();
      return true;
    },
    handleStorageEvent(key) {
      if (key === null || key === SWEEP_JOURNAL_KEY) refresh();
    },
    reset(opts = {}) {
      sweepAttempts.clear();
      hydrated = false;
      broken = false;
      if (opts.keepStorage !== true) {
        (access.storage() as Storage | undefined)?.removeItem(SWEEP_JOURNAL_KEY);
        access.legacy()?.removeItem(SWEEP_JOURNAL_KEY);
      }
      notify();
    },
  };
  return store;
}

// i18n-use: error.sweepState.replacementChanged error.sweepState.replacementLimit error.sweepState.pending
