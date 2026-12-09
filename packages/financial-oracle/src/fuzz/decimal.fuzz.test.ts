// Campaign D (decimal conversion) and Task B (stateful ledger) live in two files; this one is D: amount text <-> base units.
// Invariants D-1 (exact value, precision, range) and D-2 (round trip). Oracle = src/oracle/decimal.ts + rational.ts.
// Classification is closed: a production parser may only differ from the oracle in a way listed in its ParsePolicy (with the
// source line that documents it); every other refusal of an oracle-accepted value is `over-strict` and fails red, and any
// accepted value that differs from the exact oracle value is `wrong-value` and fails red.
import { formatAtomic, parseDecimal as uriParseDecimal, toAtomic } from '@ghostpay/payment-uri';
import { formatUnits as fiatFormat, parseUnits as fiatParse, type RoundingMode } from '@ghostpay/ux-fiat';
import { formatDecimal as billingFormat, parseDecimal as billingParse } from '@ghostpay/merchant-billing';
import { formatUnits as connectFormat } from '@ghostpay/ux-connect';
import { formatUnits as exportFormat, parseUnits as exportParse } from '@ghostpay/ux-export';
import { formatUnits as feesFormat } from '@ghostpay/ux-fees';
import { formatAmount as linksFormat, parseAmount as linksParse } from '@ghostpay/ux-links';
import { formatUnits as privacyFormat } from '@ghostpay/ux-privacy';
import { formatAmount as receiptsFormat } from '@ghostpay/ux-receipts';
import fc from 'fast-check';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { formatUnits as webFormat, parseUnits as webParse } from '../../../../apps/web/src/lib/format.js';
import { oracleFormatBaseUnits, oracleParseDecimal, type DecimalParse } from '../oracle/decimal.js';
import { cmp, floor, int, isInteger, mul, rat, sub, type Rational } from '../oracle/rational.js';
import { UINT256_MAX } from '../oracle/spec.js';
import { campaign } from './campaign.testutil.js';

const normalizeFixed = (s: string): string => (s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);
const tally = new Map<string, number>();
const bump = (k: string): void => void tally.set(k, (tally.get(k) ?? 0) + 1);

// ---- production adapters and the documented caps of each (read-only; every cap cites its source) ---------------
type Parsed = { readonly ok: true; readonly v: bigint } | { readonly ok: false; readonly thrown?: string };

/** What a parser is allowed to refuse although the oracle accepts the text. Anything else is `over-strict` (red). */
interface ParsePolicy {
  /** Highest `decimals` the parser supports. */
  readonly maxDecimals: number;
  /** Parser trims surrounding whitespace before matching (web only). */
  readonly trims: boolean;
  /** Parser returns 0n for a zero amount (the oracle calls zero invalid for a payment). */
  readonly zeroOk: boolean;
  /** Parser refuses more fractional digits than `decimals` even when the extra digits are all zero. */
  readonly excessZeroRejected: boolean;
  /** Parser refuses any fractional part ending in 0 (ux-links canonical form). */
  readonly canonicalOnly: boolean;
  /** Largest value the parser accepts. */
  readonly maxValue?: bigint;
  /** Longest input text the parser accepts. */
  readonly textCap?: number;
  /** Most whole / fractional digits the parser accepts. */
  readonly wholeCap?: number;
  readonly fracCap?: number;
  /** Parser accepts a value above uint256 (finding FIN-F06; only ux-fiat). */
  readonly aboveUint256: boolean;
  /** `Error.name` values the parser may throw; empty = never throws. */
  readonly errors: readonly string[];
}
interface ParseAdapter {
  readonly name: string;
  readonly run: (text: string, d: number) => bigint | undefined;
  readonly policy: ParsePolicy;
}
interface FormatPolicy {
  readonly maxDecimals: number;
  readonly minValue: bigint;
  readonly maxValue?: bigint;
  readonly errors: readonly string[];
}
interface FormatAdapter {
  readonly name: string;
  /** `undefined` = the formatter returned a refusal result instead of text. */
  readonly run: (x: bigint, d: number) => string | undefined;
  readonly policy: FormatPolicy;
}

const PARSERS: readonly ParseAdapter[] = [
  // apps/web/src/lib/format.ts:3 (30 whole / 36 fractional digits), :18 (decimals 0..36), :19 (trims), :23 (no excess digits)
  { name: 'web.parseUnits', run: (t, d) => webParse(t, d), policy: { maxDecimals: 36, trims: true, zeroOk: true, excessZeroRejected: true, canonicalOnly: false, wholeCap: 30, fracCap: 36, aboveUint256: false, errors: [] } },
  {
    // packages/ux-fiat/src/decimal.ts: MAX_AMOUNT_DIGITS 78 (whole digits), MAX_ASSET_DECIMALS 36, excess-precision refuses extra digits
    name: 'ux-fiat.parseUnits',
    run: (t, d) => {
      const r = fiatParse(t, d);
      return r.ok ? r.value : undefined;
    },
    policy: { maxDecimals: 36, trims: false, zeroOk: true, excessZeroRejected: true, canonicalOnly: false, wholeCap: 78, aboveUint256: true, errors: [] },
  },
  // packages/payment-uri/src/decimal.ts: maxScale 0..77, text <= 100 chars, strips trailing zeros first, refuses zero
  { name: 'payment-uri.parseDecimal+toAtomic', run: (t, d) => toAtomic(uriParseDecimal(t, d, UINT256_MAX), d), policy: { maxDecimals: 77, trims: false, zeroOk: false, excessZeroRejected: false, canonicalOnly: false, textCap: 100, aboveUint256: false, errors: ['PaymentUriError'] } },
  // packages/ux-links/src/amount.ts: decimals 0..18, 39 whole / 18 fractional digits, value <= 2^128-1, fraction must not end in 0
  { name: 'ux-links.parseAmount', run: (t, d) => linksParse(t, d, { allowZero: true }), policy: { maxDecimals: 18, trims: false, zeroOk: true, excessZeroRejected: true, canonicalOnly: true, maxValue: (1n << 128n) - 1n, wholeCap: 39, fracCap: 18, aboveUint256: false, errors: ['LinkError'] } },
  // packages/ux-export/src/amount.ts: MAX_DECIMALS 38, text <= 120 chars, excess fractional digits refused
  { name: 'ux-export.parseUnits', run: (t, d) => exportParse(t, d), policy: { maxDecimals: 38, trims: false, zeroOk: true, excessZeroRejected: true, canonicalOnly: false, textCap: 120, aboveUint256: false, errors: ['ExportError'] } },
  // packages/merchant-billing/src/money.ts: decimals 0..36, 78 whole / 36 fractional digits, excess digits refused
  { name: 'merchant-billing.parseDecimal', run: (t, d) => billingParse(t, d), policy: { maxDecimals: 36, trims: false, zeroOk: true, excessZeroRejected: true, canonicalOnly: false, wholeCap: 78, fracCap: 36, aboveUint256: false, errors: ['BillingError'] } },
];

const FORMATTERS: readonly FormatAdapter[] = [
  { name: 'web.formatUnits', run: (x, d) => webFormat(x, d), policy: { maxDecimals: 36, minValue: 0n, errors: ['RangeError'] } },
  {
    // ux-fiat checkAmount: |x| < 10^78, decimals 0..36
    name: 'ux-fiat.formatUnits',
    run: (x, d) => {
      const r = fiatFormat(x, d);
      return r.ok ? r.value : undefined;
    },
    policy: { maxDecimals: 36, minValue: 0n, maxValue: 10n ** 78n - 1n, errors: [] },
  },
  // payment-uri formatAtomic: units > 0, decimals 0..77
  { name: 'payment-uri.formatAtomic', run: (x, d) => formatAtomic(x, d), policy: { maxDecimals: 77, minValue: 1n, errors: ['PaymentUriError'] } },
  // ux-links formatAmount: decimals 0..18, value <= 2^128-1
  { name: 'ux-links.formatAmount', run: (x, d) => linksFormat(x, d), policy: { maxDecimals: 18, minValue: 0n, maxValue: (1n << 128n) - 1n, errors: ['LinkError'] } },
  { name: 'ux-export.formatUnits(trim)', run: (x, d) => exportFormat(x, d, true), policy: { maxDecimals: 38, minValue: 0n, errors: ['ExportError'] } },
  { name: 'ux-export.formatUnits(fixed)', run: (x, d) => exportFormat(x, d, false), policy: { maxDecimals: 38, minValue: 0n, errors: ['ExportError'] } },
  // merchant-billing formatDecimal keeps trailing zeros (fixed width), only refuses negatives
  { name: 'merchant-billing.formatDecimal', run: (x, d) => billingFormat(x, d), policy: { maxDecimals: 77, minValue: 0n, errors: ['BillingError'] } },
  { name: 'ux-connect.formatUnits', run: (x, d) => connectFormat(x, d), policy: { maxDecimals: 77, minValue: 0n, errors: ['RangeError'] } },
  // ux-fees amount.ts: MAX_AMOUNT = 2^200, decimals 0..36
  { name: 'ux-fees.formatUnits', run: (x, d) => feesFormat(x, d), policy: { maxDecimals: 36, minValue: 0n, maxValue: 1n << 200n, errors: ['UxFeesError'] } },
  { name: 'ux-privacy.formatUnits', run: (x, d) => privacyFormat(x, d), policy: { maxDecimals: 36, minValue: 0n, errors: ['UxPrivacyError'] } },
  // ux-receipts validate.ts: positive amount of at most 78 digits, decimals 0..36
  { name: 'ux-receipts.formatAmount', run: (x, d) => receiptsFormat(x.toString(), d), policy: { maxDecimals: 36, minValue: 1n, maxValue: 10n ** 78n - 1n, errors: ['ReceiptError'] } },
];

function call(a: ParseAdapter, text: string, d: number): Parsed {
  try {
    const v = a.run(text, d);
    return v === undefined ? { ok: false } : { ok: true, v };
  } catch (e) {
    return { ok: false, thrown: e instanceof Error ? e.name : `non-error:${typeof e}` };
  }
}
function callFormat(f: FormatAdapter, x: bigint, d: number): { readonly out: string | undefined; readonly thrown?: string } {
  try {
    return { out: f.run(x, d) };
  } catch (e) {
    return { out: undefined, thrown: e instanceof Error ? e.name : `non-error:${typeof e}` };
  }
}

const inFormatCaps = (f: FormatAdapter, x: bigint, d: number): boolean => d <= f.policy.maxDecimals && x >= f.policy.minValue && (f.policy.maxValue === undefined || x <= f.policy.maxValue);
/** Own error type only: the adapter's documented error class, never TypeError/ReferenceError/SyntaxError or a bare Error. */
const ownError = (allowed: readonly string[], thrown: string | undefined): boolean => thrown === undefined || allowed.includes(thrown);

/** Exact value of `text * 10^decimals` from the digits (oracle rational helpers; grammar: plain unsigned decimal). */
function scaledValue(text: string, decimals: number): Rational {
  const [w = '0', f = ''] = text.split('.');
  return mul(rat(BigInt(w + f), 10n ** BigInt(f.length)), rat(10n ** BigInt(decimals)));
}

/** The documented reason an adapter may refuse a text the oracle accepts, or undefined when no documented rule applies. */
function rejectReason(pol: ParsePolicy, text: string, d: number, o: DecimalParse): string | undefined {
  if (o.kind !== 'ok') return undefined;
  if (d > pol.maxDecimals) return 'policy:decimals-unsupported';
  const m = /^([0-9]+)(?:\.([0-9]+))?$/.exec(text);
  const whole = m?.[1] ?? '';
  const frac = m?.[2] ?? '';
  if ((pol.textCap !== undefined && text.length > pol.textCap) || (pol.wholeCap !== undefined && whole.length > pol.wholeCap) || (pol.fracCap !== undefined && frac.length > pol.fracCap)) return 'policy:digit-cap';
  if (pol.maxValue !== undefined && o.baseUnits > pol.maxValue) return 'policy:value-cap';
  if (pol.excessZeroRejected && frac.length > d && /^0+$/.test(frac.slice(d))) return 'policy:rejects-trailing-zero';
  if (pol.canonicalOnly && frac.endsWith('0')) return 'policy:non-canonical-trailing-zero';
  return undefined;
}

export type Tag = 'match' | 'match-reject' | 'wrong-value' | 'over-strict' | `policy:${string}` | `discrepancy:${string}`;

/** Classifies one production parse result against the oracle. `wrong-value` and `over-strict` are the failing classes. */
function classifyParse(a: ParseAdapter, text: string, d: number, p: Parsed): Tag {
  const o = oracleParseDecimal(text, d);
  if (p.ok) {
    if (o.kind === 'ok') return p.v === o.baseUnits ? 'match' : 'wrong-value';
    if (o.kind === 'invalid' && o.reason === 'zero amount' && p.v === 0n) return a.policy.zeroOk ? 'policy:accepts-zero' : 'wrong-value';
    if (o.kind === 'unrepresentable' && o.reason === 'above uint256') {
      // Known gap FIN-F06: ux-fiat returns the EXACT value of text above 2^256-1. The value is recomputed from the text; any other value is wrong.
      const exact = scaledValue(text, d);
      if (a.policy.aboveUint256 && p.v > UINT256_MAX && isInteger(exact) && p.v === floor(exact)) return 'discrepancy:FIN-F06-accepts-above-uint256';
      return 'wrong-value';
    }
    const t = text.trim();
    if (a.policy.trims && t !== text) {
      const ot = oracleParseDecimal(t, d);
      if (ot.kind === 'ok' && ot.baseUnits === p.v) return 'policy:trims-whitespace';
      if (ot.kind === 'invalid' && ot.reason === 'zero amount' && p.v === 0n) return 'policy:trims-whitespace';
    }
    return 'wrong-value';
  }
  if (o.kind !== 'ok') return 'match-reject';
  return (rejectReason(a.policy, text, d, o) as Tag | undefined) ?? 'over-strict';
}

function classifyFormat(f: FormatAdapter, x: bigint, d: number, out: string | undefined): Tag {
  if (out === undefined) return inFormatCaps(f, x, d) ? 'over-strict' : 'policy:out-of-cap-refusal';
  const expected = oracleFormatBaseUnits(x, d);
  if (out === expected) return 'match';
  return normalizeFixed(out) === expected ? 'policy:fixed-width-fraction' : 'wrong-value';
}

const showParsed = (p: Parsed): string => (p.ok ? p.v.toString() : `reject${p.thrown === undefined ? '' : `(${p.thrown})`}`);
const showOracle = (text: string, d: number): string => {
  const o = oracleParseDecimal(text, d);
  return o.kind === 'ok' ? o.baseUnits.toString() : o.kind;
};

/** Per-adapter exact-match counters: `eligible` = oracle accepts and the input is inside the adapter's documented caps. */
interface Stat {
  eligible: number;
  matches: number;
}
const newStats = (names: readonly string[]): Map<string, Stat> => new Map(names.map((n) => [n, { eligible: 0, matches: 0 }] as const));
/** Each adapter must produce exact matches on >= 10 % of its eligible cases (and equal them; a short count means swallowed errors). */
function expectMinimumMatches(stats: ReadonlyMap<string, Stat>, numRuns: number, what: string, eligibleShare = 0.05): void {
  for (const [name, s] of stats) {
    expect(s.eligible, `${what}: ${name} saw too few eligible cases (${s.eligible} of ${numRuns} runs)`).toBeGreaterThanOrEqual(Math.max(10, Math.floor(numRuns * eligibleShare)));
    expect(s.matches, `${what}: ${name} matched ${s.matches} of ${s.eligible} eligible cases`).toBeGreaterThanOrEqual(Math.ceil(s.eligible * 0.1));
    expect(s.matches, `${what}: ${name} did not match every eligible case`).toBe(s.eligible);
  }
}

// ---- generators -----------------------------------------------------------------------------------------------
const decimalsArb: fc.Arbitrary<number> = fc.oneof(
  { arbitrary: fc.constantFrom(0, 2, 6, 8, 18), weight: 5 },
  { arbitrary: fc.integer({ min: 0, max: 36 }), weight: 4 },
  { arbitrary: fc.integer({ min: 37, max: 77 }), weight: 1 },
);
const baseUnitsArb: fc.Arbitrary<bigint> = fc.oneof(
  { arbitrary: fc.bigInt({ min: 0n, max: 2_000n }), weight: 2 },
  { arbitrary: fc.bigInt({ min: 0n, max: UINT256_MAX }), weight: 3 },
  { arbitrary: fc.bigInt({ min: UINT256_MAX - 5n, max: UINT256_MAX + 5n }), weight: 3 },
  { arbitrary: fc.tuple(fc.integer({ min: 0, max: 78 }), fc.bigInt({ min: -2n, max: 2n })).map(([e, k]) => (10n ** BigInt(e) + k < 0n ? 0n : 10n ** BigInt(e) + k)), weight: 3 },
  { arbitrary: fc.tuple(fc.integer({ min: 0, max: 255 }), fc.bigInt({ min: -2n, max: 2n })).map(([e, k]) => (2n ** BigInt(e) + k < 0n ? 0n : 2n ** BigInt(e) + k)), weight: 2 },
  { arbitrary: fc.tuple(fc.integer({ min: 1, max: 78 }), fc.integer({ min: 0, max: 77 })).chain(([n, z]) => fc.bigInt({ min: 0n, max: 10n ** BigInt(n) }).map((v) => v * 10n ** BigInt(z % 20))).filter((v) => v <= 10n ** 79n), weight: 2 },
);

const digitStr = (min: number, max: number): fc.Arbitrary<string> => fc.string({ unit: fc.constantFrom(...'0123456789'.split('')), minLength: min, maxLength: max });
const WS = [' ', '\t', '\n', '\r', '\u00a0', '\u2003', '\u3000', '\ufeff', '\u000b', '\u2028'];
const UNI_DIGITS = ['٣', '٠', '１', '９', '²', '½', '𝟏', '०', '௧'];

/** A text that is a plausible amount, biased toward the digit-count and precision boundaries for `d`. */
function nearValidArb(d: number): fc.Arbitrary<string> {
  const wholeArb = fc.oneof(
    { arbitrary: fc.constant('0'), weight: 2 },
    { arbitrary: fc.integer({ min: 1, max: 80 }).chain((n) => fc.tuple(fc.integer({ min: 1, max: 9 }), digitStr(n - 1, n - 1)).map(([a, b]) => `${a}${b}`)), weight: 5 },
    { arbitrary: fc.integer({ min: 0, max: 80 }).map((n) => `1${'0'.repeat(n)}`), weight: 2 },
    { arbitrary: fc.integer({ min: 1, max: 80 }).map((n) => '9'.repeat(n)), weight: 2 },
  );
  const fracLen = fc.oneof(
    { arbitrary: fc.constant(d), weight: 4 },
    { arbitrary: fc.constant(d + 1), weight: 3 },
    { arbitrary: fc.constant(Math.max(0, d - 1)), weight: 2 },
    { arbitrary: fc.integer({ min: 0, max: 40 }), weight: 2 },
  );
  const fracArb = fracLen.chain((n) => fc.oneof(digitStr(n, n), fc.constant('0'.repeat(n)), fc.constant('9'.repeat(n)), digitStr(Math.max(0, n - 1), Math.max(0, n - 1)).map((s) => `${s}${n > 0 ? '0' : ''}`)));
  return fc.tuple(wholeArb, fc.option(fracArb, { nil: undefined })).map(([w, f]) => (f === undefined ? w : `${w}.${f}`));
}

/** Valid-looking texts derived from a base-unit value: canonical, with trailing zeros, or with a leading zero. */
function fromValueArb(d: number): fc.Arbitrary<string> {
  return fc.tuple(baseUnitsArb, fc.constantFrom('canonical', 'pad', 'lead', 'extra', 'drop')).map(([x, mode]) => {
    const canon = oracleFormatBaseUnits(x, d);
    switch (mode) {
      case 'pad':
        return canon.includes('.') ? `${canon}0` : `${canon}.0`;
      case 'lead':
        return `0${canon}`;
      case 'extra':
        return `${canon}${canon.includes('.') ? '' : '.'}${'0'.repeat(d + 1)}`;
      case 'drop':
        return canon.includes('.') ? canon.slice(0, -1) : canon;
      default:
        return canon;
    }
  });
}

const MUTATIONS: readonly ((s: string) => string)[] = [
  (s) => ` ${s}`, (s) => `${s} `, (s) => `\t${s}\n`, (s) => `\u00a0${s}`, (s) => `${s}\u2003`, (s) => `\ufeff${s}`, (s) => `${s}\n`, (s) => `${s}\u0000`, (s) => `\u0000${s}`,
  (s) => `+${s}`, (s) => `-${s}`, (s) => `--${s}`, (s) => `+-${s}`, (s) => `${s}e3`, (s) => `${s}E-2`, (s) => `${s}e0`, (s) => `1e${s}`, (s) => `0x${s}`,
  (s) => s.replace('.', ','), (s) => s.replace(/(\d)(\d{3})($|\.)/, '$1,$2$3'), (s) => s.replace(/(\d)(\d{3})($|\.)/, '$1_$2$3'), (s) => s.replace(/(\d)(\d{3})($|\.)/, '$1 $2$3'),
  (s) => `.${s}`, (s) => `${s}.`, (s) => `${s}..`, (s) => s.replace('.', '..'), (s) => `${s}.5`, (s) => `${s}${'0'.repeat(150)}`, (s) => s.repeat(2), (s) => `${'0'.repeat(300)}${s}`,
  (s) => `${s.slice(0, Math.ceil(s.length / 2))} ${s.slice(Math.ceil(s.length / 2))}`, (s) => `${s.slice(0, 1)}\n${s.slice(1)}`,
  (s) => s.replace(/[0-9]/, UNI_DIGITS[0] ?? ''), (s) => s.replace(/[0-9]$/, UNI_DIGITS[2] ?? ''), (s) => `${UNI_DIGITS[3] ?? ''}${s}`, (s) => s.replace(/[1-9]/, UNI_DIGITS[4] ?? ''), (s) => s.replace(/[1-9]/, UNI_DIGITS[5] ?? ''),
  (s) => s.replace(/[1-9]/, UNI_DIGITS[6] ?? ''), (s) => s.replace(/[1-9]/, UNI_DIGITS[7] ?? ''), (s) => s.replace(/[1-9]/, UNI_DIGITS[8] ?? ''),
  () => 'NaN', () => 'Infinity', (s) => `${s}${s}`, () => '', () => '.', (s) => `${s}\u200b`, (s) => `${s}%`, (s) => `$${s}`, (s) => `${s}n`, (s) => `(${s})`,
];

const malformedArb = (d: number): fc.Arbitrary<string> =>
  fc.oneof(
    { arbitrary: fc.tuple(fc.oneof(nearValidArb(d), fromValueArb(d)), fc.integer({ min: 0, max: MUTATIONS.length - 1 }), fc.option(fc.integer({ min: 0, max: MUTATIONS.length - 1 }), { nil: undefined })).map(([s, i, j]) => {
      const once = (MUTATIONS[i] ?? ((x: string) => x))(s);
      return j === undefined ? once : (MUTATIONS[j] ?? ((x: string) => x))(once);
    }), weight: 6 },
    { arbitrary: fc.string({ maxLength: 40 }), weight: 1 },
    { arbitrary: fc.string({ unit: 'binary', maxLength: 40 }), weight: 1 },
    { arbitrary: fc.string({ unit: fc.constantFrom(...'0123456789.,+-eE _\n\t'.split('')), maxLength: 30 }), weight: 2 },
    { arbitrary: fc.tuple(fc.constantFrom(...WS), fc.constantFrom(...WS), nearValidArb(d)).map(([a, b, s]) => `${a}${s}${b}`), weight: 1 },
    { arbitrary: fc.integer({ min: 90, max: 6000 }).chain((n) => fc.constantFrom('1', '0', '9').map((c) => c.repeat(n))), weight: 1 },
    { arbitrary: fc.integer({ min: 90, max: 6000 }).map((n) => `0.${'1'.repeat(n)}`), weight: 1 },
  );


// ---- campaigns --------------------------------------------------------------------------------------------------
afterAll(() => {
  const summary = Object.fromEntries([...tally.entries()].sort());
  const dir = process.env['FIN_ORACLE_EVIDENCE_DIR'];
  if (dir !== undefined && dir !== '') {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'decimal-classification.jsonl'), `${JSON.stringify(summary)}\n`);
  }
  console.log(`decimal classification tally: ${JSON.stringify(summary, null, 1)}`);
});

// Exact allow-list: a new or misspelt policy tag fails instead of passing under a blanket 'policy:' prefix.
const OK_TAG = /^(match|match-reject|policy:(accepts-zero|decimals-unsupported|digit-cap|fixed-width-fraction|non-canonical-trailing-zero|out-of-cap-refusal|rejects-trailing-zero|trims-whitespace|value-cap)|discrepancy:FIN-F06-accepts-above-uint256)$/;

function checkParse(text: string, d: number, stats?: ReadonlyMap<string, Stat>): void {
  const o = oracleParseDecimal(text, d);
  for (const a of PARSERS) {
    const p = call(a, text, d);
    const tag = classifyParse(a, text, d, p);
    bump(`parse ${a.name} ${tag}`);
    expect(tag, `${a.name}(${JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}...(${text.length})` : text)}, ${d}) = ${showParsed(p)}; oracle ${showOracle(text, d)}`).toMatch(OK_TAG);
    expect(ownError(a.policy.errors, p.ok ? undefined : p.thrown), `${a.name} threw a foreign error type ${p.ok ? '' : String(p.thrown)} (expected one of ${a.policy.errors.join(',') || 'none'})`).toBe(true);
    const s = stats?.get(a.name);
    if (s !== undefined && o.kind === 'ok' && rejectReason(a.policy, text, d, o) === undefined) {
      s.eligible += 1;
      if (tag === 'match') s.matches += 1;
    }
  }
}

describe('D-1 decimal conversion (50,000 full budget)', () => {
  it('every production parser equals the oracle on boundary-biased amount text, or is a recorded policy difference; each parser matches on its eligible cases', () => {
    const stats = newStats(PARSERS.map((a) => a.name));
    const rec = campaign('D1-conversion-boundary', 120, 50_000, decimalsArb.chain((d) => fc.tuple(fc.constant(d), fc.oneof(nearValidArb(d), fromValueArb(d)))), ([d, text]) => {
      checkParse(text, d, stats);
    });
    expectMinimumMatches(stats, rec.numRuns, 'D1-conversion-boundary');
  });
  it('D-2 round trip: oracle parse(format(x)) = x; production parsers and formatters agree with the oracle on the round trip and each matches on its eligible cases', () => {
    const parseStats = newStats(PARSERS.map((a) => a.name));
    const fmtStats = newStats(FORMATTERS.map((f) => f.name));
    const rec = campaign('D2-round-trip', 121, 50_000, fc.tuple(decimalsArb, baseUnitsArb.filter((x) => x > 0n && x <= UINT256_MAX)), ([d, x]) => {
      const text = oracleFormatBaseUnits(x, d);
      expect(oracleParseDecimal(text, d)).toEqual({ kind: 'ok', baseUnits: x });
      checkParse(text, d, parseStats);
      for (const f of FORMATTERS) {
        const r = callFormat(f, x, d);
        const tag = classifyFormat(f, x, d, r.out);
        bump(`format ${f.name} ${tag}`);
        expect(tag, `${f.name}(${x}, ${d}) = ${r.out ?? `refused${r.thrown === undefined ? '' : `(${r.thrown})`}`} oracle ${text}`).toMatch(/^(match|policy:)/);
        expect(ownError(f.policy.errors, r.thrown), `${f.name} threw a foreign error type ${String(r.thrown)}`).toBe(true);
        const s = fmtStats.get(f.name);
        if (s !== undefined && inFormatCaps(f, x, d)) {
          s.eligible += 1;
          if (r.out !== undefined && oracleParseDecimal(r.out, d).kind === 'ok' && (tag === 'match' || tag === 'policy:fixed-width-fraction')) s.matches += 1;
        }
        if (r.out !== undefined) {
          // production text parsed by the ORACLE must give x back (D-2 across components)
          expect(oracleParseDecimal(r.out, d), `${f.name} output is not oracle-parseable`).toEqual({ kind: 'ok', baseUnits: x });
          for (const a of PARSERS) {
            const p = call(a, r.out, d);
            if (p.ok) expect(p.v, `${a.name}(${f.name}(${x}, ${d}))`).toBe(x);
          }
        }
      }
    });
    expectMinimumMatches(parseStats, rec.numRuns, 'D2-round-trip parse');
    expectMinimumMatches(fmtStats, rec.numRuns, 'D2-round-trip format');
  });
  it('formatting values outside uint256 and zero never yields a wrong string', () => {
    campaign('D1-format-extremes', 122, 10_000, fc.tuple(decimalsArb, fc.oneof(fc.bigInt({ min: UINT256_MAX - 3n, max: UINT256_MAX + 3n }), fc.constant(0n), fc.bigInt({ min: 1n, max: 3n }))), ([d, x]) => {
      for (const f of FORMATTERS) {
        const r = callFormat(f, x, d);
        const tag = classifyFormat(f, x, d, r.out);
        bump(`format-extreme ${f.name} ${tag}`);
        expect(tag, `${f.name}(${x}, ${d})`).toMatch(/^(match|policy:)/);
        expect(ownError(f.policy.errors, r.thrown), `${f.name} threw a foreign error type ${String(r.thrown)}`).toBe(true);
      }
    });
  });
});

describe('D-1 invalid and malformed amount text (50,000 full budget)', () => {
  it('production never accepts malformed text with a value the oracle would not produce', () => {
    campaign('D1-malformed-input', 123, 50_000, decimalsArb.chain((d) => fc.tuple(fc.constant(d), malformedArb(d))), ([d, text]) => {
      checkParse(text, d);
    });
  });

  // Fail-closed agreement: every text the oracle grammar refuses (sign, exponent, hex, separators, empty, '.5', '1.', leading zero,
  // unicode digits) must be refused by EVERY production parser. This replaces the former D1-oracle-grammar campaign, which only asserted
  // the oracle against a copy of its own regular expression (a tautology) and is not covered elsewhere under that name.
  const BREAKERS: Readonly<Record<string, readonly ((s: string) => string)[]>> = {
    sign: [(s) => `+${s}`, (s) => `-${s}`, (s) => `--${s}`, (s) => `+-${s}`],
    exponent: [(s) => `${s}e3`, (s) => `${s}E-2`, (s) => `${s}e0`, (s) => `1e${s}`],
    hex: [(s) => `0x${s}`, () => '0x10', () => '0xff'],
    empty: [() => '', () => '.'],
    'leading-dot': [(s) => `.${s}`, () => '.5', () => '.0'],
    'trailing-dot': [(s) => `${s}.`, () => '1.', () => '0.', (s) => `${s}..`],
    separator: [(s) => s.replace('.', ','), (s) => s.replace(/(\d)(\d{3})($|\.)/, '$1,$2$3'), (s) => s.replace(/(\d)(\d{3})($|\.)/, '$1_$2$3'), (s) => s.replace(/(\d)(\d{3})($|\.)/, '$1 $2$3'), (s) => `${s.slice(0, 1)}\n${s.slice(1)}`],
    'leading-zero': [(s) => `0${s}`, (s) => `00${s}`, () => '01', () => '00.5'],
    unicode: UNI_DIGITS.map((u) => (s: string) => s.replace(/[0-9]/, u)).concat(UNI_DIGITS.map((u) => (s: string) => `${u}${s}`)),
    junk: [() => 'NaN', () => 'Infinity', (s) => `${s}n`, (s) => `${s}%`, (s) => `$${s}`, (s) => `(${s})`, (s) => `${s}\u0000`, (s) => `${s}\u200b`, (s) => `${s}${s}.${s}`],
  };
  const grammarInvalid = (o: DecimalParse, text: string): boolean => o.kind === 'invalid' && (o.reason === 'not a plain non-negative decimal' || text === '');
  const CATEGORIES = Object.keys(BREAKERS);
  it('production parsers refuse every text the oracle grammar refuses (fail-closed agreement)', () => {
    const seen = new Map<string, number>(CATEGORIES.map((c) => [c, 0]));
    let checked = 0;
    const rec = campaign(
      'D1-grammar-fail-closed',
      124,
      10_000,
      decimalsArb.chain((d) => fc.tuple(fc.constant(d), fromValueArb(d), fc.constantFrom(...CATEGORIES), fc.nat(1_000))),
      ([d, base, cat, pick]) => {
        const fns = BREAKERS[cat] ?? [];
        const text = (fns[pick % fns.length] ?? ((s: string) => s))(base);
        const o = oracleParseDecimal(text, d);
        if (!grammarInvalid(o, text)) return; // mutation left the text valid or oversized
        checked += 1;
        seen.set(cat, (seen.get(cat) ?? 0) + 1);
        for (const a of PARSERS) {
          // the lean web parser trims edge whitespace (policy:trims-whitespace); only a trimmed text the oracle accepts is exempt
          if (a.policy.trims && text.trim() !== text && !grammarInvalid(oracleParseDecimal(text.trim(), d), text.trim())) continue;
          const p = call(a, text, d);
          bump(`grammar-refusal ${a.name} ${p.ok ? 'ACCEPTED' : 'refused'}`);
          expect(p.ok, `${a.name} accepted ${JSON.stringify(text.slice(0, 60))} (${cat}) d=${d} = ${showParsed(p)} though the oracle grammar refuses it`).toBe(false);
          expect(ownError(a.policy.errors, p.ok ? undefined : p.thrown), `${a.name} threw a foreign error type ${p.ok ? '' : String(p.thrown)}`).toBe(true);
        }
      },
    );
    expect(checked, 'too few grammar-invalid texts were generated').toBeGreaterThan(rec.numRuns * 0.5);
    for (const c of CATEGORIES) expect(seen.get(c) ?? 0, `category ${c} was never exercised`).toBeGreaterThan(0);
  });
});

// ---- explicit rounding modes (ux-fiat) ---------------------------------------------------------------------------
const MODES: readonly RoundingMode[] = ['trunc', 'away', 'floor', 'ceil', 'half-away', 'half-trunc', 'half-even'];

/** Expected rounding of a NON-NEGATIVE rational to an integer under `mode`, from floor/ceil and an exact half comparison. */
function expectedRounded(r: Rational, mode: RoundingMode): bigint {
  const f = floor(r);
  if (isInteger(r)) return f;
  switch (mode) {
    case 'trunc':
    case 'floor':
      return f;
    case 'away':
    case 'ceil':
      return f + 1n;
    default: {
      const c = cmp(sub(r, int(f)), rat(1n, 2n));
      if (c < 0) return f;
      if (c > 0) return f + 1n;
      return mode === 'half-away' ? f + 1n : mode === 'half-trunc' ? f : f % 2n === 0n ? f : f + 1n;
    }
  }
}

describe('D-1 explicit rounding modes of ux-fiat.parseUnits (30,000 full budget)', () => {
  const ordinaryArb = fc.tuple(digitStr(0, 40), digitStr(0, 60), fc.integer({ min: 0, max: 36 })).chain(([w, f, d]) => {
    const whole = w === '' ? '0' : `${w.replace(/^0+(?=.)/, '')}`;
    return fc.constantFrom('', 'half', 'tie', 'tiny').map((kind) => {
      let frac = f;
      if (kind === 'half') frac = `${f.slice(0, d)}5`.padEnd(d + 1, '0');
      if (kind === 'tie') frac = `${f.slice(0, d).padEnd(d, '0')}5${'0'.repeat(f.length % 4)}`;
      if (kind === 'tiny') frac = `${'0'.repeat(d)}${f.slice(0, 3) || '1'}`;
      return { text: frac === '' ? whole : `${whole}.${frac}`, d };
    });
  });
  // 77..80 total digits (whole + decimals) so that the scaled value straddles 10^78: the overflow clause (>= 10^78) and the
  // 78-whole-digit clause are both reachable, as is the accepted top range just below 10^78.
  const topArb = fc.tuple(fc.integer({ min: 77, max: 80 }), fc.integer({ min: 0, max: 36 }), fc.constantFrom('nines', 'one-zeros', 'leading-one', 'tie-nines'), fc.integer({ min: 0, max: 3 }), digitStr(0, 6)).map(([total, d, kind, extra, rnd]) => {
    const w = Math.max(1, total - d);
    let whole: string;
    let frac: string;
    switch (kind) {
      case 'nines':
        whole = '9'.repeat(w);
        frac = '9'.repeat(d + extra);
        break;
      case 'one-zeros':
        whole = `1${'0'.repeat(w - 1)}`;
        frac = '0'.repeat(d);
        break;
      case 'leading-one':
        whole = `1${'9'.repeat(w - 1)}`;
        frac = `${rnd}${'0'.repeat(d)}`.slice(0, d + extra);
        break;
      default:
        whole = '9'.repeat(w);
        frac = `${'9'.repeat(Math.max(0, d - 1))}${'9'}${'5'.repeat(extra > 0 ? 1 : 0)}`.slice(0, d + 1).padEnd(d, '9');
        break;
    }
    return { text: frac === '' ? whole : `${whole}.${frac}`, d };
  });
  const textArb = fc.oneof({ arbitrary: ordinaryArb, weight: 3 }, { arbitrary: topArb, weight: 3 });

  it('matches the oracle exact rational rounded in the same direction; overflow and precision fail closed; the 10^78 boundary is reached', () => {
    const clause = { accepts: 0, 'overflow-1e78': 0, 'whole-digits>78': 0, 'fraction>312': 0, topAccepts: 0, topRejects: 0 };
    const rec = campaign('D1-rounding-modes', 125, 30_000, fc.tuple(textArb, fc.constantFrom(...MODES)), ([{ text, d }, mode]) => {
      const r = scaledValue(text, d);
      const want = expectedRounded(r, mode);
      const wholeLen = text.split('.')[0]?.length ?? 0;
      const fracLen = text.split('.')[1]?.length ?? 0;
      const got = fiatParse(text, d, mode);
      const top = wholeLen + d >= 77;
      bump(`rounding ${got.ok ? 'accepts' : 'rejects'}`);
      if (got.ok) {
        expect(got.value, `${mode} ${text} d=${d}`).toBe(want);
        expect(want < 10n ** 78n && wholeLen <= 78 && fracLen <= 312, `ux-fiat accepted ${mode} ${text} d=${d} outside its documented range`).toBe(true);
        clause.accepts += 1;
        if (top) clause.topAccepts += 1;
      } else {
        // each refusal must be explained by exactly one documented clause (decimal.ts MAX_AMOUNT_DIGITS 78; 4*78 fractional digits; checkAmount < 10^78)
        const why = wholeLen > 78 ? 'whole-digits>78' : fracLen > 312 ? 'fraction>312' : want >= 10n ** 78n ? 'overflow-1e78' : undefined;
        expect(why, `ux-fiat rejected ${mode} ${text} d=${d} (want ${want}): ${got.error.message}`).toBeDefined();
        if (why !== undefined) clause[why] += 1;
        if (top) clause.topRejects += 1;
      }
      // without a mode: exact only; never rounds
      const strict = fiatParse(text, d);
      if (strict.ok) expect(isInteger(r) && strict.value === floor(r), `strict parse of ${text} d=${d}`).toBe(true);
      else if (isInteger(r) && floor(r) < 10n ** 78n && wholeLen <= 78) expect(fracLen).toBeGreaterThan(d); // only trailing-zero excess digits are refused
    });
    bump(`rounding-clauses ${JSON.stringify(clause)}`);
    expect(clause.accepts, 'no rounding case was accepted').toBeGreaterThan(0);
    expect(clause.topAccepts, 'no accepted case with 77+ total digits').toBeGreaterThan(0);
    expect(clause.topRejects, 'no refused case with 77+ total digits').toBeGreaterThan(0);
    expect(clause['overflow-1e78'], 'the >= 10^78 fail-closed clause was never hit').toBeGreaterThan(0);
    expect(clause['whole-digits>78'], 'the 78 whole-digit clause was never hit').toBeGreaterThan(0);
    expect(rec.numRuns).toBeGreaterThan(0);
  });
});
