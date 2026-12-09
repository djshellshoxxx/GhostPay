import { describe, expect, it } from 'vitest';
import { UINT64_MAX } from '../../../abi.js';
import { toResult } from '../errors.js';
import { seededBytes } from '../fixtures.testutil.js';
import { SecretAmount } from '../secret.js';
import { confidentialGrossForNet, confidentialRouterSplit } from '../units.js';
import {
  decodeFeeTerms,
  expectedNetFor,
  feeOf,
  formatRatePercent,
  grossForAmount,
  protocolFixedTerms,
  sampleFeeRatePpm,
  sampleFeeTerms,
  splitTransferred,
} from './fee-terms.js';
import type { FeeTermsV1 } from './model.js';

// Spec constants (SETTLEMENT-VERIFICATION.md section 2) and independent-oracle values
// (docs/agent-results/p13-cv/feemath-oracle.mjs), asserted against the code under test.

const D = 1_000_000n;
const U64 = (1n << 64n) - 1n;
const codeOf = (fn: () => unknown): string => {
  const r = toResult(fn);
  return r.ok ? 'ok' : r.code;
};

function sampledTerms(ratePpm: number, responsibility: 'sender' | 'recipient'): FeeTermsV1 {
  return decodeFeeTerms({
    schema: 'ghostpay.p13.fee-terms/v1',
    ratePpm,
    rateSource: 'sampled',
    basis: 'transferred',
    rounding: 'floor',
    responsibility,
    collection: 'confidential',
  });
}

describe('vectors: sender-pays overflow boundary per rate (CV-02)', () => {
  const AMAX: ReadonlyArray<readonly [number, bigint]> = [
    [900, 18430142004043213019n],
    [2500, 18400627213525277736n],
    [3199, 18387732939417754760n],
  ];
  for (const [rate, amax] of AMAX) {
    const terms = rate === 2500 ? protocolFixedTerms('payer_pays') : sampledTerms(rate, 'sender');
    it(`rate ${rate}: amax is net(2^64-1), amax fits and amax+1 is refused`, () => {
      expect(U64 - (U64 * BigInt(rate)) / D).toBe(amax);
      const g = grossForAmount(amax, terms);
      expect(g <= UINT64_MAX).toBe(true);
      expect(g - feeOf(g, rate)).toBe(amax);
      expect(codeOf(() => grossForAmount(amax + 1n, terms))).toBe('P13_AMOUNT_RANGE');
      // decisive control: the same terms accept the largest in-range neighbour
      expect(codeOf(() => grossForAmount(amax - 1n, terms))).toBe('ok');
    });
  }

  it('recipient-pays at 2^64-1 is accepted and 2^64 is refused', () => {
    const terms = protocolFixedTerms('seller_pays');
    expect(grossForAmount(U64, terms)).toBe(U64);
    expect(codeOf(() => grossForAmount(U64 + 1n, terms))).toBe('P13_AMOUNT_RANGE');
  });
});

describe('vectors: dust thresholds (CV-04)', () => {
  const THRESHOLDS: ReadonlyArray<readonly [number, bigint]> = [
    [900, 1111n],
    [2500, 399n],
    [3199, 312n],
  ];
  for (const [rate, z] of THRESHOLDS) {
    it(`rate ${rate}: fee is 0 at ${z} and 1 above`, () => {
      expect((D - 1n) / BigInt(rate)).toBe(z);
      expect(feeOf(z, rate)).toBe(0n);
      expect(feeOf(z + 1n, rate)).toBe(1n);
    });
  }

  it('sampled terms refuse every amount <= 1111 and accept 1112 (all three rates, both responsibilities)', () => {
    for (const rate of [900, 2500, 3199]) {
      for (const resp of ['sender', 'recipient'] as const) {
        const t = sampledTerms(rate, resp);
        for (const a of [1n, 312n, 399n, 1110n, 1111n]) {
          expect(codeOf(() => grossForAmount(a, t)), `${rate}/${resp}/${a}`).toBe('P13_FEE_UNSUPPORTED');
          expect(codeOf(() => expectedNetFor(a, t)), `${rate}/${resp}/${a}`).toBe('P13_FEE_UNSUPPORTED');
        }
        expect(codeOf(() => grossForAmount(1112n, t)), `${rate}/${resp}`).toBe('ok');
        expect(codeOf(() => expectedNetFor(1112n, t)), `${rate}/${resp}`).toBe('ok');
      }
    }
  });

  it('sampleFeeTerms refuses amount 1111 before any rng call and accepts 1112 with exactly one draw', () => {
    for (const policy of ['payer_pays', 'seller_pays'] as const) {
      let calls = 0;
      const counting = (n: number): Uint8Array => {
        calls++;
        return seededBytes(7)(n);
      };
      expect(codeOf(() => sampleFeeTerms(SecretAmount.from(1111n), policy, counting))).toBe('P13_FEE_UNSUPPORTED');
      expect(codeOf(() => sampleFeeTerms(SecretAmount.from(1n), policy, counting))).toBe('P13_FEE_UNSUPPORTED');
      expect(calls).toBe(0);
      // decisive control: one unit more passes and consumes the rng
      const t = sampleFeeTerms(SecretAmount.from(1112n), policy, () => new Uint8Array([0, 0]));
      expect(t.ratePpm).toBe(900);
      expect(t.rateSource).toBe('sampled');
      expect(t.responsibility).toBe(policy === 'payer_pays' ? 'sender' : 'recipient');
    }
  });

  it('protocol-fixed terms accept 399 with fee 0 (and 400 with fee 1)', () => {
    for (const policy of ['payer_pays', 'seller_pays'] as const) {
      const t = protocolFixedTerms(policy);
      expect(grossForAmount(399n, t)).toBe(399n);
      expect(splitTransferred(399n, t)).toEqual({ gross: 399n, fee: 0n, net: 399n });
      expect(expectedNetFor(399n, t)).toBe(399n);
      expect(splitTransferred(400n, t).fee).toBe(1n);
    }
  });
});

describe('vectors: fixture and effective-rate rows (OD-1, OD-2)', () => {
  it('payer-pays 1000000 at 2500 ppm needs gross 1002506 (fixture payer-pays-net-1e6)', () => {
    const t = protocolFixedTerms('payer_pays');
    expect(grossForAmount(1_000_000n, t)).toBe(1_002_506n);
    expect(splitTransferred(1_002_506n, t)).toEqual({ gross: 1_002_506n, fee: 2506n, net: 1_000_000n });
    expect(splitTransferred(1_002_505n, t).net < 1_000_000n).toBe(true);
    expect(grossForAmount(1_000_000n, t)).toBe(confidentialGrossForNet(1_000_000n));
  });

  it('sender-pays at 3199 on 1e6 charges 3209 above the invoice amount (OD-1)', () => {
    const t = sampledTerms(3199, 'sender');
    expect(grossForAmount(1_000_000n, t) - 1_000_000n).toBe(3209n);
  });

  it('recipient-pays at 900 on 2222 yields fee 1 (OD-2)', () => {
    const t = sampledTerms(900, 'recipient');
    const s = splitTransferred(grossForAmount(2222n, t), t);
    expect(s.fee).toBe(1n);
    expect(s.net).toBe(2221n);
    expect(expectedNetFor(2222n, t)).toBe(2221n);
  });
});

describe('vectors: formatRatePercent', () => {
  it('formats four decimal places by integer math', () => {
    expect(formatRatePercent(900)).toBe('0.0900%');
    expect(formatRatePercent(2500)).toBe('0.2500%');
    expect(formatRatePercent(3199)).toBe('0.3199%');
    expect(formatRatePercent(1000)).toBe('0.1000%');
    expect(formatRatePercent(1001)).toBe('0.1001%');
  });
});

describe('vectors: sampler exactness (CV-03)', () => {
  it('all 65536 big-endian words: 28 preimages for each of 2300 values; words >= 64400 are rejected and redrawn', () => {
    const counts = new Map<number, number>();
    for (let w = 0; w < 65536; w++) {
      const queue: Uint8Array[] = [new Uint8Array([w >> 8, w & 0xff]), new Uint8Array([0, 0])];
      let calls = 0;
      const sizes: number[] = [];
      const rate = sampleFeeRatePpm((n) => {
        sizes.push(n);
        calls++;
        return queue.shift() ?? new Uint8Array([0, 0]);
      });
      expect(sizes.every((n) => n === 2)).toBe(true);
      if (w < 64400) {
        expect(calls).toBe(1);
        expect(rate).toBe(900 + (w % 2300));
        counts.set(rate, (counts.get(rate) ?? 0) + 1);
      } else {
        // rejected word: second draw (word 0) decides; the rejected word never maps to a rate
        expect(calls).toBe(2);
        expect(rate).toBe(900);
      }
    }
    expect(counts.size).toBe(2300);
    for (const [rate, c] of counts) {
      expect(rate >= 900 && rate <= 3199).toBe(true);
      expect(c).toBe(28);
    }
  });

  it('boundary words: 64399 accepted (3199), 64400 rejected', () => {
    expect(sampleFeeRatePpm(() => new Uint8Array([0xfb, 0x8f]))).toBe(900 + (64399 % 2300));
    let calls = 0;
    const r = sampleFeeRatePpm(() => {
      calls++;
      return calls === 1 ? new Uint8Array([0xfb, 0x90]) : new Uint8Array([0, 1]);
    });
    expect(calls).toBe(2);
    expect(r).toBe(901);
  });
});

describe('vectors: protocol-fixed 2500 equals the router rule floor(t / 400) (CV-05)', () => {
  it('holds for 10000 seeded values across the full uint64 range, and matches confidentialRouterSplit', () => {
    const rng = seededBytes(0x2500);
    const terms = protocolFixedTerms('seller_pays');
    let big = 0;
    for (let i = 0; i < 10000; i++) {
      const raw = rng(9);
      let t = 0n;
      for (let k = 0; k < 8; k++) t = (t << 8n) | BigInt(raw[k] as number);
      // vary magnitude so small and mid values are covered as well as the top of the range
      t >>= BigInt((raw[8] as number) % 64);
      if (t === 0n) t = 1n;
      if (t > (1n << 63n)) big++;
      const s = splitTransferred(t, terms);
      expect(s.fee, `t=${t}`).toBe(t / 400n);
      expect(s.net).toBe(t - t / 400n);
      expect(s.gross).toBe(t);
      const r = confidentialRouterSplit(t);
      expect(s.fee).toBe(r.fee);
      expect(s.net).toBe(r.net);
    }
    expect(big).toBeGreaterThan(50);
    for (const t of [1n, 399n, 400n, 401n, U64 - 1n, U64]) expect(splitTransferred(t, terms).fee).toBe(t / 400n);
  });
});
