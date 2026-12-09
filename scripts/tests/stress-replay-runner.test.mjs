import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync,
  symlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { captureBrowserRun } from '../stress/diagnostics.mjs';
import Reporter from '../stress/reporter.mjs';
import { replayLaunchOptions } from '../stress/replay-launch.mjs';
import {
  ReplayArgsError, disableRetries, parseJournalTabsArgs, parseWorkerCount, validateReplayArgs,
} from '../stress/replay-args.mjs';
import { redactDiagnostics } from '../stress/redact.mjs';
import { finalExitCode, verifyResultsDir } from '../stress/results.mjs';

const REPORTER_PATH = fileURLToPath(new URL('../stress/reporter.mjs', import.meta.url));
const RUNNER_PATH = fileURLToPath(new URL('../stress/run-browser.mjs', import.meta.url));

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

// ---------------------------------------------------------------------------------------------------------------------
// D1 regressions (written red first against the recovered donor code; see docs/handoffs/.../D1-stress-replay-runner.md).
// ---------------------------------------------------------------------------------------------------------------------

test('redacts JSON-quoted, bearer and wallet-secret fields, not just key=value pairs', () => {
  for (const [input, expected] of [
    ['{"password":"hunter2","x":1}', '{"password":[redacted],"x":1}'],
    ["{'secret': 'abc123xyz', 'ok': 1}", "{'secret': [redacted], 'ok': 1}"],
    ['mnemonic=abandon abandon abandon, next=kept', 'mnemonic=[redacted], next=kept'],
    ['seed phrase: one two three', 'seed phrase: [redacted]'],
    ['token=abcd1234', 'token=[redacted]'],
    ['api_key = sk-live-1234', 'api_key = [redacted]'],
    ['Authorization: Bearer abcdefghijklmnop.qrstuv', 'Authorization: [redacted]'],
    ['sent Bearer abcdefghijklmnop.qrstuv upstream', 'sent Bearer [redacted] upstream'],
  ]) {
    assert.equal(redactDiagnostics(input), expected, input);
    assert.equal(redactDiagnostics(input).includes('hunter2'), false);
  }
});

test('scrubs home and repository paths and secret-named environment values when given a context', () => {
  const context = {
    home: '/home/alice', root: '/home/alice/work/GhostPay',
    env: { GHOSTPAY_SIGNING_TOKEN: 'tok-9f8e7d6c5b', API_KEY: 'k', PATH: '/usr/bin:/home/alice/bin', HOME: '/home/alice', SHORT_SECRET: 'abc' },
  };
  assert.equal(redactDiagnostics('at /home/alice/work/GhostPay/apps/web/e2e/a.spec.ts:3', 1000, context), 'at <repo>/apps/web/e2e/a.spec.ts:3');
  assert.equal(redactDiagnostics('cache /home/alice/.cache/pw/chrome', 1000, context), 'cache ~/.cache/pw/chrome');
  assert.equal(redactDiagnostics('a /home/alice2/x and /home/alicexyz', 1000, context), 'a /home/alice2/x and /home/alicexyz');
  assert.equal(redactDiagnostics('boom tok-9f8e7d6c5b boom', 1000, context), 'boom [redacted] boom');
  // Short values and non-secret names are not replaced (they would shred ordinary diagnostics).
  assert.equal(redactDiagnostics('k abc /usr/bin', 1000, context), 'k abc /usr/bin');
  // The default stays path-preserving so recorded browser executables remain comparable.
  assert.equal(redactDiagnostics('/home/alice/.cache/pw/chrome'), '/home/alice/.cache/pw/chrome');
});

function reporterFor(resultsDir, context, stderr = []) {
  return new Reporter({ resultsDir, context, stderr: { write: (chunk) => stderr.push(chunk) } });
}

test('records repository-relative spec paths and never the home directory or an external path', (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'ghostpay-stress-paths-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const context = { home: '/home/alice', root: '/home/alice/work/GhostPay', env: {} };
  const stderr = [];
  const reporter = reporterFor(join(resultsDir, 'run'), context, stderr);
  reporter.onBegin({}, { allTests: () => [1, 2] });
  const inside = { ...testCase(1), location: { file: '/home/alice/work/GhostPay/apps/web/e2e/core.spec.ts', line: 9 } };
  const outside = { ...testCase(2), location: { file: '/home/alice/private/other.spec.ts', line: 1 } };
  reporter.onTestEnd(inside, { status: 'passed', retry: 0, duration: 1 });
  reporter.onTestEnd(outside, { status: 'passed', retry: 0, duration: 1 });
  reporter.onEnd({ status: 'passed' });
  const records = readFileSync(join(resultsDir, 'run', 'cases.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(records[0].file, 'apps/web/e2e/core.spec.ts');
  assert.equal(records[1].file, '<external>/other.spec.ts');
  const everything = readFileSync(join(resultsDir, 'run', 'cases.jsonl'), 'utf8') + stderr.join('');
  assert.equal(everything.includes('/home/alice'), false);
});

test('an empty GHOSTPAY_RESULTS_DIR is unset, never the current directory', (t) => {
  const previous = process.env.GHOSTPAY_RESULTS_DIR;
  process.env.GHOSTPAY_RESULTS_DIR = '';
  t.after(() => {
    if (previous === undefined) delete process.env.GHOSTPAY_RESULTS_DIR;
    else process.env.GHOSTPAY_RESULTS_DIR = previous;
  });
  const reporter = new Reporter({ stderr: { write() {} } });
  assert.notEqual(reporter.resultsDir, process.cwd());
  assert.equal(reporter.resultsDir, resolve('stress-results'));
});

test('a run in which nothing passed cannot report success (all skipped, or no tests)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ghostpay-stress-nopass-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const allSkipped = reporterFor(join(root, 'skipped'));
  allSkipped.onBegin({}, { allTests: () => [1, 2] });
  for (const id of [1, 2]) allSkipped.onTestEnd(testCase(id), { status: 'skipped', retry: 0, duration: 0 });
  assert.deepEqual(allSkipped.onEnd({ status: 'passed' }), { status: 'failed' });

  const none = reporterFor(join(root, 'none'));
  none.onBegin({}, { allTests: () => [] });
  assert.deepEqual(none.onEnd({ status: 'passed' }), { status: 'failed' });

  // Discovery-only runs report zero completed cases; they are not turned into failures here (the verifier refuses them).
  const listed = reporterFor(join(root, 'listed'));
  listed.onBegin({}, { allTests: () => [1, 2] });
  assert.deepEqual(listed.onEnd({ status: 'passed' }), { status: 'passed' });

  // A genuine pass with a skip keeps its status; the skip stays visible in the counters.
  const mixed = reporterFor(join(root, 'mixed'));
  mixed.onBegin({}, { allTests: () => [1, 2] });
  mixed.onTestEnd(testCase(1), { status: 'passed', retry: 0, duration: 1 });
  mixed.onTestEnd(testCase(2), { status: 'skipped', retry: 0, duration: 0 });
  assert.deepEqual(mixed.onEnd({ status: 'passed' }), { status: 'passed' });
});

test('reporter output cannot escape its directory whatever the test title or file says', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ghostpay-stress-traversal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resultsDir = join(root, 'inner', 'run');
  const reporter = reporterFor(resultsDir);
  reporter.onBegin({}, { allTests: () => [1] });
  reporter.onTestEnd({
    ...testCase(1), title: '../../escape', titlePath: () => ['../../..', '../escape\u0000x'],
    location: { file: '../../../../etc/passwd', line: 1 },
  }, { status: 'passed', retry: 0, duration: 1 });
  reporter.onEnd({ status: 'passed' });
  assert.deepEqual(readdirSync(root), ['inner']);
  assert.deepEqual(readdirSync(join(root, 'inner')), ['run']);
  assert.deepEqual(readdirSync(resultsDir), ['cases.jsonl']);
});

// ---- replay argument validation -------------------------------------------------------------------------------------

const rejects = (args, env = {}) => assert.throws(() => validateReplayArgs(args, { env }), ReplayArgsError, JSON.stringify(args));

test('replay args pass ordinary Playwright selection through, forcing retries to zero', () => {
  assert.deepEqual(validateReplayArgs(['--workers=2', '--repeat-each=3', '--project=chromium', '--grep', 'a|b', '--trace', 'off'], { env: {} }), [
    '--workers=2', '--repeat-each=3', '--project=chromium', '--grep', 'a|b', '--trace', 'off', '--retries=0',
  ]);
  assert.deepEqual(validateReplayArgs(['-j', '4', '--retries', '3', 'browser-checks.spec.ts'], { env: {} }), ['-j', '4', 'browser-checks.spec.ts', '--retries=0']);
  assert.deepEqual(validateReplayArgs(['-j4', '--retries=9', '--list'], { env: {} }), ['-j4', '--list', '--retries=0']);
  assert.deepEqual(validateReplayArgs([], { env: {} }), ['--retries=0']);
  assert.deepEqual(validateReplayArgs(['--workers', '16', '--repeat-each', '100'], { env: {} }), ['--workers', '16', '--repeat-each', '100', '--retries=0']);
});

test('replay args reject bad, non-finite, negative, fractional and huge counts', () => {
  for (const flag of ['--workers', '--repeat-each']) {
    for (const bad of ['0', '-1', '-0', 'NaN', 'Infinity', 'abc', '', ' 2', '2 ', '+2', '2.5', '1e3', '0x10', '007', '99999999999999999999', '1000000']) {
      rejects([`${flag}=${bad}`]);
      rejects([flag, bad]);
    }
    rejects([flag]);
    rejects([flag, '--list']);
    rejects([`${flag}=2`, `${flag}=3`]);
  }
  rejects(['--workers=17']);
  rejects(['--repeat-each=101']);
  rejects(['-j', '0']);
  rejects(['-j17']);
  rejects(['-j']);
  rejects(['--retries=abc']);
  rejects(['--retries=-1']);
});

test('replay args refuse flags that would drop or redirect the evidence, and malformed tokens', () => {
  for (const flags of [
    ['--config=other.config.ts'], ['--config', 'x'], ['-c', 'x'], ['--reporter=dot'], ['--reporter', 'line'],
    ['--output=/tmp/elsewhere'], ['--output', '/tmp/elsewhere'], ['--pass-with-no-tests'], ['--ui'], ['--debug'],
  ]) rejects(flags);
  rejects([42]);
  rejects([null]);
  rejects('--workers=2');
  rejects(['--grep=a\u0000b']);
  rejects(['x'.repeat(5000)]);
  rejects(Array.from({ length: 300 }, () => '--list'));
  // Everything after the end-of-options marker is a test filter, not a flag.
  assert.deepEqual(validateReplayArgs(['--', '--reporter=dot'], { env: {} }), ['--', '--reporter=dot', '--retries=0']);
});

test('replay arg errors name the flag and never echo the offending value', () => {
  for (const args of [['--workers=hunter2'], ['--repeat-each=password=hunter2'], ['--reporter=hunter2']]) {
    try {
      validateReplayArgs(args, { env: {} });
      assert.fail('expected rejection');
    } catch (error) {
      assert.ok(error instanceof ReplayArgsError);
      assert.equal(error.code, 'REPLAY_ARGS_INVALID');
      assert.equal(error.message.includes('hunter2'), false);
      assert.match(error.flag, /^--[a-z-]+$/);
    }
  }
});

test('GHOSTPAY_STRESS_WORKERS is validated like --workers', () => {
  assert.equal(parseWorkerCount(undefined), 2);
  assert.equal(parseWorkerCount(''), 2);
  assert.equal(parseWorkerCount('1'), 1);
  assert.equal(parseWorkerCount('16'), 16);
  for (const bad of ['0', '17', '-1', 'NaN', 'abc', '2.5', ' 3', '1e1', '999999999999']) {
    assert.throws(() => parseWorkerCount(bad), ReplayArgsError, bad);
    rejects([], { GHOSTPAY_STRESS_WORKERS: bad });
  }
  assert.deepEqual(validateReplayArgs([], { env: { GHOSTPAY_STRESS_WORKERS: '4' } }), ['--retries=0']);
});

test('journal-tab harness arguments select engines and rounds strictly', () => {
  assert.deepEqual(parseJournalTabsArgs([]), { root: '.', engines: ['chromium', 'firefox', 'webkit'], rounds: 3 });
  assert.deepEqual(parseJournalTabsArgs(['/repo', '--engines=chromium', '--rounds=1']), { root: '/repo', engines: ['chromium'], rounds: 1 });
  assert.deepEqual(parseJournalTabsArgs(['--engines=webkit,chromium']).engines, ['webkit', 'chromium']);
  for (const bad of [
    ['--engines='], ['--engines=chrome'], ['--engines=chromium,chromium'], ['--rounds=0'], ['--rounds=11'], ['--rounds=NaN'],
    ['--rounds=-1'], ['a', 'b'], ['--unknown'], ['--engines'], ['--rounds'],
  ]) assert.throws(() => parseJournalTabsArgs(bad), ReplayArgsError, JSON.stringify(bad));
});

test('the runner CLI refuses invalid arguments before creating any output or launching anything', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ghostpay-stress-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // --list keeps even a failing validation harmless: nothing is ever run by these invocations.
  for (const args of [['--list', '--workers=NaN'], ['--list', '--repeat-each=1000000'], ['--list', '--reporter=dot'], ['--list', '--config=x']]) {
    const resultsDir = join(root, `run-${args[1].replace(/\W/g, '')}`);
    const result = spawnSync(process.execPath, [RUNNER_PATH, ...args], {
      env: { ...process.env, GHOSTPAY_RESULTS_DIR: resultsDir }, encoding: 'utf8', timeout: 60_000,
    });
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(existsSync(resultsDir), false, args.join(' '));
    assert.match(result.stderr, /replay-args-invalid/);
  }
  const badEnv = spawnSync(process.execPath, [RUNNER_PATH, '--list'], {
    env: { ...process.env, GHOSTPAY_RESULTS_DIR: join(root, 'env-run'), GHOSTPAY_STRESS_WORKERS: 'abc' }, encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(badEnv.status, 2);
  assert.equal(existsSync(join(root, 'env-run')), false);
});

// ---- result-file verification ----------------------------------------------------------------------------------------

/** Build a run directory the way the real runner does: Reporter output plus the stderr capture that holds STRESS lines. */
function buildRun(dir, { total, statuses, finalize = true, dropProgressFrom }) {
  mkdirSync(dir, { recursive: true });
  const stderr = [];
  const reporter = reporterFor(dir, undefined, stderr);
  reporter.onBegin({}, { allTests: () => Array.from({ length: total }, (_, index) => index + 1) });
  statuses.forEach((status, index) => reporter.onTestEnd(testCase(index + 1), {
    status, retry: 0, duration: 4, ...(status === 'failed' ? { error: { message: 'boom' } } : {}),
  }));
  if (finalize) reporter.onEnd({ status: 'passed' });
  let lines = stderr;
  if (dropProgressFrom !== undefined) {
    let seen = 0;
    lines = stderr.filter((line) => !line.includes('"type":"stress-progress"') || (seen += 1) <= dropProgressFrom);
  }
  writeFileSync(join(dir, 'browser-stderr.log'), lines.join(''));
  return { cases: join(dir, 'cases.jsonl'), log: join(dir, 'browser-stderr.log') };
}

/** Memory-backed scratch space where available: the campaigns below write tens of thousands of tiny files. */
const FAST_TMP = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
function scratch(t, prefix = 'ghostpay-stress-verify-', base = tmpdir()) {
  const root = mkdtempSync(join(base, prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const counts = (result, ...keys) => Object.fromEntries(keys.map((key) => [key, result.counts[key]]));

test('verifier accepts only a complete, consistent, all-passing run', (t) => {
  const dir = join(scratch(t), 'run');
  buildRun(dir, { total: 3, statuses: ['passed', 'passed', 'passed'] });
  const result = verifyResultsDir(dir);
  assert.deepEqual({ ok: result.ok, verdict: result.verdict, exitCode: result.exitCode }, { ok: true, verdict: 'passed', exitCode: 0 });
  assert.deepEqual(counts(result, 'total', 'completed', 'passed', 'failed', 'skipped', 'unrun', 'committedRecords'), {
    total: 3, completed: 3, passed: 3, failed: 0, skipped: 0, unrun: 0, committedRecords: 3,
  });
});

test('verifier never turns a failure, a skip, or unrun cases into a pass', (t) => {
  const root = scratch(t);
  buildRun(join(root, 'failed'), { total: 3, statuses: ['passed', 'failed', 'passed'] });
  assert.deepEqual(
    (({ ok, verdict, exitCode }) => ({ ok, verdict, exitCode }))(verifyResultsDir(join(root, 'failed'))),
    { ok: false, verdict: 'failed', exitCode: 1 },
  );
  buildRun(join(root, 'skipped'), { total: 3, statuses: ['passed', 'skipped', 'passed'] });
  const skipped = verifyResultsDir(join(root, 'skipped'));
  assert.deepEqual({ ok: skipped.ok, verdict: skipped.verdict, exitCode: skipped.exitCode }, { ok: false, verdict: 'skipped', exitCode: 1 });
  assert.equal(skipped.counts.skipped, 1);
  const allowed = verifyResultsDir(join(root, 'skipped'), { allowSkipped: true });
  assert.deepEqual({ ok: allowed.ok, verdict: allowed.verdict, exitCode: allowed.exitCode }, { ok: true, verdict: 'passed', exitCode: 0 });
  buildRun(join(root, 'all-skipped'), { total: 2, statuses: ['skipped', 'skipped'] });
  assert.equal(verifyResultsDir(join(root, 'all-skipped'), { allowSkipped: true }).ok, false);
  buildRun(join(root, 'unrun'), { total: 4, statuses: ['passed', 'passed'] });
  const unrun = verifyResultsDir(join(root, 'unrun'));
  assert.deepEqual({ ok: unrun.ok, verdict: unrun.verdict, exitCode: unrun.exitCode, unrun: unrun.counts.unrun }, { ok: false, verdict: 'incomplete', exitCode: 1, unrun: 2 });
  buildRun(join(root, 'none'), { total: 0, statuses: [] });
  assert.equal(verifyResultsDir(join(root, 'none')).ok, false);
});

test('a killed run keeps its committed prefix and is reported incomplete, never passed', (t) => {
  const root = scratch(t);
  const { cases } = buildRun(join(root, 'killed'), { total: 5, statuses: ['passed', 'passed', 'failed'], finalize: false });
  const killed = verifyResultsDir(join(root, 'killed'));
  assert.deepEqual({ ok: killed.ok, verdict: killed.verdict, exitCode: killed.exitCode }, { ok: false, verdict: 'incomplete', exitCode: 1 });
  assert.deepEqual(counts(killed, 'committedRecords', 'completed', 'passed', 'failed', 'unrun'), {
    committedRecords: 3, completed: 3, passed: 2, failed: 1, unrun: 2,
  });
  assert.equal(readFileSync(cases, 'utf8').trim().split('\n').length, 3);

  // Killed between the fsynced record and its progress line: the extra record is unconfirmed, not trusted, not lost.
  buildRun(join(root, 'late'), { total: 5, statuses: ['passed', 'passed', 'passed'], finalize: false, dropProgressFrom: 2 });
  const late = verifyResultsDir(join(root, 'late'));
  assert.equal(late.ok, false);
  assert.equal(late.verdict, 'incomplete');
  assert.equal(late.counts.committedRecords, 2);
  assert.ok(late.counts.unconfirmedBytes > 0);

  // No progress line at all: nothing is confirmed.
  buildRun(join(root, 'blind'), { total: 5, statuses: ['passed'], finalize: false, dropProgressFrom: 0 });
  const blind = verifyResultsDir(join(root, 'blind'));
  assert.deepEqual({ ok: blind.ok, verdict: blind.verdict }, { ok: false, verdict: 'incomplete' });
  assert.equal(blind.counts.committedRecords, 0);
});

test('verifier refuses truncated result files, wherever the cut falls', (t) => {
  const root = scratch(t);
  const dir = join(root, 'run');
  const { cases } = buildRun(dir, { total: 3, statuses: ['passed', 'passed', 'passed'] });
  const original = readFileSync(cases);
  const firstEnd = original.indexOf(10) + 1;
  const secondEnd = original.indexOf(10, firstEnd) + 1;
  for (const cut of [0, 1, firstEnd - 1, firstEnd, firstEnd + 5, secondEnd, original.length - 1]) {
    writeFileSync(cases, original.subarray(0, cut));
    const result = verifyResultsDir(dir);
    assert.deepEqual({ ok: result.ok, verdict: result.verdict, exitCode: result.exitCode }, { ok: false, verdict: 'truncated', exitCode: 2 }, `cut=${cut}`);
  }
  writeFileSync(cases, original);
  assert.equal(verifyResultsDir(dir).ok, true);
});

test('verifier refuses corrupt records and inconsistent counters', (t) => {
  const root = scratch(t);
  const dir = join(root, 'run');
  const { cases, log } = buildRun(dir, { total: 3, statuses: ['passed', 'passed', 'passed'] });
  const original = readFileSync(cases);
  const originalLog = readFileSync(log, 'utf8');
  const secondStart = original.indexOf(10) + 1;
  const corruptions = {
    'invalid JSON, same length': () => { const copy = Buffer.from(original); copy[secondStart] = 0x58; return copy; },
    'unknown status, same length': () => Buffer.from(original.toString().replace('"status":"passed"', '"status":"bogus!"')),
    'unexpected extra property': () => Buffer.from(original.toString().replace('"attempt":0', '"attempt":0,"x":1')),
    'NUL byte': () => { const copy = Buffer.from(original); copy[secondStart + 3] = 0; return copy; },
    'invalid UTF-8': () => { const copy = Buffer.from(original); copy[secondStart + 3] = 0xff; return copy; },
    'blank line': () => Buffer.concat([original.subarray(0, secondStart), Buffer.from('\n'), original.subarray(secondStart)]),
  };
  for (const [name, mutate] of Object.entries(corruptions)) {
    const mutated = mutate();
    writeFileSync(cases, mutated);
    // Keep the byte counter honest so the failure under test is the record, not the length.
    writeFileSync(log, originalLog.replace(/"committedBytes":\d+/g, `"committedBytes":${mutated.length}`));
    const result = verifyResultsDir(dir);
    assert.deepEqual({ ok: result.ok, exitCode: result.exitCode }, { ok: false, exitCode: 2 }, name);
    assert.ok(['corrupt', 'count-mismatch'].includes(result.verdict), `${name}: ${result.verdict}`);
  }
  writeFileSync(cases, original);

  writeFileSync(log, originalLog.replace(/"committedRecords":3/g, '"committedRecords":4'));
  assert.equal(verifyResultsDir(dir).verdict, 'count-mismatch');
  writeFileSync(log, originalLog.replace(/"passed":3,"failed":0/g, '"passed":2,"failed":1'));
  assert.equal(verifyResultsDir(dir).verdict, 'count-mismatch');
  writeFileSync(log, originalLog);
  appendTrailing(cases, '{"type":"case"');
  const trailing = verifyResultsDir(dir);
  assert.deepEqual({ ok: trailing.ok, verdict: trailing.verdict, exitCode: trailing.exitCode }, { ok: false, verdict: 'corrupt', exitCode: 2 });
  writeFileSync(cases, original);
  writeFileSync(log, `${originalLog}STRESS {"type":"stress-summary","total":3,"completed":3,"passed":3,"failed":0,"skipped":0,"unrun":0,"committedRecords":99,"committedBytes":1,"uncommittedTail":false}\n`);
  assert.equal(verifyResultsDir(dir).ok, false, 'the last summary wins and a forged one cannot pass');
});

function appendTrailing(path, text) {
  const fd = openSync(path, 'a');
  writeSync(fd, text);
  closeSync(fd);
}

test('verifier reports storage failures with the committed prefix, never as a pass', (t) => {
  const root = scratch(t);
  const dir = join(root, 'run');
  mkdirSync(dir, { recursive: true });
  const stderr = [];
  let syncs = 0;
  const reporter = new Reporter({
    resultsDir: dir, stderr: { write: (chunk) => stderr.push(chunk) },
    fileSystem: { openSync, mkdirSync, closeSync, writeSync, fsyncSync: (fd) => { if (++syncs === 2) throw Object.assign(new Error('x'), { code: 'EIO' }); fsyncSync(fd); } },
  });
  reporter.onBegin({}, { allTests: () => [1, 2, 3] });
  for (const id of [1, 2, 3]) reporter.onTestEnd(testCase(id), { status: 'passed', retry: 0, duration: 1 });
  reporter.onEnd({ status: 'passed' });
  writeFileSync(join(dir, 'browser-stderr.log'), stderr.join(''));
  const result = verifyResultsDir(dir);
  assert.deepEqual({ ok: result.ok, verdict: result.verdict, exitCode: result.exitCode }, { ok: false, verdict: 'storage-failed', exitCode: 1 });
  assert.equal(result.counts.committedRecords, 1);
});

test('verifier refuses missing, linked, non-regular and oversized files without following or loading them', (t) => {
  const root = scratch(t);
  const dir = join(root, 'run');
  const { cases, log } = buildRun(dir, { total: 1, statuses: ['passed'] });
  const original = readFileSync(cases);
  const unsafe = (label) => {
    const result = verifyResultsDir(dir);
    assert.deepEqual({ ok: result.ok, verdict: result.verdict, exitCode: result.exitCode }, { ok: false, verdict: 'unsafe', exitCode: 2 }, label);
  };
  rmSync(cases);
  unsafe('missing cases');
  writeFileSync(join(root, 'elsewhere.jsonl'), original);
  symlinkSync(join(root, 'elsewhere.jsonl'), cases);
  unsafe('symlinked cases');
  rmSync(cases);
  mkdirSync(cases);
  unsafe('directory as cases');
  rmSync(cases, { recursive: true });
  writeFileSync(cases, original);
  const stderrCopy = readFileSync(log);
  rmSync(log);
  unsafe('missing log');
  symlinkSync(join(root, 'elsewhere.jsonl'), log);
  unsafe('symlinked log');
  rmSync(log);
  writeFileSync(log, stderrCopy);
  const fd = openSync(cases, 'r+');
  ftruncateSync(fd, 65 * 1024 * 1024);
  closeSync(fd);
  unsafe('oversized cases');
  writeFileSync(cases, original);
  assert.equal(verifyResultsDir(dir).ok, true);
  assert.equal(verifyResultsDir(join(root, 'missing-dir')).verdict, 'unsafe');
  symlinkSync(dir, join(root, 'linked-dir'));
  assert.equal(verifyResultsDir(join(root, 'linked-dir')).verdict, 'unsafe');
});

test('the final exit code can only be zero when both the child and the verified evidence are clean', () => {
  const clean = { exitCode: 0 };
  assert.equal(finalExitCode({ childCode: 0, verification: clean }), 0);
  assert.equal(finalExitCode({ childCode: 0, listOnly: true }), 0);
  assert.equal(finalExitCode({ childCode: 0, verification: { exitCode: 2 } }), 2);
  assert.equal(finalExitCode({ childCode: 0, verification: { exitCode: 1 } }), 1);
  assert.equal(finalExitCode({ childCode: 0 }), 1);
  assert.equal(finalExitCode({ childCode: 0, verification: undefined, listOnly: false }), 1);
  assert.equal(finalExitCode({ childCode: 7, verification: clean }), 7);
  for (const bad of [-2, 256, 1000, null, undefined, Number.NaN, 1.5, '0', Infinity]) {
    assert.equal(finalExitCode({ childCode: bad, verification: clean }), 1, String(bad));
  }
});

test('a SIGKILLed real reporter process leaves a verifiable committed prefix and a failing exit', async (t) => {
  const root = scratch(t, 'ghostpay-stress-kill-');
  const resultsDir = join(root, 'run');
  const script = `
    import(${JSON.stringify(pathToFileURL(REPORTER_PATH).href)}).then(({ default: Reporter }) => {
      const reporter = new Reporter({ resultsDir: process.env.R });
      reporter.onBegin({}, { allTests: () => [1, 2, 3, 4, 5] });
      for (const id of [1, 2, 3]) reporter.onTestEnd({
        id, title: 't' + id, titlePath: () => ['s', 't' + id], expectedStatus: 'passed', location: { file: 'x.spec.ts', line: id },
      }, { status: 'passed', retry: 0, duration: 1 });
      process.kill(process.pid, 'SIGKILL');
    });`;
  const status = await captureBrowserRun({
    resultsDir, stderr: { write() {} }, stdout: { write() {} }, signals: new EventEmitter(),
    browserMetadata: () => [], sampleProcesses: () => ({ supported: false, processes: [] }),
    spawnChild: () => spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, R: resultsDir }, stdio: ['ignore', 'pipe', 'pipe'],
    }),
  });
  assert.equal(status, 1);
  const result = verifyResultsDir(resultsDir);
  assert.deepEqual({ ok: result.ok, verdict: result.verdict, exitCode: result.exitCode }, { ok: false, verdict: 'incomplete', exitCode: 1 });
  assert.deepEqual(counts(result, 'committedRecords', 'completed', 'passed', 'unrun'), { committedRecords: 3, completed: 3, passed: 3, unrun: 2 });
});

// ---------------------------------------------------------------------------------------------------------------------
// Seeded fuzz campaigns (D1). Every family derives its expectations from the generator's own model, never by re-running the
// implementation, and each is proven non-vacuous by mutants that the same campaign must catch. Override with
// GHOSTPAY_STRESS_FUZZ_SEED / GHOSTPAY_STRESS_FUZZ_CASES; the seed, case counts and duration are printed as diagnostics.
// ---------------------------------------------------------------------------------------------------------------------

const FUZZ_SEED = Number(process.env.GHOSTPAY_STRESS_FUZZ_SEED ?? 20261209) >>> 0;
const FUZZ_CASES = Math.max(10_000, Number(process.env.GHOSTPAY_STRESS_FUZZ_CASES ?? 12_000) | 0);

/** mulberry32: a small deterministic generator, so a failing case is reproducible from (seed, index). */
function seeded(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (low, high) => low + Math.floor(next() * (high - low + 1));
  const pick = (items) => items[int(0, items.length - 1)];
  return { next, int, pick, chance: (probability) => next() < probability };
}

const COUNT_FLAGS = {
  workers: { forms: ['--workers=V', '--workers V', '-jV', '-j V'], min: 1, max: 16, canonical: '--workers' },
  repeat: { forms: ['--repeat-each=V', '--repeat-each V'], min: 1, max: 100, canonical: '--repeat-each' },
  retries: { forms: ['--retries=V', '--retries V'], min: 0, max: 100, canonical: '--retries' },
};
const BAD_COUNT_TEXT = ['', '-1', '-0', 'NaN', 'Infinity', 'abc', ' 1', '1 ', '+1', '1.5', '1e1', '0x1', '007', '99999999999999999999', '１', '1_0', '1,0'];
const REFUSED_FORMS = ['--config=x', '--config x', '-c x', '-cx', '--reporter=dot', '--reporter dot', '--output=/tmp/x', '--output /tmp/x', '--pass-with-no-tests', '--ui', '--debug', '--ui-port=1', '--ui-host=x'];
const PASSTHROUGH = [['--project=chromium'], ['--grep', 'a|b'], ['--grep=-j5'], ['--grep=--reporter=dot'], ['--trace', 'off'], ['--list'], ['browser-checks.spec.ts'], ['--headed'], ['--max-failures=3'], ['-x'], ['--shard=1/2'], ['payment|keystore']];

/** Substitute inside each template token, so a value that contains a space stays one argument. */
function renderForm(form, value) {
  return form.split(' ').map((token) => token.replace('V', () => value));
}

/** One generated case: the argv, plus what any correct validator must say about it, derived only from the model. */
function generateArgsCase(random) {
  const argv = [];
  const kept = [];
  let valid = true;
  const used = new Set();
  const env = {};
  if (random.chance(0.15)) {
    const goodWorkers = random.chance(0.5);
    env.GHOSTPAY_STRESS_WORKERS = goodWorkers ? String(random.int(1, 16)) : random.pick([...BAD_COUNT_TEXT.filter((text) => text !== ''), '0', '17', String(random.int(17, 5000))]);
    if (!goodWorkers) valid = false;
  }
  for (let directive = random.int(0, 6); directive > 0; directive -= 1) {
    const kind = random.pick(['count', 'count', 'count', 'pass', 'pass', 'refused', 'dup']);
    if (kind === 'pass') {
      const tokens = random.pick(PASSTHROUGH);
      argv.push(...tokens);
      kept.push(...tokens);
    } else if (kind === 'refused') {
      argv.push(...random.pick(REFUSED_FORMS).split(' '));
      valid = false;
    } else {
      const name = random.pick(Object.keys(COUNT_FLAGS));
      const spec = COUNT_FLAGS[name];
      const form = random.pick(spec.forms);
      let value;
      let good;
      if (random.chance(0.6)) {
        value = String(random.int(spec.min, spec.max));
        good = true;
      } else if (random.chance(0.5)) {
        value = String(random.chance(0.5) ? spec.max + random.int(1, 100000) : random.int(-1000, spec.min - 1));
        good = false;
      } else {
        value = random.pick(BAD_COUNT_TEXT);
        good = false;
      }
      const tokens = renderForm(form, value);
      argv.push(...tokens);
      const repeated = used.has(name);
      used.add(name);
      if (!good || repeated) valid = false;
      else if (name !== 'retries') kept.push(...tokens);
      if (kind === 'dup' && good && !repeated) {
        const again = renderForm(random.pick(spec.forms), String(random.int(spec.min, spec.max)));
        argv.push(...again);
        valid = false;
      }
    }
  }
  return { argv, env, valid, expected: valid ? [...kept, '--retries=0'] : undefined };
}

function runArgsCampaign(implementation, seed, cases) {
  const random = seeded(seed);
  let mismatches = 0;
  let accepted = 0;
  let rejected = 0;
  let first;
  for (let index = 0; index < cases; index += 1) {
    const model = generateArgsCase(random);
    let outcome;
    try { outcome = { value: implementation(model.argv, { env: model.env }) }; } catch (error) { outcome = { error }; }
    const rejectedByImpl = outcome.error !== undefined;
    const good = model.valid
      ? !rejectedByImpl && JSON.stringify(outcome.value) === JSON.stringify(model.expected)
      : rejectedByImpl && outcome.error instanceof ReplayArgsError;
    if (model.valid) accepted += 1; else rejected += 1;
    if (!good) { mismatches += 1; first ??= { index, argv: model.argv, env: model.env, valid: model.valid }; }
  }
  return { cases, accepted, rejected, mismatches, first };
}

// Deliberately wrong validators the campaign must catch.
const lenientNumber = (text) => Number.isFinite(Number(text)) && text.trim() !== '' ? Number(text) : Number.NaN;
function mutantValidator(flawed) {
  return (args, { env }) => {
    const out = [];
    const seen = new Set();
    if (!flawed.includes('env')) validateReplayArgs([], { env });
    for (let index = 0; index < args.length; index += 1) {
      const token = args[index];
      const [name, inline] = token.startsWith('--') ? [token.split('=')[0], token.includes('=') ? token.slice(token.indexOf('=') + 1) : undefined] : /^-j./.test(token) ? ['-j', token.slice(2)] : [token, undefined];
      const refusedSet = flawed.includes('refused') ? [] : ['--config', '-c', '--reporter', '--output', '--pass-with-no-tests', '--ui', '--ui-host', '--ui-port', '--debug'];
      if (refusedSet.includes(name) || (!flawed.includes('refused') && /^-c./.test(token))) throw new ReplayArgsError(name, 'refused');
      const spec = { '--workers': COUNT_FLAGS.workers, '-j': COUNT_FLAGS.workers, '--repeat-each': COUNT_FLAGS.repeat, '--retries': COUNT_FLAGS.retries }[name];
      if (!spec) { out.push(token); continue; }
      let value = inline;
      let consumed = false;
      if (value === undefined) { value = args[index + 1]; consumed = true; if (value === undefined || value.startsWith('-')) throw new ReplayArgsError(name, 'missing'); }
      const number = flawed.includes('lenient') ? lenientNumber(value) : /^(?:0|[1-9][0-9]{0,8})$/.test(value) ? Number(value) : Number.NaN;
      const high = flawed.includes('unbounded') ? Number.POSITIVE_INFINITY : spec.max;
      if (!(number >= spec.min && number <= high)) throw new ReplayArgsError(name, 'range');
      if (seen.has(spec.canonical) && !flawed.includes('duplicates')) throw new ReplayArgsError(name, 'duplicate');
      seen.add(spec.canonical);
      if (consumed) index += 1;
      if (name === '--retries') continue;
      out.push(token);
      if (consumed) out.push(value);
    }
    if (flawed.includes('dropLast') && out.length > 0) out.pop();
    return [...out, '--retries=0'];
  };
}

test('fuzz: replay-arg validation matches an independent model over a seeded campaign, and catches mutants', (t) => {
  const started = Date.now();
  const real = runArgsCampaign(validateReplayArgs, FUZZ_SEED, FUZZ_CASES);
  assert.equal(real.mismatches, 0, JSON.stringify(real.first));
  assert.ok(real.accepted > FUZZ_CASES / 10 && real.rejected > FUZZ_CASES / 10, `degenerate generator: ${real.accepted}/${real.rejected}`);
  // Negative controls: a faithful reference mutant agrees, and each flawed variant must be detected.
  const reference = runArgsCampaign(mutantValidator([]), FUZZ_SEED, 3_000);
  assert.equal(reference.mismatches, 0, JSON.stringify(reference.first));
  const caught = {};
  for (const flaw of ['lenient', 'unbounded', 'refused', 'duplicates', 'dropLast', 'env']) {
    caught[flaw] = runArgsCampaign(mutantValidator([flaw]), FUZZ_SEED, 3_000).mismatches;
    assert.ok(caught[flaw] > 0, `the campaign did not detect the "${flaw}" flaw`);
  }
  t.diagnostic(`replay-args fuzz seed=${FUZZ_SEED} cases=${real.cases} accepted=${real.accepted} rejected=${real.rejected} mismatches=${real.mismatches} mutantsCaught=${JSON.stringify(caught)} ms=${Date.now() - started}`);
});

// ---- result-file fuzz --------------------------------------------------------------------------------------------------

const CASE_STATUSES = ['passed', 'passed', 'passed', 'failed', 'skipped'];
function caseLine(random, index, status) {
  const record = {
    type: 'case', title: `suite › case ${index} ${random.int(0, 99999)}`, file: `e2e/spec-${random.int(0, 9)}.spec.ts`, line: random.int(1, 400),
    project: random.pick(['chromium', 'firefox', 'webkit']), attempt: 0, status, durationMs: random.int(0, 60000), lastCompletedStep: random.chance(0.5) ? null : 'pw:api locator.click',
  };
  if (status === 'failed' && random.chance(0.5)) record.failureKind = random.pick(['page-crash', 'browser-disconnect']);
  return `${JSON.stringify(record)}\n`;
}

/** Independent run model: the verdict any correct verifier must reach for the unmodified evidence. */
function modelVerdict({ finalized, total, passed, failed, skipped, allowSkipped }) {
  const completed = passed + failed + skipped;
  if (!finalized) return 'incomplete';
  if (failed > 0) return 'failed';
  if (total === 0 || completed < total) return 'incomplete';
  if (skipped > 0 && (!allowSkipped || passed === 0)) return 'skipped';
  return 'passed';
}

function generateResultsCase(random) {
  const total = random.int(0, 14);
  const completed = random.chance(0.7) ? total : random.int(0, total);
  const finalized = random.chance(0.75);
  const statuses = Array.from({ length: completed }, () => random.pick(CASE_STATUSES));
  const lines = statuses.map((status, index) => caseLine(random, index, status));
  const bytes = lines.map((line) => Buffer.byteLength(line));
  const tally = { passed: 0, failed: 0, skipped: 0 };
  statuses.forEach((status) => { tally[status] += 1; });
  const progress = lines.map((_line, index) => {
    const upTo = statuses.slice(0, index + 1);
    const part = { passed: 0, failed: 0, skipped: 0 };
    upTo.forEach((status) => { part[status] += 1; });
    return `STRESS ${JSON.stringify({
      type: 'stress-progress', total, completed: index + 1, ...part, unrun: total - index - 1,
      committedRecords: index + 1, committedBytes: bytes.slice(0, index + 1).reduce((sum, size) => sum + size, 0), uncommittedTail: false,
    })}\n`;
  });
  const committedBytes = bytes.reduce((sum, size) => sum + size, 0);
  const summary = `STRESS ${JSON.stringify({
    type: 'stress-summary', total, completed, ...tally, unrun: total - completed, committedRecords: completed, committedBytes, uncommittedTail: false,
  })}\n`;
  return { total, completed, finalized, statuses, lines, progress, summary, committedBytes, tally, allowSkipped: random.chance(0.3) };
}

function writeFuzzRun(dir, model, { cases, log }) {
  writeFileSync(join(dir, 'cases.jsonl'), cases);
  writeFileSync(join(dir, 'browser-stderr.log'), log);
}

function resultsMutations(random, model) {
  const base = {
    cases: Buffer.from(model.lines.join('')),
    log: `STRESS {"type":"stress-plan","total":${model.total}}\n${model.progress.join('')}${model.finalized ? model.summary : ''}`,
  };
  const lastCounters = model.finalized ? model.summary : model.progress.at(-1);
  const choices = ['none', 'none', 'none', 'forged', 'blind', 'garbage-tail', 'symlink'];
  if (model.completed > 0) choices.push('truncate', 'truncate', 'corrupt', 'corrupt', 'count-up', 'count-down');
  if (model.finalized || model.completed > 0) choices.push('count-up');
  const kind = random.pick(choices);
  const untouched = modelVerdict({ finalized: model.finalized, total: model.total, ...model.tally, allowSkipped: model.allowSkipped });
  switch (kind) {
    case 'none': return { kind, ...base, expect: untouched };
    case 'truncate': {
      const cut = random.int(0, base.cases.length - 1);
      return { kind, ...base, cases: base.cases.subarray(0, cut), expect: 'truncated' };
    }
    case 'corrupt': {
      const copy = Buffer.from(base.cases);
      const record = random.int(0, model.completed - 1);
      const start = model.lines.slice(0, record).reduce((sum, line) => sum + Buffer.byteLength(line), 0);
      copy[start] = 0x58;
      return { kind, ...base, cases: copy, expect: 'corrupt' };
    }
    case 'count-up': return { kind, ...base, log: replaceLastCounter(base.log, lastCounters, 'committedRecords', model.completed + 1), expect: 'count-mismatch' };
    case 'count-down': return { kind, ...base, log: replaceLastCounter(base.log, lastCounters, 'committedRecords', model.completed - 1), expect: 'count-mismatch' };
    case 'garbage-tail': return {
      kind, ...base, cases: Buffer.concat([base.cases, Buffer.from(random.pick(['{"type":"case"', 'x', '\u0000\u0000', '{}\n'])) ]),
      expect: model.finalized ? 'corrupt' : untouched,
    };
    case 'forged': return {
      kind, ...base,
      log: `${base.log}STRESS ${JSON.stringify({ type: 'stress-summary', total: 1, completed: 1, passed: 1, failed: 0, skipped: 0, unrun: 0, committedRecords: 1, committedBytes: base.cases.length + random.int(1, 5000), uncommittedTail: false })}\n`,
      expect: 'truncated',
    };
    case 'blind': return { kind, ...base, log: 'no reporter lines at all\nSTRESS not-json\nSTRESS {"type":"stress-plan"}\n', expect: 'incomplete' };
    default: return { kind, ...base, expect: untouched };
  }
}

function replaceLastCounter(log, lastLine, key, value) {
  const index = log.lastIndexOf(lastLine);
  const replaced = lastLine.replace(new RegExp(`"${key}":\\d+`), `"${key}":${value}`);
  return `${log.slice(0, index)}${replaced}${log.slice(index + lastLine.length)}`;
}

const EXIT_FOR = { passed: 0, failed: 1, skipped: 1, incomplete: 1, 'storage-failed': 1, corrupt: 2, truncated: 2, 'count-mismatch': 2, unsafe: 2 };

function runResultsCampaign(verify, seed, cases, directory) {
  const random = seeded(seed);
  const tally = {};
  let mismatches = 0;
  let first;
  for (let index = 0; index < cases; index += 1) {
    const model = generateResultsCase(random);
    const mutation = resultsMutations(random, model);
    writeFuzzRun(directory, model, mutation);
    let expectedVerdict = mutation.expect;
    if (mutation.kind === 'symlink') {
      rmSync(join(directory, 'cases.jsonl'));
      symlinkSync(join(directory, 'browser-stderr.log'), join(directory, 'cases.jsonl'));
      expectedVerdict = 'unsafe';
    }
    tally[mutation.kind] = (tally[mutation.kind] ?? 0) + 1;
    let outcome;
    try { outcome = verify(directory, { allowSkipped: model.allowSkipped }); } catch (error) { outcome = { thrown: String(error) }; }
    // The invariants every outcome must satisfy, then the exact verdict from the model.
    const sound = outcome.thrown === undefined && outcome.verdict === expectedVerdict && outcome.exitCode === EXIT_FOR[expectedVerdict] &&
      outcome.ok === (expectedVerdict === 'passed');
    if (!sound) { mismatches += 1; first ??= { index, kind: mutation.kind, expectedVerdict, outcome: outcome.thrown ?? `${outcome.verdict}/${outcome.exitCode}/${outcome.ok}` }; }
    if (mutation.kind === 'symlink') rmSync(join(directory, 'cases.jsonl'));
  }
  return { cases, mismatches, first, tally };
}

function garbageResultsCampaign(verify, seed, cases, directory) {
  const random = seeded(seed ^ 0x5eed);
  let bad = 0;
  let first;
  for (let index = 0; index < cases; index += 1) {
    const junk = (limit) => Buffer.from(Array.from({ length: random.int(0, limit) }, () => random.pick([0, 10, 13, 34, 58, 123, 125, 255, random.int(0, 255)])));
    const noisyLog = random.chance(0.5) ? Buffer.concat([Buffer.from('STRESS {"type":"stress-summary","total":'), junk(40)]) : junk(300);
    writeFileSync(join(directory, 'cases.jsonl'), junk(400));
    writeFileSync(join(directory, 'browser-stderr.log'), noisyLog);
    let outcome;
    try { outcome = verify(directory, {}); } catch (error) { outcome = { thrown: String(error) }; }
    if (outcome.thrown !== undefined || outcome.ok !== false || ![1, 2].includes(outcome.exitCode)) {
      bad += 1;
      first ??= { index, outcome: outcome.thrown ?? `${outcome.verdict}/${outcome.exitCode}` };
    }
  }
  return { cases, bad, first };
}

test('fuzz: result-file verification matches an independent model and refuses garbage, and catches mutants', (t) => {
  const started = Date.now();
  const directory = scratch(t, 'ghostpay-stress-fuzz-results-', FAST_TMP);
  const real = runResultsCampaign(verifyResultsDir, FUZZ_SEED, FUZZ_CASES, directory);
  assert.equal(real.mismatches, 0, JSON.stringify(real.first));
  for (const kind of ['none', 'truncate', 'corrupt', 'count-up', 'count-down', 'garbage-tail', 'forged', 'blind', 'symlink']) {
    assert.ok((real.tally[kind] ?? 0) > FUZZ_CASES / 60, `generator never exercised ${kind}: ${JSON.stringify(real.tally)}`);
  }
  const garbage = garbageResultsCampaign(verifyResultsDir, FUZZ_SEED, 3_000, directory);
  assert.equal(garbage.bad, 0, JSON.stringify(garbage.first));
  // Negative controls: verifiers that pass what they must refuse.
  const lenient = (verdicts) => (dir, options) => {
    const verdict = verifyResultsDir(dir, options);
    return verdicts.includes(verdict.verdict) ? { ...verdict, ok: true, verdict: 'passed', exitCode: 0 } : verdict;
  };
  const caught = {};
  for (const flaw of ['truncated', 'skipped', 'incomplete', 'corrupt', 'count-mismatch', 'unsafe']) {
    caught[flaw] = runResultsCampaign(lenient([flaw]), FUZZ_SEED, 800, directory).mismatches;
    assert.ok(caught[flaw] > 0, `the campaign did not detect a verifier that passes "${flaw}"`);
  }
  const garbagePasser = garbageResultsCampaign(() => ({ ok: true, exitCode: 0, verdict: 'passed' }), FUZZ_SEED, 500, directory);
  assert.equal(garbagePasser.bad, 500);
  t.diagnostic(`results fuzz seed=${FUZZ_SEED} cases=${real.cases} mismatches=${real.mismatches} kinds=${JSON.stringify(real.tally)} garbageCases=${garbage.cases} garbageBad=${garbage.bad} mutantsCaught=${JSON.stringify(caught)} ms=${Date.now() - started}`);
});

// ---- redaction fuzz ----------------------------------------------------------------------------------------------------

const WORDS = ['connect', 'locator.click', 'timeout', 'page', 'crashed', 'step', 'expect', 'visible', 'frame', 'navigated', 'apps/web/e2e/core.spec.ts', 'chromium-1243', 'ok', 'retry', 'at', 'worker', '12', 'passed'];

function secretCase(random) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const word = (length) => Array.from({ length }, () => alphabet[random.int(0, alphabet.length - 1)]).join('');
  const hex = (length) => Array.from({ length }, () => '0123456789abcdef'[random.int(0, 15)]).join('');
  const secret = `s${word(random.int(6, 24))}`;
  const keys = ['password', 'passphrase', 'private key', 'private_key', 'secret', 'keystore', 'mnemonic', 'seed phrase', 'token', 'api key', 'authorization'];
  const shapes = [
    () => ({ text: `${random.pick(keys)}${random.pick(['=', ': ', ' = ', ':'])}${secret}`, planted: secret }),
    () => ({ text: `{"${random.pick(['password', 'secret', 'token', 'mnemonic'])}":"${secret}","n":${random.int(0, 9)}}`, planted: secret }),
    () => ({ text: `{'${random.pick(['password', 'secret', 'token'])}': '${secret}'}`, planted: secret }),
    () => { const value = hex(40); return { text: `from 0x${value}`, planted: value }; },
    () => { const value = hex(random.int(64, 100)); return { text: `key ${value} used`, planted: value }; },
    () => { const value = word(random.int(8, 30)); return { text: `Bearer ${value}`, planted: value }; },
    () => { const value = `${word(70)}`; return { text: `blob ${value}`, planted: value }; },
  ];
  return random.pick(shapes)();
}

function benignLine(random) {
  return Array.from({ length: random.int(1, 8) }, () => random.pick(WORDS)).join(' ');
}

test('fuzz: redaction never leaks a planted secret, keeps benign text, bounds output and stays safe when repeated', (t) => {
  const started = Date.now();
  const random = seeded(FUZZ_SEED ^ 0xdec0de);
  const cases = Math.max(10_000, FUZZ_CASES);
  let leaks = 0;
  let altered = 0;
  let unstable = 0;
  let first;
  for (let index = 0; index < cases; index += 1) {
    const { text, planted } = secretCase(random);
    const before = benignLine(random);
    const after = benignLine(random);
    const input = `${before} ${text}, ${after}`;
    const limit = random.pick([120, 400, 1_000, 10_000]);
    const output = redactDiagnostics(input, limit);
    if (output.length > limit) { leaks += 1; first ??= { index, why: 'unbounded', limit }; }
    // The planted secret is only guaranteed gone when it was inside the visible window.
    const visible = redactDiagnostics(input, 100_000);
    if (visible.includes(planted)) { leaks += 1; first ??= { index, why: 'leak', input }; }
    if (!visible.startsWith(before) || !visible.endsWith(after)) { altered += 1; first ??= { index, why: 'benign text altered', input, visible }; }
    // A second pass (a title redacted by the reporter, then the stderr capture) must neither leak nor grow the text.
    const again = redactDiagnostics(visible, 100_000);
    if (again.includes(planted) || again.length > visible.length) { unstable += 1; first ??= { index, why: 'second pass leaks or grows', visible, again }; }
  }
  assert.deepEqual({ leaks, altered, unstable }, { leaks: 0, altered: 0, unstable: 0 }, JSON.stringify(first));
  // Negative control: the check itself must flag a redactor that does nothing.
  const identity = (value) => String(value);
  let identityLeaks = 0;
  const control = seeded(FUZZ_SEED ^ 0xdec0de);
  for (let index = 0; index < 500; index += 1) {
    const { text, planted } = secretCase(control);
    if (identity(text).includes(planted)) identityLeaks += 1;
  }
  assert.equal(identityLeaks, 500);
  t.diagnostic(`redaction fuzz seed=${FUZZ_SEED ^ 0xdec0de} cases=${cases} leaks=${leaks} altered=${altered} unstable=${unstable} identityControlLeaks=${identityLeaks} ms=${Date.now() - started}`);
});

// ---------------------------------------------------------------------------------------------------------------------
// Bounded stress (D1): repeated reporter init/dispose and interrupted writes, with exact expectations from a control run.
// ---------------------------------------------------------------------------------------------------------------------

const openFds = () => (existsSync('/proc/self/fd') ? readdirSync('/proc/self/fd').length : undefined);

test('stress: 1000 reporter init/dispose cycles leave no descriptor behind and dispose twice safely', (t) => {
  const started = Date.now();
  const root = scratch(t, 'ghostpay-stress-reporter-cycles-');
  const random = seeded(FUZZ_SEED ^ 0xb00b);
  const baseline = openFds();
  const cycles = 1_000;
  let wrong = 0;
  let first;
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const dir = join(root, String(cycle));
    const planned = random.int(0, 3);
    const stderr = [];
    const reporter = reporterFor(dir, undefined, stderr);
    reporter.onBegin({}, { allTests: () => Array.from({ length: planned }, (_, index) => index + 1) });
    for (let id = 1; id <= planned; id += 1) reporter.onTestEnd(testCase(id), { status: 'passed', retry: 0, duration: 3 });
    const first1 = reporter.onEnd({ status: 'passed' });
    const second = reporter.onEnd({ status: 'passed' });
    const lines = readFileSync(join(dir, 'cases.jsonl'), 'utf8').split('\n').filter(Boolean).length;
    const expected = planned === 0 ? 'failed' : 'passed';
    if (first1.status !== expected || second.status !== expected || lines !== planned) {
      wrong += 1;
      first ??= { cycle, planned, first1, second, lines };
    }
  }
  assert.equal(wrong, 0, JSON.stringify(first));
  if (baseline !== undefined) assert.equal(openFds(), baseline, 'reporter leaked file descriptors');
  t.diagnostic(`reporter init/dispose stress seed=${FUZZ_SEED ^ 0xb00b} cycles=${cycles} wrong=${wrong} fdBaseline=${baseline} fdAfter=${openFds()} ms=${Date.now() - started}`);
});

test('stress: 1500 interrupted write sequences keep exactly the committed prefix and never write past a failure', (t) => {
  const started = Date.now();
  const root = scratch(t, 'ghostpay-stress-interrupted-', FAST_TMP);
  // Control run: the exact bytes of every record the reporter writes for cases 1..6.
  const controlDir = join(root, 'control');
  const control = reporterFor(controlDir);
  control.onBegin({}, { allTests: () => [1, 2, 3, 4, 5, 6] });
  for (let id = 1; id <= 6; id += 1) control.onTestEnd(testCase(id), { status: 'passed', retry: 0, duration: 5 });
  control.onEnd({ status: 'passed' });
  const records = readFileSync(join(controlDir, 'cases.jsonl')).toString().split('\n').filter(Boolean).map((line) => Buffer.from(`${line}\n`));
  assert.equal(records.length, 6);

  const random = seeded(FUZZ_SEED ^ 0xfa11);
  const iterations = 1_500;
  const baseline = openFds();
  const tally = { none: 0, 'write-throw': 0, 'write-short': 0, 'fsync-throw': 0, 'close-throw': 0 };
  let wrong = 0;
  let first;
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const dir = join(root, String(iteration));
    const total = random.int(1, 6);
    const mode = random.pick(['none', 'write-throw', 'write-short', 'fsync-throw', 'close-throw']);
    const at = random.int(0, total - 1);
    const partial = random.int(0, records[at].length - 1);
    tally[mode] += 1;
    let writes = 0;
    let syncs = 0;
    const stderr = [];
    const reporter = new Reporter({
      resultsDir: dir, stderr: { write: (chunk) => stderr.push(chunk) },
      fileSystem: {
        openSync, mkdirSync,
        writeSync: (fd, bytes, offset, length) => {
          const index = writes;
          writes += 1;
          if (mode === 'write-throw' && index === at) throw Object.assign(new Error('password=hunter2'), { code: 'ENOSPC' });
          return writeSync(fd, bytes, offset, mode === 'write-short' && index === at ? partial : length);
        },
        fsyncSync: (fd) => {
          const index = syncs;
          syncs += 1;
          if (mode === 'fsync-throw' && index === at) throw Object.assign(new Error('password=hunter2'), { code: 'EIO' });
          // Durability is not under test here (the model checks bytes and counters), so skip the slow real flush.
          void fd;
        },
        closeSync: (fd) => { closeSync(fd); if (mode === 'close-throw') throw Object.assign(new Error('password=hunter2'), { code: 'EIO' }); },
      },
    });
    reporter.onBegin({}, { allTests: () => Array.from({ length: total }, (_, index) => index + 1) });
    for (let id = 1; id <= total; id += 1) reporter.onTestEnd(testCase(id), { status: 'passed', retry: 0, duration: 5 });
    const end = reporter.onEnd({ status: 'passed' });
    const summary = stderr.map((line) => JSON.parse(line.replace(/^STRESS /, ''))).find((event) => event.type === 'stress-summary');
    const onDisk = readFileSync(join(dir, 'cases.jsonl'));

    // Expected, from the control run and the failure plan alone.
    const committed = mode === 'none' || mode === 'close-throw' ? total : at;
    const prefix = Buffer.concat(records.slice(0, committed));
    const tail = mode === 'write-short' ? records[at].subarray(0, partial) : mode === 'fsync-throw' ? records[at] : Buffer.alloc(0);
    const expectDisk = Buffer.concat([prefix, committed < total ? tail : Buffer.alloc(0)]);
    const failing = mode !== 'none';
    const expectWrites = mode === 'none' || mode === 'close-throw' ? total : at + 1;
    const expectSyncs = mode === 'fsync-throw' ? at + 1 : mode === 'write-throw' || mode === 'write-short' ? at : total;
    const ok = onDisk.equals(expectDisk) && end.status === (failing ? 'failed' : 'passed') &&
      summary.committedRecords === committed && summary.committedBytes === prefix.length &&
      summary.uncommittedTail === (failing && mode !== 'close-throw') && summary.completed === total &&
      writes === expectWrites && syncs === expectSyncs && !stderr.join('').includes('hunter2');
    if (!ok) {
      wrong += 1;
      first ??= { iteration, mode, total, at, partial, end, summary, disk: onDisk.length, expectDisk: expectDisk.length, writes, syncs, expectWrites, expectSyncs };
    }
  }
  assert.equal(wrong, 0, JSON.stringify(first));
  if (baseline !== undefined) assert.equal(openFds(), baseline, 'interrupted writes leaked descriptors');
  t.diagnostic(`interrupted-write stress seed=${FUZZ_SEED ^ 0xfa11} iterations=${iterations} modes=${JSON.stringify(tally)} wrong=${wrong} ms=${Date.now() - started}`);
});

test('the journal-tab harness refuses invalid arguments before building or launching anything', () => {
  const harness = fileURLToPath(new URL('../stress/journal-tabs.mjs', import.meta.url));
  for (const args of [['--engines=nope'], ['--engines=chromium,chromium'], ['--rounds=0'], ['--rounds=NaN'], ['--unknown'], ['a', 'b']]) {
    const result = spawnSync(process.execPath, [harness, ...args], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /journal-args-invalid/);
    assert.equal(result.stdout, '');
  }
});

test('a reporter line glued to unterminated worker output is still found; foreign look-alikes are not evidence', (t) => {
  const root = scratch(t);
  const dir = join(root, 'run');
  const { log } = buildRun(dir, { total: 2, statuses: ['passed', 'passed'] });
  const original = readFileSync(log, 'utf8');
  // Worker output without a trailing newline directly before the reporter's final line.
  writeFileSync(log, original.replace(/STRESS \{"type":"stress-summary"/, 'half a line of test outputSTRESS {"type":"stress-summary"'));
  assert.equal(verifyResultsDir(dir).verdict, 'passed');
  // Text that only resembles a record never replaces the real last record.
  writeFileSync(log, `${original}STRESS {"type":"stress-summary" this is not json\nSTRESS [1,2,3]\nSTRESS {"type":"other"}\n`);
  assert.equal(verifyResultsDir(dir).verdict, 'passed');
});
