import { parseStrictJson } from '@ghostpay/invoice-schema';
import { keccak256, toBytes } from 'viem/utils';
import { decodeGuards, encodeGuards } from './attemptJournalGuards';
import { journalFileSizeLimit, openJournalBackup, sealJournal } from './attemptJournalPortable';
import { UserFacingError } from './errors';
import { enablePaymentGuards, readJournalCopies, updateJournalSnapshot } from './attemptJournalStorage';

export const ATTEMPT_JOURNAL_KEY = 'ghostpay.wallet-attempts.v1';
export const DUPLICATE_ATTEMPT_MESSAGE = 'error.duplicateAttemptJournal.aPreviousWalletAttemptForThisActionAlreadyExistsIn';
export const ATTEMPT_JOURNAL_EVENT = 'ghostpay:wallet-attempts';
/**
 * One exclusive Web Lock serializes every read-modify-write of the durable journal across this browser's tabs
 * (payments, approvals, registry and policy records share one key). Web Locks are not reentrant.
 */
export const ATTEMPT_JOURNAL_LOCK = 'ghostpay:durable-wallet-attempts:v1';
const MAX_ATTEMPTS = 128;
const MAX_BYTES = 100_000;
/**
 * Dismissed payments keep a permanent duplicate guard, bounded separately from active history. Nothing is ever
 * evicted: at either bound, clearing or restoring another payment refuses and its record stays where it was.
 */
export const MAX_DISMISSED_PAYMENTS = 10_000;
const MAX_DISMISSED_BYTES = 5_000_000;
export const MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES = MAX_BYTES + MAX_DISMISSED_BYTES + 3; // Two lists, two brackets and a comma.
export const MAX_ATTEMPT_JOURNAL_FILE_BYTES = journalFileSizeLimit(MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES);
/** Bound on user-linked replacement hashes per record. */
export const MAX_REPLACEMENTS = 8;
/** Longest wait for the cross-tab journal lock before refusing a new wallet request. */
export const LOCK_WAIT_MS = 20_000;
const RECORD_ID = /^[0-9a-f-]{36}$/;
const HASH = /^0x[0-9a-f]{64}$/;
export interface AttemptStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
/** The pre-durable, tab-scoped store (sessionStorage) that is migrated once and then emptied. */
export interface LegacyAttemptStorage extends AttemptStorage {
  removeItem(key: string): void;
}
/** Subset of `navigator.locks`; injectable for tests. The callback's promise holds the lock until it settles. */
export interface AttemptLockManager {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}
export interface JournalAccess {
  /** Explicit store (tests, policy). Omitted: durable `localStorage`, after merging this tab's legacy records into it. */
  readonly storage?: AttemptStorage;
  /** Defaults to `navigator.locks`; missing locks refuse. */
  readonly lockManager?: AttemptLockManager;
  /** Only callers already holding the journal lock. */
  readonly lockHeld?: boolean;
  /**
   * Wait for `navigator.locks` without the {@link LOCK_WAIT_MS} limit. Only for recording a hash the wallet already
   * returned: that write must never be abandoned, however long another tab holds the lock.
   */
  readonly unboundedWait?: boolean;
  /** Legacy store to migrate when `storage` is omitted; defaults to `window.sessionStorage`, `null` skips migration. */
  readonly legacyStorage?: LegacyAttemptStorage | null;
}
export interface AttemptInput {
  readonly key: string;
  readonly chainId: number;
  readonly account: string;
  readonly kind: 'payment' | 'approval' | 'registry' | 'transaction';
  /** {@link attemptTxDigest} of the exact requested call; neither calldata nor amount is stored. */
  readonly txDigest?: string;
}
export interface WalletAttempt extends AttemptInput {
  readonly id: string;
  readonly createdAt: number;
  readonly status: 'unknown' | 'submitted';
  readonly hash?: string;
  /** Account nonce of the transaction observed on the user's RPC for `hash`; set once, never changed. */
  readonly nonce?: number;
  /** User-linked replacement hashes (speed-up or cancel), each verified on an RPC as same sender, nonce and chain. */
  readonly replacements?: readonly string[];
}
function fail(): never { throw new UserFacingError({ key: 'error.duplicateAttemptJournal.theWalletAttemptJournalIsUnavailableOrInvalidNoNew' }); }
// i18n-use: error.duplicateAttemptJournal.combinedOverLimit
function combinedOverLimit(): never { throw new UserFacingError({ key: 'error.duplicateAttemptJournal.combinedOverLimit' }); }

/** keccak256 of canonical JSON `[chainId, from, to, data, value (decimal)]`: identifies the exact call without storing it. */
export function attemptTxDigest(chainId: number, from: string, to: string, data: string, value: bigint): string {
  return keccak256(toBytes(JSON.stringify([chainId, from.toLowerCase(), to.toLowerCase(), data.toLowerCase(), value.toString()])));
}

// Identify browser backing stores at successful capture, not at the time a late wallet result arrives.
// The identity registry itself does not keep settled stores alive.
const browserStores = new WeakSet<AttemptStorage>();

/** Durable journal store shared by this browser's tabs; `undefined` only outside a browser (no journal is kept there). */
export function browserAttemptStorage(): AttemptStorage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const store: unknown = window.localStorage;
    if (store === null || store === undefined) return fail();
    const captured = store as AttemptStorage;
    browserStores.add(captured);
    return captured;
  } catch { return fail(); }
}
function legacyAttemptStorage(): LegacyAttemptStorage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    // Typed non-null, but an embedding or a test can expose none: nothing to migrate then.
    const store: unknown = window.sessionStorage;
    return store === null || store === undefined ? undefined : store as LegacyAttemptStorage;
  } catch { return fail(); }
}

/** `navigator.locks` as an exclusive {@link AttemptLockManager}; refuses (typed) where the Web Locks API is missing. */
export function browserAttemptLocks(bounded = true): AttemptLockManager {
  let found: unknown;
  try { found = typeof navigator === 'undefined' ? undefined : navigator.locks; } catch { found = undefined; }
  const locks = found as LockManager | null | undefined;
  if (locks === undefined || locks === null || typeof locks.request !== 'function') {
    throw new UserFacingError({ key: 'error.duplicateAttemptJournal.locksUnavailable' });
  }
  const manager = locks;
  return {
    request: async <T>(name: string, callback: () => Promise<T>): Promise<T> => {
      // Another tab may hold the lock across a wallet prompt (policy actions). Waiting is safe because nothing has been
      // sent yet, but never indefinitely: refuse with the typed journal error instead (JRNL-L1).
      let signal: AbortSignal | undefined;
      if (bounded) { try { signal = AbortSignal.timeout(LOCK_WAIT_MS); } catch { signal = undefined; } }
      let acquired = false;
      try {
        return await manager.request(
          name,
          signal === undefined ? { mode: 'exclusive' } : { mode: 'exclusive', signal },
          () => {
            acquired = true;
            return callback();
          },
        );
      } catch (e) {
        if (!acquired && signal?.aborted === true) throw new UserFacingError({ key: 'error.duplicateAttemptJournal.theWalletAttemptJournalIsUnavailableOrInvalidNoNew' });
        throw e;
      }
    },
  };
}

// Synchronous operation only. Restored before returning control to the browser.
let lockedStorage: AttemptStorage | undefined;
let stagedStorage: AttemptStorage | undefined;
// Confirmation dismisses a payment from active history only. A second bounded row retains
// its evidence (see attemptJournalGuards) under the same Web Lock and strict IndexedDB transaction.
const dismissedPayments = new WeakMap<AttemptStorage, readonly WalletAttempt[]>();
function requiredStorage(storage?: AttemptStorage): AttemptStorage {
  return storage ?? lockedStorage ?? fail();
}

function validReplacements(v: unknown, hash: unknown): boolean {
  return Array.isArray(v) && v.length > 0 && v.length <= MAX_REPLACEMENTS && v.every((h) => typeof h === 'string' && HASH.test(h) && h !== hash) &&
    new Set(v).size === v.length;
}
const FIELDS = ['id', 'key', 'chainId', 'account', 'kind', 'createdAt', 'status', 'hash', 'txDigest', 'nonce', 'replacements'];
function validAttempt(v: unknown): v is WalletAttempt {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const a = v as Record<string, unknown>;
  if (Object.keys(a).some((key) => !FIELDS.includes(key))) return false;
  return typeof a['id'] === 'string' && RECORD_ID.test(a['id']) && typeof a['key'] === 'string' && HASH.test(a['key']) &&
    Number.isSafeInteger(a['chainId']) && (a['chainId'] as number) > 0 &&
    typeof a['account'] === 'string' && /^0x[0-9a-f]{40}$/.test(a['account']) &&
    typeof a['kind'] === 'string' && ['payment', 'approval', 'registry', 'transaction'].includes(a['kind']) &&
    Number.isSafeInteger(a['createdAt']) && (a['createdAt'] as number) > 0 &&
    ((a['status'] === 'unknown' && a['hash'] === undefined) ||
      (a['status'] === 'submitted' && typeof a['hash'] === 'string' && HASH.test(a['hash']))) &&
    (a['txDigest'] === undefined || (typeof a['txDigest'] === 'string' && HASH.test(a['txDigest']))) &&
    // A nonce is only ever observed for a returned hash; replacements are verified against that nonce.
    (a['nonce'] === undefined || (a['status'] === 'submitted' && Number.isSafeInteger(a['nonce']) && (a['nonce'] as number) >= 0)) &&
    (a['replacements'] === undefined || (a['nonce'] !== undefined && validReplacements(a['replacements'], a['hash'])));
}
function parseRaw(raw: string | null): readonly WalletAttempt[] {
  if (raw === null) return [];
  // A non-conforming Storage can return anything; only a string is a journal (QA-3).
  if (typeof raw !== 'string') return fail();
  if (raw.length > MAX_BYTES || new TextEncoder().encode(raw).byteLength > MAX_BYTES) return fail();
  let data: unknown;
  try { data = parseStrictJson(raw); } catch { return fail(); }
  if (!Array.isArray(data) || data.length > MAX_ATTEMPTS || !data.every(validAttempt) || new Set(data.map((a) => a.id)).size !== data.length) return fail();
  return data;
}
export type AttemptJournalMirrorHealth = 'absent' | 'readable' | 'invalid' | 'unavailable';

/**
 * Inspect only the local mirror, without migration, repair, or disclosure of record data.
 * A readable or absent mirror is not evidence of journal completeness or permission to send.
 */
export function inspectAttemptJournalMirror(storage?: AttemptStorage): AttemptJournalMirrorHealth {
  let raw: string | null;
  try {
    const store = storage ?? browserAttemptStorage();
    if (store === undefined) return 'unavailable';
    raw = store.getItem(ATTEMPT_JOURNAL_KEY);
  } catch {
    return 'unavailable';
  }
  if (raw === null) return 'absent';
  try {
    parseRaw(raw);
    return 'readable';
  } catch {
    return 'invalid';
  }
}

function readStore(store: AttemptStorage): readonly WalletAttempt[] {
  let raw: string | null;
  try { raw = store.getItem(ATTEMPT_JOURNAL_KEY); } catch { return fail(); }
  return parseRaw(raw);
}
const sameAction = (a: WalletAttempt, b: WalletAttempt): boolean =>
  a.key === b.key && a.chainId === b.chainId && a.account === b.account && a.kind === b.kind && a.createdAt === b.createdAt;
/**
 * Merges records by id, retaining known call evidence independently of submission status.
 * A returned hash is never dropped; conflicting known digests, hashes or identities refuse.
 */
function mergeRecords(
  existing: readonly WalletAttempt[], incoming: readonly WalletAttempt[], maxAttempts = MAX_ATTEMPTS,
): readonly WalletAttempt[] {
  const merged = [...existing];
  // Indexed by id: dismissed guards make these lists thousands long.
  const positions = new Map(merged.map((a, i) => [a.id, i]));
  for (const record of incoming) {
    const index = positions.get(record.id) ?? -1;
    const current = index < 0 ? undefined : merged[index];
    if (current === undefined) { positions.set(record.id, merged.length); merged.push(record); continue; }
    if (JSON.stringify(current) === JSON.stringify(record)) continue;
    if (!sameAction(current, record) || (current.txDigest !== undefined && record.txDigest !== undefined && current.txDigest !== record.txDigest)) return fail();
    const txDigest = current.txDigest ?? record.txDigest;
    const digestFields = txDigest === undefined ? {} : { txDigest };
    if (record.status === 'unknown') {
      if (current.txDigest === undefined && txDigest !== undefined) merged[index] = { ...current, ...digestFields };
      continue;
    }
    if (current.status === 'submitted' && record.status === 'submitted' && current.hash === record.hash) {
      // Same submission seen by two stores: keep the union of what each observed. A different nonce is a conflict.
      if (current.nonce !== undefined && record.nonce !== undefined && current.nonce !== record.nonce) return fail();
      const nonce = current.nonce ?? record.nonce;
      const replacements = [...new Set([...(current.replacements ?? []), ...(record.replacements ?? [])])];
      const combined: WalletAttempt = {
        ...current,
        ...digestFields,
        ...(nonce === undefined ? {} : { nonce }),
        ...(replacements.length === 0 ? {} : { replacements }),
      };
      if (!validAttempt(combined)) return fail();
      merged[index] = combined;
      continue;
    }
    if (current.status === 'unknown' && record.status === 'submitted') {
      merged[index] = record.txDigest === undefined && txDigest !== undefined ? { ...record, ...digestFields } : record;
      continue;
    }
    return fail();
  }
  if (merged.length > maxAttempts) return combinedOverLimit();
  return merged;
}
interface ReturnedAttempt {
  readonly record: WalletAttempt;
  readonly retryAccess: JournalAccess;
  inFlight: Promise<void> | undefined;
}
// The stable backing store owns this fallback, never an ephemeral IndexedDB staging store or a route component.
// No expiry or lock cleanup: a returned hash remains evidence even after its originating view loses authority.
const returnedAttempts = new WeakMap<AttemptStorage, Map<string, ReturnedAttempt>>();
// Retain only browser stores with outstanding evidence. The last committed entry removes its store;
// this also keeps unsaved evidence reachable while the browser's storage accessor is unavailable.
const pendingBrowserStores = new Set<AttemptStorage>();

function trackBrowserOutcome(storage: AttemptStorage): void {
  if (!browserStores.has(storage)) {
    // An explicit store may be the actual browser store; recognize it only by a successful identity check.
    try { browserAttemptStorage(); } catch { /* Never classify an arbitrary explicit store as browser storage. */ }
  }
  if (browserStores.has(storage)) pendingBrowserStores.add(storage);
}
function notifyAttempts(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(ATTEMPT_JOURNAL_EVENT));
}
// Closing the tab loses an unsaved returned hash. Ask before unload on every route, without revealing which account
// or transaction it belongs to: the browser shows only its generic leave-page prompt.
let unloadGuarded = false;
function guardUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = true;
}
function syncUnloadGuard(): void {
  if (typeof window === 'undefined') return;
  const pending = pendingBrowserStores.size > 0;
  if (pending === unloadGuarded) return;
  // Best effort: an embedding without event targets loses only the prompt, never the retained hash or its write.
  try {
    if (pending) window.addEventListener('beforeunload', guardUnload);
    else window.removeEventListener('beforeunload', guardUnload);
    unloadGuarded = pending;
  } catch { /* The in-page unsaved notice still states the open-tab limitation. */ }
}
// This fallback is for retained evidence only, never for durable reads, admission, or writes.
// If the accessor fails and identity is ambiguous, refuse rather than mixing stores.
function retainedBrowserStore(): AttemptStorage | undefined {
  try { return browserAttemptStorage(); }
  catch (error) {
    const [retained] = pendingBrowserStores;
    if (pendingBrowserStores.size === 1 && retained !== undefined) return retained;
    throw error;
  }
}

/** Hashes awaiting a complete durable write; usable for owner-scoped recovery even when the durable read fails. */
export function readReturnedAttempts(storage?: AttemptStorage): readonly WalletAttempt[] {
  const store = storage ?? retainedBrowserStore();
  return store === undefined ? [] : [...(returnedAttempts.get(store)?.values() ?? [])].map((entry) => entry.record);
}
function persistReturnedAttempt(storage: AttemptStorage, key: string, entry: ReturnedAttempt, access: JournalAccess): Promise<void> {
  if (entry.inFlight !== undefined) return entry.inFlight;
  // Publish the in-flight promise before invoking a lock manager or notifying subscribers, including reentrant ones.
  const pending = Promise.resolve().then(async () => {
    let committed = false;
    await withAttemptJournal((store) => {
      // Staging may defer optional same-hash enrichment to preserve another
      // outstanding hash's reservation. Never acknowledge that entry as saved
      // unless all its evidence can be included, even if its digest now matches.
      if (store === stagedStorage) {
        const records = readStore(store);
        const previous = records.find((record) => record.id === entry.record.id);
        if (previous?.status === 'submitted' && previous.hash === entry.record.hash) {
          const merged = mergeRecords(records, [entry.record]);
          if (JSON.stringify(records) !== JSON.stringify(merged)) {
            assertCompletionCapacity(merged);
            write(merged, store);
          }
        }
      }
      finishAttempt(entry.record, entry.record.hash!, store);
    }, { ...access, unboundedWait: true }, () => { committed = true; });
    if (!committed) return fail();
    const entries = returnedAttempts.get(storage);
    if (entries?.get(key) === entry) entries.delete(key);
    if (entries?.size === 0) pendingBrowserStores.delete(storage);
    syncUnloadGuard();
    notifyAttempts();
  }).finally(() => { entry.inFlight = undefined; });
  entry.inFlight = pending;
  return pending;
}
/**
 * Retain a returned outcome before attempting persistence. Resolve only after the entire lock/IndexedDB/mirror write,
 * not after a staging-store mutation. The wallet caller may stop waiting while this promise continues recording.
 */
export function finishReturnedAttempt(
  attempt: WalletAttempt, hash: string, access: JournalAccess = {}, storage = access.storage ?? browserAttemptStorage(),
): Promise<void> {
  if (storage === undefined || typeof hash !== 'string') return Promise.reject(new UserFacingError({ key: 'error.duplicateAttemptJournal.theWalletAttemptJournalIsUnavailableOrInvalidNoNew' }));
  const record: WalletAttempt = Object.freeze({ ...attempt, status: 'submitted', hash: hash.toLowerCase() });
  if (!validAttempt(record)) return Promise.reject(new UserFacingError({ key: 'error.duplicateAttemptJournal.theWalletAttemptJournalIsUnavailableOrInvalidNoNew' }));
  const entries = returnedAttempts.get(storage) ?? new Map<string, ReturnedAttempt>();
  returnedAttempts.set(storage, entries);
  // Preserve conflicting outcomes as well: merging them must refuse rather than silently overwrite either hash.
  const key = JSON.stringify([record.id, record.hash, record.key, record.chainId, record.account, record.kind, record.createdAt, record.txDigest]);
  const entry = entries.get(key) ?? {
    record,
    // A later retry is outside the caller's original lock, even if its initial write was already inside that lock.
    retryAccess: Object.freeze({ ...access, lockHeld: false, unboundedWait: true }),
    inFlight: undefined,
  };
  entries.set(key, entry);
  trackBrowserOutcome(storage);
  syncUnloadGuard();
  const pending = persistReturnedAttempt(storage, key, entry, access);
  notifyAttempts();
  return pending;
}
/** Retry existing returned outcomes through the same cross-tab merge path; never sends a wallet or RPC request. */
export async function retryReturnedAttempts(storage?: AttemptStorage): Promise<void> {
  const store = storage ?? browserAttemptStorage();
  if (store === undefined) return;
  // Settle every write before reporting: an early rejection would end the caller's retry while others still run.
  const results = await Promise.allSettled([...(returnedAttempts.get(store)?.entries() ?? [])].map(([key, entry]) =>
    persistReturnedAttempt(store, key, entry, entry.retryAccess)));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed !== undefined) throw failed.reason;
}

/**
 * Locked browser reads include dismissed payments. Synchronous UI reads see only active history,
 * this tab's legacy records and retained outcomes. Use {@link withAttemptJournal} for admission.
 */
export function readAttempts(storage?: AttemptStorage): readonly WalletAttempt[] {
  if (storage !== undefined) {
    const active = activeRecords(storage);
    const dismissed = dismissedPayments.get(storage);
    return dismissed?.length ? mergeRecords(active, dismissed, MAX_ATTEMPTS + MAX_DISMISSED_PAYMENTS) : active;
  }
  const store = browserAttemptStorage() ?? fail();
  const durable = readStore(store);
  const legacy = legacyAttemptStorage();
  return mergeRecords(legacy === undefined ? durable : mergeRecords(durable, readStore(legacy)), readReturnedAttempts(store));
}

function activeRecords(storage: AttemptStorage): readonly WalletAttempt[] {
  return mergeRecords(readStore(storage), readReturnedAttempts(storage));
}

/** Reads the compact row and the original array of full records, which the next write replaces. */
function parseDismissed(raw: unknown): readonly WalletAttempt[] {
  if (raw === undefined) return [];
  if (typeof raw !== 'string') return fail();
  if (raw.length > MAX_DISMISSED_BYTES || new TextEncoder().encode(raw).byteLength > MAX_DISMISSED_BYTES) return fail();
  let data: unknown;
  try { data = parseStrictJson(raw); } catch { return fail(); }
  if (Array.isArray(data)) {
    const records = parseRaw(raw); // The original row keeps its original bounds.
    if (records.some((record) => record.kind !== 'payment')) return fail();
    return records;
  }
  const records = decodeGuards(data);
  if (records === undefined || records.length > MAX_DISMISSED_PAYMENTS || !records.every(validAttempt) ||
    new Set(records.map((a) => a.id)).size !== records.length) return fail();
  return records;
}

// Late hashes belong to their reserved slot even if the active list has filled since dismissal.
// Admission, diagnostics and recovery must agree on which row needs space for each outcome.
function partitionReturned(
  active: readonly WalletAttempt[], dismissed: readonly WalletAttempt[], returned: readonly WalletAttempt[],
): { dismissed: readonly WalletAttempt[]; retained: readonly WalletAttempt[] } {
  const late = returned.filter((a) => dismissed.some((d) => d.id === a.id) && !active.some((d) => d.id === a.id));
  if (late.length === 0) return { dismissed, retained: returned };
  const updated = mergeRecords(dismissed, late, MAX_ATTEMPTS + MAX_DISMISSED_PAYMENTS);
  assertGuardCapacity(updated);
  return { dismissed: updated, retained: returned.filter((a) => !late.includes(a)) };
}

function retainPayments(previous: readonly WalletAttempt[], removed: readonly WalletAttempt[]): readonly WalletAttempt[] {
  const next = mergeRecords(previous, removed.filter((a) => a.kind === 'payment'), Number.POSITIVE_INFINITY);
  assertGuardCapacity(next);
  return next;
}

function storedRaw(storage: AttemptStorage): string | null {
  try { return storage.getItem(ATTEMPT_JOURNAL_KEY); } catch { return fail(); }
}

function writeRaw(text: string, storage: AttemptStorage): void {
  try {
    storage.setItem(ATTEMPT_JOURNAL_KEY, text);
    if (storedRaw(storage) !== text) return fail();
  } catch { return fail(); }
  if (storage !== stagedStorage && typeof window !== 'undefined') window.dispatchEvent(new Event(ATTEMPT_JOURNAL_EVENT));
}

function write(records: readonly WalletAttempt[], storage: AttemptStorage): void {
  const text = JSON.stringify(records);
  if (records.length > MAX_ATTEMPTS || text.length > MAX_BYTES) return fail();
  writeRaw(text, storage);
}

function runOperation<T>(operation: (storage: AttemptStorage) => T, storage: AttemptStorage): T {
  const previous = lockedStorage;
  lockedStorage = storage;
  try { return operation(storage); }
  finally { lockedStorage = previous; }
}

/**
 * Prioritize actual returned hashes and the durable/legacy union over optional
 * new call evidence on an already recorded submission. Deferred enrichment
 * stays in returnedAttempts; its own persistence still refuses until it fits.
 * Validate the complete union first so deferral cannot hide evidence conflicts.
 */
function mergeRetainedRecords(
  durable: readonly WalletAttempt[], retained: readonly WalletAttempt[],
): readonly WalletAttempt[] {
  const combined = mergeRecords(durable, retained);
  if (completionCapacityFits(combined)) return combined;
  const optional = retained.filter((record) => durable.some((previous) =>
    previous.id === record.id && previous.status === 'submitted' && record.status === 'submitted'
    && previous.hash === record.hash && previous.txDigest === undefined && record.txDigest !== undefined));
  if (optional.length === 0) return combined;
  let merged = mergeRecords(durable, retained.filter((record) => !optional.includes(record)));
  for (const record of optional) {
    const enriched = mergeRecords(merged, [record]);
    if (completionCapacityFits(enriched)) merged = enriched;
  }
  return merged;
}

// A lagging process may expose an older subset. Never overwrite a new or conflicting record.
function assertMirrorSubset(snapshot: string, mirror: string | null): void {
  if (mirror === null || mirror === snapshot) return;
  if (JSON.stringify(mergeRecords(parseRaw(snapshot), parseRaw(mirror))) !== snapshot) return fail();
}

async function updateBrowserJournal<T>(
  operation: (storage: AttemptStorage) => T, storage: AttemptStorage, legacy: LegacyAttemptStorage | undefined,
  confirmedClearKey?: string, strictMigration = false,
): Promise<{ readonly result: T; readonly mirror: () => void }> {
  const local = storedRaw(storage);
  const old = legacy === undefined ? null : storedRaw(legacy);
  const mirror = parseRaw(local); // Malformed or unreadable browser storage still prevents a send.
  // A confirmed exact record can free one slot in a validated union, including
  // after a restart loses the retained map. Individual stores and the final
  // snapshot keep their existing limits; ordinary reads and admission never use this allowance.
  const exactClear = confirmedClearKey !== undefined && RECORD_ID.test(confirmedClearKey);
  const maxCombinedAttempts = exactClear ? MAX_ATTEMPTS + 1 : MAX_ATTEMPTS;
  let updated: Awaited<ReturnType<typeof updateJournalSnapshot<T>>>;
  try {
    updated = await updateJournalSnapshot((saved, archived) => {
      let guards = parseDismissed(archived);
      if (saved !== undefined && typeof saved !== 'string') return fail();
      const snapshot = saved === undefined ? [] : parseRaw(saved);
      const legacyRecords = parseRaw(old);
      const returned = readReturnedAttempts(storage);
      let activeMirror = mirror;
      if (saved !== undefined && !strictMigration && confirmedClearKey === undefined && guards.length && returned.length) {
        // Another tab can dismiss a pending payment and refill its active slot before this
        // tab sees the mirror update. Merge that stale copy into the reserved guard before
        // counting active IDs. A conflicting copy must abort, even if the hash would fit.
        const lateIds = new Set(returned.map((a) => a.id));
        for (const a of [...snapshot, ...legacyRecords]) lateIds.delete(a.id);
        const stale = mirror.filter((a) => lateIds.has(a.id) && guards.some((g) => g.id === a.id));
        if (stale.length > 0) {
          guards = mergeRecords(guards, stale, MAX_DISMISSED_PAYMENTS);
          activeMirror = mirror.filter((a) => !stale.includes(a));
        }
      }
      // Union, never replacement: a record only this browser's localStorage mirror holds (written by an older build or
      // committed before this snapshot existed) still blocks its action and keeps its hash (QA-4). A record cleared in
      // another process within the mirror's propagation delay can reappear; that only blocks a send until cleared again.
      const committed = saved === undefined ? mirror : mergeRecords(snapshot, activeMirror, maxCombinedAttempts);
      const durable = mergeRecords(committed, legacyRecords, maxCombinedAttempts);
      const partition = partitionReturned(durable, guards, returned);
      let dismissed = partition.dismissed;
      const retained = partition.retained;
      // A preflight migration may not defer evidence or commit a stale legacy snapshot.
      if (strictMigration && (legacy === undefined || old === null || storedRaw(legacy) !== old || storedRaw(storage) !== local)) return fail();
      let remaining = durable;
      if (confirmedClearKey !== undefined) {
        // Validate the full union before filtering: a clear must not hide conflicting evidence.
        const combined = mergeRecords(durable, retained, maxCombinedAttempts);
        if (returned.some((a) => a.id === confirmedClearKey || a.key === confirmedClearKey)) {
          throw new UserFacingError({ key: 'error.duplicateAttemptJournal.returnedHashStillSaving' });
        }
        if (combined.length > MAX_ATTEMPTS && !durable.some((a) => a.id === confirmedClearKey)) return fail();
        // Free space for returned evidence before creating the bounded staging snapshot.
        dismissed = retainPayments(dismissed, durable.filter((a) => a.id === confirmedClearKey || a.key === confirmedClearKey));
        remaining = durable.filter((a) => exactClear
          ? a.id !== confirmedClearKey
          : a.id !== confirmedClearKey && a.key !== confirmedClearKey);
      }
      let raw = JSON.stringify(strictMigration ? mergeRecords(remaining, retained) : mergeRetainedRecords(remaining, retained));
      // Check the actual staging copy after any authorized exact-ID recovery and optional digest deferral.
      // Validated records serialize to ASCII. Preserve all original stores if the union still cannot fit.
      if (raw.length > MAX_BYTES) return combinedOverLimit();
      const staged: AttemptStorage = {
        getItem: () => raw,
        setItem: (_key, value) => { raw = value; },
      };
      dismissedPayments.set(staged, dismissed);
      stagedStorage = staged;
      try {
        const result = runOperation(operation, staged);
        const active = parseRaw(raw);
        dismissed = dismissedPayments.get(staged) ?? fail();
        // Late responses and stale mirrors can restore a dismissed ID. Merge its strongest evidence
        // into active history or abort on any conflicting identity, digest, nonce or first hash.
        if (dismissed.length > 0) {
          const ids = new Set(active.map((a) => a.id));
          const restored = dismissed.filter((a) => ids.has(a.id));
          if (restored.length > 0) {
            raw = JSON.stringify(mergeRecords(active, restored));
            parseRaw(raw);
            dismissed = dismissed.filter((a) => !ids.has(a.id));
          }
          assertGuardCapacity(dismissed);
        }
        return { result, snapshot: raw, ...(archived === undefined && !dismissed.length ? {} : { dismissed: encodeGuards(dismissed) }) };
      } finally {
        dismissedPayments.delete(staged);
        stagedStorage = undefined;
      }
    });
  } catch (error) {
    if (error instanceof UserFacingError) throw error;
    return fail();
  }
  return {
    result: updated.result,
    mirror: () => {
      // An older tab or a synchronous journal-event listener may change the raw evidence while IDB commits.
      // Keep both sources on a mismatch; a later locked reconciliation can merge them without losing records.
      const latest = storedRaw(storage);
      if (legacy !== undefined && old !== null && (latest !== local || storedRaw(legacy) !== old)) return fail();
      if (latest !== local) assertMirrorSubset(updated.snapshot, latest);
      if ((local ?? '[]') !== updated.snapshot) {
        writeRaw(updated.snapshot, storage);
        assertMirrorSubset(updated.snapshot, storedRaw(storage));
      }
      if (legacy !== undefined && old !== null) {
        try {
          if ((storedRaw(storage) ?? '[]') !== updated.snapshot || storedRaw(legacy) !== old) return fail();
          legacy.removeItem(ATTEMPT_JOURNAL_KEY);
          if (storedRaw(legacy) !== null) return fail();
        } catch { return fail(); }
      }
    },
  };
}

/** Run a synchronous mutation under the Web Lock; invoke the optional callback immediately after committing. */
export async function withAttemptJournal<T>(
  operation: (storage: AttemptStorage) => T, access: JournalAccess = {}, committed?: (result: T) => void,
): Promise<T> {
  return mutateAttemptJournal(operation, access, committed);
}

async function mutateAttemptJournal<T>(
  operation: (storage: AttemptStorage) => T, access: JournalAccess, committed?: (result: T) => void,
  options: { readonly confirmedClearKey?: string; readonly importing?: boolean } = {},
): Promise<T> {
  const { confirmedClearKey, importing } = options;
  const run = async (): Promise<T> => {
    if (access.storage !== undefined) {
      const result = runOperation(operation, access.storage);
      committed?.(result);
      return result;
    }
    const storage = browserAttemptStorage() ?? fail();
    const legacy = access.legacyStorage === undefined ? legacyAttemptStorage() : access.legacyStorage ?? undefined;
    if (confirmedClearKey !== undefined || importing === true) {
      try { await enablePaymentGuards(); } catch { return fail(); }
    }
    if (confirmedClearKey !== undefined && (RECORD_ID.test(confirmedClearKey) || readReturnedAttempts(storage).length > 0)) {
      // Separate migration may reject the over-capacity union before a clear can free space.
      // Commit exact-ID recovery and migration together even with a cold retained map.
      // Existing retained-outcome clearing keeps its semantics; ordinary key-wide clearing stays on the strict path.
      const { result, mirror } = await updateBrowserJournal(operation, storage, legacy, confirmedClearKey);
      mirror();
      committed?.(result);
      return result;
    }
    if (legacy !== undefined && storedRaw(legacy) !== null) {
      // Commit and remove legacy data even if the new operation then sees and refuses a duplicate.
      const migrated = await updateBrowserJournal(() => undefined, storage, legacy);
      migrated.mirror();
    }
    const { result, mirror } = await updateBrowserJournal(operation, storage, undefined);
    mirror();
    committed?.(result);
    return result;
  };
  return access.lockHeld === true ? run() : (access.lockManager ?? browserAttemptLocks(access.unboundedWait !== true)).request(ATTEMPT_JOURNAL_LOCK, run);
}

/** Reconcile this tab with the committed journal and migrate any session-scoped records. */
export async function migrateBrowserAttempts(): Promise<void> {
  if (readAttempts().length === 0 && typeof indexedDB === 'undefined') return;
  await withAttemptJournal((store) => {
    // On a fresh page make dismissed evidence available again to the account-scoped status UI.
    // When active history is full, leave it in guarded recovery storage instead of evicting anything.
    const dismissed = dismissedPayments.get(store);
    if (!dismissed?.length) return;
    const all = readAttempts(store);
    if (all.length < MAX_ATTEMPTS && completionCapacityFits(all)) write(all, store);
  });
}

/**
 * Budget the ordinary v1 completion shape for every outstanding hash before admission or optional metadata growth.
 * Never persist placeholder hashes or change reader limits. Explicit clearing and older writers can still consume
 * headroom; returned-hash retention and retry remain necessary. Do not apply this guard to actual hash persistence.
 */
function completionCapacityFits(records: readonly WalletAttempt[]): boolean {
  return JSON.stringify(records.map(completedShape)).length <= MAX_BYTES;
}

function completedShape(record: WalletAttempt): WalletAttempt {
  return record.status === 'unknown' ? { ...record, status: 'submitted', hash: `0x${'0'.repeat(64)}` } : record;
}

/** The same budget for dismissed guards, against their own bounds and stored form. */
function assertGuardCapacity(records: readonly WalletAttempt[]): void {
  if (records.length > MAX_DISMISSED_PAYMENTS || encodeGuards(records.map(completedShape)).length > MAX_DISMISSED_BYTES) {
    throw new UserFacingError({ key: 'error.duplicateAttemptJournal.dismissedPaymentsFull' });
  }
}

function assertCompletionCapacity(records: readonly WalletAttempt[]): void {
  if (!completionCapacityFits(records)) {
    throw new UserFacingError({ key: 'error.duplicateAttemptJournal.theWalletAttemptJournalReachedItsSafetyLimitReviewAnd' });
  }
}

function prepareAdmission(input: AttemptInput, records: readonly WalletAttempt[], newId: () => string): WalletAttempt {
  if (records.some((a) => a.key === input.key)) throw new UserFacingError({ key: DUPLICATE_ATTEMPT_MESSAGE });
  if (records.length >= MAX_ATTEMPTS) throw new UserFacingError({ key: 'error.duplicateAttemptJournal.theWalletAttemptJournalReachedItsSafetyLimitReviewAnd' });
  const attempt: WalletAttempt = { ...input, id: newId(), account: input.account.toLowerCase(), createdAt: Date.now(), status: 'unknown' };
  if (!validAttempt(attempt)) return fail();
  assertCompletionCapacity([...records, attempt]);
  return attempt;
}

/**
 * Refuse already-unsafe admission against the visible records without writing or allocating an attempt identity.
 * The fixed UUID has the same serialized length as a real UUID. This is a negative-only preflight, not a reservation:
 * the committed IndexedDB snapshot and concurrent changes must still be checked by beginAttempt under the journal lock.
 */
export function assertAttemptAdmission(input: AttemptInput, storage?: AttemptStorage): void {
  prepareAdmission(input, readAttempts(storage), () => '00000000-0000-4000-8000-000000000000');
}

/** Inside the browser journal lock, budget the future payment without reserving an attempt.
 * Dismissed guards block repeats but occupy no active slots. The calldata digest has fixed width,
 * even though its value is unknown until the permit is signed. Neither placeholder is stored.
 */
export function assertPermitPaymentAdmission(input: Pick<AttemptInput, 'key' | 'chainId' | 'account'>, storage: AttemptStorage): void {
  const dismissed = dismissedPayments.get(storage) ?? fail();
  if (dismissed.some((record) => record.key === input.key)) throw new UserFacingError({ key: DUPLICATE_ATTEMPT_MESSAGE });
  prepareAdmission({ ...input, kind: 'payment', txDigest: `0x${'0'.repeat(64)}` }, activeRecords(storage), () => '00000000-0000-4000-8000-000000000000');
}

/**
 * Negative-only admission with one narrow exception: migrate a valid legacy-only browser duplicate before
 * refusing it, since closing its tab would otherwise discard the evidence. Explicit stores, already-visible
 * durable duplicates and unsafe journals remain read-only. Never reserve an attempt or invoke the provider here.
 * A normal eligible admission stays synchronous; only legacy migration waits for the caller's journal lock.
 */
export function preflightAttemptAdmission(input: AttemptInput, access: JournalAccess): Promise<never> | undefined {
  if (access.storage !== undefined) {
    assertAttemptAdmission(input, access.storage);
    return undefined;
  }
  const storage = browserAttemptStorage() ?? fail();
  const legacy = access.legacyStorage === undefined ? legacyAttemptStorage() : access.legacyStorage ?? undefined;
  const needsMigration = (): boolean => {
    const local = readStore(storage);
    const old = legacy === undefined ? [] : readStore(legacy);
    const retained = readReturnedAttempts(storage);
    const visible = mergeRecords(mergeRecords(local, old), retained);
    if (JSON.stringify(visible).length > MAX_BYTES) return combinedOverLimit();
    const matching = (record: WalletAttempt): boolean => record.key === input.key;
    if (!old.some(matching) || local.some(matching) || retained.some(matching)) {
      prepareAdmission(input, visible, () => '00000000-0000-4000-8000-000000000000');
      return false;
    }
    // Refuse an oversized or conflicting visible union before acquiring a lock or writing anything.
    parseRaw(JSON.stringify(visible));
    return true;
  };
  if (!needsMigration()) return undefined;
  let settled = false;
  let migrated = false;
  const run = async (): Promise<void> => {
    // Recheck under the caller's lock. Even if the evidence disappeared while waiting, never authorize this call.
    if (settled || !needsMigration()) return fail();
    const committed = await updateBrowserJournal(() => undefined, storage, legacy, undefined, true);
    committed.mirror();
    migrated = true;
  };
  const pending = access.lockHeld === true ? run() : (access.lockManager ?? browserAttemptLocks()).request(ATTEMPT_JOURNAL_LOCK, run);
  return pending.then(() => {
    if (!migrated) return fail();
    throw new UserFacingError({ key: DUPLICATE_ATTEMPT_MESSAGE });
  }).finally(() => { settled = true; });
}

/** No expiry or automatic eviction: a wallet may have broadcast even when its response was lost. */
export function beginAttempt(input: AttemptInput, storage?: AttemptStorage): WalletAttempt {
  const store = requiredStorage(storage);
  const records = activeRecords(store);
  if (dismissedPayments.get(store)?.some((a) => a.key === input.key)) throw new UserFacingError({ key: DUPLICATE_ATTEMPT_MESSAGE });
  const attempt = prepareAdmission(input, records, () => crypto.randomUUID());
  write([...records, attempt], store);
  return attempt;
}
/** Called immediately on the returned hash, even when the initiating page/session has changed. */
export function finishAttempt(attempt: WalletAttempt, hash: string, storage?: AttemptStorage): void {
  const store = requiredStorage(storage);
  if (typeof hash !== 'string') return fail();
  const next = { ...attempt, status: 'submitted' as const, hash: hash.toLowerCase() };
  if (!validAttempt(next)) return fail();
  // An in-memory outcome is evidence, not proof of a successful write to this persistent/staged store.
  const records = readStore(store);
  const previous = records.find((a) => a.id === attempt.id);
  if (previous !== undefined) {
    // A returned wallet hash must never overwrite the hash of a recorded submission.
    // Refuse an id collision with another action rather than silently replacing it.
    if (!sameAction(previous, attempt) || (previous.txDigest !== undefined && next.txDigest !== undefined && previous.txDigest !== next.txDigest)) return fail();
    if (previous.status === 'submitted') {
      if (previous.hash !== next.hash) return fail();
      // The hash is already durable: enrich only missing call evidence, without
      // replacing observed metadata or consuming another pending hash's reservation.
      if (previous.txDigest !== undefined || next.txDigest === undefined) return;
      const enriched = { ...previous, txDigest: next.txDigest };
      if (!validAttempt(enriched)) return fail();
      const updated = records.map((a) => a === previous ? enriched : a);
      assertCompletionCapacity(updated);
      write(updated, store);
      return;
    }
  }
  if (previous === undefined) {
    const dismissed = dismissedPayments.get(store);
    if (dismissed?.some((a) => a.id === attempt.id)) {
      dismissedPayments.set(store, mergeRecords(dismissed, [next], Number.POSITIVE_INFINITY));
      return;
    }
  }
  // An explicit clear may remove the original record while the wallet request is
  // still pending. In that case preserve its late hash alongside any replacement.
  // The original record may contain call evidence absent from the completing caller.
  const completed = previous?.txDigest !== undefined && next.txDigest === undefined
    ? { ...next, txDigest: previous.txDigest }
    : next;
  if (!validAttempt(completed)) return fail();
  write([...records.filter((a) => a.id !== attempt.id), completed], store);
}
/** Clearing is only bookkeeping; it cannot cancel or roll back a wallet request or transaction. */
export function clearAttempt(key: string, confirmed: boolean, storage?: AttemptStorage): void {
  if (!confirmed) throw new UserFacingError({ key: 'error.duplicateAttemptJournal.explicitConfirmationIsRequiredToClearAWalletAttempt' });
  const store = requiredStorage(storage);
  // A returned hash still awaiting its durable write lives only in memory, keyed by the stable store; every later read and
  // write merges it back. Clearing it would report success and then restore the record, so refuse until it is saved.
  const stable = store === stagedStorage ? browserAttemptStorage() : store;
  if (stable !== undefined && readReturnedAttempts(stable).some((a) => a.id === key || a.key === key)) {
    throw new UserFacingError({ key: 'error.duplicateAttemptJournal.returnedHashStillSaving' });
  }
  const records = activeRecords(store);
  const removed = records.filter((a) => a.id === key || a.key === key);
  const dismissed = dismissedPayments.get(store);
  if (dismissed !== undefined) dismissedPayments.set(store, retainPayments(dismissed, removed));
  else if (typeof Storage !== 'undefined' && store instanceof Storage && removed.some((a) => a.kind === 'payment')) return fail();
  write(records.filter((a) => a.id !== key && a.key !== key), store);
}
/**
 * Removes the `unknown` record of an attempt whose wallet request was never started (its final authority check failed
 * after the record was committed). Only that exact record, only while it is still `unknown`; anything else is kept.
 */
export function removeUnsentAttempt(attempt: WalletAttempt, storage?: AttemptStorage): void {
  const store = requiredStorage(storage);
  const records = activeRecords(store);
  const current = records.find((a) => a.id === attempt.id);
  if (current === undefined || current.status !== 'unknown' || !sameAction(current, attempt)) return;
  write(records.filter((a) => a !== current), store);
}
/** {@link clearAttempt} on the durable store, inside the journal lock. */
export function clearAttemptLocked(key: string, confirmed: boolean, access?: JournalAccess): Promise<void> {
  if (!confirmed) return Promise.reject(new UserFacingError({ key: 'error.duplicateAttemptJournal.explicitConfirmationIsRequiredToClearAWalletAttempt' }));
  return mutateAttemptJournal((store) => { clearAttempt(key, true, store); }, access ?? {}, undefined, { confirmedClearKey: key });
}
/**
 * Saves the account nonce observed on an RPC for a returned hash. Set once: a different nonce for the same hash refuses.
 * A hash with no remaining record is ignored. Dismissed payments retain their evidence.
 */
function recordNonce(hash: string, nonce: number, matches: (attempt: WalletAttempt) => boolean, storage: AttemptStorage): void {
  const store = requiredStorage(storage);
  if (typeof hash !== 'string' || !Number.isSafeInteger(nonce) || nonce < 0) return fail();
  const normalized = hash.toLowerCase();
  const active = activeRecords(store);
  const dismissed = dismissedPayments.get(store) ?? [];
  // A payment can be dismissed while the wallet or RPC is answering. Resolve one
  // identity across both lists, including any stale copy of that same ID.
  const records = dismissed.length ? mergeRecords(active, dismissed, MAX_ATTEMPTS + MAX_DISMISSED_PAYMENTS) : active;
  const matching = records.filter((a) => a.hash === normalized && matches(a));
  const [target] = matching;
  if (target === undefined) return;
  if (matching.length !== 1) return fail();
  if (target.nonce === nonce) return;
  if (target.nonce !== undefined) return fail();
  const updated = { ...target, nonce };
  const replace = (a: WalletAttempt): WalletAttempt => a.id === updated.id ? updated : a;
  if (!active.some((a) => a.id === updated.id)) {
    // Preserve dismissal and the reserved space for every other late wallet hash.
    if (!validAttempt(updated)) return fail();
    const guards = dismissed.map(replace);
    assertGuardCapacity(guards);
    dismissedPayments.set(store, guards);
    return;
  }
  const next = active.map(replace);
  if (!next.every(validAttempt)) return fail();
  assertCompletionCapacity(next);
  write(next, store);
}
export function recordAttemptNonce(
  hash: string,
  nonce: number,
  identity: Pick<WalletAttempt, 'chainId' | 'account' | 'key' | 'txDigest'>,
  access?: JournalAccess,
): Promise<void> {
  return withAttemptJournal((store) => {
    recordNonce(hash, nonce, (a) => a.chainId === identity.chainId && a.account === identity.account &&
      a.key === identity.key && a.txDigest === identity.txDigest, store);
  }, access);
}
// A new nonce or additional links may arrive in another tab. They must still describe
// the exact action and transaction the user selected, before lookup and under the lock.
export function sameReplacementTarget(current: WalletAttempt, reviewed: WalletAttempt): boolean {
  return current.id === reviewed.id && sameAction(current, reviewed) && current.hash === reviewed.hash &&
    current.txDigest === reviewed.txDigest && (reviewed.nonce === undefined || current.nonce === reviewed.nonce);
}

/**
 * Appends an already verified replacement hash to a submitted record whose nonce is `nonce` (saving that nonce if it was
 * not yet recorded). Refuses a cleared, unsubmitted or changed record, a different nonce, a duplicate and the bound.
 */
export function addReplacement(
  id: string, originalHash: string, nonce: number, replacement: string, storage?: AttemptStorage, reviewed?: WalletAttempt,
): WalletAttempt {
  const store = requiredStorage(storage);
  const records = activeRecords(store);
  const index = records.findIndex((a) => a.id === id);
  const current = index < 0 ? undefined : records[index];
  const hash = replacement.toLowerCase();
  if (current?.hash === undefined || current.hash !== originalHash.toLowerCase() ||
      (current.nonce !== undefined && current.nonce !== nonce) ||
      (reviewed !== undefined && !sameReplacementTarget(current, reviewed))) {
    throw new UserFacingError({ key: 'error.attemptStatus.replacementRecordChanged' });
  }
  const existing = current.replacements ?? [];
  if (existing.includes(hash) || hash === current.hash) return current;
  if (existing.length >= MAX_REPLACEMENTS) throw new UserFacingError({ key: 'error.attemptStatus.replacementLimit' });
  const next: WalletAttempt = { ...current, nonce, replacements: [...existing, hash] };
  if (!validAttempt(next)) return fail();
  const updated = records.map((a, i) => i === index ? next : a);
  assertCompletionCapacity(updated);
  write(updated, store);
  return next;
}

// Browser downloads select only the connected owner. The profile-wide format is also
// understood by the independent offline reader and by the original recovery fixtures.
export function exportAttemptJournal(
  passphrase: string,
  owner?: Pick<WalletAttempt, 'account' | 'chainId'>,
  assertCurrent?: () => void,
): Promise<string> {
  const account = owner?.account.toLowerCase();
  const chain = owner?.chainId;
  const included = (a: WalletAttempt): boolean => owner === undefined || (a.account === account && a.chainId === chain);
  return sealJournal(passphrase, () => withAttemptJournal((store) => {
    assertCurrent?.();
    const dismissed = dismissedPayments.get(store) ?? fail();
    const active = mergeRecords(readStore(store), readReturnedAttempts().filter((a) => !dismissed.some((d) => d.id === a.id)));
    parseRaw(JSON.stringify(active));
    const visible = active.filter(included);
    const hidden = dismissed.filter(included);
    if (owner !== undefined && !visible.length && !hidden.length) {
      throw new UserFacingError({ key: 'walletAttempts.noneForWallet' });
    }
    return `[${JSON.stringify(visible)},${encodeGuards(hidden)}]`;
  }));
}

// Also used by the standalone reader. No storage access, migration or repair.
export function parseAttemptJournalBackup(plain: string): readonly [readonly WalletAttempt[], readonly WalletAttempt[]] {
  if (typeof plain !== 'string' || plain.length > MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES) return fail();
  let payload: unknown;
  try { payload = parseStrictJson(plain); } catch { return fail(); }
  // The second list is compact guards, or full records in a backup written by an earlier build.
  if (!Array.isArray(payload) || payload.length !== 2 || !Array.isArray(payload[0])) return fail();
  return [parseRaw(JSON.stringify(payload[0])), parseDismissed(JSON.stringify(payload[1]))];
}

/** A backup that was decrypted and validated in memory. Nothing in it has been merged into this browser. */
export interface OpenedAttemptBackup {
  readonly active: readonly WalletAttempt[];
  readonly dismissed: readonly WalletAttempt[];
}

function backupSize(file: string | Blob): number {
  const size = typeof file === 'string' ? file.length : file.size;
  return !Number.isSafeInteger(size) || size <= 0 || size > MAX_ATTEMPT_JOURNAL_FILE_BYTES ? fail() : size;
}

/** Both lists must authenticate and validate. No storage access. */
export async function openAttemptBackup(file: string | Blob, passphrase: string, assertCurrent?: () => void): Promise<OpenedAttemptBackup> {
  const size = backupSize(file);
  let plain: string;
  try {
    const contents = typeof file === 'string' ? file : await file.text();
    assertCurrent?.();
    if (contents.length !== size) throw new Error('Invalid journal backup'); // File.text() can drop a BOM from the ASCII envelope.
    plain = await openJournalBackup(contents, passphrase, MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES);
  } catch { return fail(); }
  assertCurrent?.();
  const [active, dismissed] = parseAttemptJournalBackup(plain);
  return { active, dismissed };
}

/**
 * Merge an opened backup into the records as they are now, under the journal lock. They may have changed since
 * {@link compareAttemptBackup} counted them: a new conflict or limit still refuses, and no record is dropped.
 */
export async function mergeAttemptBackup(backup: OpenedAttemptBackup, assertCurrent?: () => void, lockHeld = false): Promise<void> {
  const { active, dismissed } = backup;
  await mutateAttemptJournal((store) => {
    assertCurrent?.();
    // Restoring existing evidence is not admission. Older snapshots may lack hypothetical hash headroom.
    const combined = mergeRecords(readStore(store), active);
    dismissedPayments.set(store, retainPayments(dismissedPayments.get(store) ?? fail(), dismissed));
    write(combined, store);
  }, { lockHeld }, undefined, { importing: true });
  // New guards can leave the active mirror unchanged, even when the file repeats active records.
  if (dismissed.length > 0) notifyAttempts();
}

/**
 * Open and merge in one step. Queue the restore before another tab can reserve a payment during file read or
 * decryption. Both lists must authenticate and validate before touching storage. Never release a key.
 */
export async function importAttemptJournal(file: string | Blob, passphrase: string, assertCurrent?: () => void): Promise<void> {
  backupSize(file);
  await browserAttemptLocks().request(ATTEMPT_JOURNAL_LOCK, async () => {
    assertCurrent?.();
    await mergeAttemptBackup(await openAttemptBackup(file, passphrase, assertCurrent), assertCurrent, true);
  });
}

/** Counts only, so nothing that identifies a payment, account or transaction reaches the page. */
export interface AttemptBackupComparison {
  /** Distinct records in the file, dismissed payments included. */
  readonly records: number;
  /** Records only the file has. */
  readonly added: number;
  /** Records both have, where the file adds evidence such as a returned hash. */
  readonly updated: number;
  /** Records where the file adds nothing. */
  readonly same: number;
  /** Records the merge refuses to combine. One is enough to refuse the whole file. */
  readonly conflicts: number;
  /** Records here, for the accounts and networks in the file, that the file lacks or holds with less evidence. */
  readonly notInFile: number;
}

/** What the journal's own merge makes of one incoming record. */
function relateRecord(current: WalletAttempt | undefined, record: WalletAttempt): 'added' | 'updated' | 'same' | 'conflicts' {
  if (current === undefined) return 'added';
  let merged: readonly WalletAttempt[];
  try { merged = mergeRecords([current], [record]); } catch { return 'conflicts'; }
  return JSON.stringify(merged[0]) === JSON.stringify(current) ? 'same' : 'updated';
}

/**
 * Compare an opened backup with every record this browser holds, dismissed payments and unsaved hashes included.
 * Takes the journal lock for one consistent read and writes nothing. Refuses when a copy here cannot be read, or when
 * a merge that would add something cannot fit.
 */
export async function compareAttemptBackup(backup: OpenedAttemptBackup): Promise<AttemptBackupComparison> {
  const { union } = await browserAttemptLocks().request(ATTEMPT_JOURNAL_LOCK, () => inspectJournalCopies());
  if (union === undefined) return fail();
  const byId = ({ active, dismissed }: OpenedAttemptBackup): Map<string, WalletAttempt> =>
    new Map(mergeRecords(active, dismissed, MAX_ATTEMPTS + MAX_DISMISSED_PAYMENTS).map((a) => [a.id, a]));
  const file = byId(backup);
  const here = byId(union);
  const counts = { added: 0, updated: 0, same: 0, conflicts: 0 };
  for (const [id, record] of file) counts[relateRecord(here.get(id), record)] += 1;
  if (counts.conflicts === 0 && counts.added + counts.updated > 0) {
    if (JSON.stringify(mergeRecords(union.active, backup.active)).length > MAX_BYTES) return combinedOverLimit();
    retainPayments(union.dismissed, backup.dismissed);
  }
  const owner = (a: WalletAttempt): string => `${a.account}:${a.chainId}`;
  const owners = new Set([...file.values()].map(owner));
  let notInFile = 0;
  for (const [id, record] of here) {
    if (owners.has(owner(record)) && ['added', 'updated'].includes(relateRecord(file.get(id), record))) notInFile += 1;
  }
  return { records: file.size, ...counts, notInFile };
}

export type JournalCopyStatus = 'absent' | 'readable' | 'invalid' | 'over-limit' | 'unavailable';

/** QA-I1: read-only status summary per journal store, free of record identifiers, hashes, or secrets. */
export interface AttemptJournalDiagnostic {
  readonly mirror: JournalCopyStatus;
  readonly mirrorChars?: number;
  readonly mirrorRecords?: number;
  readonly snapshot: JournalCopyStatus;
  readonly snapshotRecords?: number;
  readonly dismissedPayments?: number;
  readonly dismissedInvalid?: true;
  readonly legacy: JournalCopyStatus;
  /** An active payment was present in the complete union. Dismissed payments do not count. */
  readonly activePayment?: true;
  /** Only for a requested account and chain, and only when every copy could be combined. */
  readonly ownerHasAttempts?: boolean;
  /** A complete snapshot adds active evidence to the mirror, including a late hash for an existing row. */
  readonly activeMirrorBehind?: true;
  /** True only when all copies are absent/readable and their merged union + unsaved hashes fit within stored bounds. */
  readonly complete: boolean;
}

function classifyCopy(raw: unknown): { readonly status: JournalCopyStatus; readonly rawChars?: number; readonly records?: readonly WalletAttempt[] } {
  if (raw === null) return { status: 'absent' };
  if (typeof raw !== 'string') return { status: 'invalid' };
  const rawChars = raw.length;
  if (rawChars > 4 * MAX_BYTES) return { status: 'invalid', rawChars };
  let data: unknown;
  try { data = parseStrictJson(raw); } catch { return { status: 'invalid', rawChars }; }
  if (!Array.isArray(data) || !data.every(validAttempt) || new Set(data.map((a) => a.id)).size !== data.length) {
    return { status: 'invalid', rawChars };
  }
  const over = data.length > MAX_ATTEMPTS || rawChars > MAX_BYTES || new TextEncoder().encode(raw).byteLength > MAX_BYTES;
  return { status: over ? 'over-limit' : 'readable', rawChars, records: data };
}

function readCopy(read: () => unknown): ReturnType<typeof classifyCopy> {
  let raw: unknown;
  try { raw = read(); } catch { return { status: 'unavailable' }; }
  return classifyCopy(raw);
}

/**
 * Non-destructive QA-I1 diagnostic of the durable journal copies. Acquires no lock, writes/migrates nothing,
 * does not create the IndexedDB database, and returns only statuses and counts. Never unblocks a send.
 */
export async function diagnoseAttemptJournal(
  owner?: Pick<WalletAttempt, 'account' | 'chainId'>,
): Promise<AttemptJournalDiagnostic> {
  return (await inspectJournalCopies(owner)).diagnostic;
}

/** The diagnostic, plus the combined records when every copy is readable. The records stay inside this module. */
async function inspectJournalCopies(
  owner?: Pick<WalletAttempt, 'account' | 'chainId'>,
): Promise<{ readonly diagnostic: AttemptJournalDiagnostic; readonly union?: OpenedAttemptBackup }> {
  const account = owner?.account.toLowerCase();
  const chainId = owner?.chainId;
  let ownerHasAttempts: boolean | undefined;
  let activeMirrorBehind = false;
  let activePayment = false;
  let union: OpenedAttemptBackup | undefined;
  const mirror = readCopy(() => window.localStorage.getItem(ATTEMPT_JOURNAL_KEY));
  const legacy = readCopy(() => window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY));
  let snapshot: ReturnType<typeof classifyCopy>;
  let dismissedInvalid = false;
  let dismissed: readonly WalletAttempt[] = [];
  try {
    if (typeof indexedDB === 'undefined') snapshot = { status: 'unavailable' };
    else {
      const copies = await readJournalCopies();
      snapshot = copies.snapshot === undefined ? { status: 'absent' }
        : copies.snapshot === null ? { status: 'invalid' } : classifyCopy(copies.snapshot);
      try {
        dismissed = parseDismissed(copies.dismissed);
      } catch {
        dismissedInvalid = true;
      }
    }
  } catch {
    snapshot = { status: 'unavailable' };
  }
  const copies = [mirror, snapshot, legacy];
  let complete = !dismissedInvalid && copies.every((copy) => copy.status === 'absent' || copy.status === 'readable');
  if (complete) {
    try {
      const local = mirror.records ?? [];
      const combined = mergeRecords(local, snapshot.records ?? []);
      // Compare the merged evidence, so a different record order alone never requests a repair.
      activeMirrorBehind = JSON.stringify(combined) !== JSON.stringify(local);
      const stored = mergeRecords(combined, legacy.records ?? []);
      const partition = partitionReturned(stored, dismissed, readReturnedAttempts());
      const finalUnion = mergeRecords(stored, partition.retained);
      const evidence = mergeRecords(finalUnion, partition.dismissed, MAX_ATTEMPTS + MAX_DISMISSED_PAYMENTS);
      if (owner !== undefined) ownerHasAttempts = evidence.some((a) => a.account === account && a.chainId === chainId);
      activePayment = finalUnion.some((attempt) => attempt.kind === 'payment');
      const finalRaw = JSON.stringify(finalUnion);
      if (
        finalUnion.length > MAX_ATTEMPTS ||
        finalRaw.length > MAX_BYTES ||
        new TextEncoder().encode(finalRaw).byteLength > MAX_BYTES
      ) {
        complete = false;
      } else union = { active: finalUnion, dismissed: partition.dismissed };
    } catch {
      complete = false;
    }
  }
  const diagnostic: AttemptJournalDiagnostic = {
    ...(complete && ownerHasAttempts !== undefined ? { ownerHasAttempts } : {}),
    ...(complete && activeMirrorBehind ? { activeMirrorBehind: true } : {}),
    mirror: mirror.status,
    ...(mirror.rawChars === undefined ? {} : { mirrorChars: mirror.rawChars }),
    ...(mirror.records === undefined ? {} : { mirrorRecords: mirror.records.length }),
    ...(dismissedInvalid ? { dismissedInvalid: true } : {}),
    ...(dismissed.length ? { dismissedPayments: dismissed.length } : {}),
    snapshot: snapshot.status,
    ...(snapshot.records === undefined ? {} : { snapshotRecords: snapshot.records.length }),
    legacy: legacy.status,
    ...(complete && activePayment ? { activePayment: true } : {}),
    complete,
  };
  return { diagnostic, ...(union === undefined ? {} : { union }) };
}

/** Calls `listener` on this tab's journal writes and on other tabs' `storage` events for the journal key. */
export function subscribeAttempts(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const onStorage = (e: StorageEvent): void => { if (e.key === null || e.key === ATTEMPT_JOURNAL_KEY) listener(); };
  window.addEventListener(ATTEMPT_JOURNAL_EVENT, listener);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(ATTEMPT_JOURNAL_EVENT, listener);
    window.removeEventListener('storage', onStorage);
  };
}

// i18n-use: error.duplicateAttemptJournal.theWalletAttemptJournalIsUnavailableOrInvalidNoNew error.duplicateAttemptJournal.aPreviousWalletAttemptForThisActionAlreadyExistsIn error.duplicateAttemptJournal.theWalletAttemptJournalReachedItsSafetyLimitReviewAnd error.duplicateAttemptJournal.explicitConfirmationIsRequiredToClearAWalletAttempt error.duplicateAttemptJournal.locksUnavailable error.duplicateAttemptJournal.dismissedPaymentsFull error.attemptStatus.replacementRecordChanged error.attemptStatus.replacementLimit
