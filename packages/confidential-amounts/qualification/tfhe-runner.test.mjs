import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import {
  QualificationError,
  loadVerifiedPinnedWasm,
} from './tfhe-provenance.mjs';
import {
  createRealTfheEngine,
  parseRunnerArgs,
  refusedWithDiagnostic,
} from './tfhe-runner.mjs';

test('parseRunnerArgs parses valid flags and rejects malformed, unknown, or unsafe arguments', () => {
  const parsed = parseRunnerArgs([
    '/tmp/out',
    '--runs',
    '5',
    '--crs-bits',
    '64',
    '--concurrency',
    '2',
    '--seed',
    '0123456789abcdef0123456789abcdef',
    '--browsers',
    'chromium,firefox',
    '--resume',
    '--allow-dirty',
    '--max-rss-mb',
    '2048',
    '--duration-seconds',
    '600',
  ]);
  assert.equal(parsed.outDir, '/tmp/out');
  assert.equal(parsed.runs, 5);
  assert.equal(parsed.crsBits, 64);
  assert.equal(parsed.concurrency, 2);
  assert.equal(parsed.seed, '0123456789abcdef0123456789abcdef');
  assert.deepEqual(parsed.browsers, ['chromium', 'firefox']);
  assert.equal(parsed.resume, true);
  assert.equal(parsed.allowDirty, true);
  assert.equal(parsed.maxRssMB, 2048);
  assert.equal(parsed.durationLimitSeconds, 600);

  const shorthand = parseRunnerArgs(['/tmp/out2', '--browser']);
  assert.deepEqual(shorthand.browsers, ['chromium']);
  assert.equal(shorthand.runs, 3);
  assert.equal(shorthand.crsBits, 64);

  for (const bad of [
    [],
    ['--runs', '1'],
    ['/tmp/out', '--runs', '0'],
    ['/tmp/out', '--runs', '-3'],
    ['/tmp/out', '--runs', '1.5'],
    ['/tmp/out', '--runs', 'NaN'],
    ['/tmp/out', '--runs'],
    ['/tmp/out', '--crs-bits', '32'],
    ['/tmp/out', '--concurrency', '9'],
    ['/tmp/out', '--concurrency', '0'],
    ['/tmp/out', '--seed', 'nothex'],
    ['/tmp/out', '--browsers', 'opera'],
    ['/tmp/out', '--unknown-flag'],
    ['/tmp/out', 'extra-positional'],
  ]) {
    assert.throws(
      () => parseRunnerArgs(bad),
      (e) => e instanceof QualificationError && e.code === 'INVALID_ARGS',
      `expected INVALID_ARGS for ${JSON.stringify(bad)}`,
    );
  }
});

test('refusedWithDiagnostic catches real rejections and never masks ReferenceError or SyntaxError bugs', () => {
  const okRefusal = refusedWithDiagnostic(() => {
    throw new Error('proof verification failed at offset 42');
  });
  assert.equal(okRefusal.refused, true);
  assert.match(okRefusal.diagnostic, /proof verification failed/);

  const accepted = refusedWithDiagnostic(() => 123n);
  assert.equal(accepted.refused, false);
  assert.equal(accepted.diagnostic, 'unexpectedly accepted');

  assert.throws(
    () =>
      refusedWithDiagnostic(() => {
        // eslint-disable-next-line no-undef
        return nonexistentVariableInHarness;
      }),
    ReferenceError,
  );
  assert.throws(
    () =>
      refusedWithDiagnostic(() => {
        throw new SyntaxError('broken syntax');
      }),
    SyntaxError,
  );
});

test('runWorkerBatch terminates finished worker threads promptly so parent process exits', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-worker-exit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const workerFile = join(dir, 'dangling-worker.mjs');
  writeFileSync(
    workerFile,
    `import { parentPort } from 'node:worker_threads';
parentPort?.on('message', () => {});
parentPort?.postMessage({ type: 'done', workerId: 0 });
`,
  );

  const runnerUrl = new URL('./tfhe-runner.mjs', import.meta.url).href;
  const parentScript = join(dir, 'parent.mjs');
  writeFileSync(
    parentScript,
    `import { runWorkerBatch } from ${JSON.stringify(runnerUrl)};
const out = await runWorkerBatch({
  workerScript: ${JSON.stringify(resolve(workerFile))},
  workerData: {},
  onRound: () => {},
  checkBudget: () => false,
  activeWorkers: [],
});
if (!out.ok) process.exit(2);
`,
  );

  const proc = spawnSync(process.execPath, [parentScript], {
    encoding: 'utf8',
    timeout: 2500,
  });
  assert.equal(proc.error, undefined, `parent timed out or errored: ${proc.error?.message}`);
  assert.equal(proc.status, 0, `expected clean exit 0, got status=${proc.status}, stderr=${proc.stderr}`);
});

test('runWorkerBatch passes SharedArrayBuffer stopFlag and stops synchronous-round worker when budget is exceeded', async (t) => {
  const { runWorkerBatch } = await import('./tfhe-runner.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'p13-worker-stopflag-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const workerFile = join(dir, 'sync-round-worker.mjs');
  writeFileSync(
    workerFile,
    `import { parentPort, workerData } from 'node:worker_threads';
const stopView = workerData?.stopFlag instanceof SharedArrayBuffer ? new Int32Array(workerData.stopFlag) : null;
parentPort?.postMessage({ type: 'round', round: { roundIndex: -1, hasStopFlag: stopView !== null }, rssMB: 10 });
for (let r = 0; r < 12; r += 1) {
  if (stopView && Atomics.load(stopView, 0) !== 0) {
    parentPort?.postMessage({ type: 'stopped', workerId: 0 });
    break;
  }
  const waitUntil = performance.now() + 180;
  while (performance.now() < waitUntil) {
    // busy work simulating synchronous WASM execution without yielding to event loop
  }
  parentPort?.postMessage({ type: 'round', round: { roundIndex: r, hasStopFlag: stopView !== null }, rssMB: 10 });
  if (r === 11) {
    parentPort?.postMessage({ type: 'done', workerId: 0 });
  }
}
`,
  );

  const rounds = [];
  const activeWorkers = [];
  const outcome = await runWorkerBatch({
    workerScript: resolve(workerFile),
    workerData: {},
    onRound: (round) => rounds.push(round),
    checkBudget: () => rounds.length >= 2,
    activeWorkers,
  });

  assert.equal(rounds[0]?.hasStopFlag, true, 'expected workerData.stopFlag to be a SharedArrayBuffer');
  assert.deepEqual(outcome, { ok: false, stopped: true });
  assert.ok(rounds.length < 13, `expected worker to stop before finishing all rounds, got ${rounds.length}`);
  assert.equal(activeWorkers.length, 0);
});

test('parseRunnerArgs rejects conflicting --require-clean and --allow-dirty and refusedWithDiagnostic rethrows TypeError', async () => {
  const { parseRunnerArgs, refusedWithDiagnostic } = await import('./tfhe-runner.mjs');
  const { QualificationError } = await import('./tfhe-provenance.mjs');
  assert.throws(
    () => parseRunnerArgs(['/tmp/out', '--require-clean', '--allow-dirty']),
    (e) => e instanceof QualificationError && e.code === 'INVALID_ARGS',
  );
  assert.throws(
    () =>
      refusedWithDiagnostic(() => {
        const obj = {};
        return obj.missing.prop;
      }),
    TypeError,
  );
});

test('an invalid cached CRS is rejected before allocating a local TFHE server key', async (t) => {
  let tfheDir;
  try {
    ({ tfheDir } = loadVerifiedPinnedWasm({}));
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
    return t.skip('optional TFHE SDK unavailable');
  }
  const dir = mkdtempSync(join(tmpdir(), 'p13-crs-before-key-'));
  const tfhe = await import(pathToFileURL(join(tfheDir, 'tfhe.js')).href);
  const newServerKey = tfhe.TfheServerKey.new;
  let allocations = 0;
  try {
    tfhe.TfheServerKey.new = () => {
      allocations++;
      throw new Error('unexpected server key allocation');
    };
    writeFileSync(join(dir, 'crs-64.bin'), 'invalid local fixture');
    await assert.rejects(
      createRealTfheEngine({ outDir: dir, crsBits: 64, cachedCrsSha256: '0'.repeat(64) }),
      (err) => err.code === 'CRS_HASH_MISMATCH',
    );
    assert.equal(allocations, 0);
  } finally {
    tfhe.TfheServerKey.new = newServerKey;
    rmSync(dir, { recursive: true, force: true });
  }
});
