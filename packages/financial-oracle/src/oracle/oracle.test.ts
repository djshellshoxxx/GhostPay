// Self-tests of the oracle against brute force and hand-derived spec vectors (no production code).
import { describe, expect, it } from 'vitest';
import { ConservationLedger, expectedInvoiceGross, expectedInvoiceNet, settlementStatus } from './ledger.js';
import { MAX_DECIMALS, oracleFormatBaseUnits, oracleParseDecimal } from './decimal.js';
import { add, ceil, cmp, div, floor, gcd, int, isInteger, max, min, mul, rat, round, sub } from './rational.js';
import {
  ORACLE_FIRST_FEE_GROSS,
  ORACLE_MAX_GROSS,
  ORACLE_MAX_NET,
  expectRouterPayment,
  oracleGrossForNet,
  oracleRouterFee,
  routerProductOverflows,
} from './router.js';
import { SPEC, UINT256_MAX } from './spec.js';
import { expectBuffer, expectSponsorFee, expectSweep, sponsorQuoteAcceptable } from './sweep.js';

const net = (g: bigint): bigint => g - oracleRouterFee(g);

describe('rational', () => {
  it('reduces, normalizes sign and rejects zero denominators', () => {
    expect(rat(6n, -4n)).toEqual({ n: -3n, d: 2n });
    expect(rat(0n, 5n)).toEqual({ n: 0n, d: 1n });
    expect(() => rat(1n, 0n)).toThrow(RangeError);
    expect(() => rat(1 as unknown as bigint)).toThrow(RangeError);
    expect(gcd(0n, 0n)).toBe(0n);
    expect(gcd(-12n, 18n)).toBe(6n);
  });
  it('floors and ceils toward the correct infinity, including negatives', () => {
    expect([floor(rat(7n, 2n)), ceil(rat(7n, 2n))]).toEqual([3n, 4n]);
    expect([floor(rat(-7n, 2n)), ceil(rat(-7n, 2n))]).toEqual([-4n, -3n]);
    expect([floor(int(5n)), ceil(int(-5n))]).toEqual([5n, -5n]);
    expect([round(rat(1n, 3n), 'floor'), round(rat(1n, 3n), 'ceil')]).toEqual([0n, 1n]);
  });
  it('implements field operations exactly', () => {
    const a = rat(1n, 3n);
    const b = rat(1n, 6n);
    expect(add(a, b)).toEqual(rat(1n, 2n));
    expect(sub(a, b)).toEqual(rat(1n, 6n));
    expect(mul(a, b)).toEqual(rat(1n, 18n));
    expect(div(a, b)).toEqual(int(2n));
    expect(() => div(a, int(0n))).toThrow(RangeError);
    expect([cmp(a, b), cmp(b, a), cmp(a, rat(2n, 6n))]).toEqual([1, -1, 0]);
    expect([max(a, b), min(a, b)]).toEqual([a, b]);
    expect([isInteger(int(3n)), isInteger(a)]).toEqual([true, false]);
  });
});

describe('router fee oracle (F-PAY)', () => {
  it('matches the spec dust vectors 399 / 400 and the 25 bps rate', () => {
    expect(SPEC.routerFeeRate).toEqual(rat(1n, 400n));
    expect(ORACLE_FIRST_FEE_GROSS).toBe(SPEC.dustThreshold);
    const v: Array<[bigint, bigint]> = [[1n, 0n], [399n, 0n], [400n, 1n], [799n, 1n], [800n, 2n], [10_000n, 25n], [10n ** 18n, 25n * 10n ** 14n]];
    for (const [g, f] of v) expect(oracleRouterFee(g)).toBe(f);
  });
  it('equals floor(gross / 400) by brute force and never exceeds 25 bps', () => {
    for (let g = 0n; g <= 50_000n; g += 1n) {
      const f = oracleRouterFee(g);
      expect(f).toBe(g / 400n);
      expect(f * 10_000n <= g * 25n).toBe(true);
      expect((f + 1n) * 10_000n > g * 25n).toBe(true);
    }
  });
  it('places the overflow boundary exactly at floor(UINT256_MAX / 25)', () => {
    expect(ORACLE_MAX_GROSS * 25n <= UINT256_MAX).toBe(true);
    expect((ORACLE_MAX_GROSS + 1n) * 25n > UINT256_MAX).toBe(true);
    expect(routerProductOverflows(ORACLE_MAX_GROSS)).toBe(false);
    expect(routerProductOverflows(ORACLE_MAX_GROSS + 1n)).toBe(true);
  });
  it('returns full value movements and conserves gross', () => {
    const o = expectRouterPayment({ gross: 10_000n, minNet: 9_975n, metadataNet: 9_975n });
    expect(o).toEqual({ kind: 'success', fee: 25n, net: 9_975n, payerDebit: 10_000n, stealthCredit: 9_975n, feeRecipientCredit: 25n, feeEvent: 25n, bufferToStealth: 0n });
    const dust = expectRouterPayment({ gross: 399n, minNet: 399n, metadataNet: 399n });
    expect(dust.kind === 'success' && dust.feeEvent === null && dust.fee === 0n).toBe(true);
    const buf = expectRouterPayment({ gross: 400n, minNet: 1n, metadataNet: 399n, buffer: { value: 7n, maxBufferWei: 7n } });
    expect(buf.kind === 'success' && buf.bufferToStealth === 7n && buf.payerDebit === 400n).toBe(true);
  });
  it('reports every violated value rule', () => {
    const v = (x: Parameters<typeof expectRouterPayment>[0]): unknown => {
      const o = expectRouterPayment(x);
      return o.kind === 'revert' ? [...o.violations].sort() : o.kind;
    };
    expect(v({ gross: 0n, minNet: 0n, metadataNet: 0n })).toEqual(['ZeroAmount']);
    expect(v({ gross: 400n, minNet: 400n, metadataNet: 399n })).toEqual(['SlippageExceeded']);
    expect(v({ gross: 400n, minNet: 0n, metadataNet: 400n })).toEqual(['InvalidMetadata']);
    expect(v({ gross: ORACLE_MAX_GROSS + 1n, minNet: 0n, metadataNet: 0n })).toEqual(['ArithmeticOverflow']);
    expect(v({ gross: 400n, minNet: 0n, metadataNet: 399n, payerBalance: 399n, allowance: 1n })).toEqual(['InsufficientAllowance', 'InsufficientBalance']);
    expect(v({ gross: 400n, minNet: 0n, metadataNet: 399n, buffer: { value: 0n, maxBufferWei: 1n } })).toEqual(['BufferRequired']);
    expect(v({ gross: 400n, minNet: 0n, metadataNet: 399n, buffer: { value: 2n, maxBufferWei: 1n } })).toEqual(['BufferTooLarge']);
    expect(v({ gross: UINT256_MAX + 1n, minNet: 0n, metadataNet: 0n })).toBe('invalid');
    expect(v({ gross: 1n, minNet: -1n, metadataNet: 1n })).toBe('invalid');
  });
});

describe('gross-for-net oracle', () => {
  it('equals the brute-force minimal gross and delivers exactly the requested net', () => {
    let g = 1n;
    for (let n = 1n; n <= 40_000n; n += 1n) {
      while (net(g) < n) g += 1n; // net() is non-decreasing, so a single forward scan finds each minimum
      const o = oracleGrossForNet(n);
      expect(o).toEqual({ kind: 'ok', gross: g });
      expect(net(g)).toBe(n);
      expect(g === 1n || net(g - 1n) < n).toBe(true);
    }
  });
  it('is exact at the representable boundary and classifies the first unrepresentable net', () => {
    const top = oracleGrossForNet(ORACLE_MAX_NET);
    expect(top.kind).toBe('ok');
    if (top.kind === 'ok') {
      expect(top.gross <= ORACLE_MAX_GROSS).toBe(true);
      expect(net(top.gross)).toBe(ORACLE_MAX_NET);
    }
    expect(oracleGrossForNet(ORACLE_MAX_NET + 1n).kind).toBe('unrepresentable');
    expect(oracleGrossForNet(0n).kind).toBe('invalid');
    expect(oracleGrossForNet(UINT256_MAX + 1n).kind).toBe('invalid');
  });
});

describe('sweep, sponsor and buffer oracles', () => {
  it('sweep conserves the owner debit and requires amount > fee', () => {
    expect(expectSweep({ amount: 100n, fee: 3n, ownerBalance: 100n, allowance: 100n, permitValue: 100n })).toEqual({ kind: 'success', ownerDebit: 100n, destinationCredit: 97n, feeToCredit: 3n });
    const bad = expectSweep({ amount: 5n, fee: 5n, ownerBalance: 4n, allowance: 4n, permitValue: 4n });
    expect(bad.kind === 'revert' && [...bad.violations].sort()).toEqual(['FeeNotBelowAmount', 'InsufficientAllowance', 'InsufficientBalance', 'PermitBelowAmount']);
    expect(expectSweep({ amount: -1n, fee: 0n }).kind).toBe('invalid');
  });
  it('sponsor fee interval follows max(1.10 x gas, 50 bps) clamped by the floor 300 bps cap', () => {
    const r = expectSponsorFee(10_000n, 10n);
    expect(r.kind === 'ok' && [r.value.lo, r.value.hi, r.value.cap, r.value.capBinds]).toEqual([50n, 50n, 300n, false]);
    const g = expectSponsorFee(10_000n, 101n); // 111.1 exact
    expect(g.kind === 'ok' && [g.value.lo, g.value.hi]).toEqual([111n, 112n]);
    const c = expectSponsorFee(10_000n, 1_000n);
    expect(c.kind === 'ok' && [c.value.lo, c.value.hi, c.value.capBinds]).toEqual([300n, 300n, true]);
    const tiny = expectSponsorFee(1n, 0n);
    expect(tiny.kind === 'ok' && [tiny.value.lo, tiny.value.hi]).toEqual([0n, 0n]);
    expect(expectSponsorFee(0n, 0n).kind).toBe('invalid');
    expect(expectSponsorFee(1n, -1n).kind).toBe('invalid');
    expect([sponsorQuoteAcceptable(10_000n, 300n), sponsorQuoteAcceptable(10_000n, 301n), sponsorQuoteAcceptable(1n, 1n), sponsorQuoteAcceptable(-1n, 0n)]).toEqual([true, false, false, false]);
  });
  it('buffer rounds up and rejects zero or above-uint256 results', () => {
    expect(expectBuffer(21_000n, 3n, 2_000n)).toEqual({ kind: 'ok', bufferWei: 75_600n });
    expect(expectBuffer(1n, 1n, 1n)).toEqual({ kind: 'ok', bufferWei: 2n });
    expect(expectBuffer(0n, 1n, 0n).kind).toBe('invalid');
    expect(expectBuffer(UINT256_MAX, 2n, 0n).kind).toBe('unrepresentable');
    expect(expectBuffer(-1n, 1n, 0n).kind).toBe('invalid');
  });
});

describe('decimal oracle', () => {
  it('parses exactly and classifies precision, range and grammar', () => {
    expect(oracleParseDecimal('1.5', 6)).toEqual({ kind: 'ok', baseUnits: 1_500_000n });
    expect(oracleParseDecimal('0.000001', 6)).toEqual({ kind: 'ok', baseUnits: 1n });
    expect(oracleParseDecimal('1.50', 1)).toEqual({ kind: 'ok', baseUnits: 15n });
    expect(oracleParseDecimal('0.0000001', 6).kind).toBe('unrepresentable');
    expect(oracleParseDecimal(UINT256_MAX.toString(), 0)).toEqual({ kind: 'ok', baseUnits: UINT256_MAX });
    expect(oracleParseDecimal((UINT256_MAX + 1n).toString(), 0).kind).toBe('unrepresentable');
    for (const bad of ['', '01', '-1', '+1', '1.', '.5', '1e3', ' 1', '1,5', '0x10', 'NaN']) expect(oracleParseDecimal(bad, 6).kind).toBe('invalid');
    // texts over the 200-character domain cap are 'unsupported', not 'invalid' (audit C02; decimal.cap.test.ts)
    expect(oracleParseDecimal('1'.repeat(201), 6).kind).toBe('unsupported');
    expect(oracleParseDecimal('0.0', 6).kind).toBe('invalid');
    expect(oracleParseDecimal('1', MAX_DECIMALS + 1).kind).toBe('unsupported');
    expect(oracleParseDecimal('1', 1.5).kind).toBe('unsupported');
  });
  it('round-trips format -> parse without changing value', () => {
    for (const [x, d] of [[1n, 0], [1n, 18], [1_500_000n, 6], [10n ** 30n + 7n, 18], [UINT256_MAX, 77]] as Array<[bigint, number]>) {
      expect(oracleParseDecimal(oracleFormatBaseUnits(x, d), d)).toEqual({ kind: 'ok', baseUnits: x });
    }
    expect(oracleFormatBaseUnits(1_500_000n, 6)).toBe('1.5');
    expect(() => oracleFormatBaseUnits(-1n, 6)).toThrow(RangeError);
  });
});

describe('settlement and conservation ledger', () => {
  it('derives invoice net and gross from the fee policy', () => {
    expect([expectedInvoiceNet(1_000n, 'payer_pays'), expectedInvoiceGross(1_000n, 'payer_pays')]).toEqual([1_000n, 1_002n]);
    expect([expectedInvoiceNet(1_000n, 'seller_pays'), expectedInvoiceGross(1_000n, 'seller_pays')]).toEqual([998n, 1_000n]);
    expect([expectedInvoiceNet(0n, 'payer_pays'), expectedInvoiceGross(0n, 'seller_pays')]).toEqual([null, null]);
    expect([expectedInvoiceNet(ORACLE_MAX_NET + 1n, 'payer_pays'), expectedInvoiceGross(ORACLE_MAX_NET + 1n, 'payer_pays')]).toEqual([null, null]);
    expect([expectedInvoiceNet(ORACLE_MAX_GROSS + 1n, 'seller_pays'), expectedInvoiceGross(ORACLE_MAX_GROSS + 1n, 'seller_pays')]).toEqual([null, null]);
    expect([settlementStatus(0n, 5n), settlementStatus(4n, 5n), settlementStatus(5n, 5n), settlementStatus(6n, 5n)]).toEqual(['unpaid', 'partial', 'paid', 'overpaid']);
  });
  it('conserves value, ignores duplicate credits and is all-or-nothing on reverts', () => {
    const l = new ConservationLedger({ payer: 2_000n, stealth: 0n, fee: 0n, dest: 0n, relayer: 0n });
    expect(() => new ConservationLedger({ x: -1n })).toThrow(RangeError);
    expect(l.openInvoice('i', 1_000n, 'payer_pays')).toBe(true);
    expect(l.openInvoice('i', 1_000n, 'payer_pays')).toBe(false);
    expect(l.openInvoice('z', 0n, 'payer_pays')).toBe(false);
    expect(l.routerPay({ payer: 'payer', stealth: 'stealth', feeRecipient: 'fee', gross: 501n, minNet: 0n })).toBe(true);
    expect(l.credit('i', 'tx1:0', 500n)).toBe(true);
    expect(l.credit('i', 'tx1:0', 500n)).toBe(false);
    expect([l.credit('nope', 'k', 1n), l.credit('i', 'k', 0n)]).toEqual([false, false]);
    expect([l.status('i'), l.received('i'), l.status('nope'), l.received('nope')]).toEqual(['partial', 500n, null, null]);
    expect(l.routerPay({ payer: 'payer', stealth: 'stealth', feeRecipient: 'fee', gross: 5_000n, minNet: 0n })).toBe(false);
    expect(l.routerPay({ payer: 'payer', stealth: 'stealth', feeRecipient: 'fee', gross: 501n, minNet: 0n, allowance: 1n })).toBe(false);
    expect(l.sweep({ owner: 'stealth', destination: 'dest', feeTo: 'relayer', amount: 500n, fee: 500n })).toBe(false);
    expect(l.sweep({ owner: 'stealth', destination: 'dest', feeTo: 'relayer', amount: 500n, fee: 3n })).toBe(true);
    expect(l.reverted).toBe(3);
    expect([l.balance('payer'), l.balance('fee'), l.balance('stealth'), l.balance('dest'), l.balance('relayer')]).toEqual([1_499n, 1n, 0n, 497n, 3n]);
    l.assertInvariants();
    (l as unknown as { balances: Map<string, bigint> }).balances.set('dest', 0n);
    expect(() => l.assertInvariants()).toThrow(/conservation/);
    (l as unknown as { balances: Map<string, bigint> }).balances.set('dest', -1n);
    expect(() => l.assertInvariants()).toThrow(/negative/);
  });
  it('credits one on-chain payment key at most once across ALL invoices (L-2), not once per invoice', () => {
    const l = new ConservationLedger({});
    expect([l.openInvoice('inv1', 1_000n, 'payer_pays'), l.openInvoice('inv2', 1_000n, 'payer_pays')]).toEqual([true, true]);
    expect(l.credit('inv1', '0xabc:0', 1_000n)).toBe(true);
    // the same transaction hash + log position offered to a second invoice must be refused
    expect(l.credit('inv2', '0xabc:0', 1_000n)).toBe(false);
    expect([l.status('inv1'), l.received('inv1'), l.status('inv2'), l.received('inv2')]).toEqual(['paid', 1_000n, 'unpaid', 0n]);
    // a refused offer (unknown invoice or non-positive amount) does not consume the key
    expect([l.credit('nope', '0xdef:0', 1n), l.credit('inv2', '0xdef:0', 0n), l.credit('inv2', '0xdef:0', 999n)]).toEqual([false, false, true]);
    expect([l.credit('inv1', '0xdef:0', 1n), l.status('inv2'), l.received('inv2')]).toEqual([false, 'partial', 999n]);
  });
});
