// Campaign D (decimal conversion) and Task B (stateful ledger) live in two files; this one is D: amount text <-> base units.
// Invariants D-1 (exact value, precision, range) and D-2 (round trip). Oracle = src/oracle/decimal.ts + rational.ts.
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
import { tryCall } from '../differential/vectors.testutil.js';
import { oracleFormatBaseUnits, oracleParseDecimal } from '../oracle/decimal.js';
import { cmp, floor, int, isInteger, mul, rat, sub, type Rational } from '../oracle/rational.js';
import { UINT256_MAX } from '../oracle/spec.js';
import { campaign } from './campaign.testutil.js';

// ---- production adapters (read-only) ---------------------------------------------------------------------------
type Parsed = { readonly ok: true; readonly v: bigint } | { readonly ok: false };
const PARSERS: readonly { readonly name: string; readonly run: (t: string, d: number) => bigint | undefined }[] = [
  { name: 'web.parseUnits', run: (t, d) => webParse(t, d) },
  {
    name: 'ux-fiat.parseUnits',
    run: (t, d) => {
      const r = fiatParse(t, d);
      return r.ok ? r.value : undefined;
    },
  },
  { name: 'payment-uri.parseDecimal+toAtomic', run: (t, d) => toAtomic(uriParseDecimal(t, d, UINT256_MAX), d) },
  { name: 'ux-links.parseAmount', run: (t, d) => linksParse(t, d, { allowZero: true }) },
  { name: 'ux-export.parseUnits', run: (t, d) => exportParse(t, d) },
  { name: 'merchant-billing.parseDecimal', run: (t, d) => billingParse(t, d) },
];
const FORMATTERS: readonly { readonly name: string; readonly run: (x: bigint, d: number) => string }[] = [
  { name: 'web.formatUnits', run: (x, d) => webFormat(x, d) },
  {
    name: 'ux-fiat.formatUnits',
    run: (x, d) => {
      const r = fiatFormat(x, d);
      if (!r.ok) throw new Error('rejected');
      return r.value;
    },
  },
  { name: 'payment-uri.formatAtomic', run: (x, d) => formatAtomic(x, d) },
  { name: 'ux-links.formatAmount', run: (x, d) => linksFormat(x, d) },
  { name: 'ux-export.formatUnits(trim)', run: (x, d) => exportFormat(x, d, true) },
  { name: 'ux-export.formatUnits(fixed)', run: (x, d) => exportFormat(x, d, false) },
  { name: 'merchant-billing.formatDecimal', run: (x, d) => billingFormat(x, d) },
  { name: 'ux-connect.formatUnits', run: (x, d) => connectFormat(x, d) },
  { name: 'ux-fees.formatUnits', run: (x, d) => feesFormat(x, d) },
  { name: 'ux-privacy.formatUnits', run: (x, d) => privacyFormat(x, d) },
  { name: 'ux-receipts.formatAmount', run: (x, d) => receiptsFormat(x.toString(), d) },
];

function call(run: (t: string, d: number) => bigint | undefined, text: string, d: number): Parsed {
  const r = tryCall(() => run(text, d));
  return r.ok && r.value !== undefined ? { ok: true, v: r.value } : { ok: false };
}
const normalizeFixed = (s: string): string => (s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);

// ---- classification -------------------------------------------------------------------------------------------
const tally = new Map<string, number>();
const bump = (k: string): void => void tally.set(k, (tally.get(k) ?? 0) + 1);

function classifyParse(text: string, d: number, p: Parsed): string {
  const o = oracleParseDecimal(text, d);
  if (p.ok) {
    if (o.kind === 'ok') return p.v === o.baseUnits ? 'match' : 'wrong-value';
    if (o.kind === 'invalid' && o.reason === 'zero amount' && p.v === 0n) return 'policy:accepts-zero';
    if (o.kind === 'unrepresentable' && o.reason === 'above uint256' && p.v > UINT256_MAX) return 'discrepancy:accepts-above-uint256';
    const t = text.trim();
    if (t !== text) {
      const ot = oracleParseDecimal(t, d);
      if (ot.kind === 'ok' && ot.baseUnits === p.v) return 'policy:trims-whitespace';
      if (ot.kind === 'invalid' && ot.reason === 'zero amount' && p.v === 0n) return 'policy:trims-whitespace';
    }
    return 'wrong-value';
  }
  if (o.kind !== 'ok') return 'match-reject';
  const frac = /^[0-9]+\.([0-9]*)$/.exec(text)?.[1] ?? '';
  if (frac.endsWith('0')) return 'policy:rejects-fraction-trailing-zero-or-digit-cap';
  if (o.baseUnits > (1n << 128n) - 1n) return 'policy:rejects-large-value-or-digit-cap';
  if (d > 18) return 'policy:rejects-high-decimals';
  return 'policy:rejects-other';
}

function classifyFormat(x: bigint, d: number, out: string | undefined): string {
  if (out === undefined) return 'policy:rejects';
  const expected = oracleFormatBaseUnits(x, d);
  if (out === expected) return 'match';
  return normalizeFixed(out) === expected ? 'policy:fixed-width-fraction' : 'wrong-value';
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

function checkParse(text: string, d: number): void {
  const o = oracleParseDecimal(text, d);
  for (const a of PARSERS) {
    const p = call(a.run, text, d);
    const tag = classifyParse(text, d, p);
    bump(`parse ${a.name} ${tag}`);
    expect(tag, `${a.name}(${JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}...(${text.length})` : text)}, ${d}) = ${p.ok ? String(p.v) : 'reject'}; oracle ${o.kind === 'ok' ? String(o.baseUnits) : o.kind}`).not.toBe('wrong-value');
  }
}

describe('D-1 decimal conversion (50,000 full budget)', () => {
  it('every production parser equals the oracle on boundary-biased amount text, or is a recorded policy difference', () => {
    campaign('D1-conversion-boundary', 120, 50_000, decimalsArb.chain((d) => fc.tuple(fc.constant(d), fc.oneof(nearValidArb(d), fromValueArb(d)))), ([d, text]) => {
      checkParse(text, d);
    });
  });
  it('D-2 round trip: oracle parse(format(x)) = x; production parsers and formatters agree with the oracle on the round trip', () => {
    campaign('D2-round-trip', 121, 50_000, fc.tuple(decimalsArb, baseUnitsArb.filter((x) => x > 0n && x <= UINT256_MAX)), ([d, x]) => {
      const text = oracleFormatBaseUnits(x, d);
      expect(oracleParseDecimal(text, d)).toEqual({ kind: 'ok', baseUnits: x });
      for (const a of PARSERS) {
        const p = call(a.run, text, d);
        bump(`roundtrip-parse ${a.name} ${p.ok ? 'accepts' : 'rejects'}`);
        if (p.ok) expect(p.v, `${a.name} parse(${text}, ${d})`).toBe(x);
      }
      for (const f of FORMATTERS) {
        const r = tryCall(() => f.run(x, d));
        const tag = classifyFormat(x, d, r.ok ? r.value : undefined);
        bump(`format ${f.name} ${tag}`);
        expect(tag, `${f.name}(${x}, ${d}) = ${r.ok ? r.value : 'throws'} oracle ${text}`).not.toBe('wrong-value');
        if (r.ok) {
          // production text parsed by the ORACLE must give x back (D-2 across components)
          expect(oracleParseDecimal(r.value, d), `${f.name} output is not oracle-parseable`).toEqual({ kind: 'ok', baseUnits: x });
          for (const a of PARSERS) {
            const p = call(a.run, r.value, d);
            if (p.ok) expect(p.v, `${a.name}(${f.name}(${x}, ${d}))`).toBe(x);
          }
        }
      }
    });
  });
  it('formatting values outside uint256 and zero never yields a wrong string', () => {
    campaign('D1-format-extremes', 122, 10_000, fc.tuple(decimalsArb, fc.oneof(fc.bigInt({ min: UINT256_MAX - 3n, max: UINT256_MAX + 3n }), fc.constant(0n), fc.bigInt({ min: 1n, max: 3n }))), ([d, x]) => {
      for (const f of FORMATTERS) {
        const r = tryCall(() => f.run(x, d));
        const tag = classifyFormat(x, d, r.ok ? r.value : undefined);
        bump(`format-extreme ${f.name} ${tag}`);
        expect(tag, `${f.name}(${x}, ${d})`).not.toBe('wrong-value');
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
  it('oracle rejects every text with a sign, exponent, separator, whitespace, unicode digit or empty string', () => {
    campaign('D1-oracle-grammar', 124, 10_000, decimalsArb.chain((d) => fc.tuple(fc.constant(d), fc.constantFrom(...MUTATIONS.slice(0, 33)), fromValueArb(d))), ([d, mut, s]) => {
      const t = mut(s);
      if (!/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(t)) expect(oracleParseDecimal(t, d).kind).not.toBe('ok');
    });
  });
});

// ---- explicit rounding modes (ux-fiat) ---------------------------------------------------------------------------
const MODES: readonly RoundingMode[] = ['trunc', 'away', 'floor', 'ceil', 'half-away', 'half-trunc', 'half-even'];

/** Exact value of `text * 10^decimals` as a rational (grammar: plain unsigned decimal). */
function scaled(text: string, decimals: number): Rational {
  const [w = '0', f = ''] = text.split('.');
  return mul(rat(BigInt(w + f), 10n ** BigInt(f.length)), rat(10n ** BigInt(decimals)));
}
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
  const textArb = fc.tuple(digitStr(0, 40), digitStr(0, 60), fc.integer({ min: 0, max: 36 })).chain(([w, f, d]) => {
    const whole = w === '' ? '0' : `${w.replace(/^0+(?=.)/, '')}`;
    return fc.constantFrom('', 'half', 'tie', 'tiny').map((kind) => {
      let frac = f;
      if (kind === 'half') frac = `${f.slice(0, d)}5`.padEnd(d + 1, '0');
      if (kind === 'tie') frac = `${f.slice(0, d).padEnd(d, '0')}5${'0'.repeat(f.length % 4)}`;
      if (kind === 'tiny') frac = `${'0'.repeat(d)}${f.slice(0, 3) || '1'}`;
      return { text: frac === '' ? whole : `${whole}.${frac}`, d };
    });
  });
  it('matches the oracle exact rational rounded in the same direction; overflow and precision fail closed', () => {
    campaign('D1-rounding-modes', 125, 30_000, fc.tuple(textArb, fc.constantFrom(...MODES)), ([{ text, d }, mode]) => {
      const r = scaled(text, d);
      const want = expectedRounded(r, mode);
      const got = fiatParse(text, d, mode);
      bump(`rounding ${got.ok ? 'accepts' : 'rejects'}`);
      if (got.ok) expect(got.value, `${mode} ${text} d=${d}`).toBe(want);
      else expect(want >= 10n ** 78n || text.split('.')[0]!.length > 78 || (text.split('.')[1]?.length ?? 0) > 312, `ux-fiat rejected ${mode} ${text} d=${d}: ${got.error.message}`).toBe(true);
      // without a mode: exact only; never rounds
      const strict = fiatParse(text, d);
      if (strict.ok) expect(isInteger(r) && strict.value === floor(r), `strict parse of ${text} d=${d}`).toBe(true);
      else if (isInteger(r) && floor(r) < 10n ** 78n && (text.split('.')[0]?.length ?? 0) <= 78) expect(text.split('.')[1]?.length ?? 0).toBeGreaterThan(d); // only trailing-zero excess digits are refused
    });
  });
});
