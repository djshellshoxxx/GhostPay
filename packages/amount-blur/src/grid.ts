import { MAX_ROUTER_GROSS } from '@ghostpay/chain-adapters';
import { assertTestnetChain, fail, guardRead, readProp, requireInt, requireObject } from './errors.js';

/** Ascending list of positive step sizes in token base units. */
export interface Grid {
  readonly stepsBase: readonly bigint[];
}

/** Result of {@link snapUp}. */
export interface SnapResult {
  readonly value: bigint;
  readonly rounded: boolean;
  readonly reason?: 'ROUND_CAP';
}

const MANTISSAS = [1n, 2n, 5n] as const;

/**
 * Denomination set `D(d)`: `{1,2,5} x 10^e` base units for `e` in `[max(0,d-2), d+4]` by default.
 * This 1-2-5 series is a proposal (spec Q1), not a standard.
 *
 * @param decimals Token decimals, integer 0..36.
 * @param opts Optional exponent range override (`0 <= minExp <= maxExp <= 80`).
 * @returns Strictly ascending set.
 * @throws {AmountBlurError} `INVALID_INPUT` for bad inputs.
 */
export function denominationSet(decimals: number, opts?: { readonly minExp?: number; readonly maxExp?: number }): Grid {
  requireInt(decimals, 0, 36, 'decimals');
  const [rawMinExp, rawMaxExp] = guardRead(() => {
    if (opts === undefined) return [undefined, undefined] as const;
    const obj = requireObject(opts, 'opts');
    return [readProp(obj, 'minExp'), readProp(obj, 'maxExp')] as const;
  });
  const minExp = rawMinExp === undefined ? Math.max(0, decimals - 2) : requireInt(rawMinExp, 0, 80, 'minExp');
  const maxExp = rawMaxExp === undefined ? decimals + 4 : requireInt(rawMaxExp, 0, 80, 'maxExp');
  if (maxExp < minExp) fail('INVALID_INPUT', 'maxExp below minExp');
  const steps: bigint[] = [];
  for (let e = minExp; e <= maxExp; e += 1) {
    for (const m of MANTISSAS) steps.push(m * 10n ** BigInt(e));
  }
  return Object.freeze({ stepsBase: Object.freeze(steps) });
}

/**
 * Rounding grid for a token: the same 1-2-5 series as {@link denominationSet}.
 * It always contains `10^decimals` (one whole token).
 *
 * @param decimals Token decimals, integer 0..36.
 * @returns Strictly ascending grid of step sizes.
 */
export function gridFor(decimals: number): Grid {
  return denominationSet(decimals);
}

function snapshotGrid(grid: Grid): readonly bigint[] {
  const s = guardRead(() => {
    const obj = requireObject(grid, 'grid');
    const raw = readProp(obj, 'stepsBase');
    if (!Array.isArray(raw)) fail('INVALID_INPUT', 'grid stepsBase must be an array');
    // Copy by index into a plain array: slice() would let a subclass's Symbol.species choose the result.
    const listed: readonly unknown[] = raw;
    const n = listed.length;
    const copy: unknown[] = [];
    for (let i = 0; i < n; i += 1) {
      if (!Object.hasOwn(listed, i)) fail('INVALID_INPUT', 'grid must be ascending and positive');
      copy.push(listed[i]);
    }
    return copy;
  });
  if (s.length === 0) fail('INVALID_INPUT', 'grid empty');
  const out: bigint[] = [];
  let prev = 0n;
  for (let i = 0; i < s.length; i += 1) {
    if (!Object.hasOwn(s, i)) fail('INVALID_INPUT', 'grid must be ascending and positive');
    const v = s[i];
    if (typeof v !== 'bigint' || v <= prev) fail('INVALID_INPUT', 'grid must be ascending and positive');
    prev = v;
    out.push(v);
  }
  return out;
}

/**
 * Rounds `gross` UP to a multiple of the coarsest grid step whose increase stays within `maxBps`.
 *
 * @remarks Never rounds down (the seller must receive at least the invoiced net). If no step fits the
 * cap the input is returned unchanged with `reason: 'ROUND_CAP'`. Re-applying is not guaranteed to be
 * the identity: a larger base can admit a coarser step (tested: never lowers, stays on the grid of the
 * first result when the cap is 0).
 * @security Pure function of public inputs; an observer who knows the grid can invert it to a bucket.
 * @param gross Gross amount, `1 <= gross <= MAX_ROUTER_GROSS`.
 * @param grid Step sizes.
 * @param maxBps Maximum increase in bps of gross, integer 0..500.
 * @param chainId Chain id (testnet guard).
 * @returns Rounded value.
 * @throws {AmountBlurError} `CHAIN_NOT_ALLOWED`, `INVALID_INPUT`.
 */
export function snapUp(gross: bigint, grid: Grid, maxBps: number, chainId: number): SnapResult {
  assertTestnetChain(chainId);
  if (typeof gross !== 'bigint' || gross < 1n || gross > MAX_ROUTER_GROSS) fail('INVALID_INPUT', 'gross out of range');
  requireInt(maxBps, 0, 500, 'maxBps');
  const steps = snapshotGrid(grid);
  const cap = (gross * BigInt(maxBps)) / 10_000n;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i] as bigint;
    const v = ((gross + s - 1n) / s) * s;
    if (v - gross <= cap && v <= MAX_ROUTER_GROSS) return { value: v, rounded: v !== gross };
  }
  return { value: gross, rounded: false, reason: 'ROUND_CAP' };
}
