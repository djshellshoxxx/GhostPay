/**
 * MH-BTC-3/4 against the primary texts, fetched 2026-12-01 from raw.githubusercontent.com/bitcoin/bips/master:
 * BIP-326 (sha256 dee077f1...83fa), BIP-65, BIP-68, BIP-78 and BIP-125. Bitcoin Core's
 * `DiscourageFeeSniping` (src/wallet/spend.cpp, BIP-326 reference [2]) was read as a cross-check.
 *
 * BIP-326 "Specifications": wallets "should also have a second random branch which sets the nLockTime
 * [...] even further back [...] with a probability of 10%, choose a random number between 0 and 99, and
 * subtract it from the current block height"; pseudocode `max(0, nlocktime - randint(0, 99))`.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  SEQUENCE_FINAL_NO_RBF,
  SEQUENCE_RBF,
  assertLocktimeEffective,
  assertUniformSequences,
  chooseLocktime,
  chooseSequence,
} from './btc.js';
import { MetadataHardeningError, type RandomSource } from './guard.js';
import { seededRng } from './testutil.testutil.js';

const N = 'regtest';
const AFS = 'anti-fee-sniping' as const;
/** consensus LOCKTIME_THRESHOLD (BIP-65): below it nLockTime is a block height, from it a timestamp. */
const LOCKTIME_THRESHOLD = 500_000_000;
const SEQUENCE_FINAL = 0xffff_ffff;
/** BIP-68: "If bit (1 << 31) of the sequence number is set, then no consensus meaning is applied". */
const BIP68_DISABLE_FLAG = 0x8000_0000;

/** Hands out the given bytes one per `getRandomValues` call, then fails the test. */
function scriptedRng(bytes: readonly number[]): RandomSource {
  let i = 0;
  return {
    getRandomValues<T extends ArrayBufferView | null>(array: T): T {
      if (array === null) return array;
      const v = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let j = 0; j < v.length; j++) {
        const b = bytes[i++];
        if (b === undefined) throw new Error('scripted rng exhausted');
        v[j] = b;
      }
      return array;
    },
  };
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof MetadataHardeningError) return e.code;
    throw e;
  }
  return 'NO_THROW';
}

describe('MH-BTC-3 BIP-326 anti-fee-sniping locktime (random look-back branch)', () => {
  it('takes the look-back branch with probability 1/10 and subtracts 0..99 (scripted draws)', () => {
    // first draw: 0 of 0..9 selects the 10 % branch; second draw: the offset in 0..99
    expect(chooseLocktime(N, AFS, 840_000, scriptedRng([0, 99]))).toBe(840_000 - 99);
    expect(chooseLocktime(N, AFS, 840_000, scriptedRng([0, 37]))).toBe(840_000 - 37);
    expect(chooseLocktime(N, AFS, 840_000, scriptedRng([0, 0]))).toBe(840_000);
    // 1..9: the 90 % branch keeps the exact height and draws nothing more
    for (let b = 1; b <= 9; b++) expect(chooseLocktime(N, AFS, 840_000, scriptedRng([b]))).toBe(840_000);
  });

  it('clamps at zero like the BIP pseudocode max(0, height - offset)', () => {
    expect(chooseLocktime(N, AFS, 5, scriptedRng([0, 99]))).toBe(0);
    expect(chooseLocktime(N, AFS, 5, scriptedRng([0, 4]))).toBe(1);
    expect(chooseLocktime(N, AFS, 0, scriptedRng([0, 50]))).toBe(0);
    expect(chooseLocktime(N, AFS, 0, scriptedRng([3]))).toBe(0);
  });

  it('matches the BIP distribution over 20 000 seeded draws (exact height ~90.1 %, offsets 0..99 uniform)', () => {
    const height = 840_000;
    const rng = seededRng(0x326);
    const counts = new Array<number>(100).fill(0);
    let exact = 0;
    let lookback = 0;
    const draws = 20_000;
    for (let i = 0; i < draws; i++) {
      const lt = chooseLocktime(N, AFS, height, rng);
      expect(Number.isInteger(lt) && lt <= height && lt >= height - 99).toBe(true);
      if (lt === height) exact++;
      if (lt < height) lookback++;
      counts[height - lt] = (counts[height - lt] as number) + 1;
    }
    // P(exact) = 0.9 + 0.1 * 1/100 = 0.901 (sd 0.0021); P(below) = 0.099
    expect(exact / draws).toBeGreaterThan(0.89);
    expect(exact / draws).toBeLessThan(0.912);
    expect(lookback / draws).toBeGreaterThan(0.088);
    expect(lookback / draws).toBeLessThan(0.11);
    // every offset 1..99 occurs (expected 20 each), and the offsets are uniform (chi-square, 98 dof)
    const offsets = counts.slice(1);
    expect(offsets.every((c) => c > 0)).toBe(true);
    const mean = lookback / 99;
    const chi2 = offsets.reduce((s, c) => s + (c - mean) ** 2 / mean, 0);
    expect(chi2).toBeLessThan(160); // critical value for 98 dof at p = 0.0001 is about 159
  });

  it('R1 property: never above the known height, never below height - 99 or zero, always a height (< 500 000 000)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: LOCKTIME_THRESHOLD - 1 }), fc.nat(), (height, seed) => {
        const rng = seededRng(seed + 1);
        for (let i = 0; i < 20; i++) {
          const lt = chooseLocktime(N, AFS, height, rng);
          expect(Number.isInteger(lt)).toBe(true);
          expect(lt).toBeLessThanOrEqual(height);
          expect(lt).toBeGreaterThanOrEqual(Math.max(0, height - 99));
          expect(lt).toBeLessThan(LOCKTIME_THRESHOLD);
        }
      }),
      { seed: 0x326, numRuns: 300 },
    );
    expect(chooseLocktime(N, AFS, LOCKTIME_THRESHOLD - 1, scriptedRng([7]))).toBe(LOCKTIME_THRESHOLD - 1);
  });

  it('uses the platform CSPRNG when no rng is injected', () => {
    const seen = new Set<number>();
    for (let i = 0; i < 2000; i++) {
      const lt = chooseLocktime(N, AFS, 1000);
      expect(lt).toBeLessThanOrEqual(1000);
      expect(lt).toBeGreaterThanOrEqual(901);
      seen.add(lt);
    }
    expect(seen.has(1000)).toBe(true);
  });

  it('validates like the height mode; a broken random source fails typed', () => {
    for (const h of [undefined, '5', 5.5, -1, LOCKTIME_THRESHOLD, null, NaN, 2 ** 32]) {
      expect(codeOf(() => chooseLocktime(N, AFS, h as never, seededRng(1)))).toBe('INVALID_INPUT');
    }
    expect(codeOf(() => chooseLocktime('mainnet', AFS, 5))).toBe('UNSUPPORTED_NETWORK');
    for (const bad of [5, 'x', {}, { getRandomValues: 5 }]) {
      expect(codeOf(() => chooseLocktime(N, AFS, 5, bad as never))).toBe('INVALID_INPUT');
    }
  });

  it('leaves the deterministic modes unchanged (zero stays 0, height stays exact even with an rng that would look back)', () => {
    expect(chooseLocktime(N, 'zero', undefined, scriptedRng([]))).toBe(0);
    expect(chooseLocktime(N, 'height', 840_000, scriptedRng([0, 99]))).toBe(840_000);
  });
});

describe('MH-BTC-3/4 sequence and locktime semantics (BIP-65, BIP-68, BIP-125, BIP-326, BIP-78)', () => {
  it('both sequence choices are the BIP-326 pseudocode values, non-final and without a BIP-68 relative lock', () => {
    const rbf = chooseSequence(N).sequence;
    const noRbf = chooseSequence(N, { rbf: false, acknowledgeUnusual: true }).sequence;
    // BIP-326 pseudocode: rbf_set -> 2**32 - 3, else 2**32 - 2 ("nsequence can not be 2**32 - 1 in order for nlocktime to take effect")
    expect(rbf).toBe(2 ** 32 - 3);
    expect(noRbf).toBe(2 ** 32 - 2);
    expect([SEQUENCE_RBF, SEQUENCE_FINAL_NO_RBF]).toEqual([rbf, noRbf]);
    // BIP-125: signals replaceability iff nSequence < 0xffffffff - 1
    expect(rbf < SEQUENCE_FINAL - 1).toBe(true);
    expect(noRbf < SEQUENCE_FINAL - 1).toBe(false);
    for (const s of [rbf, noRbf]) {
      expect(s).not.toBe(SEQUENCE_FINAL);
      expect((s & BIP68_DISABLE_FLAG) >>> 0).toBe(BIP68_DISABLE_FLAG); // no relative lock-time meaning
      for (const lt of [chooseLocktime(N, 'height', 840_000), chooseLocktime(N, AFS, 840_000, seededRng(9))]) {
        expect(() => assertLocktimeEffective(lt, [s, s, s])).not.toThrow();
      }
    }
  });

  it('a locktime is ignored only when EVERY input is final (BIP-65: "if every txin has been finalized")', () => {
    expect(codeOf(() => assertLocktimeEffective(840_000, [SEQUENCE_FINAL]))).toBe('CONFLICT');
    expect(codeOf(() => assertLocktimeEffective(840_000, [SEQUENCE_FINAL, SEQUENCE_FINAL - 1]))).toBe('NO_THROW');
    // timestamp locktimes (>= LOCKTIME_THRESHOLD) follow the same finality rule
    expect(codeOf(() => assertLocktimeEffective(LOCKTIME_THRESHOLD, [SEQUENCE_FINAL]))).toBe('CONFLICT');
    expect(codeOf(() => assertLocktimeEffective(LOCKTIME_THRESHOLD, [SEQUENCE_RBF]))).toBe('NO_THROW');
  });

  it('the BIP-326 per-input nSequence variant would fail BIP-78 "all specify the same sequence value"', () => {
    // BIP-326 taproot branch: one random input gets nSequence = its confirmations, the others keep 0xfffffffd.
    expect(codeOf(() => assertUniformSequences([SEQUENCE_RBF, 6, SEQUENCE_RBF]))).toBe('CONFLICT');
    expect(codeOf(() => assertUniformSequences([SEQUENCE_RBF, SEQUENCE_RBF, SEQUENCE_RBF]))).toBe('NO_THROW');
  });
});
