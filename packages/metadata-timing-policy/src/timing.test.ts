import { describe, expect, it } from 'vitest';
import { planSchedule } from '@ghostpay/amount-blur';
import { createHash } from 'node:crypto';
import { canonicalize } from '@ghostpay/invoice-schema';
import { checkReviewedTiming, POLICY_REVISION, reviewTiming, type TimingRequest } from './index.js';

const plan: TimingRequest = { revision: POLICY_REVISION, chainId: 31337, operationDigest: 'sha256:' + 'a'.repeat(64),
  startMs: 1000, earliestMs: 1000, latestMs: 1300, invoiceExpiresAtMs: 1400, quoteExpiresAtMs: 1301,
  maxJitterMs: 50, nominalOffsetsMs: [50, 250], sampledOffsetsMs: [0, 300] };
const json = (edits: Partial<TimingRequest> = {}) => JSON.stringify({ ...plan, ...edits });
describe('offline bounded timing review', () => {
  it('matches an independent SHA-256 digest, ignores JSON key order and rechecks the due instant', () => {
    const r = reviewTiming(json(), 900);
    const independent = createHash('sha256').update(canonicalize([POLICY_REVISION, 'timing', [900, plan]])).digest('hex');
    expect(r.digest).toBe('sha256:' + independent);
    expect(r.dueAtMs).toEqual([1000, 1300]);
    expect(Object.isFrozen(r) && Object.isFrozen(r.dueAtMs)).toBe(true);
    expect(r.expiresAtMs).toBe(1301);
    expect(reviewTiming(JSON.stringify(Object.fromEntries(Object.entries(plan).reverse())), 900)).toEqual(r);
    expect(checkReviewedTiming(json(), 1000, r)).toEqual(r);
    expect(() => checkReviewedTiming(json(), 1001, r)).toThrow('OUTSIDE_WINDOW');
    expect(() => checkReviewedTiming(json(), 899, r)).toThrow('CLOCK_ROLLBACK');
    expect(() => checkReviewedTiming(json(), 1301, r)).toThrow('EXPIRED');
    expect(() => checkReviewedTiming(json(), 1000, { ...r, reviewedAtMs: 899 })).toThrow('REVIEW_REQUIRED');
  });

  it('consumes real amount-blur scheduler offsets at the eight-leg limit', () => {
    const nominal = planSchedule({ chainId: 31337, k: 8, gapMinSec: 1, gapMaxSec: 1, horizonSec: 7, random: crypto });
    const text = json({ latestMs: 8000, quoteExpiresAtMs: 8001, invoiceExpiresAtMs: 9000, nominalOffsetsMs: nominal, sampledOffsetsMs: nominal, maxJitterMs: 0 });
    expect(reviewTiming(text, 1000).dueAtMs).toEqual([1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000]);
  });

  it('refuses expired quote/invoice, early/late legs, jitter overflow, missed legs and unsafe addition', () => {
    for (const edits of [{ quoteExpiresAtMs: 1300 }, { invoiceExpiresAtMs: 1300 }, { earliestMs: 1001 },
      { latestMs: 1299 }, { maxJitterMs: 49 }, { nominalOffsetsMs: [50, 301] }])
      expect(() => reviewTiming(json(edits), 900)).toThrow('OUTSIDE_WINDOW');
    expect(() => reviewTiming(json({ startMs: Number.MAX_SAFE_INTEGER, nominalOffsetsMs: [1], sampledOffsetsMs: [1] }), 900)).toThrow('INVALID_PLAN');
    for (const time of [NaN, Infinity, -1, 1.5]) expect(() => reviewTiming(json(), time)).toThrow('INVALID_PLAN');
    expect(() => reviewTiming(json({ latestMs: 999 }), 900)).toThrow('INVALID_PLAN');
  });

  it('invalidate approvals for economic, identity/session, policy and timing changes', () => {
    const r = reviewTiming(json(), 900);
    for (const edit of [{ operationDigest: 'sha256:' + 'b'.repeat(64) }, { chainId: 84532 }, { earliestMs: 998 },
      { maxJitterMs: 51 }, { nominalOffsetsMs: [49, 251] }, { sampledOffsetsMs: [1, 299] },
      { quoteExpiresAtMs: 1302 }, { invoiceExpiresAtMs: 1401 }])
      expect(() => checkReviewedTiming(json(edit), 900, r)).toThrow('REVIEW_REQUIRED');
  });

  it('refuses unknown, ambiguous or oversized input and invalid numbers before evaluation', () => {
    const raw = json();
    for (const invalid of ['', 'null', '[]', 'false', '{', ' '.repeat(32769), 'é'.repeat(18000),
      raw.replace('31337', '31337.0'), raw.replace('31337', '3.1337e4'), raw.replace('1000', '-1'),
      raw.replace('1000', '9007199254740992'), raw.replace('"startMs":', '"startMs":1000,"startMs":'),
      raw.replace('"startMs"', '"newRequiredField"'), raw.replace('policy/v1', 'policy/v2'),
      json({ nominalOffsetsMs: [250, 50] }), json({ sampledOffsetsMs: [0, 0] }), json({ nominalOffsetsMs: [] }),
      json({ sampledOffsetsMs: [1] }), json({ sampledOffsetsMs: Array<number>(9).fill(1) }),
      json({ operationDigest: 'PRIVATE' }), raw.replace('31337', '"31337"'), json({ chainId: 1 })]) {
      expect(() => reviewTiming(invalid, 900)).toThrow();
    }
  });
});
