import { CHAINS } from '@ghostpay/chain-adapters';
import { recoverTransactionAddress, type Hex } from 'viem';
import { isAddress, keccak256, parseTransaction, serializeTransaction } from 'viem/utils';
import {
  evaluateSubmissionExpiry,
  type SubmissionBlockEvidence,
  type SubmissionClock,
  type SubmissionExpiryPolicy,
} from './expiry';

export { classifySubmissionOutcome } from './outcome';

/** The caller holds this snapshot from an earlier exact transaction and endpoint review. */
export interface PrivateSubmissionReview extends SubmissionExpiryPolicy {
  readonly version: 1;
  readonly requiredMode: 'private-only';
  readonly serviceId: string;
  readonly adapterVersion: string;
  readonly endpointPolicyRevision: string;
  readonly intentDigest: string;
  readonly payloadHash: string;
  readonly signerAddress: string;
  readonly sessionEpoch: number;
}

export interface PrivateSubmissionInspection {
  readonly review: PrivateSubmissionReview;
  /** Current selection from the consent and wallet owners, independently of the saved review. */
  readonly current: PrivateSubmissionReview;
  readonly route: 'explicit-private-service' | 'wallet-managed';
  readonly signedPayload: Hex;
  readonly signal: AbortSignal;
  readonly clock: SubmissionClock;
  readonly block?: SubmissionBlockEvidence;
}

const MAX_SIGNED_BYTES = 128 * 1024;
// EIP-2 requires the low-s form for an Ethereum transaction signature.
const MAX_SIGNATURE_S = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const reviewedFields = [
  'serviceId', 'adapterVersion', 'endpointPolicyRevision', 'intentDigest', 'payloadHash',
  'signerAddress', 'sessionEpoch', 'chainId', 'genesisHash', 'expiryTime', 'expiryBlock',
] as const;

function validId(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[^!-~]/u.test(value);
}

function isDigest(value: string): boolean {
  return typeof value === 'string' && value.length === 66 && /^0x[0-9a-f]{64}$/iu.test(value);
}

function compareReview(review: PrivateSubmissionReview, input: PrivateSubmissionInspection) {
  const { current } = input;
  if (!input.signal || input.signal.aborted !== false) return { matchesReview: false, reason: 'cancelled' } as const;
  if (!current || !review) return { matchesReview: false, reason: 'invalid-review' } as const;
  if (input.route !== 'explicit-private-service' || review.requiredMode !== 'private-only' ||
      current.requiredMode !== 'private-only') return { matchesReview: false, reason: 'unsupported-route' } as const;
  if (review.version !== 1 || current.version !== 1 ||
      ![review.serviceId, review.adapterVersion, review.endpointPolicyRevision].every(validId) ||
      !isDigest(review.intentDigest) || !isDigest(review.payloadHash) ||
      typeof review.signerAddress !== 'string' || !isAddress(review.signerAddress) ||
      !Number.isSafeInteger(review.sessionEpoch) || review.sessionEpoch < 0) {
    return { matchesReview: false, reason: 'invalid-review' } as const;
  }
  if (reviewedFields.some((key) => review[key] !== current[key])) {
    return { matchesReview: false, reason: 'review-changed' } as const;
  }
  if (!CHAINS.some((chain) => chain.testnet && chain.enabled && String(chain.chainId) === review.chainId)) {
    return { matchesReview: false, reason: 'unsupported-chain' } as const;
  }
  const limits = evaluateSubmissionExpiry(review, input.clock, input.block);
  if (!limits.withinLimits) return { matchesReview: false, reason: limits.reason } as const;
  return { matchesReview: true } as const;
}

/**
 * Compare immutable signed bytes and the current selection with a prior trusted review.
 * Endpoint consent, durable nonce reservation and a fresh check at dispatch belong to
 * the consumer. A matching snapshot neither sends nor reserves anything.
 */
export async function inspectPrivateSubmission(input: PrivateSubmissionInspection) {
  if (!input?.review) return { matchesReview: false, reason: 'invalid-review' } as const;
  const review = { ...input.review };
  const match = compareReview(review, input);
  if (!match.matchesReview) return match;
  const { signedPayload } = input;
  if (typeof signedPayload !== 'string' || signedPayload.length <= 2 ||
      signedPayload.length > 2 + MAX_SIGNED_BYTES * 2 || signedPayload.length % 2 !== 0 ||
      !/^0x[0-9a-fA-F]+$/u.test(signedPayload) ||
      keccak256(signedPayload) !== review.payloadHash.toLowerCase()) {
    return { matchesReview: false, reason: 'payload-mismatch' } as const;
  }
  try {
    const tx = parseTransaction(signedPayload);
    // Blob-sidecar wrappers and delegated authorizations need separate review semantics.
    if ((tx.type !== 'legacy' && tx.type !== 'eip2930' && tx.type !== 'eip1559') ||
        String(tx.chainId) !== review.chainId || !tx.r || !tx.s || tx.v === undefined ||
        BigInt(tx.s) > MAX_SIGNATURE_S) {
      return { matchesReview: false, reason: 'invalid-signed-transaction' } as const;
    }
    const canonical = serializeTransaction(tx, { r: tx.r, s: tx.s, v: tx.v });
    if (canonical.toLowerCase() !== signedPayload.toLowerCase()) {
      return { matchesReview: false, reason: 'invalid-signed-transaction' } as const;
    }
    const signer = await recoverTransactionAddress({ serializedTransaction: canonical });
    if (signer.toLowerCase() !== review.signerAddress.toLowerCase()) {
      return { matchesReview: false, reason: 'signer-mismatch' } as const;
    }
  } catch {
    return { matchesReview: false, reason: 'invalid-signed-transaction' } as const;
  }
  // Recovery can yield. Recheck cancellation, the active review inputs and the supplied clock.
  if (input.signedPayload !== signedPayload) return { matchesReview: false, reason: 'payload-mismatch' } as const;
  return compareReview(review, input);
}
