import { describe, expect, it } from 'vitest';
import { UINT64_MAX } from '../../../abi.js';
import { toResult } from '../errors.js';
import { seededBytes } from '../fixtures.testutil.js';
import { SecretAmount } from '../secret.js';
import { confidentialGrossForNet, confidentialRouterSplit } from '../units.js';
import { ct1Fixture } from './ct1-fixture.testutil.js';
import {
  assertFeeEnforceable,
  assertRatePpm,
  decodeFeeTerms,
  expectedNetFor,
  feeOf,
  formatRatePercent,
  grossForAmount,
  protocolFixedTerms,
  responsibilityFor,
  sampleFeeRatePpm,
  sampleFeeTerms,
  splitTransferred,
} from './fee-terms.js';
import { LIMITS, type FeeTermsV1 } from './model.js';

const D = 1_000_000n;
const codeOf = (fn: () => unknown): string => {
  const r = toResult(fn);
  return r.ok ? 'ok' : r.code;
};
const termsAt = (ratePpm: number, responsibility: 'sender' | 'recipient', rateSource: 'sampled' | 'protocol-fixed' = 'sampled'): FeeTermsV1 => ({
  schema: 'ghostpay.p13.fee-terms/v1',
  ratePpm,
  rateSource,
  basis: 'transferred',
  rounding: 'floor',
  responsibility,
  collection: 'confidential',
});
const big = (b: Uint8Array): bigint => b.reduce((a, x) => (a << 8n) | BigInt(x), 0n);
const scripted = (words: number[]): { rng: (n: number) => Uint8Array; calls: () => number } => {
  let i = 0;
  return {
    rng: (n: number) => {
      expect(n).toBe(2);
      const w = words[i++] ?? 0;
      return Uint8Array.of(w >> 8, w & 255);
    },
    calls: () => i,
  };
};

describe('assertRatePpm / formatRatePercent', () => {
  it('accepts the D5 range and refuses everything else', () => {
    expect(assertRatePpm(900)).toBe(900);
    expect(assertRatePpm(3199)).toBe(3199);
    for (const bad of [899, 3200, 0, -1, 1e6, 2500.5, Number.NaN, '2500', 2 ** 53, null, undefined, 2500n, Infinity]) {
      expect(codeOf(() => assertRatePpm(bad))).toBe('P13_FEE_UNSUPPORTED');
    }
  });

  it('formats the documented values', () => {
    expect(formatRatePercent(900)).toBe('0.0900%');
    expect(formatRatePercent(3199)).toBe('0.3199%');
    expect(formatRatePercent(2500)).toBe('0.2500%');
    expect(codeOf(() => formatRatePercent(3200))).toBe('P13_FEE_UNSUPPORTED');
  });

  it('round-trips all 2300 rates through the text form', () => {
    const seen = new Set<string>();
    for (let r = 900; r <= 3199; r++) {
      const text = formatRatePercent(r);
      expect(text).toMatch(/^0\.[0-9]{4}%$/);
      expect(Math.round(Number(text.slice(0, -1)) * 10_000)).toBe(r);
      seen.add(text);
    }
    expect(seen.size).toBe(2300);
  });
});

describe('responsibilityFor / protocolFixedTerms / decodeFeeTerms', () => {
  it('derives responsibility from the fee policy only', () => {
    expect(responsibilityFor('payer_pays')).toBe('sender');
    expect(responsibilityFor('seller_pays')).toBe('recipient');
    expect(codeOf(() => responsibilityFor('both' as 'payer_pays'))).toBe('P13_FEE_UNSUPPORTED');
  });

  it('builds frozen protocol-fixed terms', () => {
    const t = protocolFixedTerms('payer_pays');
    expect(t).toEqual(termsAt(2500, 'sender', 'protocol-fixed'));
    expect(Object.isFrozen(t)).toBe(true);
    expect(protocolFixedTerms('seller_pays').responsibility).toBe('recipient');
  });

  it('decodes valid terms into a frozen copy and refuses each mutated field', () => {
    const good = termsAt(1234, 'recipient');
    const d = decodeFeeTerms(good);
    expect(d).toEqual(good);
    expect(d).not.toBe(good);
    expect(Object.isFrozen(d)).toBe(true);
    expect(decodeFeeTerms(termsAt(2500, 'sender', 'protocol-fixed')).rateSource).toBe('protocol-fixed');
    const cases: [Record<string, unknown>, string][] = [
      [{ ...good, basis: 'invoice' }, 'P13_FEE_UNSUPPORTED'],
      [{ ...good, rounding: 'ceil' }, 'P13_FEE_UNSUPPORTED'],
      [{ ...good, collection: 'transparent' }, 'P13_FEE_UNSUPPORTED'],
      [{ ...good, rateSource: 'invoice' }, 'P13_FEE_UNSUPPORTED'],
      [{ ...good, ratePpm: 899 }, 'P13_FEE_UNSUPPORTED'],
      [{ ...good, ratePpm: 3200 }, 'P13_FEE_UNSUPPORTED'],
      [{ ...good, ratePpm: 2500.5 }, 'P13_FEE_UNSUPPORTED'],
      [{ ...good, ratePpm: '1234' }, 'P13_FEE_UNSUPPORTED'],
      [{ ...good, rateSource: 'protocol-fixed' }, 'P13_FEE_UNSUPPORTED'],
      [{ ...good, schema: 'ghostpay.p13.fee-terms/v2' }, 'P13_RECORD_INVALID'],
      [{ ...good, responsibility: 'both' }, 'P13_RECORD_INVALID'],
      [{ ...good, extra: 1 }, 'P13_RECORD_INVALID'],
    ];
    for (const [bad, code] of cases) expect(codeOf(() => decodeFeeTerms(bad)), JSON.stringify(bad)).toBe(code);
    const missing = Object.fromEntries(Object.entries(good).filter(([k]) => k !== 'collection'));
    expect(codeOf(() => decodeFeeTerms(missing))).toBe('P13_RECORD_INVALID');
    for (const bad of [null, 'x', [], 1]) expect(codeOf(() => decodeFeeTerms(bad))).toBe('P13_RECORD_INVALID');
  });
});

describe('feeOf / splitTransferred', () => {
  it('computes floor(t*r/D) exactly', () => {
    expect(feeOf(1_000_000n, 2500)).toBe(2500n);
    expect(feeOf(399n, 2500)).toBe(0n);
    expect(feeOf(400n, 2500)).toBe(1n);
    expect(feeOf(UINT64_MAX, 3199)).toBe((UINT64_MAX * 3199n) / D);
    expect(codeOf(() => feeOf(1n, 3200))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => feeOf(-1n, 2500))).toBe('P13_AMOUNT_RANGE');
  });

  it('splits with conservation and refuses values outside uint64', () => {
    const s = splitTransferred(1_000_000n, termsAt(2500, 'sender', 'protocol-fixed'));
    expect(s).toEqual({ gross: 1_000_000n, fee: 2500n, net: 997_500n });
    expect(Object.isFrozen(s)).toBe(true);
    expect(splitTransferred(0n, termsAt(900, 'sender'))).toEqual({ gross: 0n, fee: 0n, net: 0n });
    expect(splitTransferred(UINT64_MAX, termsAt(3199, 'sender')).net + feeOf(UINT64_MAX, 3199)).toBe(UINT64_MAX);
    expect(codeOf(() => splitTransferred(UINT64_MAX + 1n, termsAt(2500, 'sender')))).toBe('P13_AMOUNT_RANGE');
    expect(codeOf(() => splitTransferred(-1n, termsAt(2500, 'sender')))).toBe('P13_AMOUNT_RANGE');
    expect(codeOf(() => splitTransferred(1n, termsAt(3200, 'sender')))).toBe('P13_FEE_UNSUPPORTED');
  });

  it('matches the router split (rate 2500) on 2000 seeded random uint64 values and boundaries', () => {
    const next = seededBytes(0x9e3779b1);
    const terms = protocolFixedTerms('seller_pays');
    const values = [1n, 399n, 400n, 401n, 799n, 800n, UINT64_MAX, UINT64_MAX - 1n];
    for (let i = 0; i < 2000; i++) values.push((big(next(8)) % UINT64_MAX) + 1n);
    for (const v of values) expect(splitTransferred(v, terms)).toEqual(confidentialRouterSplit(v));
  });

  it('matches the router split on every value below 5000', () => {
    const terms = protocolFixedTerms('seller_pays');
    for (let v = 1n; v < 5000n; v++) expect(splitTransferred(v, terms)).toEqual(confidentialRouterSplit(v));
  });

  it('agrees with the real fhEVM-mock fixtures: decrypted net equals the split of the decrypted transferred amount', () => {
    const terms = protocolFixedTerms('seller_pays');
    const { payments } = ct1Fixture();
    expect(payments).toHaveLength(7);
    for (const p of payments) {
      const t = BigInt(p.decrypted.payerTransferred);
      expect(splitTransferred(t, terms).net, p.label).toBe(BigInt(p.decrypted.stealthNetSent));
      expect(splitTransferred(t, terms).net, p.label).toBe(BigInt(p.decrypted.payerNetSent));
    }
  });
});

describe('grossForAmount / expectedNetFor', () => {
  const bruteGross = (amount: bigint, r: number): bigint => {
    let g = amount;
    while (g - (g * BigInt(r)) / D < amount) g += 1n;
    return g;
  };

  it('closed form equals brute force for every rate and amounts 1..300', () => {
    for (let r = 900; r <= 3199; r++) {
      // The rate arithmetic does not check the CT-1 enforceability pairing (assertFeeEnforceable does).
      const terms = termsAt(r, 'sender', 'protocol-fixed');
      for (let a = 1n; a <= 300n; a++) {
        const g = grossForAmount(a, terms);
        expect(g).toBe(bruteGross(a, r));
        expect(expectedNetFor(a, terms)).toBe(a);
        expect(g - feeOf(g, r)).toBe(a);
      }
    }
  });

  it('closed form equals brute force for large amounts at the boundary rates', () => {
    for (const r of [900, 1111, 2500, 3199]) {
      const terms = termsAt(r, 'sender', 'protocol-fixed');
      for (const a of [1_000_000n, 123_456_789n, 10n ** 12n, 10n ** 15n]) {
        const g = grossForAmount(a, terms);
        expect(g - feeOf(g, r)).toBe(a);
        expect(g - 1n - feeOf(g - 1n, r)).toBeLessThan(a);
      }
    }
  });

  it('equals units.ts confidentialGrossForNet for rate 2500 on 2000 seeded random uint64 nets', () => {
    const next = seededBytes(0xc0ffee11);
    const terms = protocolFixedTerms('payer_pays');
    let checked = 0;
    for (let i = 0; i < 2000; i++) {
      const net = (big(next(8)) % 18_000_000_000_000_000_000n) + 1n;
      expect(grossForAmount(net, terms)).toBe(confidentialGrossForNet(net));
      checked++;
    }
    for (const net of [1n, 2n, 399n, 400n, 1_000_000n]) expect(grossForAmount(net, terms)).toBe(confidentialGrossForNet(net));
    expect(checked).toBe(2000);
  });

  it('computes the fixture payer-pays gross', () => {
    expect(grossForAmount(1_000_000n, protocolFixedTerms('payer_pays'))).toBe(1_002_506n);
    expect(expectedNetFor(1_000_000n, protocolFixedTerms('payer_pays'))).toBe(1_000_000n);
  });

  it('recipient pays: gross is the amount and the expected net is the net of the amount', () => {
    const terms = protocolFixedTerms('seller_pays');
    expect(grossForAmount(1_000_000n, terms)).toBe(1_000_000n);
    expect(expectedNetFor(1_000_000n, terms)).toBe(997_500n);
    expect(expectedNetFor(399n, terms)).toBe(399n);
    expect(grossForAmount(UINT64_MAX, terms)).toBe(UINT64_MAX);
  });

  it('overflow boundary: amax is accepted, amax + 1 is refused (spec 2.1 values)', () => {
    const cases: [number, bigint][] = [
      [900, 18430142004043213019n],
      [2500, 18400627213525277736n],
      [3199, 18387732939417754760n],
    ];
    for (const [r, amax] of cases) {
      const terms = termsAt(r, 'sender', 'protocol-fixed');
      const g = grossForAmount(amax, terms);
      expect(g <= UINT64_MAX).toBe(true);
      expect(g - feeOf(g, r)).toBe(amax);
      expect(codeOf(() => grossForAmount(amax + 1n, terms)), `r=${String(r)}`).toBe('P13_AMOUNT_RANGE');
      expect(codeOf(() => expectedNetFor(amax + 1n, terms))).toBe('P13_AMOUNT_RANGE');
      expect(expectedNetFor(amax, terms)).toBe(amax);
    }
  });

  it('refuses amounts outside 1..uint64 and unsupported terms', () => {
    const terms = protocolFixedTerms('payer_pays');
    for (const a of [0n, -1n, UINT64_MAX + 1n]) {
      expect(codeOf(() => grossForAmount(a, terms))).toBe('P13_AMOUNT_RANGE');
      expect(codeOf(() => expectedNetFor(a, terms))).toBe('P13_AMOUNT_RANGE');
    }
    expect(codeOf(() => grossForAmount(1n, { ...terms, ratePpm: 3200 }))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => grossForAmount(1n, { ...terms, responsibility: 'both' as 'sender' }))).toBe('P13_FEE_UNSUPPORTED');
  });

  it('dust rule: sampled terms refuse amount <= 1111; protocol-fixed accepts zero-fee amounts', () => {
    for (const responsibility of ['sender', 'recipient'] as const) {
      const sampled = termsAt(900, responsibility);
      expect(codeOf(() => grossForAmount(1111n, sampled))).toBe('P13_FEE_UNSUPPORTED');
      expect(codeOf(() => expectedNetFor(1111n, sampled))).toBe('P13_FEE_UNSUPPORTED');
      expect(codeOf(() => grossForAmount(1n, sampled))).toBe('P13_FEE_UNSUPPORTED');
      expect(codeOf(() => grossForAmount(1112n, sampled))).toBe('ok');
      expect(codeOf(() => expectedNetFor(1112n, sampled))).toBe('ok');
    }
    // zero-fee gross 399 under the executed CT-1 rule
    const fixed = protocolFixedTerms('seller_pays');
    expect(splitTransferred(399n, fixed)).toEqual({ gross: 399n, fee: 0n, net: 399n });
    expect(grossForAmount(399n, fixed)).toBe(399n);
    expect(expectedNetFor(399n, fixed)).toBe(399n);
    expect(grossForAmount(399n, protocolFixedTerms('payer_pays'))).toBe(399n);
  });
});

describe('sampleFeeRatePpm', () => {
  it('is exactly uniform: all 65536 words give each rate exactly 28 times', () => {
    const counts = new Map<number, number>();
    let rejected = 0;
    for (let w = 0; w < 65536; w++) {
      const s = scripted([w, 0]);
      const r = sampleFeeRatePpm(s.rng);
      if (w >= 64400) {
        expect(s.calls()).toBe(2);
        rejected++;
        expect(r).toBe(900);
      } else {
        expect(s.calls()).toBe(1);
        counts.set(r, (counts.get(r) ?? 0) + 1);
        expect(r).toBe(900 + (w % 2300));
      }
    }
    expect(rejected).toBe(1136);
    expect(counts.size).toBe(2300);
    for (const [r, n] of counts) {
      expect(r >= 900 && r <= 3199).toBe(true);
      expect(n).toBe(28);
    }
  });

  it('uses big-endian words and returns the boundary values', () => {
    expect(sampleFeeRatePpm(() => Uint8Array.of(0, 0))).toBe(900);
    expect(sampleFeeRatePpm(() => Uint8Array.of(0x08, 0xfb))).toBe(3199);
    expect(sampleFeeRatePpm(() => Uint8Array.of(0x01, 0x00))).toBe(900 + 256);
  });

  it('gives up after the draw limit with P13_INTERNAL', () => {
    let calls = 0;
    const rng = (): Uint8Array => {
      calls++;
      return Uint8Array.of(0xff, 0xff);
    };
    expect(codeOf(() => sampleFeeRatePpm(rng))).toBe('P13_INTERNAL');
    expect(calls).toBe(LIMITS.samplerDraws);
    const last = scripted([...Array<number>(LIMITS.samplerDraws - 1).fill(65535), 100]);
    expect(sampleFeeRatePpm(last.rng)).toBe(1000);
    expect(last.calls()).toBe(LIMITS.samplerDraws);
  });

  it('refuses rng results that are not a 2-byte Uint8Array', () => {
    const bad: unknown[] = [new Uint8Array(1), new Uint8Array(3), [1, 2], 'ab', null, undefined, new Uint8Array(0), { length: 2 }];
    for (const b of bad) expect(codeOf(() => sampleFeeRatePpm(() => b as Uint8Array))).toBe('P13_INTERNAL');
  });

  it('refuses re-prototyped and proxied rng draws with P13_INTERNAL, never a raw error or an out-of-range rate', () => {
    const re = (a: object): Uint8Array => Object.setPrototypeOf(a, Uint8Array.prototype) as Uint8Array;
    const bad: Array<() => Uint8Array> = [
      () => re(new BigInt64Array(2)),
      () => re(Float64Array.from([-1e9, 0])),
      () => re(Float64Array.from([0.001, 0])),
      () => re(Int8Array.from([-128, -128])),
      () => new Proxy(new Uint8Array([1, 2]), {}),
    ];
    for (const draw of bad) {
      expect(codeOf(() => sampleFeeRatePpm(draw))).toBe('P13_INTERNAL');
      expect(codeOf(() => sampleFeeTerms(SecretAmount.from(10_000_000n), 'seller_pays', draw))).toBe('P13_INTERNAL');
    }
    expect(sampleFeeRatePpm(() => new Uint8Array([1, 2]))).toBe(1158);
  });

  it('is deterministic for a seeded rng and stays in range', () => {
    const a = seededBytes(77);
    const b = seededBytes(77);
    for (let i = 0; i < 500; i++) {
      const r = sampleFeeRatePpm(a);
      expect(r).toBe(sampleFeeRatePpm(b));
      expect(r >= 900 && r <= 3199).toBe(true);
    }
  });
});

describe('sampleFeeTerms: typed-argument misuse is a P13Error, not a foreign TypeError [CW-9]', () => {
  const refusalOf = (fn: () => unknown): { code?: string; message?: string; name?: string } => {
    try {
      fn();
    } catch (e) {
      return e as { code?: string; message?: string; name?: string };
    }
    throw new Error('expected a refusal');
  };
  it('a non-function rng is refused with P13_INTERNAL and a fixed message', () => {
    for (const rng of [undefined, null, 5, 'rng', {}]) {
      const e = refusalOf(() => sampleFeeTerms(SecretAmount.from(5000n), 'payer_pays', rng as never));
      expect(e.name).toBe('P13Error');
      expect(e.code).toBe('P13_INTERNAL');
      expect(e.message).toBe('rng missing');
    }
  });
  it('a Proxy-wrapped, prototype-only fake or plain amount is refused with P13_RECORD_INVALID; overrides are never called', () => {
    let calls = 0;
    const s = scripted([0, 0]);
    const fakes: unknown[] = [
      new Proxy(SecretAmount.from(5000n), {}),
      Object.create(SecretAmount.prototype),
      { reveal: (f: (v: bigint) => unknown) => (calls++, f(5000n)) },
      5000n,
      null,
    ];
    for (const amount of fakes) {
      const e = refusalOf(() => sampleFeeTerms(amount as SecretAmount, 'payer_pays', s.rng));
      expect(e.name).toBe('P13Error');
      expect(e.code).toBe('P13_RECORD_INVALID');
      expect(e.message).toBe('expected a secret amount');
    }
    expect(calls).toBe(0);
    expect(s.calls()).toBe(0);
  });
  it('a reveal override on a genuine secret is never called, and a disposed secret is refused', () => {
    let calls = 0;
    const liar = SecretAmount.from(5000n);
    Object.setPrototypeOf(liar, (Object.create(SecretAmount.prototype, { reveal: { value: (fn: (v: bigint) => unknown) => (calls++, fn(1n)) } }) as object));
    // the override would report dust (1 <= 1111); the intrinsic reads the real 5000, so sampling proceeds
    expect(sampleFeeTerms(liar, 'payer_pays', () => Uint8Array.of(0, 0)).rateSource).toBe('sampled');
    expect(calls).toBe(0);
    const dead = SecretAmount.from(5000n);
    dead.dispose();
    expect(codeOf(() => sampleFeeTerms(dead, 'payer_pays', () => Uint8Array.of(0, 0)))).toBe('P13_SECRET_DISPOSED');
  });
});

describe('sampleFeeTerms', () => {
  it('samples once, labels the terms sampled and derives responsibility from the policy', () => {
    const s = scripted([5, 0]);
    const t = sampleFeeTerms(SecretAmount.from(5000n), 'payer_pays', s.rng);
    expect(t).toEqual(termsAt(905, 'sender'));
    expect(s.calls()).toBe(1);
    expect(Object.isFrozen(t)).toBe(true);
    expect(sampleFeeTerms(SecretAmount.from(1112n), 'seller_pays', () => Uint8Array.of(0, 1)).responsibility).toBe('recipient');
  });

  it('refuses dust (<= 1111) and unknown policies before any rng call', () => {
    for (const v of [1n, 399n, 1111n]) {
      const s = scripted([0, 0]);
      expect(codeOf(() => sampleFeeTerms(SecretAmount.from(v), 'payer_pays', s.rng))).toBe('P13_FEE_UNSUPPORTED');
      expect(s.calls()).toBe(0);
    }
    const s = scripted([0, 0]);
    expect(codeOf(() => sampleFeeTerms(SecretAmount.from(5000n), 'x' as 'payer_pays', s.rng))).toBe('P13_FEE_UNSUPPORTED');
    expect(s.calls()).toBe(0);
    expect(codeOf(() => sampleFeeTerms(SecretAmount.from(1112n), 'payer_pays', () => Uint8Array.of(0, 0)))).toBe('ok');
  });

  it('refuses a disposed amount', () => {
    const a = SecretAmount.from(5000n);
    a.dispose();
    expect(codeOf(() => sampleFeeTerms(a, 'payer_pays', () => Uint8Array.of(0, 0)))).toBe('P13_SECRET_DISPOSED');
  });
});

describe('assertFeeEnforceable', () => {
  it('accepts exactly the CT-1 router rule with either responsibility', () => {
    for (const p of ['payer_pays', 'seller_pays'] as const) {
      expect(() => assertFeeEnforceable(protocolFixedTerms(p), 'ct1-zama')).not.toThrow();
      expect(() => assertFeeEnforceable(protocolFixedTerms(p), 'ctm-cleartext')).not.toThrow();
    }
  });

  it('refuses every sampled rate (including 2500) and every other protocol value', () => {
    for (const r of [900, 2499, 2500, 2501, 3199]) {
      expect(codeOf(() => assertFeeEnforceable(termsAt(r, 'sender'), 'ct1-zama'))).toBe('P13_FEE_UNSUPPORTED');
    }
    const good = protocolFixedTerms('payer_pays');
    expect(codeOf(() => assertFeeEnforceable({ ...good, basis: 'invoice' as 'transferred' }, 'ct1-zama'))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => assertFeeEnforceable({ ...good, rounding: 'ceil' as 'floor' }, 'ct1-zama'))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => assertFeeEnforceable({ ...good, ratePpm: 2501 }, 'ct1-zama'))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => assertFeeEnforceable(good, 'ct2-fhenix' as 'ct1-zama'))).toBe('P13_FEE_UNSUPPORTED');
  });
});

describe('foreign TypeErrors become P13Errors [FE-7]', () => {
  const messageOf = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (e) {
      return (e as { message?: unknown }).message;
    }
    return undefined;
  };
  it('sampleFeeRatePpm with a non-function rng is P13_INTERNAL with a fixed message', () => {
    for (const rng of [undefined, null, 5, 'rng', {}]) {
      expect(codeOf(() => sampleFeeRatePpm(rng as never))).toBe('P13_INTERNAL');
      expect(messageOf(() => sampleFeeRatePpm(rng as never))).toBe('rng missing');
    }
  });
  it('splitTransferred, grossForAmount and expectedNetFor with non-object terms are P13_FEE_UNSUPPORTED', () => {
    for (const terms of [null, undefined, 5, 'terms', true]) {
      expect(codeOf(() => splitTransferred(5n, terms as never))).toBe('P13_FEE_UNSUPPORTED');
      expect(codeOf(() => grossForAmount(5n, terms as never))).toBe('P13_FEE_UNSUPPORTED');
      expect(codeOf(() => expectedNetFor(5n, terms as never))).toBe('P13_FEE_UNSUPPORTED');
      expect(messageOf(() => splitTransferred(5n, terms as never))).toBe('unsupported fee terms');
    }
  });
});
