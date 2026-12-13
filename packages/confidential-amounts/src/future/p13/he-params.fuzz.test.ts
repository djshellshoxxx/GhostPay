/**
 * Seeded fuzz of the dormant HE-standard parameter lookups (DEVIATIONS P13-28) over hostile inputs.
 * Complements `he-params.test.ts` (fixed edge cases, one minRingDim/maxLog2Q property over valid-typed inputs):
 * here every argument is arbitrary (NaN, Infinity, floats, negatives, bigint, strings, boxed values, null-prototype
 * and `__proto__` objects, Proxies, accessors). Oracle: an independent Map built from `HE_STD_TABLE` rows.
 * Reproduce a failure with the printed fast-check `seed` and `path`.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  HE_DISTS,
  HE_LEVELS,
  HE_STD_TABLE,
  checkParams,
  maxLog2Q,
  minRingDim,
  type HeDist,
  type HeLevel,
  type HeLookupOptions,
  type HeParams,
} from './he-params.js';

const SEED = 0x13_28_0a;
const RUNS = 3000;
const cfg = { seed: SEED, numRuns: RUNS } as const;

/** Independent oracle, keyed without any shared helper from the module under test. */
const ORACLE = new Map<string, { max: number; extended: boolean }>();
for (const r of HE_STD_TABLE) ORACLE.set(JSON.stringify([r.dist, r.level, r.ringDim]), { max: r.maxLog2Q, extended: r.extended });

function oracleMax(dist: unknown, level: unknown, ringDim: unknown, ext: boolean): number | null {
  if (typeof dist !== 'string' || typeof level !== 'string' || typeof ringDim !== 'number') return null;
  const row = ORACLE.get(JSON.stringify([dist, level, ringDim]));
  if (row === undefined || (row.extended && !ext)) return null;
  return row.max;
}

function oracleMinRing(dist: unknown, level: unknown, q: unknown, ext: boolean): number | null {
  if (typeof q !== 'number' || !Number.isSafeInteger(q) || q <= 0) return null;
  if (typeof dist !== 'string' || typeof level !== 'string') return null;
  let best: number | null = null;
  for (const r of HE_STD_TABLE) {
    if (r.dist !== dist || r.level !== level || (r.extended && !ext) || q > r.maxLog2Q) continue;
    if (best === null || r.ringDim < best) best = r.ringDim;
  }
  return best;
}

const awkwardNumbers = fc.constantFrom(
  0, -0, 1, -1, 2, 3, 1023, 1024, 1025, 4096, 65536, 131072, 262144, 2 ** 30, 2 ** 30 + 1, 2 ** 31, 2 ** 32, 2 ** 53, 2 ** 53 - 1,
  -(2 ** 31), -(2 ** 53), Number.MAX_VALUE, Number.MIN_VALUE, 5e-324, 1e21, Number.NaN, Infinity, -Infinity, 0.5, 4096.0000001,
);

const weirdObject = fc.oneof(
  fc.constant(Object.create(null) as object),
  fc.constant(JSON.parse('{"__proto__":{"allowExtended":true}}') as object),
  fc.constant(new Proxy({}, { get: () => 'error' })),
  fc.constant(new Number(4096)),
  fc.constant(new String('error')),
  fc.constant([] as unknown[]),
  fc.constant(() => 1),
  fc.constant(Symbol('x')),
);

const anyValue: fc.Arbitrary<unknown> = fc.oneof(
  awkwardNumbers,
  fc.double({ noNaN: false }),
  fc.integer(),
  fc.bigInt(),
  fc.string({ maxLength: 40 }),
  fc.boolean(),
  fc.constantFrom(undefined, null),
  weirdObject,
  fc.anything({ maxDepth: 3, withBigInt: true, withNullPrototype: true, withObjectString: true, withSparseArray: true }),
);

const nameFragments = fc.constantFrom(...HE_DISTS, ...HE_LEVELS, '|', '', '__proto__', 'constructor', 'toString', 'hasOwnProperty', ' ', 'uniform|128_classic');
const hostileName: fc.Arbitrary<unknown> = fc.oneof(
  fc.array(nameFragments, { maxLength: 4 }).map((a) => a.join('')),
  fc.constantFrom(...HE_DISTS, ...HE_LEVELS),
  anyValue,
);

/** Mostly valid-typed ring dimensions and moduli with hostile neighbours, so the table is actually hit. */
const hostileRing: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom(1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072),
  fc.integer({ min: -5, max: 140000 }),
  anyValue,
);
const hostileQ: fc.Arbitrary<unknown> = fc.oneof(fc.integer({ min: -5, max: 2000 }), awkwardNumbers, anyValue);

const hostileOpts: fc.Arbitrary<unknown> = fc.oneof(
  fc.constant(undefined),
  fc.constant({ allowExtended: true }),
  fc.constant({ allowExtended: false }),
  fc.record({ allowExtended: anyValue }, { requiredKeys: [] }),
  anyValue,
);

/** Only a literal `true` may opt in; everything else (1, 'true', objects, inherited keys) must not. */
function optsAllow(o: unknown): boolean {
  return typeof o === 'object' && o !== null && Object.getOwnPropertyDescriptor(o, 'allowExtended')?.value === true;
}

function runSafe<T>(fn: () => T): { ok: true; value: T } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error };
  }
}

describe('fuzz: HE-standard lookups over hostile inputs', () => {
  it('maxLog2Q and minRingDim never throw, never return 0 or a non-table value, and match the independent oracle', () => {
    const polluted = Object.keys(Object.prototype).length;
    fc.assert(
      fc.property(hostileName, hostileName, hostileRing, hostileQ, hostileOpts, (dist, level, ringDim, q, opts) => {
        const ext = optsAllow(opts);
        const a = runSafe(() => maxLog2Q(dist as HeDist, level as HeLevel, ringDim as number, opts as HeLookupOptions));
        const b = runSafe(() => minRingDim(dist as HeDist, level as HeLevel, q as number, opts as HeLookupOptions));
        // opts that are hostile accessors are not generated here (see the accessor test); plain data never throws.
        expect(a.ok, 'maxLog2Q threw').toBe(true);
        expect(b.ok, 'minRingDim threw').toBe(true);
        if (!a.ok || !b.ok) return;
        expect(a.value).toBe(oracleMax(dist, level, ringDim, ext));
        expect(b.value).toBe(oracleMinRing(dist, level, q, ext));
        // Out-of-table is null, never 0, NaN or a doubled fallback.
        for (const v of [a.value, b.value]) expect(v === null || (Number.isSafeInteger(v) && v > 0)).toBe(true);
      }),
      cfg,
    );
    expect(Object.keys(Object.prototype).length).toBe(polluted);
  });

  it('checkParams returns a result object for any input and agrees with the oracle', () => {
    const paramsArb: fc.Arbitrary<unknown> = fc.oneof(
      fc.record({ dist: hostileName, level: hostileName, ringDim: hostileRing, log2q: hostileQ }, { requiredKeys: [] }),
      fc.record({ dist: fc.constantFrom(...HE_DISTS), level: fc.constantFrom(...HE_LEVELS), ringDim: hostileRing, log2q: hostileQ }),
      anyValue,
    );
    fc.assert(
      fc.property(paramsArb, hostileOpts, (params, opts) => {
        const ext = optsAllow(opts);
        const r = runSafe(() => checkParams(params as HeParams, opts as HeLookupOptions));
        expect(r.ok, 'checkParams threw').toBe(true);
        if (!r.ok) return;
        const res = r.value;
        expect(typeof res.ok).toBe('boolean');
        if (!res.ok) {
          expect(typeof res.reason).toBe('string');
          expect(res.reason.length).toBeGreaterThan(0);
          // A refusal never echoes the offending input (fixed text plus table numbers only).
          return;
        }
        // ok:true means exactly: a row exists, log2q is a positive integer at most its bound, ring is a power of two.
        const p = params as Record<string, unknown>;
        const max = oracleMax(p['dist'], p['level'], p['ringDim'], ext);
        expect(max).not.toBeNull();
        expect(res.maxLog2Q).toBe(max);
        const q = p['log2q'];
        expect(typeof q === 'number' && Number.isSafeInteger(q) && q >= 1 && q <= (max ?? 0)).toBe(true);
        const n = p['ringDim'] as number;
        expect(Number.isSafeInteger(n) && n > 0 && (n & (n - 1)) === 0).toBe(true);
        // Consistency with minRingDim: the smallest sufficient ring is not larger than the declared one.
        const least = oracleMinRing(p['dist'], p['level'], q, ext);
        expect(least).not.toBeNull();
        expect(least as number).toBeLessThanOrEqual(n);
      }),
      cfg,
    );
  });

  it('checkParams accepts every value a lookup reports and refuses one more (boundary round trip)', () => {
    fc.assert(
      fc.property(fc.constantFrom(...HE_STD_TABLE), fc.boolean(), fc.integer({ min: -3, max: 3 }), (row, ext, delta) => {
        const opts = ext ? { allowExtended: true } : undefined;
        const q = row.maxLog2Q + delta;
        const res = checkParams({ dist: row.dist, level: row.level, ringDim: row.ringDim, log2q: q }, opts);
        const usable = ext || !row.extended;
        expect(res.ok).toBe(usable && q >= 1 && q <= row.maxLog2Q);
        expect(maxLog2Q(row.dist, row.level, row.ringDim, opts)).toBe(usable ? row.maxLog2Q : null);
        if (usable && q >= 1) {
          const n = minRingDim(row.dist, row.level, q, opts);
          expect(res.ok).toBe(n !== null && n <= row.ringDim);
          if (res.ok) expect(maxLog2Q(row.dist, row.level, n as number, opts)!).toBeGreaterThanOrEqual(q);
        }
      }),
      cfg,
    );
  });

  it('minRingDim is monotone non-decreasing in log2q and null stays null once reached', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...HE_DISTS),
        fc.constantFrom(...HE_LEVELS),
        fc.boolean(),
        fc.integer({ min: 1, max: 2000 }),
        fc.integer({ min: 0, max: 400 }),
        (d, l, ext, q1, dq) => {
          const opts = { allowExtended: ext };
          const lo = minRingDim(d, l, q1, opts);
          const hi = minRingDim(d, l, q1 + dq, opts);
          if (lo === null) expect(hi).toBeNull();
          else if (hi !== null) expect(hi).toBeGreaterThanOrEqual(lo);
          // Round trip: the reported ring supports q; the next smaller tabulated ring (if any) does not.
          if (hi !== null) {
            expect(maxLog2Q(d, l, hi, opts)!).toBeGreaterThanOrEqual(q1 + dq);
            if (hi > 1024) {
              const smaller = maxLog2Q(d, l, hi / 2, opts);
              if (smaller !== null) expect(smaller).toBeLessThan(q1 + dq);
            }
          }
        },
      ),
      cfg,
    );
  });

  it('rejects numeric lookalikes: boxed, string, bigint, float and unsafe-integer ring dimensions and moduli', () => {
    fc.assert(
      fc.property(fc.constantFrom(...HE_STD_TABLE), (row) => {
        const lookalikes: unknown[] = [
          String(row.ringDim), BigInt(row.ringDim), new Number(row.ringDim), [row.ringDim], row.ringDim + 0.5, row.ringDim + 1e-9,
          -row.ringDim, row.ringDim * 2 ** 40, `${row.ringDim}.0`, Number.NaN, Infinity,
        ];
        for (const bad of lookalikes) {
          expect(maxLog2Q(row.dist, row.level, bad as number, { allowExtended: true })).toBeNull();
          expect(checkParams({ dist: row.dist, level: row.level, ringDim: bad as number, log2q: 1 }, { allowExtended: true }).ok).toBe(false);
        }
        const qLookalikes: unknown[] = [String(row.maxLog2Q), BigInt(row.maxLog2Q), new Number(row.maxLog2Q), row.maxLog2Q - 0.5, 0, -1, Number.NaN, Infinity, 2 ** 53];
        for (const bad of qLookalikes) {
          expect(minRingDim(row.dist, row.level, bad as number, { allowExtended: true })).toBeNull();
          expect(checkParams({ dist: row.dist, level: row.level, ringDim: row.ringDim, log2q: bad as number }, { allowExtended: true }).ok).toBe(false);
        }
      }),
      cfg,
    );
  });

  it('only a literal allowExtended: true opts in; truthy lookalikes and inherited keys do not', () => {
    const ext = HE_STD_TABLE.filter((r) => r.extended);
    expect(ext.length).toBeGreaterThan(0);
    const inherited = Object.create({ allowExtended: true }) as HeLookupOptions;
    const lookalikes: unknown[] = [1, 'true', {}, [], new Boolean(true), 'yes', inherited, JSON.parse('{"__proto__":{"allowExtended":true}}')];
    for (const r of ext) {
      for (const o of lookalikes) {
        const opts = { allowExtended: o } as unknown as HeLookupOptions;
        expect(maxLog2Q(r.dist, r.level, r.ringDim, opts)).toBeNull();
        expect(minRingDim(r.dist, r.level, r.maxLog2Q, opts)).not.toBe(r.ringDim);
        expect(checkParams({ dist: r.dist, level: r.level, ringDim: r.ringDim, log2q: 1 }, opts).ok).toBe(false);
      }
      expect(maxLog2Q(r.dist, r.level, r.ringDim, inherited)).toBeNull();
      expect(maxLog2Q(r.dist, r.level, r.ringDim, { allowExtended: true })).toBe(r.maxLog2Q);
    }
  });

  it('hostile accessors and proxies fail closed with a fixed reason and never yield a wrong ok:true', () => {
    const base: HeParams = { dist: 'ternary', level: '128_classic', ringDim: 4096, log2q: 109 };
    const throwing = new Proxy(base, {
      get() {
        throw new Error('boom: secret detail');
      },
    });
    const refused = checkParams(throwing);
    expect(refused).toEqual({ ok: false, reason: 'parameters could not be read' });
    let reads = 0;
    const flipping = {
      get dist() {
        return reads++ === 0 ? 'ternary' : 'gaussian';
      },
      level: '128_classic',
      ringDim: 4096,
      log2q: 109,
    };
    expect(checkParams(flipping as unknown as HeParams)).toMatchObject({ ok: true, maxLog2Q: 109 });
    expect(reads).toBe(1); // each field is read once
    let qReads = 0;
    const growing = { dist: 'ternary', level: '128_classic', ringDim: 4096, get log2q() { return 109 + qReads++; } };
    expect(checkParams(growing as unknown as HeParams)).toMatchObject({ ok: true });
    expect(qReads).toBe(1);
    // Options: a throwing proxy or accessor means "not opted in", and the accessor is never invoked.
    let getterCalls = 0;
    const optsAccessor = { get allowExtended(): boolean { getterCalls++; return true; } };
    const optsProxy = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('nope'); }, get() { throw new Error('nope'); } });
    for (const o of [optsAccessor, optsProxy] as HeLookupOptions[]) {
      expect(maxLog2Q('error', '128_classic', 65536, o)).toBeNull();
      expect(minRingDim('error', '128_classic', 884, o)).toBeNull();
      expect(checkParams({ dist: 'error', level: '128_classic', ringDim: 65536, log2q: 1 }, o).ok).toBe(false);
    }
    expect(getterCalls).toBe(0);
  });

  it('a polluted Object.prototype cannot opt in to extended rows', () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto['allowExtended'] = true;
    try {
      expect(maxLog2Q('error', '128_classic', 65536, {})).toBeNull();
      expect(minRingDim('error', '128_classic', 884, {})).toBeNull();
      expect(checkParams({ dist: 'error', level: '128_classic', ringDim: 65536, log2q: 1 }, {}).ok).toBe(false);
    } finally {
      delete proto['allowExtended'];
    }
  });
});
