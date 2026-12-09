import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { formatTotalUnits, formatUnits, MAX_AMOUNT } from './amount.js';
import { UxFeesError } from './errors.js';
import { buildFeePrivacyPreview, DEFAULT_FEE_SCHEDULE, type FeePreviewInput } from './preview.js';

const USDC = { id: 'usdc', symbol: 'USDC', decimals: 6 };
const RCP = '0x1111111111111111111111111111111111111111';

const base = (over: Partial<FeePreviewInput> = {}): FeePreviewInput => ({
  route: 'router',
  asset: USDC,
  amount: 100_000_000n,
  amountMode: 'gross',
  feeSchedule: DEFAULT_FEE_SCHEDULE,
  feeRecipient: RCP,
  recipientFromSignedManifest: true,
  privacy: { usesStealthAddress: true, sweepMode: 'self', timingJitter: true },
  ...over,
});

function refRouterFee(gross: bigint): bigint {
  return (gross * 25n) / 10_000n;
}
function refGrossForNet(net: bigint): bigint {
  return ((net - 1n) * 10_000n) / 9_975n + 1n;
}

describe('C05 ux-fees exact arithmetic and MAX_AMOUNT total boundaries', () => {
  it.each([25, 1000])('handles amount = MAX_AMOUNT in net mode at %i bps without throwing', (routerFeeBps) => {
    const p = buildFeePrivacyPreview(
      base({
        amount: MAX_AMOUNT,
        amountMode: 'net',
        feeSchedule: { ...DEFAULT_FEE_SCHEDULE, routerFeeBps },
      }),
    );
    expect(p.canProceed).toBe(true);
    expect(p.gross).toBeGreaterThan(MAX_AMOUNT);
    expect(p.ghostPayFeeNow).toBe((p.gross * BigInt(routerFeeBps)) / 10_000n);
    expect(p.gross - p.ghostPayFeeNow).toBe(MAX_AMOUNT);
    expect(p.recipientReceives).toBe(MAX_AMOUNT);
    expect(p.payerTotals).toHaveLength(1);
    expect(p.payerTotals[0]?.amount).toBe(p.gross);
    expect(p.payerTotals[0]?.display).toBe(formatTotalUnits(p.gross, USDC.decimals));
  });

  it('handles amount = MAX_AMOUNT in gross mode plus same-asset networkFee, gasBuffer and flatSecurityFee', () => {
    const p = buildFeePrivacyPreview(
      base({
        amount: MAX_AMOUNT,
        amountMode: 'gross',
        networkFee: { asset: USDC, amount: 1n },
        gasBuffer: { asset: USDC, amount: 2n },
        flatSecurityFee: { asset: USDC, amount: 3n },
      }),
    );
    expect(p.canProceed).toBe(true);
    expect(p.payerTotals).toHaveLength(1);
    expect(p.payerTotals[0]?.amount).toBe(MAX_AMOUNT + 6n);
    expect(p.payerTotals[0]?.display).toBe(formatTotalUnits(MAX_AMOUNT + 6n, USDC.decimals));
  });

  it.each([
    1n, 398n, 399n, 400n, 401n, 402n, 797n, 798n, 799n, 800n, 801n, 802n,
    99_750_000n, 10n ** 6n, 10n ** 18n, 10n ** 36n, MAX_AMOUNT,
  ])('matches chain-adapters 25-bps exact net/gross arithmetic at %s', (net) => {
    const p = buildFeePrivacyPreview(base({ amount: net, amountMode: 'net' }));
    const expectedGross = refGrossForNet(net);
    const expectedFee = refRouterFee(expectedGross);
    expect(p.gross).toBe(expectedGross);
    expect(p.ghostPayFeeNow).toBe(expectedFee);
    expect(p.recipientReceives).toBe(net);
    expect(p.ghostPayFeeNow + p.recipientReceives).toBe(p.gross);
    if (p.gross > 1n) {
      expect(p.gross - 1n - refRouterFee(p.gross - 1n)).toBeLessThan(net);
    }
  });

  it('seeded 10,000-case fuzz matches chain-adapters 25-bps parity and MAX_AMOUNT totals', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: MAX_AMOUNT }),
        fc.constantFrom<'gross' | 'net'>('gross', 'net'),
        fc.bigInt({ min: 0n, max: 10n ** 18n }),
        (amount, amountMode, extra) => {
          const p = buildFeePrivacyPreview(
            base({ amount, amountMode, networkFee: { asset: USDC, amount: extra } }),
          );
          expect(p.canProceed).toBe(true);
          if (amountMode === 'net') {
            expect(p.gross).toBe(refGrossForNet(amount));
            expect(p.ghostPayFeeNow).toBe(refRouterFee(p.gross));
            expect(p.recipientReceives).toBe(amount);
          } else {
            expect(p.gross).toBe(amount);
            expect(p.ghostPayFeeNow).toBe(refRouterFee(amount));
            expect(p.recipientReceives).toBe(amount - p.ghostPayFeeNow);
          }
          expect(p.ghostPayFeeNow + p.recipientReceives).toBe(p.gross);
          expect(p.payerTotals[0]?.amount).toBe(p.gross + extra);
        },
      ),
      { seed: 2026120805, numRuns: 10_000 },
    );
  });

  it('preserves public formatUnits MAX_AMOUNT ceiling and formatTotalUnits negative guard', () => {
    expect(() => formatUnits(MAX_AMOUNT + 1n, 6)).toThrow(UxFeesError);
    expect(() => formatTotalUnits(-1n, 6)).toThrow(UxFeesError);
    expect(() => formatTotalUnits(1 as unknown as bigint, 6)).toThrow(UxFeesError);
  });
});
