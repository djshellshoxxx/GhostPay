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
