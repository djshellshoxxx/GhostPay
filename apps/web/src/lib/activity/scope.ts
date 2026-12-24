/**
 * Account isolation for activity history. Pure functions over plain data: a late asynchronous result may never replace
 * what is shown for another account, chain set or seller key, and an older result may never replace a newer one.
 *
 * The scope key embeds public identifiers (seller key id, wallet address, chain ids) so two scopes compare by plain
 * string equality. It is an in-memory comparison value: do not persist it, log it, or put it in an error message.
 */
import { isActivityRow } from './shape';
import { MAX_ACTIVITY_ROWS, type ActivityRow } from './types';

export const MAX_SCOPE_CHAINS = 64;
const MAX_SCOPE_KEY_LENGTH = 1024;
const SELLER_KEY_ID = /^[0-9a-f]{64}$/;
const ACCOUNT = /^0x[0-9a-f]{40}$/;

export interface NormalizedScope {
  readonly sellerKeyId: string | undefined;
  readonly account: string | undefined;
  /** Sorted ascending, no duplicates. */
  readonly chainIds: readonly number[];
  readonly key: string;
}

export type ScopeFailure = 'not-an-object' | 'unreadable' | 'no-owner' | 'invalid-seller-key' | 'invalid-account' | 'invalid-chain-ids';
export type ScopeResult = { readonly ok: true; readonly scope: NormalizedScope } | { readonly ok: false; readonly reason: ScopeFailure };

const fail = (reason: ScopeFailure): ScopeResult => ({ ok: false, reason });

function optionalId(value: unknown, pattern: RegExp): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const lower = value.toLowerCase();
  return pattern.test(lower) ? lower : null;
}

/**
 * Validates and normalises a scope from untrusted input: identifiers lowercased, the chain set sorted and de-duplicated.
 * At least one of `sellerKeyId` (incoming records) and `account` (outgoing attempts) is required.
 */
export function parseScope(input: unknown): ScopeResult {
  let sellerRaw: unknown;
  let accountRaw: unknown;
  let chainsRaw: unknown;
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('not-an-object');
    const o = input as Record<string, unknown>;
    sellerRaw = o['sellerKeyId'];
    accountRaw = o['account'];
    chainsRaw = o['chainIds'];
  } catch {
    return fail('unreadable');
  }
  const sellerKeyId = optionalId(sellerRaw, SELLER_KEY_ID);
  if (sellerKeyId === null) return fail('invalid-seller-key');
  const account = optionalId(accountRaw, ACCOUNT);
  if (account === null) return fail('invalid-account');
  if (sellerKeyId === undefined && account === undefined) return fail('no-owner');
  if (!Array.isArray(chainsRaw) || chainsRaw.length === 0 || chainsRaw.length > MAX_SCOPE_CHAINS ||
      !chainsRaw.every((c): c is number => typeof c === 'number' && Number.isSafeInteger(c) && c > 0)) return fail('invalid-chain-ids');
  const chainIds = [...new Set(chainsRaw)].sort((a, b) => a - b);
  return {
    ok: true,
    scope: { sellerKeyId, account, chainIds, key: `v1|s=${sellerKeyId ?? ''}|a=${account ?? ''}|c=${chainIds.join(',')}` },
  };
}

/** The scope key for `input`, or `undefined` when the scope is invalid. */
export function scopeKey(input: unknown): string | undefined {
  const parsed = parseScope(input);
  return parsed.ok ? parsed.scope.key : undefined;
}

/** Thrown by {@link assertSameScope}. The message never contains either key. */
export class ScopeMismatchError extends Error {
  public constructor() {
    super('activity scope mismatch');
    this.name = 'ScopeMismatchError';
  }
}

export function assertSameScope(expected: string, actual: string): void {
  if (typeof expected !== 'string' || typeof actual !== 'string' || expected !== actual) throw new ScopeMismatchError();
}

export interface HistorySnapshot {
  readonly scopeKey: string;
  /**
   * Minted by the caller from one strictly increasing counter: a new value for every request AND every scope switch,
   * never reused. A result carries the value its request was issued with.
   */
  readonly generation: number;
  readonly rows: readonly ActivityRow[];
}

export type SnapshotRejection = 'invalid-snapshot' | 'scope-mismatch' | 'stale-generation' | 'row-scope-mismatch' | 'too-many-rows';
export type SnapshotResult =
  | { readonly accepted: true; readonly snapshot: HistorySnapshot }
  | { readonly accepted: false; readonly reason: SnapshotRejection };

const reject = (reason: SnapshotRejection): SnapshotResult => ({ accepted: false, reason });
const validGeneration = (g: unknown): g is number => typeof g === 'number' && Number.isSafeInteger(g) && g >= 0;

export function emptySnapshot(key: string, generation: number): HistorySnapshot {
  return { scopeKey: key, generation, rows: [] };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * What to show next. Accepts `incoming` only when it is for the same scope as `current`, is strictly newer than
 * `current`, is within the row bound, and every row is a well-formed row carrying that scope key. Anything else is
 * rejected and the caller keeps `current`. Never mutates either snapshot.
 *
 * The accepted snapshot is an own, frozen deep copy: the producer keeps its array and row objects, and changing them
 * afterwards (pushing another account's row, flipping a `scopeKey`, a getter that answers differently the second time)
 * cannot change what was checked here. Rows with accessors, functions or Proxies cannot be copied and are rejected.
 */
export function acceptSnapshot(current: HistorySnapshot, incoming: unknown): SnapshotResult {
  let key: unknown;
  let generation: unknown;
  let rows: unknown;
  try {
    const o = incoming as Record<string, unknown> | null | undefined;
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return reject('invalid-snapshot');
    key = o['scopeKey'];
    generation = o['generation'];
    rows = o['rows'];
  } catch {
    return reject('invalid-snapshot');
  }
  if (typeof key !== 'string' || !validGeneration(generation) || !Array.isArray(rows)) return reject('invalid-snapshot');
  if (key !== current.scopeKey) return reject('scope-mismatch');
  if (generation <= current.generation) return reject('stale-generation');
  if (rows.length > MAX_ACTIVITY_ROWS) return reject('too-many-rows');
  let copy: unknown;
  try {
    copy = structuredClone(rows);
  } catch {
    return reject('invalid-snapshot');
  }
  if (!Array.isArray(copy) || copy.length !== rows.length) return reject('invalid-snapshot');
  for (const row of copy as readonly unknown[]) {
    if (!isActivityRow(row)) return reject('invalid-snapshot');
    if (row.scopeKey !== key) return reject('row-scope-mismatch');
  }
  return { accepted: true, snapshot: { scopeKey: key, generation, rows: deepFreeze(copy as readonly ActivityRow[]) } };
}

/**
 * Starts showing another scope: an empty snapshot for `key` at a strictly newer generation. Every result issued before
 * this switch carries an older generation, so none of them can be accepted afterwards, even if the user switches back.
 */
export function switchScope(current: HistorySnapshot, key: unknown, generation: unknown): SnapshotResult {
  if (typeof key !== 'string' || key === '' || key.length > MAX_SCOPE_KEY_LENGTH || !validGeneration(generation)) return reject('invalid-snapshot');
  if (generation <= current.generation) return reject('stale-generation');
  return { accepted: true, snapshot: emptySnapshot(key, generation) };
}
