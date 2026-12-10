import { ALLOWED_CHAIN_IDS, HARD_MAX_PARTS } from '@ghostpay/amount-blur';
import { parseStrictJson, type JsonValue } from '@ghostpay/invoice-schema';
import { checkReviewed, digestPlan, PolicyReviewError, POLICY_REVISION } from './review.js';

/** Milliseconds. Offsets are relative to startMs, all other times are absolute UTC. */
export interface TimingRequest {
  readonly revision: typeof POLICY_REVISION;
  readonly chainId: number;
  /** Caller commitment to the current identity/session, authorization, destinations, asset, amounts and fee quote. */
  readonly operationDigest: string;
  readonly startMs: number;
  readonly earliestMs: number;
  readonly latestMs: number;
  readonly invoiceExpiresAtMs: number;
  readonly quoteExpiresAtMs: number;
  readonly maxJitterMs: number;
  readonly nominalOffsetsMs: readonly number[];
  readonly sampledOffsetsMs: readonly number[];
}

const times = ['startMs', 'earliestMs', 'latestMs', 'invoiceExpiresAtMs', 'quoteExpiresAtMs', 'maxJitterMs'] as const;
const keys = ['revision', 'chainId', 'operationDigest', ...times, 'nominalOffsetsMs', 'sampledOffsetsMs'] as const;

function milliseconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function offsets(value: JsonValue | undefined): value is number[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= HARD_MAX_PARTS &&
    value.every((offset, index) => milliseconds(offset) && (index === 0 || offset > (value[index - 1] as number)));
}

/** Accept strict serialized DTOs only. Cap allocation before parsing; the shared decoder rejects duplicate keys. */
function decode(text: string): TimingRequest {
  if (typeof text !== 'string' || text.length > 32_768 || new TextEncoder().encode(text).length > 32_768) throw new PolicyReviewError('INVALID_PLAN');
  const v = parseStrictJson(text);
  if (v === null || typeof v !== 'object' || Array.isArray(v) || keys.length !== Object.keys(v).length ||
      !keys.every(key => Object.hasOwn(v, key)) || v.revision !== POLICY_REVISION ||
      typeof v.operationDigest !== 'string' || v.operationDigest.length !== 71 || !/^sha256:[0-9a-f]{64}$/.test(v.operationDigest) ||
      !times.every(key => milliseconds(v[key])) || !offsets(v.nominalOffsetsMs) || !offsets(v.sampledOffsetsMs) ||
      v.nominalOffsetsMs.length !== v.sampledOffsetsMs.length) throw new PolicyReviewError('INVALID_PLAN');
  if (typeof v.chainId !== 'number' || !ALLOWED_CHAIN_IDS.includes(v.chainId)) throw new PolicyReviewError('WRONG_CHAIN');
  return v as unknown as TimingRequest;
}

/** Review the actual samples without redrawing. No clock, timer, RNG, network or transaction effects. */
function inspectTiming(text: string, nowMs: number, reviewedAtMs: number) {
  const plan = decode(text);
  if (!milliseconds(nowMs) || !milliseconds(reviewedAtMs) || plan.latestMs < plan.earliestMs) throw new PolicyReviewError('INVALID_PLAN');
  if (nowMs < reviewedAtMs) throw new PolicyReviewError('CLOCK_ROLLBACK');
  const expiryMs = Math.min(plan.invoiceExpiresAtMs, plan.quoteExpiresAtMs);
  if (nowMs >= expiryMs) throw new PolicyReviewError('EXPIRED');
  const dueAtMs = plan.sampledOffsetsMs.map((actual, i) => {
    const nominal = plan.nominalOffsetsMs[i]!;
    const sampledTime = plan.startMs + actual;
    const nominalTime = plan.startMs + nominal;
    if (!milliseconds(sampledTime) || !milliseconds(nominalTime)) throw new PolicyReviewError('INVALID_PLAN');
    if (Math.min(sampledTime, nominalTime) < plan.earliestMs || Math.max(sampledTime, nominalTime) > plan.latestMs ||
        Math.max(sampledTime, nominalTime) >= expiryMs || Math.abs(actual - nominal) > plan.maxJitterMs ||
        sampledTime < nowMs) throw new PolicyReviewError('OUTSIDE_WINDOW');
    return sampledTime;
  });
  return Object.freeze({
    digest: digestPlan('timing', [reviewedAtMs, plan]), reviewedAtMs,
    dueAtMs: Object.freeze(dueAtMs), expiresAtMs: expiryMs, warning: 'PUBLIC_TIMING_REMAINS_VISIBLE' as const,
  });
}

export function reviewTiming(text: string, nowMs: number) {
  return inspectTiming(text, nowMs, nowMs);
}

/** Revalidate against the authenticated review time and current request before the first leg. */
export function checkReviewedTiming(text: string, nowMs: number, approved: { readonly digest: string; readonly reviewedAtMs: number }) {
  const review = inspectTiming(text, nowMs, approved.reviewedAtMs);
  checkReviewed(review.digest, approved.digest);
  return review;
}
