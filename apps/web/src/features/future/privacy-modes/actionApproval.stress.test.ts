import { emptyConfig } from '@ghostpay/privacy-profiles';
import { expect, it } from 'vitest';
import { prepareActionApproval, type LiveActionReview } from './actionApproval';

it('keeps one-use action binding across 10000 seeded scenarios', () => {
  const hash = (value: string) => value.repeat(64);
  const original: LiveActionReview = {
    role: 'payer', accountId: 'account', profileId: 'profile', sessionEpoch: 1,
    preferenceRevision: 1, workflowRevision: 1, operationDigest: hash('a'), assetId: 'native',
    termsDigest: hash('b'), evidenceDigest: hash('c'), termsExpireAtMs: 150,
    evidenceExpiresAtMs: 160, deadlineMs: 170, nowMs: 1, locked: false, qualified: true,
    context: { action: 'pay', env: 'web', asset: 'native', chainId: 11155111, capabilities: new Set() },
    config: emptyConfig(),
  };
  const changes: Readonly<Record<string, Partial<LiveActionReview>>> = {
    clock: { nowMs: 150 }, role: { role: 'seller' }, epoch: { sessionEpoch: 2 },
    preferences: { preferenceRevision: 2 }, workflow: { workflowRevision: 2 },
    operation: { operationDigest: hash('f') }, terms: { termsDigest: hash('f') },
    source: { evidenceDigest: hash('f') }, lock: { locked: true }, asset: { assetId: 'other' },
  };
  const cases = Object.values(changes);
  let seed = 1857001;
  for (let i = 0; i < 10_000; i += 1) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const mode = seed % 13;
    const review = prepareActionApproval(original);
    expect(review).not.toBeNull();
    const consume = review?.accept(() => original);
    expect(consume).toBeTypeOf('function');
    if (mode === 12) review?.cancel();
    const live = { ...original, ...(cases[mode] ?? {}) };
    expect(consume?.(() => live)).toBe(mode === 10 || mode === 11);
    expect(consume?.(() => original)).toBe(false);
  }
}, 120_000);
