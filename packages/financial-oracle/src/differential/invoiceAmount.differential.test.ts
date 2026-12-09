// D-3 (requirement AMT-01-TOKEN-AMOUNT): invoice-schema `validateInvoice` accepts a fixed_token `amountPolicy.tokenAmount`
// iff it is the canonical base-unit integer text of a value in [1, 2^256-1]. Oracle side: the exact decimal grammar with 0
// decimals and no fraction part (`oracleParseDecimal(text, 0)` is `ok`). Production side: the real validator on an otherwise
// valid invoice. Accepted texts must keep the exact value; refusals must be the schema's own error, never a crash.
import { SchemaError, validateInvoice } from '@ghostpay/invoice-schema';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { oracleParseDecimal } from '../oracle/decimal.js';
import { UINT256_MAX } from '../oracle/spec.js';
import { campaign } from '../fuzz/campaign.testutil.js';
import { invoiceFor, USDC_SEPOLIA } from './crossfeature.testutil.js';

/** Oracle D-3: canonical positive base-unit integer text, value <= 2^256-1. */
function oracleAccepts(text: string): bigint | undefined {
  if (!/^[0-9]+$/.test(text)) return undefined; // base units: digits only, no fraction part, sign, space or exponent
  const o = oracleParseDecimal(text, 0);
  return o.kind === 'ok' ? o.baseUnits : undefined;
}

const BASE: Record<string, unknown> = JSON.parse(JSON.stringify(invoiceFor(1n, 'seller_pays', USDC_SEPOLIA))) as Record<string, unknown>;

type Outcome = { readonly accepted: true; readonly text: string } | { readonly accepted: false; readonly error: string };
function production(text: string): Outcome {
  const inv = structuredClone(BASE);
  (inv['amountPolicy'] as Record<string, unknown>)['tokenAmount'] = text;
  try {
    const out = validateInvoice(inv);
    const ap = out.amountPolicy;
    return { accepted: true, text: ap.mode === 'fixed_token' ? ap.tokenAmount : '<no tokenAmount>' };
  } catch (e) {
    return { accepted: false, error: e instanceof SchemaError ? 'SchemaError' : e instanceof Error ? `${e.name}: ${e.message}` : typeof e };
  }
}

const counts = { accepted: 0, refused: 0, aboveU: 0, atU: 0 };
function check(text: string): void {
  const want = oracleAccepts(text);
  const got = production(text);
  if (want !== undefined) {
    expect(got, `oracle accepts ${JSON.stringify(text.slice(0, 90))}`).toEqual({ accepted: true, text });
    expect(BigInt(got.accepted ? got.text : '-1')).toBe(want);
    counts.accepted += 1;
    if (want === UINT256_MAX) counts.atU += 1;
  } else {
    expect(got, `oracle refuses ${JSON.stringify(text.slice(0, 90))}`).toEqual({ accepted: false, error: 'SchemaError' });
    counts.refused += 1;
    if (/^[1-9][0-9]*$/.test(text) && BigInt(text) > UINT256_MAX) counts.aboveU += 1;
  }
}

const U = UINT256_MAX;
const VECTORS: readonly string[] = [
  '1', '9', '10', '400', '399', '1000000', '0', '00', '01', '001', '-1', '+1', '1.0', '1.', '.1', '1e3', '1E3', ' 1', '1 ', '1_000',
  '0x10', '١', '１', '', 'NaN', 'Infinity', '9'.repeat(77), '1' + '0'.repeat(77), '9'.repeat(78), '9'.repeat(79), '1' + '0'.repeat(78),
  (U - 1n).toString(), U.toString(), (U + 1n).toString(), (U + 2n).toString(), `0${U.toString()}`, (2n ** 255n).toString(),
];

describe('D-3 invoice fixed_token tokenAmount: invoice-schema validateInvoice vs the oracle (AMT-01-TOKEN-AMOUNT)', () => {
  it('accepts exactly the oracle-valid texts at every boundary vector, keeps the exact value, refuses with its own error', () => {
    for (const t of VECTORS) check(t);
    expect(counts.atU, '2^256-1 must be accepted').toBeGreaterThan(0);
    expect(counts.aboveU, '2^256 and above must be refused').toBeGreaterThan(0);
  });

  it('D3 campaign: the same rule on generated texts near the bounds and malformed forms', () => {
    const digits = (min: number, max: number): fc.Arbitrary<string> => fc.string({ unit: fc.constantFrom(...'0123456789'.split('')), minLength: min, maxLength: max });
    const arb = fc.oneof(
      { arbitrary: fc.bigInt({ min: 0n, max: 2n ** 257n }).map((x) => x.toString()), weight: 3 },
      { arbitrary: fc.bigInt({ min: U - 1000n, max: U + 1000n }).map((x) => x.toString()), weight: 3 },
      { arbitrary: fc.integer({ min: 0, max: 79 }).map((k) => (10n ** BigInt(k)).toString()), weight: 1 },
      { arbitrary: fc.integer({ min: 1, max: 79 }).map((k) => (10n ** BigInt(k) - 1n).toString()), weight: 1 },
      { arbitrary: digits(1, 80), weight: 3 },
      { arbitrary: fc.tuple(fc.constantFrom('', '0', '00', '-', '+', ' '), digits(1, 78), fc.constantFrom('', '.', '.0', 'e1', ' ', '\n')).map(([a, b, c]) => `${a}${b}${c}`), weight: 2 },
      { arbitrary: fc.string({ unit: fc.constantFrom(...'0123456789.,+-eE _xX'.split('')), maxLength: 30 }), weight: 1 },
    );
    const before = { ...counts };
    const rec = campaign('D3-invoice-token-amount', 150, 20_000, arb, check);
    expect(rec.ok).toBe(true);
    expect(counts.accepted - before.accepted, 'campaign accepted cases').toBeGreaterThan(0);
    expect(counts.refused - before.refused, 'campaign refused cases').toBeGreaterThan(0);
    expect(counts.aboveU - before.aboveU, 'campaign cases above 2^256-1').toBeGreaterThan(0);
  });
});
