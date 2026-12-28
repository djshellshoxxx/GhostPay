import { describe, expect, it } from 'vitest';
import { validateFriendlyPolicy, type FriendlyPolicy } from './policy.js';

const base: FriendlyPolicy = {
  name: 'Savings',
  destination: '0x1111111111111111111111111111111111111111',
  timeLockSeconds: 2n * 86400n,
  spendLimits: [
    {
      token: '0x0000000000000000000000000000000000000000',
      symbol: 'ETH',
      decimals: 18,
      limit: 1_000_000_000_000_000_000n,
      windowSeconds: 86400n,
    },
  ],
};

describe('ux-privacy policy CONTROL_RE hardening regressions (2026-12-27)', () => {
  it('rejects LRM, RLM, ALM, ZWSP, BOM, and Unicode tag characters in policy name', () => {
    for (const ch of ['\u200e', '\u200f', '\u061c', '\u200b', '\ufeff', '\u{e0001}']) {
      const res = validateFriendlyPolicy({ ...base, name: `safe${ch}name` });
      expect(res.ok, ch).toBe(false);
    }
  });
});
