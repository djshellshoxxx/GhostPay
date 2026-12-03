// Re-verification (2026-12-03): two helpers still read a caller field several times, so a getter
// could pass the check with one value and act with another. Each field is now read once.
import { describe, expect, it } from 'vitest';
import { addAmountNoise, assertSingleAmountMode } from './amounts.js';
import { deriveInvoiceKeys, publicKeyHex } from './derive.js';
import { MetadataHardeningError, type RandomSource } from './guard.js';
import { alignedScanRange } from './scan.js';
import { encodeViewTagByte, viewTagAccepts, type TagMode } from './tags.js';
import { SEED, seededRng } from './testutil.testutil.js';

const fill = (byte: number): RandomSource => ({
  getRandomValues: <T extends ArrayBufferView | null>(b: T): T => {
    if (b !== null) new Uint8Array(b.buffer, b.byteOffset, b.byteLength).fill(byte);
    return b;
  },
});
const sequence = <T>(values: T[], rest: T): (() => T) => {
  let n = 0;
  return () => values[n++] ?? rest;
};

describe('tag mode members are read once', () => {
  it('a kind getter cannot pass as ignore and then write the real tag', () => {
    const next = sequence<string>(['ignore', 'ignore'], 'full');
    const mode = { get kind() { return next(); } } as unknown as TagMode;
    expect(encodeViewTagByte(0xab, mode, fill(0x11))).toBe(encodeViewTagByte(0xab, { kind: 'ignore' }, fill(0x11)));
  });
  it('a bits getter cannot pass as 4 and then act as 0 (no tag kept)', () => {
    const next = sequence<number>([4, 4, 4], 0);
    const mode = { kind: 'mask', get bits() { return next(); } } as unknown as TagMode;
    expect(encodeViewTagByte(0xab, mode, fill(0x00)) & 0xf0).toBe(0xa0);
    const next2 = sequence<number>([4, 4, 4], 0);
    const mode2 = { kind: 'mask', get bits() { return next2(); } } as unknown as TagMode;
    expect(viewTagAccepts(0x0b, 0xab, mode2)).toBe(false);
  });
});

describe('alignedScanRange reads each option once', () => {
  it('a wantedFrom getter that jumps past head after the check changes nothing', () => {
    const next = sequence<number>([12_345], 1e12);
    const opts = { chainId: 31337, head: 20_000, maxExtraGrids: 0, get wantedFrom() { return next(); } };
    const plan = alignedScanRange(opts);
    expect(plan.discardBefore).toBe(12_345);
    expect(plan.fromBlock).toBe(10_000);
    expect(plan.toBlock).toBe(20_000);
  });
});

// Second re-verification (2026-12-03): the same getter class in amounts.ts and derive.ts.
describe('amount options are read once', () => {
  it('a maxBps getter cannot pass the 0..100 check and then widen the noise', () => {
    let n = 0;
    const opts = { chainId: 31337, get maxBps() { return ++n <= 3 ? 100 : 1e6; } };
    const r = addAmountNoise(1_000_000n, opts, seededRng(7));
    expect(r.surplus).toBeLessThanOrEqual(10_000n); // 1 % of 1_000_000
    expect(n).toBe(1);
  });
  it('assertSingleAmountMode decides on the flags it checked', () => {
    const next = sequence<boolean>([true], false);
    const opts = { get rounding() { return next(); }, noise: true };
    expect(() => assertSingleAmountMode(opts)).toThrow(MetadataHardeningError);
  });
});

describe('publicKeyHex hexes the intrinsic bytes', () => {
  const real = deriveInvoiceKeys(SEED, 0).keys.spendingPublicKey;
  const hex = Array.from(real, (b) => b.toString(16).padStart(2, '0')).join('');
  it('a subclass length getter cannot make three bytes pass as 33', () => {
    class Fake extends Uint8Array {
      public override get length(): number {
        return 33;
      }
    }
    expect(() => publicKeyHex(new Fake([1, 2, 3]) as never)).toThrow(MetadataHardeningError);
  });
  it('an own iterator cannot change the bytes that are printed', () => {
    const k = Uint8Array.from(real);
    Object.defineProperty(k, Symbol.iterator, { value: function* () { yield 0xde; yield 0xad; } });
    expect(publicKeyHex(k as never)).toBe(hex);
  });
});

