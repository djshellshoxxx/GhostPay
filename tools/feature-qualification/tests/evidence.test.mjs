import assert from 'node:assert/strict';
import { test } from 'node:test';
import { interpretVitest, safeRepositoryFile } from '../lib/evidence.mjs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
test('report checks only selected feature assertions and never counts empty/skip as pass', () => {
  const data = { success: true, testResults: [{ assertionResults: [
    { fullName: '[one] exact bytes', status: 'passed' },
    { fullName: '[other] irrelevant', status: 'pending' },
  ] }] };
  assert.deepEqual(interpretVitest(data, '[one]'), { status: 'passed', assertions: 1, skippedAssertions: 0, failedAssertions: 0 });
  assert.equal(interpretVitest(data, '[missing]').status, 'blocked');
  data.testResults[0].assertionResults[0].status = 'pending';
  assert.equal(interpretVitest(data, '[one]').status, 'blocked');
  data.testResults[0].assertionResults[0].status = 'failed';
  assert.equal(interpretVitest(data, '[one]').status, 'failed');
});

test('malformed, failed-run, or unknown report status cannot become passing evidence', () => {
  for (const data of [null, {}, { success: true }, { success: true, testResults: [] },
    { success: false, testResults: [{ assertionResults: [{ fullName: '[one] x', status: 'passed' }] }] },
    { success: true, testResults: [{ assertionResults: [{ fullName: '[one] x', status: 'mystery' }] }] }]) {
    assert.notEqual(interpretVitest(data, '[one]').status, 'passed');
  }
});

test('registry paths cannot traverse or select arbitrary files outside the repository', () => {
  assert.ok(safeRepositoryFile(root, 'package.json').endsWith('package.json'));
  for (const bad of ['../package.json', '/etc/passwd', 'C:/Windows/win.ini', 'tools/../package.json', 'https://a.test/x', 'missing.txt']) {
    assert.throws(() => safeRepositoryFile(root, bad), /PATH/);
  }
});
