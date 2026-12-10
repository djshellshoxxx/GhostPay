import { describe, expect, it } from 'vitest';
import {
  MAX_FINDINGS,
  MAX_HISTORY_OBSERVATIONS,
  MAX_PLANNED_LEGS,
  createLinkabilityProvider,
  type LinkFactsV1,
  type OperationContext,
} from './linkability.js';

function ctx(overrides: Partial<OperationContext> = {}): OperationContext {
  const ac = new AbortController();
  return {
    operationId: 'stress-op',
    sessionEpoch: 1,
    signal: ac.signal,
    deadlineMs: Date.now() + 60_000,
    ...overrides,
  };
}

describe('@ghostpay/hygiene P08 linkability scale, bound, and concurrency stress', () => {
  it('evaluates worst-case 1,000 planned legs x 10,000 history observations within budget and caps at 100 findings', async () => {
    const provider = createLinkabilityProvider();
    const facts: LinkFactsV1 = {
      version: 1,
      chainId: 'eip155:31337',
      planDigest: `0x${'ab'.repeat(32)}`,
      profileId: 'alice',
      destinations: Array.from({ length: MAX_PLANNED_LEGS }, (_, i) => ({
        legId: `leg-${String(i)}`,
        address: `0x${(0x10000 + i).toString(16).padStart(40, '0')}`,
        amount: String(1000 + (i % 50)),
        timestampSec: 5000 + (i % 100),
        fromShieldedPoolExit: i < 150,
      })),
      localHistory: Array.from({ length: MAX_HISTORY_OBSERVATIONS }, (_, i) => ({
        refId: `obs-${String(i)}`,
        address: `0x${(0x20000 + (i % 1500)).toString(16).padStart(40, '0')}`,
        amount: String(1000 + (i % 200)),
        timestampSec: 5100,
        provenance: i % 10 === 0 ? 'local-vault' : 'local-rpc',
        profileId: i % 5 === 0 ? 'bob-other-profile' : 'alice',
      })),
      evidenceAsOf: { blockNumber: '50000', blockHash: `0x${'cd'.repeat(32)}` },
    };

    const start = performance.now();
    const res = await provider.analyze(facts, ctx({ profileId: 'alice' }));
    const elapsedMs = performance.now() - start;

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toHaveLength(MAX_FINDINGS);
    expect(res.value[res.value.length - 1]?.explanationCode).toBe('FINDINGS_TRUNCATED');
    expect(JSON.stringify(res.value)).not.toContain('bob-other-profile');
    // Sub-quadratic bound with headroom for shared CI runners and V8 coverage overhead.
    expect(elapsedMs).toBeLessThan(1500);
  });

  it('prevents cross-profile / lock races from leaking findings across 32 concurrent cancellations', async () => {
    const provider = createLinkabilityProvider();
    const facts: LinkFactsV1 = {
      version: 1,
      chainId: 'eip155:84532',
      planDigest: `0x${'ef'.repeat(32)}`,
      profileId: 'profile-a',
      destinations: Array.from({ length: 700 }, (_, i) => ({
        legId: `leg-${String(i)}`,
        address: `0x${(0x30000 + i).toString(16).padStart(40, '0')}`,
      })),
      localHistory: Array.from({ length: 700 }, (_, i) => ({
        refId: `obs-${String(i)}`,
        address: `0x${(0x30000 + i).toString(16).padStart(40, '0')}`,
        provenance: 'local-rpc',
        profileId: 'profile-a',
      })),
    };

    const races = await Promise.all(
      Array.from({ length: 32 }, async (_, idx) => {
        let step = 0;
        const ac = new AbortController();
        const opCtx: OperationContext = {
          operationId: `race-${String(idx)}`,
          sessionEpoch: 7,
          signal: ac.signal,
          deadlineMs: Date.now() + 30_000,
          profileId: 'profile-a',
          sessionFence: () => {
            step++;
            if (idx % 2 === 0 && step >= 2) ac.abort();
            return idx % 2 === 1 && step >= 2 ? 'locked' : 'open';
          },
        };
        return provider.analyze(facts, opCtx);
      }),
    );

    for (const r of races) {
      expect(r).toEqual({ ok: false, code: 'CANCELLED', retryable: false });
    }
  });
});
