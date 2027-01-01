import { createContext, useContext, useSyncExternalStore } from 'react';
import type { RpcClient } from '@ghostpay/chain-adapters';
import type { ScanMatch } from './lib/scanClient';
import type { SweepLock } from './lib/sweep';
import { browserSweepStorage, legacySweepStorage } from './lib/sweepAttemptJournal';
import { browserAttemptLocks } from './lib/duplicateAttemptJournal';
import { createSweepAttemptStore, type SweepAttemptView, type SweepResolveOutcome } from './lib/sweepAttemptStore';
import type { SessionPublic } from './lib/session';
import type { Settings } from './lib/settings';
import type { MessageKey } from './i18n/sourceCatalog';

export type ViewId = 'home' | 'seller' | 'create' | 'pay' | 'scan' | 'sweep' | 'btc' | 'solana' | 'tron' | 'registry' | 'policy' | 'railgun' | 'privacypools' | 'settings' | 'about';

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
  railgun: 'railgun.nav',
  privacypools: 'app.nav.privacypools',
  settings: 'app.nav.settings',
  about: 'app.nav.about',
};

/** Earlier evidence is display-only. Keep neither the RPC client nor its authorization alive across navigation. */
export interface ScanSnapshot {
  readonly session: SessionPublic;
  readonly chainId: number;
  readonly startBlock: bigint;
  /** Ties display-only history to the active scan configuration. Never persisted. */
  readonly privateContext?: string;
}

export interface AppState {
  readonly view: ViewId;
  readonly setView: (v: ViewId) => void;
  readonly settings: Settings;
  /** Stored cleanup setting when this tab chose its current delay, including an unsaved override. */
  readonly savedClipboardDelaySec?: Settings['invoiceLinkClipboardDelaySec'];
  /** The save handler also needs the result synchronously, before the next render. */
  readonly isSettingsSaveUnconfirmed?: () => boolean;
  /** Last known stored route when a save could not be confirmed. */
  readonly unsavedRpcBaseline?: Pick<Settings, 'rpcUrls' | 'rpcUrlsSecondary'>;
  /**
   * Returns false for a refused or unconfirmed save. Only a refusal permits a tab-only override.
   * `commit` runs only once the staleness check passed, just before the write: in-memory choices the save depends on
   * (TM4 session-only RPC endpoints) are applied there, so a refused save never changes them. Callers with none pass a
   * no-op. After `commit`, session-only entries whose endpoint `s` no longer uses are dropped.
   * @throws {UserFacingError} when another tab saved since this tab last read them: those are taken over instead.
   */
  readonly updateSettings: (s: Settings, commit: () => void) => boolean;
  readonly session: SessionPublic | undefined;
  /** Invoice fragment read at load or pasted by the user; held in memory only. */
  readonly fragment: string | undefined;
  readonly setFragment: (f: string | undefined) => void;
  readonly matches: readonly ScanMatch[];
  readonly scanSnapshot?: ScanSnapshot | undefined;
  readonly setMatches: (m: readonly ScanMatch[], snapshot?: ScanSnapshot) => void;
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
export function useClipboardPreference() {
  const app = useContext(AppContext);
  const unconfirmed = app?.isSettingsSaveUnconfirmed?.() === true;
  return {
    delayMs: unconfirmed ? 0 : (app?.settings?.invoiceLinkClipboardDelaySec ?? 0) * 1_000,
    // Invoice links can supply an explicit timer. No stored delay may match while the write is
    // unresolved, including Off (0) or no record (undefined).
    expectedSavedDelay: unconfirmed ? Number.NaN : app?.savedClipboardDelaySec,
  };
}

export function useApp(): AppState {
  const s = useContext(AppContext);
  if (s === undefined) throw new Error('AppContext missing');
  return s;
}

/*
 * App-session holder for sweep attempts (GP-SWEEP-OUTCOME-01). It lives above route-local view state so that
 * navigating away and back cannot re-arm signing after an uncertain broadcast. It holds only the public descriptor
 * (never key material). The per-tab logic is the store in lib/sweepAttemptStore.ts; these exports delegate to the one
 * browser instance of this page. Direct sweeps persist the lock before handoff (beginSweepAttempt); relayed sweeps
 * likewise persist an order-bound lock before contacting the relayer, then add the returned transaction hash.
 */
const sweepStore = createSweepAttemptStore({
  storage: browserSweepStorage,
  legacy: legacySweepStorage,
  // Bounded wait (20 s); missing Web Locks or a timeout refuse with the store-unreachable error. Never nested with the
  // wallet journal lock: no sweep path calls sendViaWallet or withAttemptJournal.
  locks: () => browserAttemptLocks(),
  // Another tab wrote (or cleared) the shared journal: `key === null` is `localStorage.clear()`.
  listen: (handler) => { if (typeof window !== 'undefined') window.addEventListener('storage', (e) => { handler(e.key); }); },
});

/**
 * Persists the lock BEFORE the signed bytes leave the page and returns the lock as recorded. Throws (and records
 * nothing) when the journal cannot hold it, so the caller aborts without broadcasting.
 *
 * `replaces` is passed only by a same-nonce re-sign of a direct sweep whose handoff outcome is unknown (L2-F2): the new
 * lock takes over exactly that lock (compare-and-swap) and only with the same owner nonce, so at most one of the
 * transactions can be mined. The new lock keeps the hashes of the transactions it replaces (B-R5): any of them may still
 * be the one mined. A submitted lock (the node accepted its transaction) and any other unresolved lock still refuse.
 *
 * Resolves only after the authoritative IndexedDB transaction completed under the sweep Web Lock (FABLE-P1 SI-P1-a, c),
 * so a lock is durable and linearized across tabs before any signed bytes leave the page.
 */
export function beginSweepAttempt(attempt: SweepLock, replaces?: SweepLock): Promise<SweepLock> {
  return sweepStore.begin(attempt, replaces);
}

/** Unconditional write of one lock (tests and tooling). A failed write disarms signing for this page. */
export function recordSweepAttempt(attempt: SweepLock): Promise<void> {
  return sweepStore.record(attempt);
}

/** Keep the included attempt visible during this status check without holding the journal lock. */
export function holdSweepStatusCheck(target: SweepAttemptView): () => void {
  return sweepStore.holdStatusCheck(target);
}

/**
 * A status check cannot overwrite a newer lock for the same (chain, owner). If capacity eviction removed an
 * inclusion, only a live check of that exact in-memory attempt and hash set can restore its rollback or recheck.
 * A changed lock returns 'changed'. If the journal is unavailable, invalid or full of pending entries, the check
 * returns 'unavailable' and a known rollback still blocks signing in this tab. Never rejects.
 */
export function resolveSweepAttempt(from: SweepLock, next: SweepLock, stillCurrent?: () => boolean): Promise<SweepResolveOutcome> {
  return sweepStore.resolve(from, next, stillCurrent);
}

/**
 * Releases the lock this execution committed when it then decided not to hand anything off (the review or quote changed
 * during the awaited begin): restores `previous` (the lock a re-sign replaced) or deletes the key, by compare-and-swap.
 * Only before the network call; never after an error raised from or after it (FABLE-P1 Ordering 7). Never rejects.
 */
export function abandonSweepAttempt(lock: SweepLock, previous?: SweepLock): Promise<void> {
  return sweepStore.abandon(lock, previous);
}

/** The saved pending and unresolved sweep locks of one chain, for the encrypted sweep record file. */
export function readUnresolvedSweepAttempts(chainId: number): Promise<readonly SweepLock[]> {
  return sweepStore.unresolved(chainId);
}

/** Merges locks from an opened sweep record file; local evidence wins (sweepAttemptStore `restore`). */
export function restoreSweepAttempts(records: readonly SweepLock[]): Promise<void> {
  return sweepStore.restore(records);
}

export function getSweepAttempt(chainId: number, owner: string): SweepAttemptView | undefined {
  return sweepStore.get(chainId, owner);
}

/** True when the tab's sweep journal could not be read or written; signing must stay disarmed. */
export function isSweepJournalBroken(): boolean {
  return sweepStore.isBroken();
}

const subscribeSweepAttempts = (listener: () => void): (() => void) => sweepStore.subscribe(listener);

/** The latest sweep attempt from this stealth address, if any. */
export function useSweepAttempt(chainId: number | undefined, owner: string | undefined): SweepAttemptView | undefined {
  return useSyncExternalStore(
    subscribeSweepAttempts,
    () => (chainId === undefined || owner === undefined ? undefined : getSweepAttempt(chainId, owner)),
  );
}

export function useSweepJournalBroken(): boolean {
  return useSyncExternalStore(subscribeSweepAttempts, isSweepJournalBroken);
}

export function getSweepJournalProblem(): 'unreadable' | 'write-failed' | undefined {
  return sweepStore.problem();
}

export function useSweepJournalProblem(): 'unreadable' | 'write-failed' | undefined {
  return useSyncExternalStore(subscribeSweepAttempts, getSweepJournalProblem);
}

export function retrySweepJournalRead(): Promise<boolean> {
  return sweepStore.retryRead();
}

/** Preserve every recoverable pending attempt. Conflicting evidence leaves the originals intact and signing disabled. */
export function discardSweepJournalAfterReview(): Promise<{ readonly kept: number } | undefined> {
  return sweepStore.discard();
}

/** Settles one authoritative refresh of this page's sweep journal (tests). */
export function refreshSweepAttemptsForTests(waitOnly = false): Promise<void> {
  return waitOnly ? sweepStore.waitForRefresh() : sweepStore.refresh();
}

/** Clears memory and, unless `keepStorage` (simulates a page reload), the storage mirror. Test setup provides fresh IndexedDB per test. */
export function resetSweepAttemptsForTests(opts: { readonly keepStorage?: boolean } = {}): void {
  sweepStore.reset(opts);
}

// i18n-use: app.nav.home app.nav.seller app.nav.create app.nav.pay app.nav.scan app.nav.sweep app.nav.btc app.nav.solana app.nav.tron app.nav.registry app.nav.policy railgun.nav app.nav.privacypools app.nav.settings app.nav.about
