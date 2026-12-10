import { createContext, useContext, useSyncExternalStore } from 'react';
import type { RpcClient } from '@ghostpay/chain-adapters';
import type { ScanMatch } from './lib/scanClient';
import type { SweepLock } from './lib/sweep';
import { UserFacingError } from './lib/errors';
import { encodeSalvagedJournal, salvageSweepJournal } from './lib/sweepJournalSalvage';
import { browserSweepStorage, legacySweepStorage, MAX_OTHER_HASHES, migrateLegacySweepJournal, readSweepAttempts, SWEEP_JOURNAL_KEY, sweepAttemptKey, SweepJournalUnavailableError, toSweepLock, writeSweepAttempt } from './lib/sweepAttemptJournal';
import type { SessionPublic } from './lib/session';
import type { Settings } from './lib/settings';
import type { MessageKey } from './i18n/sourceCatalog';

export type ViewId = 'home' | 'seller' | 'create' | 'pay' | 'scan' | 'sweep' | 'btc' | 'solana' | 'tron' | 'registry' | 'policy' | 'settings' | 'about';

export const VIEW_LABELS: Readonly<Record<ViewId, MessageKey>> = {
  home: 'app.nav.home',
  seller: 'app.nav.seller',
  create: 'app.nav.create',
  pay: 'app.nav.pay',
  scan: 'app.nav.scan',
  sweep: 'app.nav.sweep',
  btc: 'app.nav.btc',
  solana: 'app.nav.solana',
  tron: 'app.nav.tron',
  registry: 'app.nav.registry',
  policy: 'app.nav.policy',
  settings: 'app.nav.settings',
  about: 'app.nav.about',
};

export interface AppState {
  readonly view: ViewId;
  readonly setView: (v: ViewId, focus?: 'keystore-import') => void;
  readonly settings: Settings;
  /**
   * Persists settings; returns false if browser storage refused (settings still apply for this tab).
   * @throws {UserFacingError} when another tab saved since this tab last read them: those are taken over instead.
   */
  readonly updateSettings: (s: Settings) => boolean;
  readonly session: SessionPublic | undefined;
  /** Invoice fragment read at load or pasted by the user; held in memory only. */
  readonly fragment: string | undefined;
  readonly setFragment: (f: string | undefined) => void;
  readonly matches: readonly ScanMatch[];
  readonly setMatches: (m: readonly ScanMatch[]) => void;
  readonly sweepTarget: { readonly match: ScanMatch; readonly chainId: number } | undefined;
  readonly selectForSweep: (m: { readonly match: ScanMatch; readonly chainId: number } | undefined) => void;
  /** Verified RPC for a chain from the user's settings, or undefined when none is configured. */
  readonly getRpc: (chainId: number) => Promise<RpcClient | undefined>;
  /** Independent second RPC for a chain (Settings), or undefined when none is configured. Used to cross-check scans. */
  readonly getSecondaryRpc: (chainId: number) => Promise<RpcClient | undefined>;
  /** Announces a short status message to the polite live region. */
  readonly announce: (message: string) => void;
}

export const AppContext = createContext<AppState | undefined>(undefined);

// The stored field name also supports preferences saved by the first invoice-link implementation.
export function useClipboardDelayMs(): number {
  const app = useContext(AppContext);
  return (app?.settings?.invoiceLinkClipboardDelaySec ?? 0) * 1_000;
}

export function useApp(): AppState {
  const s = useContext(AppContext);
  if (s === undefined) throw new Error('AppContext missing');
  return s;
}

/*
 * App-session holder for sweep attempts (GP-SWEEP-OUTCOME-01). It lives above route-local view state so that
 * navigating away and back cannot re-arm signing after an uncertain broadcast. It holds only the public descriptor
 * (never key material). Every record is written through to the durable journal (localStorage), so a reload, a restart
 * or another tab keeps signing disarmed; the journal is re-read before each decision and on `storage` events. If the journal cannot be read or
 * written, signing is disarmed for the rest of this page session instead of trusting memory alone. Direct sweeps
 * persist the lock before handoff (beginSweepAttempt); relayed sweeps likewise persist an order-bound lock before
 * contacting the relayer, then add the returned transaction hash when available.
 */
const sweepAttempts = new Map<string, SweepLock>();
const sweepAttemptListeners = new Set<() => void>();
let sweepJournalHydrated = false;
let sweepJournalBroken = false;
/** Why signing is disarmed: a journal that cannot be read, or one that is valid on disk but could not be written. */
let sweepJournalCause: 'unreadable' | 'write-failed' | undefined;
let sweepStorageListening = false;

function notifySweepAttempts(): void {
  for (const l of sweepAttemptListeners) l();
}

/**
 * Re-reads the durable journal into memory (after merging a legacy tab-scoped one). Entries that did not change keep
 * their object identity so `useSyncExternalStore` snapshots stay stable. Throws on any storage or format problem, and
 * when an unresolved lock held in memory is gone from storage: that is never read as "no pending attempt".
 * Returns whether memory changed.
 */
function loadSweepAttempts(): boolean {
  const storage = browserSweepStorage();
  if (storage === undefined) return false;
  const legacy = legacySweepStorage();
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
function refreshSweepAttempts(): void {
  let changed: boolean;
  try { changed = loadSweepAttempts(); } catch { changed = !sweepJournalBroken; sweepJournalBroken = true; sweepJournalCause = 'unreadable'; }
  if (changed) notifySweepAttempts();
}

function hydrateSweepAttempts(): void {
  if (sweepJournalHydrated) return;
  sweepJournalHydrated = true;
  try { loadSweepAttempts(); } catch { sweepJournalBroken = true; sweepJournalCause = 'unreadable'; }
  if (typeof window !== 'undefined' && !sweepStorageListening) {
    sweepStorageListening = true;
    // Another tab wrote (or cleared) the shared journal: `key === null` is `localStorage.clear()`.
    window.addEventListener('storage', (e) => { if (e.key === null || e.key === SWEEP_JOURNAL_KEY) refreshSweepAttempts(); });
  }
}

/**
 * Persists the lock BEFORE the signed bytes leave the page and returns the lock as recorded. Throws (and records
 * nothing) when the tab journal cannot hold it, so the caller aborts without broadcasting.
 *
 * `replaces` is passed only by a same-nonce re-sign of a direct sweep whose handoff outcome is unknown (L2-F2): the new
 * lock takes over exactly that lock (compare-and-swap) and only with the same owner nonce, so at most one of the
 * transactions can be mined. The new lock keeps the hashes of the transactions it replaces (B-R5): any of them may still
 * be the one mined. A submitted lock (the node accepted its transaction) and any other unresolved lock still refuse.
 */
export function beginSweepAttempt(attempt: SweepLock, replaces?: SweepLock): SweepLock {
  hydrateSweepAttempts();
  refreshSweepAttempts();
  if (sweepJournalBroken) throw new SweepJournalUnavailableError();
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
  const storage = browserSweepStorage();
  if (storage === undefined) throw new SweepJournalUnavailableError();
  try {
    writeSweepAttempt(lock, storage);
  } catch (e) {
    if (e instanceof SweepJournalUnavailableError) { sweepJournalBroken = true; sweepJournalCause ??= 'write-failed'; notifySweepAttempts(); }
    throw e;
  }
  sweepAttempts.set(key, lock);
  notifySweepAttempts();
  return lock;
}

/** Records an outcome after handoff. Memory always keeps it; a failed write disarms signing for this page. */
export function recordSweepAttempt(attempt: SweepLock): void {
  hydrateSweepAttempts();
  sweepAttempts.set(sweepAttemptKey(attempt.chainId, attempt.owner), toSweepLock(attempt));
  try {
    const storage = browserSweepStorage();
    if (storage !== undefined) writeSweepAttempt(attempt, storage);
  } catch {
    sweepJournalBroken = true;
    sweepJournalCause ??= 'write-failed';
  }
  notifySweepAttempts();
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

function sameLock(a: SweepLock, b: SweepLock): boolean {
  return a.status === b.status
    && a.nonce === b.nonce
    && a.expectedHash?.toLowerCase() === b.expectedHash?.toLowerCase()
    && (a.otherHashes ?? []).join().toLowerCase() === (b.otherHashes ?? []).join().toLowerCase()
    && a.order?.relayer.toLowerCase() === b.order?.relayer.toLowerCase()
    && a.order?.nonce === b.order?.nonce
    && a.order?.deadline === b.order?.deadline;
}

/**
 * Compare-and-swap for status-check results: records `next` only while the stored lock for the same (chain, owner) is
 * still the one the check started from. A check that resolves after a newer lock was taken must not overwrite it.
 * Returns false (and records nothing) when the lock changed meanwhile.
 */
export function resolveSweepAttempt(from: SweepLock, next: SweepLock): boolean {
  hydrateSweepAttempts();
  refreshSweepAttempts();
  const current = sweepAttempts.get(sweepAttemptKey(from.chainId, from.owner));
  if (current === undefined || !sameLock(current, toSweepLock(from))) return false;
  recordSweepAttempt(next);
  return true;
}

export function getSweepAttempt(chainId: number, owner: string): SweepLock | undefined {
  hydrateSweepAttempts();
  return sweepAttempts.get(sweepAttemptKey(chainId, owner));
}

/** True when the tab's sweep journal could not be read or written; signing must stay disarmed. */
export function isSweepJournalBroken(): boolean {
  hydrateSweepAttempts();
  return sweepJournalBroken;
}

const subscribeSweepAttempts = (listener: () => void): (() => void) => {
  sweepAttemptListeners.add(listener);
  return () => { sweepAttemptListeners.delete(listener); };
};

/** The latest direct-sweep attempt from this stealth address in this tab, if any. */
export function useSweepAttempt(chainId: number | undefined, owner: string | undefined): SweepLock | undefined {
  return useSyncExternalStore(
    subscribeSweepAttempts,
    () => (chainId === undefined || owner === undefined ? undefined : getSweepAttempt(chainId, owner)),
  );
}

export function useSweepJournalBroken(): boolean {
  return useSyncExternalStore(subscribeSweepAttempts, isSweepJournalBroken);
}

/** Why signing is disarmed (undefined when it is not). Drives which recovery action the Sweep view offers. */
export function getSweepJournalProblem(): 'unreadable' | 'write-failed' | undefined {
  hydrateSweepAttempts();
  return sweepJournalBroken ? sweepJournalCause : undefined;
}

export function useSweepJournalProblem(): 'unreadable' | 'write-failed' | undefined {
  return useSyncExternalStore(subscribeSweepAttempts, getSweepJournalProblem);
}

/**
 * Re-reads the saved journal after a failed write. Nothing is removed: a journal that reads cleanly re-arms signing
 * with every saved lock in force; one that does not stays disarmed as unreadable. Returns whether signing is armed.
 */
export function retrySweepJournalRead(): boolean {
  hydrateSweepAttempts();
  sweepJournalBroken = false;
  sweepJournalCause = undefined;
  refreshSweepAttempts();
  notifySweepAttempts();
  return !sweepJournalBroken;
}

/**
 * The user's explicit decision to drop the unreadable part of the saved sweep record after checking every address
 * swept from. Records that still decode keep guarding their own address; only the unreadable remainder (and a
 * conflicting duplicate) goes, and a legacy tab copy is removed. The new journal is written in one step and read back.
 * Returns how many locks were kept, or undefined (signing stays disarmed) when it cannot be rewritten.
 */
export function discardSweepJournalAfterReview(): { readonly kept: number } | undefined {
  let kept: readonly SweepLock[];
  try {
    const storage = browserSweepStorage();
    const legacy = legacySweepStorage();
    if (storage === undefined) return undefined;
    kept = salvageSweepJournal(storage.getItem(SWEEP_JOURNAL_KEY));
    if (kept.length === 0) {
      (storage as Storage).removeItem(SWEEP_JOURNAL_KEY);
    } else {
      const text = encodeSalvagedJournal(kept);
      storage.setItem(SWEEP_JOURNAL_KEY, text);
      if (storage.getItem(SWEEP_JOURNAL_KEY) !== text) return undefined;
    }
    legacy?.removeItem(SWEEP_JOURNAL_KEY);
    if (storage.getItem(SWEEP_JOURNAL_KEY) !== null && kept.length === 0) return undefined;
    if (legacy?.getItem(SWEEP_JOURNAL_KEY) != null) return undefined;
  } catch {
    return undefined;
  }
  sweepAttempts.clear();
  for (const lock of kept) sweepAttempts.set(sweepAttemptKey(lock.chainId, lock.owner), lock);
  sweepJournalBroken = false;
  sweepJournalCause = undefined;
  notifySweepAttempts();
  return { kept: kept.length };
}

/** Clears memory and, unless `keepStorage` (simulates a page reload), the durable journal. */
export function resetSweepAttemptsForTests(opts: { readonly keepStorage?: boolean } = {}): void {
  sweepAttempts.clear();
  sweepJournalHydrated = false;
  sweepJournalBroken = false;
  sweepJournalCause = undefined;
  if (opts.keepStorage !== true && typeof window !== 'undefined') {
    window.localStorage.removeItem(SWEEP_JOURNAL_KEY);
    window.sessionStorage.removeItem(SWEEP_JOURNAL_KEY);
  }
  notifySweepAttempts();
}

// i18n-use: app.nav.home app.nav.seller app.nav.create app.nav.pay app.nav.scan app.nav.sweep app.nav.btc app.nav.solana app.nav.tron app.nav.registry app.nav.policy app.nav.settings app.nav.about error.sweepState.replacementChanged error.sweepState.replacementLimit error.sweepState.pending
