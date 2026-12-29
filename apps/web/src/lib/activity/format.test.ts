import { describe, expect, it } from 'vitest';
import {
  CLOCK_LABELS, MASK_ARIA_LABEL, MASK_TEXT, MAX_SYMBOL_INPUT, buildExactAmount, describeAmount, describeFee, formatActivityTime,
  formatCompactUnits, formatExactUnits, sanitizeSymbol, unknownAssetAmount,
} from './format';
import type { ActivityAmount, ActivityFee } from './types';

const MAX_UINT256 = (1n << 256n) - 1n;
const CONTROL = /[\p{Cc}\p{Bidi_Control}\p{Default_Ignorable_Code_Point}]/u;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** Independent oracle: place the decimal point by string slicing, no division. */
function oracleExact(value: bigint, decimals: number): string {
  const digits = value.toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return frac === '' ? whole : `${whole}.${frac}`;
}

describe('review regressions', () => {
  const exactAmount = { kind: 'exact', minorUnits: 1_234_567n, decimals: 6, symbol: 'USDC', symbolFlagged: false, exact: '1.234567', compact: '1.234567', compactIsLossy: false } as const;
  it.each([['yes'], [1], ['true'], [{}], [[]]])('masks when masked is a truthy non-boolean (%s)', (masked) => {
    expect(describeAmount(exactAmount, { masked } as never)).toMatchObject({ masked: true });
    expect(describeFee(exactAmount, { masked } as never)).toMatchObject({ masked: true });
  });
  it.each([[null], [5], ['masked']])('masks when the options value itself is not an object (%s)', (options) => {
    expect(describeAmount(exactAmount, options as never)).toMatchObject({ masked: true });
    expect(describeFee({ kind: 'not-recorded' }, options as never)).toMatchObject({ masked: true });
  });
  it.each([[undefined], [false]])('shows the amount for masked %s and for no options', (masked) => {
    expect(describeAmount(exactAmount, masked === undefined ? {} : { masked })).toMatchObject({ masked: false });
    expect(describeAmount(exactAmount)).toMatchObject({ masked: false });
  });
  it.each([['ＵＳＤＣ'], ['ﬁat'], ['Ⓤ'], ['USD²']])('flags a compatibility-form symbol (%s)', (symbol) => {
    expect(sanitizeSymbol(symbol)).toMatchObject({ flagged: true });
  });
  it('does not flag an ordinary symbol', () => {
    expect(sanitizeSymbol('USDC')).toEqual({ text: 'USDC', flagged: false });
  });
});

describe('formatExactUnits', () => {
  it.each([
    [0n, 0, '0'], [0n, 18, '0'], [1n, 0, '1'], [1n, 6, '0.000001'], [1n, 18, '0.000000000000000001'],
    [1_000_000n, 6, '1'], [1_500_000n, 6, '1.5'], [123_456_789n, 6, '123.456789'], [10n ** 18n, 18, '1'],
    [1n, 36, `0.${'0'.repeat(35)}1`], [10n ** 36n, 36, '1'], [999n, 0, '999'], [100n, 2, '1'], [105n, 2, '1.05'],
  ] as const)('%s with %i decimals is %s', (value, decimals, expected) => {
    expect(formatExactUnits(value, decimals)).toBe(expected);
  });
  it.each([0, 6, 18, 36])('2^256-1 at %i decimals matches the string-slicing oracle', (decimals) => {
    const out = formatExactUnits(MAX_UINT256, decimals);
    expect(out).toBe(oracleExact(MAX_UINT256, decimals));
    // Round trip: dropping the point and padding the fraction returns the original integer.
    const [whole, frac = ''] = (out as string).split('.');
    expect(BigInt(`${whole as string}${frac.padEnd(decimals, '0')}`)).toBe(MAX_UINT256);
  });
  it('handles values far beyond uint256 without precision loss', () => {
    const huge = 10n ** 200n + 1n;
    expect(formatExactUnits(huge, 0)).toBe(huge.toString());
  });
  it.each([
    [-1n, 6], [5, 6], ['5', 6], [null, 6], [undefined, 6], [{}, 6], [1n, -1], [1n, 37], [1n, 1.5], [1n, Number.NaN], [1n, '6'],
    [1n, Infinity], [1n, undefined], [1n, 6n],
  ])('refuses %s / %s instead of guessing', (value, decimals) => {
    expect(formatExactUnits(value, decimals)).toBeUndefined();
  });
});

describe('formatCompactUnits', () => {
  it.each([
    [0n, 18, '0', false],
    [1n, 6, '0.000001', false],
    [1n, 7, '<0.000001', true],
    [1n, 36, '<0.000001', true],
    [999_999_999_999n, 18, '<0.000001', true],
    [10n ** 18n, 18, '1', false],
    [1_234_567_890_123_456_789n, 18, '1.234567', true],
    [1_234_560_000_000_000_000n, 18, '1.23456', false],
    [1_500_000_000_000n, 18, '0.000001', true],
    [123n, 0, '123', false],
    [123_456_789_012n, 0, '123456789012', false],
    [10n ** 30n, 0, '1e+30', false],
    [1_234_567_890_123n, 0, '1.234567e+12', true],
    [1_000_000_000_000_000n, 6, '1000000000', false],
    [1_000_000_000_000_000_001n, 6, '1e+12', true],
  ] as const)('%s with %i decimals: %s (lossy %s)', (value, decimals, compact, isLossy) => {
    expect(formatCompactUnits(value, decimals)).toEqual({ compact, isLossy });
  });
  it('shows 2^256-1 at 18 decimals in scientific form, flagged lossy, exact still available', () => {
    const whole = oracleExact(MAX_UINT256, 18).split('.')[0] as string;
    const mantissa = `${whole.slice(0, 1)}.${whole.slice(1, 7)}`.replace(/0+$/, '');
    expect(formatCompactUnits(MAX_UINT256, 18)).toEqual({ compact: `${mantissa}e+${String(whole.length - 1)}`, isLossy: true });
    expect(formatExactUnits(MAX_UINT256, 18)).toBe(oracleExact(MAX_UINT256, 18));
  });
  it('never rounds up: the compact value is truncated toward zero', () => {
    expect(formatCompactUnits(1_999_999_999_999_999_999n, 18)).toEqual({ compact: '1.999999', isLossy: true });
    expect(formatCompactUnits(999_999_999_999_999_999n, 18)).toEqual({ compact: '0.999999', isLossy: true });
  });
  it('is not lossy only when the compact text equals the exact text', () => {
    for (const [v, d] of [[1_000n, 3], [123_456n, 6], [5n, 1], [12_340_000n, 7]] as const) {
      const out = formatCompactUnits(v, d);
      expect(out?.isLossy).toBe(false);
      expect(out?.compact).toBe(formatExactUnits(v, d));
    }
  });
  it.each([[-1n, 6], [5, 6], ['1', 6], [1n, 99], [1n, -2], [undefined, 1]])('refuses %s / %s', (value, decimals) => {
    expect(formatCompactUnits(value, decimals)).toBeUndefined();
  });
});

describe('sanitizeSymbol', () => {
  it('passes a clean symbol through unflagged', () => {
    expect(sanitizeSymbol('USDC')).toEqual({ text: 'USDC', flagged: false });
    expect(sanitizeSymbol('ETH')).toEqual({ text: 'ETH', flagged: false });
  });
  it.each([
    ['zero-width', 'US\u200bDC'],
    ['zero-width joiner', 'U\u200dSDC'],
    ['bidi override', 'U\u202eSDC'],
    ['bidi isolate', '\u2066USDC\u2069'],
    ['control char', 'US\u0007DC'],
    ['NUL', 'U\u0000SDC'],
    ['BOM', '\ufeffUSDC'],
    ['tag character', 'US\u{E0041}DC'],
    ['private use', 'US\ue000DC'],
    ['mixed script (Cyrillic es)', 'USDС'],
    ['mixed script (Greek omicron)', 'ETHΟ'],
  ])('flags and makes visible: %s', (_name, raw) => {
    const out = sanitizeSymbol(raw);
    expect(out?.flagged).toBe(true);
    expect(CONTROL.test(out?.text ?? '')).toBe(false);
    expect(out?.text).not.toBe(raw);
  });
  it('shows a hidden character as a visible code-point marker', () => {
    expect(sanitizeSymbol('US\u200bDC')?.text).toContain('U+200B');
  });
  it('turns a line break or tab into a flagged space', () => {
    const out = sanitizeSymbol('US\nD\tC');
    expect(out).toEqual({ text: 'US D C', flagged: true });
  });
  it('caps the input length and never leaves half a surrogate pair', () => {
    const long = sanitizeSymbol('A'.repeat(500));
    expect(long?.flagged).toBe(true);
    expect(long?.text).toBe('A'.repeat(MAX_SYMBOL_INPUT));
    for (const raw of ['\u{1F600}'.repeat(80), `A${'\u{1F600}'.repeat(40)}`]) {
      const out = sanitizeSymbol(raw);
      expect(LONE_SURROGATE.test(out?.text ?? '')).toBe(false);
      expect((out?.text.length ?? 0)).toBeLessThanOrEqual(MAX_SYMBOL_INPUT * 12);
    }
  });
  it('flags a lone surrogate instead of rendering it', () => {
    const out = sanitizeSymbol('US\ud800DC');
    expect(out?.flagged).toBe(true);
    expect(LONE_SURROGATE.test(out?.text ?? '')).toBe(false);
  });
  it.each(['', '   ', undefined, null, 5, {}, ['USDC'], 10n].map((v) => [v] as const))('has no symbol for %s', (raw) => {
    expect(sanitizeSymbol(raw)).toBeUndefined();
  });
});

describe('buildExactAmount', () => {
  it('builds exact, compact and lossy flag from bigint only', () => {
    expect(buildExactAmount(1_234_567_890_123_456_789n, 18, 'ETH')).toEqual({
      minorUnits: 1_234_567_890_123_456_789n, decimals: 18, symbol: 'ETH', symbolFlagged: false,
      exact: '1.234567890123456789', compact: '1.234567', compactIsLossy: true,
    });
  });
  it('keeps a flagged symbol visible and marked', () => {
    const out = buildExactAmount(5n, 6, 'US\u200bDC');
    expect(out?.symbolFlagged).toBe(true);
    expect(out?.symbol).toContain('U+200B');
    expect(out?.exact).toBe('0.000005');
  });
  it.each([[5n, 99, 'ETH'], [-5n, 6, 'ETH'], [5, 6, 'ETH'], [5n, 6, ''], [5n, 6, undefined]])('refuses %s %s %s', (v, d, s) => {
    expect(buildExactAmount(v, d, s)).toBeUndefined();
  });
});

describe('unknownAssetAmount', () => {
  it('keeps raw base units and labels no decimals', () => {
    expect(unknownAssetAmount(MAX_UINT256)).toEqual({ kind: 'unknown-asset', minorUnits: MAX_UINT256, raw: MAX_UINT256.toString() });
    expect(unknownAssetAmount(0n)).toEqual({ kind: 'unknown-asset', minorUnits: 0n, raw: '0' });
  });
});

const EXACT: ActivityAmount = { kind: 'exact', ...(buildExactAmount(1_234_567_890_123_456_789n, 18, 'ETH') as object) } as ActivityAmount;
const TINY: ActivityAmount = { kind: 'exact', ...(buildExactAmount(1n, 18, 'ETH') as object) } as ActivityAmount;
const ROUND: ActivityAmount = { kind: 'exact', ...(buildExactAmount(2_500_000n, 6, 'USDC') as object) } as ActivityAmount;

describe('describeAmount', () => {
  it('shows an exact amount with exact text always available', () => {
    expect(describeAmount(ROUND)).toEqual({
      masked: false, kind: 'exact', text: '2.5 USDC', exactText: '2.5 USDC', ariaLabel: '2.5 USDC', isLossy: false,
    });
  });
  it('flags a lossy compact amount as approximate, with the exact value kept', () => {
    expect(describeAmount(EXACT)).toEqual({
      masked: false, kind: 'exact', text: '≈ 1.234567 ETH', exactText: '1.234567890123456789 ETH',
      ariaLabel: 'about 1.234567 ETH', isLossy: true,
    });
  });
  it('shows a tiny amount as less-than, not as zero', () => {
    const out = describeAmount(TINY);
    expect(out).toMatchObject({ masked: false, text: '<0.000001 ETH', exactText: '0.000000000000000001 ETH', ariaLabel: 'less than 0.000001 ETH', isLossy: true });
  });
  it('shows an unknown-asset amount as raw base units, never with invented decimals', () => {
    const out = describeAmount(unknownAssetAmount(123456789n));
    expect(out).toMatchObject({ masked: false, kind: 'unknown-asset', exactText: '123456789', isLossy: false });
    expect(out.masked ? '' : out.text).toBe('123456789 base units (asset not recognised)');
    expect(out.ariaLabel).toBe('123456789 base units, asset not recognised');
  });
  it('shows an unknown amount as not recorded, never zero', () => {
    const out = describeAmount({ kind: 'unknown' });
    expect(out).toEqual({ masked: false, kind: 'unknown', text: 'Amount not recorded', exactText: undefined, ariaLabel: 'Amount not recorded', isLossy: false });
  });
  it('masked output contains none of the amount, in text or aria label', () => {
    const amounts: readonly ActivityAmount[] = [
      EXACT, TINY, ROUND, unknownAssetAmount(987654321n), { kind: 'unknown' },
      { kind: 'exact', ...(buildExactAmount(MAX_UINT256, 18, 'ETH') as object) } as ActivityAmount,
    ];
    for (const amount of amounts) {
      const out = describeAmount(amount, { masked: true });
      expect(out).toEqual({ masked: true, text: MASK_TEXT, ariaLabel: MASK_ARIA_LABEL });
      expect(JSON.stringify(out)).not.toMatch(/\p{Nd}/u);
    }
  });
  it('constant mask strings contain no digits', () => {
    expect(MASK_TEXT).not.toMatch(/\p{Nd}/u);
    expect(MASK_ARIA_LABEL).not.toMatch(/\p{Nd}/u);
  });
  it('an explicit masked:false is the same as the default', () => {
    expect(describeAmount(ROUND, { masked: false })).toEqual(describeAmount(ROUND));
  });
});

describe('describeFee', () => {
  it('describes each fee kind without inventing a value', () => {
    expect(describeFee({ kind: 'not-recorded' })).toEqual({ masked: false, kind: 'not-recorded', text: 'Fee not recorded', exactText: undefined, ariaLabel: 'Fee not recorded', isLossy: false });
    expect(describeFee({ kind: 'not-applicable' })).toEqual({ masked: false, kind: 'not-applicable', text: 'No fee for this direction', exactText: undefined, ariaLabel: 'No fee for this direction', isLossy: false });
    const exactFee: ActivityFee = { kind: 'exact', ...(buildExactAmount(21_000n, 6, 'ETH') as object) } as ActivityFee;
    expect(describeFee(exactFee)).toMatchObject({ masked: false, kind: 'exact', text: '0.021 ETH', exactText: '0.021 ETH' });
  });
  it('masks every fee kind identically with no digits', () => {
    const exactFee: ActivityFee = { kind: 'exact', ...(buildExactAmount(21_000n, 6, 'ETH') as object) } as ActivityFee;
    for (const fee of [exactFee, { kind: 'not-recorded' } as const, { kind: 'not-applicable' } as const]) {
      const out = describeFee(fee, { masked: true });
      expect(out).toEqual({ masked: true, text: MASK_TEXT, ariaLabel: MASK_ARIA_LABEL });
    }
  });
});

describe('formatActivityTime', () => {
  it('labels the block clock', () => {
    expect(formatActivityTime({ kind: 'block', seconds: 0 })).toEqual({ clock: 'block', clockLabel: CLOCK_LABELS.block, text: '1970-01-01 00:00:00 UTC' });
    expect(formatActivityTime({ kind: 'block', seconds: 1_700_000_000 }).text).toBe('2023-11-14 22:13:20 UTC');
  });
  it('labels the device-recorded clock differently from the block clock', () => {
    const out = formatActivityTime({ kind: 'recorded', ms: 1_700_000_000_999 });
    expect(out).toEqual({ clock: 'recorded', clockLabel: CLOCK_LABELS.recorded, text: '2023-11-14 22:13:20 UTC' });
    expect(CLOCK_LABELS.block).not.toBe(CLOCK_LABELS.recorded);
  });
  it('shows an unknown time as unknown, never as the epoch', () => {
    const out = formatActivityTime({ kind: 'unknown' });
    expect(out).toEqual({ clock: 'unknown', clockLabel: CLOCK_LABELS.unknown, text: 'Time unknown' });
    expect(out.text).not.toContain('1970');
  });
  it('does not throw on a value outside the Date range', () => {
    expect(formatActivityTime({ kind: 'block', seconds: Number.NaN }).text).toBe('invalid time');
    expect(formatActivityTime({ kind: 'block', seconds: 1e20 }).text).toBe('invalid time');
    expect(formatActivityTime({ kind: 'recorded', ms: Number.POSITIVE_INFINITY }).text).toBe('invalid time');
    expect(formatActivityTime({ kind: 'recorded', ms: 9e18 }).text).toBe('invalid time');
  });
  it('uses Intl only when a locale is passed, in UTC by default', () => {
    const de = formatActivityTime({ kind: 'block', seconds: 1_700_000_000 }, { locale: 'de' });
    expect(de.text).toContain('2023');
    expect(de.text).toContain('UTC');
    const ny = formatActivityTime({ kind: 'block', seconds: 1_700_000_000 }, { locale: 'en', timeZone: 'America/New_York' });
    expect(ny.text).toContain('2023');
    expect(ny.text).not.toBe(de.text);
  });
  it('falls back to the deterministic UTC form for a bad locale or time zone', () => {
    const base = formatActivityTime({ kind: 'block', seconds: 1_700_000_000 }).text;
    expect(formatActivityTime({ kind: 'block', seconds: 1_700_000_000 }, { locale: 'not a locale!!' }).text).toBe(base);
    expect(formatActivityTime({ kind: 'block', seconds: 1_700_000_000 }, { locale: 'en', timeZone: 'Not/AZone' }).text).toBe(base);
  });
});
