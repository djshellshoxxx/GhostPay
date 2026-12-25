import type { Address, Hex } from '@ghostpay/chain-adapters';
import { parseStrictJson } from '@ghostpay/invoice-schema';
import { UserFacingError } from './errors';
import type { RelayedOrderRef, SweepLock, SweepLockStatus } from './sweep';

/*
 * Durable persistence for sweep signing locks (GP-SWEEP-OUTCOME-01 follow-up; REC-P1-03; FABLE-P1 / INV-C08). The
 * authority is an IndexedDB snapshot in the existing payment journal database read and written in one `strict` transaction under
 * this browser's exclusive Web Lock {@link SWEEP_JOURNAL_LOCK} (sweepAttemptStore.ts); `localStorage`
 * ({@link SWEEP_JOURNAL_KEY}) is a mirror written after each commit, so a lock survives a reload, a restart and a new
 * tab and every tab sees the same locks. The mirror and its `storage` events are advisory only: a browser that caches
 * `localStorage` per process can show a stale value to a second tab, but admission is decided on the snapshot. A
 * journal that a previous build kept in this tab's `sessionStorage` is merged in once and then removed. Stored fields
 * are unchanged: only what the lock needs (chain, stealth owner, nonce, expected hash and the other hashes signed for
 * that nonce, relayed order nonce/deadline/contract, status), never key material, destination or amount.
 *
 * Fail closed: an unreadable, oversized or malformed journal disarms signing until the user resolves it (reviews the
 * address, then discards the record in the Sweep view); it is never silently treated as "no pending attempt". Unresolved locks are never evicted.
 */
export const SWEEP_JOURNAL_KEY = 'ghostpay.sweep-attempts.v1';
export const MAX_SWEEP_ATTEMPTS = 64;
/**
 * Most other same-nonce hashes one direct lock records (L2-F2 re-signs); a further replacement is refused. Small enough
 * that {@link MAX_SWEEP_ATTEMPTS} locks of the largest form still fit `MAX_BYTES`: a full journal never breaks on a write.
 */
export const MAX_OTHER_HASHES = 3;
const MAX_BYTES = 32_000;
const MAX_UINT256 = (1n << 256n) - 1n;
/** Valid JSON that is not a journal: if present on read, classified as tombstone and rejected fail-closed. */
const TOMBSTONE = '"unavailable"';
const FIELDS = ['chainId', 'owner', 'nonce', 'expectedHash', 'otherHashes', 'order', 'status'];
const ORDER_FIELDS = ['relayer', 'nonce', 'deadline'];
const STATUSES: readonly string[] = ['submitted', 'unknown-after-handoff', 'included', 'reverted', 'expired', 'refused', 'replaced'];
const textEncoder = new TextEncoder();
const utf8Bytes = (value: string): number => textEncoder.encode(value).byteLength;

export interface SweepJournalStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type SweepJournalCorruptReason =
  | 'storage-error'
  | 'non-string'
  | 'tombstone'
  | 'oversized'
  | 'invalid-json'
  | 'invalid-schema'
  | 'duplicate-owner';

export type SweepJournalInspection =
  | { readonly status: 'empty' }
  | {
      readonly status: 'valid';
      readonly locks: readonly SweepLock[];
      readonly unresolvedCount: number;
      readonly bytes: number;
    }
  | { readonly status: 'corrupt'; readonly reason: SweepJournalCorruptReason };

export class SweepJournalUnavailableError extends UserFacingError {
  public constructor() {
    super({ key: 'error.sweepAttemptJournal.theSweepAttemptRecordInThisTabIsUnavailableOr' });
    this.name = 'SweepJournalUnavailableError';
  }
}

export interface SweepJournalLegacyStorage extends SweepJournalStorage {
  removeItem(key: string): void;
}

export function browserSweepStorage(): SweepJournalStorage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const store: unknown = window.localStorage;
    if (
      typeof store !== 'object'
      || store === null
      || typeof (store as Partial<SweepJournalStorage>).getItem !== 'function'
      || typeof (store as Partial<SweepJournalStorage>).setItem !== 'function'
    ) {
      throw new SweepJournalUnavailableError();
    }
    return store as SweepJournalStorage;
  } catch { throw new SweepJournalUnavailableError(); }
}

/** The pre-durable tab-scoped store; undefined where the embedding exposes none. A refusing store is "unavailable". */
export function legacySweepStorage(): SweepJournalLegacyStorage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    // Typed non-null, but an embedding or a test can expose none: nothing to migrate then.
    const store: unknown = window.sessionStorage;
    if (store === null || store === undefined) return undefined;
    if (
      typeof store !== 'object'
      || typeof (store as Partial<SweepJournalLegacyStorage>).getItem !== 'function'
      || typeof (store as Partial<SweepJournalLegacyStorage>).removeItem !== 'function'
    ) {
      throw new SweepJournalUnavailableError();
    }
    return store as SweepJournalLegacyStorage;
  } catch { throw new SweepJournalUnavailableError(); }
}

export const sweepAttemptKey = (chainId: number, owner: string): string => `${String(chainId)}:${owner.toLowerCase()}`;

export function isUnresolvedSweepLock(lock: Pick<SweepLock, 'status'>): boolean {
  return lock.status === 'submitted' || lock.status === 'unknown-after-handoff';
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
};

const isAddress = (v: unknown): v is Address => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
const isHash = (v: unknown): v is Hex => typeof v === 'string' && /^0x[0-9a-f]{64}$/.test(v);

/** Other same-nonce hashes: 1 to {@link MAX_OTHER_HASHES} canonical hashes, distinct and none equal to `expectedHash`. */
function decodeOtherHashes(v: unknown, expectedHash: Hex): readonly Hex[] | undefined {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_OTHER_HASHES || !v.every(isHash)) return undefined;
  return new Set<string>([expectedHash, ...v]).size === v.length + 1 ? v : undefined;
}

interface StoredOrder { readonly relayer: string; readonly nonce: string; readonly deadline: number }

function decodeOrder(v: unknown): RelayedOrderRef | undefined {
  if (!isPlainObject(v)) return undefined;
  if (Object.keys(v).some((k) => !ORDER_FIELDS.includes(k))) return undefined;
  const { relayer, nonce, deadline } = v;
  if (!isAddress(relayer)) return undefined;
  // uint256 nonce as a canonical decimal string.
  if (typeof nonce !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(nonce) || BigInt(nonce) > MAX_UINT256) return undefined;
  if (typeof deadline !== 'number' || !Number.isSafeInteger(deadline) || deadline <= 0) return undefined;
  return { relayer, nonce: BigInt(nonce), deadline };
}

function decode(v: unknown): SweepLock | undefined {
  if (!isPlainObject(v)) return undefined;
  if (Object.keys(v).some((k) => !FIELDS.includes(k))) return undefined;
  const { chainId, owner, nonce, expectedHash, status } = v;
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) return undefined;
  if (!isAddress(owner)) return undefined;
  if (nonce !== undefined && (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 0)) return undefined;
  if (expectedHash !== undefined && !isHash(expectedHash)) return undefined;
  if (typeof status !== 'string' || !STATUSES.includes(status)) return undefined;
  const order = v['order'] === undefined ? undefined : decodeOrder(v['order']);
  if (v['order'] !== undefined && order === undefined) return undefined;
  // Direct (EOA nonce) and relayed (relayer order) locks are mutually exclusive.
  if (nonce !== undefined && order !== undefined) return undefined;
  // A lock must be resolvable: by the exact transaction hash (direct) or by the order's nonce and deadline (relayed).
  if (expectedHash === undefined && order === undefined) return undefined;
  // Other same-nonce hashes belong only to a direct lock (an owner nonce and a hash, no relayed order).
  let otherHashes: readonly Hex[] | undefined;
  if (v['otherHashes'] !== undefined) {
    if (nonce === undefined || expectedHash === undefined || order !== undefined) return undefined;
    otherHashes = decodeOtherHashes(v['otherHashes'], expectedHash);
    if (otherHashes === undefined) return undefined;
  }
  return {
    chainId,
    owner,
    status: status as SweepLockStatus,
    ...(nonce === undefined ? {} : { nonce }),
    ...(expectedHash === undefined ? {} : { expectedHash }),
    ...(otherHashes === undefined ? {} : { otherHashes }),
    ...(order === undefined ? {} : { order }),
  };
}

/** Projects any attempt onto the persisted lock fields (drops destination, asset and amount). */
export function toSweepLock(a: SweepLock): SweepLock {
  if (!isPlainObject(a)) throw new SweepJournalUnavailableError();
  const chainId: unknown = a['chainId'];
  const owner: unknown = a['owner'];
  const nonce: unknown = a['nonce'];
  const rawExpectedHash: unknown = a['expectedHash'];
  const rawOtherHashes: unknown = a['otherHashes'];
  const rawOrder: unknown = a['order'];
  const status: unknown = a['status'];

  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) throw new SweepJournalUnavailableError();
  if (!isAddress(owner)) throw new SweepJournalUnavailableError();
  if (typeof status !== 'string' || !STATUSES.includes(status)) throw new SweepJournalUnavailableError();
  if (nonce !== undefined && (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 0)) {
    throw new SweepJournalUnavailableError();
  }

  let expectedHash: Hex | undefined;
  if (rawExpectedHash !== undefined) {
    if (typeof rawExpectedHash !== 'string') throw new SweepJournalUnavailableError();
    const normalized = rawExpectedHash.toLowerCase();
    if (!isHash(normalized)) throw new SweepJournalUnavailableError();
    expectedHash = normalized;
  }

  let order: RelayedOrderRef | undefined;
  if (rawOrder !== undefined) {
    if (!isPlainObject(rawOrder) || Object.keys(rawOrder).some((k) => !ORDER_FIELDS.includes(k))) {
      throw new SweepJournalUnavailableError();
    }
    const relayer: unknown = rawOrder['relayer'];
    const orderNonce: unknown = rawOrder['nonce'];
    const deadline: unknown = rawOrder['deadline'];
    if (!isAddress(relayer)) throw new SweepJournalUnavailableError();
    if (typeof orderNonce !== 'bigint' || orderNonce < 0n || orderNonce > MAX_UINT256) throw new SweepJournalUnavailableError();
    if (typeof deadline !== 'number' || !Number.isSafeInteger(deadline) || deadline <= 0) throw new SweepJournalUnavailableError();
    order = { relayer, nonce: orderNonce, deadline };
  }

  if (nonce !== undefined && order !== undefined) throw new SweepJournalUnavailableError();
  if (expectedHash === undefined && order === undefined) throw new SweepJournalUnavailableError();

  let otherHashes: readonly Hex[] | undefined;
  if (rawOtherHashes !== undefined) {
    if (!Array.isArray(rawOtherHashes)) throw new SweepJournalUnavailableError();
    const rawList: unknown[] = Array.from(rawOtherHashes);
    if (rawList.length > 0) {
      if (nonce === undefined || expectedHash === undefined || order !== undefined || rawList.length > MAX_OTHER_HASHES) {
        throw new SweepJournalUnavailableError();
      }
      const normalizedList: Hex[] = [];
      for (const h of rawList) {
        if (typeof h !== 'string') throw new SweepJournalUnavailableError();
        const normalized = h.toLowerCase();
        if (!isHash(normalized)) throw new SweepJournalUnavailableError();
        normalizedList.push(normalized);
      }
      if (decodeOtherHashes(normalizedList, expectedHash) === undefined) throw new SweepJournalUnavailableError();
      otherHashes = normalizedList;
    }
  }

  return {
    chainId,
    owner,
    status: status as SweepLockStatus,
    ...(nonce === undefined ? {} : { nonce }),
    ...(expectedHash === undefined ? {} : { expectedHash }),
    ...(otherHashes === undefined ? {} : { otherHashes }),
    ...(order === undefined ? {} : { order }),
  };
}

function encode(a: SweepLock): Record<string, unknown> {
  const lock = toSweepLock(a);
  if (lock.nonce !== undefined && lock.order !== undefined) throw new SweepJournalUnavailableError();
  const { order, ...rest } = lock;
  if (order === undefined) return rest;
  const stored: StoredOrder = { relayer: order.relayer, nonce: order.nonce.toString(), deadline: order.deadline };
  return { ...rest, order: stored };
}

/** Read-only classification of the durable sweep attempt journal; never throws or mutates storage. */
export function inspectSweepJournal(storage: SweepJournalStorage): SweepJournalInspection {
  if (typeof storage !== 'object' || storage === null || typeof storage.getItem !== 'function') {
    return { status: 'corrupt', reason: 'storage-error' };
  }
  let raw: unknown;
  try { raw = storage.getItem(SWEEP_JOURNAL_KEY); } catch { return { status: 'corrupt', reason: 'storage-error' }; }
  return inspectSweepJournalText(raw);
}

/** Classifies one stored journal value (`null`: none); never throws. */
export function inspectSweepJournalText(raw: unknown): SweepJournalInspection {
  if (raw === null) return { status: 'empty' };
  if (typeof raw !== 'string') return { status: 'corrupt', reason: 'non-string' };
  if (raw === TOMBSTONE) return { status: 'corrupt', reason: 'tombstone' };
  if (raw.length > MAX_BYTES) return { status: 'corrupt', reason: 'oversized' };
  const bytes = utf8Bytes(raw);
  if (bytes > MAX_BYTES) return { status: 'corrupt', reason: 'oversized' };
  let data: unknown;
  try { data = parseStrictJson(raw); } catch { return { status: 'corrupt', reason: 'invalid-json' }; }
  if (!Array.isArray(data) || data.length > MAX_SWEEP_ATTEMPTS) return { status: 'corrupt', reason: 'invalid-schema' };
  const locks: SweepLock[] = [];
  const keys = new Set<string>();
  let unresolvedCount = 0;
  for (const item of data) {
    const a = decode(item);
    if (a === undefined) return { status: 'corrupt', reason: 'invalid-schema' };
    const k = sweepAttemptKey(a.chainId, a.owner);
    if (keys.has(k)) return { status: 'corrupt', reason: 'duplicate-owner' };
    keys.add(k);
    if (isUnresolvedSweepLock(a)) unresolvedCount += 1;
    locks.push(a);
  }
  return { status: 'valid', locks, unresolvedCount, bytes };
}

/** All recorded locks, oldest first. Throws {@link SweepJournalUnavailableError} on any storage or format problem. */
export function readSweepAttempts(storage: SweepJournalStorage): readonly SweepLock[] {
  const inspection = inspectSweepJournal(storage);
  if (inspection.status === 'empty') return [];
  if (inspection.status === 'valid') return inspection.locks;
  throw new SweepJournalUnavailableError();
}

/**
 * Replaces the lock for the attempt's (chain, owner) and verifies the write by read-back. When the journal is full,
 * the oldest resolved lock is dropped; if every lock is unresolved the write is refused with a user-facing error.
 * A failed write leaves the earlier journal untouched: it is never less restrictive than the lost update (a lock is
 * persisted before handoff, and an outcome only follows an unresolved lock), and no tombstone is written because a
 * durable one would disarm signing in every tab until the site data is cleared. The caller disarms this page instead.
 */
export function writeSweepAttempt(attempt: SweepLock, storage: SweepJournalStorage): void {
  if (typeof storage !== 'object' || storage === null || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
    throw new SweepJournalUnavailableError();
  }
  const lock = toSweepLock(attempt);
  const stored = encode(lock);
  if (decode(stored) === undefined) throw new SweepJournalUnavailableError();
  const key = sweepAttemptKey(lock.chainId, lock.owner);
  const records = readSweepAttempts(storage).filter((a) => sweepAttemptKey(a.chainId, a.owner) !== key);
  if (records.length >= MAX_SWEEP_ATTEMPTS) {
    const idx = records.findIndex((a) => !isUnresolvedSweepLock(a));
    if (idx < 0) throw new UserFacingError({ key: 'error.sweepAttemptJournal.tooManySweepsAreStillPendingInThisTabCheck' });
    records.splice(idx, 1);
  }
  const text = JSON.stringify([...records.map(encode), stored]);
  try {
    if (text.length > MAX_BYTES || utf8Bytes(text) > MAX_BYTES) throw new SweepJournalUnavailableError();
    storage.setItem(SWEEP_JOURNAL_KEY, text);
    if (storage.getItem(SWEEP_JOURNAL_KEY) !== text) throw new SweepJournalUnavailableError();
  } catch {
    throw new SweepJournalUnavailableError();
  }
}

function canonicalStored(a: SweepLock): Record<string, unknown> {
  const encoded = encode(a);
  const canonical: Record<string, unknown> = {
    ...encoded,
    ...(typeof encoded['owner'] === 'string' ? { owner: encoded['owner'].toLowerCase() } : {}),
  };
  const order = encoded['order'];
  if (isPlainObject(order) && typeof order['relayer'] === 'string') {
    canonical['order'] = { ...order, relayer: order['relayer'].toLowerCase() };
  }
  if (Array.isArray(encoded['otherHashes'])) {
    canonical['otherHashes'] = [...(encoded['otherHashes'] as string[])].sort();
  }
  return canonical;
}

function sameStored(a: SweepLock, b: SweepLock): boolean {
  return JSON.stringify(canonicalStored(a)) === JSON.stringify(canonicalStored(b));
}

/**
 * Merges the legacy tab-scoped journal into the durable one, once, then removes the legacy entry. Fail closed: an
 * unreadable legacy journal, two different locks for one (chain, owner) where either is unresolved, or a result that
 * cannot be written and read back throws {@link SweepJournalUnavailableError} and leaves the legacy entry in place.
 * A resolved lock never displaces an unresolved one; between two resolved locks the durable one is kept.
 */
export function migrateLegacySweepJournal(storage: SweepJournalStorage, legacy: SweepJournalLegacyStorage): void {
  if (typeof storage !== 'object' || storage === null || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
    throw new SweepJournalUnavailableError();
  }
  if (typeof legacy !== 'object' || legacy === null || typeof legacy.getItem !== 'function' || typeof legacy.removeItem !== 'function') {
    throw new SweepJournalUnavailableError();
  }
  let raw: string | null;
  try { raw = legacy.getItem(SWEEP_JOURNAL_KEY); } catch { throw new SweepJournalUnavailableError(); }
  if (raw === null) return;
  const old = readSweepAttempts(legacy);
  const merged = new Map<string, SweepLock>(readSweepAttempts(storage).map((a) => [sweepAttemptKey(a.chainId, a.owner), a]));
  for (const a of old) {
    const key = sweepAttemptKey(a.chainId, a.owner);
    const have = merged.get(key);
    if (have === undefined) merged.set(key, a);
    else if (!sameStored(have, a) && (isUnresolvedSweepLock(have) || isUnresolvedSweepLock(a))) throw new SweepJournalUnavailableError();
  }
  const records = [...merged.values()];
  if (records.length > MAX_SWEEP_ATTEMPTS) throw new SweepJournalUnavailableError();
  const text = JSON.stringify(records.map(encode));
  try {
    if (text.length > MAX_BYTES || utf8Bytes(text) > MAX_BYTES) throw new SweepJournalUnavailableError();
    if (storage.getItem(SWEEP_JOURNAL_KEY) !== text) {
      storage.setItem(SWEEP_JOURNAL_KEY, text);
      if (storage.getItem(SWEEP_JOURNAL_KEY) !== text) throw new SweepJournalUnavailableError();
    }
    legacy.removeItem(SWEEP_JOURNAL_KEY);
    if (legacy.getItem(SWEEP_JOURNAL_KEY) !== null) throw new SweepJournalUnavailableError();
  } catch {
    throw new SweepJournalUnavailableError();
  }
}

/** Exclusive Web Lock that serializes every sweep journal read-modify-write across this browser's tabs (FABLE-P1). */
export const SWEEP_JOURNAL_LOCK = 'ghostpay:durable-sweep-attempts:v1';
/**
 * The journal could not be reached: no Web Locks or IndexedDB, the lock wait timed out, the database open failed, timed
 * out or was blocked, or the transaction aborted. Nothing was handed off or recorded; the next operation retries. This is
 * the *unavailable* class: it never latches the journal as broken and never offers discard ({@link SweepJournalUnavailableError}
 * is the *invalid* class).
 */
export class SweepJournalStoreUnreachableError extends UserFacingError {
  public constructor() {
    super({ key: 'error.sweepAttemptJournal.storeUnreachable' });
    this.name = 'SweepJournalStoreUnreachableError';
  }
}

/** Parses journal text (snapshot, mirror or legacy copy) with the stored codec and caps; throws the invalid class. */
export function parseSweepJournal(raw: unknown): readonly SweepLock[] {
  const inspection = inspectSweepJournalText(raw);
  if (inspection.status === 'empty') return [];
  if (inspection.status === 'valid') return inspection.locks;
  throw new SweepJournalUnavailableError();
}

/**
 * True when `local` and `authority` are the same signing attempt: both relayed with the same contract, order nonce and
 * deadline; or both direct with the same owner nonce (both absent counts: a legacy hash-only lock) and `local`'s
 * expected hash among the hashes `authority` records. A relayed lock and a direct one are never the same attempt.
 */
export function sameSweepAttempt(local: SweepLock, authority: SweepLock): boolean {
  if (local.order !== undefined || authority.order !== undefined) {
    if (local.order === undefined || authority.order === undefined) return false;
    return local.order.relayer.toLowerCase() === authority.order.relayer.toLowerCase()
      && local.order.nonce === authority.order.nonce
      && local.order.deadline === authority.order.deadline;
  }
  if (local.nonce !== authority.nonce || local.expectedHash === undefined) return false;
  const hash = local.expectedHash.toLowerCase();
  return hash === authority.expectedHash?.toLowerCase() || (authority.otherHashes ?? []).some((h) => h.toLowerCase() === hash);
}

/**
 * Merges the authoritative snapshot (`undefined`: none committed yet, or evicted) with this tab's `localStorage` mirror
 * and the legacy tab copy, per key, oldest first. The snapshot is the authority: a key it lacks adopts the mirror's
 * record (never lose a lock); the same attempt, or a resolved mirror record, keeps the snapshot's; an unresolved mirror
 * record for a different attempt replaces a resolved snapshot record (an older build's tab wrote it; it re-blocks until
 * a status check clears it); two unresolved different attempts throw {@link SweepJournalUnavailableError}. Legacy
 * records follow {@link migrateLegacySweepJournal}'s rules.
 */
export function reconcileSweepJournals(
  authority: readonly SweepLock[] | undefined,
  mirror: readonly SweepLock[],
  legacy: readonly SweepLock[],
): SweepLock[] {
  const merged = new Map<string, SweepLock>();
  for (const a of authority ?? []) merged.set(sweepAttemptKey(a.chainId, a.owner), a);
  for (const local of mirror) {
    const key = sweepAttemptKey(local.chainId, local.owner);
    const held = merged.get(key);
    if (held === undefined) merged.set(key, local);
    else if (sameSweepAttempt(local, held)) {
      if (
        isUnresolvedSweepLock(local)
        && isUnresolvedSweepLock(held)
        && held.order === undefined
        && local.order === undefined
        && held.nonce !== undefined
        && held.expectedHash !== undefined
        && local.nonce !== undefined
        && local.otherHashes !== undefined
        && local.otherHashes.length > 0
      ) {
        const heldExpected = held.expectedHash.toLowerCase();
        const heldOther = held.otherHashes ?? [];
        const mergedOther = [...new Set<Hex>([
          ...heldOther.map((h) => h.toLowerCase() as Hex),
          ...(local.expectedHash === undefined ? [] : [local.expectedHash.toLowerCase() as Hex]),
          ...local.otherHashes.map((h) => h.toLowerCase() as Hex),
        ])].filter((h) => h !== heldExpected);
        if (mergedOther.length > MAX_OTHER_HASHES) throw new SweepJournalUnavailableError();
        if (mergedOther.length > heldOther.length) {
          merged.set(key, { ...held, otherHashes: mergedOther });
        }
      }
      continue;
    } else if (!isUnresolvedSweepLock(local)) continue;
    else if (!isUnresolvedSweepLock(held)) merged.set(key, local);
    else throw new SweepJournalUnavailableError();
  }
  for (const old of legacy) {
    const key = sweepAttemptKey(old.chainId, old.owner);
    const held = merged.get(key);
    if (held === undefined) merged.set(key, old);
    else if (!sameStored(held, old) && (isUnresolvedSweepLock(held) || isUnresolvedSweepLock(old))) throw new SweepJournalUnavailableError();
  }
  return [...merged.values()];
}

/**
 * Encodes the journal, oldest first. Over {@link MAX_SWEEP_ATTEMPTS} records or the byte cap, the oldest resolved
 * records are dropped first; an unresolved record is never dropped, and a journal that still does not fit throws
 * {@link SweepJournalUnavailableError}.
 */
export function encodeSweepJournal(records: readonly SweepLock[]): string {
  const list = [...records];
  for (;;) {
    const text = JSON.stringify(list.map(encode));
    if (list.length <= MAX_SWEEP_ATTEMPTS && text.length <= MAX_BYTES && utf8Bytes(text) <= MAX_BYTES) return text;
    const idx = list.findIndex((a) => !isUnresolvedSweepLock(a));
    if (idx < 0) throw new SweepJournalUnavailableError();
    list.splice(idx, 1);
  }
}

// i18n-use: error.sweepAttemptJournal.theSweepAttemptRecordInThisTabIsUnavailableOr error.sweepAttemptJournal.tooManySweepsAreStillPendingInThisTabCheck error.sweepAttemptJournal.storeUnreachable
