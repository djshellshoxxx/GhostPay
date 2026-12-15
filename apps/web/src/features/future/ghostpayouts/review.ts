import { CHAINS, findToken } from '@ghostpay/chain-adapters';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { parseCsv } from '../../../../../../packages/merchant-billing/src/csv';
import type { parseDecimal } from '../../../../../../packages/merchant-billing/src/money';
import type { BatchPreview, PayoutLimits, confirmBatch, previewBatch } from '../../../../../../packages/merchant-billing/src/payouts';

/** Portable local parsers supplied by the host. No signer or transport is accepted. */
export interface PayoutBilling {
  readonly parseCsv: typeof parseCsv;
  readonly parseDecimal: typeof parseDecimal;
  readonly previewBatch: typeof previewBatch;
  readonly confirmBatch: typeof confirmBatch;
}

export interface PayoutReviewInput {
  readonly csv: string;
  readonly chainId: number;
  readonly token: string;
  readonly decimals: number;
  readonly feeQuoteId: string;
  readonly policyRevision: string;
  readonly duplicates?: 'reject' | 'merge';
  readonly limits: PayoutLimits;
}

interface SourceRow {
  readonly row: number;
  readonly destination: string;
  readonly label: string;
  readonly amountAtomic: string;
}

interface ReviewedRecipient {
  readonly destination: string;
  readonly kind: 'address' | 'meta';
  readonly identityStatus: 'unverified';
  readonly amountAtomic: string;
  readonly sourceRows: readonly SourceRow[];
}

export interface PayoutReview {
  readonly digest: string;
  readonly chainId: number;
  readonly token: string;
  readonly decimals: number;
  readonly feeQuoteId: string;
  readonly policyRevision: string;
  readonly duplicates: 'reject' | 'merge';
  readonly totalAtomic: string;
  readonly mergedRows: number;
  readonly recipients: readonly ReviewedRecipient[];
}

type ReviewResult =
  | { readonly ok: true; readonly review: PayoutReview }
  | { readonly ok: false; readonly reason: 'invalid-policy' | 'review-changed' }
  | { readonly ok: false; readonly reason: 'invalid-csv'; readonly issues?: readonly { readonly row: number; readonly field: string; readonly code: string }[] };

const CSV_LIMITS = Object.freeze({ maxBytes: 1_048_576, maxRows: 501, maxFieldLength: 200 });
const billingIssueCodes = new Set([
  'bad header', 'invalid destination', 'invalid amount', 'invalid label', 'merged above max',
  'duplicate destination', 'no data rows', 'too many recipients', 'total above max',
]);
const UINT256_MAX = (1n << 256n) - 1n;

function validReference(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^A-Za-z0-9.:/_-]/.test(value);
}

function validLimits(limits: PayoutLimits): boolean {
  return !!limits && [limits.minAmount, limits.perRecipientMax, limits.maxTotal]
    .every(value => typeof value === 'bigint' && value >= 0n && value <= UINT256_MAX)
    && limits.perRecipientMax > 0n && limits.maxTotal > 0n
    && limits.minAmount <= limits.perRecipientMax && limits.minAmount <= limits.maxTotal
    && Number.isSafeInteger(limits.maxRecipients) && limits.maxRecipients >= 1 && limits.maxRecipients <= 500;
}

/** Match every original validated row to its aggregate, preserving both source order and duplicate labels. */
function reviewedRecipients(csv: string, batch: BatchPreview, billing: PayoutBilling): readonly ReviewedRecipient[] {
  const rowsByDestination = new Map<string, SourceRow[]>();
  const source = billing.parseCsv(csv, CSV_LIMITS).slice(1);
  for (const [index, row] of source.entries()) {
    const [destination, amount, label] = row;
    if (destination === undefined || amount === undefined || label === undefined) throw Error('invalid row');
    const atomic = billing.parseDecimal(amount, batch.decimals);
    if (atomic <= 0n) throw Error('invalid amount');
    const key = destination.toLowerCase();
    const rows = rowsByDestination.get(key) ?? [];
    rows.push(Object.freeze({ row: index + 2, destination, label, amountAtomic: String(atomic) }));
    rowsByDestination.set(key, rows);
  }
  if (source.length !== batch.items.length + batch.merged || rowsByDestination.size !== batch.items.length) {
    throw Error('inconsistent preview');
  }
  return Object.freeze(batch.items.map(item => {
    const sourceRows = rowsByDestination.get(item.destination.toLowerCase());
    if (!sourceRows || sourceRows.reduce((sum, row) => sum + BigInt(row.amountAtomic), 0n) !== item.amount) {
      throw Error('inconsistent recipient');
    }
    return Object.freeze({
      destination: item.destination, kind: item.kind, identityStatus: 'unverified' as const,
      amountAtomic: String(item.amount), sourceRows: Object.freeze(sourceRows),
    });
  }));
}

async function evaluateReview(
  input: PayoutReviewInput, billing: PayoutBilling, confirmedDigest?: string,
): Promise<ReviewResult> {
  const { csv, chainId, token, decimals, feeQuoteId, policyRevision, duplicates = 'reject' } = input;
  if (typeof token !== 'string' || token.length !== 42 || !CHAINS.some(c => c.chainId === chainId && c.enabled && c.testnet)
    || !validReference(feeQuoteId) || !validReference(policyRevision) || !validLimits(input.limits)
    || (duplicates !== 'merge' && duplicates !== 'reject')) return { ok: false, reason: 'invalid-policy' };
  const asset = findToken(chainId, token);
  if (!asset || asset.address !== token || asset.decimals !== decimals) return { ok: false, reason: 'invalid-policy' };
  const { minAmount, perRecipientMax, maxRecipients, maxTotal } = input.limits;
  const limits = { minAmount: minAmount > 0n ? minAmount : 1n, perRecipientMax, maxRecipients, maxTotal };
  let preview: BatchPreview;
  let recipients: readonly ReviewedRecipient[];
  try {
    const batch = billing.previewBatch(csv, { chainId, token, decimals, limits, duplicates, csv: CSV_LIMITS });
    if (!batch.ok) {
      // Only coordinates and known error categories may reach the reporting surface.
      const issues = batch.issues.slice(0, 10).map(issue => ({
        row: Number.isInteger(issue.row) && issue.row >= 0 && issue.row <= CSV_LIMITS.maxRows ? issue.row : 0,
        field: ['header', 'destination', 'amount', 'label'].includes(issue.field) ? issue.field : 'file',
        code: billingIssueCodes.has(issue.code) ? issue.code : 'invalid CSV',
      }));
      return { ok: false, reason: 'invalid-csv', issues };
    }
    recipients = reviewedRecipients(csv, batch, billing);
    // Keep no mutable reference from the billing port across the asynchronous digest.
    preview = Object.freeze({ ...batch, items: Object.freeze(batch.items.map(item => Object.freeze({ ...item }))) });
  } catch {
    return { ok: false, reason: 'invalid-csv' };
  }
  const snapshot = Object.freeze({
    chainId, token, decimals, feeQuoteId, policyRevision, duplicates,
    totalAtomic: String(preview.total), mergedRows: preview.merged, recipients,
  });
  const commitment = JSON.stringify([
    'ghostpay/f07/local-payout-review/1', csv, snapshot, preview.previewHash,
    String(minAmount), String(perRecipientMax), maxRecipients, String(maxTotal),
  ]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(commitment));
  const digest = bytesToHex(new Uint8Array(bytes));
  if (confirmedDigest !== undefined) {
    if (confirmedDigest !== digest) return { ok: false, reason: 'review-changed' };
    try {
      billing.confirmBatch(preview, preview.previewHash);
    } catch {
      return { ok: false, reason: 'review-changed' };
    }
  }
  return { ok: true, review: Object.freeze({ ...snapshot, digest }) };
}

export function previewPayoutReview(input: PayoutReviewInput, billing: PayoutBilling): Promise<ReviewResult> {
  return evaluateReview(input, billing);
}

/** Confirm only the local review. A matching digest grants no authority to execute a payout. */
export function confirmPayoutReview(input: PayoutReviewInput, reviewedDigest: string, billing: PayoutBilling): Promise<ReviewResult> {
  if (typeof reviewedDigest !== 'string' || reviewedDigest.length !== 64 || /[^0-9a-f]/.test(reviewedDigest)) {
    return Promise.resolve({ ok: false, reason: 'review-changed' });
  }
  return evaluateReview(input, billing, reviewedDigest);
}
