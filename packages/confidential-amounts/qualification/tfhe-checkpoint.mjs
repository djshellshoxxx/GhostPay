// Atomic checkpoint/evidence persistence, exclusive writer locking, path-traversal protection,
// and deduplicated resumable state loading for P13 local TFHE qualification.
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { assertSanitizedReceipt } from './tfhe-diagnostics.mjs';
import { deriveTestId } from './tfhe-prng.mjs';
import { QualificationError, compareProvenance, sha256Hex } from './tfhe-provenance.mjs';
import {
  EXEC_STATUSES,
  RECEIPT_SCHEMA_V2,
  sealReceipt,
  verifyReceiptIntegrity,
} from './tfhe-schema.mjs';

const SAFE_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function assertSafeDir(outDir) {
  if (typeof outDir !== 'string' || outDir.trim() === '') {
    throw new QualificationError('INVALID_PATH', 'output directory must be a non-empty string');
  }
  if (outDir.includes('\0')) {
    throw new QualificationError('INVALID_PATH', 'output directory contains NUL byte');
  }
  const abs = resolve(outDir);
  if (nodeFs.existsSync(abs)) {
    const st = nodeFs.lstatSync(abs);
    if (st.isSymbolicLink()) {
      throw new QualificationError('INVALID_PATH', 'output directory must not be a symlink');
    }
    if (!st.isDirectory()) {
      throw new QualificationError('INVALID_PATH', 'output path exists and is not a directory');
    }
    return abs;
  }
  const parent = dirname(abs);
  if (nodeFs.existsSync(parent)) {
    const pst = nodeFs.lstatSync(parent);
    if (pst.isSymbolicLink()) {
      throw new QualificationError('INVALID_PATH', 'parent of output directory must not be a symlink');
    }
  }
  nodeFs.mkdirSync(abs, { recursive: true, mode: 0o700 });
  return abs;
}

export function resolveSafeChild(dir, filename) {
  if (typeof filename !== 'string' || filename.includes('\0')) {
    throw new QualificationError('INVALID_PATH', 'invalid filename');
  }
  if (filename === '.' || filename === '..' || filename.includes('/') || filename.includes('\\') || !SAFE_FILENAME_RE.test(filename)) {
    throw new QualificationError('INVALID_PATH', `invalid filename: ${filename}`);
  }
  const absDir = resolve(dir);
  const target = resolve(absDir, filename);
  if (!target.startsWith(absDir + sep)) {
    throw new QualificationError('INVALID_PATH', `path escapes directory: ${filename}`);
  }
  if (nodeFs.existsSync(target)) {
    const st = nodeFs.lstatSync(target);
    if (st.isSymbolicLink()) {
      throw new QualificationError('INVALID_PATH', `refusing symlink target: ${filename}`);
    }
    if (!st.isFile()) {
      throw new QualificationError('INVALID_PATH', `target is not a regular file: ${filename}`);
    }
  }
  return target;
}

export function removeRegularFileIfExists(dir, filename) {
  const absDir = resolve(dir);
  if (!nodeFs.existsSync(absDir)) return;
  const dirSt = nodeFs.lstatSync(absDir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new QualificationError('INVALID_PATH', 'directory path must be a regular directory');
  }
  const target = resolveSafeChild(absDir, filename);
  try {
    nodeFs.unlinkSync(target);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw mapFsError(err, `failed to remove ${filename}`);
    }
  }
}

function mapFsError(err, fallbackMsg) {
  if (err instanceof QualificationError) return err;
  if (err && err.code === 'ENOSPC') {
    return new QualificationError('DISK_FULL', `${fallbackMsg}: disk full (ENOSPC)`);
  }
  if (err && (err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'EROFS')) {
    return new QualificationError('PERMISSION_DENIED', `${fallbackMsg}: permission denied (${err.code})`);
  }
  return new QualificationError('IO_FAILED', `${fallbackMsg}: ${err?.message ?? String(err)}`);
}

export function writeBytesAtomic(dir, filename, content, { fsOps = {} } = {}) {
  const fs = {
    openSync: fsOps.openSync ?? nodeFs.openSync,
    writeSync: fsOps.writeSync ?? nodeFs.writeSync,
    fsyncSync: fsOps.fsyncSync ?? nodeFs.fsyncSync,
    closeSync: fsOps.closeSync ?? nodeFs.closeSync,
    renameSync: fsOps.renameSync ?? nodeFs.renameSync,
    unlinkSync: fsOps.unlinkSync ?? nodeFs.unlinkSync,
  };
  const absDir = assertSafeDir(dir);
  const target = resolveSafeChild(absDir, filename);
  const tmpName = `.tmp-${filename}-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tmpPath = join(absDir, tmpName);
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (n <= 0) throw new Error('short write returned 0 bytes');
      offset += n;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, target);
    try {
      const dfd = fs.openSync(absDir, 'r');
      try {
        fs.fsyncSync(dfd);
      } finally {
        fs.closeSync(dfd);
      }
    } catch {
      // Directory fsync is best-effort across filesystems.
    }
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close cleanup errors.
      }
    }
    try {
      if (nodeFs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp unlink errors.
    }
    throw mapFsError(err, `atomic write failed for ${filename}`);
  }
}

export function writeJsonAtomic(dir, filename, data, { fsOps = {} } = {}) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  writeBytesAtomic(dir, filename, text, { fsOps });
}

export function writeTextAtomic(dir, filename, text, { fsOps = {} } = {}) {
  writeBytesAtomic(dir, filename, String(text), { fsOps });
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export const MAX_CHECKPOINT_BYTES = 16 * 1024 * 1024;

export function readRegularJsonFile(filePath, { maxBytes = MAX_CHECKPOINT_BYTES, code = 'CHECKPOINT_CORRUPT' } = {}) {
  let st;
  try {
    st = nodeFs.lstatSync(filePath);
  } catch (err) {
    throw new QualificationError(code, `cannot stat file: ${err?.message ?? 'stat failed'}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new QualificationError(code, 'target is a symlink or non-regular file');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || st.size > maxBytes) {
    throw new QualificationError(code, `file exceeds maximum allowed bytes (${st.size} > ${maxBytes})`);
  }
  try {
    return JSON.parse(nodeFs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new QualificationError(code, `JSON is unreadable: ${err?.message ?? 'parse error'}`);
  }
}

export function acquireRunLock(outDir, { runId, recoverStale = true, fsOps = {} } = {}) {
  if (typeof runId !== 'string' || runId.length === 0) {
    throw new QualificationError('INVALID_INPUT', 'runId is required to acquire lock');
  }
  const readFile = fsOps.readFileSync ?? nodeFs.readFileSync;
  const absDir = assertSafeDir(outDir);
  const lockPath = resolveSafeChild(absDir, 'tfhe-local.lock');
  const recoverPath = resolveSafeChild(absDir, 'tfhe-local.lock.recover');
  const payload = JSON.stringify({ pid: process.pid, runId, startedAt: new Date().toISOString() });

  const openRecoverGuard = () => {
    const recPayload = JSON.stringify({ pid: process.pid, runId, startedAt: new Date().toISOString() });
    for (let rAttempt = 0; rAttempt < 2; rAttempt += 1) {
      let rfd = null;
      try {
        rfd = nodeFs.openSync(recoverPath, 'wx', 0o600);
        nodeFs.writeSync(rfd, recPayload, 0, 'utf8');
        nodeFs.fsyncSync(rfd);
        return rfd;
      } catch (guardErr) {
        if (rfd !== null) {
          try {
            nodeFs.closeSync(rfd);
          } catch {
            // ignore
          }
        }
        if (guardErr?.code !== 'EEXIST') {
          throw mapFsError(guardErr, 'failed to acquire stale lock recovery guard');
        }
        try {
          const rst = nodeFs.lstatSync(recoverPath);
          if (rst.isSymbolicLink() || !rst.isFile()) {
            throw new QualificationError('INVALID_PATH', 'writer lock recovery guard is a symlink or non-regular file');
          }
          const recHolder = JSON.parse(nodeFs.readFileSync(recoverPath, 'utf8'));
          if (rAttempt === 0 && recHolder && !isPidAlive(recHolder.pid)) {
            nodeFs.unlinkSync(recoverPath);
            continue;
          }
        } catch (recErr) {
          if (recErr instanceof QualificationError) throw recErr;
        }
        throw new QualificationError('CONCURRENT_WRITER_ACTIVE', 'stale lock recovery already in progress');
      }
    }
    throw new QualificationError('CONCURRENT_WRITER_ACTIVE', 'stale lock recovery already in progress');
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    let fd = null;
    try {
      fd = nodeFs.openSync(lockPath, 'wx', 0o600);
      nodeFs.writeSync(fd, payload, 0, 'utf8');
      nodeFs.fsyncSync(fd);
      nodeFs.closeSync(fd);
      fd = null;
      return {
        lockPath,
        release() {
          try {
            if (!nodeFs.existsSync(lockPath)) return;
            const st = nodeFs.lstatSync(lockPath);
            if (st.isSymbolicLink()) return;
            const raw = JSON.parse(nodeFs.readFileSync(lockPath, 'utf8'));
            if (raw?.runId === runId && raw?.pid === process.pid) {
              nodeFs.unlinkSync(lockPath);
            }
          } catch {
            // Best-effort lock cleanup if lock already disappeared or unreadable on teardown.
          }
        },
      };
    } catch (err) {
      if (fd !== null) {
        try {
          nodeFs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (err?.code !== 'EEXIST') {
        throw mapFsError(err, 'failed to acquire qualification writer lock');
      }
      try {
        const preSt = nodeFs.lstatSync(lockPath);
        if (preSt.isSymbolicLink() || !preSt.isFile()) {
          throw new QualificationError('INVALID_PATH', 'writer lock is a symlink or non-regular file');
        }
      } catch (statErr) {
        if (statErr instanceof QualificationError) throw statErr;
        if (statErr?.code === 'ENOENT') continue;
      }
      let holder = null;
      try {
        holder = JSON.parse(readFile(lockPath, 'utf8'));
      } catch {
        holder = null;
      }
      const holderAlive = holder ? isPidAlive(holder.pid) : true;
      if (holderAlive || !recoverStale) {
        throw new QualificationError(
          'CONCURRENT_WRITER_ACTIVE',
          `another TFHE qualification writer holds lock (pid=${holder?.pid ?? 'unknown'}, runId=${holder?.runId ?? 'unknown'})`,
        );
      }

      const recoverFd = openRecoverGuard();
      try {
        if (nodeFs.existsSync(lockPath)) {
          const st = nodeFs.lstatSync(lockPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new QualificationError('INVALID_PATH', 'writer lock is a symlink or non-regular file');
          }
          let current = null;
          try {
            current = JSON.parse(nodeFs.readFileSync(lockPath, 'utf8'));
          } catch {
            current = null;
          }
          if (!current || current.pid !== holder.pid || current.runId !== holder.runId || isPidAlive(current.pid)) {
            throw new QualificationError(
              'CONCURRENT_WRITER_ACTIVE',
              `writer lock changed owner during recovery (pid=${current?.pid ?? 'unknown'}, runId=${current?.runId ?? 'unknown'})`,
            );
          }
          try {
            nodeFs.unlinkSync(lockPath);
          } catch (unlinkErr) {
            if (unlinkErr?.code !== 'ENOENT') {
              throw mapFsError(unlinkErr, 'failed to clear stale writer lock');
            }
          }
        }
      } finally {
        try {
          nodeFs.closeSync(recoverFd);
        } catch {
          // ignore
        }
        try {
          nodeFs.unlinkSync(recoverPath);
        } catch {
          // ignore
        }
      }
    }
  }
  throw new QualificationError('CONCURRENT_WRITER_ACTIVE', 'could not acquire exclusive qualification writer lock');
}

export function createCheckpointManager({ outDir, fsOps = {} } = {}) {
  const absDir = assertSafeDir(outDir);
  return {
    outDir: absDir,
    save(receipt) {
      const sealed = sealReceipt(receipt);
      const curPath = resolveSafeChild(absDir, 'tfhe-checkpoint.json');
      if (nodeFs.existsSync(curPath)) {
        try {
          const prev = readRegularJsonFile(curPath, { code: 'CHECKPOINT_CORRUPT' });
          verifyReceiptIntegrity(prev);
          writeJsonAtomic(absDir, 'tfhe-checkpoint.prev.json', prev, { fsOps });
        } catch {
          // Never overwrite backup with a corrupt current checkpoint.
        }
      }
      writeJsonAtomic(absDir, 'tfhe-checkpoint.json', sealed, { fsOps });
      return sealed;
    },
    saveFinal(receipt) {
      const sealed = this.save(receipt);
      writeJsonAtomic(absDir, 'tfhe-local.json', sealed, { fsOps });
      return sealed;
    },
  };
}

export function loadForResume(
  outDir,
  expectedProvenance,
  { crsBits, seed = undefined, targetRuns = undefined, allowDirty = false, requireClean = false, maxBytes = MAX_CHECKPOINT_BYTES } = {},
) {
  const absDir = assertSafeDir(outDir);
  const ckptPath = resolveSafeChild(absDir, 'tfhe-checkpoint.json');
  if (!nodeFs.existsSync(ckptPath)) {
    throw new QualificationError('CHECKPOINT_MISSING', 'no tfhe-checkpoint.json found to resume');
  }
  const parsed = readRegularJsonFile(ckptPath, { maxBytes, code: 'CHECKPOINT_CORRUPT' });
  if (!parsed || parsed.schema !== RECEIPT_SCHEMA_V2) {
    throw new QualificationError('CHECKPOINT_CORRUPT', 'checkpoint schema is missing or unsupported');
  }
  try {
    verifyReceiptIntegrity(parsed);
    assertSanitizedReceipt(parsed);
  } catch (err) {
    throw new QualificationError('CHECKPOINT_CORRUPT', err?.message ?? 'checkpoint failed integrity check');
  }

  compareProvenance(parsed.provenance, expectedProvenance, { allowDirty, requireClean });

  if (parsed.parameters?.crsBits !== crsBits) {
    throw new QualificationError(
      'RESUME_PARAM_MISMATCH',
      `checkpoint crsBits=${parsed.parameters?.crsBits} differs from requested crsBits=${crsBits}`,
    );
  }
  if (seed !== undefined && parsed.parameters?.seed !== seed) {
    throw new QualificationError(
      'RESUME_PARAM_MISMATCH',
      `checkpoint seed=${parsed.parameters?.seed} differs from requested seed=${seed}`,
    );
  }

  const crsFile = resolveSafeChild(absDir, `crs-${crsBits}.bin`);
  if (parsed.setup?.crsSha256 && nodeFs.existsSync(crsFile)) {
    const actualCrsHash = sha256Hex(nodeFs.readFileSync(crsFile));
    if (actualCrsHash !== parsed.setup.crsSha256) {
      throw new QualificationError(
        'CRS_HASH_MISMATCH',
        `cached crs-${crsBits}.bin SHA-256 differs from checkpoint digest`,
      );
    }
  }

  const rounds = Array.isArray(parsed.node?.rounds) ? parsed.node.rounds : [];
  const completedByIndex = new Map();
  const seenIndices = new Set();
  const seenIds = new Set();
  for (const round of rounds) {
    if (!Number.isSafeInteger(round?.roundIndex) || round.roundIndex < 0) {
      throw new QualificationError('CHECKPOINT_CORRUPT', 'checkpoint contains invalid roundIndex');
    }
    if (!EXEC_STATUSES.includes(round.status)) {
      throw new QualificationError('CHECKPOINT_CORRUPT', `checkpoint contains invalid round status: ${String(round.status)}`);
    }
    if (targetRuns !== undefined && round.roundIndex >= targetRuns) {
      throw new QualificationError(
        'RESUME_PARAM_MISMATCH',
        `checkpoint contains roundIndex ${round.roundIndex} >= requested targetRuns ${targetRuns}`,
      );
    }
    if (typeof round.testId !== 'string' || round.testId.length === 0) {
      throw new QualificationError('CHECKPOINT_CORRUPT', 'checkpoint round missing testId');
    }
    const expectedTestId = deriveTestId('node-round', parsed.parameters.seed, round.roundIndex);
    if (round.testId !== expectedTestId) {
      throw new QualificationError('CHECKPOINT_CORRUPT', `checkpoint round ${round.roundIndex} testId mismatch`);
    }
    if (seenIndices.has(round.roundIndex) || seenIds.has(round.testId)) {
      throw new QualificationError('DUPLICATE_RESULT', `checkpoint contains duplicate round ${round.roundIndex}/${round.testId}`);
    }
    seenIndices.add(round.roundIndex);
    seenIds.add(round.testId);
    if (round.status === 'failed' || round.status === 'skipped') {
      throw new QualificationError('PRIOR_FAILURE_RECORDED', `checkpoint recorded ${round.status} round ${round.roundIndex}; refusing to erase failure on resume`);
    }
    if (round.status === 'passed') {
      if (
        typeof round.encryptProveMs !== 'number' ||
        !Number.isFinite(round.encryptProveMs) ||
        round.encryptProveMs < 0 ||
        typeof round.verifyExpandDecryptMs !== 'number' ||
        !Number.isFinite(round.verifyExpandDecryptMs) ||
        round.verifyExpandDecryptMs < 0 ||
        !Number.isSafeInteger(round.provenListBytes) ||
        round.provenListBytes <= 0 ||
        round.error !== null
      ) {
        throw new QualificationError('CHECKPOINT_CORRUPT', `checkpoint passed round ${round.roundIndex} has missing/invalid timings or error`);
      }
      completedByIndex.set(round.roundIndex, round);
    }
  }

  return {
    receipt: parsed,
    seed: parsed.parameters.seed,
    completedByIndex,
  };
}
