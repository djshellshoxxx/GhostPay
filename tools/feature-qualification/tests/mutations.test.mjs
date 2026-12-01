import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { MUTATIONS, applyMutation, assessSensitivity, countAssertionFailures } from '../lib/mutations.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
test('each negative control changes exactly one expected source expression without editing disk', () => {
  assert.equal(MUTATIONS.length, 4);
  for (const mutation of MUTATIONS) {
    const path = resolve(root, mutation.source);
    const before = readFileSync(path, 'utf8');
    const changed = applyMutation(mutation.id, before);
    assert.notEqual(changed, before.replaceAll('\r\n', '\n'));
    assert.ok(changed.includes(mutation.replacement));
    assert.equal(readFileSync(path, 'utf8'), before);
  }
});
test('sensitivity needs both a healthy pass and a real selected assertion failure', () => {
  const healthy = { processStatus: 'passed', status: 'passed', assertions: 2 };
  const killed = { processStatus: 'failed', status: 'failed', failedAssertions: 1 };
  assert.equal(assessSensitivity(healthy, killed, true), 'detected');
  assert.equal(assessSensitivity({ ...healthy, processStatus: 'timed-out' }, killed, true), 'blocked');
  for (const assertions of [undefined, NaN, 0, -1, 1.5])
    assert.equal(assessSensitivity({ ...healthy, assertions }, killed, true), 'blocked');
  assert.equal(assessSensitivity(healthy, { ...killed, failedAssertions: 0 }, true), 'blocked');
  assert.equal(assessSensitivity(healthy, { ...killed, processStatus: 'timed-out' }, true), 'blocked');
  assert.equal(assessSensitivity(healthy, killed, false), 'blocked');
  assert.equal(assessSensitivity(healthy, healthy, true), 'missed');
});
test('unknown, stale, absent and ambiguous mutation targets refuse instead of certifying sensitivity', () => {
  assert.throws(() => applyMutation('constructor', 'anything'), /MUTATION/);
  assert.throws(() => applyMutation('missing', 'anything'), /MUTATION/);
  for (const mutation of MUTATIONS) {
    assert.throws(() => applyMutation(mutation.id, 'different source'), /MUTATION/);
    assert.throws(() => applyMutation(mutation.id, mutation.original.repeat(2)), /MUTATION/);
  }
});
test('only selected explicit assertion errors prove detection; hook timeouts and crashes do not', () => {
  const report = { testResults: [{ assertionResults: [
    { fullName: '[one] wrong result', status: 'failed', failureMessages: ['AssertionError: expected 1 to be 2\n at test.ts:1'] },
    ...['TypeError: x is undefined', 'Error: Test timed out in 45000ms.', 'Error: Hook timed out', 'Error: Property failed'].map((message) =>
      ({ fullName: '[one] unavailable', status: 'failed', failureMessages: [message] })),
    { fullName: '[other] wrong result', status: 'failed', failureMessages: ['AssertionError: expected false to be true'] },
  ] }] };
  assert.equal(countAssertionFailures(report, '[one]'), 1);
  assert.equal(countAssertionFailures(null, '[one]'), 0);
});
