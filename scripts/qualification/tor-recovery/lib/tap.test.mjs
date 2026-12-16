import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTap } from './tap.mjs';

const sample = `TAP version 13
# Subtest: a
ok 1 - first thing
  ---
  duration_ms: 1.5
  ...
# Subtest: b
not ok 2 - gap # TODO owner X: add a note
  ---
  error: 'nested failure text'
  ...
# Subtest: c
not ok 3 - real failure
  ---
  duration_ms: 3
  ...
# Subtest: d
ok 4 - skipped one # SKIP no strace
1..4
# tests 4
# suites 0
# pass 1
# fail 1
# cancelled 0
# skipped 1
# todo 1
# duration_ms 1234.5
`;

test('counts, failures, todos with their owner notes, and duration are read from node:test TAP output', () => {
  const r = parseTap(sample);
  assert.deepEqual({ tests: r.tests, pass: r.pass, fail: r.fail, cancelled: r.cancelled, skipped: r.skipped, todo: r.todo, durationMs: r.durationMs }, { tests: 4, pass: 1, fail: 1, cancelled: 0, skipped: 1, todo: 1, durationMs: 1234.5 });
  assert.deepEqual(r.failures, ['real failure']);
  assert.deepEqual(r.todos, [{ name: 'gap', reason: 'owner X: add a note' }]);
  assert.deepEqual(r.skips, [{ name: 'skipped one', reason: 'no strace' }]);
});

test('output without a summary is reported as unparsed instead of as success', () => {
  const r = parseTap('TAP version 13\nok 1 - x\n');
  assert.equal(r.tests, undefined);
  assert.equal(r.complete, false);
});
