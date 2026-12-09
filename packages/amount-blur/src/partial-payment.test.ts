import { describe, expect, it } from 'vitest';
import { AmountBlurError } from './errors.js';
import * as api from './index.js';
import { ABCopy, AB_NOT_PROTECTED, findForbiddenWords } from './copy.js';
import { assertPlanInvariants, splitPart } from './fees.js';
import { matchSplitGroup, type FoundPayment } from './group.js';
import { planSplit, remainingAfter, reviewPlan, type PlanOptions } from './split.js';
import type { PlannedPart, SplitPlan } from './types.js';
import { oracleCheckPlan, oracleRemaining } from './financial.oracle.testutil.js';
import type { RandomSource } from './random.js';
import { seeded } from './rng.testutil.js';

// GP-AMTSHAPE-FINAL cancellation and partial-payment qualification. Deterministic examples, synthetic data,
// fixed seeds. Nothing here signs, sends or schedules anything: the library only plans and accounts.

const base = (o: Partial<PlanOptions> = {}): PlanOptions => ({
  mode: 'split',
  chainId: 84532,
  decimals: 6,
  invoiceNet: 104_370_000n,
  kMin: 5,
  kMax: 5,
  minPartBase: 10_000n,
  gapMinSec: 120,
  gapMaxSec: 900,
  horizonSec: 3600,
  expiresInSec: 86_400,
  roundMaxBps: 100,
  random: seeded(7),
  ...o,
});

const SEEDS = [1, 2, 3, 11, 42, 99, 2026, 31337];

function planFor(seed: number, o: Partial<PlanOptions> = {}): { plan: SplitPlan; opts: PlanOptions } {
  const opts = base({ random: seeded(seed), ...o });
  return { plan: planSplit(opts), opts };
}

const sumNet = (plan: SplitPlan, idx: Iterable<number>): bigint => {
  let n = 0n;
  for (const i of idx) n += (plan.parts[i] as PlannedPart).net;
  return n;
};

describe('interrupted payment sequences', () => {
  it('stopping after j of k parts: paid/unpaid totals and unpaidIndexes agree with the oracle', () => {
    for (const seed of SEEDS) {
      const { plan } = planFor(seed);
      const k = plan.parts.length;
      for (let j = 0; j <= k; j += 1) {
        const paid = new Set<number>();
        for (let i = 0; i < j; i += 1) paid.add(i);
        const r = remainingAfter(plan, paid);
        expect(r).toEqual(oracleRemaining(plan, paid));
        expect(r.paidGross + r.unpaidGross).toBe(plan.grossTotal);
        expect(r.unpaidIndexes).toEqual(Array.from({ length: k - j }, (_, n) => j + n));
      }
    }
  });

  it('stopping at any subset: resuming only the unpaid parts never exceeds grossTotal', () => {
    const { plan } = planFor(5);
    const k = plan.parts.length;
    for (let mask = 0; mask < 1 << k; mask += 1) {
      const paid = new Set<number>();
      for (let i = 0; i < k; i += 1) if (mask & (1 << i)) paid.add(i);
      const r = remainingAfter(plan, paid);
      let resumed = r.paidGross;
      for (const i of r.unpaidIndexes) resumed += (plan.parts[i] as PlannedPart).gross;
      expect(resumed).toBe(plan.grossTotal);
      expect(resumed <= plan.grossTotal).toBe(true);
      for (const i of r.unpaidIndexes) expect(paid.has(i)).toBe(false);
    }
  });
});

describe('remaining balance', () => {
  it('unpaidGross equals the sum of unpaid part grosses and nets add up to the invoice net bound', () => {
    for (const seed of SEEDS) {
      const { plan, opts } = planFor(seed);
      const k = plan.parts.length;
      for (let j = 0; j <= k; j += 1) {
        const paid = new Set(Array.from({ length: j }, (_, i) => i));
        const r = remainingAfter(plan, paid);
        const direct = r.unpaidIndexes.reduce((a, i) => a + (plan.parts[i] as PlannedPart).gross, 0n);
        expect(r.unpaidGross).toBe(direct);
        const received = sumNet(plan, paid);
        const outstanding = sumNet(plan, r.unpaidIndexes);
        expect(received + outstanding).toBe(plan.netTotal);
        // Seller net received so far never exceeds what the full plan delivers.
        expect(received <= plan.netTotal).toBe(true);
        if (j < k) expect(received < plan.netTotal).toBe(true);
        expect(plan.netTotal >= opts.invoiceNet).toBe(true);
      }
    }
  });

  it('is order independent: the same paid set yields the same figures however it was built', () => {
    const { plan } = planFor(3);
    const a = remainingAfter(plan, new Set([4, 0, 2]));
    const b = remainingAfter(plan, new Set([0, 2, 4]));
    expect(a).toEqual(b);
  });
});

describe('duplicate observations', () => {
  it('a duplicate observation of one part cannot count twice (Set semantics)', () => {
    const { plan } = planFor(8);
    const once = remainingAfter(plan, new Set([1]));
    const observed = [1, 1, 1, 1];
    const twice = remainingAfter(plan, new Set(observed));
    expect(twice).toEqual(once);
    expect(twice.paidGross).toBe((plan.parts[1] as PlannedPart).gross);
  });

  it('refuses non-Set inputs, so an array with repeats cannot be double counted', () => {
    const { plan } = planFor(8);
    for (const bad of [[1, 1], new Map([[1, 1]]), { has: () => true }, undefined, null, 'x']) {
      expect(() => remainingAfter(plan, bad as unknown as Set<number>)).toThrow(AmountBlurError);
    }
  });

  it('refuses a paid index outside the plan, fractional, negative or NaN', () => {
    const { plan } = planFor(8);
    for (const bad of [-1, plan.parts.length, 1.5, Number.NaN, Infinity]) {
      expect(() => remainingAfter(plan, new Set([bad]))).toThrow(AmountBlurError);
    }
  });

  it('matchSplitGroup rejects duplicate payment ids including case variants', () => {
    const mk = (id: string, net: bigint): FoundPayment => ({ id, token: '0xabc', net, blockTime: 100 });
    const q = { chainId: 31337, token: '0xabc', expectedNet: 100n, toleranceBps: 0, windowSec: 60 };
    for (const [a, b] of [['0xAA', '0xAA'], ['0xAA', '0xaa'], ['0xaA', '0XAa']] as const) {
      let err: unknown;
      try {
        matchSplitGroup([mk(a, 60n), mk(b, 40n)], q);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AmountBlurError);
      expect((err as AmountBlurError).code).toBe('INVALID_INPUT');
    }
    // Distinct ids with the same amounts are accepted and matched.
    const ok = matchSplitGroup([mk('0xaa', 60n), mk('0xbb', 40n)], q);
    expect(ok.candidates).toEqual([['0xaa', '0xbb']]);
  });
});

describe('cancellation before authorization', () => {
  it('planSplit only draws from the injected random source and returns plain frozen data', async () => {
    const real = seeded(13);
    let calls = 0;
    const counting = {
      getRandomValues: (a: Parameters<RandomSource['getRandomValues']>[0]) => {
        calls += 1;
        return real.getRandomValues(a);
      },
    } as RandomSource;
    const timers: string[] = [];
    const g = globalThis as unknown as Record<string, unknown>;
    const names = ['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'fetch'];
    const saved = names.map((n) => g[n]);
    names.forEach((n) => {
      g[n] = () => {
        timers.push(n);
        throw new Error(`forbidden ${n}`);
      };
    });
    let plan: SplitPlan;
    try {
      plan = planSplit(base({ random: counting }));
    } finally {
      names.forEach((n, i) => {
        g[n] = saved[i];
      });
    }
    expect(timers).toEqual([]);
    expect(calls).toBeGreaterThan(0);
    // Plain data: frozen, and every field is a bigint, number, boolean or readonly array of such parts.
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.parts)).toBe(true);
    for (const p of plan.parts) {
      expect(Object.isFrozen(p)).toBe(true);
      for (const v of Object.values(p)) expect(['bigint', 'number', 'boolean']).toContain(typeof v);
    }
    for (const v of Object.values(plan)) expect(typeof v).not.toBe('function');
    // Calling nothing further leaves no pending work: the count of random draws stays fixed.
    const after = calls;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(after);
    expect(timers).toEqual([]);
  });

  it('is repeatable: the same seed gives a structurally identical plan, so abandoning one has no residue', () => {
    const a = planSplit(base({ random: seeded(21) }));
    const b = planSplit(base({ random: seeded(21) }));
    expect(b).toEqual(a);
  });

  it('a failed plan (random source refuses) throws a typed error and returns nothing', () => {
    const failingSource = {
      getRandomValues(): never {
        throw new Error('no entropy');
      },
    };
    let err: unknown;
    try {
      planSplit(base({ random: failingSource }));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AmountBlurError);
    expect((err as AmountBlurError).code).toBe('RANDOM_FAILED');
  });
});

describe('expired payment terms', () => {
  it('expiresInSec below the deadline margin is HORIZON_TOO_SHORT', () => {
    for (const [expires, margin] of [[0, 600], [599, 600], [10, 11], [0, 1]] as const) {
      let err: unknown;
      try {
        planSplit(base({ expiresInSec: expires, deadlineMarginSec: margin }));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AmountBlurError);
      expect((err as AmountBlurError).code).toBe('HORIZON_TOO_SHORT');
    }
  });

  it('every deadline stays within the invoice expiry, for short and long terms', () => {
    for (const seed of SEEDS) {
      for (const expiresInSec of [1800, 4000, 86_400]) {
        const opts = base({ random: seeded(seed), expiresInSec, kMin: 2, kMax: 4 });
        const plan = planSplit(opts);
        for (const p of plan.parts) {
          expect(p.deadlineOffsetMs).toBeLessThanOrEqual(expiresInSec * 1000);
          expect(p.deadlineOffsetMs).toBe(p.dueOffsetMs + 600_000);
        }
        expect(oracleCheckPlan(plan, opts)).toEqual([]);
      }
    }
  });

  it('a part past its deadline at a simulated clock is reported unpaid, never auto-retried', () => {
    const { plan } = planFor(17, { expiresInSec: 7200 });
    const paid = new Set<number>();
    // Simulated clock past the second part's deadline: only parts observed paid before then are in `paid`.
    const nowMs = (plan.parts[1] as PlannedPart).deadlineOffsetMs + 1;
    for (const p of plan.parts) if (p.deadlineOffsetMs < nowMs && p.index === 0) paid.add(p.index);
    const r = remainingAfter(plan, paid);
    const lapsed = plan.parts.filter((p) => !paid.has(p.index) && p.deadlineOffsetMs < nowMs).map((p) => p.index);
    expect(lapsed.length).toBeGreaterThan(0);
    for (const i of lapsed) expect(r.unpaidIndexes).toContain(i);
    // remainingAfter takes no clock and no callback; reporting twice is idempotent and changes nothing.
    expect(remainingAfter(plan, paid)).toEqual(r);
    expect(r.paidGross + r.unpaidGross).toBe(plan.grossTotal);
  });

  it('the exported API has no submit, sign, send, retry or timer-scheduling function', () => {
    const forbidden = /submit|sign|send|retry|schedule(?!$)|timer|broadcast|wallet|execute|pay$/i;
    const names = Object.keys(api);
    expect(names.length).toBeGreaterThan(10);
    const offenders = names.filter((n) => forbidden.test(n));
    // planSchedule only computes offsets (pure); it is the single allowed name that matches "schedule".
    expect(offenders).toEqual([]);
    expect(names).toContain('planSchedule');
    const sched = (api as unknown as Record<string, unknown>)['planSchedule'] as (...a: never[]) => unknown;
    expect(sched.length).toBe(1);
  });
});

describe('stale previews', () => {
  it('plans are frozen: mutation attempts throw or are ignored and totals stay the same', () => {
    const { plan } = planFor(4);
    const before = { ...plan, parts: plan.parts.map((p) => ({ ...p })) };
    const m = plan as unknown as { grossTotal: bigint; parts: PlannedPart[] };
    expect(() => {
      m.grossTotal = 1n;
    }).toThrow(TypeError);
    expect(() => {
      (m.parts[0] as { gross: bigint }).gross = 1n;
    }).toThrow(TypeError);
    expect(() => m.parts.push(m.parts[0] as PlannedPart)).toThrow(TypeError);
    expect(plan.grossTotal).toBe(before.grossTotal);
    expect(plan.parts.map((p) => ({ ...p }))).toEqual(before.parts);
  });

  it('recomputing splitPart(part.gross) equals the stored fee and net for every part', () => {
    for (const seed of SEEDS) {
      const { plan } = planFor(seed);
      for (const p of plan.parts) {
        const s = splitPart(p.gross);
        expect(s.fee).toBe(p.fee);
        expect(s.net).toBe(p.net);
      }
    }
  });

  it('a modified copy fails assertPlanInvariants', () => {
    const { plan, opts } = planFor(6);
    const parts = plan.parts.map((p) => ({ ...p }));
    expect(() => assertPlanInvariants(parts, opts.invoiceNet, plan.snapSlackGross, opts.minPartBase)).not.toThrow();
    const tamperNet = parts.map((p, i) => (i === 0 ? { ...p, net: p.net - 1n } : p));
    expect(() => assertPlanInvariants(tamperNet, opts.invoiceNet, plan.snapSlackGross, opts.minPartBase)).toThrow(AmountBlurError);
    const tamperFee = parts.map((p, i) => (i === 1 ? { ...p, fee: p.fee + 1n, net: p.net - 1n } : p));
    expect(() => assertPlanInvariants(tamperFee, opts.invoiceNet, plan.snapSlackGross, opts.minPartBase)).toThrow(AmountBlurError);
    const dropped = parts.slice(0, -1);
    expect(() => assertPlanInvariants(dropped, opts.invoiceNet, plan.snapSlackGross, opts.minPartBase)).toThrow(AmountBlurError);
    const belowFloor = parts.map((p, i) => (i === 0 ? { ...p, ...splitPart(399n) } : p));
    expect(() => assertPlanInvariants(belowFloor, opts.invoiceNet, plan.snapSlackGross, opts.minPartBase)).toThrow(AmountBlurError);
  });

  it('remainingAfter refuses a rebuilt plan whose indexes no longer match positions', () => {
    const { plan } = planFor(6);
    const swapped = { ...plan, parts: [plan.parts[1], plan.parts[0], ...plan.parts.slice(2)] } as SplitPlan;
    expect(() => remainingAfter(swapped, new Set())).toThrow(AmountBlurError);
  });
});

describe('partial completion is reported honestly', () => {
  it('a strict subset is unresolved exactly when the missing net exceeds overpayNet; all parts paid is settled', () => {
    let unresolvedCount = 0;
    let earlySettledCount = 0;
    const variants: Partial<PlanOptions>[] = [{}, { roundMaxBps: 500 }, { invoiceNet: 999_999n, roundMaxBps: 500 }];
    for (const v of variants) {
      for (const seed of SEEDS) {
        const { plan, opts } = planFor(seed, v);
        const k = plan.parts.length;
        // Every subset of parts (k <= 8 so at most 256), not only prefixes.
        for (let mask = 0; mask < 1 << k; mask += 1) {
          const paid = new Set<number>();
          for (let i = 0; i < k; i += 1) if ((mask >> i) & 1) paid.add(i);
          const received = sumNet(plan, paid);
          const status = received < opts.invoiceNet ? 'unresolved' : 'settled';
          if (paid.size === k) {
            expect(status).toBe('settled');
            expect(received).toBe(plan.netTotal);
            continue;
          }
          const missing = sumNet(plan, remainingAfter(plan, paid).unpaidIndexes);
          if (missing > plan.overpayNet) {
            expect(status).toBe('unresolved');
            unresolvedCount += 1;
          } else {
            // A strict subset settles early when the overpay covers the missing net.
            expect(status).toBe('settled');
            expect(received >= opts.invoiceNet).toBe(true);
            earlySettledCount += 1;
          }
        }
      }
    }
    expect(unresolvedCount).toBeGreaterThan(0);
    expect(earlySettledCount).toBeGreaterThan(0);
  });

  it('overpay exists only when all parts are paid: partial totals are strictly below netTotal', () => {
    const { plan, opts } = planFor(9);
    const none = sumNet(plan, []);
    expect(none).toBe(0n);
    expect(none < opts.invoiceNet).toBe(true);
    const allButOne = new Set(plan.parts.slice(1).map((p) => p.index));
    expect(sumNet(plan, allButOne) < plan.netTotal).toBe(true);
    const all = new Set(plan.parts.map((p) => p.index));
    expect(sumNet(plan, all) - opts.invoiceNet).toBe(plan.overpayNet);
  });
});

describe('truthful reporting', () => {
  it('reviewPlan figures match the plan and the oracle', () => {
    for (const seed of SEEDS) {
      const { plan, opts } = planFor(seed);
      const r = reviewPlan(plan);
      expect(r.walletPrompts).toBe(plan.parts.length);
      expect(r.extraGasParts).toBe(plan.parts.length - 1);
      expect(r.grossTotal).toBe(plan.grossTotal);
      expect(r.feeTotal).toBe(plan.feeTotal);
      expect(r.netTotal).toBe(plan.netTotal);
      expect(r.overpayNet).toBe(plan.netTotal - opts.invoiceNet);
      expect(r.feeDeltaBase >= 0n && r.feeDeltaBase <= BigInt(plan.parts.length - 1)).toBe(true);
      expect(r.feeDeltaBase).toBe(plan.grossTotal / 400n - plan.feeTotal);
      expect(oracleCheckPlan(plan, opts)).toEqual([]);
    }
  });

  it('AB_NOT_PROTECTED and ABCopy make no claim of anonymity or hidden amounts', () => {
    const texts = [...AB_NOT_PROTECTED, ...Object.values(ABCopy)];
    expect(texts.length).toBeGreaterThan(10);
    for (const t of texts) expect(findForbiddenWords(t)).toEqual([]);
    expect(AB_NOT_PROTECTED.some((t) => /no anonymity/i.test(t))).toBe(true);
    expect(AB_NOT_PROTECTED.some((t) => /no hidden amounts/i.test(t))).toBe(true);
    expect(ABCopy.AB_NOT_ANONYMOUS).toMatch(/does not make you anonymous/);
    expect(ABCopy.AB_TAB_OPEN).toMatch(/cancels the parts that have not been sent/);
    // The lint itself catches an unnegated claim.
    expect(findForbiddenWords('Your amounts are hidden and untraceable')).toEqual(expect.arrayContaining(['hidden', 'untraceable']));
  });
});
