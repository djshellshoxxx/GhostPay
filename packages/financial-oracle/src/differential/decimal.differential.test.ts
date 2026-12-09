// Decimal text <-> base units (D-1, D-2, D-3): oracle vs every production amount parser/formatter, on boundary vectors.
// The oracle is the reference. Production returning a different value is a defect (test fails); production that is
// stricter or looser WITHOUT a value change is recorded as a policy difference or discrepancy (test stays green).
import { formatAtomic, parseDecimal as uriParseDecimal, toAtomic } from '@ghostpay/payment-uri';
import { formatUnits as fiatFormat, parseUnits as fiatParse } from '@ghostpay/ux-fiat';
import { formatDecimal as billingFormat, parseDecimal as billingParse } from '@ghostpay/merchant-billing';
import { formatUnits as connectFormat } from '@ghostpay/ux-connect';
import { formatUnits as exportFormat, parseUnits as exportParse } from '@ghostpay/ux-export';
import { formatUnits as feesFormat } from '@ghostpay/ux-fees';
import { formatAmount as linksFormat, parseAmount as linksParse } from '@ghostpay/ux-links';
import { formatUnits as privacyFormat } from '@ghostpay/ux-privacy';
import { formatAmount as receiptsFormat } from '@ghostpay/ux-receipts';
import { describe, expect, it } from 'vitest';
import { formatUnits as webFormat, parseUnits as webParse } from '../../../../apps/web/src/lib/format.js';
import { oracleFormatBaseUnits, oracleParseDecimal } from '../oracle/decimal.js';
import { UINT256_MAX } from '../oracle/spec.js';
import { tryCall } from './vectors.testutil.js';

type Parsed = { readonly ok: true; readonly v: bigint } | { readonly ok: false };
interface ParseAdapter {
  readonly name: string;
  readonly run: (text: string, d: number) => bigint | undefined;
}
interface FormatAdapter {
  readonly name: string;
  readonly run: (x: bigint, d: number) => string;
}

export const PARSERS: readonly ParseAdapter[] = [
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

export const FORMATTERS: readonly FormatAdapter[] = [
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

function call(a: ParseAdapter, text: string, d: number): Parsed {
  const r = tryCall(() => a.run(text, d));
  return r.ok && r.value !== undefined ? { ok: true, v: r.value } : { ok: false };
}

/** Trailing fractional zeros removed (the form the oracle prints). */
export function normalizeFixed(s: string): string {
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

export type Tag = 'match' | 'match-reject' | 'wrong-value' | `policy:${string}` | `discrepancy:${string}`;

/** Classifies one production parse result against the oracle. 'wrong-value' is the only failing class. */
export function classifyParse(text: string, d: number, p: Parsed): Tag {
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
  if (/^[0-9]+\.[0-9]*0$/.test(text)) return 'policy:rejects-trailing-fraction-zero-or-excess-digits';
  if (o.baseUnits > (1n << 128n) - 1n) return 'policy:rejects-large-value';
  if (d > 18) return 'policy:rejects-high-decimals';
  return 'policy:rejects-other';
}

export function classifyFormat(x: bigint, d: number, out: string | undefined): Tag {
  if (out === undefined) return 'policy:rejects';
  const expected = oracleFormatBaseUnits(x, d);
  if (out === expected) return 'match';
  if (normalizeFixed(out) === expected) return 'policy:fixed-width-fraction';
  return 'wrong-value';
}

function showParsed(p: Parsed): string {
  return p.ok ? p.v.toString() : 'reject';
}
function showOracle(text: string, d: number): string {
  const o = oracleParseDecimal(text, d);
  return o.kind === 'ok' ? o.baseUnits.toString() : o.kind;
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
    for (const text of vectors) {
      for (const d of [...DECIMALS, 37, 77]) {
        for (const a of PARSERS) {
          const tag = classifyParse(text, d, call(a, text, d));
          tags.set(`${a.name} ${tag}`, (tags.get(`${a.name} ${tag}`) ?? 0) + 1);
          if (tag === 'wrong-value') wrong.push(`${a.name}(${JSON.stringify(text.slice(0, 60))}, ${d}) = ${showParsed(call(a, text, d))} oracle=${showOracle(text, d)}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(tags.size).toBeGreaterThan(6);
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
    const r = tryCall(() => webParse(' 1.5 ', 6));
    // Oracle rejects the padded text; production either rejects or yields the exact value of the trimmed text.
    expect(oracleParseDecimal(' 1.5 ', 6).kind).toBe('invalid');
    if (r.ok && r.value !== undefined) expect(r.value).toBe(1_500_000n);
  });

  it('DISCREPANCY (documented): ux-fiat.parseUnits accepts 78-digit values above uint256; it never returns a wrong value', () => {
    const text = '9'.repeat(78);
    expect(oracleParseDecimal(text, 0).kind).toBe('unrepresentable');
    const r = call(PARSERS[1] as ParseAdapter, text, 0);
    // Current behaviour: accepted (value 10^78 - 1 > uint256). Acceptable outcomes: reject (fail closed) or the exact digits.
    if (r.ok) expect(r.v).toBe(BigInt(text));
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
    for (const x of xs) {
      for (const d of [...DECIMALS, 38, 77]) {
        for (const f of FORMATTERS) {
          const r = tryCall(() => f.run(x, d));
          const tag = classifyFormat(x, d, r.ok ? r.value : undefined);
          if (tag === 'wrong-value') wrong.push(`${f.name}(${x}, ${d}) = ${r.ok ? r.value : ''} oracle=${oracleFormatBaseUnits(x, d)}`);
        }
      }
    }
    expect(wrong).toEqual([]);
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
          const t = tryCall(() => f.run(x, d));
          if (!t.ok) continue;
          const back = oracleParseDecimal(t.value, d);
          if (back.kind === 'ok' && back.baseUnits !== x) wrong.push(`oracle(${f.name}(${x}, ${d}))`);
          if (back.kind !== 'ok') wrong.push(`${f.name}(${x}, ${d}) = ${t.value} not parseable by the oracle: ${back.kind}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('negative amounts: a production formatter either rejects or prints the sign plus the oracle text', () => {
    for (const x of [1n, 5n, 1_500_000n, 10n ** 30n]) {
      for (const d of [0, 2, 6, 18]) {
        for (const f of FORMATTERS) {
          const r = tryCall(() => f.run(-x, d));
          if (r.ok) expect(normalizeFixed(r.value), `${f.name}(-${x}, ${d})`).toBe(`-${oracleFormatBaseUnits(x, d)}`);
        }
      }
    }
  });

  it('formatting zero: oracle prints 0; production prints 0 or refuses zero', () => {
    for (const d of DECIMALS) {
      expect(oracleFormatBaseUnits(0n, d)).toBe('0');
      for (const f of FORMATTERS) {
        const r = tryCall(() => f.run(0n, d));
        if (r.ok) expect(normalizeFixed(r.value), `${f.name} d=${d}`).toBe('0');
      }
    }
  });
});
