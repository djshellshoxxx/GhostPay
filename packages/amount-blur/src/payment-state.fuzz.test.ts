import fc from 'fast-check';
import { writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { AmountBlurError } from './errors.js';
import { defaultMinPartBase, splitPart } from './fees.js';
import { planSplit, remainingAfter, type PlanOptions, type PlanProgress } from './split.js';
import type { PlannedPart, SplitPlan } from './types.js';
import { oracleCheckPlan, oracleNet, oracleRemaining, type OracleInputs, type OraclePlan } from './financial.oracle.testutil.js';
import { seeded } from './rng.testutil.js';

// GP-AMTSHAPE-FINAL seeded fuzz campaign: payment-state and partial-completion invariants.
// Default budgets are 1/25 of the full campaign (AMTSHAPE_FUZZ=full). Synthetic data only, fixed seeds.
// Evidence and rationale: docs/handoffs/GP-AMTSHAPE-FINAL/FUZZ.md.

const FULL = process.env.AMTSHAPE_FUZZ === 'full';
const budget = (full: number): number => (FULL ? full : Math.ceil(full / 25));
const LONG = FULL ? 3_600_000 : 60_000;

const N_STATE = budget(20_000);
const N_INVALID = budget(5_000);
const N_MUTATION = budget(5_000);

const report: Record<string, unknown> = {};
const started = Date.now();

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
    console.log(`AMTSHAPE_FUZZ payment-state ${text}`);
    const dir = process.env['AMTSHAPE_FUZZ_REPORT'];
    if (dir !== undefined && dir !== '') writeFileSync(`${dir}/payment-state.json`, text);
  }
});

const big256 = fc.bigInt({ min: 0n, max: (1n << 256n) - 1n });
const logUniform = (maxBits: number): fc.Arbitrary<bigint> =>
  fc.tuple(fc.integer({ min: 0, max: maxBits }), big256).map(([b, r]) => 1n + (r % (1n << BigInt(b))));

// ---------------------------------------------------------------------------------------------
// Plan generator
// ---------------------------------------------------------------------------------------------

const planRawArb = fc.record({
  seed: fc.integer({ min: 0, max: 0xffff_ffff }),
  decimals: fc.integer({ min: 0, max: 18 }),
  netLog: logUniform(120),
  kMin: fc.integer({ min: 2, max: 5 }),
  kSpan: fc.integer({ min: 0, max: 3 }),
  bps: fc.constantFrom(0, 100, 300),
  denom: fc.boolean(),
  pick: fc.array(fc.tuple(fc.integer({ min: 0, max: 4 }), fc.constantFrom(1n, 2n, 5n)), { minLength: 1, maxLength: 3 }),
  gapMin: fc.integer({ min: 0, max: 60 }),
  gapSpan: fc.integer({ min: 1, max: 600 }),
  horizon: fc.integer({ min: 3600, max: 7200 }),
  expiryExtra: fc.integer({ min: 0, max: 86_400 }),
});
type PlanRaw = typeof planRawArb extends fc.Arbitrary<infer T> ? T : never;

interface Built {
  readonly plan: SplitPlan;
  readonly inputs: OracleInputs;
  readonly invoiceNet: bigint;
  readonly expiresInSec: number;
  readonly usedDenom: boolean;
}

function buildPlan(r: PlanRaw): Built {
  const mpb = defaultMinPartBase(r.decimals);
  const kMax = Math.min(8, r.kMin + r.kSpan);
  const expiresInSec = r.horizon + 600 + r.expiryExtra;
  const make = (mode: 'split' | 'denom', invoiceNet: bigint): Built => {
    const opts: PlanOptions = {
      mode,
      chainId: 84532,
      decimals: r.decimals,
      invoiceNet,
      kMin: r.kMin,
      kMax,
      minPartBase: mpb,
      gapMinSec: r.gapMin,
      gapMaxSec: r.gapMin + r.gapSpan,
      horizonSec: r.horizon,
      expiresInSec,
      roundMaxBps: r.bps,
      random: seeded(r.seed),
    };
    const plan = planSplit(opts);
    const inputs: OracleInputs = {
      mode,
      decimals: r.decimals,
      invoiceNet,
      kMin: r.kMin,
      kMax,
      minPartBase: mpb,
      gapMinSec: r.gapMin,
      gapMaxSec: r.gapMin + r.gapSpan,
      horizonSec: r.horizon,
      expiresInSec,
      roundMaxBps: r.bps,
    };
    return { plan, inputs, invoiceNet, expiresInSec, usedDenom: mode === 'denom' };
  };
  const splitNet = r.netLog + 2n * BigInt(kMax) * mpb;
  if (r.denom) {
    let g = 0n;
    for (const [i, m] of r.pick) g += m * 10n ** BigInt(Math.max(0, r.decimals - 2) + i);
    try {
      return make('denom', oracleNet(g));
    } catch (e) {
      if (!(e instanceof AmountBlurError)) throw e; // documented refusal (CAP_EXCEEDED, floor, horizon): fall back to split
    }
  }
  return make('split', splitNet);
}

// ---------------------------------------------------------------------------------------------
// Progress checker (implementation is a parameter so mutants can be injected)
// ---------------------------------------------------------------------------------------------

type ProgressFn = (plan: SplitPlan, paid: ReadonlySet<number>, observations: readonly number[]) => PlanProgress;
const realProgress: ProgressFn = (plan, paid) => remainingAfter(plan, paid);

function progressViolations(fn: ProgressFn, plan: SplitPlan, paid: ReadonlySet<number>, observations: readonly number[]): string[] {
  const v: string[] = [];
  const snapshot = [...paid];
  let r: PlanProgress;
  try {
    r = fn(plan, new Set(paid), observations);
  } catch (e) {
    return [`threw ${(e as Error).name}`];
  }
  const o = oracleRemaining(plan, paid);
  if (r.paidGross !== o.paidGross) v.push(`paidGross ${r.paidGross} != oracle ${o.paidGross}`);
  if (r.unpaidGross !== o.unpaidGross) v.push(`unpaidGross ${r.unpaidGross} != oracle ${o.unpaidGross}`);
  if (JSON.stringify(r.unpaidIndexes) !== JSON.stringify(o.unpaidIndexes)) v.push(`unpaidIndexes ${JSON.stringify(r.unpaidIndexes)} != ${JSON.stringify(o.unpaidIndexes)}`);
  if (r.paidGross + r.unpaidGross !== plan.grossTotal) v.push('paidGross + unpaidGross != grossTotal');
  if (r.paidGross > plan.grossTotal) v.push('paidGross above grossTotal');
  for (const i of r.unpaidIndexes) if (paid.has(i)) v.push(`unpaid index ${i} is paid`);
  if (r.unpaidIndexes.length + paid.size !== plan.parts.length) v.push('paid + unpaid count != k');
  for (let i = 1; i < r.unpaidIndexes.length; i += 1) if ((r.unpaidIndexes[i] as number) <= (r.unpaidIndexes[i - 1] as number)) v.push('unpaidIndexes not ascending');
  if (paid.size === plan.parts.length && (r.unpaidGross !== 0n || r.paidGross !== plan.grossTotal)) v.push('all paid but not complete');
  if (snapshot.join() !== [...paid].join()) v.push('paid set mutated');
  return v;
}

/** Seller-side truth (test-local, no new API): the invoice is settled only once paid nets reach the invoice net. */
function sellerStatus(plan: SplitPlan, paid: ReadonlySet<number>, invoiceNet: bigint): 'settled' | 'unresolved' {
  let paidNet = 0n;
  for (const p of plan.parts) if (paid.has(p.index)) paidNet += oracleNet(p.gross);
  return paidNet >= invoiceNet ? 'settled' : 'unresolved';
}

/** Stale preview check: the shown fee and net must equal a fresh recomputation from the part gross. */
function previewStale(p: Pick<PlannedPart, 'gross' | 'fee' | 'net'>): boolean {
  const s = splitPart(p.gross);
  return s.fee !== p.fee || s.net !== p.net || p.fee + p.net !== p.gross;
}

// ---------------------------------------------------------------------------------------------
// State machine campaign
// ---------------------------------------------------------------------------------------------

type Ev =
  | { readonly t: 'pay'; readonly i: number }
  | { readonly t: 'dup'; readonly i: number }
  | { readonly t: 'cancel' }
  | { readonly t: 'tick'; readonly ms: number }
  | { readonly t: 'stale'; readonly i: number };

const evArb: fc.Arbitrary<Ev> = fc.oneof(
  { weight: 6, arbitrary: fc.nat(1000).map((i): Ev => ({ t: 'pay', i })) },
  { weight: 3, arbitrary: fc.nat(1000).map((i): Ev => ({ t: 'dup', i })) },
  { weight: 1, arbitrary: fc.constant<Ev>({ t: 'cancel' }) },
  { weight: 3, arbitrary: fc.integer({ min: 0, max: 1_800_000 }).map((ms): Ev => ({ t: 'tick', ms })) },
  { weight: 2, arbitrary: fc.nat(1000).map((i): Ev => ({ t: 'stale', i })) },
);

const scenarioArb = fc.record({ raw: planRawArb, events: fc.array(evArb, { minLength: 0, maxLength: 30 }) });

const coverage = { sequences: 0, events: 0, pays: 0, duplicates: 0, cancelsThenPay: 0, expiredRefusals: 0, partialUnresolved: 0, settledEarly: 0, completed: 0, denomPlans: 0, expiredUnpaidAtEnd: 0 };

function runScenario(raw: PlanRaw, events: readonly Ev[]): void {
  const b = buildPlan(raw);
  const { plan } = b;
  const k = plan.parts.length;
  expect(oracleCheckPlan(plan, b.inputs)).toEqual([]);
  coverage.sequences += 1;
  if (b.usedDenom) coverage.denomPlans += 1;
  const planSnapshot = JSON.stringify(plan, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));
  const paid = new Set<number>();
  const observations: number[] = [];
  let cancelled = false;
  let clockMs = 0;
  let prevPaidGross = 0n;
  let settledBefore = false;

  const check = (): void => {
    const v = progressViolations(realProgress, plan, paid, observations);
    expect(v).toEqual([]);
    const r = remainingAfter(plan, paid);
    expect(r.paidGross >= prevPaidGross).toBe(true); // monotone
    prevPaidGross = r.paidGross;
    // Expired unpaid parts stay unpaid: never silently counted as paid or dropped.
    for (const p of plan.parts) {
      const expired = !paid.has(p.index) && clockMs > p.deadlineOffsetMs;
      if (expired) expect(r.unpaidIndexes).toContain(p.index);
    }
    // Seller-side truth.
    const status = sellerStatus(plan, paid, b.invoiceNet);
    const partsPaidNet = [...paid].reduce((a, i) => a + (plan.parts[i] as PlannedPart).net, 0n);
    expect(partsPaidNet).toBe([...paid].reduce((a, i) => a + oracleNet((plan.parts[i] as PlannedPart).gross), 0n));
    if (r.unpaidIndexes.length > 0 && partsPaidNet < b.invoiceNet) {
      expect(status).toBe('unresolved');
      if (paid.size > 0) coverage.partialUnresolved += 1;
    }
    if (partsPaidNet >= b.invoiceNet) {
      expect(status).toBe('settled');
      if (r.unpaidIndexes.length > 0) coverage.settledEarly += 1;
    }
    if (settledBefore) expect(status).toBe('settled'); // paying more never un-settles
    settledBefore = status === 'settled';
    if (paid.size === k) {
      expect(status).toBe('settled'); // all parts paid: netTotal >= invoiceNet
      expect(r.unpaidIndexes).toEqual([]);
    }
  };

  check();
  for (const e of events) {
    coverage.events += 1;
    if (e.t === 'pay') {
      const i = e.i % k;
      const part = plan.parts[i] as PlannedPart;
      if (cancelled) coverage.cancelsThenPay += 1; // a stopped plan is never resumed automatically: not paid
      else if (clockMs > part.deadlineOffsetMs) coverage.expiredRefusals += 1; // the router would refuse after the deadline
      else {
        const before = paid.size;
        paid.add(i);
        observations.push(i);
        if (paid.size > before) coverage.pays += 1;
      }
    } else if (e.t === 'dup') {
      if (paid.size > 0) {
        const i = [...paid][e.i % paid.size] as number;
        const before = remainingAfter(plan, paid);
        paid.add(i); // the scanner sees the same payment again
        observations.push(i);
        coverage.duplicates += 1;
        expect(remainingAfter(plan, paid)).toEqual(before); // no double count
      }
    } else if (e.t === 'cancel') {
      cancelled = true;
    } else if (e.t === 'tick') {
      clockMs += e.ms;
    } else {
      const part = plan.parts[e.i % k] as PlannedPart;
      expect(previewStale(part)).toBe(false);
    }
    check();
  }
  if (paid.size === k) coverage.completed += 1;
  for (const p of plan.parts) if (!paid.has(p.index) && clockMs > p.deadlineOffsetMs) coverage.expiredUnpaidAtEnd += 1;
  // The plan was never mutated by any of the above.
  expect(JSON.stringify(plan, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v))).toBe(planSnapshot);
}

describe('payment-state fuzz: random plans and event sequences', () => {
  it(
    `remainingAfter matches the independent oracle through pay / duplicate / cancel / expiry / stale-preview sequences (${N_STATE} runs)`,
    () => {
      campaign('stateMachine', 0xc0de_0001, N_STATE, scenarioArb, (s) => runScenario(s.raw, s.events));
      report['stateMachineCoverage'] = coverage;
      // Non-vacuity: every event class and outcome happened.
      expect(coverage.pays).toBeGreaterThan(0);
      expect(coverage.duplicates).toBeGreaterThan(0);
      expect(coverage.cancelsThenPay).toBeGreaterThan(0);
      expect(coverage.expiredRefusals).toBeGreaterThan(0);
      expect(coverage.partialUnresolved).toBeGreaterThan(0);
      expect(coverage.settledEarly).toBeGreaterThan(0);
      expect(coverage.completed).toBeGreaterThan(0);
      expect(coverage.denomPlans).toBeGreaterThan(0);
      expect(coverage.expiredUnpaidAtEnd).toBeGreaterThan(0);
    },
    LONG,
  );
});

// ---------------------------------------------------------------------------------------------
// Invalid indexes, tampered plans, frozen plans
// ---------------------------------------------------------------------------------------------

const BAD_INDEXES: readonly unknown[] = [-1, 1.5, -0.5, NaN, Infinity, -Infinity, 2 ** 53, Number.MAX_SAFE_INTEGER, 1e21, '0', 0n, null, undefined, {}, true];

const invalidArb = fc.record({
  raw: planRawArb,
  bad: fc.integer({ min: 0, max: BAD_INDEXES.length + 2 }),
  validPaid: fc.array(fc.nat(100), { maxLength: 4 }),
  nonSet: fc.integer({ min: 0, max: 6 }),
  tamper: fc.integer({ min: 0, max: 6 }),
  a: fc.nat(100),
  b: fc.nat(100),
});

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return e instanceof AmountBlurError ? e.code : `raw:${(e as Error).name}`;
  }
  return 'ok';
};

describe('payment-state fuzz: invalid indexes, tampered plans, immutability', () => {
  it(
    `out-of-range / non-integer / negative indexes, non-Set inputs and tampered plans are INVALID_INPUT (${N_INVALID} runs)`,
    () => {
      let tamperedChecked = 0;
      let badIndexChecked = 0;
      campaign('invalidAndTampered', 0xc0de_0002, N_INVALID, invalidArb, (c) => {
        const { plan } = buildPlan(c.raw);
        const k = plan.parts.length;
        const okSet = new Set(c.validPaid.map((i) => i % k));
        expect(codeOf(() => remainingAfter(plan, okSet))).toBe('ok'); // control: valid input is accepted
        // 1. bad index mixed into an otherwise valid set
        const badSet = new Set<unknown>(okSet);
        if (c.bad < BAD_INDEXES.length) badSet.add(BAD_INDEXES[c.bad]);
        else badSet.add(k + (c.bad - BAD_INDEXES.length) * 7 + c.a); // out of range above
        expect(codeOf(() => remainingAfter(plan, badSet as Set<number>))).toBe('INVALID_INPUT');
        badIndexChecked += 1;
        // 2. paid is not a Set
        const nonSets: unknown[] = [[...okSet], new Map(), null, undefined, {}, 0, 'abc', new WeakSet(), { has: () => true, [Symbol.iterator]: () => [][Symbol.iterator]() }];
        expect(codeOf(() => remainingAfter(plan, nonSets[c.nonSet % nonSets.length] as Set<number>))).toBe('INVALID_INPUT');
        // 3. tampered plans (index does not match position)
        const i = c.a % k;
        const j = (i + 1 + (c.b % (k - 1))) % k;
        const parts = plan.parts.map((p) => ({ ...p }));
        switch (c.tamper) {
          case 0:
            parts[i] = { ...(parts[i] as PlannedPart), index: j };
            break;
          case 1:
            parts[i] = { ...(parts[i] as PlannedPart), index: -1 };
            break;
          case 2:
            parts[i] = { ...(parts[i] as PlannedPart), index: i + 0.5 };
            break;
          case 3:
            parts.reverse(); // order changed, indexes kept: positions no longer match
            break;
          case 4:
            parts[j] = { ...(parts[i] as PlannedPart) }; // duplicate part (duplicate index at another position)
            break;
          case 5:
            parts[i] = { ...(parts[i] as PlannedPart), index: undefined as never };
            break;
          default:
            [parts[i], parts[j]] = [parts[j] as PlannedPart, parts[i] as PlannedPart]; // swapped positions
            break;
        }
        const tampered: SplitPlan = { ...plan, parts };
        // reverse() of a palindromic index list cannot happen for k >= 2 (indexes are 0..k-1 ascending).
        expect(codeOf(() => remainingAfter(tampered, okSet))).toBe('INVALID_INPUT');
        tamperedChecked += 1;
        // The unmutated copy still passes, so the refusal is caused by the tampering only.
        expect(codeOf(() => remainingAfter({ ...plan, parts: plan.parts.map((p) => ({ ...p })) }, okSet))).toBe('ok');
      });
      report['invalidCoverage'] = { badIndexChecked, tamperedChecked };
    },
    LONG,
  );

  it(
    `frozen plans cannot be mutated and remainingAfter never mutates its inputs or shares result arrays (${N_INVALID} runs)`,
    () => {
      campaign('frozenPlan', 0xc0de_0003, N_INVALID, fc.record({ raw: planRawArb, paid: fc.array(fc.nat(100), { maxLength: 8 }) }), (c) => {
        const { plan } = buildPlan(c.raw);
        const before = JSON.stringify(plan, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));
        expect(Object.isFrozen(plan)).toBe(true);
        expect(Object.isFrozen(plan.parts)).toBe(true);
        for (const p of plan.parts) expect(Object.isFrozen(p)).toBe(true);
        // ES modules are strict: writes to frozen objects throw TypeError; either way nothing may change.
        const attempts: (() => void)[] = [
          () => void ((plan as { grossTotal: bigint }).grossTotal = 0n),
          () => void ((plan as { parts: unknown }).parts = []),
          () => void ((plan as { overpayNet: bigint }).overpayNet = -1n),
          () => void (plan.parts as PlannedPart[]).push(plan.parts[0] as PlannedPart),
          () => void (plan.parts as PlannedPart[]).pop(),
          () => void ((plan.parts as PlannedPart[]).length = 0),
          () => void ((plan.parts as PlannedPart[])[0] = plan.parts[1] as PlannedPart),
          () => void ((plan.parts[0] as { gross: bigint }).gross = 1n),
          () => void ((plan.parts[0] as { index: number }).index = 9),
          () => void ((plan.parts[0] as { fee: bigint }).fee = 0n),
          () => void delete (plan.parts[0] as { net?: bigint }).net,
          () => void Object.defineProperty(plan.parts[0] as object, 'gross', { value: 5n }),
          () => void Object.assign(plan, { snapSlackGross: 12345n }),
        ];
        let threw = 0;
        for (const a of attempts) {
          try {
            a();
          } catch (e) {
            expect(e).toBeInstanceOf(TypeError);
            threw += 1;
          }
        }
        expect(threw).toBe(attempts.length); // strict mode: every attempt is refused loudly
        expect(JSON.stringify(plan, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v))).toBe(before);
        // remainingAfter leaves the paid set alone and returns fresh arrays.
        const paid = new Set(c.paid.map((i) => i % plan.parts.length));
        const copy = [...paid];
        const r1 = remainingAfter(plan, paid);
        expect([...paid]).toEqual(copy);
        (r1.unpaidIndexes as number[]).push(999);
        const r2 = remainingAfter(plan, paid);
        expect(r2.unpaidIndexes).not.toContain(999);
        expect(JSON.stringify(plan, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v))).toBe(before);
      });
    },
    LONG,
  );
});

// ---------------------------------------------------------------------------------------------
// Mutation checks (positive controls)
// ---------------------------------------------------------------------------------------------

const BROKEN_PROGRESS: Record<string, ProgressFn> = {
  'paidGross + 1': (p, s) => {
    const r = remainingAfter(p, s);
    return { ...r, paidGross: r.paidGross + 1n };
  },
  'unpaidGross - 1': (p, s) => {
    const r = remainingAfter(p, s);
    return { ...r, unpaidGross: r.unpaidGross - 1n };
  },
  'paid index also listed unpaid': (p, s) => {
    const r = remainingAfter(p, s);
    const first = [...s][0];
    return first === undefined ? r : { ...r, unpaidIndexes: [...r.unpaidIndexes, first].sort((a, b) => a - b) };
  },
  'drops the last unpaid index': (p, s) => {
    const r = remainingAfter(p, s);
    return { ...r, unpaidIndexes: r.unpaidIndexes.slice(0, -1) };
  },
  'unpaid indexes descending': (p, s) => {
    const r = remainingAfter(p, s);
    return { ...r, unpaidIndexes: [...r.unpaidIndexes].reverse() };
  },
  'counts net instead of gross': (p, s) => {
    const r = remainingAfter(p, s);
    let net = 0n;
    for (const part of p.parts) if (s.has(part.index)) net += part.net;
    return { ...r, paidGross: net };
  },
  'double counts duplicate observations': (p, s, obs) => {
    const r = remainingAfter(p, s);
    let g = 0n;
    for (const i of obs) g += (p.parts[i] as PlannedPart).gross;
    return { ...r, paidGross: g, unpaidGross: p.grossTotal - g };
  },
  'ignores paid set (nothing paid)': (p) => remainingAfter(p, new Set()),
  'complete too early (last part ignored)': (p, s) => remainingAfter(p, new Set([...s].filter((i) => i !== p.parts.length - 1))),
};

type PlanMutant = (plan: SplitPlan, i: OracleInputs) => { plan: OraclePlan; inputs: OracleInputs };
const refrozen = (p: Record<string, unknown> & { parts: readonly object[] }): OraclePlan =>
  Object.freeze({ ...p, parts: Object.freeze(p.parts.map((x) => Object.freeze({ ...x }))) }) as unknown as OraclePlan;
const patched = (plan: SplitPlan, idx: number, patch: Record<string, unknown>): OraclePlan =>
  refrozen({ ...plan, parts: plan.parts.map((x, i) => (i === idx ? { ...x, ...patch } : x)) });

const PLAN_MUTANTS: Record<string, PlanMutant> = {
  'fee+1': (p, i) => ({ plan: patched(p, 0, { fee: p.parts[0]!.fee + 1n }), inputs: i }),
  'net-1': (p, i) => ({ plan: patched(p, 0, { net: p.parts[0]!.net - 1n }), inputs: i }),
  'gross+1': (p, i) => ({ plan: patched(p, 0, { gross: p.parts[0]!.gross + 1n }), inputs: i }),
  'slack-1': (p, i) => ({ plan: refrozen({ ...p, snapSlackGross: p.snapSlackGross - 1n }), inputs: i }),
  'duplicate index': (p, i) => ({ plan: patched(p, 1, { index: 0 }), inputs: i }),
};

describe('payment-state fuzz: mutation checks (positive controls)', () => {
  it(
    `broken progress implementations are detected, plan mutants are rejected, stale previews are flagged (${N_MUTATION} runs)`,
    () => {
      const progressKills: Record<string, number> = {};
      const planKills: Record<string, number> = {};
      const planAttempts: Record<string, number> = {};
      const staleKills: Record<string, number> = {};
      campaign(
        'mutation',
        0xc0de_0004,
        N_MUTATION,
        fc.record({ raw: planRawArb, picks: fc.array(fc.nat(100), { maxLength: 10 }) }),
        (c) => {
          const b = buildPlan(c.raw);
          const { plan } = b;
          const k = plan.parts.length;
          // Observations may repeat; the paid set is their de-duplicated view.
          const observations = c.picks.map((i) => i % k);
          const paid = new Set(observations);
          expect(progressViolations(realProgress, plan, paid, observations)).toEqual([]);
          for (const [name, fn] of Object.entries(BROKEN_PROGRESS)) {
            if (progressViolations(fn, plan, paid, observations).length > 0) progressKills[name] = (progressKills[name] ?? 0) + 1;
          }
          // Plan mutants against the oracle (the unmutated frozen clone passes).
          const clean = refrozen({ ...plan });
          expect(oracleCheckPlan(clean, b.inputs)).toEqual([]);
          for (const [name, m] of Object.entries(PLAN_MUTANTS)) {
            const mm = m(plan, b.inputs);
            planAttempts[name] = (planAttempts[name] ?? 0) + 1;
            if (oracleCheckPlan(mm.plan, mm.inputs).length > 0) planKills[name] = (planKills[name] ?? 0) + 1;
          }
          // duplicate index is also refused by remainingAfter itself.
          const dup = PLAN_MUTANTS['duplicate index']!(plan, b.inputs).plan;
          expect(codeOf(() => remainingAfter(dup, new Set()))).toBe('INVALID_INPUT');
          // Stale previews: a preview recomputed from a different gross must not match the stored fee/net.
          const p0 = plan.parts[0] as PlannedPart;
          expect(previewStale(p0)).toBe(false);
          const stale: Record<string, Pick<PlannedPart, 'gross' | 'fee' | 'net'>> = {
            'fee+1': { gross: p0.gross, fee: p0.fee + 1n, net: p0.net },
            'net-1': { gross: p0.gross, fee: p0.fee, net: p0.net - 1n },
            'gross+1': { gross: p0.gross + 1n, fee: p0.fee, net: p0.net },
            'gross-1': { gross: p0.gross - 1n, fee: p0.fee, net: p0.net },
          };
          for (const [name, p] of Object.entries(stale)) if (previewStale(p)) staleKills[name] = (staleKills[name] ?? 0) + 1;
        },
      );
      // Wrong seller-side status mutant: "settled as soon as anything is paid" must disagree with the truth.
      let statusMutantKills = 0;
      let statusChecks = 0;
      fc.assert(
        fc.property(fc.record({ raw: planRawArb, picks: fc.array(fc.nat(100), { minLength: 1, maxLength: 3 }) }), (c) => {
          const b = buildPlan(c.raw);
          const paid = new Set(c.picks.map((i) => i % b.plan.parts.length));
          statusChecks += 1;
          const truth = sellerStatus(b.plan, paid, b.invoiceNet);
          const wrong = paid.size > 0 ? 'settled' : 'unresolved';
          if (truth !== wrong) statusMutantKills += 1;
        }),
        { seed: 0xc0de_0005, numRuns: N_MUTATION },
      );
      report['mutantKills'] = { progress: progressKills, plan: planKills, planAttempts, stalePreview: staleKills, sellerStatus: `${statusMutantKills}/${statusChecks}` };
      for (const name of Object.keys(BROKEN_PROGRESS)) expect(progressKills[name] ?? 0, `progress mutant "${name}" survived`).toBeGreaterThan(0);
      for (const name of Object.keys(PLAN_MUTANTS)) expect(planKills[name] ?? 0, `plan mutant "${name}" survived`).toBe(planAttempts[name]);
      for (const name of ['fee+1', 'net-1', 'gross+1', 'gross-1']) expect(staleKills[name] ?? 0, `stale mutant "${name}" survived`).toBe(N_MUTATION);
      expect(statusMutantKills).toBeGreaterThan(0);
    },
    LONG,
  );
});
