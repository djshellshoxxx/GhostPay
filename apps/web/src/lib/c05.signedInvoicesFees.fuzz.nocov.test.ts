import {
  assertSponsorFeeAcceptable,
  calculateBuffer,
  ChainAdapterError,
  FEE_SCHEDULE,
  grossForNet,
  MAX_ROUTER_GROSS,
  routerFee,
  routerNet,
  routerSplit,
  sponsorFee,
} from '@ghostpay/chain-adapters';
import {
  canonicalize,
  checkExpiry,
  InvoiceError,
  parseStrictJson,
  SchemaError,
  validateInvoice,
  type Invoice,
} from '@ghostpay/invoice-schema';
import { parseInvoiceLink, PaymentUriError } from '@ghostpay/payment-uri';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fiatDecimals, formatFiat, formatUnits, parseUnits, taxFor } from './format';

const SEED = 2026120805;
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_ROUTER_NET = routerNet(MAX_ROUTER_GROSS);
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const BASE_INVOICE: Invoice = {
  v: 1,
  chainId: 11155111,
  schemeId: 1,
  metaAddress:
    'st:eth:0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f8179802c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
  nonce: '0123456789abcdef0123456789abcdef',
  fiat: { currency: 'USD', minorUnits: '100' },
  token: 'native',
  amountPolicy: { mode: 'fixed_token', tokenAmount: '1000' },
  quote: { source: 'seller:fixed', timestamp: 1_800_000_000, expiresAt: 1_800_000_600, maxSlippageBps: 50 },
  expiresAt: 1_800_003_600,
  lineItems: [],
  tax: { rateBps: 0, minorUnits: '0' },
  feePolicy: 'seller_pays',
  signer: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
};

describe('C05 seeded fuzz qualification (230,000 nocov cases)', () => {
  it('fees.ts (100,000 cases): routerFee/Net/Split, grossForNet exact inverse, bounds, buffer, sponsorFee', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: MAX_ROUTER_NET }),
        fc.bigInt({ min: 0n, max: 10n ** 18n }),
        fc.bigInt({ min: 0n, max: 100_000n }),
        (net, gasReimb, safetyBps) => {
          const gross = grossForNet(net);
          expect(gross).toBeLessThanOrEqual(MAX_ROUTER_GROSS);
          const split = routerSplit(gross);
          expect(split.gross).toBe(gross);
          expect(split.fee).toBe(routerFee(gross));
          expect(split.net).toBe(routerNet(gross));
          expect(split.fee + split.net).toBe(gross);
          expect(split.net).toBe(net);
          expect(gross === 1n || routerNet(gross - 1n) < net).toBe(true);

          const sp = sponsorFee(net, gasReimb);
          expect(sp.fee).toBeGreaterThanOrEqual(0n);
          expect(sp.fee).toBeLessThan(net);
          expect(sp.fee * FEE_SCHEDULE.BPS).toBeLessThanOrEqual(net * FEE_SCHEDULE.SPONSOR_CAP_BPS);
          expect(sp.fee + sp.net).toBe(net);
          assertSponsorFeeAcceptable(net, sp.fee);

          const gas = (net % 500_000n) + 1n;
          const feePerGas = (gasReimb % 10n ** 12n) + 1n;
          const buf = calculateBuffer({ estimatedSweepGas: gas, maxFeePerGas: feePerGas, safetyBps });
          expect(buf).toBeGreaterThanOrEqual(gas * feePerGas);
        },
      ),
      { seed: SEED, numRuns: 95_000 },
    );

    // 5,000 out-of-range overflow/zero rejection checks (total 100,000)
    fc.assert(
      fc.property(fc.bigInt({ min: MAX_ROUTER_NET + 1n, max: MAX_UINT256 }), (tooHigh) => {
        expect(() => grossForNet(tooHigh)).toThrow(ChainAdapterError);
      }),
      { seed: SEED + 1, numRuns: 5_000 },
    );
  });

  it('format.ts (100,000 cases): parseUnits/formatUnits roundtrip, zero rounding, formatFiat, taxFor', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 18 }),
        fc.bigInt({ min: 0n, max: 10n ** 28n - 1n }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.constantFrom('USD', 'EUR', 'JPY', 'KRW'),
        (decimals, amount, rateBps, currency) => {
          const formatted = formatUnits(amount, decimals);
          expect(parseUnits(formatted, decimals)).toBe(amount);
          const fiat = formatFiat(amount % 10n ** 12n, currency);
          expect(fiat.startsWith(`${currency} `)).toBe(true);
          expect(fiatDecimals(currency)).toBe(currency === 'JPY' || currency === 'KRW' ? 0 : 2);
          const tax = taxFor(amount % 10n ** 12n, rateBps);
          expect(tax).toBeGreaterThanOrEqual(0n);
          expect(tax).toBeLessThanOrEqual(amount % 10n ** 12n);
        },
      ),
      { seed: SEED + 2, numRuns: 80_000 },
    );

    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), fc.integer({ min: 0, max: 18 }), (raw, decimals) => {
        const parsed = parseUnits(raw, decimals);
        if (parsed !== undefined) {
          expect(parsed).toBeGreaterThanOrEqual(0n);
          const norm = formatUnits(parsed, decimals);
          expect(parseUnits(norm, decimals)).toBe(parsed);
        }
      }),
      { seed: SEED + 3, numRuns: 20_000 },
    );
  });

  it('invoice-schema (20,000 cases): validateInvoice, canonicalize, parseStrictJson, checkExpiry, zero-address/Symbol refusal', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: MAX_UINT256 }),
        fc.integer({ min: 0, max: 253_402_300_799 }),
        fc.integer({ min: 0, max: 253_402_300_799 }),
        fc.constantFrom<'seller_pays' | 'payer_pays'>('seller_pays', 'payer_pays'),
        (amount, nowSec, expSec, feePolicy) => {
          const candidate: Invoice = {
            ...BASE_INVOICE,
            amountPolicy: { mode: 'fixed_token', tokenAmount: amount.toString() },
            expiresAt: expSec,
            feePolicy,
          };
          const validated = validateInvoice(candidate);
          const canon = canonicalize(validated);
          expect(canonicalize(parseStrictJson(canon))).toBe(canon);
          const exp = checkExpiry(validated, nowSec);
          expect(exp.invoiceExpired).toBe(nowSec >= expSec);
          expect(exp.secondsRemaining).toBe(nowSec >= expSec ? 0 : expSec - nowSec);
        },
      ),
      { seed: SEED + 4, numRuns: 15_000 },
    );

    const sym = Symbol('fuzz');
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 60 }), fc.integer(), fc.boolean()), (mut) => {
        expect(() => validateInvoice({ ...BASE_INVOICE, token: ZERO_ADDRESS })).toThrow(SchemaError);
        expect(() => validateInvoice({ ...BASE_INVOICE, [sym]: mut })).toThrow(SchemaError);
        try {
          validateInvoice({ ...BASE_INVOICE, token: mut as string });
        } catch (e) {
          expect(e).toBeInstanceOf(InvoiceError);
        }
      }),
      { seed: SEED + 5, numRuns: 5_000 },
    );
  });

  it('payment-uri (10,000 cases): parseInvoiceLink case-sensitive marker and strict URL boundary', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9_-]{2,64}$/),
        fc.constantFrom('#gpi=v1.', '#GPI=V1.', '#Gpi=v1.', '#gpi=V1.'),
        fc.constantFrom('https://', 'HTTPS://', 'http://'),
        (payload, marker, scheme) => {
          const link = `${scheme}Example.COM/pay${marker}${payload}`;
          const valid = scheme.toLowerCase() === 'https://' && marker === '#gpi=v1.' && payload.length % 4 !== 1;
          try {
            const parsed = parseInvoiceLink(link);
            expect(valid).toBe(true);
            expect(parsed.origin).toBe('https://example.com');
            expect(parsed.fragment).toBe(`#gpi=v1.${payload}`);
          } catch (e) {
            expect(valid).toBe(false);
            expect(e).toBeInstanceOf(PaymentUriError);
          }
        },
      ),
      { seed: SEED + 6, numRuns: 10_000 },
    );
  });
});
