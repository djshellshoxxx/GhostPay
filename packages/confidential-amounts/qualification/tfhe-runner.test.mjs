import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  QualificationError,
} from './tfhe-provenance.mjs';
import {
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
  const { parseRunnerArgs, refusedWithDiagnostic, createRealTfheEngine } = await import('./tfhe-runner.mjs');
  const { QualificationError } = await import('./tfhe-provenance.mjs');
  const { fileURLToPath } = await import('node:url');
  const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

  assert.throws(
    () => parseRunnerArgs(['/tmp/out', '--require-clean', '--allow-dirty']),
    (e) => e instanceof QualificationError && e.code === 'INVALID_ARGS',
  );
  for (const emptySeg of ['chromium,', ',firefox', 'chromium,,firefox']) {
    assert.throws(
      () => parseRunnerArgs(['/tmp/out', '--browsers', emptySeg]),
      (e) => e instanceof QualificationError && e.code === 'INVALID_ARGS',
    );
  }
  assert.throws(
    () =>
      refusedWithDiagnostic(() => {
        const obj = {};
        return obj.missing.prop;
      }),
    TypeError,
  );

  // Wave B: missing cached crs-64.bin with cachedCrsSha256 set must fail closed with CRS_HASH_MISMATCH
  const emptyCrsDir = mkdtempSync(join(tmpdir(), 'p13-crs-missing-'));
  try {
    await assert.rejects(
      () => createRealTfheEngine({ repoRoot, outDir: emptyCrsDir, crsBits: 64, cachedCrsSha256: 'a'.repeat(64) }),
      (e) => e instanceof QualificationError && e.code === 'CRS_HASH_MISMATCH',
    );
  } finally {
    rmSync(emptyCrsDir, { recursive: true, force: true });
  }

  // Wave B: real tfhe-worker.mjs refuses symlinked WASM path and propagates fatal error
  const workerDir = mkdtempSync(join(tmpdir(), 'p13-worker-symlink-'));
  try {
    const { symlinkSync } = await import('node:fs');
    const { runWorkerBatch } = await import('./tfhe-runner.mjs');
    const tfheDir = resolve(repoRoot, 'node_modules/@fhevm/sdk/wasm/tfhe/v1.5.3');
    const symWasm = join(workerDir, 'tfhe_bg.wasm');
    symlinkSync(join(tfheDir, 'tfhe_bg.wasm'), symWasm);
    const workerScript = resolve(fileURLToPath(new URL('./tfhe-worker.mjs', import.meta.url)));
    const outcome = await runWorkerBatch({
      workerScript,
      workerData: {
        tfheDir,
        wasmPath: symWasm,
        crsBytes: Buffer.alloc(16),
        crsSha256: '0'.repeat(64),
        seed: '0123456789abcdef0123456789abcdef',
        roundIndices: [0],
        workerId: 0,
        repoRoot,
      },
      onRound: () => {},
      checkBudget: () => false,
      activeWorkers: [],
    });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error ?? '', /regular non-symlink file/i);
  } finally {
    rmSync(workerDir, { recursive: true, force: true });
  }
});

test('Wave D: failed validation never writes a temporary status=passed checkpoint and tfhe-worker refuses missing crsSha256', async (t) => {
  const { existsSync, readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { PINNED_WASM } = await import('./tfhe-provenance.mjs');
  const { runTfheQualification, runWorkerBatch } = await import('./tfhe-runner.mjs');

  const dir = mkdtempSync(join(tmpdir(), 'p13-runner-waved-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

  const fakeEngineFactory = async () => ({
    tfheDir: '/fake/tfhe',
    wasmPath: '/fake/tfhe/tfhe_bg.wasm',
    wasmBytes: Buffer.alloc(16),
    wasmMeta: { ...PINNED_WASM, verified: true },
    crsBytes: Buffer.from('fake-crs'),
    pkBytes: Buffer.from('fake-pk'),
    setup: {
      status: 'passed',
      wasmInitMs: 1,
      localKeygenMs: 1,
      localServerKeyMs: 1,
      crsSource: 'generated',
      crsLoadOrGenerateMs: 2,
      crsSha256: 'c'.repeat(64),
      sizes: { publicKey: 128, crs: 256, provenList: null },
    },
    async encryptProve(value, _meta, { roundIndex }) {
      if (roundIndex === 0) throw new Error('injected round zero failure');
      return Buffer.from(`proof:${value.toString()}`);
    },
    async verifyDecrypt() {
      return 0n;
    },
    async runNegativeSuite() {
      return {};
    },
  });

  const opts = parseRunnerArgs([dir, '--runs', '1', '--crs-bits', '64', '--seed', '0123456789abcdef0123456789abcdef', '--allow-dirty']);
  const res = await runTfheQualification(opts, {
    repoRoot,
    engineFactory: fakeEngineFactory,
    registerSignalHandlers: false,
  });
  assert.equal(res.exitCode, 1);
  assert.equal(res.receipt.status, 'failed');
  assert.notEqual(JSON.parse(readFileSync(join(dir, 'tfhe-checkpoint.json'), 'utf8')).status, 'passed');
  if (existsSync(join(dir, 'tfhe-checkpoint.prev.json'))) {
    assert.notEqual(
      JSON.parse(readFileSync(join(dir, 'tfhe-checkpoint.prev.json'), 'utf8')).status,
      'passed',
      'tfhe-checkpoint.prev.json must never contain an unvalidated optimistic status=passed snapshot',
    );
  }

  // LOW-4: worker with crsSha256: null or empty string must fail with CRS_HASH_MISMATCH
  const tfheDir = resolve(repoRoot, 'node_modules/@fhevm/sdk/wasm/tfhe/v1.5.3');
  const wasmPath = join(tfheDir, 'tfhe_bg.wasm');
  const workerScript = resolve(fileURLToPath(new URL('./tfhe-worker.mjs', import.meta.url)));
  for (const badCrsHash of [null, '']) {
    const out = await runWorkerBatch({
      workerScript,
      workerData: {
        tfheDir,
        wasmPath,
        crsBytes: Buffer.alloc(16),
        crsSha256: badCrsHash,
        seed: '0123456789abcdef0123456789abcdef',
        roundIndices: [0],
        workerId: 0,
        repoRoot,
      },
      onRound: () => {},
      checkBudget: () => false,
      activeWorkers: [],
    });
    assert.equal(out.ok, false);
    assert.match(out.error ?? '', /CRS/i);
  }
});
