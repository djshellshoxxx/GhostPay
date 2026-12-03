import { describe, expect, it } from 'vitest';
import { addAmountNoise, isPaid } from './amounts.js';
import { MetadataHardeningError } from './errors.js';
import type { RandomSource } from './guard.js';

// CR-5 and CR-6 from this session's crypto audit (2026-12-03).
const UINT256_MAX = 2n ** 256n - 1n;
const codeOf = (f: () => unknown): string => {
  try {
    f();
    return 'NO_THROW';
  } catch (e) {
    return e instanceof MetadataHardeningError ? e.code : 'OTHER';
  }
};
const fill = (byte: number): RandomSource => ({
  getRandomValues: <T extends ArrayBufferView | null>(b: T): T => {
    if (b !== null) new Uint8Array(b.buffer, b.byteOffset, b.byteLength).fill(byte);
    return b;
  },
});
const opts = { chainId: 31337, maxBps: 100 } as const;
/** Largest amount whose whole noise range [0, amount*100/10000] still fits in uint256. */
const edge = ((): bigint => {
  let a = (UINT256_MAX * 100n) / 101n;
  while (a + (a * 100n) / 10_000n > UINT256_MAX) a -= 1n;
  while (a + 1n + ((a + 1n) * 100n) / 10_000n <= UINT256_MAX) a += 1n;
  return a;
})();

describe('CR-5 isPaid needs a positive required amount', () => {
  it('refuses required = 0n, where any net amount would count as paid', () => {
    expect(codeOf(() => isPaid(0n, 0n))).toBe('INVALID_INPUT');
    expect(codeOf(() => isPaid(5n, 0n))).toBe('INVALID_INPUT');
    expect(isPaid(1n, 1n)).toBe(true);
    expect(isPaid(0n, 1n)).toBe(false);
  });
});

describe('CR-6 addAmountNoise decides an overflow before the random draw', () => {
  it('an amount whose noise range can pass uint256 always throws LIMIT_EXCEEDED, even when the draw is 0', () => {
    expect(codeOf(() => addAmountNoise(edge + 1n, opts, fill(0)))).toBe('LIMIT_EXCEEDED');
    expect(codeOf(() => addAmountNoise(UINT256_MAX - 1n, opts, fill(0)))).toBe('LIMIT_EXCEEDED');
    for (let i = 0; i < 20; i++) expect(codeOf(() => addAmountNoise(edge + 1n, opts))).toBe('LIMIT_EXCEEDED');
  });
  it('the largest amount whose whole range fits works for any draw', () => {
    expect(addAmountNoise(edge, opts, fill(0))).toEqual({ amount: edge, surplus: 0n });
    for (let i = 0; i < 20; i++) expect(addAmountNoise(edge, opts).amount).toBeLessThanOrEqual(UINT256_MAX);
    expect(addAmountNoise(UINT256_MAX, { chainId: 31337, maxBps: 0 }, fill(0xff))).toEqual({ amount: UINT256_MAX, surplus: 0n });
  });
});
