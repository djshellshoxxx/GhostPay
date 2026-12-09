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

const eventsOf = (chunks) => chunks.map((line) => JSON.parse(line.replace(/^STRESS /, '')));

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

function scratch(t, prefix = 'ghostpay-stress-verify-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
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
