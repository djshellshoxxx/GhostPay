import { describe, expect, it } from 'vitest';
import { fiatDecimals, formatCountdown, formatFiat, formatIsoMillis, formatUnits, formatUnix, parseUnits, shortHex, taxFor } from './format';

describe('formatUnits / parseUnits', () => {
  it('formats and trims', () => {
    expect(formatUnits(1_500_000n, 6)).toBe('1.5');
    expect(formatUnits(1_000_000n, 6)).toBe('1');
    expect(formatUnits(1n, 18)).toBe('0.000000000000000001');
    expect(formatUnits(-250n, 2)).toBe('-2.5');
    expect(formatUnits(5n, 0)).toBe('5');
  });
  it('rejects bad decimals', () => {
    expect(() => formatUnits(1n, -1)).toThrow(RangeError);
    expect(() => formatUnits(1n, 37)).toThrow(RangeError);
    expect(() => formatUnits(1n, 1.5)).toThrow(RangeError);
  });
  it('fails closed on invalid runtime decimal precision', () => {
    for (const precision of [-1, 1.5, 37, NaN, Infinity, -Infinity, undefined, '2']) {
      expect(parseUnits('1', precision as number)).toBeUndefined();
    }
    expect(parseUnits('1', 0)).toBe(1n);
    expect(parseUnits('1', 36)).toBe(10n ** 36n);
    expect(parseUnits('0.000000000000000000000000000000000001', 36)).toBe(1n);
  });
  it('returns undefined instead of throwing for non-string runtime amounts', () => {
    for (const input of [null, undefined, 123, true, false, {}, [], ['1']]) {
      expect(parseUnits(input as string, 2)).toBeUndefined();
    }
    expect(parseUnits(' 7 ', 2)).toBe(700n);
  });
  it('parses strictly without rounding', () => {
    expect(parseUnits('25.50', 6)).toBe(25_500_000n);
    expect(parseUnits(' 7 ', 2)).toBe(700n);
    expect(parseUnits('0.000001', 6)).toBe(1n);
    expect(parseUnits('0.0000001', 6)).toBeUndefined();
    expect(parseUnits('1e3', 6)).toBeUndefined();
    expect(parseUnits('-1', 6)).toBeUndefined();
    expect(parseUnits('01', 6)).toBeUndefined();
    expect(parseUnits('', 6)).toBeUndefined();
    expect(parseUnits('1.', 6)).toBeUndefined();
    expect(parseUnits('12', 0)).toBe(12n);
    expect(parseUnits('1.5', 0)).toBeUndefined();
  });
});

describe('fiat', () => {
  it('uses currency exponent', () => {
    expect(fiatDecimals('USD')).toBe(2);
    expect(fiatDecimals('JPY')).toBe(0);
    expect(formatFiat(12_345n, 'USD')).toBe('USD 123.45');
    expect(formatFiat(5n, 'USD')).toBe('USD 0.05');
    expect(formatFiat(500n, 'JPY')).toBe('JPY 500');
  });
  it('formats negative minor units with a single leading minus (regression RED baseline)', () => {
    expect(formatFiat(-5n, 'USD')).toBe('USD -0.05');
    expect(formatFiat(-12_345n, 'USD')).toBe('USD -123.45');
    expect(formatFiat(-2n, 'JPY')).toBe('JPY -2');
    expect(formatFiat(-1n, 'USD')).toBe('USD -0.01');
    expect(formatFiat(-100n, 'USD')).toBe('USD -1.00');
    expect(formatFiat(-123_456_789n, 'USD')).toBe('USD -1234567.89');
    expect(formatFiat(0n, 'USD')).toBe('USD 0.00');
    expect(formatFiat(0n, 'USD')).not.toContain('-');
  });
  it('rounds tax half up', () => {
    expect(taxFor(10_000n, 500)).toBe(500n);
    expect(taxFor(1n, 5000)).toBe(1n);
    expect(taxFor(1n, 4999)).toBe(0n);
  });
});

describe('display helpers', () => {
  it('shortens', () => {
    expect(shortHex('0x1234567890abcdef1234567890abcdef', 6, 4)).toBe('0x1234…cdef');
    expect(shortHex('0x12')).toBe('0x12');
  });
  it('counts down', () => {
    expect(formatCountdown(61_000)).toBe('1:01');
    expect(formatCountdown(3_661_000)).toBe('1:01:01');
    expect(formatCountdown(-5)).toBe('0:00');
    expect(formatCountdown(500)).toBe('0:01');
  });
  it('rounds remaining time up across hour, minute and expiry boundaries', () => {
    expect([3_600_001, 3_600_000, 3_599_999, 3_599_000].map(formatCountdown))
      .toEqual(['1:00:01', '1:00:00', '1:00:00', '59:59']);
    expect([60_001, 60_000, 59_999, 59_000].map(formatCountdown))
      .toEqual(['1:01', '1:00', '1:00', '0:59']);
    expect([1_001, 1_000, 1, 0, -1].map(formatCountdown))
      .toEqual(['0:02', '0:01', '0:01', '0:00', '0:00']);
  });
  it('formats unix time in UTC', () => {
    expect(formatUnix(0)).toBe('1970-01-01 00:00:00 UTC');
    expect(formatUnix(253_402_300_799)).toBe('9999-12-31 23:59:59 UTC');
    expect(formatUnix(8.64e12)).toBe('+275760-09-13 00:00:00 UTC');
  });
  it('never throws for a time outside the Date range, so a hostile invoice cannot crash a render (G1-01)', () => {
    for (const s of [Number.MAX_SAFE_INTEGER, 8.64e12 + 1, -8.64e12 - 1, NaN, Infinity, -Infinity]) {
      expect(formatUnix(s)).toBe('invalid time');
    }
  });
});

describe('formatUnix untrusted runtime timestamp boundaries', () => {
  it('returns invalid time for nonnumber values instead of coercing or throwing', () => {
    for (const input of [undefined, null, '0', '1700000000', false, 0n, Symbol('timestamp'), {}, [], new Date(0)]) {
      const runtimeInput: unknown = input;
      expect(formatUnix(runtimeInput as number)).toBe('invalid time');
    }
  });

  it('does not evaluate attacker-controlled conversion hooks', () => {
    let conversions = 0;
    const hostile = {
      [Symbol.toPrimitive](): never {
        conversions += 1;
        throw new Error('must not convert the supplied timestamp');
      },
    };
    expect(formatUnix(hostile as unknown as number)).toBe('invalid time');
    expect(conversions).toBe(0);
  });

  it('preserves valid numeric UTC seconds and Date-bound behavior', () => {
    expect(formatUnix(0)).toBe('1970-01-01 00:00:00 UTC');
    expect(formatUnix(1.5)).toBe('1970-01-01 00:00:01 UTC');
    expect(formatUnix(-1)).toBe('1969-12-31 23:59:59 UTC');
    expect(formatUnix(8.64e12 + 1)).toBe('invalid time');
  });
});

describe('formatIsoMillis (P12F-019)', () => {
  it('formats in-range millisecond times as ISO-8601', () => {
    expect(formatIsoMillis(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(formatIsoMillis(8.64e15)).toBe('+275760-09-13T00:00:00.000Z');
  });
  it('never throws on out-of-range or non-number input', () => {
    for (const v of [8.64e15 + 1, -8.64e15 - 1, 9e15, Number.NaN, Number.POSITIVE_INFINITY, '1' as unknown as number, undefined as unknown as number]) {
      expect(formatIsoMillis(v)).toBe('invalid time');
    }
  });
});
