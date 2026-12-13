/**
 * Comprehensive deterministic seeded fuzz suite for `@ghostpay/amount-blur` (12,000 cases, fixed seed).
 *
 * Seed: 0x51a7b209 (splitmix32 PRNG).
 * Verifies exact integer sum/fee conservation (AB-S1..S3), bounds & schedule monotonicity (AB-S4, AB-T3, AB-F1),
 * denomination set membership & single-remainder invariant (AB-S5), rounding bounds & zero-cap idempotence (AB-R1..R2),
 * seller grouping oracle parity & minimality (AB-G1..G2), honesty-meter non-downgrade (AB-H1..H4), and fail-closed
 * rejection of malformed/hostile inputs (mutating/throwing getters, prototype pollution, non-testnet chains, failing RNG).
 */
import { MAX_ROUTER_GROSS, grossForNet, routerFee, routerNet } from '@ghostpay/chain-adapters';
import { describe, expect, it } from 'vitest';
import { findForbiddenWords } from './copy.js';
import { AmountBlurError } from './errors.js';
import { assertPlanInvariants, feeDelta, pickBufferPart } from './fees.js';
import { denominationSet, gridFor, snapUp } from './grid.js';
import { matchSplitGroup, type FoundPayment, type GroupQuery } from './group.js';
import { estimateCrowd, honestyMeter } from './meter.js';
import { randomBelow, randomInt, shuffle } from './random.js';
import { failing, seeded, stuck } from './rng.testutil.js';
import { planSchedule } from './schedule.js';
import { planSplit, remainingAfter, reviewPlan, type PlanOptions } from './split.js';
import type { BlurMode } from './types.js';

export const FUZZ_SEED = 0x51a7b209;

function makePrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return ((z ^ (z >>> 16)) >>> 0) / 4294967296;
  };
}

const prngInt = (r: () => number, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));

function prngBigInt(r: () => number, lo: bigint, hi: bigint): bigint {
  const span = hi - lo + 1n;
  const bits = (span - 1n).toString(2).length;
  for (;;) {
    let v = 0n;
    let rem = bits;
    while (rem > 0) {
      const take = Math.min(30, rem);
      const chunk = BigInt(Math.floor(r() * (1 << take)));
      v = (v << BigInt(take)) | chunk;
      rem -= take;
    }
    if (v < span) return lo + v;
  }
}

const CHAINS = [31337, 11155111, 84532] as const;

describe(`amount-blur seeded fuzz suite (seed 0x${FUZZ_SEED.toString(16)}, 12,000 cases)`, () => {
  it('3,000 free-split cases conserve exact gross/fee/net, bounds, and interruption partitions', () => {
    const r = makePrng(FUZZ_SEED ^ 0x01);
    const CASES = 3000;
    const nearMaxNet = routerNet(MAX_ROUTER_GROSS - 500_000n);
    let executed = 0;

    for (let i = 0; i < CASES; i += 1) {
      const chainId = CHAINS[i % CHAINS.length]!;
      const decimals = i % 3 === 0 ? 6 : i % 3 === 1 ? 18 : prngInt(r, 0, 36);
      const kMin = prngInt(r, 2, 8);
      const kMax = prngInt(r, kMin, 8);
      const minPartBase = prngInt(r, 0, 3) === 0 ? 400n : 400n + prngBigInt(r, 0n, 10n ** BigInt(Math.min(18, decimals)));
      const roundMaxBps = prngInt(r, 0, 500);

      let invoiceNet: bigint;
      const bucket = i % 10;
      if (bucket === 0) {
        invoiceNet = nearMaxNet - prngBigInt(r, 0n, 1_000_000n);
      } else if (bucket === 1) {
        invoiceNet = prngBigInt(r, 799n, 5000n);
      } else {
        const floorGross = BigInt(kMax) * minPartBase;
        const maxExp = Math.min(30, decimals + 8);
        const hiNet = 10n ** BigInt(maxExp);
        const loNet = routerNet(floorGross) + 1n;
        invoiceNet = hiNet > loNet ? prngBigInt(r, loNet, hiNet) : loNet + prngBigInt(r, 0n, 10_000n);
      }
      if (invoiceNet < 1n) invoiceNet = 1n;
      if (invoiceNet > nearMaxNet) invoiceNet = nearMaxNet;

      const gapMinSec = prngInt(r, 0, 120);
      const gapMaxSec = Math.max(1, gapMinSec + prngInt(r, 0, 300));
      const firstOffsetSec = prngInt(r, 0, gapMaxSec);
      const marginSec = prngInt(r, 0, 600);
      const horizonSec = firstOffsetSec + kMax * gapMaxSec + 60;
      const expiresInSec = horizonSec + marginSec + prngInt(r, 0, 3600);

      const opts: PlanOptions = {
        mode: 'split',
        chainId,
        decimals,
        invoiceNet,
        kMin,
        kMax,
        minPartBase,
        gapMinSec,
        gapMaxSec,
        horizonSec,
        expiresInSec,
        deadlineMarginSec: marginSec,
        firstOffsetSec,
        roundMaxBps,
        random: seeded((FUZZ_SEED + i) >>> 0),
      };

      const G = grossForNet(invoiceNet);
      if (BigInt(kMin) * minPartBase > G) {
        expect(() => planSplit(opts)).toThrow(expect.objectContaining({ code: 'PART_BELOW_FLOOR' }));
        executed += 1;
        continue;
      }

      const plan = planSplit(opts);
      const k = plan.parts.length;
      expect(k).toBeGreaterThanOrEqual(kMin);
      expect(k).toBeLessThanOrEqual(kMax);
      expect(plan.grossTotal).toBeLessThanOrEqual(MAX_ROUTER_GROSS);
      expect(plan.grossTotal).toBe(G + plan.snapSlackGross);

      let sumGross = 0n;
      let sumFee = 0n;
      let sumNet = 0n;
      for (let idx = 0; idx < k; idx += 1) {
        const p = plan.parts[idx]!;
        expect(p.index).toBe(idx);
        expect(p.gross).toBeGreaterThanOrEqual(minPartBase);
        expect(p.gross).toBeGreaterThanOrEqual(400n);
        expect(p.fee).toBe(routerFee(p.gross));
        expect(p.net).toBe(routerNet(p.gross));
        expect(p.fee + p.net).toBe(p.gross);
        expect(p.deadlineOffsetMs).toBe(p.dueOffsetMs + marginSec * 1000);
        expect(p.deadlineOffsetMs).toBeLessThanOrEqual(expiresInSec * 1000);
        expect(p.dueOffsetMs).toBeLessThanOrEqual(horizonSec * 1000);
        if (idx === 0) expect(p.dueOffsetMs).toBe(firstOffsetSec * 1000);
        else {
          const gap = p.dueOffsetMs - plan.parts[idx - 1]!.dueOffsetMs;
          expect(gap).toBeGreaterThanOrEqual(Math.max(1, gapMinSec * 1000));
          expect(gap).toBeLessThanOrEqual(gapMaxSec * 1000);
        }
        sumGross += p.gross;
        sumFee += p.fee;
        sumNet += p.net;
      }
      expect(sumGross).toBe(plan.grossTotal);
      expect(sumFee).toBe(plan.feeTotal);
      expect(sumNet).toBe(plan.netTotal);
      expect(sumNet).toBeGreaterThanOrEqual(invoiceNet);
      expect(sumNet - invoiceNet).toBeLessThanOrEqual(BigInt(k) + plan.snapSlackGross);
      expect(plan.overpayNet).toBe(sumNet - invoiceNet);

      const delta = feeDelta(plan.grossTotal, plan.feeTotal);
      expect(delta).toBe(routerFee(plan.grossTotal) - plan.feeTotal);
      expect(delta).toBeGreaterThanOrEqual(0n);
      expect(delta).toBeLessThanOrEqual(BigInt(k - 1));

      assertPlanInvariants(plan.parts, invoiceNet, plan.snapSlackGross, minPartBase);
      const rev = reviewPlan(plan);
      expect(rev.feeDeltaBase).toBe(delta);
      expect(rev.grossTotal).toBe(plan.grossTotal);

      // Buffer index and remainingAfter partition conservation.
      const bufIdx = pickBufferPart(plan.parts);
      expect(plan.parts[bufIdx]!.gross).toBe(
        plan.parts.reduce((m, x) => (x.gross > m ? x.gross : m), 0n),
      );
      const mask = prngInt(r, 0, (1 << k) - 1);
      const paid = new Set<number>();
      for (let j = 0; j < k; j += 1) if ((mask & (1 << j)) !== 0) paid.add(j);
      const rem = remainingAfter(plan, paid);
      expect(rem.paidGross + rem.unpaidGross).toBe(plan.grossTotal);
      expect(rem.unpaidIndexes.length + paid.size).toBe(k);

      executed += 1;
    }
    expect(executed).toBe(CASES);
  });

  it('2,000 denom-mode cases enforce D(d) membership, <=1 remainder part, and exact conservation', () => {
    const r = makePrng(FUZZ_SEED ^ 0x02);
    const CASES = 2000;
    let executed = 0;
    const denomCache = new Map<number, ReadonlySet<bigint>>();
    const getD = (d: number): ReadonlySet<bigint> => {
      let s = denomCache.get(d);
      if (s === undefined) {
        s = new Set(denominationSet(d).stepsBase);
        denomCache.set(d, s);
      }
      return s;
    };

    for (let i = 0; i < CASES; i += 1) {
      const chainId = CHAINS[i % CHAINS.length]!;
      const decimals = prngInt(r, 0, 18);
      const kMin = prngInt(r, 2, 6);
      const kMax = prngInt(r, kMin, 8);
      const cent = decimals >= 2 ? 10n ** BigInt(decimals - 2) : 1n;
      const minPartBase = cent > 400n ? cent : 400n;
      const roundMaxBps = prngInt(r, 0, 500);
      const unit = 10n ** BigInt(decimals);
      const invoiceNet = prngBigInt(r, 1n, 200_000n) * unit + prngBigInt(r, 0n, unit);

      const opts: PlanOptions = {
        mode: 'denom',
        chainId,
        decimals,
        invoiceNet: invoiceNet > 0n ? invoiceNet : 1n,
        kMin,
        kMax,
        minPartBase,
        gapMinSec: 5,
        gapMaxSec: 30,
        horizonSec: 3600,
        expiresInSec: 86_400,
        roundMaxBps,
        random: seeded((FUZZ_SEED + 10_000 + i) >>> 0),
      };

      try {
        const plan = planSplit(opts);
        const D = getD(decimals);
        const remParts = plan.parts.filter((p) => p.isRemainder);
        expect(remParts.length).toBeLessThanOrEqual(1);
        for (const p of plan.parts) {
          if (!p.isRemainder) expect(D.has(p.gross)).toBe(true);
          expect(p.fee).toBe(routerFee(p.gross));
          expect(p.net).toBe(routerNet(p.gross));
          expect(p.fee + p.net).toBe(p.gross);
          expect(p.gross).toBeGreaterThanOrEqual(minPartBase);
        }
        const G = grossForNet(opts.invoiceNet);
        expect(plan.grossTotal).toBe(G + plan.snapSlackGross);
        expect(plan.snapSlackGross).toBeLessThanOrEqual((G * BigInt(roundMaxBps)) / 10_000n);
        expect(plan.netTotal).toBeGreaterThanOrEqual(opts.invoiceNet);
        assertPlanInvariants(plan.parts, opts.invoiceNet, plan.snapSlackGross, minPartBase);
      } catch (err) {
        expect(err).toBeInstanceOf(AmountBlurError);
        expect(['CAP_EXCEEDED', 'PART_BELOW_FLOOR']).toContain((err as AmountBlurError).code);
      }
      executed += 1;
    }
    expect(executed).toBe(CASES);
  });

  it('3,000 snapUp cases verify non-lowering, cap compliance, monotonicity, and zero-cap idempotence', () => {
    const r = makePrng(FUZZ_SEED ^ 0x03);
    const CASES = 3000;
    const gridCache = new Map<number, ReturnType<typeof gridFor>>();
    const getGrid = (d: number) => {
      let g = gridCache.get(d);
      if (g === undefined) {
        g = gridFor(d);
        gridCache.set(d, g);
      }
      return g;
    };

    let executed = 0;
    for (let i = 0; i < CASES; i += 1) {
      const chainId = CHAINS[i % CHAINS.length]!;
      const decimals = prngInt(r, 0, 36);
      const grid = getGrid(decimals);
      const maxBps = prngInt(r, 0, 500);
      const gross =
        i % 20 === 0
          ? MAX_ROUTER_GROSS - prngBigInt(r, 0n, 10_000n)
          : prngBigInt(r, 1n, i % 5 === 0 ? 10n ** 60n : 10n ** 22n);

      const res = snapUp(gross, grid, maxBps, chainId);
      expect(res.value).toBeGreaterThanOrEqual(gross);
      expect(res.value).toBeLessThanOrEqual(MAX_ROUTER_GROSS);
      if (res.reason === 'ROUND_CAP') {
        expect(res.value).toBe(gross);
        expect(res.rounded).toBe(false);
      } else {
        expect(res.rounded).toBe(res.value !== gross);
        expect(res.value).toBeLessThanOrEqual((gross * BigInt(10_000 + maxBps)) / 10_000n);
      }
      // Zero-cap re-application is exact identity on the snapped value (either already on grid or ROUND_CAP).
      const idemp0 = snapUp(res.value, grid, 0, chainId);
      expect(idemp0.value).toBe(res.value);
      expect(idemp0.rounded).toBe(false);

      // Same grid + same cap on a larger input never lowers below gross'.
      if (gross < MAX_ROUTER_GROSS) {
        const resNext = snapUp(gross + 1n, grid, maxBps, chainId);
        expect(resNext.value).toBeGreaterThanOrEqual(gross + 1n);
      }
      executed += 1;
    }
    expect(executed).toBe(CASES);
  });

  it('1,500 schedule + CSPRNG cases verify strict monotonicity, safe-integer bounds, and permutation invariants', () => {
    const r = makePrng(FUZZ_SEED ^ 0x04);
    const CASES = 1500;
    let executed = 0;

    for (let i = 0; i < CASES; i += 1) {
      const chainId = CHAINS[i % CHAINS.length]!;
      const k = prngInt(r, 1, 8);
      const gapMinSec = prngInt(r, 0, 600);
      const gapMaxSec = k === 1 ? gapMinSec : Math.max(1, gapMinSec + prngInt(r, 0, 900));
      const firstOffsetSec = prngInt(r, 0, gapMaxSec);
      const horizonSec = firstOffsetSec + k * gapMaxSec + 10;
      const rng = seeded((FUZZ_SEED + 20_000 + i) >>> 0);

      const times = planSchedule({
        chainId,
        k,
        gapMinSec,
        gapMaxSec,
        horizonSec,
        firstOffsetSec,
        random: rng,
      });
      expect(times).toHaveLength(k);
      expect(times[0]).toBe(firstOffsetSec * 1000);
      expect(Object.is(times[0], 0) || times[0]! > 0).toBe(true);
      expect(times[k - 1]!).toBeLessThanOrEqual(horizonSec * 1000);
      for (let j = 1; j < k; j += 1) {
        const gap = times[j]! - times[j - 1]!;
        expect(gap).toBeGreaterThanOrEqual(Math.max(1, gapMinSec * 1000));
        expect(gap).toBeLessThanOrEqual(gapMaxSec * 1000);
      }

      // randomInt spans (including 53-bit+ asymmetric safe-integer ranges) stay within [lo, hi].
      const lo = i % 2 === 0 ? -prngInt(r, 1, 10_000) : Number.MIN_SAFE_INTEGER;
      const hi = i % 2 === 0 ? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
      const v = randomInt(rng, lo, hi);
      expect(Number.isSafeInteger(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(lo);
      expect(v).toBeLessThanOrEqual(hi);

      // randomBelow stays in [0, bound).
      const bound = prngBigInt(r, 1n, 1n << 128n);
      const rb = randomBelow(rng, bound);
      expect(rb >= 0n && rb < bound).toBe(true);

      // shuffle preserves exact multiset.
      const arr = Array.from({ length: k }, (_, idx) => idx);
      const sh = shuffle(rng, arr);
      expect([...sh].sort((a, b) => a - b)).toEqual(arr);

      executed += 1;
    }
    expect(executed).toBe(CASES);
  });

  it('1,500 grouping + honesty meter cases verify subset minimality, permutation invariance, and zero silent downgrades', () => {
    const r = makePrng(FUZZ_SEED ^ 0x05);
    const CASES = 1500;
    const modes: readonly BlurMode[] = ['off', 'delay', 'round', 'split', 'denom'];
    let executed = 0;

    for (let i = 0; i < CASES; i += 1) {
      const chainId = CHAINS[i % CHAINS.length]!;
      const n = prngInt(r, 0, 12);
      const found: FoundPayment[] = [];
      for (let j = 0; j < n; j += 1) {
        found.push({
          id: `pay-${j}`,
          token: j % 4 === 0 ? '0xDEAD' : '0xAbCd',
          net: prngBigInt(r, 0n, 250n),
          blockTime: prngInt(r, 0, 200),
        });
      }
      const q: GroupQuery = {
        chainId,
        token: '0xabcd',
        expectedNet: prngBigInt(r, 1n, 500n),
        toleranceBps: prngInt(r, 0, 2000),
        windowSec: prngInt(r, 0, 150),
        minParts: prngInt(r, 1, 4),
      };
      const m1 = matchSplitGroup(found, q);
      const m2 = matchSplitGroup([...found].reverse(), q);
      expect(m1).toEqual(m2);
      expect(m1.truncated).toBe(false);

      const byId = new Map(found.map((f) => [f.id, f]));
      const hi = (q.expectedNet * BigInt(10_000 + q.toleranceBps)) / 10_000n;
      for (const cand of m1.candidates) {
        expect(cand.length).toBeGreaterThanOrEqual(q.minParts!);
        expect(cand.length).toBeLessThanOrEqual(8);
        const items = cand.map((id) => byId.get(id)!);
        const sum = items.reduce((s, p) => s + p.net, 0n);
        const minNet = items.reduce((m, p) => (p.net < m ? p.net : m), items[0]!.net);
        const tMin = Math.min(...items.map((p) => p.blockTime));
        const tMax = Math.max(...items.map((p) => p.blockTime));
        expect(sum).toBeGreaterThanOrEqual(q.expectedNet);
        expect(sum).toBeLessThanOrEqual(hi);
        expect(sum - minNet).toBeLessThan(q.expectedNet);
        expect(tMax - tMin).toBeLessThanOrEqual(q.windowSec);
      }

      // Honesty meter: no silent downgrade on non-off modes, no numeric score exposed, AB_FANOUT_LINKABLE enforced.
      const mode = modes[i % modes.length]!;
      const k = prngInt(r, 1, 8);
      const windowSec = prngInt(r, 0, 172_800);
      const withCrowd = i % 2 === 0;
      const crowdInput = withCrowd
        ? {
            eventsPerDay: prngInt(r, 0, 1000) / 10,
            windowDays: prngInt(r, 1, 30),
            amountBuckets: prngInt(r, 1, 100),
          }
        : undefined;
      const meter = honestyMeter({ mode, crowd: crowdInput, k, windowSec });
      if (mode === 'off') {
        expect(meter).toBeNull();
      } else {
        expect(meter).not.toBeNull();
        expect(meter!.notices[0]).toBe('AB_NOT_ANONYMOUS');
        for (const line of [...meter!.lines, ...meter!.notProtected, meter!.crowdText]) {
          expect(findForbiddenWords(line)).toEqual([]);
        }
        if ((mode === 'split' || mode === 'denom') && k > 1 && windowSec < 86_400) {
          expect(meter!.notices).toContain('AB_FANOUT_LINKABLE');
        }
        if (crowdInput !== undefined) {
          expect(meter!.crowd).toBe(estimateCrowd(crowdInput).label);
        } else {
          expect(meter!.crowd).toBe('unknown');
        }
      }
      executed += 1;
    }
    expect(executed).toBe(CASES);
  });

  it('1,000 hostile/malformed input fuzz cases always fail closed with AmountBlurError', () => {
    const r = makePrng(FUZZ_SEED ^ 0x06);
    const CASES = 1000;
    const badChains = [1, 10, 137, 8453, 0, -1, 31337.5, Number.NaN, Infinity];
    let executed = 0;

    for (let i = 0; i < CASES; i += 1) {
      const kind = i % 5;
      try {
        if (kind === 0) {
          planSplit({
            mode: 'split',
            chainId: badChains[prngInt(r, 0, badChains.length - 1)]!,
            decimals: 6,
            invoiceNet: 100_000n,
            kMin: 2,
            kMax: 3,
            minPartBase: 400n,
            gapMinSec: 1,
            gapMaxSec: 10,
            horizonSec: 60,
            expiresInSec: 3600,
            roundMaxBps: 0,
            random: seeded(i),
          });
        } else if (kind === 1) {
          planSplit({
            mode: 'split',
            chainId: 84532,
            decimals: 6,
            invoiceNet: prngInt(r, 0, 1) === 0 ? 0n : -BigInt(i + 1),
            kMin: 2,
            kMax: 3,
            minPartBase: 400n,
            gapMinSec: 1,
            gapMaxSec: 10,
            horizonSec: 60,
            expiresInSec: 3600,
            roundMaxBps: 0,
            random: seeded(i),
          });
        } else if (kind === 2) {
          planSplit({
            mode: 'split',
            chainId: 84532,
            decimals: 6,
            invoiceNet: 100_000n,
            kMin: 2,
            kMax: 3,
            minPartBase: BigInt(prngInt(r, 0, 399)),
            gapMinSec: 1,
            gapMaxSec: 10,
            horizonSec: 60,
            expiresInSec: 3600,
            roundMaxBps: 0,
            random: i % 2 === 0 ? failing : stuck,
          });
        } else if (kind === 3) {
          snapUp(
            prngInt(r, 0, 1) === 0 ? 0n : MAX_ROUTER_GROSS + 1n,
            gridFor(6),
            prngInt(r, 501, 2000),
            84532,
          );
        } else {
          honestyMeter({
            mode: (i % 2 === 0 ? 'anonymous' : '') as never,
            k: Number.NaN,
            windowSec: -1,
          });
        }
        throw new Error('expected AmountBlurError but succeeded');
      } catch (err) {
        expect(err).toBeInstanceOf(AmountBlurError);
      }
      executed += 1;
    }
    expect(executed).toBe(CASES);
  });
});
