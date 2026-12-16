// node --test scripts/qualification/tor-recovery/lib/rng.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeRng } from './rng.mjs';

test('the same seed and label replay the same stream; a different seed or label does not', () => {
  const take = (seed, label) => { const r = makeRng(seed, label); return Array.from({ length: 12 }, () => r.int(1000)); };
  assert.deepEqual(take('s', 'a'), take('s', 'a'));
  assert.notDeepEqual(take('s', 'a'), take('t', 'a'));
  assert.notDeepEqual(take('s', 'a'), take('s', 'b'));
});

test('int stays in range, covers the range, and pick returns members', () => {
  const r = makeRng('range', 'x');
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const v = r.int(7);
    assert.ok(Number.isInteger(v) && v >= 0 && v < 7);
    seen.add(v);
  }
  assert.equal(seen.size, 7);
  assert.equal(r.int(1), 0);
  assert.ok(['a', 'b', 'c'].includes(r.pick(['a', 'b', 'c'])));
});
