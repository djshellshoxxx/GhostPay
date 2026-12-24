import { canonicalize } from '@ghostpay/invoice-schema';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

export const POLICY_REVISION = 'ghostpay.metadata-timing-policy/v1' as const;

type ReviewErrorCode = 'INVALID_POLICY' | 'INVALID_PLAN' | 'WRONG_CHAIN' | 'CANCELLED'
  | 'PASSPHRASE_REQUIRED' | 'REVIEW_REQUIRED' | 'EXPIRED' | 'OUTSIDE_WINDOW' | 'CLOCK_ROLLBACK';

export class PolicyReviewError extends Error {
  public constructor(public readonly code: ReviewErrorCode) {
    super(code);
    this.name = 'PolicyReviewError';
  }
}

export function digestPlan(kind: 'invoice' | 'timing', material: unknown): string {
  return 'sha256:' + bytesToHex(sha256(utf8ToBytes(canonicalize([POLICY_REVISION, kind, material]))));
}

export function checkReviewed(current: string, approved: string): void {
  if (approved !== current) throw new PolicyReviewError('REVIEW_REQUIRED');
}
