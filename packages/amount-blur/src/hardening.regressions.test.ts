import { MAX_ROUTER_GROSS, routerNet } from '@ghostpay/chain-adapters';
import { afterEach, describe, expect, it } from 'vitest';
import { findForbiddenWords } from './copy.js';
import { AmountBlurError } from './errors.js';
import { assertPlanInvariants, feeDelta, pickBufferPart, totalsOf } from './fees.js';
import { denominationSet, snapUp, type Grid } from './grid.js';
import { matchSplitGroup, type FoundPayment, type GroupQuery } from './group.js';
import { estimateCrowd, honestyMeter } from './meter.js';
import { randomBelow, randomInt, shuffle, type RandomSource } from './random.js';
import { seeded } from './rng.testutil.js';
import { planSchedule } from './schedule.js';
import { assertDistinctPartKeys, planSplit, remainingAfter, reviewPlan, type PlanOptions } from './split.js';

const CHAIN = 84532;

const basePlanOpts = (over: Partial<PlanOptions> = {}): PlanOptions => ({
  mode: 'split',
  chainId: CHAIN,
  decimals: 6,
  invoiceNet: 100_000_000n,
  kMin: 2,
  kMax: 5,
  minPartBase: 10_000n,
  gapMinSec: 120,
  gapMaxSec: 900,
  horizonSec: 3600,
  expiresInSec: 86_400,
  roundMaxBps: 100,
  random: seeded(7),
  ...over,
});

function constantBytesRng(val: bigint, bytes: number): RandomSource {
  const out = new Uint8Array(bytes);
  let v = val;
  for (let i = bytes - 1; i >= 0; i -= 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return {
    getRandomValues<T extends ArrayBufferView | null>(arr: T): T {
      const u = arr as unknown as Uint8Array;
      u.set(out.subarray(0, u.length));
      return arr;
    },
  };
}

describe('TDD hardening regressions', () => {
  afterEach(() => {
    for (const key of ['firstOffsetSec', 'deadlineMarginSec', 'minParts', 'minExp', 'maxExp', 'k', 'windowSec', 'crowd']) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  });

  it('randomInt preserves exact 53-bit+ spans without float64 rounding overflow', () => {
    // True span is 9007199254741004; float64 (MAX_SAFE_INTEGER - (-12)) rounds up to 9007199254741004,
    // making BigInt(hi - lo) + 1n === 9007199254741005n (off by 1!).
    const lo = -12;
    const hi = Number.MAX_SAFE_INTEGER;
    const poisonedDraw = BigInt(hi) - BigInt(lo) + 1n; // 9007199254741004n -> strictly >= true span!
    const rng = constantBytesRng(poisonedDraw, 7);
    // With exact bigint span, poisonedDraw is rejected and RNG retries -> RANDOM_FAILED (stuck source).
    // With buggy float64 span, poisonedDraw < 9007199254741005n is accepted and returns hi + 1!
    expect(() => randomInt(rng, lo, hi)).toThrow(AmountBlurError);
  });

  it('randomBelow validates random source even when n === 1n and shuffle checks array input', () => {
    expect(() => randomBelow(null as unknown as RandomSource, 1n)).toThrow(
      expect.objectContaining({ code: 'RANDOM_FAILED' }),
    );
    expect(() => randomBelow({} as unknown as RandomSource, 1n)).toThrow(
      expect.objectContaining({ code: 'RANDOM_FAILED' }),
    );
    expect(() => shuffle(seeded(1), null as unknown as readonly number[])).toThrow(AmountBlurError);
  });

  it('normalizes -0 numeric inputs so -0 never leaks into outputs', () => {
    const sched = planSchedule({
      chainId: CHAIN,
      k: 2,
      gapMinSec: 1,
      gapMaxSec: 5,
      horizonSec: 60,
      firstOffsetSec: -0,
      random: seeded(1),
    });
    expect(Object.is(sched[0], 0)).toBe(true);

    const crowd = estimateCrowd({ eventsPerDay: -0, windowDays: 1, amountBuckets: 1 });
    expect(Object.is(crowd.A, 0)).toBe(true);
  });

  it('honestyMeter rejects invalid modes and invalid/NaN k or windowSec instead of silently suppressing AB_FANOUT_LINKABLE', () => {
    expect(() => honestyMeter({ mode: 'bogus' as never })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => honestyMeter(null as never)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => honestyMeter({ mode: 'split', k: Number.NaN, windowSec: 3600 })).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    expect(() => honestyMeter({ mode: 'split', k: 0, windowSec: 3600 })).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    expect(() => honestyMeter({ mode: 'denom', k: 2, windowSec: Number.NaN })).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    expect(() => honestyMeter({ mode: 'denom', k: 2, windowSec: -1 })).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    expect(() => honestyMeter({ mode: 'denom', k: 2, windowSec: Infinity })).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });

  it('planSplit near MAX_ROUTER_GROSS keeps grossTotal within router cap when roundMaxBps > 0', () => {
    const nearMaxNet = routerNet(MAX_ROUTER_GROSS - 100_000n);
    const plan = planSplit(
      basePlanOpts({
        decimals: 18,
        minPartBase: 10n ** 16n,
        invoiceNet: nearMaxNet,
        kMin: 2,
        kMax: 2,
        roundMaxBps: 100,
      }),
    );
    expect(plan.grossTotal).toBeLessThanOrEqual(MAX_ROUTER_GROSS);
    expect(plan.netTotal).toBeGreaterThanOrEqual(nearMaxNet);
    expect(() => reviewPlan(plan)).not.toThrow();
  });

  it('denom mode does not spuriously fail CAP_EXCEEDED by over-snapping the remainder past total cap', () => {
    // G = 10_110_001n -> cap = 101_100n. Merging [10M, 100k, 10k] to k=2 costs 90_000n slack,
    // leaving 11_100n budget for rem=1n; snapping 10_000_001n to 10_100_000n (+99_999n) would overshoot cap,
    // whereas snapping to 10_010_000n (+9_999n) keeps total slack 99_999n <= 101_100n.
    const invoiceNet = routerNet(10_110_001n);
    const plan = planSplit(
      basePlanOpts({
        mode: 'denom',
        decimals: 6,
        invoiceNet,
        kMin: 2,
        kMax: 2,
        minPartBase: 10_000n,
        roundMaxBps: 100,
      }),
    );
    expect(plan.parts).toHaveLength(2);
    expect(plan.snapSlackGross).toBeLessThanOrEqual((10_110_001n * 100n) / 10_000n);
    expect(plan.netTotal).toBeGreaterThanOrEqual(invoiceNet);
  });

  it('defends against mutating getters (TOCTOU) across planSplit, snapUp, matchSplitGroup, and assertPlanInvariants', () => {
    let minPartReads = 0;
    const toctouMinPart = basePlanOpts();
    Object.defineProperty(toctouMinPart, 'minPartBase', {
      enumerable: true,
      get() {
        minPartReads += 1;
        return minPartReads <= 2 ? 10_000n : 1n;
      },
    });
    const planA = planSplit(toctouMinPart);
    expect(planA.parts.every((p) => p.gross >= 10_000n)).toBe(true);

    let marginReads = 0;
    const toctouMargin = basePlanOpts();
    Object.defineProperty(toctouMargin, 'deadlineMarginSec', {
      enumerable: true,
      get() {
        marginReads += 1;
        return marginReads === 1 ? 600 : -1000;
      },
    });
    const planB = planSplit(toctouMargin);
    expect(planB.parts.every((p) => p.deadlineOffsetMs === p.dueOffsetMs + 600_000)).toBe(true);

    let gridReads = 0;
    const mutatingGrid = {
      get stepsBase() {
        gridReads += 1;
        return gridReads === 1 ? [10_000n, 20_000n] : [0n];
      },
    } as unknown as Grid;
    expect(snapUp(19_500n, mutatingGrid, 500, CHAIN).value).toBe(20_000n);

    let netReads = 0;
    const sneakyPayment = {
      id: 'p1',
      token: '0xaa',
      blockTime: 10,
      get net() {
        netReads += 1;
        return netReads <= 2 ? 50_000n : -1n;
      },
    } as unknown as FoundPayment;
    const grouped = matchSplitGroup(
      [sneakyPayment, { id: 'p2', token: '0xaa', net: 50_000n, blockTime: 12 }],
      { chainId: CHAIN, token: '0xaa', expectedNet: 100_000n, toleranceBps: 0, windowSec: 60 },
    );
    expect(grouped.candidates).toEqual([['p1', 'p2']]);

    let partGrossReads = 0;
    const sneakyPart = {
      index: 0,
      fee: 2n,
      net: 998n,
      dueOffsetMs: 0,
      deadlineOffsetMs: 600_000,
      isRemainder: false,
      get gross() {
        partGrossReads += 1;
        return partGrossReads <= 3 ? 1000n : 999_999n;
      },
    };
    const p2 = { index: 1, gross: 1000n, fee: 2n, net: 998n, dueOffsetMs: 1000, deadlineOffsetMs: 601_000, isRemainder: false };
    expect(() => assertPlanInvariants([sneakyPart, p2], 1996n, 0n, 400n)).not.toThrow();
  });

  it('converts throwing getters and null/malformed objects into AmountBlurError', () => {
    const throwingOpts = { ...basePlanOpts() };
    Object.defineProperty(throwingOpts, 'invoiceNet', {
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    });
    expect(() => planSplit(throwingOpts)).toThrow(AmountBlurError);
    expect(() => planSplit(null as never)).toThrow(AmountBlurError);
    expect(() => planSchedule(null as never)).toThrow(AmountBlurError);
    expect(() => snapUp(1000n, null as never, 100, CHAIN)).toThrow(AmountBlurError);
    expect(() => snapUp(1000n, { stepsBase: 'bad' as never }, 100, CHAIN)).toThrow(AmountBlurError);
    expect(() => matchSplitGroup(null as never, {} as GroupQuery)).toThrow(AmountBlurError);
    expect(() => totalsOf(null as never)).toThrow(AmountBlurError);
    expect(() => feeDelta(1000n, -1n)).toThrow(AmountBlurError);
    expect(() => feeDelta(1000n, 1 as never)).toThrow(AmountBlurError);
    expect(() => pickBufferPart(null as never)).toThrow(AmountBlurError);
    expect(() => reviewPlan(null as never)).toThrow(AmountBlurError);
    expect(() => remainingAfter(null as never, new Set())).toThrow(AmountBlurError);
    expect(() => assertDistinctPartKeys(null as never)).toThrow(AmountBlurError);
    expect(() => assertDistinctPartKeys([{ stealthAddress: '', ephemeralPubKey: '0x02' }])).toThrow(AmountBlurError);
    expect(() => findForbiddenWords(null as never)).toThrow(AmountBlurError);
  });

  it('ignores Object.prototype pollution on optional fields', () => {
    (Object.prototype as Record<string, unknown>)['firstOffsetSec'] = 42;
    (Object.prototype as Record<string, unknown>)['deadlineMarginSec'] = 123;
    (Object.prototype as Record<string, unknown>)['minParts'] = 1;
    (Object.prototype as Record<string, unknown>)['minExp'] = 10;
    (Object.prototype as Record<string, unknown>)['maxExp'] = 10;
    (Object.prototype as Record<string, unknown>)['k'] = 1;
    (Object.prototype as Record<string, unknown>)['windowSec'] = 999_999;
    (Object.prototype as Record<string, unknown>)['crowd'] = { eventsPerDay: 1000, windowDays: 10, amountBuckets: 1 };

    const plan = planSplit(basePlanOpts());
    expect(plan.parts[0]!.dueOffsetMs).toBe(0);
    expect(plan.parts[0]!.deadlineOffsetMs).toBe(600_000);

    const sched = planSchedule({ chainId: CHAIN, k: 2, gapMinSec: 1, gapMaxSec: 5, horizonSec: 60, random: seeded(2) });
    expect(sched[0]).toBe(0);

    expect(denominationSet(6).stepsBase[0]).toBe(10_000n);

    const meter = honestyMeter({ mode: 'split' })!;
    expect(meter.crowd).toBe('unknown');
    expect(meter.notices).toContain('AB_FANOUT_LINKABLE');

    const group = matchSplitGroup(
      [{ id: 'a', token: '0xaa', net: 100_000n, blockTime: 10 }],
      { chainId: CHAIN, token: '0xaa', expectedNet: 100_000n, toleranceBps: 0, windowSec: 60 },
    );
    expect(group.candidates).toEqual([]);
  });

  it('matchSplitGroup rejects negative blockTime, empty id/token, and sorts candidates deterministically without NUL delimiter collision', () => {
    expect(() =>
      matchSplitGroup(
        [{ id: 'a', token: '0xaa', net: 50n, blockTime: -1 }],
        { chainId: CHAIN, token: '0xaa', expectedNet: 50n, toleranceBps: 0, windowSec: 10 },
      ),
    ).toThrow(AmountBlurError);
    expect(() =>
      matchSplitGroup(
        [{ id: '', token: '0xaa', net: 50n, blockTime: 1 }],
        { chainId: CHAIN, token: '0xaa', expectedNet: 50n, toleranceBps: 0, windowSec: 10 },
      ),
    ).toThrow(AmountBlurError);
    expect(() =>
      matchSplitGroup([], { chainId: CHAIN, token: '', expectedNet: 50n, toleranceBps: 0, windowSec: 10 }),
    ).toThrow(AmountBlurError);

    // ['a\u0000x', 'b'] (61+39=100) vs ['a', 'x\u0000b'] (62+38=100):
    // Both join('\u0000') to 'a\u0000x\u0000b' (tie), whereas element-wise code-unit ordering puts 'a' before 'a\u0000x'.
    const found: FoundPayment[] = [
      { id: 'a\u0000x', token: '0xaa', net: 61n, blockTime: 1 },
      { id: 'b', token: '0xaa', net: 39n, blockTime: 2 },
      { id: 'a', token: '0xaa', net: 62n, blockTime: 3 },
      { id: 'x\u0000b', token: '0xaa', net: 38n, blockTime: 4 },
    ];
    const res1 = matchSplitGroup(found, { chainId: CHAIN, token: '0xaa', expectedNet: 100n, toleranceBps: 0, windowSec: 10 });
    const res2 = matchSplitGroup([...found].reverse(), {
      chainId: CHAIN,
      token: '0xaa',
      expectedNet: 100n,
      toleranceBps: 0,
      windowSec: 10,
    });
    expect(res1.candidates).toEqual([
      ['a', 'x\u0000b'],
      ['a\u0000x', 'b'],
    ]);
    expect(res2.candidates).toEqual(res1.candidates);
  });

  it('findForbiddenWords stops negation at !, ? and newlines', () => {
    expect(findForbiddenWords('There is no doubt! Your payment is anonymous.')).toEqual(['anonymous']);
    expect(findForbiddenWords('Is it not great? Fully private.')).toEqual(['private']);
    expect(findForbiddenWords('No warranty.\nYour payment is untraceable.')).toEqual(['untraceable']);
  });

  it('rejects tampered/inconsistent plans in reviewPlan, remainingAfter, assertPlanInvariants, and sparse arrays', () => {
    const validPlan = planSplit(basePlanOpts({ kMin: 2, kMax: 2 }));
    expect(() => reviewPlan({ ...validPlan, extraGasParts: 5 })).toThrow(AmountBlurError);
    expect(() => reviewPlan({ ...validPlan, grossTotal: validPlan.grossTotal + 1n })).toThrow(AmountBlurError);
    expect(() => reviewPlan({ ...validPlan, overpayNet: -1n })).toThrow(AmountBlurError);

    const dupIndexPlan = {
      ...validPlan,
      parts: [validPlan.parts[0]!, { ...validPlan.parts[1]!, index: 0 }],
    };
    expect(() => remainingAfter(dupIndexPlan, new Set())).toThrow(AmountBlurError);
    expect(() => remainingAfter(validPlan, null as never)).toThrow(AmountBlurError);

    const sparse = new Array(2);
    sparse[1] = validPlan.parts[1];
    expect(() => totalsOf(sparse)).toThrow(AmountBlurError);
    expect(() => pickBufferPart(sparse)).toThrow(AmountBlurError);

    expect(() => assertPlanInvariants(validPlan.parts, 0n, 0n, 400n)).toThrow(AmountBlurError);
    expect(() => assertPlanInvariants(validPlan.parts, 1n, -1n, 400n)).toThrow(AmountBlurError);
    expect(() => assertPlanInvariants(validPlan.parts, 1n, 0n, 500 as never)).toThrow(AmountBlurError);
  });

  it('planSplit fails fast on firstOffsetSec > gapMaxSec and denom splitOptions exhaustion returns CAP_EXCEEDED', () => {
    expect(() => planSplit(basePlanOpts({ gapMinSec: 1, gapMaxSec: 10, firstOffsetSec: 11 }))).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    // G = 30_076n >= 2 * 15_000n passes floor check, decomposes to [20_000n] (rem 10_076n), and 20_000n cannot split >= 15_000n.
    expect(() =>
      planSplit(
        basePlanOpts({
          mode: 'denom',
          decimals: 6,
          invoiceNet: 30_000n,
          minPartBase: 15_000n,
          kMin: 2,
          kMax: 2,
          roundMaxBps: 500,
        }),
      ),
    ).toThrow(expect.objectContaining({ code: 'CAP_EXCEEDED' }));
  });
});
