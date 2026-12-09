// Decimal text <-> base units (D-1, D-2, D-3): oracle vs every production amount parser/formatter, on boundary vectors.
// The oracle is the reference. Production returning a different value is a defect (test fails). A difference without a value
// change is accepted only when it is listed in the adapter's ParsePolicy (documented cap or policy, with its source line);
// every other refusal of an oracle-accepted value is `over-strict` and fails red. Known gaps are pinned by an explicit test.
import { formatAtomic, parseDecimal as uriParseDecimal, toAtomic } from '@ghostpay/payment-uri';
import { formatUnits as fiatFormat, parseUnits as fiatParse } from '@ghostpay/ux-fiat';
import { formatDecimal as billingFormat, parseDecimal as billingParse } from '@ghostpay/merchant-billing';
import { formatUnits as connectFormat } from '@ghostpay/ux-connect';
import { formatUnits as exportFormat, parseUnits as exportParse } from '@ghostpay/ux-export';
import { formatUnits as feesFormat } from '@ghostpay/ux-fees';
import { formatAmount as linksFormat, parseAmount as linksParse } from '@ghostpay/ux-links';
import { formatUnits as privacyFormat } from '@ghostpay/ux-privacy';
import { formatAmount as receiptsFormat } from '@ghostpay/ux-receipts';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatUnits as webFormat, parseUnits as webParse } from '../../../../apps/web/src/lib/format.js';
import { oracleFormatBaseUnits, oracleParseDecimal, type DecimalParse } from '../oracle/decimal.js';
import { floor, isInteger, mul, rat, type Rational } from '../oracle/rational.js';
import { UINT256_MAX } from '../oracle/spec.js';

/** Trailing fractional zeros removed (the form the oracle prints). */
const normalizeFixed = (s: string): string => (s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);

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

const DECIMALS = [0, 1, 2, 6, 8, 18, 36];

describe('D-1 parse: boundary vectors, oracle vs every production parser', () => {
  const vectors: string[] = [
    '0', '1', '0.1', '0.0', '0.00', '00', '01', '1.', '.5', '.', '', ' ', '1 ', ' 1', '\t1', '1\n', '\u00a01', '1\u2003',
    '+1', '-1', '-0', '1e3', '1E3', '1e-3', '0x10', '1,000', '1_000', '1,5', '١٢٣', '１２３', '1.٥', '1..2', '1.2.3', '1 000',
    'NaN', 'Infinity', '1.0', '1.50', '1.500000', '0.000001', '0.0000001', '123456789012345678901234567890',
    '1234567890123456789012345678901', '0.' + '0'.repeat(36) + '1', '1' + '0'.repeat(77), '1' + '0'.repeat(78), '9'.repeat(78), '9'.repeat(79),
    '1'.repeat(200), '1'.repeat(201), '1'.repeat(5000), '0.' + '1'.repeat(150), '0.' + '1'.repeat(300), '\u0000', '1\u0000', '１.５',
  ];
  for (const x of [UINT256_MAX - 1n, UINT256_MAX, UINT256_MAX + 1n, 2n ** 255n, 2n ** 128n - 1n, 2n ** 128n, 10n ** 77n, 10n ** 78n - 1n, 10n ** 78n]) {
    for (const d of DECIMALS) vectors.push(oracleFormatBaseUnits(x, d));
  }
  it('no production parser returns a different value from the oracle (D-1)', () => {
    const wrong: string[] = [];
    const tags = new Map<string, number>();
    const stats = newStats(PARSERS.map((a) => a.name));
    let cases = 0;
    for (const text of vectors) {
      for (const d of [...DECIMALS, 37, 77]) {
        cases += 1;
        const o = oracleParseDecimal(text, d);
        for (const a of PARSERS) {
          const p = call(a, text, d);
          const tag = classifyParse(a, text, d, p);
          tags.set(`${a.name} ${tag}`, (tags.get(`${a.name} ${tag}`) ?? 0) + 1);
          if (tag === 'wrong-value' || tag === 'over-strict') wrong.push(`${tag} ${a.name}(${JSON.stringify(text.slice(0, 60))}, ${d}) = ${showParsed(p)} oracle=${showOracle(text, d)}`);
          if (!ownError(a.policy.errors, p.ok ? undefined : p.thrown)) wrong.push(`${a.name}(${JSON.stringify(text.slice(0, 60))}, ${d}) threw a foreign error type ${String(p.ok ? '' : p.thrown)}`);
          const s = stats.get(a.name);
          if (s !== undefined && o.kind === 'ok' && rejectReason(a.policy, text, d, o) === undefined) {
            s.eligible += 1;
            if (tag === 'match') s.matches += 1;
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(tags.size).toBeGreaterThan(6);
    expectMinimumMatches(stats, cases, 'vectors', 0.03);
  });

  it('oracle value table for named boundary strings (anchors the vectors above)', () => {
    expect(oracleParseDecimal('1', 6)).toEqual({ kind: 'ok', baseUnits: 1_000_000n });
    expect(oracleParseDecimal('1.50', 1)).toEqual({ kind: 'ok', baseUnits: 15n });
    expect(oracleParseDecimal('0.0000001', 6).kind).toBe('unrepresentable');
    expect(oracleParseDecimal('0', 6).kind).toBe('invalid');
    expect(oracleParseDecimal(UINT256_MAX.toString(), 0)).toEqual({ kind: 'ok', baseUnits: UINT256_MAX });
    expect(oracleParseDecimal((UINT256_MAX + 1n).toString(), 0).kind).toBe('unrepresentable');
    for (const bad of [' 1', '1 ', '+1', '-1', '1e3', '1,000', '.5', '1.', '01', '١٢٣', '１２３']) expect(oracleParseDecimal(bad, 2).kind, bad).toBe('invalid');
  });

  it('strict parsers reject whitespace, signs, exponents, separators, unicode digits and empty text', () => {
    const hostile = ['+1', '-1', '1e3', '1E3', '1,000', '1_000', '١٢٣', '１２３', '', ' ', '.', '.5', '1.', '0x10', 'NaN', '01'];
    for (const text of hostile) {
      for (const a of PARSERS) {
        const r = call(a, text, 6);
        expect(r.ok, `${a.name} accepted ${JSON.stringify(text)}`).toBe(false);
      }
    }
  });

  it('recorded policy: only the lean web parser trims surrounding whitespace (value unchanged)', () => {
    // Oracle rejects the padded text; the web parser trims and yields the exact value of the trimmed text; no other parser accepts it.
    expect(oracleParseDecimal(' 1.5 ', 6).kind).toBe('invalid');
    for (const a of PARSERS) {
      const r = call(a, ' 1.5 ', 6);
      if (a.policy.trims) expect(r, a.name).toEqual({ ok: true, v: 1_500_000n });
      else expect(r.ok, a.name).toBe(false);
    }
  });

  // FIN-F06 (owner-routed, known gap, pinned at its CURRENT behaviour so this test flips when it is fixed): ux-fiat.parseUnits accepts
  // text whose exact value is above 2^256-1 (a range violation, not a wrong value). Scope note: ux-fiat is shared-core exact parsing
  // per the STOP_WORK "Fiat conversion" row. Every other adapter refuses these texts.
  it('FIN-F06: ux-fiat.parseUnits returns the exact value for text above 2^256-1; every other parser refuses it', () => {
    const fiat = PARSERS.find((a) => a.name === 'ux-fiat.parseUnits') as ParseAdapter;
    const cases: readonly { readonly text: string; readonly d: number }[] = [
      { text: '9'.repeat(78), d: 0 },
      { text: (UINT256_MAX + 1n).toString(), d: 0 },
      { text: `${'9'.repeat(76)}.99`, d: 2 },
    ];
    for (const { text, d } of cases) {
      expect(oracleParseDecimal(text, d), text).toEqual({ kind: 'unrepresentable', reason: 'above uint256' });
      const exact = scaledValue(text, d);
      expect(isInteger(exact)).toBe(true);
      const r = call(fiat, text, d);
      // current behaviour: ACCEPTED with the exact digits (a range gap); flips to a refusal when FIN-F06 is fixed
      expect(r, `FIN-F06 ${text} d=${d}`).toEqual({ ok: true, v: floor(exact) });
      expect(floor(exact) > UINT256_MAX).toBe(true);
      expect(classifyParse(fiat, text, d, r)).toBe('discrepancy:FIN-F06-accepts-above-uint256');
      for (const a of PARSERS.filter((x) => x !== fiat)) {
        const other = call(a, text, d);
        expect(other.ok, `${a.name} must refuse ${text} d=${d}`).toBe(false);
        expect(ownError(a.policy.errors, other.ok ? undefined : other.thrown)).toBe(true);
      }
    }
    // a different value from the exact one is a wrong value, never the F06 discrepancy
    expect(classifyParse(fiat, '9'.repeat(78), 0, { ok: true, v: BigInt('9'.repeat(78)) + 1n })).toBe('wrong-value');
    // another parser accepting above uint256 would be a wrong value too (F06 is ux-fiat only)
    expect(classifyParse(PARSERS[0] as ParseAdapter, '9'.repeat(78), 0, { ok: true, v: BigInt('9'.repeat(78)) })).toBe('wrong-value');
  });

  // Recorded policy (zero acceptance): the oracle calls a zero payment amount invalid. Exactly these parsers return 0n for '0'; the lean
  // caller refuses it, so a zero token amount cannot reach an invoice.
  it('zero acceptance is pinned: exactly web, ux-fiat, ux-links (allowZero opt-in), ux-export and merchant-billing return 0n; the invoice caller refuses it', () => {
    expect(oracleParseDecimal('0', 6)).toEqual({ kind: 'invalid', reason: 'zero amount' });
    const returningZero = PARSERS.filter((a) => {
      const r = call(a, '0', 6);
      return r.ok && r.v === 0n;
    }).map((a) => a.name);
    expect(returningZero).toEqual(['web.parseUnits', 'ux-fiat.parseUnits', 'ux-links.parseAmount', 'ux-export.parseUnits', 'merchant-billing.parseDecimal']);
    expect(PARSERS.filter((a) => a.policy.zeroOk).map((a) => a.name)).toEqual(returningZero);
    // payment-uri refuses zero; ux-links refuses it unless the caller opts in with allowZero
    const uri = PARSERS.find((a) => a.name.startsWith('payment-uri')) as ParseAdapter;
    expect(call(uri, '0', 6).ok).toBe(false);
    expect(() => linksParse('0', 6)).toThrow(/amount/);
    expect(linksParse('0', 6, { allowZero: true })).toBe(0n);
    // the lean caller: buildInvoiceLink needs session keys, so its guard is asserted from source (not executed)
    const src = readFileSync(new URL('../../../../apps/web/src/lib/invoiceCreate.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/const units = parseUnits\(form\.tokenAmount, tokenDecimals\(form\.chainId, form\.token\)\);\s*\n\s*if \(units === undefined \|\| units <= 0n\) throw new UserFacingError/);
    // and the web parser itself returns 0n for it, so the guard is what stands between '0' and an invoice
    expect(webParse('0', 6)).toBe(0n);
  });

  it('decimals outside the oracle range are rejected or exact', () => {
    for (const d of [-1, 78, 1000, 1.5, Number.NaN]) {
      expect(oracleParseDecimal('1', d).kind).toBe('unsupported');
      for (const a of PARSERS) {
        const r = call(a, '1', d);
        if (r.ok) expect(r.v, `${a.name} d=${d}`).toBe(10n ** BigInt(d));
      }
    }
  });
});

describe('D-1/D-2 format: boundary vectors, oracle vs every production formatter', () => {
  const xs: bigint[] = [1n, 2n, 9n, 10n, 99n, 100n, 123456789n, 10n ** 6n, 10n ** 18n - 1n, 10n ** 18n, 2n ** 64n, 2n ** 128n - 1n, 2n ** 128n, 10n ** 36n, 10n ** 77n, UINT256_MAX - 1n, UINT256_MAX, 0n];
  it('every formatter equals the oracle text or differs only by fixed-width fraction zeros or fails closed', () => {
    const wrong: string[] = [];
    const stats = newStats(FORMATTERS.map((f) => f.name));
    let cases = 0;
    for (const x of xs) {
      for (const d of [...DECIMALS, 38, 77]) {
        cases += 1;
        for (const f of FORMATTERS) {
          const r = callFormat(f, x, d);
          const tag = classifyFormat(f, x, d, r.out);
          if (tag === 'wrong-value' || tag === 'over-strict') wrong.push(`${tag} ${f.name}(${x}, ${d}) = ${r.out ?? 'refused'} oracle=${oracleFormatBaseUnits(x, d)}`);
          if (!ownError(f.policy.errors, r.thrown)) wrong.push(`${f.name}(${x}, ${d}) threw a foreign error type ${String(r.thrown)}`);
          const s = stats.get(f.name);
          if (s !== undefined && inFormatCaps(f, x, d)) {
            s.eligible += 1;
            if (tag === 'match' || tag === 'policy:fixed-width-fraction') s.matches += 1;
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    expectMinimumMatches(stats, cases, 'format vectors', 0.03);
  });

  it('D-2 round trip: parse(format(x, d), d) = x for the oracle and for every production parser (or it fails closed)', () => {
    const wrong: string[] = [];
    for (const x of xs.filter((v) => v > 0n)) {
      for (const d of [...DECIMALS, 77]) {
        const text = oracleFormatBaseUnits(x, d);
        const o = oracleParseDecimal(text, d);
        expect(o, `oracle round trip ${x} d=${d}`).toEqual({ kind: 'ok', baseUnits: x });
        for (const a of PARSERS) {
          const r = call(a, text, d);
          if (r.ok && r.v !== x) wrong.push(`${a.name}(${text}, ${d}) = ${r.v} != ${x}`);
        }
        for (const f of FORMATTERS) {
          const t = callFormat(f, x, d);
          if (t.out === undefined) {
            if (inFormatCaps(f, x, d)) wrong.push(`${f.name}(${x}, ${d}) refused an in-cap value`);
            continue;
          }
          const back = oracleParseDecimal(t.out, d);
          if (back.kind === 'ok' && back.baseUnits !== x) wrong.push(`oracle(${f.name}(${x}, ${d}))`);
          if (back.kind !== 'ok') wrong.push(`${f.name}(${x}, ${d}) = ${t.out} not parseable by the oracle: ${back.kind}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('negative amounts: a production formatter either rejects or prints the sign plus the oracle text', () => {
    for (const x of [1n, 5n, 1_500_000n, 10n ** 30n]) {
      for (const d of [0, 2, 6, 18]) {
        for (const f of FORMATTERS) {
          const r = callFormat(f, -x, d);
          if (r.out !== undefined) expect(normalizeFixed(r.out), `${f.name}(-${x}, ${d})`).toBe(`-${oracleFormatBaseUnits(x, d)}`);
          expect(ownError(f.policy.errors, r.thrown), `${f.name} threw a foreign error type ${String(r.thrown)}`).toBe(true);
        }
      }
    }
  });

  it('formatting zero: oracle prints 0; production prints 0 or refuses zero', () => {
    for (const d of DECIMALS) {
      expect(oracleFormatBaseUnits(0n, d)).toBe('0');
      for (const f of FORMATTERS) {
        const r = callFormat(f, 0n, d);
        if (r.out !== undefined) expect(normalizeFixed(r.out), `${f.name} d=${d}`).toBe('0');
        expect(ownError(f.policy.errors, r.thrown), `${f.name} threw a foreign error type ${String(r.thrown)}`).toBe(true);
      }
    }
  });
});
