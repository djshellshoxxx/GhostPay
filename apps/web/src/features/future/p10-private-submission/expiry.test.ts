import { describe, expect, it } from 'vitest';
import { evaluateSubmissionExpiry } from './expiry';

const now = 1_800_000_000_000;
const network = { chainId: '11155111', genesisHash: '0x' + 'ab'.repeat(32) };
const clock = { nowMs: now, latestObservedMs: now - 10, deadlineMs: now + 20, rollbackObservedSinceReview: false };
const evidence = { ...network, height: '50', observedAtMs: now - 5, freshUntilMs: now + 1 };
const limits = { ...network, expiryTime: String(now + 10), expiryBlock: '51' };
const withinLimits = { withinLimits: true };
const refused = (reason: string) => ({ withinLimits: false, reason });

describe('P10 local pre-dispatch expiry', () => {
  it('allows a live time limit or operation deadline without looking up a block', () => {
    expect(evaluateSubmissionExpiry(network, clock)).toEqual(withinLimits);
    expect(evaluateSubmissionExpiry({ ...network, expiryTime: String(now + 1) }, clock)).toEqual(withinLimits);
  });

  it('refuses exactly at either policy limit or the operation deadline', () => {
    expect(evaluateSubmissionExpiry(limits, clock, evidence)).toEqual(withinLimits);
    expect(evaluateSubmissionExpiry({ ...limits, expiryTime: String(now) }, clock, evidence)).toEqual(refused('time-expired'));
    expect(evaluateSubmissionExpiry({ ...limits, expiryBlock: '50' }, clock, evidence)).toEqual(refused('block-expired'));
    expect(evaluateSubmissionExpiry(limits, { ...clock, deadlineMs: now }, evidence)).toEqual(refused('deadline-reached'));
    expect(evaluateSubmissionExpiry({ ...network, expiryBlock: '0' }, clock, { ...evidence, height: '0' })).toEqual(refused('block-expired'));
  });

  it('compares the labeled units without guessing epoch seconds or coercing numeric text', () => {
    expect(evaluateSubmissionExpiry({ ...network, expiryTime: '1800000010' }, clock)).toEqual(refused('time-expired'));
    for (const bad of ['', '00', '01', '-1', '+1', ' 1', '1\n', '1.0', '1e12', '0x01', '２０', '2026-12-10T00:00:00Z', '9'.repeat(10_000)]) {
      expect(evaluateSubmissionExpiry({ ...limits, expiryTime: bad }, clock, evidence)).toEqual(refused('invalid-policy'));
      expect(evaluateSubmissionExpiry({ ...limits, expiryBlock: bad }, clock, evidence)).toEqual(refused('invalid-policy'));
      expect(evaluateSubmissionExpiry(limits, clock, { ...evidence, height: bad })).toEqual(refused('invalid-block-evidence'));
    }
  });

  it('retains uint256 block precision and bounds chain, time, and height before parsing', () => {
    const maximum = (1n << 256n) - 1n;
    const policy = { ...network, expiryBlock: String(maximum) };
    expect(evaluateSubmissionExpiry(policy, clock, { ...evidence, height: String(maximum - 1n) })).toEqual(withinLimits);
    expect(evaluateSubmissionExpiry(policy, clock, { ...evidence, height: String(maximum) })).toEqual(refused('block-expired'));
    expect(evaluateSubmissionExpiry({ ...policy, expiryBlock: String(maximum + 1n) }, clock, evidence)).toEqual(refused('invalid-policy'));
    expect(evaluateSubmissionExpiry(policy, clock, { ...evidence, height: String(maximum + 1n) })).toEqual(refused('invalid-block-evidence'));
    expect(evaluateSubmissionExpiry({ ...network, expiryTime: String(BigInt(Number.MAX_SAFE_INTEGER) + 1n) }, clock)).toEqual(refused('invalid-policy'));
    for (const chainId of ['0', '01', String(maximum + 1n)]) {
      expect(evaluateSubmissionExpiry({ ...network, chainId }, clock)).toEqual(refused('invalid-policy'));
    }
  });

  it('refuses rollback and malformed clock observations', () => {
    expect(evaluateSubmissionExpiry(network, { ...clock, latestObservedMs: now + 1 })).toEqual(refused('clock-rollback'));
    // The sampled wall clock has caught up after a prior rollback. This review stays invalid.
    expect(evaluateSubmissionExpiry(network, { ...clock, rollbackObservedSinceReview: true })).toEqual(refused('clock-rollback'));
    expect(evaluateSubmissionExpiry(network, { ...clock, rollbackObservedSinceReview: 'false' as unknown as boolean })).toEqual(refused('invalid-clock'));
    for (const bad of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      for (const key of ['nowMs', 'latestObservedMs', 'deadlineMs']) {
        expect(evaluateSubmissionExpiry(network, { ...clock, [key]: bad })).toEqual(refused('invalid-clock'));
      }
      for (const key of ['observedAtMs', 'freshUntilMs']) {
        expect(evaluateSubmissionExpiry(limits, clock, { ...evidence, [key]: bad })).toEqual(refused('invalid-block-evidence'));
      }
    }
  });

  it('requires a fresh observation on the reviewed chain and genesis for a block limit', () => {
    expect(evaluateSubmissionExpiry(limits, clock)).toEqual(refused('invalid-block-evidence'));
    for (const changes of [
      { chainId: '1' }, { genesisHash: '0x' + 'cd'.repeat(32) }, { genesisHash: evidence.genesisHash + '\n' },
      { freshUntilMs: now }, { freshUntilMs: now - 1 }, { observedAtMs: now + 1 },
      { observedAtMs: now + 2, freshUntilMs: now + 1 },
    ]) {
      expect(evaluateSubmissionExpiry(limits, clock, { ...evidence, ...changes })).toEqual(refused('invalid-block-evidence'));
    }
    expect(evaluateSubmissionExpiry({ ...limits, genesisHash: '' }, clock, evidence)).toEqual(refused('invalid-policy'));
    expect(evaluateSubmissionExpiry(limits, clock, { ...evidence, genesisHash: '0x' + 'AB'.repeat(32) })).toEqual(withinLimits);
  });

  it('matches an independent bounded-integer oracle over 10,000 mixed time and block boundaries', () => {
    let seed = 20261210;
    function delta(): number {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return (seed >>> 12) % 5 - 2;
    }
    let allowed = 0;
    for (let sample = 0; sample < 10_000; sample++) {
      const expiryMs = now + delta();
      const expiryHeight = 50 + delta();
      const deadline = now + delta();
      const highWater = now + delta();
      const observed = now + delta();
      const freshUntil = observed + delta() + 2;
      const actual = evaluateSubmissionExpiry(
        { ...network, expiryTime: String(expiryMs), expiryBlock: String(expiryHeight) },
        { ...clock, latestObservedMs: highWater, deadlineMs: deadline },
        { ...evidence, observedAtMs: observed, freshUntilMs: freshUntil },
      );
      const expected = highWater <= now && now < deadline && now < expiryMs
        && 50 < expiryHeight && observed <= now && now < freshUntil;
      if (expected) allowed++;
      expect(actual.withinLimits, 'seed 20261210 sample ' + sample).toBe(expected);
    }
    expect(allowed).toBeGreaterThan(0);
    expect(allowed).toBeLessThan(10_000);
  });
});
