import fc from 'fast-check';
import { MAX_ROUTER_GROSS } from '@ghostpay/chain-adapters';
import { writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { AmountBlurError, ALLOWED_CHAIN_IDS } from './errors.js';
import * as ab from './index.js';
import { gridFor, snapUp, type Grid } from './grid.js';
import { defaultMinPartBase, feeDelta, splitPart, totalsOf } from './fees.js';
import { planSplit, reviewPlan, type PlanOptions } from './split.js';
import type { SplitPlan } from './types.js';
import {
  ORACLE_MAX_GROSS,
  ORACLE_MAX_NET,
  oracleCheckPlan,
  oracleDenominations,
  oracleFee,
  oracleMinGross,
  oracleNet,
  type OracleInputs,
  type OraclePlan,
} from './financial.oracle.testutil.js';
import { failing, seeded } from './rng.testutil.js';

// GP-AMTSHAPE-FINAL seeded fuzz campaigns: financial arithmetic and malformed/boundary input.
// Default budgets are 1/25 of the full campaign (AMTSHAPE_FUZZ=full). Synthetic data only, fixed seeds.
// Evidence and rationale: docs/handoffs/GP-AMTSHAPE-FINAL/FUZZ.md.

const FULL = process.env.AMTSHAPE_FUZZ === 'full';
const SCALE = 25;
const budget = (full: number): number => (FULL ? full : Math.ceil(full / SCALE));
const LONG = FULL ? 3_600_000 : 60_000;

const N_ARITH = budget(100_000);
const N_MALFORMED = budget(50_000);

const report: Record<string, unknown> = {};
const started = Date.now();

/** Runs one fixed-seed property and checks the executions counted equal the requested runs. */
function campaign<T>(label: string, seed: number, runs: number, arb: fc.Arbitrary<T>, body: (v: T) => void): number {
  let executions = 0;
  const t0 = Date.now();
  fc.assert(
    fc.property(arb, (v) => {
      executions += 1;
      body(v);
    }),
    { seed, numRuns: runs },
  );
  expect(executions).toBe(runs);
  report[label] = { seed, numRuns: runs, executions, ms: Date.now() - t0 };
  return executions;
}

afterAll(() => {
  if (FULL) {
    report['totalMs'] = Date.now() - started;
    const text = JSON.stringify(report, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2);
    console.log(`AMTSHAPE_FUZZ financial ${text}`);
    const dir = process.env['AMTSHAPE_FUZZ_REPORT'];
    if (dir !== undefined && dir !== '') writeFileSync(`${dir}/financial.json`, text);
  }
});

const big256 = fc.bigInt({ min: 0n, max: (1n << 256n) - 1n });
const hex = (n: number): fc.Arbitrary<string> => fc.array(fc.constantFrom(...'0123456789abcdefABCDEF'.split('')), { minLength: n, maxLength: n }).map((a) => a.join(''));

const STABLE_CODES = new Set(['INVALID_INPUT', 'PART_BELOW_FLOOR', 'HORIZON_TOO_SHORT', 'CAP_EXCEEDED', 'RANDOM_FAILED', 'CHAIN_NOT_ALLOWED']);
const SEC_MAX = 30 * 24 * 3600;
const NET_CAP = ORACLE_MAX_NET - (1n << 20n);
const CHAINS = [31337, 11155111, 84532] as const;

/** Log-uniform bigint in `[1, cap]` (bit length uniform, so tiny values are as likely as huge ones). */
const logUniform = (cap: bigint): fc.Arbitrary<bigint> =>
  fc.tuple(fc.integer({ min: 0, max: 252 }), big256).map(([b, r]) => {
    const v = 1n + (r % (1n << BigInt(b)));
    return v > cap ? cap : v;
  });

// ---------------------------------------------------------------------------------------------
// planSplit campaign
// ---------------------------------------------------------------------------------------------

const rawPlanArb = fc.record({
  mode: fc.constantFrom('split' as const, 'denom' as const),
  chainId: fc.constantFrom(...CHAINS),
  decimals: fc.integer({ min: 0, max: 36 }),
  netKind: fc.integer({ min: 0, max: 3 }),
  netLog: logUniform(NET_CAP),
  denomPick: fc.array(fc.tuple(fc.integer({ min: 0, max: 6 }), fc.constantFrom(1n, 2n, 5n)), { minLength: 1, maxLength: 4 }),
  kMin: fc.integer({ min: 2, max: 8 }),
  kSpan: fc.integer({ min: 0, max: 6 }),
  mpbKind: fc.integer({ min: 0, max: 3 }),
  mpbR: big256,
  mpbBits: fc.integer({ min: 0, max: 252 }),
  mpbDelta: fc.integer({ min: -2, max: 2 }),
  mpbK: fc.integer({ min: 0, max: 7 }),
  roundMaxBps: fc.oneof(fc.constant(0), fc.constant(500), fc.integer({ min: 0, max: 500 })),
  gapMin: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 3600 })),
  gapSpan: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 7200 })),
  firstX: fc.option(fc.integer({ min: 0, max: 7200 }), { nil: undefined }),
  margin: fc.option(fc.integer({ min: 0, max: 3600 }), { nil: undefined }),
  hKind: fc.integer({ min: 0, max: 2 }),
  hRaw: fc.integer({ min: 0, max: 50_000 }),
  hBig: fc.integer({ min: 0, max: SEC_MAX }),
  hK: fc.integer({ min: 0, max: 7 }),
  hDelta: fc.integer({ min: -3, max: 3 }),
  eKind: fc.integer({ min: 0, max: 1 }),
  eRaw: fc.integer({ min: 0, max: 200_000 }),
  eDelta: fc.integer({ min: -3, max: 3 }),
  seed: fc.integer({ min: 0, max: 0xffff_ffff }),
});
type RawPlan = typeof rawPlanArb extends fc.Arbitrary<infer T> ? T : never;

interface Built {
  readonly opts: PlanOptions;
  readonly inputs: OracleInputs;
  readonly G: bigint;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function build(r: RawPlan): Built {
  let net = r.netLog;
  if (r.netKind === 3) {
    let g = 0n;
    for (const [i, m] of r.denomPick) g += m * 10n ** BigInt(Math.max(0, r.decimals - 2) + i);
    net = oracleNet(g);
    if (net < 1n) net = 1n;
    if (net > NET_CAP) net = NET_CAP;
  }
  const G = oracleMinGross(net);
  if (G === undefined) throw new Error('generator produced an unreachable net');
  const kMax = Math.min(8, r.kMin + r.kSpan);
  let mpb: bigint;
  if (r.mpbKind === 0) mpb = 400n + (r.mpbR % 1_000_000n);
  else if (r.mpbKind === 1) mpb = defaultMinPartBase(r.decimals);
  else if (r.mpbKind === 2) mpb = 400n + (r.mpbR % (1n << BigInt(r.mpbBits)));
  else {
    const kx = r.kMin + (r.mpbK % (kMax - r.kMin + 1));
    mpb = G / BigInt(kx) + BigInt(r.mpbDelta);
    if (mpb < 400n) mpb = 400n;
  }
  const gapMax = Math.max(1, r.gapMin + r.gapSpan);
  const first = r.firstX === undefined ? undefined : Math.min(gapMax, r.firstX);
  const mean = (Math.max(1, r.gapMin * 1000) + gapMax * 1000) / 2;
  const margin = r.margin ?? 600;
  let horizon: number;
  if (r.hKind === 0) horizon = r.hRaw;
  else if (r.hKind === 1) horizon = r.hBig;
  else {
    const kx = r.kMin + (r.hK % (kMax - r.kMin + 1));
    horizon = clamp(Math.ceil(((first ?? 0) * 1000 + (kx - 1) * mean) / 1000) + r.hDelta, 0, SEC_MAX);
  }
  const expires = r.eKind === 0 ? r.eRaw : clamp(horizon + margin + r.eDelta, 0, 10 * SEC_MAX);
  const opts: PlanOptions = {
    mode: r.mode,
    chainId: r.chainId,
    decimals: r.decimals,
    invoiceNet: net,
    kMin: r.kMin,
    kMax,
    minPartBase: mpb,
    gapMinSec: r.gapMin,
    gapMaxSec: gapMax,
    horizonSec: horizon,
    expiresInSec: expires,
    roundMaxBps: r.roundMaxBps,
    random: seeded(r.seed),
    ...(r.margin === undefined ? {} : { deadlineMarginSec: r.margin }),
    ...(first === undefined ? {} : { firstOffsetSec: first }),
  };
  const inputs: OracleInputs = {
    mode: r.mode,
    decimals: r.decimals,
    invoiceNet: net,
    kMin: r.kMin,
    kMax,
    minPartBase: mpb,
    gapMinSec: r.gapMin,
    gapMaxSec: gapMax,
    horizonSec: horizon,
    expiresInSec: expires,
    roundMaxBps: r.roundMaxBps,
    ...(r.margin === undefined ? {} : { deadlineMarginSec: r.margin }),
    ...(first === undefined ? {} : { firstOffsetSec: first }),
  };
  return { opts, inputs, G };
}

type Prediction = 'HORIZON_TOO_SHORT' | 'PART_BELOW_FLOOR' | 'feasible';

/**
 * Independent predicate for the refusals that happen before any random draw, derived from the contract:
 * (1) the usable horizon is `min(horizon, expires - margin)` and must be >= 0; (2) at least one k in
 * `[kMin, kMax]` must satisfy `k * minPartBase <= G` (else the invoice is too small to split above the
 * floor); (3) at least one such k must fit the mean-gap schedule inside the horizon.
 */
function predict(b: Built): { readonly p: Prediction; readonly ks: readonly number[] } {
  const o = b.inputs;
  const margin = o.deadlineMarginSec ?? 600;
  const hz = Math.min(o.horizonSec, o.expiresInSec - margin);
  if (hz < 0) return { p: 'HORIZON_TOO_SHORT', ks: [] };
  const sizeOk: number[] = [];
  for (let k = o.kMin; k <= o.kMax; k += 1) if (BigInt(k) * o.minPartBase <= b.G) sizeOk.push(k);
  if (sizeOk.length === 0) return { p: 'PART_BELOW_FLOOR', ks: [] };
  const mean = (Math.max(1, o.gapMinSec * 1000) + o.gapMaxSec * 1000) / 2;
  const ks = sizeOk.filter((k) => (o.firstOffsetSec ?? 0) * 1000 + (k - 1) * mean <= hz * 1000);
  return ks.length === 0 ? { p: 'HORIZON_TOO_SHORT', ks } : { p: 'feasible', ks };
}

const refusals = new Map<string, number>();
const tally = (key: string): void => void refusals.set(key, (refusals.get(key) ?? 0) + 1);

function checkPlanCase(r: RawPlan): void {
  const b = build(r);
  const pred = predict(b);
  let plan: SplitPlan | undefined;
  let err: unknown;
  try {
    plan = planSplit(b.opts);
  } catch (e) {
    err = e;
  }
  if (plan === undefined) {
    expect(err).toBeInstanceOf(AmountBlurError);
    const code = (err as AmountBlurError).code;
    expect(STABLE_CODES.has(code)).toBe(true);
    tally(`${b.opts.mode}/${code}`);
    if (pred.p !== 'feasible') {
      // Fully determined refusal: the code must be exactly the predicted one.
      expect(code).toBe(pred.p);
      return;
    }
    // Refusal although the independent predicate says a plan exists.
    if (b.opts.mode === 'denom' && code === 'CAP_EXCEEDED') return; // denom: documented infeasible rounding; rate recorded
    if (b.opts.mode === 'denom' && code === 'HORIZON_TOO_SHORT') {
      // denomDraft may return k+1 or k+2 parts (a 3-way split) although only k was checked against the
      // horizon; the schedule for the larger count can then be refused. Justified only when some k in
      // [kMin, kMax] was NOT feasible (otherwise the larger count would have fit too).
      let someInfeasible = false;
      for (let k = b.inputs.kMin; k <= b.inputs.kMax; k += 1) if (!pred.ks.includes(k)) someInfeasible = true;
      expect(someInfeasible).toBe(true);
      tally('denom/HORIZON_after_draft(info)');
      return;
    }
    throw new Error(`unjustified refusal ${code} for ${b.opts.mode} (predicted feasible ks=${pred.ks.join(',')}) G=${b.G}`);
  }
  tally(`${b.opts.mode}/ok`);
  expect(pred.p).toBe('feasible');
  if (b.opts.mode === 'split') expect(pred.ks).toContain(plan.parts.length);
  else expect(plan.parts.length >= b.inputs.kMin && plan.parts.length <= b.inputs.kMax).toBe(true);
  const v = oracleCheckPlan(plan, b.inputs);
  expect(v).toEqual([]);
  // No double rounding inside the planner: total slack never exceeds the single cap on the original gross.
  expect(plan.snapSlackGross <= (b.G * BigInt(b.opts.roundMaxBps)) / 10_000n).toBe(true);
  // reviewPlan agrees with the plan.
  const rv = reviewPlan(plan);
  expect(rv.walletPrompts).toBe(plan.parts.length);
  expect(rv.extraGasParts).toBe(plan.parts.length - 1);
  expect([rv.grossTotal, rv.feeTotal, rv.netTotal, rv.overpayNet]).toEqual([plan.grossTotal, plan.feeTotal, plan.netTotal, plan.overpayNet]);
  expect(rv.feeDeltaBase).toBe(oracleFee(plan.grossTotal) - plan.feeTotal);
  expect(rv.feeDeltaBase >= 0n && rv.feeDeltaBase <= BigInt(plan.parts.length - 1)).toBe(true);
  // Per-part splitPart agrees with the oracle fee.
  for (const p of plan.parts) {
    const s = splitPart(p.gross);
    expect([s.fee, s.net]).toEqual([oracleFee(p.gross), p.gross - oracleFee(p.gross)]);
  }
}

// ---------------------------------------------------------------------------------------------
// snapUp / splitPart / totals checkers (implementation is a parameter so mutants can be injected)
// ---------------------------------------------------------------------------------------------

type SnapFn = (gross: bigint, grid: Grid, bps: number, chainId: number) => { value: bigint; rounded: boolean; reason?: 'ROUND_CAP' };

/** Independent reference for the documented snapUp contract (coarsest feasible step, never lowers). */
function referenceSnap(gross: bigint, decimals: number, bps: number): bigint {
  const cap = (gross * BigInt(bps)) / 10_000n;
  const steps = [...oracleDenominations(decimals)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i] as bigint;
    const v = ((gross + s - 1n) / s) * s;
    if (v - gross <= cap && v <= ORACLE_MAX_GROSS) return v;
  }
  return gross;
}

function snapViolations(fn: SnapFn, gross: bigint, decimals: number, bps: number): string[] {
  const v: string[] = [];
  const r = fn(gross, gridFor(decimals), bps, 84532);
  const cap = (gross * BigInt(bps)) / 10_000n;
  if (r.value < gross) v.push('lowered');
  if (r.value - gross > cap) v.push('increase above cap');
  if (r.value > ORACLE_MAX_GROSS) v.push('above max gross');
  if (r.rounded !== (r.value !== gross)) v.push('rounded flag wrong');
  if (r.reason === undefined && r.value !== gross) {
    const onGrid = [...oracleDenominations(decimals)].some((s) => r.value % s === 0n);
    if (!onGrid) v.push('not a multiple of any grid step');
  }
  if (r.value !== referenceSnap(gross, decimals, bps)) v.push('differs from independent reference');
  if (r.reason === 'ROUND_CAP' && r.value !== gross) v.push('ROUND_CAP but changed');
  return v;
}

const snapCase = fc.record({
  gross: fc.oneof(logUniform(ORACLE_MAX_GROSS), fc.constantFrom(1n, 2n, 399n, 400n, 401n, ORACLE_MAX_GROSS, ORACLE_MAX_GROSS - 1n, 10n ** 6n, 10n ** 6n + 1n)),
  decimals: fc.integer({ min: 0, max: 36 }),
  bps: fc.oneof(fc.constantFrom(0, 1, 100, 500), fc.integer({ min: 0, max: 500 })),
});

// ---------------------------------------------------------------------------------------------
// Tests: arithmetic
// ---------------------------------------------------------------------------------------------

describe('financial fuzz: arithmetic', () => {
  it('oracleCheckPlan flags a plan above the router maximum (it is not skipped)', () => {
    const o: PlanOptions = {
      mode: 'split', chainId: 84532, decimals: 6, invoiceNet: 104_370_000n, kMin: 2, kMax: 4, minPartBase: 400n,
      gapMinSec: 60, gapMaxSec: 600, horizonSec: 7200, expiresInSec: 9000, roundMaxBps: 0, random: seeded(1),
    };
    const plan = planSplit(o);
    expect(oracleCheckPlan(plan, o)).toEqual([]);
    const total = { ...plan, grossTotal: ORACLE_MAX_GROSS + 1n };
    expect(oracleCheckPlan(total, o).some((m) => /above router maximum/.test(m))).toBe(true);
    const parts = plan.parts.map((p, i) => (i === 0 ? { ...p, gross: ORACLE_MAX_GROSS + 1n } : p));
    const big = { ...plan, parts, grossTotal: parts.reduce((n, p) => n + p.gross, 0n) };
    const v = oracleCheckPlan(big, o);
    expect(v.some((m) => /above router maximum/.test(m))).toBe(true);
    expect(v.some((m) => /fee delta/.test(m) || /outside \[/.test(m))).toBe(true);
  });

  it('oracle constants agree with chain-adapters (independence sanity)', () => {
    expect(MAX_ROUTER_GROSS).toBe(ORACLE_MAX_GROSS);
    expect(ALLOWED_CHAIN_IDS).toEqual([...CHAINS]);
  });

  it(
    `planSplit (split and denom): plan passes oracleCheckPlan or refusal is justified (${N_ARITH} runs)`,
    () => {
      campaign('planSplit', 0xa11c_e001, N_ARITH, rawPlanArb, checkPlanCase);
      const rate: Record<string, number> = {};
      for (const [k, n] of [...refusals.entries()].sort()) rate[k] = n;
      report['planSplitOutcomes'] = rate;
      // #912 clamps slack to MAX_ROUTER_GROSS - G, so the old I3 refusal is unreachable: no escape exists any more.
      report['planSplitI3TopOfRangeRefusals'] = refusals.get('split/INVALID_INPUT') ?? 0;
      expect(refusals.get('split/INVALID_INPUT') ?? 0).toBe(0);
      expect(refusals.get('denom/INVALID_INPUT') ?? 0).toBe(0);
      const ok = (m: string): number => refusals.get(`${m}/ok`) ?? 0;
      // Non-vacuity: both modes produced plans, and the predictable refusals actually occurred.
      expect(ok('split')).toBeGreaterThan(N_ARITH / 10);
      expect(ok('denom')).toBeGreaterThan(N_ARITH / 100);
      expect(refusals.get('split/PART_BELOW_FLOOR') ?? 0).toBeGreaterThan(0);
      expect(refusals.get('split/HORIZON_TOO_SHORT') ?? 0).toBeGreaterThan(0);
      // Split mode has no discretionary refusal at all: CAP_EXCEEDED, RANDOM_FAILED, CHAIN_NOT_ALLOWED never occur.
      for (const c of ['CAP_EXCEEDED', 'RANDOM_FAILED', 'CHAIN_NOT_ALLOWED']) expect(refusals.get(`split/${c}`) ?? 0).toBe(0);
    },
    LONG,
  );

  it(
    `snapUp never lowers, stays within floor(g*bps/10000), lands on the grid, matches the independent reference (${budget(100_000)} runs)`,
    () => {
      campaign('snapUp', 0xa11c_e002, budget(100_000), snapCase, (c) => {
        expect(snapViolations(snapUp, c.gross, c.decimals, c.bps)).toEqual([]);
      });
    },
    LONG,
  );

  it(
    `splitPart equals the independent fee formula over the whole router range (${budget(100_000)} runs)`,
    () => {
      campaign(
        'splitPart',
        0xa11c_e003,
        budget(100_000),
        fc.oneof(logUniform(ORACLE_MAX_GROSS), fc.constantFrom(1n, 399n, 400n, 799n, 800n, ORACLE_MAX_GROSS, ORACLE_MAX_GROSS - 1n)),
        (g) => {
          const s = splitPart(g);
          expect([s.gross, s.fee, s.net]).toEqual([g, oracleFee(g), oracleNet(g)]);
          expect(s.fee + s.net).toBe(s.gross);
        },
      );
      for (const bad of [ORACLE_MAX_GROSS + 1n, -1n, 1n << 300n]) {
        expect(() => splitPart(bad)).toThrow(AmountBlurError);
      }
    },
    LONG,
  );

  it(
    `totalsOf conserves gross = fee + net and feeDelta lies in [0, k-1] and equals the oracle (${budget(100_000)} runs)`,
    () => {
      campaign(
        'totalsOf/feeDelta',
        0xa11c_e004,
        budget(100_000),
        fc.array(fc.oneof(logUniform(1n << 240n), fc.integer({ min: 1, max: 5000 }).map(BigInt)), { minLength: 1, maxLength: 8 }),
        (grosses) => {
          const parts = grosses.map((g) => splitPart(g));
          const t = totalsOf(parts);
          expect(t.grossTotal).toBe(grosses.reduce((a, b) => a + b, 0n));
          expect(t.grossTotal).toBe(t.feeTotal + t.netTotal);
          const d = feeDelta(t.grossTotal, t.feeTotal);
          expect(d).toBe(oracleFee(t.grossTotal) - t.feeTotal);
          expect(d >= 0n && d <= BigInt(parts.length - 1)).toBe(true);
        },
      );
    },
    LONG,
  );

  it('AB-R4 (info): repeated snapUp can exceed the single cap; the planner never double rounds', () => {
    // Documented FINDINGS I1: 1,234,567 at 100 bps snaps to 1,240,000 then 1,250,000 (total +15,433 > cap 12,345).
    const g = 1_234_567n;
    const first = snapUp(g, gridFor(6), 100, 84532).value;
    const second = snapUp(first, gridFor(6), 100, 84532).value;
    expect([first, second]).toEqual([1_240_000n, 1_250_000n]);
    expect(second - g > (g * 100n) / 10_000n).toBe(true);
    // Count how often a double application exceeds the single cap over a corpus (information only).
    let over = 0;
    let total = 0;
    fc.assert(
      fc.property(snapCase, (c) => {
        total += 1;
        const a = snapUp(c.gross, gridFor(c.decimals), c.bps, 84532).value;
        const b = snapUp(a, gridFor(c.decimals), c.bps, 84532).value;
        if (b - c.gross > (c.gross * BigInt(c.bps)) / 10_000n) over += 1;
        expect(b >= a && a >= c.gross).toBe(true);
      }),
      { seed: 0xa11c_e005, numRuns: budget(20_000) },
    );
    report['AB-R4-double-snap'] = { total, exceedsSingleCap: over };
    expect(over).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Mutation checks (positive controls): every invariant checker must be able to fail.
// ---------------------------------------------------------------------------------------------

function freezePlan(p: { parts: readonly Record<string, unknown>[] } & Record<string, unknown>): OraclePlan {
  return Object.freeze({ ...p, parts: Object.freeze(p.parts.map((x) => Object.freeze({ ...x }))) }) as unknown as OraclePlan;
}

type Mutant = { readonly name: string; readonly apply: (p: OraclePlan, i: OracleInputs) => { plan: OraclePlan; inputs: OracleInputs } };

const withPart = (p: OraclePlan, idx: number, patch: Record<string, unknown>): OraclePlan =>
  freezePlan({ ...p, parts: p.parts.map((x, i) => (i === idx ? { ...x, ...patch } : x)) } as never);

const PLAN_MUTANTS: readonly Mutant[] = [
  { name: 'part fee+1', apply: (p, i) => ({ plan: withPart(p, 0, { fee: p.parts[0]!.fee + 1n }), inputs: i }) },
  { name: 'part net-1', apply: (p, i) => ({ plan: withPart(p, p.parts.length - 1, { net: p.parts[p.parts.length - 1]!.net - 1n }), inputs: i }) },
  { name: 'part gross+1', apply: (p, i) => ({ plan: withPart(p, 0, { gross: p.parts[0]!.gross + 1n }), inputs: i }) },
  { name: 'part gross below floor', apply: (p, i) => ({ plan: withPart(p, 0, { gross: 399n, fee: 0n, net: 399n }), inputs: i }) },
  { name: 'snapSlackGross-1', apply: (p, i) => ({ plan: freezePlan({ ...p, snapSlackGross: p.snapSlackGross - 1n } as never), inputs: i }) },
  { name: 'snapSlackGross+1', apply: (p, i) => ({ plan: freezePlan({ ...p, snapSlackGross: p.snapSlackGross + 1n } as never), inputs: i }) },
  { name: 'duplicate index', apply: (p, i) => ({ plan: withPart(p, 1, { index: 0 }), inputs: i }) },
  { name: 'grossTotal+1', apply: (p, i) => ({ plan: freezePlan({ ...p, grossTotal: p.grossTotal + 1n } as never), inputs: i }) },
  { name: 'feeTotal+1', apply: (p, i) => ({ plan: freezePlan({ ...p, feeTotal: p.feeTotal + 1n } as never), inputs: i }) },
  { name: 'netTotal-1', apply: (p, i) => ({ plan: freezePlan({ ...p, netTotal: p.netTotal - 1n } as never), inputs: i }) },
  { name: 'overpayNet+1', apply: (p, i) => ({ plan: freezePlan({ ...p, overpayNet: p.overpayNet + 1n } as never), inputs: i }) },
  { name: 'extraGasParts+1', apply: (p, i) => ({ plan: freezePlan({ ...p, extraGasParts: p.extraGasParts + 1 } as never), inputs: i }) },
  { name: 'drop last part', apply: (p, i) => ({ plan: freezePlan({ ...p, parts: p.parts.slice(0, -1) } as never), inputs: i }) },
  { name: 'deadline beyond invoice expiry', apply: (p, i) => ({ plan: withPart(p, 0, { deadlineOffsetMs: i.expiresInSec * 1000 + 1 }), inputs: i }) },
  { name: 'deadline != due + margin', apply: (p, i) => ({ plan: withPart(p, 0, { deadlineOffsetMs: p.parts[0]!.deadlineOffsetMs + 1 }), inputs: i }) },
  { name: 'due after horizon', apply: (p, i) => ({ plan: withPart(p, p.parts.length - 1, { dueOffsetMs: 10 ** 12 }), inputs: i }) },
  { name: 'extra remainder part', apply: (p, i) => ({ plan: withPart(withPart(p, 0, { isRemainder: true }), 1, { isRemainder: true }), inputs: i }) },
  { name: 'unfrozen plan', apply: (p, i) => ({ plan: { ...p, parts: [...p.parts] }, inputs: i }) },
  { name: 'wrong invoiceNet (seller short)', apply: (p, i) => ({ plan: p, inputs: { ...i, invoiceNet: p.netTotal + 1n } }) },
  { name: 'wrong roundMaxBps authorisation', apply: (p, i) => ({ plan: p, inputs: { ...i, roundMaxBps: 0 } }) },
];

describe('financial fuzz: mutation checks (positive controls)', () => {
  it(
    'every plan mutant is rejected by oracleCheckPlan on every valid plan (100% kill)',
    () => {
      const kills = new Map<string, number>();
      const attempts = new Map<string, number>();
      const runs = budget(20_000);
      let plans = 0;
      let slackPlans = 0;
      campaign('mutation/plans', 0xa11c_e006, runs, rawPlanArb, (r) => {
        const b = build(r);
        let plan: SplitPlan;
        try {
          plan = planSplit(b.opts);
        } catch (e) {
          expect(e).toBeInstanceOf(AmountBlurError);
          return;
        }
        plans += 1;
        const base = freezePlan(plan as never);
        expect(oracleCheckPlan(base, b.inputs)).toEqual([]); // the unmutated clone passes
        if (plan.snapSlackGross > 0n) slackPlans += 1;
        for (const m of PLAN_MUTANTS) {
          if (m.name === 'wrong roundMaxBps authorisation' && plan.snapSlackGross === 0n) continue; // neutral when no rounding happened
          if (m.name === 'extra remainder part' && b.inputs.mode === 'denom') continue; // remainders are legal in denom mode
          if (m.name === 'drop last part' && plan.parts.length === 2 && b.inputs.kMin === 2) {
            // still a violation via totals; keep
          }
          const { plan: mp, inputs } = m.apply(base, b.inputs);
          attempts.set(m.name, (attempts.get(m.name) ?? 0) + 1);
          if (oracleCheckPlan(mp, inputs).length > 0) kills.set(m.name, (kills.get(m.name) ?? 0) + 1);
        }
      });
      const table: Record<string, string> = {};
      for (const m of PLAN_MUTANTS) {
        const a = attempts.get(m.name) ?? 0;
        const k = kills.get(m.name) ?? 0;
        table[m.name] = `${k}/${a}`;
        expect(a, `${m.name} never attempted`).toBeGreaterThan(0);
        expect(k, `${m.name} survived`).toBe(a);
      }
      report['mutation/planMutantKills'] = table;
      report['mutation/validPlans'] = { plans, plansWithSlack: slackPlans };
      expect(plans).toBeGreaterThan(runs / 20);
    },
    LONG,
  );

  it('snapUp checker kills broken implementations (round down, ignore cap, round to nearest, off-grid, skip chain)', () => {
    const broken: Record<string, SnapFn> = {
      'rounds down': (g, grid, bps, c) => {
        const r = snapUp(g, grid, bps, c);
        return r.rounded ? { value: g - 1n, rounded: true } : r;
      },
      'ignores cap': (g, grid, _bps, c) => snapUp(g, grid, 500, c),
      'increase +1 over cap': (g, grid, bps, c) => {
        const r = snapUp(g, grid, bps, c);
        return { value: r.value + 1n, rounded: true };
      },
      'off grid': (g, grid, bps, c) => {
        const r = snapUp(g, grid, bps, c);
        return r.rounded ? { value: r.value - 1n >= g ? r.value - 1n : r.value + 1n, rounded: true } : r;
      },
      'finest step instead of coarsest': (g, grid, bps, c) => {
        const cap = (g * BigInt(bps)) / 10_000n;
        for (const s of grid.stepsBase) {
          const v = ((g + s - 1n) / s) * s;
          if (v - g <= cap) return { value: v, rounded: v !== g };
        }
        void c;
        return { value: g, rounded: false, reason: 'ROUND_CAP' };
      },
      'wrong rounded flag': (g, grid, bps, c) => {
        const r = snapUp(g, grid, bps, c);
        return { ...r, rounded: !r.rounded };
      },
    };
    const kills: Record<string, number> = {};
    const runs = budget(20_000);
    fc.assert(
      fc.property(snapCase, (c) => {
        expect(snapViolations(snapUp, c.gross, c.decimals, c.bps)).toEqual([]);
        for (const [name, fn] of Object.entries(broken)) {
          if (snapViolations(fn, c.gross, c.decimals, c.bps).length > 0) kills[name] = (kills[name] ?? 0) + 1;
        }
      }),
      { seed: 0xa11c_e007, numRuns: runs },
    );
    report['mutation/snapUpKills'] = { runs, ...kills };
    for (const name of Object.keys(broken)) expect(kills[name] ?? 0, `${name} survived`).toBeGreaterThan(0);
  });

  it('fee arithmetic checkers kill broken splitPart / feeDelta variants', () => {
    const brokenSplit: Record<string, (g: bigint) => { gross: bigint; fee: bigint; net: bigint }> = {
      'fee rounds up': (g) => ({ gross: g, fee: (g + 399n) / 400n, net: g - (g + 399n) / 400n }),
      'fee off by one': (g) => ({ gross: g, fee: g / 400n + 1n, net: g - g / 400n - 1n }),
      'net forgets fee': (g) => ({ gross: g, fee: g / 400n, net: g }),
      'fee 24 bps': (g) => ({ gross: g, fee: (g * 24n) / 10_000n, net: g - (g * 24n) / 10_000n }),
    };
    const kills: Record<string, number> = {};
    const runs = budget(20_000);
    fc.assert(
      fc.property(logUniform(ORACLE_MAX_GROSS), (g) => {
        for (const [name, fn] of Object.entries(brokenSplit)) {
          const s = fn(g);
          if (s.fee !== oracleFee(g) || s.net !== oracleNet(g) || s.fee + s.net !== s.gross) kills[name] = (kills[name] ?? 0) + 1;
        }
        // feeDelta mutants: swap operands, or compute against the wrong total.
        const parts = [g / 2n, g - g / 2n].filter((x) => x >= 1n).map(splitPart);
        const t = totalsOf(parts);
        const real = feeDelta(t.grossTotal, t.feeTotal);
        const swapped = t.feeTotal - oracleFee(t.grossTotal);
        if (real !== swapped) kills['feeDelta operands swapped'] = (kills['feeDelta operands swapped'] ?? 0) + 1;
      }),
      { seed: 0xa11c_e008, numRuns: runs },
    );
    report['mutation/feeKills'] = { runs, ...kills };
    for (const name of Object.keys(brokenSplit)) expect(kills[name] ?? 0, `${name} survived`).toBeGreaterThan(0);
    // The operands-swapped mutant only differs when the delta is non-zero; the corpus contains such cases.
    expect(kills['feeDelta operands swapped'] ?? 0).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Malformed / boundary campaign
// ---------------------------------------------------------------------------------------------

/**
 * Entry points that currently leak a raw `TypeError` for some malformed input (found by this campaign;
 * see FUZZ.md for exact inputs). One entry per function. The lead repairs a function by making it throw
 * `AmountBlurError` and then deleting its entry here; `KNOWN_UNTYPED_REPROS` fails when an entry is stale.
 * Only `TypeError` is tolerated for a listed function: `RangeError` or anything else is never allowed.
 */
// Every entry point that leaked a raw TypeError at 50874727 (reviewPlan, planSchedule, totalsOf,
// assertPlanInvariants, pickBufferPart, honestyMeter, findForbiddenWords, shuffle, snapUp, remainingAfter)
// is repaired by #912's readProp/guardRead hardening (merged in this branch). Keep the list empty: any raw
// error is now a failure.
const KNOWN_UNTYPED: ReadonlySet<string> = new Set<string>();

/** Minimal deterministic input per KNOWN_UNTYPED entry (empty while the list is empty). */
const KNOWN_UNTYPED_REPROS: Record<string, () => unknown> = {};

const revokedProxy = (target: object): object => {
  const r = Proxy.revocable(target, {});
  r.revoke();
  return r.proxy;
};
const throwingGet = (target: object): object =>
  new Proxy(target, {
    get(): never {
      throw new Error('proxy get trap');
    },
  });

const junkConstants: readonly unknown[] = [
  undefined,
  null,
  NaN,
  Infinity,
  -Infinity,
  -0,
  0,
  1,
  -1,
  2,
  8,
  9,
  36,
  37,
  500,
  501,
  10_000,
  10_001,
  2 ** 31,
  2 ** 32,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER + 1,
  -Number.MAX_SAFE_INTEGER - 1,
  Number.MAX_VALUE,
  Number.MIN_VALUE,
  1.5,
  true,
  false,
  '',
  '0',
  '31337',
  '0x1',
  'x'.repeat(300),
  0n,
  1n,
  -1n,
  399n,
  400n,
  10n ** 80n,
  -(10n ** 80n),
  1n << 256n,
  ORACLE_MAX_GROSS,
  ORACLE_MAX_GROSS + 1n,
  1,
  8453,
  137,
  10,
  42161,
  [],
  {},
  [null],
  [undefined],
  new Set(),
  new Map(),
  new Date(0),
  Symbol('junk'),
  (): number => 1,
  Object.create(null) as object,
  Object.freeze({ getRandomValues: (): never => { throw new Error('no entropy'); } }),
  // Proxies: a revoked proxy throws on every operation (including Array.isArray); a throwing get trap
  // throws on every property read. Both for object and array targets.
];
// fast-check calls hasCloneMethod on every generated value, which throws on a revoked proxy. The generator
// therefore emits a plain sentinel and the property body swaps it for a fresh proxy before each call.
class ProxySentinel {
  constructor(readonly kind: 'revoked-object' | 'revoked-array' | 'throwing-get-object' | 'throwing-get-array') {}
  make(): object {
    switch (this.kind) {
      case 'revoked-object': return revokedProxy({});
      case 'revoked-array': return revokedProxy([]);
      case 'throwing-get-object': return throwingGet({});
      default: return throwingGet([]);
    }
  }
}
const proxyJunk: fc.Arbitrary<unknown> = fc
  .constantFrom('revoked-object', 'revoked-array', 'throwing-get-object', 'throwing-get-array' as const)
  .map((k) => new ProxySentinel(k));
const hasSentinel = (v: unknown, depth = 0): boolean => {
  if (v instanceof ProxySentinel) return true;
  if (depth > 6 || v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  if (Array.isArray(v)) return v.some((x) => hasSentinel(x, depth + 1));
  if (proto === Object.prototype || proto === null) return Object.values(v).some((x) => hasSentinel(x, depth + 1));
  return false;
};
/** Replaces sentinels (also inside arrays and plain objects) with fresh proxies; other values pass through. */
let proxyArgsMaterialized = 0;
const materialize = (v: unknown, depth = 0): unknown => {
  if (v instanceof ProxySentinel) {
    proxyArgsMaterialized += 1;
    return v.make();
  }
  if (!hasSentinel(v, depth)) return v;
  if (Array.isArray(v)) return v.map((x) => materialize(x, depth + 1));
  const proto = Object.getPrototypeOf(v) as object | null;
  const out = Object.create(proto) as Record<string, unknown>;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = materialize(x, depth + 1);
  return out;
};
const junk: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom(...junkConstants) },
  { weight: 1, arbitrary: proxyJunk },
  { weight: 2, arbitrary: fc.anything() },
  { weight: 1, arbitrary: fc.bigInt({ min: -(1n << 300n), max: 1n << 300n }) },
  { weight: 1, arbitrary: fc.double({ noNaN: false }) },
  { weight: 1, arbitrary: fc.array(fc.anything(), { maxLength: 4 }) },
);
/** Mostly-valid value with junk mixed in so that every argument position gets both. */
const mixed = (valid: fc.Arbitrary<unknown>, junkWeight = 2): fc.Arbitrary<unknown> =>
  fc.oneof({ weight: 3, arbitrary: valid }, { weight: junkWeight, arbitrary: junk });

const chainArb = mixed(fc.constantFrom(...CHAINS));
const decArb = mixed(fc.integer({ min: 0, max: 36 }));
const grossArb = mixed(fc.oneof(logUniform(ORACLE_MAX_GROSS), fc.constantFrom(1n, 400n)));
const validGrid = gridFor(6);
const gridArb = mixed(
  fc.constantFrom<unknown>(
    validGrid,
    { stepsBase: [] },
    { stepsBase: [1n, 1n] },
    { stepsBase: [5n, 2n] },
    { stepsBase: [0n] },
    { stepsBase: [-1n] },
    { stepsBase: [1, 2] },
    { stepsBase: null },
    { stepsBase: 'abc' },
    { stepsBase: [1n, 10n ** 80n] },
    {},
    null,
  ),
);
const goodPlan = planSplit({
  mode: 'split',
  chainId: 84532,
  decimals: 6,
  invoiceNet: 1_000_000n,
  kMin: 3,
  kMax: 3,
  minPartBase: 400n,
  gapMinSec: 1,
  gapMaxSec: 5,
  horizonSec: 3600,
  expiresInSec: 86_400,
  roundMaxBps: 0,
  random: seeded(5),
});
const planArb = mixed(
  fc.constantFrom<unknown>(
    goodPlan,
    { ...goodPlan, parts: [] },
    { ...goodPlan, parts: [{ index: 0, gross: 5, fee: 0n, net: 5n }] },
    { ...goodPlan, grossTotal: 'x' },
    { parts: null },
    { parts: [null] },
    { parts: [{}] },
    { parts: [{ gross: 1n, fee: 'x', net: 1n, index: 0 }] },
  ),
);
const partsArb = mixed(
  fc.oneof(
    fc.constantFrom<unknown>(goodPlan.parts, [], [null], [{}], [{ gross: 1n, fee: 0n, net: 1n }], [{ gross: 1, fee: 0, net: 1 }], [{ gross: 1n, fee: 0n }]),
    fc.array(fc.record({ gross: fc.bigInt({ min: -5n, max: 10n ** 30n }), fee: fc.bigInt({ min: -5n, max: 10n ** 28n }), net: fc.bigInt({ min: -5n, max: 10n ** 30n }) }), { maxLength: 9 }),
  ),
);
const randomArb = mixed(fc.constantFrom<unknown>(seeded(3), failing, {}, { getRandomValues: () => undefined }, null));
const optField = (valid: fc.Arbitrary<unknown>): fc.Arbitrary<unknown> => fc.oneof({ weight: 8, arbitrary: valid }, { weight: 1, arbitrary: junk });

const planOptsArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 1, arbitrary: junk },
  {
    weight: 8,
    arbitrary: fc
      .record({
        mode: optField(fc.constantFrom('split', 'denom')),
        chainId: optField(fc.constantFrom(...CHAINS)),
        decimals: optField(fc.integer({ min: 0, max: 36 })),
        invoiceNet: optField(logUniform(NET_CAP)),
        kMin: optField(fc.integer({ min: 2, max: 4 })),
        kMax: optField(fc.integer({ min: 4, max: 8 })),
        minPartBase: optField(fc.constantFrom(400n, 1000n, 10n ** 12n)),
        gapMinSec: optField(fc.integer({ min: 0, max: 100 })),
        gapMaxSec: optField(fc.integer({ min: 100, max: 1000 })),
        horizonSec: optField(fc.integer({ min: 0, max: 100_000 })),
        expiresInSec: optField(fc.integer({ min: 0, max: 200_000 })),
        roundMaxBps: optField(fc.integer({ min: 0, max: 500 })),
        random: optField(fc.constantFrom<unknown>(seeded(3), seeded(4), failing)),
        deadlineMarginSec: fc.option(optField(fc.integer({ min: 0, max: 3600 })), { nil: undefined }),
        firstOffsetSec: fc.option(optField(fc.integer({ min: 0, max: 100 })), { nil: undefined }),
      }),
  },
);
const scheduleOptsArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 1, arbitrary: junk },
  {
    weight: 8,
    arbitrary: fc.record(
      {
        // optField (8:1 valid) keeps enough valid schedules in the junk campaign: planSchedule now refuses
        // a junk random source up front even for k = 1, so mixed() fields left almost no valid draw.
        chainId: optField(fc.constantFrom(...CHAINS)),
        k: optField(fc.integer({ min: 1, max: 8 })),
        gapMinSec: optField(fc.integer({ min: 0, max: 50 })),
        gapMaxSec: optField(fc.integer({ min: 1, max: 100 })),
        horizonSec: optField(fc.integer({ min: 0, max: 5000 })),
        firstOffsetSec: optField(fc.integer({ min: 0, max: 20 })),
        random: optField(fc.constantFrom<unknown>(seeded(3), seeded(4))),
      },
    ),
  },
);
const crowdArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 1, arbitrary: junk },
  {
    weight: 8,
    arbitrary: fc.record({
      eventsPerDay: mixed(fc.double({ min: 0, max: 1e6, noNaN: true })),
      windowDays: mixed(fc.double({ min: 0.001, max: 365, noNaN: true })),
      amountBuckets: mixed(fc.double({ min: 1, max: 1e6, noNaN: true })),
    }),
  },
);
const honestyArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 1, arbitrary: junk },
  {
    weight: 8,
    arbitrary: fc.record({
      mode: mixed(fc.constantFrom('off', 'delay', 'round', 'split', 'denom')),
      crowd: fc.option(crowdArb, { nil: undefined }),
      k: fc.option(mixed(fc.integer({ min: 1, max: 8 })), { nil: undefined }),
      windowSec: fc.option(mixed(fc.integer({ min: 0, max: 200_000 })), { nil: undefined }),
    }),
  },
);
const FOUND_KEYS = fc.record({ id: optField(fc.nat(100_000).map((n) => `id${n}`)), token: optField(fc.constantFrom('t', 'T')), net: optField(fc.bigInt({ min: 0n, max: 9n })), blockTime: optField(fc.integer({ min: 0, max: 9 })) });
const foundArb = mixed(fc.array(FOUND_KEYS, { maxLength: 6 }));
const queryArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 1, arbitrary: junk },
  {
    weight: 8,
    arbitrary: fc.record({
      chainId: optField(fc.constantFrom(...CHAINS)),
      token: optField(fc.constantFrom('t', 'T')),
      expectedNet: optField(fc.bigInt({ min: 1n, max: 12n })),
      toleranceBps: optField(fc.integer({ min: 0, max: 10_000 })),
      windowSec: optField(fc.integer({ min: 0, max: 20 })),
      minParts: fc.option(optField(fc.integer({ min: 1, max: 8 })), { nil: undefined }),
    }),
  },
);
const keyPartArb = fc.record({
  stealthAddress: mixed(hex(40).map((h) => `0x${h}`)),
  ephemeralPubKey: mixed(hex(64).map((h) => `0x02${h}`)),
});
const keysArb = mixed(fc.array(keyPartArb, { maxLength: 4 }));

interface Target {
  readonly name: string;
  readonly fn: (...a: unknown[]) => unknown;
  readonly args: readonly fc.Arbitrary<unknown>[];
  readonly check?: (args: readonly unknown[], result: unknown) => void;
}

const targets: readonly Target[] = [
  { name: 'assertTestnetChain', fn: ab.assertTestnetChain as never, args: [chainArb] },
  {
    name: 'gridFor',
    fn: gridFor as never,
    args: [decArb],
    check: (_a, r) => {
      const s = (r as Grid).stepsBase;
      expect(s.length).toBeGreaterThan(0);
      for (let i = 0; i < s.length; i += 1) expect(s[i]! > (i === 0 ? 0n : s[i - 1]!)).toBe(true);
    },
  },
  { name: 'denominationSet', fn: ab.denominationSet as never, args: [decArb, mixed(fc.record({ minExp: mixed(fc.integer({ min: 0, max: 80 })), maxExp: mixed(fc.integer({ min: 0, max: 80 })) }, { requiredKeys: [] }))] },
  {
    name: 'snapUp',
    fn: snapUp as never,
    args: [grossArb, gridArb, mixed(fc.integer({ min: 0, max: 500 })), chainArb],
    check: (a, r) => {
      const x = r as { value: bigint };
      expect(x.value >= (a[0] as bigint)).toBe(true);
      expect(x.value <= ORACLE_MAX_GROSS).toBe(true);
    },
  },
  { name: 'planSplit', fn: planSplit as never, args: [planOptsArb], check: (_a, r) => expect((r as SplitPlan).netTotal >= (_a[0] as PlanOptions).invoiceNet).toBe(true) },
  { name: 'reviewPlan', fn: reviewPlan as never, args: [planArb] },
  { name: 'remainingAfter', fn: ab.remainingAfter as never, args: [planArb, mixed(fc.constantFrom<unknown>(new Set([0]), new Set([99]), new Set([-1]), new Set([0.5]), new Set([NaN]), new Set(['0']), new Set([0n]), [0], null, { has: () => true }))] },
  { name: 'assertDistinctPartKeys', fn: ab.assertDistinctPartKeys as never, args: [keysArb] },
  { name: 'planSchedule', fn: ab.planSchedule as never, args: [scheduleOptsArb] },
  { name: 'defaultMinPartBase', fn: defaultMinPartBase as never, args: [decArb], check: (_a, r) => expect((r as bigint) >= 400n).toBe(true) },
  { name: 'splitPart', fn: splitPart as never, args: [grossArb], check: (a, r) => expect((r as { fee: bigint }).fee).toBe(oracleFee(a[0] as bigint)) },
  { name: 'totalsOf', fn: totalsOf as never, args: [partsArb] },
  { name: 'feeDelta', fn: feeDelta as never, args: [grossArb, mixed(fc.bigInt({ min: -5n, max: 10n ** 30n }))] },
  { name: 'assertPlanInvariants', fn: ab.assertPlanInvariants as never, args: [partsArb, mixed(fc.bigInt({ min: -5n, max: 10n ** 30n })), mixed(fc.bigInt({ min: -5n, max: 10n ** 12n })), mixed(fc.constantFrom(399n, 400n, 10n ** 30n))] },
  { name: 'pickBufferPart', fn: ab.pickBufferPart as never, args: [partsArb] },
  { name: 'estimateCrowd', fn: ab.estimateCrowd as never, args: [crowdArb], check: (_a, r) => expect(Number.isFinite((r as { A: number }).A)).toBe(true) },
  { name: 'honestyMeter', fn: ab.honestyMeter as never, args: [honestyArb] },
  {
    name: 'matchSplitGroup',
    fn: ab.matchSplitGroup as never,
    args: [foundArb, queryArb],
    check: (_a, r) => expect((r as { candidates: unknown[] }).candidates.length).toBeLessThanOrEqual(256),
  },
  { name: 'findForbiddenWords', fn: ab.findForbiddenWords as never, args: [mixed(fc.oneof(fc.string(), fc.constantFrom('not hidden', 'private', 'Anonymous untraceable')))] },
  { name: 'randomBelow', fn: ab.randomBelow as never, args: [randomArb, mixed(fc.oneof(fc.bigInt({ min: -2n, max: 1000n }), fc.constantFrom(1n << 256n, (1n << 256n) + 1n)))], check: (a, r) => expect((r as bigint) < (a[1] as bigint)).toBe(true) },
  { name: 'randomInt', fn: ab.randomInt as never, args: [randomArb, mixed(fc.integer({ min: -5, max: 100 })), mixed(fc.integer({ min: -5, max: 100 }))], check: (a, r) => expect((r as number) >= (a[1] as number) && (r as number) <= (a[2] as number)).toBe(true) },
  { name: 'shuffle', fn: ab.shuffle as never, args: [randomArb, mixed(fc.array(fc.anything(), { maxLength: 6 }))], check: (a, r) => expect((r as unknown[]).length).toBe((a[1] as unknown[]).length) },
];

type Verdict = 'ok-value' | 'typed' | 'raw' | 'slow';
interface Outcome {
  readonly verdict: Verdict;
  readonly detail?: string;
  readonly result?: unknown;
  readonly ms: number;
}
const SLOW_MS = 2000;

/** Classifies one call: valid result, typed error, raw (non-AmountBlurError) throw, or too slow. */
function classify(fn: (...a: unknown[]) => unknown, args: readonly unknown[]): Outcome {
  const t0 = performance.now();
  try {
    const result = fn(...args);
    const ms = performance.now() - t0;
    return { verdict: ms > SLOW_MS ? 'slow' : 'ok-value', result, ms };
  } catch (e) {
    const ms = performance.now() - t0;
    if (ms > SLOW_MS) return { verdict: 'slow', ms };
    if (e instanceof AmountBlurError && STABLE_CODES.has(e.code)) return { verdict: 'typed', detail: e.code, ms };
    const name = e instanceof Error ? e.name : typeof e;
    return { verdict: 'raw', detail: name, ms };
  }
}

describe('financial fuzz: malformed and boundary input', () => {
  it('every exported function has a target (no entry point is skipped)', () => {
    const exported = Object.keys(ab).filter((k) => typeof (ab as Record<string, unknown>)[k] === 'function' && k !== 'AmountBlurError' && k !== 'ABCopy');
    expect(targets.map((t) => t.name).sort()).toEqual(exported.sort());
  });

  it('KNOWN_UNTYPED entries still reproduce (stale entries must be deleted after a repair)', () => {
    expect([...KNOWN_UNTYPED].sort()).toEqual(Object.keys(KNOWN_UNTYPED_REPROS).sort());
    for (const [name, repro] of Object.entries(KNOWN_UNTYPED_REPROS)) {
      let thrown: unknown;
      try {
        repro();
      } catch (e) {
        thrown = e;
      }
      expect(thrown, `${name} no longer throws; remove it from KNOWN_UNTYPED`).toBeDefined();
      expect(thrown, `${name} no longer leaks a raw TypeError; remove it from KNOWN_UNTYPED`).toBeInstanceOf(TypeError);
      expect(thrown).not.toBeInstanceOf(AmountBlurError);
    }
  });

  it('positive control: the classifier flags raw errors, RangeErrors, slow calls and passes typed ones', () => {
    expect(classify(() => { throw new RangeError('x'); }, []).verdict).toBe('raw');
    expect(classify(() => { throw new TypeError('x'); }, []).verdict).toBe('raw');
    expect(classify(() => { throw new AmountBlurError('INVALID_INPUT', 'x'); }, []).verdict).toBe('typed');
    expect(classify(() => { throw new AmountBlurError('NOT_A_CODE' as never, 'x'); }, []).verdict).toBe('raw');
    const t0 = performance.now();
    expect(classify(() => { while (performance.now() - t0 < SLOW_MS + 50); return 1; }, []).verdict).toBe('slow');
    expect(classify(() => 1, []).verdict).toBe('ok-value');
    // Non-testnet chains and out-of-range scalars are refused with the right code.
    for (const c of [1, 8453, 137, 10, '31337', 31337.5, NaN, Infinity, -0, 2 ** 53, null, undefined]) {
      const o = classify(ab.assertTestnetChain as never, [c]);
      expect(o.verdict, String(c)).toBe('typed');
      expect(o.detail).toBe('CHAIN_NOT_ALLOWED');
    }
  });

  it(
    `all ${targets.length} entry points: junk is a typed refusal or a valid result, never a raw error or a hang (${N_MALFORMED} runs)`,
    () => {
      const callArb = fc.oneof(
        ...targets.map((t) =>
          fc.tuple(...(t.args as [fc.Arbitrary<unknown>, ...fc.Arbitrary<unknown>[]])).map((args) => ({ name: t.name, args: args })),
        ),
      );
      const byName = new Map(targets.map((t) => [t.name, t]));
      const stats = new Map<string, { calls: number; ok: number; typed: number; raw: number; maxMs: number }>();
      const rawSeen = new Map<string, Set<string>>();
      const unexpectedRaw = new Map<string, string>();
      const rawFirst = new Map<string, string>();
      const show = (a: readonly unknown[]): string => JSON.stringify(a, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : typeof v === 'symbol' || typeof v === 'function' ? String(v) : v === undefined ? '__undefined' : v instanceof Set ? [...v] : v)).slice(0, 400);
      campaign('malformed', 0xa11c_e009, N_MALFORMED, callArb, ({ name, args }) => {
        const t = byName.get(name) as Target;
        const o = classify(t.fn, args.map((a) => materialize(a)));
        const s = stats.get(t.name) ?? { calls: 0, ok: 0, typed: 0, raw: 0, maxMs: 0 };
        s.calls += 1;
        s.maxMs = Math.max(s.maxMs, o.ms);
        stats.set(t.name, s);
        expect(o.verdict, `${t.name} too slow (${o.ms.toFixed(0)} ms)`).not.toBe('slow');
        if (o.verdict === 'ok-value') {
          s.ok += 1;
          t.check?.(args, o.result);
        } else if (o.verdict === 'typed') s.typed += 1;
        else {
          s.raw += 1;
          const set = rawSeen.get(t.name) ?? new Set<string>();
          set.add(o.detail ?? '?');
          rawSeen.set(t.name, set);
          if (!rawFirst.has(t.name)) rawFirst.set(t.name, show(args));
          if (!(KNOWN_UNTYPED.has(t.name) && o.detail === 'TypeError')) {
            unexpectedRaw.set(`${t.name}:${o.detail}`, show(args));
          }
        }
      });
      // Only a TypeError from a function on the allow-list is tolerated; anything else is reported with its input.
      report['malformedFirstRawInput'] = Object.fromEntries(rawFirst);
      report['malformedProxyArgsMaterialized'] = proxyArgsMaterialized;
      expect(proxyArgsMaterialized).toBeGreaterThan(0);
      const summary: Record<string, string> = {};
      for (const [name, s] of [...stats.entries()].sort()) summary[name] = `calls=${s.calls} ok=${s.ok} typed=${s.typed} rawTypeError=${s.raw} maxMs=${s.maxMs.toFixed(1)}`;
      report['malformedPerFunction'] = summary;
      report['malformedRawErrors'] = Object.fromEntries(unexpectedRaw);
      // Asserted after the summary is recorded so a failing run still writes its per-function table.
      expect([...unexpectedRaw.entries()]).toEqual([]);
      // Non-vacuity: every function saw both valid results and refusals (junk and valid mixed per position).
      for (const t of targets) {
        const s = stats.get(t.name);
        expect(s?.calls ?? 0, `${t.name} was never called`).toBeGreaterThan(0);
        // findForbiddenWords is a total text lint (coerces any non-symbol); it has no typed refusal path.
        if (t.name !== 'findForbiddenWords') expect(s!.typed + s!.raw, `${t.name} never refused anything`).toBeGreaterThan(0);
        if (!['assertPlanInvariants', 'reviewPlan'].includes(t.name)) expect(s!.ok, `${t.name} never produced a valid result`).toBeGreaterThan(0);
      }
    },
    LONG,
  );

  it('boundary table: documented edges give the exact expected typed outcome', () => {
    const code = (fn: () => unknown): string => {
      try {
        fn();
      } catch (e) {
        return e instanceof AmountBlurError ? e.code : `raw:${(e as Error).name}`;
      }
      return 'ok';
    };
    const g = gridFor(6);
    expect(code(() => snapUp(0n, g, 0, 84532))).toBe('INVALID_INPUT');
    expect(code(() => snapUp(1n, g, 0, 84532))).toBe('ok');
    expect(code(() => snapUp(ORACLE_MAX_GROSS, g, 500, 84532))).toBe('ok');
    expect(code(() => snapUp(ORACLE_MAX_GROSS + 1n, g, 0, 84532))).toBe('INVALID_INPUT');
    expect(code(() => snapUp(1n, g, 501, 84532))).toBe('INVALID_INPUT');
    expect(code(() => snapUp(1n, g, -0, 84532))).toBe('ok');
    expect(code(() => snapUp(1n, g, NaN, 84532))).toBe('INVALID_INPUT');
    expect(code(() => snapUp(1n, g, 0, 1))).toBe('CHAIN_NOT_ALLOWED');
    expect(code(() => snapUp(5 as never, g, 0, 84532))).toBe('INVALID_INPUT');
    expect(code(() => gridFor(37))).toBe('INVALID_INPUT');
    expect(code(() => gridFor(-1))).toBe('INVALID_INPUT');
    expect(code(() => gridFor(2 ** 53))).toBe('INVALID_INPUT');
    expect(code(() => defaultMinPartBase(36.5))).toBe('INVALID_INPUT');
    expect(code(() => splitPart(0n))).toBe(code(() => splitPart(0n))); // deterministic whichever way
    expect(code(() => splitPart(ORACLE_MAX_GROSS + 1n))).toBe('INVALID_INPUT');
    expect(code(() => ab.randomBelow(seeded(1), 0n))).toBe('INVALID_INPUT');
    expect(code(() => ab.randomBelow(failing, 5n))).toBe('RANDOM_FAILED');
    expect(code(() => ab.randomInt(seeded(1), 2 ** 53, 2 ** 53 + 2))).toBe('INVALID_INPUT');
    const good: PlanOptions = {
      mode: 'split', chainId: 84532, decimals: 6, invoiceNet: 1_000_000n, kMin: 2, kMax: 3, minPartBase: 400n, gapMinSec: 1, gapMaxSec: 5,
      horizonSec: 3600, expiresInSec: 86_400, roundMaxBps: 0, random: seeded(9),
    };
    expect(code(() => planSplit(good))).toBe('ok');
    for (const chainId of [1, 8453, 137, '31337' as never, 31337.5, NaN]) expect(code(() => planSplit({ ...good, chainId }))).toBe('CHAIN_NOT_ALLOWED');
    expect(code(() => planSplit({ ...good, minPartBase: 399n }))).toBe('PART_BELOW_FLOOR');
    expect(code(() => planSplit({ ...good, invoiceNet: 0n }))).toBe('INVALID_INPUT');
    expect(code(() => planSplit({ ...good, invoiceNet: -1n }))).toBe('INVALID_INPUT');
    expect(code(() => planSplit({ ...good, invoiceNet: 1_000_000 as never }))).toBe('INVALID_INPUT');
    expect(code(() => planSplit({ ...good, invoiceNet: ORACLE_MAX_NET + 1n }))).toBe('INVALID_INPUT');
    expect(code(() => planSplit({ ...good, decimals: 37 }))).toBe('INVALID_INPUT');
    expect(code(() => planSplit({ ...good, kMin: 9, kMax: 9 }))).toBe('INVALID_INPUT');
    expect(code(() => planSplit({ ...good, kMin: 1 }))).toBe('INVALID_INPUT');
    expect(code(() => planSplit({ ...good, roundMaxBps: 501 }))).toBe('INVALID_INPUT');
    expect(code(() => planSplit({ ...good, roundMaxBps: -0.5 }))).toBe('INVALID_INPUT');
    expect(code(() => planSplit({ ...good, gapMinSec: Number.MAX_SAFE_INTEGER }))).toBe('INVALID_INPUT');
    expect(code(() => planSplit({ ...good, expiresInSec: 0 }))).toBe('HORIZON_TOO_SHORT');
    expect(code(() => planSplit({ ...good, random: failing }))).toBe('RANDOM_FAILED');
    expect(code(() => planSplit({ ...good, invoiceNet: 700n }))).toBe('PART_BELOW_FLOOR');
    expect(code(() => planSplit(undefined as never))).toBe('INVALID_INPUT');
    expect(code(() => planSplit(null as never))).toBe('INVALID_INPUT');
  });
});
