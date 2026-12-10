import { routerFee, routerSplit, type RouterSplit } from '@ghostpay/chain-adapters';
import { fail, guardRead, readProp, requireObject } from './errors.js';
import type { PlannedPart } from './types.js';

/** Hard maximum number of parts. */
export const HARD_MAX_PARTS = 8;

/** Parts below this pay zero router fee (dust, FEE_SCHEDULE section 3); the floor keeps F-PAY intact. */
export const ABS_MIN_PART_BASE = 400n;

/**
 * Default minimum part: `max(400, 10^(decimals-2))` base units (one cent of the token at least).
 *
 * @param decimals Token decimals, integer 0..36.
 * @returns Floor in base units.
 */
export function defaultMinPartBase(decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) fail('INVALID_INPUT', 'decimals out of range');
  const cent = decimals >= 2 ? 10n ** BigInt(decimals - 2) : 1n;
  return cent > ABS_MIN_PART_BASE ? cent : ABS_MIN_PART_BASE;
}

/**
 * Router fee split of one part, exactly as chain-adapters computes it.
 *
 * @param gross Part gross, `1..MAX_ROUTER_GROSS`.
 * @returns `{ gross, fee, net }`.
 * @throws {AmountBlurError} `INVALID_INPUT` out of range.
 */
export function splitPart(gross: bigint): RouterSplit {
  try {
    return routerSplit(gross);
  } catch {
    return fail('INVALID_INPUT', 'part gross out of router range');
  }
}

/** Aggregate totals. */
export interface Totals {
  readonly grossTotal: bigint;
  readonly feeTotal: bigint;
  readonly netTotal: bigint;
}

function snapshotSplits(parts: readonly RouterSplit[]): RouterSplit[] {
  return guardRead(() => {
    const listed: unknown = parts;
    if (!Array.isArray(listed)) fail('INVALID_INPUT', 'parts must be an array');
    const arr: readonly unknown[] = listed;
    const out: RouterSplit[] = [];
    for (let i = 0; i < arr.length; i += 1) {
      if (!Object.hasOwn(arr, i)) fail('INVALID_INPUT', 'part missing');
      const obj = requireObject(arr[i], 'part');
      const gross = readProp(obj, 'gross');
      const fee = readProp(obj, 'fee');
      const net = readProp(obj, 'net');
      if (typeof gross !== 'bigint' || gross < 0n || typeof fee !== 'bigint' || fee < 0n || typeof net !== 'bigint' || net < 0n) {
        fail('INVALID_INPUT', 'part amounts invalid');
      }
      out.push({ gross, fee, net });
    }
    return out;
  });
}

/**
 * Sums parts.
 *
 * @param parts Planned or split parts.
 * @returns Totals.
 */
export function totalsOf(parts: readonly RouterSplit[]): Totals {
  const snap = snapshotSplits(parts);
  let grossTotal = 0n;
  let feeTotal = 0n;
  let netTotal = 0n;
  for (const p of snap) {
    grossTotal += p.gross;
    feeTotal += p.fee;
    netTotal += p.net;
  }
  return { grossTotal, feeTotal, netTotal };
}

/**
 * Fee the protocol forgoes by splitting: `routerFee(grossTotal) - feeTotal`, in `[0, k-1]` (R-FEE-1).
 *
 * @param grossTotal Sum of part grosses.
 * @param feeTotal Sum of part fees.
 * @returns Fee delta in base units.
 */
export function feeDelta(grossTotal: bigint, feeTotal: bigint): bigint {
  if (typeof feeTotal !== 'bigint' || feeTotal < 0n) fail('INVALID_INPUT', 'fee total invalid');
  try {
    return routerFee(grossTotal) - feeTotal;
  } catch {
    return fail('INVALID_INPUT', 'gross total out of router range');
  }
}

/**
 * Asserts the AB-S1..S3 invariants on a finished plan.
 *
 * @param parts Planned parts.
 * @param invoiceNet Required minimum of the summed nets.
 * @param snapSlackGross Sum of upward rounding increments.
 * @param minPartBase Part floor (`>= 400n`).
 * @throws {AmountBlurError} `INVALID_INPUT` on any violation (indicates a bug or tampered plan).
 */
export function assertPlanInvariants(
  parts: readonly PlannedPart[],
  invoiceNet: bigint,
  snapSlackGross: bigint,
  minPartBase: bigint,
): void {
  const snap = snapshotSplits(parts);
  const k = BigInt(snap.length);
  if (snap.length < 2 || snap.length > HARD_MAX_PARTS) fail('INVALID_INPUT', 'part count out of range');
  if (typeof invoiceNet !== 'bigint' || invoiceNet < 1n) fail('INVALID_INPUT', 'invoiceNet must be positive');
  if (typeof snapSlackGross !== 'bigint' || snapSlackGross < 0n) fail('INVALID_INPUT', 'snapSlackGross invalid');
  if (typeof minPartBase !== 'bigint') fail('INVALID_INPUT', 'minPartBase invalid');
  if (minPartBase < ABS_MIN_PART_BASE) fail('PART_BELOW_FLOOR', 'minPartBase below 400');
  for (const p of snap) {
    const s = splitPart(p.gross);
    if (p.gross < minPartBase || p.fee !== s.fee || p.net !== s.net || p.fee + p.net !== p.gross) {
      fail('INVALID_INPUT', 'part violates fee or floor invariant');
    }
  }
  const t = totalsOf(snap);
  if (t.netTotal < invoiceNet) fail('INVALID_INPUT', 'seller would receive less than the invoice net');
  if (t.netTotal - invoiceNet > k + snapSlackGross) fail('INVALID_INPUT', 'overpay above bound');
  const d = feeDelta(t.grossTotal, t.feeTotal);
  if (d < 0n || d > k - 1n) fail('INVALID_INPUT', 'fee delta outside 0..k-1');
}

/**
 * Index of the single part that may carry the gas buffer (AB-F3): the largest gross, first on ties.
 *
 * @param parts Planned parts (non-empty).
 * @returns Index into `parts`.
 */
export function pickBufferPart(parts: readonly PlannedPart[]): number {
  const grosses = guardRead(() => {
    const listed: unknown = parts;
    if (!Array.isArray(listed)) fail('INVALID_INPUT', 'no parts');
    const arr: readonly unknown[] = listed;
    if (arr.length === 0) fail('INVALID_INPUT', 'no parts');
    const out: bigint[] = [];
    for (let i = 0; i < arr.length; i += 1) {
      if (!Object.hasOwn(arr, i)) fail('INVALID_INPUT', 'part missing');
      const obj = requireObject(arr[i], 'part');
      const gross = readProp(obj, 'gross');
      if (typeof gross !== 'bigint' || gross < 0n) fail('INVALID_INPUT', 'part gross invalid');
      out.push(gross);
    }
    return out;
  });
  let best = 0;
  let bestGross = grosses[0] as bigint;
  for (let i = 1; i < grosses.length; i += 1) {
    const g = grosses[i] as bigint;
    if (g > bestGross) {
      best = i;
      bestGross = g;
    }
  }
  return best;
}
