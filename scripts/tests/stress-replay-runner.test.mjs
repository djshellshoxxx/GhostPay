import assert from 'node:assert/strict';
import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Reporter from '../stress/reporter.mjs';
import { replayLaunchOptions } from '../stress/replay-launch.mjs';
import { disableRetries } from '../stress/replay-args.mjs';
import { redactDiagnostics } from '../stress/redact.mjs';

test('keeps retries disabled even when a caller supplies a retry override', () => {
  assert.deepEqual(disableRetries(['--workers=2', '--retries', '3', '--project=chromium']), [
    '--workers=2', '--project=chromium', '--retries=0',
  ]);
  assert.deepEqual(disableRetries(['--retries=5']), ['--retries=0']);
});

test('resolves each browser independently of a configured desktop Chromium', () => {
  const base = { executablePath: '/desktop/chrome', args: ['--no-sandbox', '--custom'] };
  for (const browser of ['firefox', 'webkit']) {
    assert.deepEqual(replayLaunchOptions(browser, base, undefined), {});
    assert.deepEqual(replayLaunchOptions(browser, base, '/local/' + browser), { executablePath: '/local/' + browser });
  }
  assert.deepEqual(replayLaunchOptions('chromium', base, undefined), base);
  assert.deepEqual(replayLaunchOptions('chromium', base, '/local/chrome'), {
    executablePath: '/local/chrome', args: ['--no-sandbox', '--custom', '--disable-gpu'],
  });
});

test('redacts key-like values without mangling browser executable paths', () => {
  assert.equal(redactDiagnostics('password=hunter2'), 'password=[redacted]');
  assert.equal(redactDiagnostics('backup password=my private phrase, other=kept'), 'backup password=[redacted], other=kept');
  assert.equal(redactDiagnostics('0x' + 'a'.repeat(40)), '[redacted]');
  const executable = '/home/agent/.cache/ms-playwright/firefox-1489/firefox/firefox';
  assert.equal(redactDiagnostics(executable), executable);
});

function testCase(id) {
  return {
    id,
    title: `case ${id}`,
    titlePath: () => ['suite', `case ${id}`],
    expectedStatus: 'passed',
    location: { file: `journey-${id}.spec.ts`, line: id },
    parent: { project: () => ({ name: 'chromium' }) },
  };
}

function runnerFor(resultsDir, fileSystem, chunks) {
  return new Reporter({
    resultsDir,
    fileSystem,
    stderr: { write: (chunk) => chunks.push(chunk) },
  });
}

test('writes each completed case durably to the configurable results directory', (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'ghostpay-stress-results-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const stderr = [];
  const reporter = runnerFor(resultsDir, undefined, stderr);
  reporter.onBegin({}, { allTests: () => [1, 2, 3] });
  reporter.onStepEnd(testCase(1), {}, { category: 'test.step', title: 'Confirm payment for 0x' + 'a'.repeat(40) });
  reporter.onStepEnd(testCase(1), {}, { category: 'pw:api', title: "locator.click('password=hunter2')" });
  reporter.onStepEnd(testCase(1), {}, { category: 'pw:api', title: 'locator.fill', error: { message: 'step failed' } });
  reporter.onStepEnd(testCase(1), {}, { category: 'test.step', title: 'Skipped action', annotations: [{ type: 'skip' }] });
  reporter.onTestEnd(testCase(1), { status: 'passed', retry: 0, duration: 12 });
  reporter.onTestEnd(testCase(2), { status: 'failed', retry: 0, duration: 13, error: { message: 'browser disconnected while password=' + 'b'.repeat(64) } });
  reporter.onTestEnd(testCase(3), { status: 'skipped', retry: 0, duration: 0 });
  const end = reporter.onEnd({ status: 'failed' });

  const records = readFileSync(join(resultsDir, 'cases.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(records.length, 3);
  assert.equal(records[0].lastCompletedStep, 'pw:api locator.click');
  assert.equal(records[1].failureKind, 'browser-disconnect');
  assert.equal('error' in records[1], false);
  assert.deepEqual(end, { status: 'failed' });
  const summary = stderr.map((line) => JSON.parse(line.replace(/^STRESS /, ''))).find((line) => line.type === 'stress-summary');
  assert.deepEqual({ completed: summary.completed, passed: summary.passed, failed: summary.failed, skipped: summary.skipped, unrun: summary.unrun }, {
    completed: 3, passed: 1, failed: 1, skipped: 1, unrun: 0,
  });
});

test('reports ENOSPC after several records, keeps earlier cases, and exits failed', (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'ghostpay-stress-full-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const stderr = [];
  const nativeFs = {
    openSync: (...args) => openSync(...args),
    mkdirSync: (...args) => mkdirSync(...args),
    writeSync: (...args) => {
      if (writes++ === 3) {
        const error = new Error('no space left on device');
        error.code = 'ENOSPC';
        throw error;
      }
      return writeSync(...args);
    },
    fsyncSync: (...args) => fsyncSync(...args),
    closeSync: (...args) => closeSync(...args),
  };
  let writes = 0;
  const reporter = runnerFor(resultsDir, nativeFs, stderr);
  reporter.onBegin({}, { allTests: () => [1, 2, 3, 4, 5, 6] });
  for (let id = 1; id <= 4; id += 1) reporter.onTestEnd(testCase(id), {
    status: id === 2 ? 'failed' : 'passed', retry: 0, duration: 5,
    ...(id === 2 ? { error: { message: 'page crashed while password=hunter2' } } : {}),
  });
  const end = reporter.onEnd({ status: 'passed' });

  const records = readFileSync(join(resultsDir, 'cases.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(records.length, 3);
  assert.equal(records[1].failureKind, 'page-crash');
  assert.equal(JSON.stringify(records).includes('hunter2'), false);
  assert.deepEqual(end, { status: 'failed' });
  const events = stderr.map((line) => JSON.parse(line.replace(/^STRESS /, '')));
  assert.ok(events.some((line) => line.type === 'stress-results-write-failed' && line.code === 'ENOSPC'));
  assert.equal(readFileSync(join(resultsDir, 'cases.jsonl'), 'utf8').includes('hunter2'), false);
  const summary = events.find((line) => line.type === 'stress-summary');
  assert.equal(JSON.stringify(events).includes('hunter2'), false);
  assert.deepEqual({ completed: summary.completed, passed: summary.passed, failed: summary.failed, skipped: summary.skipped, unrun: summary.unrun, storageError: summary.storageError }, {
    completed: 4, passed: 3, failed: 1, skipped: 0, unrun: 2, storageError: 'ENOSPC',
  });
});

test('refuses clean and incomplete prior case output without changing any bytes', (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'ghostpay-stress-reused-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const path = join(resultsDir, 'cases.jsonl');
  for (const prior of ['{"type":"case","status":"passed"}\n', '{"type":"case"', '']) {
    const fd = openSync(path, 'w');
    writeSync(fd, prior);
    closeSync(fd);
    const stderr = [];
    const reporter = runnerFor(resultsDir, undefined, stderr);
    reporter.onBegin({}, { allTests: () => [1] });
    reporter.onTestEnd(testCase(1), { status: 'passed', retry: 0, duration: 5 });
    assert.deepEqual(reporter.onEnd({ status: 'passed' }), { status: 'failed' });
    assert.equal(readFileSync(path, 'utf8'), prior);
    const events = stderr.map((line) => JSON.parse(line.replace(/^STRESS /, '')));
    assert.ok(events.some((event) => event.type === 'stress-results-write-failed' && event.code === 'EEXIST'));
  }
});

test('reports only the fsynced prefix across every partial-record byte boundary', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ghostpay-stress-short-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const controlDir = join(root, 'control');
  const control = runnerFor(controlDir, undefined, []);
  control.onBegin({}, { allTests: () => [1, 2] });
  for (const id of [1, 2]) control.onTestEnd(testCase(id), { status: 'passed', retry: 0, duration: 5 });
  assert.deepEqual(control.onEnd({ status: 'passed' }), { status: 'passed' });
  const complete = readFileSync(join(controlDir, 'cases.jsonl'));
  const firstEnd = complete.indexOf(10) + 1;
  const firstRecord = complete.subarray(0, firstEnd);
  const secondRecord = complete.subarray(firstEnd);

  for (let partial = 0; partial < secondRecord.length; partial += 1) {
    const resultsDir = join(root, String(partial));
    const stderr = [];
    let writes = 0;
    let syncs = 0;
    const reporter = runnerFor(resultsDir, {
      openSync, mkdirSync, closeSync,
      writeSync: (fd, bytes, offset, length) => {
        writes += 1;
        return writeSync(fd, bytes, offset, writes === 2 ? partial : length);
      },
      fsyncSync: (fd) => { syncs += 1; fsyncSync(fd); },
    }, stderr);
    reporter.onBegin({}, { allTests: () => [1, 2, 3] });
    for (const id of [1, 2, 3]) reporter.onTestEnd(testCase(id), { status: 'passed', retry: 0, duration: 5 });
    assert.deepEqual(reporter.onEnd({ status: 'passed' }), { status: 'failed' }, `partial=${partial}`);
    const output = readFileSync(join(resultsDir, 'cases.jsonl'));
    assert.deepEqual(output, Buffer.concat([firstRecord, secondRecord.subarray(0, partial)]));
    assert.equal(writes, 2);
    assert.equal(syncs, 1);
    const summary = stderr.map((line) => JSON.parse(line.replace(/^STRESS /, '')))
      .find((event) => event.type === 'stress-summary');
    assert.deepEqual({ committedRecords: summary.committedRecords, committedBytes: summary.committedBytes, uncommittedTail: summary.uncommittedTail }, {
      committedRecords: 1, committedBytes: firstEnd, uncommittedTail: true,
    });
    assert.equal(summary.completed, 3);
    const reopened = runnerFor(resultsDir, undefined, []);
    reopened.onBegin({}, { allTests: () => [1] });
    reopened.onTestEnd(testCase(1), { status: 'passed', retry: 0, duration: 5 });
    assert.deepEqual(reopened.onEnd({ status: 'passed' }), { status: 'failed' });
    assert.deepEqual(readFileSync(join(resultsDir, 'cases.jsonl')), output);
  }
});

test('does not commit a complete JSON line whose fsync failed', (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'ghostpay-stress-sync-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const stderr = [];
  let syncs = 0;
  const reporter = runnerFor(resultsDir, {
    openSync, mkdirSync, closeSync, writeSync,
    fsyncSync: (fd) => {
      if (++syncs === 2) throw Object.assign(new Error('synthetic fsync failure'), { code: 'EIO' });
      fsyncSync(fd);
    },
  }, stderr);
  reporter.onBegin({}, { allTests: () => [1, 2, 3] });
  for (const id of [1, 2, 3]) reporter.onTestEnd(testCase(id), { status: 'passed', retry: 0, duration: 5 });
  assert.deepEqual(reporter.onEnd({ status: 'passed' }), { status: 'failed' });
  const output = readFileSync(join(resultsDir, 'cases.jsonl'));
  const summary = stderr.map((line) => JSON.parse(line.replace(/^STRESS /, '')))
    .find((event) => event.type === 'stress-summary');
  assert.equal(output.toString().trim().split('\n').length, 2);
  assert.equal(summary.committedRecords, 1);
  assert.equal(summary.committedBytes, output.indexOf(10) + 1);
  assert.equal(summary.uncommittedTail, true);
  assert.equal(summary.completed, 3);
  assert.equal(summary.storageError, 'EIO');
  assert.deepEqual(JSON.parse(output.subarray(0, summary.committedBytes).toString()), {
    type: 'case', title: 'suite › case 1', file: 'journey-1.spec.ts', line: 1,
    project: 'chromium', attempt: 0, status: 'passed', durationMs: 5, lastCompletedStep: null,
  });
});

test('fails on close errors without mislabeling the already fsynced prefix', (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'ghostpay-stress-close-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const stderr = [];
  const reporter = runnerFor(resultsDir, {
    openSync, mkdirSync, writeSync, fsyncSync,
    closeSync: (fd) => {
      closeSync(fd);
      throw Object.assign(new Error('synthetic close failure'), { code: 'EIO' });
    },
  }, stderr);
  reporter.onBegin({}, { allTests: () => [1] });
  reporter.onTestEnd(testCase(1), { status: 'passed', retry: 0, duration: 5 });
  assert.deepEqual(reporter.onEnd({ status: 'passed' }), { status: 'failed' });
  const summary = stderr.map((line) => JSON.parse(line.replace(/^STRESS /, '')))
    .find((event) => event.type === 'stress-summary');
  assert.equal(summary.committedRecords, 1);
  assert.equal(summary.committedBytes, readFileSync(join(resultsDir, 'cases.jsonl')).length);
  assert.equal(summary.uncommittedTail, false);
  assert.equal(summary.storageError, 'EIO');
});
