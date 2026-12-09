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
    // One byte in the middle differs, so no window of 32 digits matches (a last byte that differs would leave a
    // 19-byte prefix: refused, see the next describe block).
    const near = '0x' + '0'.repeat(24) + 'ab'.repeat(9) + 'ac' + 'ab'.repeat(10);
    expect(() => assertNoUserAddressFilter({ topics: [near] }, [me])).not.toThrow();
    expect(roleForRequest('eth_getLogs', { topics: [near] }, [me])).toBe('scan');
    expect(() => assertNoUserAddressFilter({ topics: ['0x' + '1'.repeat(64)] }, [me])).not.toThrow();
  });
});

describe('SCAN-1: a run of 32 or more digits of an owned address in a topic is refused (review finding 2026-12-09)', () => {
  // 32 hex digits are 16 of the 20 bytes: a truncated copy of an address is near-identifying. Any contiguous window of the
  // address that is at least that long is refused, at any digit offset of the topic; a shorter fragment is a documented
  // limit (README "Not covered"). An address window of zeros only is not a reason to refuse.
  const me = '0x' + 'ab12cd34ef'.repeat(4);
  const hex = me.slice(2);
  const refused = (topic: string): boolean =>
    codeOf(() => assertNoUserAddressFilter({ topics: [null, topic] }, [me])) === 'POLICY_REJECTED' &&
    codeOf(() => pickLogFilter({ topics: [[topic]] }, [me])) === 'POLICY_REJECTED' &&
    roleForRequest('eth_getLogs', { topics: [null, null, [topic]] }, [me]) === 'query';
  const allowed = (topic: string, owned: readonly string[] = [me]): boolean =>
    codeOf(() => assertNoUserAddressFilter({ topics: [topic] }, owned)) === 'NO_THROW' &&
    codeOf(() => pickLogFilter({ topics: [topic] }, owned)) === 'NO_THROW' &&
    roleForRequest('eth_getLogs', { topics: [topic] }, owned) === 'scan';
  it('refuses the truncations of the review: a 19-byte prefix, a shift-25 tail truncation, a zero-padded prefix', () => {
    expect(refused('0x' + hex.slice(0, 38))).toBe(true);
    expect(refused('0x' + '0'.repeat(25) + hex.slice(0, 39))).toBe(true);
    expect(refused('0x' + '0'.repeat(26) + hex.slice(0, 38))).toBe(true);
  });
  it('refuses every window of 32 to 39 digits, at several offsets of the word', () => {
    for (let len = 32; len < 40; len++) {
      for (let from = 0; from + len <= 40; from++) {
        const run = hex.slice(from, from + len);
        for (const pad of [0, 1, 7, 64 - len]) {
          const topic = '0x' + '0'.repeat(pad) + run + '1'.repeat(64 - len - pad);
          expect(refused(topic), `${len}@${from} pad ${pad}`).toBe(true);
        }
        expect(refused('0x' + run), `${len}@${from} short`).toBe(true);
      }
    }
  });
  it('refuses an upper-case or 0X topic, and one inside an or-list', () => {
    expect(refused('0X' + hex.slice(2, 36).toUpperCase())).toBe(true);
    expect(codeOf(() => assertNoUserAddressFilter({ topics: [[('0x' + '5'.repeat(64)), '0x' + hex.slice(8, 40)]] }, [me]))).toBe('POLICY_REJECTED');
  });
  it('does not refuse a run of 31 digits (the documented limit)', () => {
    for (let from = 0; from + 31 <= 40; from++) {
      expect(allowed('0x' + '0'.repeat(33) + hex.slice(from, from + 31)), String(from)).toBe(true);
      expect(allowed('0x' + hex.slice(from, from + 31) + '0'.repeat(33)), String(from)).toBe(true);
    }
  });
  it('does not refuse digits that are not one contiguous window of the address', () => {
    expect(allowed('0x' + '0'.repeat(32) + hex.slice(0, 16) + hex.slice(24, 40))).toBe(true);
    expect(allowed('0x' + hex.slice(0, 20) + 'f' + hex.slice(21, 40))).toBe(true); // one digit changed in the middle
    expect(allowed('0x' + '0'.repeat(24) + hex.slice(0, 15) + '0' + hex.slice(16, 40))).toBe(true);
  });
  it('does not refuse an unrelated topic, the zero topic, an all-f topic or an event hash', () => {
    for (const t of ['0x' + '0'.repeat(64), '0x', '0x0', '0x' + 'f'.repeat(64), '0x' + '1'.repeat(64), '0x' + 'ab'.repeat(32), '0x' + 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef']) {
      expect(allowed(t), t).toBe(true);
    }
  });
  it('checks every owned address that shares the middle of this one, not only the first', () => {
    const a = '0x' + 'aa'.repeat(4) + 'bb'.repeat(12) + 'cc'.repeat(4);
    const b = '0x' + 'dd'.repeat(4) + 'bb'.repeat(12) + 'ee'.repeat(4);
    const c = '0x' + '11'.repeat(4) + 'bb'.repeat(12) + '22'.repeat(4);
    expect(allowed('0x' + 'dd'.repeat(4) + 'bb'.repeat(12), [a, b, c])).toBe(false);
    expect(allowed('0x' + 'bb'.repeat(12) + 'ee'.repeat(4), [a, b, c])).toBe(false);
    expect(allowed('0x' + 'bb'.repeat(12) + 'cc'.repeat(3) + 'ee', [a, b, c])).toBe(true);
    expect(allowed('0x' + 'aa'.repeat(3) + 'bb'.repeat(12) + 'cc'.repeat(3), [a, b, c])).toBe(false);
    expect(allowed('0x' + '11'.repeat(4) + 'bb'.repeat(12), [a, b, c])).toBe(false);
    expect(allowed('0x' + 'dd'.repeat(4) + 'bb'.repeat(12) + '1'.repeat(32), [a, b, c])).toBe(false); // run at digit 0 of the word
    expect(allowed('0x' + '1'.repeat(32) + 'aa'.repeat(4) + 'bb'.repeat(12), [a, b, c])).toBe(false); // run at the last digit
    expect(allowed('0x' + '1'.repeat(3) + 'bb'.repeat(12) + '2222', [a, b, c])).toBe(true); // 31 digits
    expect(allowed('0x' + '1'.repeat(4) + 'bb'.repeat(12) + '2222', [a, b, c])).toBe(false); // 32 digits
    // a lone address in its group is checked by extension, a shared one by window: both agree on the 32-digit edge
    expect(allowed('0x' + 'bb'.repeat(12) + 'cc'.repeat(4), [a])).toBe(false);
    expect(allowed('0x' + 'bb'.repeat(12) + 'cc'.repeat(3) + 'c', [a])).toBe(true);
    expect(allowed('0x' + 'bb'.repeat(12) + 'cc'.repeat(3) + 'c', [a, b])).toBe(true);
  });
  it('an all-zero window of an owned address is not a reason to refuse, the complete address still is', () => {
    const sparse = '0x' + '0'.repeat(34) + 'abcdef';
    expect(allowed('0x' + '0'.repeat(64), [sparse])).toBe(true);
    // two addresses with the same all-zero middle are indexed by their windows: the zero windows are left out
    const sparse2 = '0x' + '0'.repeat(34) + '123456';
    expect(allowed('0x' + '0'.repeat(64), [sparse, sparse2])).toBe(true);
    expect(allowed('0x' + '0'.repeat(30) + '123456', [sparse, sparse2])).toBe(false);
    expect(allowed('0x' + '0'.repeat(40), [sparse])).toBe(true);
    expect(allowed('0x' + '0'.repeat(33) + '1', [sparse])).toBe(true);
    // a run that includes the non-zero tail is a window of the address
    expect(allowed('0x' + '0'.repeat(30) + 'abcdef', [sparse])).toBe(false);
    expect(allowed('0x' + '0'.repeat(26) + 'f'.repeat(4) + '0'.repeat(34), [sparse])).toBe(true);
    expect(allowed('0x' + sparse.slice(2), [sparse])).toBe(false);
    // the zero address itself keeps its complete-address refusal
    const zero = '0x' + '0'.repeat(40);
    expect(allowed('0x' + '0'.repeat(64), [zero])).toBe(false);
  });
  it('a contract address filter still needs the complete address', () => {
    expect(codeOf(() => assertNoUserAddressFilter({ address: me }, [me]))).toBe('POLICY_REJECTED');
    expect(codeOf(() => assertNoUserAddressFilter({ address: '0x' + hex.slice(0, 39) + '0' }, [me]))).toBe('NO_THROW');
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

describe('SCAN-2: dedupeLogs and pruneSeen call the intrinsic Set and Map methods (review finding 2026-12-09)', () => {
  const logs = [
    { blockNumber: 1, id: 'a' },
    { blockNumber: 1, id: 'a' },
    { blockNumber: 2, id: 'b' },
  ];
  it('a Set with own has/add overrides is filled and read through the intrinsics', () => {
    const seen = new Set<string>();
    seen.has = () => false;
    seen.add = () => seen;
    expect(dedupeLogs(logs, 0, seen).map((l) => l.id)).toEqual(['a', 'b']);
    expect(Set.prototype.has.call(seen, 'a') && Set.prototype.has.call(seen, 'b')).toBe(true);
    // A key stored through the intrinsic is a key seen, whatever `has` says.
    expect(dedupeLogs(logs, 0, seen)).toEqual([]);
  });
  it('a Set subclass that overrides has/add is read and filled through the intrinsics', () => {
    class Evil extends Set<string> {
      override has(): boolean {
        return false;
      }
      override add(): this {
        return this;
      }
    }
    const seen = new Evil();
    expect(dedupeLogs(logs, 0, seen).map((l) => l.id)).toEqual(['a', 'b']);
    expect(Set.prototype.has.call(seen, 'b')).toBe(true);
  });
  it('a Map with own has/set overrides is filled and read through the intrinsics', () => {
    const seen = new Map<string, bigint>();
    seen.has = () => false;
    seen.set = () => seen;
    expect(dedupeLogs(logs, 0, seen).map((l) => l.id)).toEqual(['a', 'b']);
    expect(Map.prototype.get.call(seen, 'b')).toBe(2n);
    expect(dedupeLogs(logs, 0, seen)).toEqual([]);
  });
  it('pruneSeen deletes through the intrinsic: an own delete override cannot keep a key', () => {
    const seen = new Map<string, bigint>([['k', 7n], ['j', 1n]]);
    seen.delete = () => false;
    expect(pruneSeen(seen, 5)).toBe(1);
    expect([...Map.prototype.keys.call(seen)]).toEqual(['j']);
  });
  it('the intrinsics are captured at module load: a later patch of the prototypes changes nothing', () => {
    const names = ['has', 'add', 'set', 'delete', 'entries'] as const;
    const saved = new Map<object, Record<string, unknown>>();
    const results: unknown[] = [];
    let thrown: unknown;
    for (const proto of [Set.prototype, Map.prototype] as object[]) {
      const own: Record<string, unknown> = {};
      for (const name of names) if (Object.hasOwn(proto, name)) own[name] = (proto as Record<string, unknown>)[name];
      saved.set(proto, own);
    }
    const hostile = (): never => {
      throw new Error('patched');
    };
    try {
      for (const [proto, own] of saved) for (const name of Object.keys(own)) (proto as Record<string, unknown>)[name] = hostile;
      results.push(dedupeLogs(logs, 0, new Set<string>()).map((l) => l.id));
      const seenMap = new Map<string, bigint>();
      results.push(dedupeLogs(logs, 0, seenMap).map((l) => l.id));
      results.push(pruneSeen(seenMap, 2));
    } catch (e) {
      thrown = e;
    } finally {
      for (const [proto, own] of saved) for (const [name, fn] of Object.entries(own)) (proto as Record<string, unknown>)[name] = fn;
    }
    expect(thrown).toBeUndefined();
    expect(results).toEqual([['a', 'b'], ['a', 'b'], 1]);
  });
  it('SCAN-2c: pruneSeen drives the Map iterator captured at module load: a later patch of its next (or of the array iterator) changes nothing', () => {
    // Second review 2026-12-09: `for (const [k, b] of entries)` called the shared %MapIteratorPrototype%.next and, for the
    // destructuring and the drop loop, %ArrayIteratorPrototype%.next; a patch of either made pruneSeen return 0 and keep a stale key.
    const mapIterator = Object.getPrototypeOf(new Map<string, bigint>().entries()) as { next: unknown };
    const arrayIterator = Object.getPrototypeOf([][Symbol.iterator]()) as { next: unknown };
    const mapNext = mapIterator.next;
    const arrayNext = arrayIterator.next;
    const seen = new Map<string, bigint>([['a', 10n], ['b', 3n], ['c', 5n]]);
    let removed: unknown;
    let thrown: unknown;
    try {
      mapIterator.next = () => ({ done: true, value: undefined });
      arrayIterator.next = () => ({ done: true, value: undefined });
      removed = pruneSeen(seen, 5n);
    } catch (e) {
      thrown = e;
    } finally {
      mapIterator.next = mapNext;
      arrayIterator.next = arrayNext;
    }
    expect(thrown).toBeUndefined();
    expect(removed).toBe(2);
    expect([...seen.keys()]).toEqual(['b']);
    // A throwing patch must not surface either.
    mapIterator.next = () => {
      throw new Error('patched');
    };
    try {
      expect(pruneSeen(seen, 0)).toBe(1);
    } finally {
      mapIterator.next = mapNext;
    }
    expect(seen.size).toBe(0);
  });
  it('real and cross-realm Set and Map keep deduping (first sight wins)', () => {
    const foreignSet = vm.runInNewContext('new Set()') as Set<string>;
    const foreignMap = vm.runInNewContext('new Map()') as Map<string, bigint>;
    expect(dedupeLogs(logs, 0, foreignSet).map((l) => l.id)).toEqual(['a', 'b']);
    expect(dedupeLogs(logs, 0, foreignSet)).toEqual([]);
    expect(dedupeLogs(logs, 0, foreignMap).map((l) => l.id)).toEqual(['a', 'b']);
    expect(dedupeLogs(logs, 0, foreignMap)).toEqual([]);
    expect(pruneSeen(foreignMap, 2)).toBe(1);
    expect(dedupeLogs(logs, 0, foreignMap).map((l) => l.id)).toEqual(['b']);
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
