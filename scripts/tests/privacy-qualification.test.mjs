import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateTestReport, summarizeLane } from '../privacy-test-lanes.mjs';

const report = () => ({
  success: true, numTotalTests: 2, numPassedTests: 2, numFailedTests: 0,
  numPendingTests: 0, numTodoTests: 0,
  testResults: [{ name: '/repo/src/required.test.ts', status: 'passed', assertionResults: [
    { title: 'valid input', fullName: 'boundary valid input', status: 'passed' },
    { title: 'reject altered input', fullName: 'boundary reject altered input', status: 'passed' },
  ] }],
});

test('accepts actual assertions from a required file, not only a success flag', () => {
  assert.equal(validateTestReport(report(), ['required.test.ts']).passed, 2);
});
for (const [name, mutate] of [
  ['empty assertions', r => { r.testResults[0].assertionResults = []; }],
  ['missing required file', r => { r.testResults[0].name = '/repo/src/unrelated.test.ts'; }],
  ['skipped assertion', r => { r.testResults[0].assertionResults[1].status = 'pending'; }],
  ['todo assertion', r => { r.testResults[0].assertionResults[1].status = 'todo'; }],
  ['failure hidden by success', r => { r.numFailedTests = 1; }],
  ['skip hidden by success', r => { r.numPendingTests = 1; }],
  ['todo hidden by success', r => { r.numTodoTests = 1; }],
  ['inflated pass count', r => { r.numPassedTests = 900; }],
  ['inflated total', r => { r.numTotalTests = 900; }],
  ['failed file', r => { r.testResults[0].status = 'failed'; }],
  ['missing assertion result', r => { delete r.testResults[0].assertionResults; }],
]) {
  test(`refuses ${name}`, () => {
    const r = report(); mutate(r);
    assert.throws(() => validateTestReport(r, ['required.test.ts']));
  });
}
test('passing functional results never establish completion or security certification', () => {
  const result = summarizeLane('p13-fhe', [{ status: 'passed', passed: 2 }], 'same', 'same');
  assert.equal(result.status, 'passed');
  assert.equal(result.featureComplete, false);
  assert.equal(result.securityCertified, false);
});
test('an unchanged HEAD cannot hide source modifications during execution', () => {
  assert.equal(summarizeLane('p13-fhe', [{ status: 'passed', passed: 2 }], 'before', 'after').status, 'source-changed');
});
test('an absent group or a failed required group cannot yield a passing lane', () => {
  assert.equal(summarizeLane('p12-disclosure', [], 'same', 'same').status, 'blocked');
  assert.equal(summarizeLane('p12-disclosure', [{ status: 'failed', passed: 0 }], 'same', 'same').status, 'failed');
});
test('an explicit lane pattern counts only selected assertions and discloses exclusions', () => {
  const r = report(); r.numPassedTests = 1; r.numPendingTests = 1;
  r.testResults[0].assertionResults[1].status = 'skipped';
  assert.deepEqual(validateTestReport(r, ['required.test.ts'], 'valid input'),
    { passed: 1, files: ['/repo/src/required.test.ts'], skipped: 0, excluded: 1 });
});
test('pattern selection never excuses a skipped required assertion', () => {
  const r = report(); r.numPassedTests = 1; r.numPendingTests = 1;
  r.testResults[0].assertionResults[0].status = 'skipped';
  assert.throws(() => validateTestReport(r, ['required.test.ts'], 'valid input'));
});
test('a pattern that matches no executed assertion cannot pass', () => {
  assert.throws(() => validateTestReport(report(), ['required.test.ts'], 'absent security case'));
});
test('an early prerequisite failure removes a previous passing summary', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ghostpay-lane-summary-'));
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=Synthetic fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '--quiet', '-m', 'Fixture'], { cwd: repo });
    const output = join(repo, 'results'); mkdirSync(output);
    const previous = join(output, 'summary.json');
    writeFileSync(previous, JSON.stringify({ status: 'passed', assertionsPassed: 900 }));
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('../privacy-test-lanes.mjs', import.meta.url)),
      'p13-fhe', '--repo', repo, '--out', output], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Install the pinned workspace dependencies first/);
    assert.equal(existsSync(previous), false);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
