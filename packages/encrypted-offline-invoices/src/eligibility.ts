/**
 * P04 payment eligibility gate (A07).
 *
 * Purpose: offline success is never enough to pay; this pure function compares an opened invoice with fresh
 * consumer checks and lists every blocker. No clock, no I/O. Licence: UNLICENSED (GhostPay).
 */
import { isAuthenticOpened } from './provenance.js';
import type {
  CurrentPaymentChecks,
  EligibilityBlocker,
  OpenedInvoiceV1,
  PaymentEligibilityV1,
} from './types.js';

const result = (blockers: readonly EligibilityBlocker[]): PaymentEligibilityV1 =>
  Object.freeze({ eligible: blockers.length === 0, blockers: Object.freeze([...blockers]) });

/**
 * Assesses whether a payment may proceed.
 *
 * @param opened The exact object a provider `open` returned; anything else yields `unauthenticated-invoice`.
 * @param checks Fresh consumer checks; malformed shapes yield `invalid-checks` instead of throwing.
 * @security Fail closed: any malformed or missing check blocks. Only `v: 1` fixed-token invoices without a buffer
 * policy can be eligible; fiat quotes and `v: 2` buffer policies need the reviewed app flow (`unsupported-terms`).
 * Blockers carry codes, never input text.
 */
export function assessPaymentEligibility(
  opened: OpenedInvoiceV1,
  checks: CurrentPaymentChecks,
): PaymentEligibilityV1 {
  if (!isAuthenticOpened(opened)) return result(['unauthenticated-invoice']);
  const c = checks as unknown;
  if (typeof c !== 'object' || c === null) return result(['invalid-checks']);
  const k = c as Record<string, unknown>;
  if (
    typeof k['nowMs'] !== 'number' ||
    !Number.isSafeInteger(k['nowMs']) ||
    k['nowMs'] < 0 ||
    typeof k['selectedChainId'] !== 'string' ||
    typeof k['selectedAssetId'] !== 'string' ||
    typeof k['expectedRecipientMetaAddress'] !== 'string' ||
    typeof k['reviewedCanonicalDigest'] !== 'string' ||
    typeof k['manifestVerified'] !== 'boolean' ||
    (k['expectedAmountAtomic'] !== undefined && typeof k['expectedAmountAtomic'] !== 'string')
  ) {
    return result(['invalid-checks']);
  }
  const blockers: EligibilityBlocker[] = [];
  if (
    opened.amount.mode !== 'fixed_token' ||
    opened.invoiceVersion !== 1 ||
    opened.bufferPolicy !== undefined
  )
    blockers.push('unsupported-terms');
  if (k['nowMs'] >= Number(opened.expiresAt)) blockers.push('expired');
  if (k['selectedChainId'] !== opened.chainId) blockers.push('chain-mismatch');
  if (k['selectedAssetId'] !== opened.assetId) blockers.push('asset-mismatch');
  if (k['manifestVerified'] !== true) blockers.push('manifest-unverified');
  if (k['expectedRecipientMetaAddress'] !== opened.recipientMetaAddress) blockers.push('recipient-mismatch');
  if (opened.amount.mode === 'fixed_token' && k['expectedAmountAtomic'] !== opened.amount.amountAtomic) {
    blockers.push('amount-mismatch');
  }
  if (k['reviewedCanonicalDigest'] !== opened.canonicalDigest) blockers.push('digest-mismatch');
  return result(blockers);
}
