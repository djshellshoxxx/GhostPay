/** Exact values from the reviewed P10 policy. Time is UTC epoch milliseconds. */
export interface SubmissionExpiryPolicy {
  readonly chainId: string;
  readonly genesisHash: string;
  readonly expiryTime?: string;
  readonly expiryBlock?: string;
}

export interface SubmissionClock {
  readonly nowMs: number;
  /** Greatest wall-clock reading observed since review, including the review itself. */
  readonly latestObservedMs: number;
  /** The caller latches any observed rollback until the user reviews again. */
  readonly rollbackObservedSinceReview: boolean;
  /** Absolute operation deadline in UTC epoch milliseconds. */
  readonly deadlineMs: number;
}

/** The caller binds its qualified chain observation to a local, exclusive freshness deadline. */
export interface SubmissionBlockEvidence {
  readonly chainId: string;
  readonly genesisHash: string;
  readonly height: string;
  readonly observedAtMs: number;
  readonly freshUntilMs: number;
}

type ExpiryRefusal =
  | 'invalid-policy'
  | 'invalid-clock'
  | 'clock-rollback'
  | 'deadline-reached'
  | 'time-expired'
  | 'invalid-block-evidence'
  | 'block-expired';

export type SubmissionExpiryResult =
  | { readonly withinLimits: true }
  | { readonly withinLimits: false; readonly reason: ExpiryRefusal };

const UINT256_MAX = (1n << 256n) - 1n;
const MAX_EPOCH_MS = BigInt(Number.MAX_SAFE_INTEGER);

function unsignedDecimal(value: string, maximum: bigint): bigint | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum.toString().length
    || (value.length > 1 && value[0] === '0') || /[^0-9]/.test(value)) return undefined;
  const parsed = BigInt(value);
  return parsed <= maximum ? parsed : undefined;
}

function validEpochMs(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validGenesisHash(value: string): boolean {
  return typeof value === 'string' && value.length === 66 && /^0x[0-9a-fA-F]{64}$/.test(value);
}

/**
 * Check only whether local expiry permits a new dispatch. A passing result does
 * not authorize submission. Reaching a limit does not revoke signed bytes.
 */
export function evaluateSubmissionExpiry(
  policy: SubmissionExpiryPolicy,
  clock: SubmissionClock,
  block?: SubmissionBlockEvidence,
): SubmissionExpiryResult {
  if (!policy || !validGenesisHash(policy.genesisHash) || !unsignedDecimal(policy.chainId, UINT256_MAX)) {
    return { withinLimits: false, reason: 'invalid-policy' };
  }
  const expiryTime = policy.expiryTime === undefined ? undefined : unsignedDecimal(policy.expiryTime, MAX_EPOCH_MS);
  const expiryBlock = policy.expiryBlock === undefined ? undefined : unsignedDecimal(policy.expiryBlock, UINT256_MAX);
  if ((policy.expiryTime !== undefined && expiryTime === undefined)
    || (policy.expiryBlock !== undefined && expiryBlock === undefined)) {
    return { withinLimits: false, reason: 'invalid-policy' };
  }
  if (!clock || !validEpochMs(clock.nowMs) || !validEpochMs(clock.latestObservedMs) || !validEpochMs(clock.deadlineMs)
    || typeof clock.rollbackObservedSinceReview !== 'boolean') {
    return { withinLimits: false, reason: 'invalid-clock' };
  }
  if (clock.rollbackObservedSinceReview || clock.nowMs < clock.latestObservedMs) {
    return { withinLimits: false, reason: 'clock-rollback' };
  }
  if (clock.nowMs >= clock.deadlineMs) return { withinLimits: false, reason: 'deadline-reached' };
  if (expiryTime !== undefined && BigInt(clock.nowMs) >= expiryTime) return { withinLimits: false, reason: 'time-expired' };

  if (expiryBlock !== undefined) {
    if (!block || block.chainId !== policy.chainId || !validGenesisHash(block.genesisHash)
      || block.genesisHash.toLowerCase() !== policy.genesisHash.toLowerCase()
      || !validEpochMs(block.observedAtMs) || !validEpochMs(block.freshUntilMs)
      || block.observedAtMs > clock.nowMs || clock.nowMs >= block.freshUntilMs) {
      return { withinLimits: false, reason: 'invalid-block-evidence' };
    }
    const height = unsignedDecimal(block.height, UINT256_MAX);
    if (height === undefined) return { withinLimits: false, reason: 'invalid-block-evidence' };
    if (height >= expiryBlock) return { withinLimits: false, reason: 'block-expired' };
  }
  return { withinLimits: true };
}
