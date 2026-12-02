import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import type { ReconciliationVaultStore } from '@ghostpay/ux-vault/portable';
import { UserFacingError } from './errors';
import type { CheckpointStore } from './scanClient';

/**
 * LATE-M1: whether an encrypted reconciliation vault may exist for one seller key on one chain, kept in localStorage beside
 * the scan checkpoints, so a scan page that cannot open IndexedDB withholds its checkpoint only where a vault may exist.
 *
 * - `absent`: a read of this scope, repeated under the scope lock, found no vault, and no write was announced since.
 * - `present`: a vault was read, or a write was announced (under the scope lock, for a first write) before it was attempted.
 * - `unknown`: nothing recorded (a vault from an older build, cleared site data), or the slot cannot be read. It blocks
 *   exactly like `present`.
 *
 * The value only moves up: nothing here turns `present` back into `absent`. Every move to `absent`, every first vault write
 * and every checkpoint saved without a readable vault happen while holding one exclusive Web Lock per scope, so a scan in
 * one tab can never save a "no vault" checkpoint while another tab is creating that scope's vault (review 7215494772).
 *
 * Limits (documented in SECURITY_FINDINGS LATE-M1): localStorage is not a transactional cross-process store, so the order
 * relies on the marker write preceding the vault's IndexedDB commit inside the lock; and a tab still running a build from
 * before this marker never announces its writes (its vault is seen, and recorded `present`, at the next readable scan).
 */
export type ReconciliationPresence = 'absent' | 'present' | 'unknown';

export const RECONCILIATION_PRESENCE_PREFIX = 'ghostpay.reconciliation.presence.v1.';
export const RECONCILIATION_PRESENCE_LOCK_PREFIX = 'ghostpay:reconciliation-presence:v1:';
const SLOT_INFO = 'GhostPay/reconciliation-presence/v1/slot';
/**
 * Longest wait of a first vault write for the scope lock: longer than one {@link FALLBACK_HOLD_MS}, but several holders
 * queued from other tabs can still exceed it, and the write is then refused (nothing is written).
 */
export const WRITER_LOCK_WAIT_MS = 30_000;
/** Longest a checkpoint granted without a readable vault may hold the scope lock before the grant lapses. */
export const FALLBACK_HOLD_MS = 15_000;
/** Longest a scan page or an empty read waits for the scope lock before giving up (leaving the checkpoint withheld). */
const READER_LOCK_WAIT_MS = 10_000;
/**
 * A first writer waits this long after recording `present` and before committing the vault, still holding the lock, so the
 * marker has time to reach other tabs' view of localStorage (browsers propagate it asynchronously). It narrows, and does
 * not formally close, the window in which a tab that cannot open IndexedDB reads a stale `absent`.
 */
export const MARKER_SETTLE_MS = 50;
/**
 * Slots this page has seen a vault for. A browser that cannot store `present` (both writing and removing the slot fail)
 * could keep reading `absent`; within this page that never grants a checkpoint without a vault.
 */
const seenPresent = new WeakMap<PresenceStorage, Set<string>>();

export interface PresenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Subset of `navigator.locks` (exclusive requests only); the callback's promise holds the lock until it settles. */
export interface PresenceLocks {
  request<T>(name: string, options: { readonly mode: 'exclusive'; readonly signal?: AbortSignal }, callback: () => Promise<T>): Promise<T>;
}

export interface PresenceContext {
  readonly storage: PresenceStorage | undefined;
  readonly locks: PresenceLocks | undefined;
  readonly slot: string;
  readonly lockName: string;
}

export function presenceStorage(): PresenceStorage | undefined {
  try {
    const storage: unknown = globalThis.localStorage;
    return storage === null || storage === undefined ? undefined : storage as PresenceStorage;
  } catch { return undefined; }
}

export function browserPresenceLocks(): PresenceLocks | undefined {
  try {
    const locks = typeof navigator === 'undefined' ? undefined : (navigator as { locks?: unknown }).locks;
    return typeof locks === 'object' && locks !== null && typeof (locks as { request?: unknown }).request === 'function'
      ? locks as PresenceLocks : undefined;
  } catch { return undefined; }
}

/**
 * Slot and lock names: HKDF-SHA256(viewing key, no salt, label|chainId|keyId) as hex, under their own label, so the public
 * meta-address alone cannot find them and neither names the key id or chain in clear.
 */
export function presenceContext(
  viewingKey: Uint8Array, chainId: number, keyId: string, storage: PresenceStorage | undefined, locks: PresenceLocks | undefined,
): PresenceContext {
  if (viewingKey.length !== 32) throw new Error('invalid viewing key');
  const hash = bytesToHex(hkdf(sha256, viewingKey, undefined, utf8ToBytes(`${SLOT_INFO}|${String(chainId)}|${keyId}`), 32));
  return { storage, locks, slot: `${RECONCILIATION_PRESENCE_PREFIX}${hash}`, lockName: `${RECONCILIATION_PRESENCE_LOCK_PREFIX}${hash}` };
}

/** {@link presenceContext} over this browser's localStorage and `navigator.locks`. */
export function browserPresenceContext(viewingKey: Uint8Array, chainId: number, keyId: string): PresenceContext {
  return presenceContext(viewingKey, chainId, keyId, presenceStorage(), browserPresenceLocks());
}

export function readPresence(ctx: PresenceContext): ReconciliationPresence {
  if (ctx.storage === undefined) return 'unknown';
  if (seenPresent.get(ctx.storage)?.has(ctx.slot) === true) return 'present';
  let value: string | null;
  try { value = ctx.storage.getItem(ctx.slot); } catch { return 'unknown'; }
  return value === 'absent' || value === 'present' ? value : 'unknown';
}

/** Records that a vault may exist. False only when the slot might still read `absent` afterwards. */
function recordPresent(ctx: PresenceContext): boolean {
  const { storage, slot } = ctx;
  if (storage === undefined) return true;
  const seen = seenPresent.get(storage) ?? new Set<string>();
  seenPresent.set(storage, seen);
  seen.add(slot); // Nothing can be read back either: the state stays `unknown`.
  try {
    storage.setItem(slot, 'present');
    if (storage.getItem(slot) === 'present') return true;
  } catch { /* Fall back to removing the slot, which also reads as `unknown`. */ }
  try { storage.removeItem(slot); } catch { /* Checked below. */ }
  try { return storage.getItem(slot) !== 'absent'; } catch { return false; }
}

/** Runs `run` holding the scope lock; `undefined` when there are no Web Locks or the lock was not granted in time. */
async function withScopeLock<T>(
  ctx: PresenceContext, waitMs: number, run: () => Promise<T>, cancel?: AbortSignal,
): Promise<{ readonly value: T } | undefined> {
  if (ctx.locks === undefined || cancel?.aborted === true) return undefined;
  let signal: AbortSignal | undefined;
  try {
    const timeout = AbortSignal.timeout(waitMs);
    signal = cancel === undefined ? timeout : AbortSignal.any([timeout, cancel]);
  } catch { signal = cancel; }
  let granted = false;
  try {
    const value = await ctx.locks.request(ctx.lockName, signal === undefined ? { mode: 'exclusive' } : { mode: 'exclusive', signal }, async () => {
      granted = true;
      return run();
    });
    return { value };
  } catch (error) {
    if (granted) throw error;
    return undefined;
  }
}

/**
 * Wraps the vault store of one scope. A read that finds a vault records `present`. A read that finds none, while the slot
 * is still unset, reads again under the scope lock and records `absent` only if that read is empty too and the slot is
 * still unset (best effort: anything else leaves `unknown`). A first write (`expected === null`) announces `present` under
 * the scope lock before the vault can exist, and is refused when that cannot be recorded; a later write restores
 * `present` if it is missing.
 */
export function trackReconciliationPresence(store: ReconciliationVaultStore, ctx: PresenceContext): ReconciliationVaultStore {
  return {
    read: async (key) => {
      const value = await store.read(key);
      if (value !== null) { recordPresent(ctx); return value; }
      if (readPresence(ctx) !== 'unknown' || ctx.storage === undefined) return value;
      try {
        await withScopeLock(ctx, READER_LOCK_WAIT_MS, async () => {
          const again = await store.read(key);
          if (again !== null) { recordPresent(ctx); return; }
          // Only an unset slot becomes `absent`; an unreadable or foreign value stays `unknown`.
          if (ctx.storage?.getItem(ctx.slot) === null) ctx.storage.setItem(ctx.slot, 'absent');
        });
      } catch { /* Stays `unknown`, which blocks like `present`. */ }
      return value;
    },
    compareAndSwap: async (key, expected, next, guard) => {
      const announce = (): void => {
        if (!recordPresent(ctx)) throw new UserFacingError({ key: 'error.reconciliationVault.encryptedReconciliationWriteDidNotCommit' });
      };
      if (expected !== null) {
        if (readPresence(ctx) !== 'present') announce();
        return store.compareAndSwap(key, expected, next, guard);
      }
      if (ctx.locks === undefined) {
        // Nothing can be serialized, and nothing is ever granted without a vault either: `present` is the safe direction.
        announce();
        return store.compareAndSwap(key, expected, next, guard);
      }
      const locked = await withScopeLock(ctx, WRITER_LOCK_WAIT_MS, async () => {
        guard();
        announce();
        await new Promise((resolve) => { setTimeout(resolve, MARKER_SETTLE_MS); });
        guard();
        return store.compareAndSwap(key, expected, next, guard);
      });
      if (locked === undefined) throw new UserFacingError({ key: 'error.reconciliationVault.encryptedReconciliationWriteDidNotCommit' });
      return locked.value;
    },
  };
}

/** Holds the scope lock for one scan page whose checkpoint may be saved without a readable vault. */
export interface CheckpointGrant {
  /** True until the save is committed, the grant is released, or it lapses after {@link FALLBACK_HOLD_MS}. */
  readonly active: boolean;
  /** Runs `save` only while the grant still holds the lock and the scope still reads `absent`, then releases it. */
  commit(save: () => void): boolean;
  release(): void;
}

/**
 * Takes the scope lock and, only if the scope reads `absent` while it is held, runs `check` (the page checks against an
 * empty vault) and returns a grant that keeps holding the lock until the checkpoint is saved. A first vault write in any tab
 * waits for that lock, so the checkpoint is committed before the vault can exist. Refused (`undefined`) without Web Locks,
 * without storage, when the lock is not granted in time, or for a `present` or `unknown` scope.
 */
export async function authorizeWithoutVault(
  ctx: PresenceContext, check: () => Promise<void>, holdMs: number = FALLBACK_HOLD_MS, cancel?: AbortSignal,
): Promise<CheckpointGrant | undefined> {
  const cancelled = (): boolean => cancel?.aborted === true;
  if (ctx.locks === undefined || ctx.storage === undefined || cancelled()) return undefined;
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let active = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = (): void => {
    active = false;
    if (timer !== undefined) clearTimeout(timer);
    release();
  };
  const outcome = new Promise<'granted' | 'refused' | { readonly error: unknown }>((settle) => {
    withScopeLock(ctx, READER_LOCK_WAIT_MS, async () => {
      if (readPresence(ctx) !== 'absent') { settle('refused'); return; }
      try { await check(); } catch (error) { settle({ error }); return; }
      if (readPresence(ctx) !== 'absent') { settle('refused'); return; }
      active = true;
      timer = setTimeout(end, holdMs);
      settle('granted');
      await held;
    }, cancel).then((locked) => { if (locked === undefined) settle('refused'); }, (error: unknown) => { settle({ error }); });
  });
  const result = await outcome;
  if (result === 'refused' || cancelled()) { end(); return undefined; }
  if (typeof result === 'object') { end(); throw result.error; }
  return {
    get active() { return active; },
    commit(save) {
      if (!active || readPresence(ctx) !== 'absent') { end(); return false; }
      try { save(); } finally { end(); }
      return true;
    },
    release: end,
  };
}

/**
 * The checkpoint store a scan run writes through. `take` hands over (and forgets) the grant of the page being saved, if its
 * matches were checked without a readable vault: that save happens only through the grant. Every other call is forwarded
 * with its exact arguments (an omitted `expected` keeps the store's forward-only rule). `onDropped` runs when a granted save
 * was refused because its grant had lapsed, so the caller can say the checkpoint was withheld.
 */
export function gateCheckpoints(
  base: CheckpointStore, take: () => CheckpointGrant | undefined, onDropped: () => void = () => undefined,
): CheckpointStore {
  return {
    load: (chainId, keyId) => base.load(chainId, keyId),
    clear: (chainId, keyId) => { base.clear(chainId, keyId); },
    save: (...args: Parameters<CheckpointStore['save']>) => {
      const grant = take();
      if (grant === undefined) { base.save(...args); return; }
      // A lapsed grant (released, expired or the scope no longer absent) drops the save: report it, never save without it.
      if (!grant.commit(() => { base.save(...args); })) onDropped();
    },
  };
}

/** The checkpoint store of one scan run, and the grant state of the page being saved (LATE-M1, review 7336568520). */
export interface CheckpointGate {
  readonly store: CheckpointStore;
  /** A new page is being observed: any earlier grant is released and forgotten, so its save is ordinary again. */
  beginPage(): void;
  /** This page's matches were checked without a readable vault: its save may happen only through `grant`. */
  grant(grant: CheckpointGrant): void;
  /**
   * Releases this page's grant (vault activity, reorg, unresolved evidence, Cancel) but keeps the page marked as needing it,
   * so its save is dropped and reported rather than made as an ordinary checkpoint, and latches the rest of the run.
   */
  revoke(): void;
  /** The run ended: release any grant still held. */
  end(): void;
}

/**
 * Builds the gated store for one scan run. Unlike a bare "take the grant if any" store, a granted page stays granted until
 * its save or the next page: revoking only releases the lock, so the save that follows is refused through the lapsed grant.
 * A granted page that is revoked, or whose save is refused, latches the run: every later save is refused and reported.
 */
export function createCheckpointGate(base: CheckpointStore, onDropped: () => void = () => undefined): CheckpointGate {
  let pending: CheckpointGrant | undefined;
  // Once a granted page could not be saved through its grant (revoked or lapsed), its matches were never recorded in a vault:
  // no later save of this run may move the cursor past them (review 7337662680). Rewinds (`clear`) stay allowed.
  let latched = false;
  return {
    store: {
      load: (chainId, keyId) => base.load(chainId, keyId),
      clear: (chainId, keyId) => { base.clear(chainId, keyId); },
      save: (...args: Parameters<CheckpointStore['save']>) => {
        const grant = pending;
        pending = undefined;
        if (latched) { grant?.release(); onDropped(); return; }
        if (grant === undefined) { base.save(...args); return; }
        if (!grant.commit(() => { base.save(...args); })) { latched = true; onDropped(); }
      },
    },
    beginPage: () => { pending?.release(); pending = undefined; },
    grant: (grant) => { pending?.release(); pending = grant; },
    revoke: () => {
      if (pending !== undefined) latched = true;
      pending?.release();
    },
    end: () => { pending?.release(); pending = undefined; },
  };
}
