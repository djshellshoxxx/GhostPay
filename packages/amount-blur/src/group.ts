import { assertTestnetChain, fail, requireInt } from './errors.js';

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
/** Longest accepted payment id or token string (bounds sort-key work; a tx hash plus log index fits). */
export const MAX_PAYMENT_ID_LENGTH = 256;

function boundedString(v: unknown, what: string): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_PAYMENT_ID_LENGTH) fail('INVALID_INPUT', what);
  return v;
}

/**
 * Proposes sets of found payments that could be the parts of one split invoice.
 *
 * @remarks A set qualifies when: same token, `expectedNet <= sum(net) <= expectedNet*(10000+tol)/10000`,
 * block-time spread `<= windowSec`, and it is minimal (dropping its smallest part would fall below
 * `expectedNet`). With more than 16 payments only the 16 most recent are searched (`truncated`), so the
 * work is at most 2^16 subsets. Ambiguity is returned, never resolved, and no label is ever applied here.
 * @security Matching is by public amounts and times only; it can be wrong. The seller must confirm.
 * @param found Scanner results: unique ids (case-insensitive), ids and tokens 1..{@link MAX_PAYMENT_ID_LENGTH} chars.
 * @param q Query.
 * @returns Candidate id sets.
 * @throws {AmountBlurError} `INVALID_INPUT` (including ids that repeat ignoring case, over-long ids,
 * non-string ids or tokens), `CHAIN_NOT_ALLOWED`.
 */
export function matchSplitGroup(found: readonly FoundPayment[], q: GroupQuery): GroupMatch {
  if (typeof q !== 'object' || q === null) fail('INVALID_INPUT', 'query');
  // Read every query and payment field exactly once (GP-AMTSHAPE D2: no accessor can change a value
  // between validation and matching).
  const chainId = q.chainId;
  assertTestnetChain(chainId);
  const expectedNet = q.expectedNet;
  if (typeof expectedNet !== 'bigint' || expectedNet < 1n) fail('INVALID_INPUT', 'expectedNet must be positive');
  const toleranceBps = requireInt(q.toleranceBps, 0, 10_000, 'toleranceBps');
  const windowSec = requireInt(q.windowSec, 0, 365 * 86_400, 'windowSec');
  const minParts = requireInt(q.minParts ?? 2, 1, MAX_GROUP_PARTS, 'minParts');
  const token = boundedString(q.token, 'token').toLowerCase();
  const listed: unknown = found;
  if (!Array.isArray(listed)) fail('INVALID_INPUT', 'found must be an array');
  // Ids are compared ignoring letter case: the same hex tx id from two sources must not count twice.
  const seen = new Set<string>();
  const items: FoundPayment[] = [];
  for (const f of found as readonly unknown[]) {
    if (typeof f !== 'object' || f === null) fail('INVALID_INPUT', 'payment fields');
    const r = f as FoundPayment;
    const id = boundedString(r.id, 'payment id');
    const fToken = boundedString(r.token, 'payment token');
    const net = r.net;
    const blockTime = r.blockTime;
    const key = id.toLowerCase();
    if (seen.has(key)) fail('INVALID_INPUT', 'duplicate payment id');
    seen.add(key);
    if (typeof net !== 'bigint' || net < 0n || typeof blockTime !== 'number' || !Number.isFinite(blockTime)) fail('INVALID_INPUT', 'payment fields');
    items.push({ id, token: fToken, net, blockTime });
  }
  const pool = items
    .filter((f) => f.token.toLowerCase() === token && f.net > 0n)
    .sort((a, b) => b.blockTime - a.blockTime || (a.id < b.id ? -1 : 1));
  const truncated = pool.length > MAX_GROUP_CANDIDATES;
  const cand = pool.slice(0, MAX_GROUP_CANDIDATES);
  const hi = (expectedNet * BigInt(10_000 + toleranceBps)) / 10_000n;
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
    if (sum < expectedNet || sum > hi || tMax - tMin > windowSec) continue;
    if (sum - minNet >= expectedNet) continue;
    out.push(cand.filter((_, i) => (mask & (1 << i)) !== 0).map((c) => c.id).sort());
  }
  // Sort keys are built once per candidate, not once per comparison.
  const keyed = out.map((ids) => ({ ids, key: ids.join('\u0000') }));
  keyed.sort((a, b) => a.ids.length - b.ids.length || a.key.localeCompare(b.key));
  const capped = keyed.length > MAX_RETURNED_CANDIDATES;
  const sorted = keyed.map((x) => x.ids);
  return { candidates: capped ? sorted.slice(0, MAX_RETURNED_CANDIDATES) : sorted, truncated, capped };
}
