import { assertTestnetChain, fail, guardRead, readProp, requireInt, requireObject } from './errors.js';

/** A payment the seller's scanner found. */
export interface FoundPayment {
  readonly id: string;
  readonly token: string;
  readonly net: bigint;
  /** Block time in seconds. */
  readonly blockTime: number;
}

/** Query for {@link matchSplitGroup}. */
export interface GroupQuery {
  readonly chainId: number;
  readonly token: string;
  readonly expectedNet: bigint;
  readonly toleranceBps: number;
  readonly windowSec: number;
  /** Minimum parts per candidate (default 2: a single payment is an ordinary match, not a group). */
  readonly minParts?: number;
}

/** Result of {@link matchSplitGroup}. */
export interface GroupMatch {
  /** Each candidate is a sorted set of ids. Empty array = no match. All are returned; none is applied. */
  readonly candidates: readonly (readonly string[])[];
  /** More than {@link MAX_GROUP_CANDIDATES} payments: only the most recent were searched. */
  readonly truncated: boolean;
  /** More than {@link MAX_RETURNED_CANDIDATES} matches: the list was cut. */
  readonly capped: boolean;
}

/** Search bound (AB-G1). */
export const MAX_GROUP_CANDIDATES = 16;
/** Largest group size searched. */
export const MAX_GROUP_PARTS = 8;
/** Returned candidate bound. */
export const MAX_RETURNED_CANDIDATES = 256;
/** Longest accepted payment id or token string (bounds comparison work; a tx hash plus log index fits). */
export const MAX_PAYMENT_ID_LENGTH = 256;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIdLists(a: readonly string[], b: readonly string[]): number {
  if (a.length !== b.length) return a.length - b.length;
  for (let i = 0; i < a.length; i += 1) {
    const cmp = compareCodeUnits(a[i] as string, b[i] as string);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

/**
 * Proposes sets of found payments that could be the parts of one split invoice.
 *
 * @remarks A set qualifies when: same token, `expectedNet <= sum(net) <= expectedNet*(10000+tol)/10000`,
 * block-time spread `<= windowSec`, and it is minimal (dropping its smallest part would fall below
 * `expectedNet`). With more than 16 payments only the 16 most recent are searched (`truncated`), so the
 * work is at most 2^16 subsets. Ambiguity is returned, never resolved, and no label is ever applied here.
 * @security Matching is by public amounts and times only; it can be wrong. The seller must confirm.
 * @param found Scanner results (unique ids).
 * @param q Query.
 * @returns Candidate id sets.
 * Ids must be unique ignoring letter case; ids and tokens are 1..{@link MAX_PAYMENT_ID_LENGTH} chars.
 * @throws {AmountBlurError} `INVALID_INPUT` (including ids repeating ignoring case and over-long ids or
 * tokens), `CHAIN_NOT_ALLOWED`.
 */
export function matchSplitGroup(found: readonly FoundPayment[], q: GroupQuery): GroupMatch {
  const query = guardRead(() => {
    const obj = requireObject(q, 'query');
    return {
      chainId: readProp(obj, 'chainId') as number,
      token: readProp(obj, 'token'),
      expectedNet: readProp(obj, 'expectedNet'),
      toleranceBps: readProp(obj, 'toleranceBps'),
      windowSec: readProp(obj, 'windowSec'),
      minParts: readProp(obj, 'minParts'),
    };
  });
  assertTestnetChain(query.chainId);
  if (typeof query.token !== 'string' || query.token.trim().length === 0 || query.token.length > MAX_PAYMENT_ID_LENGTH) {
    fail('INVALID_INPUT', 'token invalid');
  }
  if (typeof query.expectedNet !== 'bigint' || query.expectedNet < 1n) fail('INVALID_INPUT', 'expectedNet must be positive');
  const toleranceBps = requireInt(query.toleranceBps, 0, 10_000, 'toleranceBps');
  const windowSec = requireInt(query.windowSec, 0, 365 * 86_400, 'windowSec');
  const minParts = requireInt(query.minParts ?? 2, 1, MAX_GROUP_PARTS, 'minParts');

  const seen = new Set<string>();
  const payments: FoundPayment[] = guardRead(() => {
    const listed: unknown = found;
    if (!Array.isArray(listed)) fail('INVALID_INPUT', 'found must be an array');
    const arr: readonly unknown[] = listed;
    const out: FoundPayment[] = [];
    for (let i = 0; i < arr.length; i += 1) {
      if (!Object.hasOwn(arr, i)) fail('INVALID_INPUT', 'payment missing');
      const obj = requireObject(arr[i], 'payment');
      const id = readProp(obj, 'id');
      const tok = readProp(obj, 'token');
      const net = readProp(obj, 'net');
      const blockTime = readProp(obj, 'blockTime');
      if (typeof id !== 'string' || id.length === 0 || id.length > MAX_PAYMENT_ID_LENGTH) fail('INVALID_INPUT', 'payment id');
      // GP-AMTSHAPE D2a: compare ignoring letter case, so one hex tx id seen from two sources
      // (checksummed and lowercase) is rejected instead of being counted twice in a group.
      const key = id.toLowerCase();
      if (seen.has(key)) fail('INVALID_INPUT', 'duplicate payment id');
      seen.add(key);
      if (
        typeof tok !== 'string' ||
        tok.trim().length === 0 ||
        tok.length > MAX_PAYMENT_ID_LENGTH ||
        typeof net !== 'bigint' ||
        net < 0n ||
        typeof blockTime !== 'number' ||
        !Number.isFinite(blockTime) ||
        blockTime < 0
      ) {
        fail('INVALID_INPUT', 'payment fields');
      }
      out.push({ id, token: tok, net, blockTime: blockTime === 0 ? 0 : blockTime });
    }
    return out;
  });

  const token = query.token.toLowerCase();
  const pool = payments
    .filter((f) => f.token.toLowerCase() === token && f.net > 0n)
    .sort((a, b) => b.blockTime - a.blockTime || compareCodeUnits(a.id, b.id));
  const truncated = pool.length > MAX_GROUP_CANDIDATES;
  const cand = pool.slice(0, MAX_GROUP_CANDIDATES);
  const hi = (query.expectedNet * BigInt(10_000 + toleranceBps)) / 10_000n;
  const out: string[][] = [];
  const n = cand.length;
  for (let mask = 1; mask < 1 << n; mask += 1) {
    let count = 0;
    let sum = 0n;
    let minNet = -1n;
    let tMin = Infinity;
    let tMax = -Infinity;
    for (let i = 0; i < n; i += 1) {
      if ((mask & (1 << i)) === 0) continue;
      const c = cand[i] as FoundPayment;
      count += 1;
      sum += c.net;
      if (minNet < 0n || c.net < minNet) minNet = c.net;
      if (c.blockTime < tMin) tMin = c.blockTime;
      if (c.blockTime > tMax) tMax = c.blockTime;
    }
    if (count < minParts || count > MAX_GROUP_PARTS) continue;
    if (sum < query.expectedNet || sum > hi || tMax - tMin > windowSec) continue;
    if (sum - minNet >= query.expectedNet) continue;
    out.push(cand.filter((_, i) => (mask & (1 << i)) !== 0).map((c) => c.id).sort(compareCodeUnits));
  }
  out.sort(compareIdLists);
  const capped = out.length > MAX_RETURNED_CANDIDATES;
  return { candidates: capped ? out.slice(0, MAX_RETURNED_CANDIDATES) : out, truncated, capped };
}
