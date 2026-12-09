import { describe, expect, it, afterAll } from 'vitest';
import { AmountBlurError, type AmountBlurErrorCode } from './errors.js';
import { MAX_GROUP_CANDIDATES, MAX_PAYMENT_ID_LENGTH, MAX_RETURNED_CANDIDATES, matchSplitGroup, type FoundPayment, type GroupQuery } from './group.js';
import { planSplit, remainingAfter, type PlanOptions } from './split.js';
import type { SplitPlan } from './types.js';
import { ORACLE_MAX_GROSS, ORACLE_MAX_NET, oracleCheckPlan, oracleRemaining } from './financial.oracle.testutil.js';
import { seeded } from './rng.testutil.js';

// GP-AMTSHAPE-FINAL bounded synthetic stress workloads. Synthetic data only, fixed seeds, no I/O.
// Default sizes keep the file within ~25 s under coverage; AMTSHAPE_FUZZ=full scales every workload 10x.
// Each workload records wall-clock (performance.now) and a coarse heapUsed delta (no global.gc, so the delta is
// a lower bound of garbage-inclusive growth and a peak is sampled at checkpoints). Assertions are generous
// (roughly 10x the measured time on the recording machine) but catch super-linear blowups through
// scale-ratio checks. Evidence: docs/handoffs/GP-AMTSHAPE-FINAL/PARTIAL_AND_STRESS.md.

const FULL = process.env.AMTSHAPE_FUZZ === 'full';
// AMTSHAPE_STRESS_REPORT=1 prints the measurement table in default mode too (default prints nothing).
const S = FULL ? 10 : 1;
/** Heap growth ceiling per workload (bytes). Generous: catches unbounded retention, not normal garbage. */
const HEAP_CEILING = 1_500 * 1024 * 1024;

interface Measure {
  readonly ms: number;
  readonly heapDeltaMb: number;
  readonly heapPeakMb: number;
}
const report: Record<string, Record<string, unknown>> = {};
const started = performance.now();

/** Runs `body`, recording wall-clock and coarse heap figures. `body` may call `sample()` to record peaks. */
function measure(label: string, body: (sample: () => void) => Record<string, unknown> | void): Measure {
  const h0 = process.memoryUsage().heapUsed;
  let peak = h0;
  const sample = (): void => {
    const h = process.memoryUsage().heapUsed;
    if (h > peak) peak = h;
  };
  const t0 = performance.now();
  const extra = body(sample) ?? {};
  const ms = performance.now() - t0;
  sample();
  const h1 = process.memoryUsage().heapUsed;
  const m: Measure = { ms, heapDeltaMb: (h1 - h0) / 1048576, heapPeakMb: (peak - h0) / 1048576 };
  report[label] = { ms: Math.round(ms), heapDeltaMb: Math.round(m.heapDeltaMb), heapPeakGrowthMb: Math.round(m.heapPeakMb), ...extra };
  expect(peak - h0).toBeLessThan(HEAP_CEILING);
  return m;
}

afterAll(() => {
  if (FULL || process.env.AMTSHAPE_STRESS_REPORT === '1') {
    report['total'] = { ms: Math.round(performance.now() - started) };
    console.log(`AMTSHAPE_STRESS ${JSON.stringify(report)}`);
  }
});

const base = (o: Partial<PlanOptions> = {}): PlanOptions => ({
  mode: 'split',
  chainId: 84532,
  decimals: 6,
  invoiceNet: 104_370_000n,
  kMin: 2,
  kMax: 8,
  minPartBase: 10_000n,
  gapMinSec: 1,
  gapMaxSec: 30,
  horizonSec: 3600,
  expiresInSec: 86_400,
  roundMaxBps: 100,
  random: seeded(1),
  ...o,
});

const codeOf = (fn: () => unknown): AmountBlurErrorCode | undefined => {
  try {
    fn();
  } catch (e) {
    if (e instanceof AmountBlurError) return e.code;
    throw e;
  }
  return undefined;
};

describe('repeated calculations', () => {
  it('same seed gives identical plans; different seeds are all valid', () => {
    const n = 1500 * S;
    let invalid = 0;
    const m = measure('repeatedCalculations', (sample) => {
      for (let i = 0; i < n; i += 1) {
        const o = { invoiceNet: 1_000_000n + BigInt(i) * 7_919n, kMax: 2 + (i % 7) };
        const a = planSplit(base({ ...o, random: seeded(i) }));
        const b = planSplit(base({ ...o, random: seeded(i) }));
        expect(b).toEqual(a);
        const c = planSplit(base({ ...o, random: seeded(i + 1_000_003) }));
        const v = [...oracleCheckPlan(a, base(o)), ...oracleCheckPlan(c, base(o))];
        if (v.length > 0) invalid += 1;
        if (i % 250 === 0) sample();
      }
      return { plansPlanned: 3 * n, invalidPlans: invalid };
    });
    expect(invalid).toBe(0);
    expect(m.ms).toBeLessThan(5000 * S); // ~10x measured on the recording machine
  });
});

describe('maximum supported input sizes', () => {
  it('near ORACLE_MAX_NET with decimals 36, kMax 8 and a huge minPartBase', () => {
    let ok = 0;
    const m = measure('maxInputs', () => {
      const cases: Partial<PlanOptions>[] = [
        { minPartBase: ORACLE_MAX_GROSS / 16n },
        { minPartBase: ORACLE_MAX_GROSS / 9n },
        { minPartBase: 10n ** 30n },
        { minPartBase: 400n },
      ];
      for (let rep = 0; rep < 50 * S; rep += 1) {
        for (const c of cases) {
          const o = base({ decimals: 36, invoiceNet: ORACLE_MAX_NET - (1n << 20n), kMin: 2, kMax: 8, roundMaxBps: 0, random: seeded(rep), ...c });
          const plan = planSplit(o);
          expect(oracleCheckPlan(plan, o)).toEqual([]);
          expect(plan.grossTotal <= ORACLE_MAX_GROSS).toBe(true);
          ok += 1;
        }
      }
      return { plans: ok };
    });
    expect(m.ms).toBeLessThan(2000 * S); // ~10x measured on the recording machine
    // A minPartBase above gross/2 cannot be split: typed refusal, not a crash.
    expect(codeOf(() => planSplit(base({ decimals: 36, invoiceNet: ORACLE_MAX_NET - (1n << 20n), minPartBase: ORACLE_MAX_GROSS / 2n, roundMaxBps: 0 })))).toBe('PART_BELOW_FLOOR');
    // Post-#912: rounding slack is clamped to MAX_ROUTER_GROSS - G, so a net near the router maximum with
    // 100 bps authorised rounding still yields a plan that stays within the maximum and passes the oracle.
    const nearMax = base({ decimals: 36, invoiceNet: ORACLE_MAX_NET - (1n << 20n), minPartBase: 10n ** 30n, roundMaxBps: 100 });
    const nearPlan = planSplit(nearMax);
    expect(nearPlan.grossTotal <= ORACLE_MAX_GROSS).toBe(true);
    expect(oracleCheckPlan(nearPlan, nearMax)).toEqual([]);
  });

  it('denom mode with up to 64 greedy parts: bounded, valid or typed CAP_EXCEEDED', () => {
    const tally: Record<string, number> = {};
    const m = measure('denomGreedy', () => {
      const n = 300 * S;
      for (let i = 0; i < n; i += 1) {
        // Digit patterns across the denomination decades (many greedy parts), plus q = 64 and q = 65 of the top step.
        const top = 5n * 10n ** 10n; // 5 x 10^(d+4) for d = 6
        const net = i % 3 === 0 ? 64n * top : i % 3 === 1 ? 65n * top : BigInt(1 + ((i * 2_654_435_761) % 99_999_999)) * 1_000n;
        const o = base({ mode: 'denom', decimals: 6, invoiceNet: net, minPartBase: 400n, roundMaxBps: 500, kMin: 2 + (i % 3), kMax: 8, random: seeded(i) });
        let plan: SplitPlan | undefined;
        try {
          plan = planSplit(o);
        } catch (e) {
          if (!(e instanceof AmountBlurError)) throw e;
          tally[e.code] = (tally[e.code] ?? 0) + 1;
        }
        if (plan !== undefined) {
          tally['OK'] = (tally['OK'] ?? 0) + 1;
          expect(oracleCheckPlan(plan, o)).toEqual([]);
        }
      }
      return { n, tally: { ...tally } };
    });
    for (const code of Object.keys(tally)) expect(['OK', 'CAP_EXCEEDED', 'HORIZON_TOO_SHORT', 'PART_BELOW_FLOOR']).toContain(code);
    expect(m.ms).toBeLessThan(2000 * S); // ~10x measured on the recording machine
  });
});

const payments = (n: number, token = '0xtok'): FoundPayment[] =>
  Array.from({ length: n }, (_, i) => ({ id: `0x${i.toString(16).padStart(12, '0')}`, token, net: BigInt((i % 97) + 1), blockTime: 1_000_000 + i }));

describe('large payment histories', () => {
  const q: GroupQuery = { chainId: 31337, token: '0xTOK', expectedNet: 150n, toleranceBps: 100, windowSec: 40 };

  it('10^5 payments: only 16 are searched, truncated is set, validation is linear', () => {
    const n = 100_000 * S;
    const small = payments(10_000);
    const big = payments(n);
    const mSmall = measure('groupHistory1e4', () => {
      const r = matchSplitGroup(small, q);
      expect(r.truncated).toBe(true);
      // Only the 16 most recent ids can appear.
      const recent = new Set(small.slice(-MAX_GROUP_CANDIDATES).map((p) => p.id));
      for (const c of r.candidates) for (const id of c) expect(recent.has(id)).toBe(true);
      return { payments: small.length };
    });
    const mBig = measure('groupHistory1e5', () => {
      const r = matchSplitGroup(big, q);
      expect(r.truncated).toBe(true);
      const recent = new Set(big.slice(-MAX_GROUP_CANDIDATES).map((p) => p.id));
      for (const c of r.candidates) {
        expect(c.length).toBeLessThanOrEqual(8);
        for (const id of c) expect(recent.has(id)).toBe(true);
      }
      expect(r.candidates.length).toBeLessThanOrEqual(MAX_RETURNED_CANDIDATES);
      return { payments: big.length, candidates: r.candidates.length, capped: r.capped };
    });
    expect(mBig.ms).toBeLessThan(3_000 * S);
    // Linear validation: 10x (or 10x S) more payments must not cost more than ~60x the time (plus slack for jitter).
    expect(mBig.ms).toBeLessThan(Math.max(60 * mSmall.ms * S, 2_000));
  });

  it('result is independent of how old payments are mixed in (older payments cannot change the answer)', () => {
    const recent = payments(16).map((p, i) => ({ ...p, id: `r${i}`, blockTime: 9_000_000 + i }));
    const old = payments(20_000).map((p) => ({ ...p, blockTime: 1_000 + Number(BigInt(p.id) % 1000n) }));
    const a = matchSplitGroup(recent, q);
    const b = matchSplitGroup([...old, ...recent], q);
    expect(b.candidates).toEqual(a.candidates);
    expect(b.truncated).toBe(true);
  });
});

describe('repeated partial-payment accounting', () => {
  it('10^4 remainingAfter calls over growing paid sets agree with the oracle', () => {
    const plan = planSplit(base({ kMin: 8, kMax: 8, random: seeded(77) }));
    const k = plan.parts.length;
    const n = 10_000 * S;
    const m = measure('remainingAfter', (sample) => {
      const paid = new Set<number>();
      for (let i = 0; i < n; i += 1) {
        if (i % 1250 === 0) paid.clear();
        else paid.add((i * 5) % k);
        const r = remainingAfter(plan, paid);
        const o = oracleRemaining(plan, paid);
        if (r.paidGross !== o.paidGross || r.unpaidGross !== o.unpaidGross || r.unpaidIndexes.join() !== o.unpaidIndexes.join()) {
          throw new Error('remainingAfter differs from oracle');
        }
        if (r.paidGross + r.unpaidGross !== plan.grossTotal) throw new Error('conservation');
        if (i % 2500 === 0) sample();
      }
      return { calls: n };
    });
    expect(m.ms).toBeLessThan(2000 * S); // ~10x measured on the recording machine
  });
});

describe('invalid input bursts', () => {
  it('10^4 malformed calls all throw AmountBlurError; failures counted by code', () => {
    const n = 10_000 * S;
    const bad: ((i: number) => () => unknown)[] = [
      () => () => planSplit(base({ mode: 'off' as unknown as 'split' })),
      (i) => () => planSplit(base({ chainId: i % 2 === 0 ? 1 : 8453 })),
      (i) => () => planSplit(base({ decimals: 37 + (i % 5) })),
      (i) => () => planSplit(base({ decimals: i % 2 === 0 ? Number.NaN : 1.5 })),
      (i) => () => planSplit(base({ invoiceNet: BigInt(-(i % 7)) })),
      (i) => () => planSplit(base({ invoiceNet: (i % 2) as unknown as bigint })),
      (i) => () => planSplit(base({ kMin: 1 + 8 * (i % 2), kMax: 9 })),
      (i) => () => planSplit(base({ minPartBase: BigInt(i % 400) })),
      (i) => () => planSplit(base({ gapMinSec: 900, gapMaxSec: i % 900 })),
      (i) => () => planSplit(base({ expiresInSec: i % 600, deadlineMarginSec: 600 })),
      (i) => () => planSplit(base({ roundMaxBps: 501 + i })),
      () => () => planSplit(null as unknown as PlanOptions),
      () => () => planSplit(base({ invoiceNet: 3_000n, minPartBase: 400n, kMin: 8, kMax: 8 })),
      (i) => () => remainingAfter(planSplit(base({ random: seeded(5) })), new Set([-1 - i])),
      (i) => () => matchSplitGroup([], { chainId: 31337, token: 'x', expectedNet: BigInt(-i), toleranceBps: 0, windowSec: 0 }),
      (i) => () => matchSplitGroup([{ id: 'a', token: 't', net: 1n, blockTime: 1 }, { id: i % 2 ? 'A' : 'a', token: 't', net: 1n, blockTime: 1 }], { chainId: 31337, token: 't', expectedNet: 1n, toleranceBps: 0, windowSec: 0 }),
      (i) => () => matchSplitGroup([{ id: 'x'.repeat(MAX_PAYMENT_ID_LENGTH + 1 + (i % 3)), token: 't', net: 1n, blockTime: 1 }], { chainId: 31337, token: 't', expectedNet: 1n, toleranceBps: 0, windowSec: 0 }),
      () => () => matchSplitGroup([], { chainId: 1, token: 't', expectedNet: 1n, toleranceBps: 0, windowSec: 0 }),
    ];
    const run = (): { tally: Record<string, number>; escaped: number } => {
      const tally: Record<string, number> = {};
      let escaped = 0;
      for (let i = 0; i < n; i += 1) {
        const code = codeOf((bad[i % bad.length] as (i: number) => () => unknown)(i));
        if (code === undefined) escaped += 1;
        else tally[code] = (tally[code] ?? 0) + 1;
      }
      return { tally, escaped };
    };
    let first: { tally: Record<string, number>; escaped: number } | undefined;
    const m = measure('invalidBurst', () => {
      first = run();
      return { calls: n, failuresByCode: first.tally, notRejected: first.escaped };
    });
    expect(first?.escaped).toBe(0);
    expect(Object.values(first?.tally ?? {}).reduce((a, b) => a + b, 0)).toBe(n);
    expect(Object.keys(first?.tally ?? {}).sort()).toEqual(['CAP_EXCEEDED', 'CHAIN_NOT_ALLOWED', 'HORIZON_TOO_SHORT', 'INVALID_INPUT', 'PART_BELOW_FLOOR'].filter((c) => c in (first?.tally ?? {})));
    expect(run().tally).toEqual(first?.tally);
    expect(m.ms).toBeLessThan(3000 * S); // ~10x measured on the recording machine
  });
});

describe('resource limits', () => {
  it('16 equal payments, worst case: candidates capped at 256, bounded time', () => {
    // 16 payments of net 1, expected 8: every 8-subset qualifies (C(16,8) = 12870 matches) and is cut to 256.
    const found = Array.from({ length: 16 }, (_, i): FoundPayment => ({ id: `eq${String(i).padStart(2, '0')}`, token: 't', net: 1n, blockTime: 100 }));
    const q: GroupQuery = { chainId: 84532, token: 't', expectedNet: 8n, toleranceBps: 0, windowSec: 0 };
    const reps = 10 * S;
    let last: ReturnType<typeof matchSplitGroup> | undefined;
    const m = measure('worstCase16Equal', () => {
      for (let i = 0; i < reps; i += 1) last = matchSplitGroup(found, q);
      return { reps };
    });
    expect(last?.candidates.length).toBe(MAX_RETURNED_CANDIDATES);
    expect(last?.capped).toBe(true);
    expect(last?.truncated).toBe(false);
    for (const c of last?.candidates ?? []) expect(c).toHaveLength(8);
    expect(m.ms).toBeLessThan(8000 * S); // ~10x measured on the recording machine
  });

  it('ids and tokens at MAX_PAYMENT_ID_LENGTH are accepted; one more is rejected', () => {
    const idOf = (i: number): string => `${i.toString(16).padStart(4, '0')}`.padEnd(MAX_PAYMENT_ID_LENGTH, 'f');
    const token = 't'.repeat(MAX_PAYMENT_ID_LENGTH);
    const found = Array.from({ length: 16 }, (_, i): FoundPayment => ({ id: idOf(i), token, net: 1n, blockTime: 100 + i }));
    const q: GroupQuery = { chainId: 84532, token, expectedNet: 8n, toleranceBps: 0, windowSec: 100 };
    const reps = 5 * S;
    let last: ReturnType<typeof matchSplitGroup> | undefined;
    const m = measure('maxLengthIds', () => {
      for (let i = 0; i < reps; i += 1) last = matchSplitGroup(found, q);
      return { reps, idLength: MAX_PAYMENT_ID_LENGTH };
    });
    expect(last?.candidates.length).toBe(MAX_RETURNED_CANDIDATES);
    expect(last?.capped).toBe(true);
    expect(m.ms).toBeLessThan(6000 * S); // ~10x measured on the recording machine
    expect(codeOf(() => matchSplitGroup([{ ...(found[0] as FoundPayment), id: `${idOf(0)}f` }], q))).toBe('INVALID_INPUT');
    expect(codeOf(() => matchSplitGroup(found, { ...q, token: `${token}t` }))).toBe('INVALID_INPUT');
  });
});
