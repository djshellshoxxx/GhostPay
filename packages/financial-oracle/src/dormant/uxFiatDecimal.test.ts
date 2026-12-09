// STOPPED F13 LIBRARY VERIFICATION (read-only). @ghostpay/ux-fiat is preserved, archived F13 code (docs/ai/STOP_WORK_20261125.md F13;
// REQUIREMENTS PARSE-UXFIAT-01 status 'stopped'); no app imports it. These tests only read its current behaviour against the exact
// oracle. They do NOT activate, repair or accept the feature, and they are NOT part of beta acceptance: the beta decimal suites
// (src/fuzz/decimal.fuzz.test.ts, src/differential/decimal.differential.test.ts) exclude ux-fiat entirely.
// Contents: exact-value comparison vs the oracle, the FIN-F06 pin (accepts above uint256 with the exact value; flips when fixed),
// own-error checks, a seeded campaign 'DORMANT-uxfiat-decimal' (full budget 20,000) and the explicit rounding-mode campaign.
import { formatUnits as fiatFormat, parseUnits as fiatParse, type RoundingMode } from '@ghostpay/ux-fiat';
import fc from 'fast-check';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { oracleFormatBaseUnits, oracleParseDecimal } from '../oracle/decimal.js';
import { cmp, floor, int, isInteger, mul, rat, sub, type Rational } from '../oracle/rational.js';
import { UINT256_MAX } from '../oracle/spec.js';
import { campaign } from '../fuzz/campaign.testutil.js';

const tally = new Map<string, number>();
const bump = (k: string): void => void tally.set(k, (tally.get(k) ?? 0) + 1);
afterAll(() => {
  const summary = Object.fromEntries([...tally.entries()].sort());
  const dir = process.env['FIN_ORACLE_EVIDENCE_DIR'];
  if (dir !== undefined && dir !== '') {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'dormant-uxfiat-classification.jsonl'), `${JSON.stringify(summary)}\n`);
  }
  console.log(`dormant ux-fiat classification tally: ${JSON.stringify(summary)}`);
});

/** ux-fiat limits (packages/ux-fiat/src/decimal.ts): 78 whole digits, decimals 0..36, extra fractional digits refused, |value| < 10^78. */
const MAX_DECIMALS = 36;
const WHOLE_CAP = 78;

type Parsed = { readonly ok: true; readonly v: bigint } | { readonly ok: false; readonly thrown?: string };
function parse(text: string, d: number): Parsed {
  try {
    const r = fiatParse(text, d);
    return r.ok ? { ok: true, v: r.value } : { ok: false };
  } catch (e) {
    return { ok: false, thrown: e instanceof Error ? e.name : `non-error:${typeof e}` };
  }
}
function format(x: bigint, d: number): { readonly out: string | undefined; readonly thrown?: string } {
  try {
    const r = fiatFormat(x, d);
    return { out: r.ok ? r.value : undefined };
  } catch (e) {
    return { out: undefined, thrown: e instanceof Error ? e.name : `non-error:${typeof e}` };
  }
}

/** Exact value of `text * 10^decimals` from the digits (oracle rational helpers; grammar: plain unsigned decimal). */
function scaledValue(text: string, decimals: number): Rational {
  const [w = '0', f = ''] = text.split('.');
  return mul(rat(BigInt(w + f), 10n ** BigInt(f.length)), rat(10n ** BigInt(decimals)));
}

type Tag = 'match' | 'match-reject' | 'wrong-value' | 'over-strict' | 'policy:accepts-zero' | 'policy:outside-oracle-domain' | `policy:${string}` | 'discrepancy:FIN-F06-accepts-above-uint256';

/** Exact integer value of `text * 10^d` for a plain unsigned decimal text, or undefined (bad grammar or not an integer). Bigint only. */
function exactScaled(text: string, d: number): bigint | undefined {
  const m = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(text);
  if (m === null) return undefined;
  const frac = m[2] ?? '';
  const num = BigInt(`${m[1] ?? '0'}${frac}`) * 10n ** BigInt(d);
  const den = 10n ** BigInt(frac.length);
  return num % den === 0n ? num / den : undefined;
}

/** Classifies one ux-fiat parse against the oracle. `wrong-value` and `over-strict` are the failing classes. */
function classify(text: string, d: number, p: Parsed): Tag {
  const o = oracleParseDecimal(text, d);
  if (o.kind === 'unsupported') {
    // Outside the oracle's length/decimals domain. A refusal is counted, never compared. An ACCEPTED value is still checked
    // against the independent bigint value of the text, so an out-of-domain text can never hide a wrong value.
    if (!p.ok) return 'policy:outside-oracle-domain';
    const exact = exactScaled(text, d);
    if (exact === undefined || exact !== p.v) return 'wrong-value';
    if (exact > UINT256_MAX) return 'discrepancy:FIN-F06-accepts-above-uint256';
    if (exact === 0n) return 'policy:accepts-zero';
    return 'policy:outside-oracle-domain';
  }
  if (p.ok) {
    if (o.kind === 'ok') return p.v === o.baseUnits ? 'match' : 'wrong-value';
    if (o.kind === 'invalid' && o.reason === 'zero amount' && p.v === 0n) return 'policy:accepts-zero';
    if (o.kind === 'unrepresentable' && o.reason === 'above uint256') {
      const exact = scaledValue(text, d);
      return p.v > UINT256_MAX && isInteger(exact) && p.v === floor(exact) ? 'discrepancy:FIN-F06-accepts-above-uint256' : 'wrong-value';
    }
    return 'wrong-value';
  }
  if (o.kind !== 'ok') return 'match-reject';
  const [w = '', f = ''] = text.split('.');
  if (d > MAX_DECIMALS) return 'policy:decimals-unsupported';
  if (w.length > WHOLE_CAP) return 'policy:digit-cap';
  if (f.length > d && /^0+$/.test(f.slice(d))) return 'policy:rejects-trailing-zero';
  return 'over-strict';
}
const OK_TAG = /^(match|match-reject|policy:(accepts-zero|outside-oracle-domain|decimals-unsupported|digit-cap|rejects-trailing-zero)|discrepancy:FIN-F06-accepts-above-uint256)$/;

function check(text: string, d: number): Tag {
  const p = parse(text, d);
  const tag = classify(text, d, p);
  bump(`parse ${tag}`);
  expect(tag, `ux-fiat.parseUnits(${JSON.stringify(text.slice(0, 80))}, ${d}) = ${p.ok ? p.v : 'reject'}; oracle ${oracleParseDecimal(text, d).kind}`).toMatch(OK_TAG);
  expect(p.ok ? undefined : p.thrown, 'ux-fiat.parseUnits must return a result object, never throw').toBeUndefined();
  return tag;
}

const digitStr = (min: number, max: number): fc.Arbitrary<string> => fc.string({ unit: fc.constantFrom(...'0123456789'.split('')), minLength: min, maxLength: max });

const DECIMALS = [0, 1, 2, 6, 8, 18, 36];
const VECTORS: string[] = [
  '0', '1', '0.1', '0.0', '00', '01', '1.', '.5', '', ' 1', '1 ', '+1', '-1', '1e3', '1,000', '１２３', '1.0', '1.50', '1.500000', '0.000001', '0.0000001',
  '0.' + '0'.repeat(36) + '1', '1' + '0'.repeat(77), '1' + '0'.repeat(78), '9'.repeat(78), '9'.repeat(79), '1'.repeat(200), '1'.repeat(201), '1'.repeat(5000), '0.' + '1'.repeat(300),
];
for (const x of [UINT256_MAX - 1n, UINT256_MAX, UINT256_MAX + 1n, 10n ** 77n, 10n ** 78n - 1n, 10n ** 78n]) for (const d of DECIMALS) VECTORS.push(oracleFormatBaseUnits(x, d));

describe('stopped F13 ux-fiat.parseUnits / formatUnits vs the exact oracle (read-only, not beta acceptance)', () => {
  it('equals the oracle value on every vector, or is a documented refusal; own-error: it never throws', () => {
    const seen = new Set<Tag>();
    let compared = 0;
    for (const text of VECTORS) {
      for (const d of [...DECIMALS, 37, 77]) {
        const tag = check(text, d);
        seen.add(tag);
        if (tag === 'match') compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(50);
    expect(seen.has('policy:outside-oracle-domain'), 'over-200-character texts must be counted as outside the oracle domain').toBe(true);
    expect(seen.has('over-strict')).toBe(false);
    expect(seen.has('wrong-value')).toBe(false);
  });

  // FIN-F06 (owner-routed, known gap, pinned at its CURRENT behaviour so this test flips when it is fixed): ux-fiat.parseUnits accepts
  // text whose exact value is above 2^256-1 (a range violation, not a wrong value). Stopped F13 code (STOP_WORK F13, PARSE-UXFIAT-01
  // 'stopped'); no app imports it, so the value cannot reach a payment. The beta parsers all refuse these texts (decimal.differential.test.ts).
  it('FIN-F06: accepts text above 2^256-1 with the exact value (pinned; flips when fixed)', () => {
    const cases: readonly { readonly text: string; readonly d: number }[] = [
      { text: '9'.repeat(78), d: 0 },
      { text: (UINT256_MAX + 1n).toString(), d: 0 },
      { text: `${'9'.repeat(76)}.99`, d: 2 },
    ];
    for (const { text, d } of cases) {
      expect(oracleParseDecimal(text, d), text).toEqual({ kind: 'unrepresentable', reason: 'above uint256' });
      const exact = scaledValue(text, d);
      expect(isInteger(exact)).toBe(true);
      const r = parse(text, d);
      expect(r, `FIN-F06 ${text} d=${d}`).toEqual({ ok: true, v: floor(exact) });
      expect(floor(exact) > UINT256_MAX).toBe(true);
      expect(classify(text, d, r)).toBe('discrepancy:FIN-F06-accepts-above-uint256');
    }
    // a different value from the exact one is a wrong value, never the F06 discrepancy
    expect(classify('9'.repeat(78), 0, { ok: true, v: BigInt('9'.repeat(78)) + 1n })).toBe('wrong-value');
  });

  it('zero: returns 0n for "0" (oracle: invalid zero amount); classified as accepts-zero, not a wrong value', () => {
    expect(oracleParseDecimal('0', 6)).toEqual({ kind: 'invalid', reason: 'zero amount' });
    expect(parse('0', 6)).toEqual({ ok: true, v: 0n });
    expect(classify('0', 6, { ok: true, v: 0n })).toBe('policy:accepts-zero');
  });

  it('outside the oracle domain (length > 200 or decimals > 77): refusals are counted, accepted values are still value-checked', () => {
    const text = `1.${'0'.repeat(199)}`;
    expect(oracleParseDecimal(text, 0).kind).toBe('unsupported');
    expect(parse(text, 0)).toEqual({ ok: false }); // ux-fiat refuses the extra fractional digits
    expect(classify(text, 0, parse(text, 0))).toBe('policy:outside-oracle-domain');
    expect(classify(text, 0, { ok: false })).toBe('policy:outside-oracle-domain');
    expect(classify(text, 0, { ok: true, v: 1n }), 'accepted with the exact value').toBe('policy:outside-oracle-domain');
    expect(classify(text, 0, { ok: true, v: 12345n }), 'accepted with a different value is never hidden by the domain cap').toBe('wrong-value');
    expect(classify(`0.${'1'.repeat(300)}`, 6, { ok: true, v: 111111n }), 'non-integer exact value accepted').toBe('wrong-value');
    expect(classify(`${'1'.repeat(201)}x`, 0, { ok: true, v: 1n }), 'bad grammar accepted').toBe('wrong-value');
    // decimals above the oracle's 77: ux-fiat refuses (bad-decimals); an accepted value is checked against the exact one
    expect(oracleParseDecimal('1', 78).kind).toBe('unsupported');
    expect(parse('1', 78)).toEqual({ ok: false });
    expect(classify('1', 78, parse('1', 78))).toBe('policy:outside-oracle-domain');
    expect(classify('1', 78, { ok: true, v: 10n ** 78n })).toBe('discrepancy:FIN-F06-accepts-above-uint256');
    expect(classify('1', 78, { ok: true, v: 10n ** 78n - 1n })).toBe('wrong-value');
    expect(classify('0', 78, { ok: true, v: 0n })).toBe('policy:accepts-zero');
    expect(classify(`${'0'.repeat(1)}.${'0'.repeat(250)}1`, 300, { ok: true, v: 10n ** 49n })).toBe('policy:outside-oracle-domain');
  });

  it('formatUnits equals the oracle text inside its caps (|x| < 10^78, decimals 0..36) and refuses outside them, never throwing', () => {
    let exact = 0;
    for (const x of [0n, 1n, 9n, 10n, 123456789n, 10n ** 18n, 2n ** 128n, UINT256_MAX, 10n ** 77n, 10n ** 78n - 1n, 10n ** 78n]) {
      for (const d of [...DECIMALS, 37, 77]) {
        const r = format(x, d);
        expect(r.thrown, `formatUnits(${x}, ${d}) threw`).toBeUndefined();
        const inCaps = x < 10n ** 78n && d <= MAX_DECIMALS;
        if (r.out === undefined) expect(inCaps, `formatUnits(${x}, ${d}) refused an in-cap value`).toBe(false);
        else {
          expect(inCaps).toBe(true);
          expect(r.out, `formatUnits(${x}, ${d})`).toBe(oracleFormatBaseUnits(x, d));
          exact += 1;
        }
      }
    }
    expect(exact).toBeGreaterThan(50);
  });

  it(`${'DORMANT-uxfiat-decimal'}: seeded campaign (20,000 full budget) agrees with the oracle on boundary-biased and malformed text`, () => {
    const dArb = fc.oneof({ arbitrary: fc.constantFrom(0, 2, 6, 8, 18), weight: 5 }, { arbitrary: fc.integer({ min: 0, max: 36 }), weight: 4 }, { arbitrary: fc.integer({ min: 37, max: 77 }), weight: 1 });
    const xArb = fc.oneof(
      fc.bigInt({ min: 0n, max: 2_000n }),
      fc.bigInt({ min: 0n, max: UINT256_MAX }),
      fc.bigInt({ min: UINT256_MAX - 5n, max: UINT256_MAX + 5n }),
      fc.tuple(fc.integer({ min: 0, max: 80 }), fc.bigInt({ min: -2n, max: 2n })).map(([e, k]) => (10n ** BigInt(e) + k < 0n ? 0n : 10n ** BigInt(e) + k)),
    );
    const mutate = [(s: string) => s, (s: string) => `${s}0`, (s: string) => `0${s}`, (s: string) => ` ${s}`, (s: string) => `${s}.`, (s: string) => `-${s}`, (s: string) => `${s}e1`, (s: string) => s.replace('.', ','), (s: string) => `${s}${'0'.repeat(150)}`, (s: string) => `${'0'.repeat(190)}${s}`];
    let matches = 0;
    let beyondUint256 = 0;
    const rec = campaign('DORMANT-uxfiat-decimal', 126, 20_000, fc.tuple(dArb, xArb, fc.integer({ min: 0, max: mutate.length - 1 })), ([d, x, i]) => {
      const text = (mutate[i] ?? ((s: string) => s))(oracleFormatBaseUnits(x, d));
      const tag = check(text, d);
      if (tag === 'match') matches += 1;
      if (tag === 'discrepancy:FIN-F06-accepts-above-uint256') beyondUint256 += 1;
      // D-2 round trip of the production formatter, when in caps
      if (d <= MAX_DECIMALS && x < 10n ** 78n) {
        const f = format(x, d);
        expect(f.thrown).toBeUndefined();
        expect(f.out, `formatUnits(${x}, ${d})`).toBe(oracleFormatBaseUnits(x, d));
      }
    });
    bump(`campaign-matches ${matches}`);
    expect(matches, 'no exact match was observed').toBeGreaterThan(rec.numRuns * 0.05);
    expect(beyondUint256, 'the FIN-F06 range was never reached').toBeGreaterThan(0);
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

describe('stopped F13 ux-fiat explicit rounding modes (30,000 full budget)', () => {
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
    const rec = campaign('DORMANT-uxfiat-rounding', 125, 30_000, fc.tuple(textArb, fc.constantFrom(...MODES)), ([{ text, d }, mode]) => {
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
