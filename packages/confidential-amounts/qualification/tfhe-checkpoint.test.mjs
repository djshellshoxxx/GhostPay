import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  acquireRunLock,
  assertSafeDir,
  createCheckpointManager,
  loadForResume,
  resolveSafeChild,
  writeJsonAtomic,
} from './tfhe-checkpoint.mjs';
import { QualificationError, captureProvenance } from './tfhe-provenance.mjs';
import { deriveTestId } from './tfhe-prng.mjs';
import { buildEmptyReceiptV2, sealReceipt } from './tfhe-schema.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'p13-ckpt-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('path traversal and symlink escapes are rejected', (t) => {
  const dir = makeTempDir(t);
  assert.throws(() => assertSafeDir(''), /directory/i);
  assert.throws(() => assertSafeDir('/tmp/bad\x00dir'), /NUL/i);

  const linkDir = join(dir, 'linkdir');
  const realDir = join(dir, 'realdir');
  mkdirSync(realDir);
  symlinkSync(realDir, linkDir);
  assert.throws(() => assertSafeDir(linkDir), /symlink/i);

  for (const bad of ['../x.json', 'sub/x.json', '..\\x.json', '.hidden/x', '', 'a\x00b']) {
    assert.throws(() => resolveSafeChild(realDir, bad), /invalid filename|path/i);
  }
  const secretFile = join(dir, 'outside.txt');
  writeFileSync(secretFile, 'do-not-overwrite');
  symlinkSync(secretFile, join(realDir, 'tfhe-local.json'));
  assert.throws(() => resolveSafeChild(realDir, 'tfhe-local.json'), /symlink/i);
});

test('writeJsonAtomic preserves prior committed file on ENOSPC or EACCES write failure', (t) => {
  const dir = makeTempDir(t);
  writeJsonAtomic(dir, 'tfhe-checkpoint.json', { seq: 1 });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'tfhe-checkpoint.json'), 'utf8')), { seq: 1 });

  const enospcFs = {
    writeSync() {
      const err = new Error('no space left');
      err.code = 'ENOSPC';
      throw err;
    },
  };
  assert.throws(
    () => writeJsonAtomic(dir, 'tfhe-checkpoint.json', { seq: 2 }, { fsOps: enospcFs }),
    (e) => e instanceof QualificationError && e.code === 'DISK_FULL',
  );
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'tfhe-checkpoint.json'), 'utf8')), { seq: 1 });

  const eaccesFs = {
    openSync() {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    },
  };
  assert.throws(
    () => writeJsonAtomic(dir, 'tfhe-checkpoint.json', { seq: 3 }, { fsOps: eaccesFs }),
    (e) => e instanceof QualificationError && e.code === 'PERMISSION_DENIED',
  );
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'tfhe-checkpoint.json'), 'utf8')), { seq: 1 });
});

test('acquireRunLock blocks concurrent live writer and recovers dead stale lock safely', (t) => {
  const dir = makeTempDir(t);
  const lock1 = acquireRunLock(dir, { runId: 'run-1', recoverStale: false });
  assert.throws(
    () => acquireRunLock(dir, { runId: 'run-2', recoverStale: true }),
    (e) => e instanceof QualificationError && e.code === 'CONCURRENT_WRITER_ACTIVE',
  );
  lock1.release();
  assert.equal(existsSync(join(dir, 'tfhe-local.lock')), false);

  // Simulate dead process lockfile using an impossible high PID.
  writeFileSync(
    join(dir, 'tfhe-local.lock'),
    JSON.stringify({ pid: 999999, runId: 'dead-run', startedAt: '2026-12-08T00:00:00Z' }),
  );
  assert.throws(
    () => acquireRunLock(dir, { runId: 'run-3', recoverStale: false }),
    (e) => e instanceof QualificationError && e.code === 'CONCURRENT_WRITER_ACTIVE',
  );
  const lock3 = acquireRunLock(dir, { runId: 'run-3', recoverStale: true });
  lock3.release();
});

test('CheckpointManager and loadForResume deduplicate rounds and reject corruption or provenance mismatch', (t) => {
  const dir = makeTempDir(t);
  const prov = captureProvenance({ repoRoot: REPO_ROOT, verifyWasm: true });
  const mgr = createCheckpointManager({ outDir: dir });

  const receipt = buildEmptyReceiptV2({
    runId: 'run-resumable',
    seed: '0123456789abcdef0123456789abcdef',
    crsBits: 64,
    targetRuns: 3,
    concurrency: 1,
    provenance: prov,
  });
  receipt.node.rounds.push({
    roundIndex: 0,
    testId: deriveTestId('node-round', receipt.parameters.seed, 0),
    status: 'passed',
    valueBitsClass: 'boundary-1',
    encryptProveMs: 100,
    verifyExpandDecryptMs: 200,
    provenListBytes: 18794,
    workerId: 0,
    error: null,
  });
  receipt.node.completedRounds = 1;
  mgr.save(receipt);

  const resumed = loadForResume(dir, prov, { crsBits: 64, allowDirty: true });
  assert.equal(resumed.completedByIndex.size, 1);
  assert.equal(resumed.seed, '0123456789abcdef0123456789abcdef');

  // Seed mismatch rejected
  assert.throws(
    () => loadForResume(dir, prov, { crsBits: 64, seed: 'fedcba9876543210fedcba9876543210', allowDirty: true }),
    (e) => e instanceof QualificationError && e.code === 'RESUME_PARAM_MISMATCH',
  );

  // Provenance mismatch rejected
  assert.throws(
    () => loadForResume(dir, { ...prov, gitCommit: '0'.repeat(40) }, { crsBits: 64, allowDirty: true }),
    (e) => e instanceof QualificationError && e.code === 'COMMIT_MISMATCH',
  );

  // Corruption rejected
  writeFileSync(join(dir, 'tfhe-checkpoint.json'), '{"broken": ');
  assert.throws(
    () => loadForResume(dir, prov, { crsBits: 64, allowDirty: true }),
    (e) => e instanceof QualificationError && e.code === 'CHECKPOINT_CORRUPT',
  );

  // Duplicate round inside sealed checkpoint rejected
  const dup = buildEmptyReceiptV2({
    runId: 'run-dup',
    seed: '0123456789abcdef0123456789abcdef',
    crsBits: 64,
    targetRuns: 2,
    concurrency: 1,
    provenance: prov,
  });
  dup.node.rounds.push(
    {
      roundIndex: 0,
      testId: deriveTestId('node-round', dup.parameters.seed, 0),
      status: 'passed',
      valueBitsClass: 'boundary-1',
      encryptProveMs: 10,
      verifyExpandDecryptMs: 20,
      provenListBytes: 18794,
      workerId: 0,
      error: null,
    },
    {
      roundIndex: 0,
      testId: deriveTestId('node-round', dup.parameters.seed, 0),
      status: 'passed',
      valueBitsClass: 'boundary-1',
      encryptProveMs: 10,
      verifyExpandDecryptMs: 20,
      provenListBytes: 18794,
      workerId: 0,
      error: null,
    },
  );
  writeJsonAtomic(dir, 'tfhe-checkpoint.json', sealReceipt(dup));
  assert.throws(
    () => loadForResume(dir, prov, { crsBits: 64, allowDirty: true }),
    (e) => e instanceof QualificationError && e.code === 'DUPLICATE_RESULT',
  );

  const failedCkpt = buildEmptyReceiptV2({
    runId: 'run-fail',
    seed: '0123456789abcdef0123456789abcdef',
    crsBits: 64,
    targetRuns: 2,
    concurrency: 1,
    provenance: prov,
  });
  failedCkpt.node.rounds.push({
    roundIndex: 0,
    testId: deriveTestId('node-round', failedCkpt.parameters.seed, 0),
    status: 'failed',
    valueBitsClass: 'boundary-1',
    encryptProveMs: 10,
    verifyExpandDecryptMs: null,
    provenListBytes: null,
    workerId: 0,
    error: 'decrypt mismatch',
  });
  writeJsonAtomic(dir, 'tfhe-checkpoint.json', sealReceipt(failedCkpt));
  assert.throws(
    () => loadForResume(dir, prov, { crsBits: 64, allowDirty: true }),
    (e) => e instanceof QualificationError && e.code === 'PRIOR_FAILURE_RECORDED',
  );
});

test('acquireRunLock refuses stale unlink if lockfile changed owner mid-recovery and loadForResume rejects oversized files', (t) => {
  const dir = makeTempDir(t);
  const lockPath = join(dir, 'tfhe-local.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 999_999, runId: 'dead-holder', startedAt: new Date().toISOString() }));

  // Simulate another writer swapping the dead lock for an active lock before unlink executes.
  let swapped = false;
  assert.throws(
    () =>
      acquireRunLock(dir, {
        runId: 'loser',
        recoverStale: true,
        fsOps: {
          readFileSync: (...args) => {
            const out = readFileSync(...args);
            if (!swapped) {
              swapped = true;
              writeFileSync(lockPath, JSON.stringify({ pid: process.pid, runId: 'concurrent-winner', startedAt: new Date().toISOString() }));
            }
            return out;
          },
        },
      }),
    (e) => e instanceof QualificationError && e.code === 'CONCURRENT_WRITER_ACTIVE',
  );
  const surviving = JSON.parse(readFileSync(lockPath, 'utf8'));
  assert.equal(surviving.runId, 'concurrent-winner');

  const prov = captureProvenance({ repoRoot: REPO_ROOT, verifyWasm: true });
  const bigDir = makeTempDir(t);
  writeFileSync(join(bigDir, 'tfhe-checkpoint.json'), '{');
  assert.throws(
    () => loadForResume(bigDir, prov, { crsBits: 64, allowDirty: true, maxBytes: 0 }),
    (e) => e instanceof QualificationError && e.code === 'CHECKPOINT_CORRUPT',
  );
});

test('Wave B: acquireRunLock rejects symlink lock and recovers dead .recover lock; loadForResume validates targetRuns, testId, timings, and skipped rounds', (t) => {
  const dirSymlink = makeTempDir(t);
  const secretTarget = join(dirSymlink, 'secret.txt');
  writeFileSync(secretTarget, 'secret');
  symlinkSync(secretTarget, join(dirSymlink, 'tfhe-local.lock'));
  assert.throws(
    () => acquireRunLock(dirSymlink, { runId: 'symlink-test', recoverStale: true }),
    (e) => e instanceof QualificationError && e.code === 'INVALID_PATH',
  );

  // Dead tfhe-local.lock.recover from crashed recovery must recover cleanly
  const dirRecover = makeTempDir(t);
  writeFileSync(
    join(dirRecover, 'tfhe-local.lock'),
    JSON.stringify({ pid: 999_999, runId: 'dead-main', startedAt: new Date().toISOString() }),
  );
  writeFileSync(
    join(dirRecover, 'tfhe-local.lock.recover'),
    JSON.stringify({ pid: 999_998, runId: 'dead-recoverer', startedAt: new Date().toISOString() }),
  );
  const recoveredLock = acquireRunLock(dirRecover, { runId: 'new-winner', recoverStale: true });
  assert.equal(existsSync(join(dirRecover, 'tfhe-local.lock.recover')), false);
  recoveredLock.release();

  // loadForResume checks targetRuns >= saved roundIndex + 1, valid testId, non-null timings on passed round, and skipped status
  const dirResume = makeTempDir(t);
  const prov = captureProvenance({ repoRoot: REPO_ROOT, verifyWasm: true });
  const baseCkpt = buildEmptyReceiptV2({
    runId: 'run-b',
    seed: '0123456789abcdef0123456789abcdef',
    crsBits: 64,
    targetRuns: 3,
    concurrency: 1,
    provenance: prov,
  });
  baseCkpt.node.rounds.push({
    roundIndex: 2,
    testId: deriveTestId('node-round', baseCkpt.parameters.seed, 2),
    status: 'passed',
    valueBitsClass: 'boundary-0',
    encryptProveMs: 10,
    verifyExpandDecryptMs: 20,
    provenListBytes: 18794,
    workerId: 0,
    error: null,
  });
  writeJsonAtomic(dirResume, 'tfhe-checkpoint.json', sealReceipt(baseCkpt));
  assert.throws(
    () => loadForResume(dirResume, prov, { crsBits: 64, targetRuns: 2, allowDirty: true }),
    (e) => e instanceof QualificationError && e.code === 'RESUME_PARAM_MISMATCH',
  );

  const badTestId = structuredClone(baseCkpt);
  badTestId.node.rounds[0].testId = 'forged-id';
  writeJsonAtomic(dirResume, 'tfhe-checkpoint.json', sealReceipt(badTestId));
  assert.throws(
    () => loadForResume(dirResume, prov, { crsBits: 64, targetRuns: 3, allowDirty: true }),
    (e) => e instanceof QualificationError && e.code === 'CHECKPOINT_CORRUPT',
  );

  const nullTimings = structuredClone(baseCkpt);
  nullTimings.node.rounds[0].encryptProveMs = null;
  writeJsonAtomic(dirResume, 'tfhe-checkpoint.json', sealReceipt(nullTimings));
  assert.throws(
    () => loadForResume(dirResume, prov, { crsBits: 64, targetRuns: 3, allowDirty: true }),
    (e) => e instanceof QualificationError && e.code === 'CHECKPOINT_CORRUPT',
  );

  const skippedCkpt = structuredClone(baseCkpt);
  skippedCkpt.node.rounds[0].status = 'skipped';
  writeJsonAtomic(dirResume, 'tfhe-checkpoint.json', sealReceipt(skippedCkpt));
  assert.throws(
    () => loadForResume(dirResume, prov, { crsBits: 64, targetRuns: 3, allowDirty: true }),
    (e) => e instanceof QualificationError && e.code === 'PRIOR_FAILURE_RECORDED',
  );
});
