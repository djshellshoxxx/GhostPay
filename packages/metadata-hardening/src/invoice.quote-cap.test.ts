// Re-verification (2026-12-03): coarsenQuoteTimestamp returned times that invoice-schema refuses
// (past 9999-12-31T23:59:59Z), where coarsenExpiry throws LIMIT_EXCEEDED.
import { describe, expect, it } from 'vitest';
import { MetadataHardeningError } from './guard.js';
import { coarsenQuoteTimestamp } from './invoice.js';

const MAX = 253_402_300_799;
const opts = { chainId: 31337 };
const codeOf = (f: () => unknown): string | undefined => {
  try {
    f();
  } catch (e) {
    return e instanceof MetadataHardeningError ? e.code : 'other';
  }
  return undefined;
};

describe('coarsenQuoteTimestamp refuses a time past the latest invoice time', () => {
  it('past the cap: LIMIT_EXCEEDED, like coarsenExpiry', () => {
    expect(codeOf(() => coarsenQuoteTimestamp(MAX + 1, MAX + 1, opts))).toBe('LIMIT_EXCEEDED');
    expect(codeOf(() => coarsenQuoteTimestamp(2 ** 52, 2 ** 52, { chainId: 31337, gridSec: 7 }))).toBe('LIMIT_EXCEEDED');
    // MAX + 1 rounds down to MAX - 4 on a 7 s grid: the input is refused, not the rounded result.
    expect(codeOf(() => coarsenQuoteTimestamp(MAX + 1, MAX + 1, { chainId: 31337, gridSec: 7 }))).toBe('LIMIT_EXCEEDED');
  });
  it('at the cap and below: rounded down as before', () => {
    expect(coarsenQuoteTimestamp(MAX, MAX, opts)).toBe(MAX - (MAX % 3600));
    expect(coarsenQuoteTimestamp(MAX, Number.MAX_SAFE_INTEGER, opts)).toBe(MAX - (MAX % 3600));
    expect(coarsenQuoteTimestamp(7_201, 9_000, opts)).toBe(7_200);
  });
});
