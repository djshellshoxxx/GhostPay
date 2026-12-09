/**
 * Independent arithmetic oracle for GP-AMTSHAPE-FINAL (test-only, excluded from coverage).
 *
 * Written from first principles and deliberately NOT importing `@ghostpay/chain-adapters` or any package
 * fee code, so a shared bug cannot hide on both sides of a differential:
 * - fee = floor(gross / 400). This equals the router's floor(gross * 25 / 10_000) because 25 * 400 = 10_000.
 * - the largest router gross is floor((2^256 - 1) / 25): above it `gross * 25` overflows (Solidity panic 0x11).
 * - the minimal gross for a net is found by binary search over the forward function, not by a closed form.
 *
 * Derived plan bounds (proved in docs/handoffs/GP-AMTSHAPE-FINAL/REQUIREMENTS.md):
 * - net(g) - net(g - 1) is 0 or 1, so the minimal gross G for a reachable net N has net(G) == N exactly.
 * - floor is superadditive: sum(fee(g_i)) <= fee(sum(g_i)) <= sum(fee(g_i)) + (k - 1).
 * - hence for parts summing to G + s: N <= netTotal <= N + s + (k - 1).
 */

export const ORACLE_UINT256_MAX = (1n << 256n) - 1n;
export const ORACLE_MAX_GROSS = ORACLE_UINT256_MAX / 25n;
export const ORACLE_PART_FLOOR = 400n;

/** Router fee by an independent formula. */
export function oracleFee(gross: bigint): bigint {
  if (gross < 0n || gross > ORACLE_MAX_GROSS) throw new RangeError('oracle: gross out of range');
  return gross / 400n;
}

/** Router net by an independent formula. */
export function oracleNet(gross: bigint): bigint {
  return gross - oracleFee(gross);
}

export const ORACLE_MAX_NET = oracleNet(ORACLE_MAX_GROSS);

/** Smallest gross in `[1, ORACLE_MAX_GROSS]` whose net is at least `net`, or undefined when none exists. */
export function oracleMinGross(net: bigint): bigint | undefined {
  if (net < 1n || net > ORACLE_MAX_NET) return undefined;
  let lo = 1n;
  let hi = ORACLE_MAX_GROSS;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (oracleNet(mid) < net) lo = mid + 1n;
    else hi = mid;
  }
  return lo;
}

/** Denomination set `{1,2,5} x 10^e`, `e` in `[max(0, d-2), d+4]`, built independently of `grid.ts`. */
export function oracleDenominations(decimals: number): ReadonlySet<bigint> {
  const out = new Set<bigint>();
  for (let e = Math.max(0, decimals - 2); e <= decimals + 4; e += 1) {
    const p = 10n ** BigInt(e);
    out.add(p);
    out.add(2n * p);
    out.add(5n * p);
  }
  return out;
}

/** The plan fields the oracle inspects (structural, so the oracle never imports package types). */
export interface OraclePart {
  readonly index: number;
  readonly gross: bigint;
  readonly fee: bigint;
  readonly net: bigint;
  readonly dueOffsetMs: number;
  readonly deadlineOffsetMs: number;
  readonly isRemainder: boolean;
}
export interface OraclePlan {
  readonly parts: readonly OraclePart[];
  readonly grossTotal: bigint;
  readonly feeTotal: bigint;
  readonly netTotal: bigint;
  readonly overpayNet: bigint;
  readonly extraGasParts: number;
  readonly snapSlackGross: bigint;
}
export interface OracleInputs {
  readonly mode: 'split' | 'denom';
  readonly decimals: number;
  readonly invoiceNet: bigint;
  readonly kMin: number;
  readonly kMax: number;
  readonly minPartBase: bigint;
  readonly gapMinSec: number;
  readonly gapMaxSec: number;
  readonly horizonSec: number;
  readonly expiresInSec: number;
  readonly deadlineMarginSec?: number;
  readonly firstOffsetSec?: number;
  readonly roundMaxBps: number;
}

/**
 * Checks a finished plan against first-principles financial and schedule invariants.
 *
 * @returns Violations (empty when the plan is correct). Strings carry the failing figures for minimisation.
 */
export function oracleCheckPlan(plan: OraclePlan, o: OracleInputs): string[] {
  const v: string[] = [];
  const k = plan.parts.length;
  const kb = BigInt(k);
  if (k < Math.max(2, o.kMin) || k > Math.min(8, o.kMax)) v.push(`part count ${k} outside [${o.kMin}, ${o.kMax}]`);
  if (plan.extraGasParts !== k - 1) v.push(`extraGasParts ${plan.extraGasParts} != k-1`);
  if (!Object.isFrozen(plan) || !Object.isFrozen(plan.parts)) v.push('plan not frozen');

  const floor = o.minPartBase > ORACLE_PART_FLOOR ? o.minPartBase : ORACLE_PART_FLOOR;
  const denoms = o.mode === 'denom' ? oracleDenominations(o.decimals) : undefined;
  let gross = 0n;
  let fee = 0n;
  let net = 0n;
  let remainders = 0;
  plan.parts.forEach((p, i) => {
    if (!Object.isFrozen(p)) v.push(`part ${i} not frozen`);
    if (p.index !== i) v.push(`part ${i} index ${p.index}`);
    if (p.gross < floor || p.gross > ORACLE_MAX_GROSS) v.push(`part ${i} gross ${p.gross} outside [${floor}, max]`);
    else {
      if (p.fee !== oracleFee(p.gross)) v.push(`part ${i} fee ${p.fee} != oracle ${oracleFee(p.gross)} (gross ${p.gross})`);
      if (p.net !== p.gross - oracleFee(p.gross)) v.push(`part ${i} net ${p.net} != oracle`);
    }
    if (p.isRemainder) remainders += 1;
    if (denoms !== undefined && !p.isRemainder && !denoms.has(p.gross)) v.push(`part ${i} gross ${p.gross} not a denomination`);
    gross += p.gross;
    fee += p.fee;
    net += p.net;
  });
  if (o.mode === 'split' && remainders !== 0) v.push('split plan has a remainder part');
  if (remainders > 1) v.push(`${remainders} remainder parts`);
  if (plan.grossTotal !== gross || plan.feeTotal !== fee || plan.netTotal !== net) v.push('totals differ from part sums');
  if (gross !== fee + net) v.push('gross != fee + net (conservation)');

  const G = oracleMinGross(o.invoiceNet);
  if (G === undefined) {
    v.push(`invoiceNet ${o.invoiceNet} unreachable but a plan was produced`);
    return v;
  }
  const s = plan.snapSlackGross;
  if (s < 0n) v.push(`negative slack ${s}`);
  if (gross !== G + s) v.push(`grossTotal ${gross} != minimal gross ${G} + slack ${s}`);
  const authorised = (G * BigInt(o.roundMaxBps)) / 10_000n;
  if (s > authorised) v.push(`slack ${s} above authorised rounding ${authorised} of original gross ${G}`);
  if (net < o.invoiceNet) v.push(`seller net ${net} below invoice ${o.invoiceNet}`);
  if (plan.overpayNet !== net - o.invoiceNet) v.push(`overpayNet ${plan.overpayNet} != netTotal - invoiceNet`);
  if (net - o.invoiceNet > s + kb - 1n) v.push(`overpay ${net - o.invoiceNet} above derived bound slack + k - 1 = ${s + kb - 1n}`);
  // A plan above the router maximum is itself a violation; the fee delta is still checked (never skipped).
  if (gross > ORACLE_MAX_GROSS) v.push(`grossTotal ${gross} above router maximum ${ORACLE_MAX_GROSS}`);
  if (plan.grossTotal > ORACLE_MAX_GROSS) v.push(`stated grossTotal ${plan.grossTotal} above router maximum ${ORACLE_MAX_GROSS}`);
  {
    const d = gross / 400n - fee; // same formula as oracleFee, which throws above the maximum
    if (d < 0n || d > kb - 1n) v.push(`fee delta ${d} outside [0, ${k - 1}]`);
  }

  const marginMs = (o.deadlineMarginSec ?? 600) * 1000;
  const horizonMs = Math.min(o.horizonSec, o.expiresInSec - (o.deadlineMarginSec ?? 600)) * 1000;
  const lo = Math.max(1, o.gapMinSec * 1000);
  const hi = o.gapMaxSec * 1000;
  plan.parts.forEach((p, i) => {
    if (!Number.isSafeInteger(p.dueOffsetMs)) v.push(`part ${i} due not an integer`);
    if (i === 0 && p.dueOffsetMs !== (o.firstOffsetSec ?? 0) * 1000) v.push(`first due ${p.dueOffsetMs}`);
    if (i > 0) {
      const gap = p.dueOffsetMs - (plan.parts[i - 1] as OraclePart).dueOffsetMs;
      if (gap < lo || gap > hi) v.push(`gap ${gap} ms outside [${lo}, ${hi}]`);
    }
    if (p.dueOffsetMs > horizonMs) v.push(`part ${i} due ${p.dueOffsetMs} after horizon ${horizonMs}`);
    if (p.deadlineOffsetMs !== p.dueOffsetMs + marginMs) v.push(`part ${i} deadline != due + margin`);
    if (p.deadlineOffsetMs > o.expiresInSec * 1000) v.push(`part ${i} deadline after invoice expiry`);
  });
  return v;
}

/** Independent paid/unpaid split for `remainingAfter`. */
export function oracleRemaining(plan: OraclePlan, paid: ReadonlySet<number>): { paidGross: bigint; unpaidGross: bigint; unpaidIndexes: number[] } {
  let paidGross = 0n;
  let unpaidGross = 0n;
  const unpaidIndexes: number[] = [];
  for (let i = 0; i < plan.parts.length; i += 1) {
    const g = (plan.parts[i] as OraclePart).gross;
    if (paid.has(i)) paidGross += g;
    else {
      unpaidGross += g;
      unpaidIndexes.push(i);
    }
  }
  return { paidGross, unpaidGross, unpaidIndexes };
}
