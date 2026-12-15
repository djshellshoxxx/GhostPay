import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { P13Error, toResult } from '../errors.js';
import {
  decodeFeeTerms,
  expectedNetFor,
  feeOf,
  grossForAmount,
  protocolFixedTerms,
  sampleFeeRatePpm,
  splitTransferred,
} from './fee-terms.js';
import type { FeeTermsV1 } from './model.js';

// Properties of the fee arithmetic against the SPEC (section 2), with an independent in-test oracle
// (bigint floor division, see docs/agent-results/p13-cv/feemath-oracle.mjs). Every assert has an explicit seed.

const D = 1_000_000n;
const U64 = (1n << 64n) - 1n;
const codeOf = (fn: () => unknown): string => {
  const r = toResult(fn);
  return r.ok ? 'ok' : r.code;
};
const amaxOf = (r: number): bigint => U64 - (U64 * BigInt(r)) / D;
const oFee = (g: bigint, r: number): bigint => (g * BigInt(r)) / D;
const oNet = (g: bigint, r: number): bigint => g - oFee(g, r);

function terms(ratePpm: number, responsibility: 'sender' | 'recipient', rateSource: 'sampled' | 'protocol-fixed' = 'sampled'): FeeTermsV1 {
  return decodeFeeTerms({
    schema: 'ghostpay.p13.fee-terms/v1',
    ratePpm,
    rateSource,
    basis: 'transferred',
    rounding: 'floor',
    responsibility,
    collection: 'confidential',
  });
}

const rateArb = fc.integer({ min: 900, max: 3199 });
/** Amount in `lo..amax(r)`, biased toward small values and the overflow boundary. */
const amountFor = (r: number, lo: bigint): fc.Arbitrary<bigint> => {
  const amax = amaxOf(r);
  return fc.oneof(
    fc.bigInt({ min: lo, max: lo + 5000n }),
    fc.bigInt({ min: lo, max: amax }),
    fc.integer({ min: 0, max: 3000 }).map((k) => amax - BigInt(k)),
    fc.bigInt({ min: lo, max: 1n << 40n }),
  ).filter((a) => a >= lo && a <= amax);
};
const rateAndAmount = (lo: bigint): fc.Arbitrary<readonly [number, bigint]> =>
  rateArb.chain((r) => amountFor(r, lo).map((a) => [r, a] as const));
const anyUint64 = fc.oneof(
  fc.bigInt({ min: 1n, max: 100_000n }),
  fc.bigInt({ min: 1n, max: U64 }),
  fc.integer({ min: 0, max: 5000 }).map((k) => U64 - BigInt(k)),
);

describe('fee terms properties: gross and net arithmetic', () => {
  const SEED = 130201;
  it(`sender-pays gross is exact and minimal over all rates and amounts 1112..amax(r) (seed ${SEED})`, () => {
    fc.assert(
      fc.property(rateAndAmount(1112n), ([r, a]) => {
        const g = grossForAmount(a, terms(r, 'sender'));
        expect(g >= a && g <= U64).toBe(true);
        expect(oNet(g, r)).toBe(a);
        expect(g === 1n || oNet(g - 1n, r) < a).toBe(true);
        expect(expectedNetFor(a, terms(r, 'sender'))).toBe(a);
        expect(oNet(g - 1n, r) < a).toBe(true);
      }),
      { seed: SEED, numRuns: 3000 },
    );
  });

  const SEED2 = 130202;
  it(`protocol-fixed sender-pays is exact and minimal for every amount 1..amax(2500), dust included (seed ${SEED2})`, () => {
    const t = protocolFixedTerms('payer_pays');
    fc.assert(
      fc.property(amountFor(2500, 1n), (a) => {
        const g = grossForAmount(a, t);
        expect(oNet(g, 2500)).toBe(a);
        expect(g === 1n || oNet(g - 1n, 2500) < a).toBe(true);
        expect(g <= U64).toBe(true);
      }),
      { seed: SEED2, numRuns: 3000 },
    );
  });

  const SEED3 = 130203;
  it(`sender-pays refuses exactly amax(r)+1 and above with P13_AMOUNT_RANGE (seed ${SEED3})`, () => {
    fc.assert(
      fc.property(rateArb, fc.integer({ min: 1, max: 1000 }), (r, k) => {
        const t = terms(r, 'sender');
        const amax = amaxOf(r);
        expect(codeOf(() => grossForAmount(amax, t))).toBe('ok');
        expect(codeOf(() => grossForAmount(amax + BigInt(k), t))).toBe('P13_AMOUNT_RANGE');
      }),
      { seed: SEED3, numRuns: 500 },
    );
  });

  const SEED4 = 130204;
  it(`recipient-pays: gross == amount and net == amount - floor(amount*r/1e6) (seed ${SEED4})`, () => {
    fc.assert(
      fc.property(rateAndAmount(1112n), ([r, a]) => {
        const t = terms(r, 'recipient');
        expect(grossForAmount(a, t)).toBe(a);
        expect(expectedNetFor(a, t)).toBe(a - (a * BigInt(r)) / D);
        const s = splitTransferred(grossForAmount(a, t), t);
        expect(s.net).toBe(a - (a * BigInt(r)) / D);
        expect(s.fee).toBe((a * BigInt(r)) / D);
      }),
      { seed: SEED4, numRuns: 3000 },
    );
  });

  const SEED5 = 130205;
  it(`splitTransferred conserves, fee < gross and matches the oracle for gross >= 1 (seed ${SEED5})`, () => {
    fc.assert(
      fc.property(rateArb, anyUint64, fc.boolean(), (r, t, sender) => {
        const s = splitTransferred(t, terms(r, sender ? 'sender' : 'recipient'));
        expect(s.gross).toBe(t);
        expect(s.net + s.fee).toBe(t);
        expect(s.fee < s.gross).toBe(true);
        expect(s.net >= 1n).toBe(true);
        expect(s.fee).toBe(oFee(t, r));
        expect(feeOf(t, r)).toBe(oFee(t, r));
      }),
      { seed: SEED5, numRuns: 3000 },
    );
  });

  const SEED6 = 130206;
  it(`net is monotone in t and steps by 0 or 1 per unit (seed ${SEED6})`, () => {
    fc.assert(
      fc.property(rateArb, fc.bigInt({ min: 1n, max: U64 - 1n }), fc.bigInt({ min: 0n, max: 1n << 20n }), (r, t, d) => {
        const t2 = t + d > U64 ? U64 : t + d;
        const a = splitTransferred(t, terms(r, 'recipient')).net;
        const b = splitTransferred(t2, terms(r, 'recipient')).net;
        expect(b >= a).toBe(true);
        const c = splitTransferred(t + 1n, terms(r, 'recipient')).net;
        expect(c - a === 0n || c - a === 1n).toBe(true);
      }),
      { seed: SEED6, numRuns: 3000 },
    );
  });

  const SEED7 = 130207;
  it(`splitTransferred and feeOf refuse values outside 0..2^64-1 (seed ${SEED7})`, () => {
    fc.assert(
      fc.property(rateArb, fc.bigInt({ min: 1n, max: 1n << 70n }), (r, k) => {
        expect(codeOf(() => splitTransferred(U64 + k, terms(r, 'recipient')))).toBe('P13_AMOUNT_RANGE');
        expect(codeOf(() => feeOf(-k, r))).toBe('P13_AMOUNT_RANGE');
      }),
      { seed: SEED7, numRuns: 300 },
    );
  });
});

describe('fee terms properties: decodeFeeTerms', () => {
  const validTerms = fc.oneof(
    fc.record({ rate: rateArb, resp: fc.constantFrom('sender', 'recipient') }).map((x) => terms(x.rate, x.resp)),
    fc.constantFrom('payer_pays', 'seller_pays').map((p) => protocolFixedTerms(p)),
  );
  const KEYS = ['schema', 'ratePpm', 'rateSource', 'basis', 'rounding', 'responsibility', 'collection'] as const;

  const SEED = 130211;
  it(`canonical terms round-trip through JSON and decode to equal frozen objects (seed ${SEED})`, () => {
    fc.assert(
      fc.property(validTerms, (t) => {
        const back = decodeFeeTerms(JSON.parse(JSON.stringify(t)));
        expect(back).toEqual(t);
        expect(Object.isFrozen(back)).toBe(true);
        expect(decodeFeeTerms(back)).toEqual(t);
        expect(JSON.stringify(Object.keys(back))).toBe(JSON.stringify(KEYS));
      }),
      { seed: SEED, numRuns: 1000 },
    );
  });

  const SEED2 = 130212;
  it(`refuses one key added or removed from valid terms (seed ${SEED2})`, () => {
    const extraKey = fc.string({ minLength: 1, maxLength: 12 }).filter((k) => !(KEYS as readonly string[]).includes(k) && k !== '__proto__');
    fc.assert(
      fc.property(validTerms, extraKey, fc.anything(), fc.constantFrom(...KEYS), (t, k, v, drop) => {
        expect(codeOf(() => decodeFeeTerms({ ...t }))).toBe('ok');
        expect(codeOf(() => decodeFeeTerms({ ...t, [k]: v }))).toBe('P13_RECORD_INVALID');
        expect(codeOf(() => decodeFeeTerms(Object.fromEntries(Object.entries(t).filter(([key]) => key !== drop))))).toBe('P13_RECORD_INVALID');
      }),
      { seed: SEED2, numRuns: 1000 },
    );
  });

  // In-test model of each field's domain.
  const inDomain: Record<(typeof KEYS)[number], (v: unknown) => boolean> = {
    schema: (v) => v === 'ghostpay.p13.fee-terms/v1',
    ratePpm: (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 900 && v <= 3199,
    rateSource: (v) => v === 'sampled' || v === 'protocol-fixed',
    basis: (v) => v === 'transferred',
    rounding: (v) => v === 'floor',
    responsibility: (v) => v === 'sender' || v === 'recipient',
    collection: (v) => v === 'confidential',
  };
  const curated: readonly unknown[] = [
    '', 'x', 'ceil', 'gross', 'invoice', 'both', 'transparent', 'public', 'protocol_fixed', 'SAMPLED',
    899, 3200, 0, -1, 1e6, 2500.5, Number.NaN, '2500', 2 ** 53, Infinity, -Infinity, null, undefined, true, false, [], {}, 1n,
  ];

  const SEED3 = 130213;
  it(`refuses any single field changed to an out-of-domain value (seed ${SEED3})`, () => {
    fc.assert(
      fc.property(validTerms, fc.constantFrom(...KEYS), fc.oneof(fc.constantFrom(...curated), fc.anything()), (t, key, v) => {
        fc.pre(!inDomain[key](v));
        const mutated: Record<string, unknown> = { ...t, [key]: v };
        const r = toResult(() => decodeFeeTerms(mutated));
        expect(r.ok).toBe(false);
        if (!r.ok) expect(['P13_RECORD_INVALID', 'P13_FEE_UNSUPPORTED']).toContain(r.code);
      }),
      { seed: SEED3, numRuns: 3000 },
    );
  });

  const SEED4 = 130214;
  it(`protocol-fixed terms refuse every rate except 2500, while the same rate is accepted as sampled (seed ${SEED4})`, () => {
    fc.assert(
      fc.property(rateArb.filter((r) => r !== 2500), fc.constantFrom('sender', 'recipient'), (r, resp) => {
        const base = { ...protocolFixedTerms(resp === 'sender' ? 'payer_pays' : 'seller_pays') };
        expect(codeOf(() => decodeFeeTerms(base))).toBe('ok');
        expect(codeOf(() => decodeFeeTerms({ ...base, ratePpm: r }))).toBe('P13_FEE_UNSUPPORTED');
        expect(codeOf(() => decodeFeeTerms({ ...base, ratePpm: r, rateSource: 'sampled' }))).toBe('ok');
      }),
      { seed: SEED4, numRuns: 500 },
    );
  });

  const SEED5 = 130215;
  it(`refuses accessor, symbol-keyed, class-instance and non-object inputs (seed ${SEED5})`, () => {
    fc.assert(
      fc.property(validTerms, fc.constantFrom(...KEYS), (t, key) => {
        const accessor = { ...t } as Record<string, unknown>;
        Object.defineProperty(accessor, key, { get: () => t[key], enumerable: true });
        expect(codeOf(() => decodeFeeTerms(accessor))).toBe('P13_RECORD_INVALID');
        expect(codeOf(() => decodeFeeTerms({ ...t, [Symbol('k')]: 1 }))).toBe('P13_RECORD_INVALID');
        expect(codeOf(() => decodeFeeTerms(Object.assign(Object.create({ inherited: 1 }), t)))).toBe('P13_RECORD_INVALID');
      }),
      { seed: SEED5, numRuns: 200 },
    );
    for (const v of [null, undefined, 1, 'x', [], [1, 2, 3, 4, 5, 6, 7]]) expect(codeOf(() => decodeFeeTerms(v))).toBe('P13_RECORD_INVALID');
  });
});

describe('fee terms properties: sampleFeeRatePpm over arbitrary rng streams', () => {
  /** Stream rng: hands out consecutive bytes; throws a sentinel when the stream runs dry. */
  class Dry extends Error {}
  function streamRng(bytes: Uint8Array): { rng: (n: number) => Uint8Array; sizes: number[]; consumed: () => number } {
    let pos = 0;
    const sizes: number[] = [];
    return {
      rng: (n) => {
        sizes.push(n);
        if (pos + n > bytes.length) throw new Dry();
        const out = bytes.slice(pos, pos + n);
        pos += n;
        return out;
      },
      sizes,
      consumed: () => pos,
    };
  }
  function oracle(bytes: Uint8Array): { kind: 'rate'; rate: number; draws: number } | { kind: 'internal' } | { kind: 'dry'; draws: number } {
    const words = Math.floor(bytes.length / 2);
    for (let i = 0; i < Math.min(64, words); i++) {
      const w = (bytes[2 * i] as number) * 256 + (bytes[2 * i + 1] as number);
      if (w < 64400) return { kind: 'rate', rate: 900 + (w % 2300), draws: i + 1 };
    }
    return words >= 64 ? { kind: 'internal' } : { kind: 'dry', draws: words + 1 };
  }
  function run(bytes: Uint8Array): void {
    const { rng, sizes, consumed } = streamRng(bytes);
    const want = oracle(bytes);
    let rate: number | undefined;
    let err: unknown;
    try {
      rate = sampleFeeRatePpm(rng);
    } catch (e) {
      err = e;
    }
    expect(sizes.every((n) => n === 2)).toBe(true);
    if (want.kind === 'rate') {
      expect(err).toBeUndefined();
      expect(rate).toBe(want.rate);
      expect(rate !== undefined && rate >= 900 && rate <= 3199).toBe(true);
      expect(sizes.length).toBe(want.draws);
      expect(consumed()).toBe(2 * want.draws);
    } else if (want.kind === 'internal') {
      expect(err).toBeInstanceOf(P13Error);
      expect((err as P13Error).code).toBe('P13_INTERNAL');
      expect(sizes.length).toBe(64);
      expect(consumed()).toBe(128);
    } else {
      expect(err).toBeInstanceOf(Dry);
      expect(sizes.length).toBe(want.draws);
    }
  }

  const SEED = 130221;
  it(`any byte stream yields a rate in 900..3199, P13_INTERNAL after 64 rejects, and 2 bytes per draw (seed ${SEED})`, () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 220 }), run), { seed: SEED, numRuns: 3000 });
  });

  const SEED2 = 130222;
  it(`streams biased toward rejected words reach the 64-reject limit and the accept boundary (seed ${SEED2})`, () => {
    const rejected = fc.integer({ min: 64400, max: 65535 });
    const accepted = fc.integer({ min: 0, max: 64399 });
    const stream = fc
      .tuple(fc.oneof(fc.array(rejected, { minLength: 64, maxLength: 70 }), fc.array(rejected, { minLength: 0, maxLength: 70, size: 'max' })), fc.array(fc.oneof(accepted, rejected), { maxLength: 4 }))
      .map(([rej, tail]) => Uint8Array.from([...rej, ...tail].flatMap((w) => [w >> 8, w & 0xff])));
    let sawInternal = false;
    let sawLateAccept = false;
    fc.assert(
      fc.property(stream, (bytes) => {
        const o = oracle(bytes);
        if (o.kind === 'internal') sawInternal = true;
        if (o.kind === 'rate' && o.draws > 30) sawLateAccept = true;
        run(bytes);
      }),
      { seed: SEED2, numRuns: 1500 },
    );
    expect(sawInternal).toBe(true);
    expect(sawLateAccept).toBe(true);
  });

  const SEED3 = 130223;
  it(`an rng result that is not a 2-byte Uint8Array is P13_INTERNAL, never a rate (seed ${SEED3})`, () => {
    const bad = fc.oneof(
      fc.uint8Array({ maxLength: 40 }).filter((b) => b.length !== 2),
      fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 2, maxLength: 2 }),
      fc.constantFrom<unknown>(null, undefined, 'ab', 7, {}, { length: 2, 0: 1, 1: 2 }, new Uint16Array(2), new Uint8Array(3)),
    );
    fc.assert(
      fc.property(bad, (v) => {
        let calls = 0;
        const r = toResult(() =>
          sampleFeeRatePpm(() => {
            calls++;
            return v as Uint8Array;
          }),
        );
        expect(r).toMatchObject({ ok: false, code: 'P13_INTERNAL' });
        expect(calls).toBe(1);
      }),
      { seed: SEED3, numRuns: 500 },
    );
  });
});
