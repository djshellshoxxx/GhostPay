/**
 * Regression tests for the 2026-12-09 recovery qualification of PR #813 (lane G): findings from a seeded
 * campaign (seed 0x6d682026, 115 600 cases over every export; seed 0x1badc0de for BTC-1). The `findUnsafeAnchors`
 * findings are in web.ignored-raw-text.test.ts. Each test below failed on `d9dd04289`, the donor-equivalent recovery
 * commit, and passes after its fix. Findings and evidence: "Recovery qualification 2026-12-09" in
 * docs/audit-20261203.md.
 */
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { normalizeFeeRate } from './btc.js';
import { deriveInvoiceKeyRange } from './derive.js';
import { MetadataHardeningError } from './guard.js';
import { assertNoUserAddressFilter, dedupeLogs, pickLogFilter, pruneSeen, roleForRequest } from './scan.js';
import { SEED } from './testutil.testutil.js';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof MetadataHardeningError) return e.code;
    throw e;
  }
  return 'NO_THROW';
}

describe('SCAN-1: an owned address at any hex-digit offset of a topic is refused', () => {
  const me = '0x' + 'ab'.repeat(20);
  const body = 'ab'.repeat(20);
  const cases: Record<string, string> = {
    'in a 64-digit word, shifted by one digit': '0x' + '0'.repeat(23) + body + '0',
    'in a 64-digit word, shifted by three digits': '0x' + '0'.repeat(21) + body + '000',
    'odd-length value: address then one digit': '0x' + body + 'f',
    'odd-length value: one digit then address': '0x' + 'f' + body,
    'uppercase, shifted': '0X' + '0'.repeat(23) + body.toUpperCase() + '0',
  };
  for (const [name, topic] of Object.entries(cases)) {
    it(name, () => {
      expect(codeOf(() => assertNoUserAddressFilter({ topics: [null, topic] }, [me]))).toBe('POLICY_REJECTED');
      expect(codeOf(() => pickLogFilter({ topics: [topic] }, [me]))).toBe('POLICY_REJECTED');
      expect(roleForRequest('eth_getLogs', { topics: [null, null, [topic]] }, [me])).toBe('query');
    });
  }
  it('does not refuse a topic that merely resembles the address', () => {
    const near = '0x' + '0'.repeat(24) + 'ab'.repeat(19) + 'ac';
    expect(() => assertNoUserAddressFilter({ topics: [near] }, [me])).not.toThrow();
    expect(roleForRequest('eth_getLogs', { topics: [near] }, [me])).toBe('scan');
    expect(() => assertNoUserAddressFilter({ topics: ['0x' + '1'.repeat(64)] }, [me])).not.toThrow();
  });
});

describe('SCAN-2: `seen` is checked by brand, not by Symbol.toStringTag', () => {
  const logs = [{ blockNumber: 5, id: 'a' }];
  const forgedSet = { [Symbol.toStringTag]: 'Set' } as unknown as Set<string>;
  const forgedMap = { [Symbol.toStringTag]: 'Map' } as unknown as Map<string, bigint>;
  it('dedupeLogs: a forged tag or a Proxy of a Set or Map is INVALID_INPUT, never a TypeError', () => {
    expect(codeOf(() => dedupeLogs(logs, 0, forgedSet))).toBe('INVALID_INPUT');
    expect(codeOf(() => dedupeLogs(logs, 0, forgedMap))).toBe('INVALID_INPUT');
    expect(codeOf(() => dedupeLogs(logs, 0, new Proxy(new Set<string>(), {})))).toBe('INVALID_INPUT');
    expect(codeOf(() => dedupeLogs(logs, 0, new Proxy(new Map<string, bigint>(), {})))).toBe('INVALID_INPUT');
  });
  it('pruneSeen: a forged tag, a Proxy of a Map or a Set is INVALID_INPUT', () => {
    expect(codeOf(() => pruneSeen(forgedMap, 0))).toBe('INVALID_INPUT');
    expect(codeOf(() => pruneSeen(new Proxy(new Map<string, bigint>(), {}), 0))).toBe('INVALID_INPUT');
    expect(codeOf(() => pruneSeen(new Set() as unknown as Map<string, bigint>, 0))).toBe('INVALID_INPUT');
  });
  it('pruneSeen ignores an own iterator on the Map (it reads the intrinsic entries)', () => {
    const seen = new Map<string, bigint>([['k', 7n]]);
    Object.defineProperty(seen, Symbol.iterator, { value: () => { throw new TypeError('hostile iterator'); } });
    expect(pruneSeen(seen, 0)).toBe(1);
    expect(seen.size).toBe(0);
  });
  it('real and cross-realm Set and Map still work', () => {
    const foreignSet = vm.runInNewContext('new Set()') as Set<string>;
    const foreignMap = vm.runInNewContext('new Map()') as Map<string, bigint>;
    expect(dedupeLogs(logs, 0, new Set())).toHaveLength(1);
    expect(dedupeLogs(logs, 0, foreignSet)).toHaveLength(1);
    expect(foreignSet.has('a')).toBe(true);
    expect(dedupeLogs(logs, 0, foreignMap)).toHaveLength(1);
    expect(pruneSeen(foreignMap, 0)).toBe(1);
  });
});

describe('ID-3: the empty range obeys the same u32 bound as every other range', () => {
  it('from = 2^32 with count 0 is INVALID_INPUT; the last valid empty range and the full range still work', () => {
    expect(codeOf(() => deriveInvoiceKeyRange(SEED, 2 ** 32, 0))).toBe('INVALID_INPUT');
    expect(codeOf(() => deriveInvoiceKeyRange(SEED, 2 ** 32, 1))).toBe('INVALID_INPUT');
    expect(deriveInvoiceKeyRange(SEED, 0xffff_ffff, 0)).toEqual([]);
    expect(deriveInvoiceKeyRange(SEED, 0, 0)).toEqual([]);
    expect(deriveInvoiceKeyRange(SEED, 0xffff_ffff, 1)).toHaveLength(1);
  });
});

describe('BTC-1: normalizeFeeRate never returns below the input rate or the minimum rate', () => {
  // `Math.ceil(rate / step) * step` can land below `rate` when `step` is finer than the float grid at `rate`, and one
  // `+ step` does not help there (the addend is lost in rounding): campaign seed 0x1badc0de, 2026-12-09.
  it('a step finer than the float grid at the rate gives the rate itself, not a smaller number', () => {
    expect(normalizeFeeRate('regtest', 4_293_967_296, { step: 1e-9 })).toBeGreaterThanOrEqual(4_293_967_296);
    expect(normalizeFeeRate('signet', 9_007_199_254_740_992, { step: 1e-9 })).toBeGreaterThanOrEqual(9_007_199_254_740_992);
  });
  it('the same holds for minRate', () => {
    expect(normalizeFeeRate('regtest', 1, { step: 1e-9, minRate: 4_293_967_296 })).toBeGreaterThanOrEqual(4_293_967_296);
  });
  it('ordinary rates are unchanged', () => {
    expect(normalizeFeeRate('regtest', 1.3)).toBe(2);
    expect(normalizeFeeRate('regtest', 2.2, { step: 0.5 })).toBe(2.5);
    expect(normalizeFeeRate('regtest', 0.4, { minRate: 1 })).toBe(1);
  });
});
