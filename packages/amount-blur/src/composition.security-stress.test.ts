import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { matchSplitGroup, type FoundPayment, type GroupQuery } from './group.js';
import { planSplit, remainingAfter } from './split.js';
import { seeded } from './rng.testutil.js';

// Bounded deterministic composition tests. The RNG is a test stand-in, never a production entropy source.
const SEED = 0x41424c52;

/** Independent recursive subset oracle, deliberately separate from the production bit-mask search. */
function matchingSubsets(found: readonly FoundPayment[], q: GroupQuery): string[] {
  const out: string[] = [];
  const visit = (next: number, selected: readonly FoundPayment[]): void => {
    if (next < found.length) {
      visit(next + 1, selected);
      visit(next + 1, [...selected, found[next]!]);
      return;
    }
    if (selected.length < 2 || selected.length > 8 || selected.some((p) => p.token.toLowerCase() !== q.token.toLowerCase() || p.net === 0n)) return;
    const total = selected.reduce((sum, p) => sum + p.net, 0n);
    if (total < q.expectedNet || total * 10_000n > q.expectedNet * BigInt(10_000 + q.toleranceBps)) return;
    if (Math.max(...selected.map((p) => p.blockTime)) - Math.min(...selected.map((p) => p.blockTime)) > q.windowSec) return;
    if (selected.some((p) => total - p.net >= q.expectedNet)) return;
    out.push(selected.map((p) => p.id).sort().join(','));
  };
  visit(0, []);
  return out.sort();
}

describe('amount shaping composition stress (seed 0x41424c52)', () => {
  it('matches an independent oracle and preserves ambiguity under scanner permutations: 96 cases, at most 10 payments', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ amount: fc.integer({ min: 0, max: 120 }), time: fc.integer({ min: 0, max: 50 }), foreign: fc.boolean() }), { maxLength: 10 }),
      fc.integer({ min: 1, max: 300 }), fc.integer({ min: 0, max: 2000 }), fc.integer({ min: 0, max: 50 }),
      (rows, net, toleranceBps, windowSec) => {
        const found = rows.map((r, i): FoundPayment => ({ id: `p${i}`, token: r.foreign ? '0xbeef' : '0xAbCd', net: BigInt(r.amount), blockTime: r.time }));
        const q: GroupQuery = { chainId: 31337, token: '0xabcd', expectedNet: BigInt(net), toleranceBps, windowSec };
        const expected = matchingSubsets(found, q);
        for (const input of [found, [...found].reverse()]) {
          const result = matchSplitGroup(input, q);
          expect(result.truncated).toBe(false);
          expect(result.capped).toBe(false);
          expect(result.candidates.map((c) => c.join(',')).sort()).toEqual(expected);
        }
      },
    ), { seed: SEED, numRuns: 96 });
  });

  it('every interrupted subset conserves the original plan and scanner matching finds the completed group: 28 plans, at most 256 subsets each', () => {
    for (let run = 0; run < 28; run++) {
      const k = 2 + run % 7;
      const plan = planSplit({ mode: 'split', chainId: 31337, decimals: run % 3 === 0 ? 18 : 6,
        invoiceNet: 100_000n + BigInt(run) * 7919n, kMin: k, kMax: k, minPartBase: 400n,
        gapMinSec: 1, gapMaxSec: 3, horizonSec: 60, expiresInSec: 120, deadlineMarginSec: 30,
        roundMaxBps: 0, random: seeded(SEED + run) });
      for (let mask = 0; mask < 2 ** k; mask++) {
        const paid = new Set(plan.parts.filter((p) => (mask & (1 << p.index)) !== 0).map((p) => p.index));
        const result = remainingAfter(plan, paid);
        const expectedPaid = plan.parts.filter((p) => paid.has(p.index)).reduce((sum, p) => sum + p.gross, 0n);
        expect(result.paidGross).toBe(expectedPaid);
        expect(result.unpaidGross + expectedPaid).toBe(plan.grossTotal);
        expect(result.unpaidIndexes).toEqual(plan.parts.filter((p) => !paid.has(p.index)).map((p) => p.index));
        // A repeated completion notification cannot pay another part: the persisted set is idempotent.
        expect(remainingAfter(plan, new Set([...paid, ...paid]))).toEqual(result);
      }
      const found = plan.parts.map((p): FoundPayment => ({ id: `part-${p.index}`, token: '0xabcd', net: p.net, blockTime: p.dueOffsetMs / 1000 }));
      const result = matchSplitGroup([...found].reverse(), { chainId: 31337, token: '0xABCD', expectedNet: plan.netTotal, toleranceBps: 0, windowSec: 60 });
      expect(result.candidates).toEqual([found.map((p) => p.id).sort()]);
      expect(plan.parts.every((p) => p.deadlineOffsetMs <= 120_000)).toBe(true);
    }
  });
});
