/**
 * Interface-compatible bridge to PR #918 (`@ghostpay/financial-oracle`).
 *
 * IMPORTANT: Per GP-SYSTEM-INVARIANTS-A scope, we NEVER duplicate PR #918's
 * independent rational arithmetic implementation (`packages/financial-oracle/src/oracle/*`).
 * On `origin/main` `b40f2eca`, PR #918 is an unmerged peer draft PR (`b1eb45bf`).
 * This bridge:
 * 1. Exposes the exact cross-feature conservation checks (`gross === net + fee`,
 *    exact minor-unit equality from invoice -> router split -> settlement -> receipt -> sweep)
 *    using `@ghostpay/chain-adapters`'s existing exports without re-implementing fee math.
 * 2. Documents PR #918's peer oracle availability status cleanly so integration
 *    can plug in `@ghostpay/financial-oracle` directly once #918 merges.
 */

import { FEE_SCHEDULE, grossForNet, MAX_ROUTER_GROSS, routerFee, routerSplit } from '@ghostpay/chain-adapters';

export interface FinancialOracleStatus {
  readonly pr918MergedOnCurrentTree: boolean;
  readonly mode: 'chain-adapters-conservation-only' | 'pr918-independent-oracle';
  readonly routerFeeBps: bigint;
  readonly maxRouterGross: bigint;
}

export const FINANCIAL_ORACLE_STATUS: FinancialOracleStatus = Object.freeze({
  pr918MergedOnCurrentTree: false,
  mode: 'chain-adapters-conservation-only',
  routerFeeBps: FEE_SCHEDULE.ROUTER_FEE_BPS,
  maxRouterGross: MAX_ROUTER_GROSS,
});

export interface CrossFeatureAmountLedger {
  readonly invoiceRequestedMinorUnits: bigint;
  readonly feePolicy: 'seller_pays' | 'payer_pays';
  readonly preparedGross: bigint;
  readonly preparedFee: bigint;
  readonly preparedNet: bigint;
  readonly settledNet: bigint;
  readonly receiptNet: bigint;
}

export interface ConservationCheckResult {
  readonly ok: boolean;
  readonly reasons: readonly string[];
}

/**
 * Verifies exact integer conservation and cross-feature consistency across
 * invoice -> payment preview -> verified router settlement -> bound receipt,
 * without re-implementing PR #918's independent rational oracle arithmetic.
 */
export function verifyCrossFeatureConservation(ledger: CrossFeatureAmountLedger): ConservationCheckResult {
  const reasons: string[] = [];
  if (ledger.preparedGross <= 0n || ledger.preparedNet <= 0n || ledger.preparedFee < 0n) {
    reasons.push('non_positive_or_negative_minor_units');
  }
  if (ledger.preparedGross !== ledger.preparedNet + ledger.preparedFee) {
    reasons.push(`conservation_failed:gross(${ledger.preparedGross})!=net(${ledger.preparedNet})+fee(${ledger.preparedFee})`);
  }
  const expectedGross =
    ledger.feePolicy === 'payer_pays'
      ? grossForNet(ledger.invoiceRequestedMinorUnits)
      : ledger.invoiceRequestedMinorUnits;
  const split = routerSplit(expectedGross);
  if (ledger.preparedGross !== expectedGross) {
    reasons.push(`prepared_gross_mismatch:${ledger.preparedGross}!=${expectedGross}`);
  }
  if (ledger.preparedFee !== split.fee || ledger.preparedFee !== routerFee(expectedGross)) {
    reasons.push(`prepared_fee_mismatch:${ledger.preparedFee}!=${split.fee}`);
  }
  if (ledger.preparedNet !== split.net) {
    reasons.push(`prepared_net_mismatch:${ledger.preparedNet}!=${split.net}`);
  }
  if (ledger.feePolicy === 'payer_pays' && ledger.preparedNet < ledger.invoiceRequestedMinorUnits) {
    reasons.push(`payer_pays_underdeliver:${ledger.preparedNet}<${ledger.invoiceRequestedMinorUnits}`);
  }
  if (ledger.settledNet !== ledger.preparedNet) {
    reasons.push(`settled_net_mismatch:${ledger.settledNet}!=${ledger.preparedNet}`);
  }
  if (ledger.receiptNet !== ledger.settledNet) {
    reasons.push(`receipt_net_mismatch:${ledger.receiptNet}!=${ledger.settledNet}`);
  }
  return { ok: reasons.length === 0, reasons };
}
