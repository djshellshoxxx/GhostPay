/**
 * P04 payment eligibility gate (A07).
 *
 * Purpose: offline success is never enough to pay; this function compares an opened invoice with fresh consumer
 * checks and lists every blocker. No clock, no I/O. Not pure: the liveness check samples the issuing provider's
 * epoch source, and a change it sees disposes that provider's handles like any provider call. Licence: UNLICENSED
 * (GhostPay).
 */
import { openedProvenance } from './provenance.js';
import {
  MAX_EPOCH_MS,
  MIN_CLOCK_MS,
  type CurrentPaymentChecks,
  type EligibilityBlocker,
  type OpenedInvoiceV1,
  type PaymentEligibilityV1,
} from './types.js';

const result = (blockers: readonly EligibilityBlocker[]): PaymentEligibilityV1 =>
  Object.freeze({ eligible: blockers.length === 0, blockers: Object.freeze([...blockers]) });

/** Reads every untrusted check exactly once; throwing getters and malformed values yield `undefined`. */
function readChecks(checks: unknown): CurrentPaymentChecks | undefined {
  try {
    if (typeof checks !== 'object' || checks === null) return undefined;
    const {
      nowMs,
      selectedChainId,
      selectedAssetId,
      manifestVerified,
      expectedRecipientMetaAddress,
      expectedAmountAtomic,
      reviewedCanonicalDigest,
    } = checks as Record<string, unknown>;
    if (
      typeof nowMs !== 'number' ||
      !Number.isSafeInteger(nowMs) ||
      // Same range as the provider clock: catches seconds passed as milliseconds, zero and sentinel values.
      nowMs < MIN_CLOCK_MS ||
      nowMs > MAX_EPOCH_MS ||
      typeof selectedChainId !== 'string' ||
      typeof selectedAssetId !== 'string' ||
      typeof expectedRecipientMetaAddress !== 'string' ||
      typeof reviewedCanonicalDigest !== 'string' ||
      typeof manifestVerified !== 'boolean' ||
      (expectedAmountAtomic !== undefined && typeof expectedAmountAtomic !== 'string')
    )
      return undefined;
    return {
      nowMs,
      selectedChainId,
      selectedAssetId,
      manifestVerified,
      expectedRecipientMetaAddress,
      ...(expectedAmountAtomic === undefined ? {} : { expectedAmountAtomic }),
      reviewedCanonicalDigest,
    };
  } catch {
    return undefined;
  }
}

/**
 * Assesses whether a payment may proceed.
 *
 * @param opened The exact object a provider `open` returned; anything else yields `unauthenticated-invoice`, and a
 * result whose artifact was revoked or whose provider was locked or changed session yields `stale-invoice`.
 * @param checks Fresh consumer checks, read once; malformed shapes, throwing getters or a `nowMs` outside
 * [`MIN_CLOCK_MS`, `MAX_EPOCH_MS`] yield `invalid-checks`.
 * @security Fail closed: any malformed or missing check blocks. Only `v: 1` `seller_pays` fixed-token invoices
 * without a buffer policy can be eligible; fiat quotes, `v: 2` buffer policies and `payer_pays` fee gross-up need the
 * reviewed app flow (`unsupported-terms`). Blockers carry codes, never input text.
 */
export function assessPaymentEligibility(
  opened: OpenedInvoiceV1,
  checks: CurrentPaymentChecks,
): PaymentEligibilityV1 {
  const provenance = openedProvenance(opened);
  if (provenance === 'unknown') return result(['unauthenticated-invoice']);
  if (provenance === 'stale') return result(['stale-invoice']);
  const k = readChecks(checks);
  // Reading the checks runs consumer getters, which may revoke the artifact or lock the provider: re-check liveness.
  if (openedProvenance(opened) !== 'live') return result(['stale-invoice']);
  if (k === undefined) return result(['invalid-checks']);
  const blockers: EligibilityBlocker[] = [];
  if (
    opened.amount.mode !== 'fixed_token' ||
    opened.invoiceVersion !== 1 ||
    opened.bufferPolicy !== undefined ||
    opened.feePolicy !== 'seller_pays'
  )
    blockers.push('unsupported-terms');
  if (!opened.totalsConsistent) blockers.push('totals-mismatch');
  if (k.nowMs >= Number(opened.expiresAt)) blockers.push('expired');
  if (k.selectedChainId !== opened.chainId) blockers.push('chain-mismatch');
  if (k.selectedAssetId !== opened.assetId) blockers.push('asset-mismatch');
  if (!k.manifestVerified) blockers.push('manifest-unverified');
  if (k.expectedRecipientMetaAddress !== opened.recipientMetaAddress) blockers.push('recipient-mismatch');
  if (opened.amount.mode === 'fixed_token' && k.expectedAmountAtomic !== opened.amount.amountAtomic) {
    blockers.push('amount-mismatch');
  }
  if (k.reviewedCanonicalDigest !== opened.canonicalDigest) blockers.push('digest-mismatch');
  return result(blockers);
}
