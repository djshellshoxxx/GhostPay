import { describe, expect, it } from 'vitest';
import { GuardedBreaker } from './breaker.js';
import { BreakerOpenError } from './errors.js';

describe('GuardedBreaker.run AcquireOptions forwarding (AUD-P1-07)', () => {
  it('allows { validated: true } caller to probe and recover after maxNeutralProbes exhaustion', async () => {
    let now = 10_000;
    const breaker = new GuardedBreaker(
      { windowSize: 4, minSamples: 2, failureRatio: 0.5, cooldownMs: 1000, probeTimeoutMs: 5000, maxNeutralProbes: 5 },
      () => now,
    );
    breaker.trip();
    now += 1001;
    for (let i = 0; i < 5; i++) {
      await breaker.run(
        () => Promise.resolve('neutral'),
        () => 'neutral',
      );
    }
    await expect(
      breaker.run(
        () => Promise.resolve('blocked'),
        () => 'success',
      ),
    ).rejects.toBeInstanceOf(BreakerOpenError);

    const out = await breaker.run(
      () => Promise.resolve('recovered'),
      () => 'success',
      { validated: true },
    );
    expect(out).toBe('recovered');
    expect(breaker.state).toBe('closed');
  });
});
