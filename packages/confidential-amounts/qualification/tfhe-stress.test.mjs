import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  formatStressMarkdown,
  runInterruptRecoveryBatch,
} from './tfhe-stress.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

test('runInterruptRecoveryBatch executes bounded deterministic fault/resume scenarios cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-stress-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const res = await runInterruptRecoveryBatch({
    outDir: dir,
    syntheticCount: 5,
    realCryptoCount: 0,
    seed: '0123456789abcdef0123456789abcdef',
    repoRoot: REPO_ROOT,
  });

  assert.equal(res.status, 'passed');
  assert.equal(res.totalScenarios, 5);
  assert.equal(res.passedScenarios, 5);
  assert.equal(res.failedScenarios, 0);
  const md = formatStressMarkdown(res);
  assert.match(md, /passed/);
});

test('runInterruptRecoveryBatch supports --resume without duplicating completed scenarios and returns incomplete exit status', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-stress-resume-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seed = '1123456789abcdef0123456789abcdef';

  const partial = await runInterruptRecoveryBatch({
    outDir: dir,
    syntheticCount: 2,
    realCryptoCount: 0,
    maxScenariosPerRun: 1,
    seed,
    repoRoot: REPO_ROOT,
  });
  assert.equal(partial.status, 'incomplete');
  assert.equal(partial.totalScenarios, 1);

  const full = await runInterruptRecoveryBatch({
    outDir: dir,
    syntheticCount: 2,
    realCryptoCount: 0,
    maxScenariosPerRun: 5,
    resume: true,
    seed,
    repoRoot: REPO_ROOT,
  });
  assert.equal(full.status, 'passed');
  assert.equal(full.totalScenarios, 2);
  assert.equal(full.passedScenarios, 2);
  assert.deepEqual(
    full.scenarios.map((s) => s.index),
    [0, 1],
  );
});

test('tfhe-stress rejects vacuous zero-count and invalid-levels CLI arguments with nonzero exit', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const script = fileURLToPath(new URL('./tfhe-stress.mjs', import.meta.url));

  const badLevels = spawnSync(process.execPath, [script, '--mode', 'concurrency', '--levels', '99'], { encoding: 'utf8' });
  assert.notEqual(badLevels.status, 0, `expected invalid --levels to fail nonzero, got 0 (${badLevels.stdout})`);

  const zeroInterrupt = spawnSync(process.execPath, [script, '--mode', 'interrupt-recovery', '--synthetic', '0', '--real', '0'], { encoding: 'utf8' });
  assert.notEqual(zeroInterrupt.status, 0, `expected zero scenarios to fail nonzero, got 0 (${zeroInterrupt.stdout})`);
});

test('runInterruptRecoveryBatch rejects changed scenario kinds/counts on resume and clears stale reports when incomplete', async (t) => {
  const { existsSync, writeFileSync } = await import('node:fs');
  const { QualificationError } = await import('./tfhe-provenance.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'p13-stress-mismatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seed = '0123456789abcdef0123456789abcdef';

  // Save 1 synthetic scenario cleanly
  const first = await runInterruptRecoveryBatch({
    outDir: dir,
    syntheticCount: 1,
    realCryptoCount: 0,
    seed,
    repoRoot: REPO_ROOT,
  });
  assert.equal(first.status, 'passed');
  assert.equal(existsSync(join(dir, 'interrupt-recovery-report.json')), true);
  assert.equal(existsSync(join(dir, 'interrupt-recovery-report.md')), true);

  // Resuming with swapped kind/count (0 synthetic, 1 real) must throw RESUME_PARAM_MISMATCH
  // instead of trusting index 0 synthetic as passed real-tfhe-wasm.
  await assert.rejects(
    () =>
      runInterruptRecoveryBatch({
        outDir: dir,
        syntheticCount: 0,
        realCryptoCount: 1,
        resume: true,
        seed,
        repoRoot: REPO_ROOT,
      }),
    (err) => err instanceof QualificationError && err.code === 'RESUME_PARAM_MISMATCH',
  );

  // Running an incomplete bounded rerun in a dir with stale reports must clear them.
  const partialDir = mkdtempSync(join(tmpdir(), 'p13-stress-stale-'));
  t.after(() => rmSync(partialDir, { recursive: true, force: true }));
  writeFileSync(join(partialDir, 'interrupt-recovery-report.json'), '{"status":"passed"}\n');
  writeFileSync(join(partialDir, 'interrupt-recovery-report.md'), '# stale passed report\n');

  const partial = await runInterruptRecoveryBatch({
    outDir: partialDir,
    syntheticCount: 2,
    realCryptoCount: 0,
    maxScenariosPerRun: 1,
    resume: false,
    seed,
    repoRoot: REPO_ROOT,
  });
  assert.equal(partial.status, 'incomplete');
  assert.equal(existsSync(join(partialDir, 'interrupt-recovery-report.json')), false);
  assert.equal(existsSync(join(partialDir, 'interrupt-recovery-report.md')), false);

  // Concurrent lock guard prevents simultaneous writers in same outDir
  const lockDir = mkdtempSync(join(tmpdir(), 'p13-stress-lock-'));
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));
  const { acquireRunLock } = await import('./tfhe-checkpoint.mjs');
  const held = acquireRunLock(lockDir, { runId: 'external-holder' });
  try {
    await assert.rejects(
      () =>
        runInterruptRecoveryBatch({
          outDir: lockDir,
          syntheticCount: 1,
          realCryptoCount: 0,
          seed,
          repoRoot: REPO_ROOT,
        }),
      (err) => err instanceof QualificationError && err.code === 'CONCURRENT_WRITER_ACTIVE',
    );
  } finally {
    held.release();
  }
});
