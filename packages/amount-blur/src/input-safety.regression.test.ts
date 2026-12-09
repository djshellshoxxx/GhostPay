import { describe, expect, it } from 'vitest';
import { AmountBlurError } from './errors.js';
import { MAX_PAYMENT_ID_LENGTH, matchSplitGroup, type FoundPayment, type GroupQuery } from './group.js';
import { seeded } from './rng.testutil.js';
import { assertDistinctPartKeys, planSplit, remainingAfter, reviewPlan, type PlanOptions } from './split.js';
import { pickBufferPart, assertPlanInvariants, totalsOf } from './fees.js';
import { shuffle } from './random.js';
import { snapUp } from './grid.js';

// GP-AMTSHAPE-FINAL regressions D1-D4. Each case failed on base b40f2eca before its repair
// (evidence: docs/handoffs/GP-AMTSHAPE-FINAL/FINDINGS.md). Synthetic inputs only.

const plain = (o: Partial<PlanOptions> = {}): PlanOptions => ({
  mode: 'split',
  chainId: 84532,
  decimals: 6,
  invoiceNet: 1_000_000n,
  kMin: 2,
  kMax: 4,
  minPartBase: 400n,
  gapMinSec: 1,
  gapMaxSec: 2,
  horizonSec: 3600,
  expiresInSec: 86_400,
  roundMaxBps: 0,
  random: seeded(913),
  ...o,
});

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof AmountBlurError ? e.code : `non-AmountBlurError:${(e as Error).name}`;
  }
  return undefined;
};

const q = (o: Partial<GroupQuery> = {}): GroupQuery => ({
  chainId: 84532,
  token: '0xtoken',
  expectedNet: 1000n,
  toleranceBps: 0,
  windowSec: 600,
  ...o,
});

describe('D1: planSplit reads every option once (stale or mutated caller input)', () => {
  it('an accessor that changes invoiceNet after validation cannot produce a negative overpay', () => {
    let reads = 0;
    const o = plain();
    Object.defineProperty(o, 'invoiceNet', {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? 1_000_000n : 9_000_000n;
      },
    });
    const p = planSplit(o);
    expect(reads).toBe(1);
    expect(p.overpayNet).toBeGreaterThanOrEqual(0n);
    expect(p.netTotal).toBeGreaterThanOrEqual(1_000_000n);
    expect(p.overpayNet).toBe(p.netTotal - 1_000_000n);
  });

  it('a random source that mutates the options object mid-plan does not change the plan inputs', () => {
    const inner = seeded(7);
    const o = { ...plain() } as { -readonly [K in keyof PlanOptions]: PlanOptions[K] };
    let calls = 0;
    o.random = {
      getRandomValues<T extends ArrayBufferView | null>(a: T): T {
        calls += 1;
        o.invoiceNet = 5_000_000n;
        o.kMax = 8;
        o.minPartBase = 1n;
        inner.getRandomValues(a as unknown as Uint8Array<ArrayBuffer>);
        return a;
      },
    };
    const p = planSplit(o);
    expect(calls).toBeGreaterThan(0);
    expect(p.parts.length).toBeLessThanOrEqual(4);
    expect(p.netTotal - p.overpayNet).toBe(1_000_000n);
    for (const part of p.parts) expect(part.gross).toBeGreaterThanOrEqual(400n);
  });

  it('rejects a non-object options argument with a typed error', () => {
    expect(code(() => planSplit(null as unknown as PlanOptions))).toBe('INVALID_INPUT');
    expect(code(() => planSplit(5 as unknown as PlanOptions))).toBe('INVALID_INPUT');
  });
});

describe('D2: matchSplitGroup payment identifiers and input types', () => {
  it('rejects ids that differ only by letter case (one payment observed twice)', () => {
    const found: FoundPayment[] = [
      { id: '0xAB', token: '0xtoken', net: 500n, blockTime: 1 },
      { id: '0xab', token: '0xtoken', net: 500n, blockTime: 1 },
    ];
    expect(code(() => matchSplitGroup(found, q()))).toBe('INVALID_INPUT');
  });

  it('rejects ids longer than MAX_PAYMENT_ID_LENGTH before any search (bounded work)', () => {
    const long = 'x'.repeat(MAX_PAYMENT_ID_LENGTH + 1);
    const found: FoundPayment[] = [
      { id: long, token: '0xtoken', net: 500n, blockTime: 1 },
      { id: 'b', token: '0xtoken', net: 500n, blockTime: 1 },
    ];
    expect(code(() => matchSplitGroup(found, q()))).toBe('INVALID_INPUT');
    expect(MAX_PAYMENT_ID_LENGTH).toBe(256);
  });

  it('accepts ids at the maximum length and stays fast with a full 16-payment pool', () => {
    const found: FoundPayment[] = Array.from({ length: 16 }, (_, i) => ({
      id: String(i).padStart(MAX_PAYMENT_ID_LENGTH, 'x'),
      token: '0xtoken',
      net: 100n,
      blockTime: i,
    }));
    const t0 = performance.now();
    const m = matchSplitGroup(found, q({ expectedNet: 800n, windowSec: 100 }));
    const ms = performance.now() - t0;
    expect(m.capped).toBe(true);
    expect(m.candidates).toHaveLength(256);
    expect(ms).toBeLessThan(5_000);
  });

  it.each([
    ['token undefined', { token: undefined }],
    ['token number', { token: 5 }],
    ['token empty', { token: '' }],
  ])('rejects a query with %s as INVALID_INPUT', (_name, over) => {
    expect(code(() => matchSplitGroup([], q(over as Partial<GroupQuery>)))).toBe('INVALID_INPUT');
  });

  it.each([
    ['numeric id', { id: 5 }],
    ['empty id', { id: '' }],
    ['numeric token', { token: 7 }],
    ['null entry', null],
  ])('rejects a payment with %s as INVALID_INPUT', (_name, over) => {
    const f = over === null ? null : { id: 'a', token: '0xtoken', net: 1n, blockTime: 1, ...over };
    expect(code(() => matchSplitGroup([f as unknown as FoundPayment], q()))).toBe('INVALID_INPUT');
  });

  it('rejects a non-array payment list and a non-object query', () => {
    expect(code(() => matchSplitGroup('x' as unknown as FoundPayment[], q()))).toBe('INVALID_INPUT');
    expect(code(() => matchSplitGroup([], null as unknown as GroupQuery))).toBe('INVALID_INPUT');
  });

  it('reads each payment field once: an accessor cannot inflate a candidate after validation', () => {
    let reads = 0;
    const tricky = { id: 'b', token: '0xtoken', blockTime: 2 } as { id: string; token: string; blockTime: number; net: bigint };
    Object.defineProperty(tricky, 'net', {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? 1n : 500n;
      },
    });
    const m = matchSplitGroup([{ id: 'a', token: '0xtoken', net: 500n, blockTime: 1 }, tricky], q());
    expect(reads).toBe(1);
    expect(m.candidates).toEqual([]);
  });
});

describe('D3: remainingAfter rejects malformed progress and tampered plans with typed errors', () => {
  const plan = planSplit(plain());

  it('rejects a paid list that is not a Set', () => {
    expect(code(() => remainingAfter(plan, [0, 0] as unknown as ReadonlySet<number>))).toBe('INVALID_INPUT');
  });

  it('rejects a plan whose part indexes do not match their positions', () => {
    const parts = plan.parts.map((p, i) => ({ ...p, index: i === 0 ? 1 : p.index }));
    expect(code(() => remainingAfter({ ...plan, parts }, new Set([1])))).toBe('INVALID_INPUT');
  });
});

describe('D4: assertDistinctPartKeys validates formats so reuse cannot hide behind a variant', () => {
  const ok = [
    { stealthAddress: '0x' + '11'.repeat(20), ephemeralPubKey: '0x02' + 'aa'.repeat(32) },
    { stealthAddress: '0x' + '22'.repeat(20), ephemeralPubKey: '0x03' + 'bb'.repeat(32) },
  ];

  it('still accepts distinct well-formed keys', () => {
    expect(() => assertDistinctPartKeys(ok)).not.toThrow();
  });

  it.each([
    ['address without 0x', { stealthAddress: '11'.repeat(20) }],
    ['empty address', { stealthAddress: '' }],
    ['short address', { stealthAddress: '0x11' }],
    ['key without 0x', { ephemeralPubKey: '02' + 'aa'.repeat(32) }],
    ['uncompressed key prefix', { ephemeralPubKey: '0x04' + 'aa'.repeat(32) }],
    ['empty key', { ephemeralPubKey: '' }],
    ['numeric key', { ephemeralPubKey: 5 }],
  ])('rejects %s as INVALID_INPUT', (_name, over) => {
    const bad = [ok[0]!, { ...ok[1]!, ...over } as (typeof ok)[number]];
    expect(code(() => assertDistinctPartKeys(bad))).toBe('INVALID_INPUT');
  });

  it('rejects a non-array argument', () => {
    expect(code(() => assertDistinctPartKeys('x' as unknown as typeof ok))).toBe('INVALID_INPUT');
  });
});

describe('R1: reviewPlan checks the stated totals and figures against the plan parts', () => {
  const plan = planSplit(plain());
  const k = plan.parts.length;
  const rewrite = (o: Record<string, unknown>) => ({ ...plan, ...o });

  it('still reviews a real planSplit plan with the same figures', () => {
    const r = reviewPlan(plan);
    expect(r).toEqual({
      walletPrompts: k,
      extraGasParts: k - 1,
      grossTotal: plan.grossTotal,
      feeTotal: plan.feeTotal,
      netTotal: plan.netTotal,
      feeDeltaBase: r.feeDeltaBase,
      overpayNet: plan.overpayNet,
    });
    expect(r.feeDeltaBase >= 0n && r.feeDeltaBase <= BigInt(k - 1)).toBe(true);
  });

  it('refuses self-consistent totals that differ from the parts', () => {
    const forged = rewrite({ grossTotal: 2n, feeTotal: 0n, netTotal: 2n, overpayNet: 0n });
    expect(code(() => reviewPlan(forged))).toBe('INVALID_INPUT');
  });

  it('refuses a single wrong stated total', () => {
    expect(code(() => reviewPlan(rewrite({ grossTotal: plan.grossTotal + 1n, feeTotal: plan.feeTotal + 1n })))).toBe('INVALID_INPUT');
    expect(code(() => reviewPlan(rewrite({ feeTotal: plan.feeTotal + 1n, netTotal: plan.netTotal - 1n })))).toBe('INVALID_INPUT');
  });

  it('refuses parts replaced by empty objects with matching extraGasParts', () => {
    const empties = plan.parts.map(() => ({}));
    expect(code(() => reviewPlan(rewrite({ parts: empties })))).toBe('INVALID_INPUT');
    expect(
      code(() => reviewPlan({ parts: [{}, {}], extraGasParts: 1, grossTotal: 1000n, feeTotal: 5n, netTotal: 995n, overpayNet: 0n } as never)),
    ).toBe('INVALID_INPUT');
    expect(
      code(() => reviewPlan({ parts: [{}, {}], extraGasParts: 1, grossTotal: 4000n, feeTotal: 0n, netTotal: 4000n, overpayNet: 123456n } as never)),
    ).toBe('INVALID_INPUT');
  });

  it('refuses overpayNet at or above netTotal, and negative', () => {
    expect(code(() => reviewPlan(rewrite({ overpayNet: plan.netTotal })))).toBe('INVALID_INPUT');
    expect(code(() => reviewPlan(rewrite({ overpayNet: plan.netTotal + 123456n })))).toBe('INVALID_INPUT');
    expect(code(() => reviewPlan(rewrite({ overpayNet: -1n })))).toBe('INVALID_INPUT');
  });

  it('refuses permuted part indexes', () => {
    const parts = [...plan.parts];
    [parts[0], parts[1]] = [parts[1]!, parts[0]!];
    expect(code(() => reviewPlan(rewrite({ parts })))).toBe('INVALID_INPUT');
  });

  it('refuses a part whose fee or net does not match the router split of its gross', () => {
    const parts = plan.parts.map((p, i) => (i === 0 ? { ...p, fee: p.fee + 1n, net: p.net - 1n } : p));
    expect(code(() => reviewPlan(rewrite({ parts })))).toBe('INVALID_INPUT');
  });
});

describe('R2: Array/length/slice reads on hostile proxies surface as INVALID_INPUT', () => {
  const revoked = (): never => {
    const r = Proxy.revocable([] as unknown[], {});
    r.revoke();
    return r.proxy as never;
  };
  const throwing = (): never => new Proxy([] as unknown[], { get: () => { throw new Error('x'); } }) as never;
  const throwingObj = (): never => new Proxy({}, { get: () => { throw new Error('x'); } }) as never;
  const rng = seeded(7);
  const entries: [string, (v: never) => unknown][] = [
    ['matchSplitGroup', (v) => matchSplitGroup(v, q())],
    ['assertDistinctPartKeys', (v) => assertDistinctPartKeys(v)],
    ['totalsOf', (v) => totalsOf(v)],
    ['assertPlanInvariants', (v) => assertPlanInvariants(v, 1000n, 0n, 400n)],
    ['pickBufferPart', (v) => pickBufferPart(v)],
    ['shuffle', (v) => shuffle(rng, v)],
  ];
  it.each(entries)('%s: revoked proxy', (_n, fn) => {
    expect(code(() => fn(revoked()))).toBe('INVALID_INPUT');
  });
  it.each(entries)('%s: proxy with a throwing get trap', (_n, fn) => {
    expect(code(() => fn(throwing()))).toBe('INVALID_INPUT');
  });

  it('remainingAfter and reviewPlan: revoked / throwing proxy as plan', () => {
    const r = Proxy.revocable({}, {});
    r.revoke();
    for (const bad of [r.proxy, throwingObj()]) {
      expect(code(() => remainingAfter(bad as never, new Set()))).toBe('INVALID_INPUT');
      expect(code(() => reviewPlan(bad as never))).toBe('INVALID_INPUT');
    }
  });
});

describe('R5: re-review round 2 (read-once length, revoked paid, species-controlled copies)', () => {
  const plan = planSplit(plain({ kMin: 2, kMax: 2 }));

  it('reviewPlan reads parts.length once (a length that changes between reads is refused, not mis-counted)', () => {
    let reads = 0;
    const parts = new Proxy([...plan.parts], {
      get(t, k, r) {
        if (k === 'length') {
          reads += 1;
          // Reviewer's reproduction: the pre-fix code read length 6 times; the 6th read set walletPrompts.
          return reads >= 6 ? 3 : 2;
        }
        return Reflect.get(t, k, r) as unknown;
      },
    });
    // extraGasParts 2 matches only the inflated count; walletPrompts 3 would match no checked part.
    expect(code(() => reviewPlan({ ...plan, parts, extraGasParts: 2 }))).toBe('INVALID_INPUT');
  });

  it('remainingAfter: a revoked proxy as paid is INVALID_INPUT', () => {
    const r = Proxy.revocable(new Set<number>(), {});
    r.revoke();
    expect(code(() => remainingAfter(plan, r.proxy))).toBe('INVALID_INPUT');
  });

  it('remainingAfter: a Set subclass whose iterator throws is INVALID_INPUT', () => {
    class Boom extends Set<number> {
      override *[Symbol.iterator](): SetIterator<number> {
        yield* [];
        throw new Error('boom');
      }
    }
    expect(code(() => remainingAfter(plan, new Boom()))).toBe('INVALID_INPUT');
  });

  // An Array subclass whose Symbol.species returns a hostile object: slice()/Array.from would hand it back.
  const hostileSpecies = <T,>(items: T[]): T[] => {
    class Evil<U> extends Array<U> {
      static override get [Symbol.species](): ArrayConstructor {
        return function () {
          return new Proxy([], {
            get(t, k, r) {
              if (k === 'length') throw new Error('species length');
              return Reflect.get(t, k, r) as unknown;
            },
          });
        } as unknown as ArrayConstructor;
      }
    }
    const e = new Evil<T>();
    for (const x of items) e.push(x);
    return e;
  };

  it('shuffle copies by index into a plain array (no species-controlled copy)', () => {
    const out = shuffle(seeded(1), hostileSpecies([1, 2, 3]));
    expect(Object.getPrototypeOf(out)).toBe(Array.prototype);
    expect([...out].sort()).toEqual([1, 2, 3]);
  });

  it('snapUp copies the grid by index (no species-controlled copy)', () => {
    const r = snapUp(1000n, { stepsBase: hostileSpecies([1n, 2n, 5n]) }, 100, 84532);
    expect(r.value).toBe(1000n);
  });
});
