import { fail } from './errors.js';

export const ELIGIBILITY_STATUSES = Object.freeze(['verified', 'pending', 'blocked', 'unavailable', 'unsupported', 'not-required'] as const);
/**
 * Provider-neutral eligibility (RAILGUN PPOI, Privacy Pools ASP approval). Mapping from provider statuses is the
 * adapter's job and must fail closed (README "Eligibility mapping").
 */
export type EligibilityStatus = (typeof ELIGIBILITY_STATUSES)[number];
export type EligibilityRequirement = 'required' | 'not-required';

export interface EligibilityResult {
  readonly status: EligibilityStatus;
  /** Public, user-readable reason (no addresses, no amounts). */
  readonly reason: string;
  /** Where the status came from, e.g. `ppoi-node`, `asp`, `synthetic`. */
  readonly source: string;
  /** Unix seconds of the check. */
  readonly checkedAt: number;
}

/** Eligibility is required on every chain unless the provider lists the chain in `eligibilityNotRequiredOn`. */
export function eligibilityRequirement(d: { readonly eligibilityNotRequiredOn: readonly number[] }, chainId: number): EligibilityRequirement {
  return Array.isArray(d.eligibilityNotRequiredOn) && d.eligibilityNotRequiredOn.includes(chainId) ? 'not-required' : 'required';
}

function statusOf(r: unknown, requirement: unknown, nowSeconds: number, maxAgeSeconds: number): EligibilityStatus | 'malformed' | 'stale' {
  if (typeof r !== 'object' || r === null) return 'malformed';
  const { status, reason, source, checkedAt } = r as Record<string, unknown>;
  if (!ELIGIBILITY_STATUSES.includes(status as EligibilityStatus) || typeof reason !== 'string' || typeof source !== 'string') return 'malformed';
  if (requirement !== 'required' && requirement !== 'not-required') return 'malformed';
  if (!Number.isSafeInteger(nowSeconds) || !Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 0 || !Number.isSafeInteger(checkedAt)) return 'malformed';
  const at = checkedAt as number;
  if (at > nowSeconds || nowSeconds - at > maxAgeSeconds) return 'stale';
  return status as EligibilityStatus;
}

/**
 * @returns True only for a fresh `verified` result, or a fresh `not-required` result when `requirement` is
 *   `not-required` (the provider explicitly declared no requirement on that chain). Everything else is false.
 */
export function authorizes(result: unknown, requirement: EligibilityRequirement, nowSeconds: number, maxAgeSeconds: number): boolean {
  const s = statusOf(result, requirement, nowSeconds, maxAgeSeconds);
  return s === 'verified' || (s === 'not-required' && requirement === 'not-required');
}

/**
 * @throws SettlementError ELIGIBILITY_NOT_MET (message carries only the status word).
 */
export function assertEligible(result: unknown, requirement: EligibilityRequirement, nowSeconds: number, maxAgeSeconds: number): EligibilityResult {
  if (!authorizes(result, requirement, nowSeconds, maxAgeSeconds)) {
    fail('ELIGIBILITY_NOT_MET', `eligibility not met: ${statusOf(result, requirement, nowSeconds, maxAgeSeconds)}`);
  }
  return result as EligibilityResult;
}
