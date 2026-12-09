import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  executeFuzzCampaign,
  minimizeByteMutation,
  runLightweightFuzz,
  runReceiptCorruptionFuzz,
} from './tfhe-fuzz.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

test('tfhe-fuzz lightweight and receipt corruption suites execute deterministically with zero failures', () => {
  const seed = '0123456789abcdef0123456789abcdef';
  const r1 = runLightweightFuzz({ seed, count: 500, repoRoot: REPO_ROOT });
  const r2 = runLightweightFuzz({ seed, count: 500, repoRoot: REPO_ROOT });
  assert.equal(r1.executed, 500);
  assert.equal(r1.failures.length, 0);
  assert.deepEqual(r1.categoryCounts, r2.categoryCounts);

  const c1 = runReceiptCorruptionFuzz({ seed, count: 100, repoRoot: REPO_ROOT });
  assert.equal(c1.executed, 100);
  assert.equal(c1.failures.length, 0);
});

test('minimizeByteMutation shrinks failing payload to minimal prefix or change', () => {
  // Predicate returns true (meaning "unexpectedly accepted / still failing") whenever byte[0] === 0xaa and length >= 4
  const buf = Buffer.from([0xaa, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]);
  const min = minimizeByteMutation(buf, (candidate) => candidate.length >= 4 && candidate[0] === 0xaa);
  assert.equal(min.length, 4);
  assert.equal(min[0], 0xaa);
});

test('executeFuzzCampaign supports bounded Phase 3 slices, --resume deduplication, and seed mismatch refusal', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-fuzz-resume-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const jsonOut = join(dir, 'final.json');
  const mdOut = join(dir, 'final.md');
  const seed = '0123456789abcdef0123456789abcdef';

  const seenIndices = [];
  const fakeCryptoExecutor = async ({ count, startIndex = 0, maxCases = null, existingState = null, onCase = null }) => {
    const end = maxCases !== null ? Math.min(count, startIndex + maxCases) : count;
    const state = {
      executed: existingState?.executed ?? startIndex,
      positiveControlCount: 4,
      categories: { ...(existingState?.categories ?? { wrongUser: 0 }) },
      failures: [...(existingState?.failures ?? [])],
    };
    for (let i = startIndex; i < end; i += 1) {
      seenIndices.push(i);
      state.executed += 1;
      state.categories.wrongUser = (state.categories.wrongUser ?? 0) + 1;
      onCase?.({ ...state, categories: { ...state.categories }, failures: [...state.failures] });
    }
    return state;
  };

  const part1 = await executeFuzzCampaign({
    outDir: dir,
    seed,
    lightN: 50,
    receiptN: 10,
    cryptoN: 5,
    maxCryptoPerRun: 3,
    resume: false,
    jsonOut,
    mdOut,
    repoRoot: REPO_ROOT,
    cryptoExecutor: fakeCryptoExecutor,
  });
  assert.equal(part1.exitCode, 2);
  assert.equal(part1.status, 'incomplete');
  assert.equal(existsSync(jsonOut), false);
  const ckpt = JSON.parse(readFileSync(join(dir, 'fuzz-checkpoint.json'), 'utf8'));
  assert.equal(ckpt.realCryptoNegatives.executed, 3);

  await assert.rejects(
    () =>
      executeFuzzCampaign({
        outDir: dir,
        seed: 'f'.repeat(32),
        lightN: 50,
        receiptN: 10,
        cryptoN: 5,
        maxCryptoPerRun: 3,
        resume: true,
        repoRoot: REPO_ROOT,
        cryptoExecutor: fakeCryptoExecutor,
      }),
    /seed/i,
  );

  const part2 = await executeFuzzCampaign({
    outDir: dir,
    seed,
    lightN: 50,
    receiptN: 10,
    cryptoN: 5,
    maxCryptoPerRun: 5,
    resume: true,
    jsonOut,
    mdOut,
    repoRoot: REPO_ROOT,
    cryptoExecutor: fakeCryptoExecutor,
  });
  assert.equal(part2.exitCode, 0);
  assert.equal(part2.status, 'passed');
  assert.deepEqual(seenIndices, [0, 1, 2, 3, 4]);
  assert.equal(existsSync(jsonOut), true);
  assert.equal(existsSync(mdOut), true);
  const finalReport = JSON.parse(readFileSync(jsonOut, 'utf8'));
  assert.equal(finalReport.phases.realCryptoNegatives.executed, 5);
  assert.equal(finalReport.phases.realCryptoNegatives.categories.wrongUser, 5);
});

test('tfhe-fuzz rejects zero or NaN case counts instead of passing vacuously', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const script = fileURLToPath(new URL('./tfhe-fuzz.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'p13-fuzz-cli-red-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  for (const args of [
    [dir, '--lightweight', '1', '--receipts', '1', '--crypto', '0'],
    [dir, '--lightweight', '1', '--receipts', '1', '--crypto', 'abc'],
    [dir, '--lightweight', '0', '--receipts', '1', '--crypto', '0'],
  ]) {
    const proc = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 2500 });
    assert.equal(proc.error, undefined, `unexpected timeout/error for ${args.join(' ')}: ${proc.error?.message}`);
    assert.notEqual(proc.status, 0, `expected ${args.join(' ')} to fail nonzero, got 0 (${proc.stdout})`);
  }
});

test('executeFuzzCampaign rejects concurrent runs on the same outDir and clears stale reports when returning incomplete', async (t) => {
  const { writeFileSync } = await import('node:fs');
  const { QualificationError } = await import('./tfhe-provenance.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'p13-fuzz-lock-stale-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seed = '0123456789abcdef0123456789abcdef';

  // 1) Concurrent writer test: hold first campaign active while launching a second in the same dir.
  let enteredFirst;
  let releaseFirst;
  const enteredPromise = new Promise((res) => {
    enteredFirst = res;
  });
  const holdPromise = new Promise((res) => {
    releaseFirst = res;
  });

  const slowExecutor = async ({ existingState }) => {
    enteredFirst();
    await holdPromise;
    return {
      executed: existingState?.executed ?? 1,
      positiveControlCount: 4,
      categories: { wrongUser: 1 },
      failures: [],
    };
  };

  const firstRun = executeFuzzCampaign({
    outDir: dir,
    seed,
    lightN: 10,
    receiptN: 5,
    cryptoN: 1,
    repoRoot: REPO_ROOT,
    cryptoExecutor: slowExecutor,
  });

  await enteredPromise;
  await assert.rejects(
    () =>
      executeFuzzCampaign({
        outDir: dir,
        seed,
        lightN: 10,
        receiptN: 5,
        cryptoN: 1,
        repoRoot: REPO_ROOT,
        cryptoExecutor: async () => ({
          executed: 1,
          positiveControlCount: 4,
          categories: { wrongUser: 1 },
          failures: [],
        }),
      }),
    (err) => err instanceof QualificationError && err.code === 'CONCURRENT_WRITER_ACTIVE',
  );
  releaseFirst();
  const doneFirst = await firstRun;
  assert.equal(doneFirst.status, 'passed');

  // 2) Stale report removal: seed pre-existing tfhe-fuzz.{json,md}, then run bounded incomplete slice.
  const staleDir = mkdtempSync(join(tmpdir(), 'p13-fuzz-stale-report-'));
  t.after(() => rmSync(staleDir, { recursive: true, force: true }));
  writeFileSync(join(staleDir, 'tfhe-fuzz.json'), '{"status":"passed"}\n');
  writeFileSync(join(staleDir, 'tfhe-fuzz.md'), '# stale passed report\n');

  const partial = await executeFuzzCampaign({
    outDir: staleDir,
    seed,
    lightN: 10,
    receiptN: 5,
    cryptoN: 4,
    maxCryptoPerRun: 1,
    resume: false,
    repoRoot: REPO_ROOT,
    cryptoExecutor: async () => ({
      executed: 1,
      positiveControlCount: 4,
      categories: { wrongUser: 1 },
      failures: [],
    }),
  });
  assert.equal(partial.status, 'incomplete');
  assert.equal(existsSync(join(staleDir, 'tfhe-fuzz.json')), false, 'stale tfhe-fuzz.json must be removed on incomplete run');
  assert.equal(existsSync(join(staleDir, 'tfhe-fuzz.md')), false, 'stale tfhe-fuzz.md must be removed on incomplete run');
});

test('Wave C: tfhe-fuzz rejects unknown CLI flags and executeFuzzCampaign refuses checkpoints missing commit/wasm/lockfile pins on resume', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { QualificationError } = await import('./tfhe-provenance.mjs');
  const script = fileURLToPath(new URL('./tfhe-fuzz.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'p13-fuzz-wavec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const unknownCli = spawnSync(process.execPath, [script, dir, '--lightweight', '1', '--receipts', '1', '--crypto', '1', '--bogus'], { encoding: 'utf8', timeout: 2500 });
  assert.notEqual(unknownCli.status, 0);
  assert.match(unknownCli.stderr, /INVALID_ARGS|unknown/i);

  const missingFlagVal = spawnSync(process.execPath, [script, dir, '--seed'], { encoding: 'utf8', timeout: 2500 });
  assert.notEqual(missingFlagVal.status, 0);
  assert.match(missingFlagVal.stderr, /INVALID_ARGS|requires/i);

  const seed = '0123456789abcdef0123456789abcdef';
  const fakeExec = async () => ({ executed: 1, positiveControlCount: 4, categories: { wrongUser: 1 }, failures: [] });
  await executeFuzzCampaign({
    outDir: dir,
    seed,
    lightN: 10,
    receiptN: 5,
    cryptoN: 2,
    maxCryptoPerRun: 1,
    repoRoot: REPO_ROOT,
    cryptoExecutor: fakeExec,
  });

  const ckptPath = join(dir, 'fuzz-checkpoint.json');
  const orig = JSON.parse(readFileSync(ckptPath, 'utf8'));

  for (const [field, code] of [['gitCommit', 'COMMIT_MISMATCH'], ['wasmSha256', 'WASM_HASH_MISMATCH'], ['lockfileSha256', 'LOCKFILE_MISMATCH']]) {
    const broken = structuredClone(orig);
    delete broken[field];
    writeFileSync(ckptPath, JSON.stringify(broken));
    await assert.rejects(
      () => executeFuzzCampaign({ outDir: dir, seed, lightN: 10, receiptN: 5, cryptoN: 2, maxCryptoPerRun: 1, resume: true, repoRoot: REPO_ROOT, cryptoExecutor: fakeExec }),
      (e) => e instanceof QualificationError && e.code === code,
    );
  }
});
