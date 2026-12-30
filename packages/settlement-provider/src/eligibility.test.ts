import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ELIGIBILITY_STATUSES, assertEligible, authorizes, eligibilityRequirement, type EligibilityResult } from './eligibility.js';
import { SettlementError } from './errors.js';

const NOW = 1_800_000_000;
const ok = (status: EligibilityResult['status'], checkedAt = NOW - 10): EligibilityResult => ({ status, reason: 'fixture', source: 'synthetic', checkedAt });

describe('eligibility', () => {
  it('authorizes only verified when the chain requires eligibility', () => {
    expect(authorizes(ok('verified'), 'required', NOW, 300)).toBe(true);
    for (const s of ['pending', 'blocked', 'unavailable', 'unsupported', 'not-required'] as const) {
      expect(authorizes(ok(s), 'required', NOW, 300)).toBe(false);
    }
  });

  it('authorizes not-required only when the provider explicitly declares no requirement', () => {
    expect(authorizes(ok('not-required'), 'not-required', NOW, 300)).toBe(true);
    expect(authorizes(ok('verified'), 'not-required', NOW, 300)).toBe(true);
    for (const s of ['pending', 'blocked', 'unavailable', 'unsupported'] as const) expect(authorizes(ok(s), 'not-required', NOW, 300)).toBe(false);
  });

  it('fails closed on stale, future-dated or malformed results and bad parameters', () => {
    expect(authorizes(ok('verified', NOW - 301), 'required', NOW, 300)).toBe(false);
    expect(authorizes(ok('verified', NOW + 1), 'required', NOW, 300)).toBe(false);
    expect(authorizes({ ...ok('verified'), status: 'Valid' }, 'required', NOW, 300)).toBe(false);
    expect(authorizes(null, 'required', NOW, 300)).toBe(false);
    expect(authorizes({ status: 'verified' }, 'required', NOW, 300)).toBe(false);
    expect(authorizes(ok('verified'), 'maybe' as never, NOW, 300)).toBe(false);
    expect(authorizes(ok('verified'), 'required', Number.NaN, 300)).toBe(false);
    expect(authorizes(ok('verified'), 'required', NOW, -1)).toBe(false);
    expect(authorizes(ok('verified', 1.5), 'required', NOW, 300)).toBe(false);
  });

  it('requirement defaults to required unless the chain is explicitly listed', () => {
    const d = { eligibilityNotRequiredOn: [31337] };
    expect(eligibilityRequirement(d, 31337)).toBe('not-required');
    expect(eligibilityRequirement(d, 11155111)).toBe('required');
    expect(eligibilityRequirement({ eligibilityNotRequiredOn: 'all' } as never, 31337)).toBe('required');
  });

  it('assertEligible throws ELIGIBILITY_NOT_MET with the status only', () => {
    expect(assertEligible(ok('verified'), 'required', NOW, 300).status).toBe('verified');
    try {
      assertEligible(ok('blocked'), 'required', NOW, 300);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SettlementError);
      expect((e as SettlementError).code).toBe('ELIGIBILITY_NOT_MET');
      expect((e as SettlementError).message).toBe('eligibility not met: blocked');
    }
    expect(() => assertEligible(42, 'required', NOW, 300)).toThrow('eligibility not met: malformed');
  });

  it('property: authorizes() is true only for verified or (not-required, not-required)', () => {
    fc.assert(
      fc.property(fc.constantFrom(...ELIGIBILITY_STATUSES, 'Valid', ''), fc.constantFrom('required', 'not-required'), fc.integer({ min: 0, max: 1000 }), (status, req, age) => {
        const r = authorizes({ status, reason: 'r', source: 's', checkedAt: NOW - age }, req, NOW, 500);
        const expected = age <= 500 && (status === 'verified' || (status === 'not-required' && req === 'not-required'));
        return r === expected;
      }),
      { seed: 0xe11, numRuns: 1000 },
    );
  });
});
