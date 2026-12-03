// Seeded hostile-input fuzzing of scan checkpoint restore (localCheckpointStore.load over a tampered or corrupted
// storage slot). Oracle: load never throws; it yields undefined or a fully valid cursor that re-encodes to itself
// (save -> load round-trip); no prototype pollution; bounded time per input. A malformed reorg anchor with a valid
// nextBlock restores as an unanchored cursor by design (scanClient.test.ts "ignores corrupt data ..."), so the
// round-trip oracle covers what is restored, not whether a damaged anchor should be trusted.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { localCheckpointStore } from './scanClient';
import { checkpointSlot, type ViewingKeyLender } from './scanCursorSlot';
import type { ScanCursor } from '@ghostpay/chain-adapters';

const SEED = 0x5ca2_2026;
const CHAIN = 84532;
const KEY_ID = 'cd'.repeat(32);
const VK = new Uint8Array(32).fill(7);
const lender: ViewingKeyLender = (_keyId, use) => use(VK.slice());
const SLOT = checkpointSlot(VK, CHAIN, KEY_ID);

function memory(initial?: string) {
  const data = new Map<string, string>(initial === undefined ? [] : [[SLOT, initial]]);
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); }, data };
}

function valid(c: ScanCursor): void {
  expect(typeof c.nextBlock).toBe('bigint');
  expect(c.nextBlock >= 0n).toBe(true);
  if (c.last !== undefined) {
    expect(c.last.hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(c.last.number >= 0n).toBe(true);
  }
  // Round-trip: saving the restored cursor into an empty slot and loading it again yields the same cursor.
  const st = memory();
  localCheckpointStore(st, lender).save(CHAIN, KEY_ID, c);
  expect(localCheckpointStore(st, lender).load(CHAIN, KEY_ID)).toEqual(c);
}

function restore(text: string): ScanCursor | undefined {
  const started = performance.now();
  let out: ScanCursor | undefined;
  expect(() => { out = localCheckpointStore(memory(text), lender).load(CHAIN, KEY_ID); }).not.toThrow();
  expect(performance.now() - started).toBeLessThan(250);
  expect(Object.prototype).not.toHaveProperty('polluted');
  if (out !== undefined) valid(out);
  return out;
}

const HASH = '0x' + 'ab'.repeat(32);
const GOOD = { nextBlock: '101', last: { number: '100', hash: HASH } };

describe('scan checkpoint restore under hostile storage (seeded)', () => {
  it('genuine and minimal slots restore exactly', () => {
    expect(restore(JSON.stringify(GOOD))).toEqual({ nextBlock: 101n, last: { number: 100n, hash: HASH } });
    expect(restore(JSON.stringify({ nextBlock: '0' }))).toEqual({ nextBlock: 0n });
  });

  it('structural mutations of a genuine slot', () => {
    const HOSTILE: unknown[] = [null, true, 0, -0, -1, 1.5, 2 ** 53, 1e21, '', ' ', '01', '1e3', '0x10', '9'.repeat(21), '\u0661', '\u202e1', [], {}, { polluted: 1 }];
    const m = fc.tuple(fc.constantFrom('nextBlock', 'last', 'last.number', 'last.hash', 'extra', '__proto__'), fc.constantFrom(...HOSTILE, undefined)).map(([path, value]) => {
      const o = structuredClone(GOOD) as Record<string, unknown> & { last: Record<string, unknown> };
      const [a, b] = path.split('.') as [string, string | undefined];
      const target: Record<string, unknown> = b === undefined ? o : o.last;
      const key = b ?? a;
      if (value === undefined) delete target[key]; else Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
      return JSON.stringify(o);
    });
    fc.assert(fc.property(m, (t) => { restore(t); }), { seed: SEED, numRuns: 400 });
  });

  it('raw-text mutations, prototype keys, deep nesting and arbitrary text', () => {
    const text = fc.oneof(
      fc.tuple(fc.nat(), fc.constantFrom(JSON.stringify(GOOD), JSON.stringify({ nextBlock: '5' }))).map(([n, t]) => t.slice(0, n % (t.length + 1))),
      fc.constantFrom('null', '[]', '"101"', '{"__proto__":{"polluted":1},"nextBlock":"1"}', '{"nextBlock":"1","nextBlock":"2"}', `${'['.repeat(20_000)}${']'.repeat(20_000)}`, JSON.stringify(GOOD) + 'x', '\uFEFF' + JSON.stringify(GOOD)),
      fc.string({ unit: 'binary', maxLength: 200 }),
    );
    fc.assert(fc.property(text, (t) => { restore(t); }), { seed: SEED + 1, numRuns: 600 });
  });

  it('genuine cursors round-trip through save and load', () => {
    const cursor = fc.record({ nextBlock: fc.bigInt({ min: 0n, max: 10n ** 19n }), anchored: fc.boolean(), hash: fc.stringMatching(/^[0-9a-f]{64}$/) })
      .map(({ nextBlock, anchored, hash }): ScanCursor => (anchored && nextBlock > 0n ? { nextBlock, last: { number: nextBlock - 1n, hash: `0x${hash}` } } : { nextBlock }));
    fc.assert(fc.property(cursor, valid), { seed: SEED + 2, numRuns: 300 });
  });
});
