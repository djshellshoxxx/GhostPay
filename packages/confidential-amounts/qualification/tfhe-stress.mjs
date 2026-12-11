#!/usr/bin/env node
// Stress test orchestrator for P13 local TFHE qualification:
// - Interrupt & recovery batch (50 scenarios: 45 deterministic child-process + 5 real TFHE WASM kill/resume)
// - Worker-thread concurrency sweep (levels 1, 2, 4, 8 with bounded RSS guard)
// Persists atomic checkpoints after every completed scenario/level.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireRunLock,
  assertSafeDir,
  readRegularJsonFile,
  removeRegularFileIfExists,
  resolveSafeChild,
  writeBytesAtomic,
  writeJsonAtomic,
  writeTextAtomic,
} from './tfhe-checkpoint.mjs';
import { sanitizeDiagnostic } from './tfhe-diagnostics.mjs';
import { normalizeSeed, generateSeed } from './tfhe-prng.mjs';
import { PINNED_WASM, QualificationError, captureProvenance, sha256Hex } from './tfhe-provenance.mjs';
import { parseRunnerArgs, runTfheQualification } from './tfhe-runner.mjs';
import { buildEmptyReceiptV2, sealReceipt } from './tfhe-schema.mjs';
import { computeLatencyStats } from './tfhe-summary.mjs';
import { verifyReceiptFile } from './tfhe-verify.mjs';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function copyVerifiedCrs(srcPath, destDir) {
  const st = nodeFs.lstatSync(srcPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new QualificationError('CRS_HASH_MISMATCH', 'cached CRS path must be a regular non-symlink file');
  }
  const bytes = nodeFs.readFileSync(srcPath);
  const absDest = assertSafeDir(destDir);
  resolveSafeChild(absDest, 'crs-64.bin');
  writeBytesAtomic(absDest, 'crs-64.bin', bytes);
  return sha256Hex(bytes);
}

function waitForCheckpointRounds(ckptPath, minRounds, timeoutMs = 15_000) {
  return new Promise((resolveWait, rejectWait) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      try {
        if (nodeFs.existsSync(ckptPath)) {
          const parsed = readRegularJsonFile(ckptPath, { code: 'CHECKPOINT_CORRUPT' });
          if ((parsed.node?.completedRounds ?? 0) >= minRounds) {
            clearInterval(timer);
            resolveWait(parsed);
            return;
          }
        }
      } catch {
        // Retry across rename window
      }
      if (Date.now() > deadline) {
        clearInterval(timer);
        rejectWait(new Error(`timeout waiting for ${minRounds} completed rounds in ${ckptPath}`));
      }
    }, 15);
  });
}

function waitExit(child) {
  return new Promise((resolveExit) => {
    child.on('exit', (code, signal) => resolveExit({ code, signal }));
  });
}

export async function runInterruptRecoveryBatch({
  outDir,
  syntheticCount = 45,
  realCryptoCount = 5,
  maxRealPerRun = null,
  maxScenariosPerRun = null,
  resume = false,
  seed,
  crsCachePath = null,
  repoRoot = DEFAULT_REPO_ROOT,
  allowDirty = false,
}) {
  if (!Number.isSafeInteger(syntheticCount) || syntheticCount < 0 || !Number.isSafeInteger(realCryptoCount) || realCryptoCount < 0) {
    throw new QualificationError('INVALID_ARGS', '--synthetic and --real must be non-negative safe integers');
  }
  if (syntheticCount + realCryptoCount < 1) {
    throw new QualificationError('INVALID_ARGS', 'interrupt-recovery requires syntheticCount + realCryptoCount >= 1');
  }
  if (maxRealPerRun !== null && (!Number.isSafeInteger(maxRealPerRun) || maxRealPerRun < 0)) {
    throw new QualificationError('INVALID_ARGS', '--max-real-per-run must be a non-negative integer');
  }
  if (maxScenariosPerRun !== null && (!Number.isSafeInteger(maxScenariosPerRun) || maxScenariosPerRun < 0)) {
    throw new QualificationError('INVALID_ARGS', '--max-scenarios-per-run must be a non-negative integer');
  }
  const normSeed = normalizeSeed(seed);
  const absOut = assertSafeDir(outDir);
  const lock = acquireRunLock(absOut, { runId: `stress-ir-${randomUUID()}`, recoverStale: true });
  try {
    const provenance = captureProvenance({ repoRoot, verifyWasm: true });
    if (!allowDirty && provenance.gitDirty) {
      throw new QualificationError('DIRTY_WORKING_TREE', 'working tree is dirty; pass --allow-dirty for local runs or commit changes');
    }
    const ckptPath = resolveSafeChild(absOut, 'interrupt-recovery-checkpoint.json');

    removeRegularFileIfExists(absOut, 'interrupt-recovery-report.json');
    removeRegularFileIfExists(absOut, 'interrupt-recovery-report.md');

    // Prepare deterministic child-process synthetic harness inside absOut
    const harnessPath = resolveSafeChild(absOut, 'synthetic-harness.mjs');
    const runnerUrl = new URL('./tfhe-runner.mjs', import.meta.url).href;
    const provUrl = new URL('./tfhe-provenance.mjs', import.meta.url).href;
    writeTextAtomic(
      absOut,
      'synthetic-harness.mjs',
      `
import { parseRunnerArgs, runTfheQualification } from ${JSON.stringify(runnerUrl)};
import { PINNED_WASM } from ${JSON.stringify(provUrl)};
const opts = parseRunnerArgs(process.argv.slice(2));
const engineFactory = async () => ({
  tfheDir: '/fake', wasmPath: '/fake/w', wasmBytes: Buffer.alloc(8), wasmMeta: { ...PINNED_WASM, verified: true },
  crsBytes: Buffer.from('crs'), pkBytes: Buffer.from('pk'),
  setup: { status: 'passed', wasmInitMs: 1, localKeygenMs: 1, localServerKeyMs: 1, crsSource: 'generated', crsLoadOrGenerateMs: 1, crsSha256: 'a'.repeat(64), sizes: { publicKey: 1, crs: 3, provenList: null } },
  async encryptProve(v) { await new Promise((r) => setTimeout(r, 65)); return Buffer.from('p:' + v.toString()); },
  async verifyDecrypt(b) { return BigInt(Buffer.from(b).toString('utf8').slice(2)); },
  async runNegativeSuite({ seed }) {
    const out = {};
    for (const k of ['wrongUser', 'wrongContract', 'wrongChain', 'tamperedProof', 'truncated', 'paddedProof', 'wrongPublicKey']) {
      out[k] = { testId: 'neg-' + seed.slice(0, 8) + '-' + k, status: 'passed', expectedRefusal: true, refused: true, durationMs: 1, diagnostic: 'ok' };
    }
    out.kindIsUint64 = { testId: 'neg-' + seed.slice(0, 8) + '-kindIsUint64', status: 'passed', expectedRefusal: false, refused: false, durationMs: 1, diagnostic: null };
    return out;
  },
});
const res = await runTfheQualification(opts, { repoRoot: ${JSON.stringify(repoRoot)}, engineFactory });
process.exit(res.exitCode);
`,
    );

    let scenarios = [];
    if (resume) {
      if (!nodeFs.existsSync(ckptPath)) {
        throw new QualificationError('CHECKPOINT_MISSING', 'no interrupt-recovery-checkpoint.json found to resume');
      }
      const ckpt = readRegularJsonFile(ckptPath, { code: 'CHECKPOINT_CORRUPT' });
      if (ckpt.seed !== normSeed) {
        throw new QualificationError('SEED_MISMATCH', `interrupt-recovery checkpoint seed ${ckpt.seed} differs from ${normSeed}`);
      }
      if (ckpt.gitCommit !== provenance.gitCommit) {
        throw new QualificationError('COMMIT_MISMATCH', `interrupt-recovery checkpoint commit ${String(ckpt.gitCommit)} differs from ${provenance.gitCommit}`);
      }
      if (ckpt.lockfileSha256 !== provenance.lockfileSha256) {
        throw new QualificationError('LOCKFILE_MISMATCH', 'interrupt-recovery checkpoint lockfile SHA-256 differs from current');
      }
      if (ckpt.syntheticCount !== syntheticCount || ckpt.realCryptoCount !== realCryptoCount) {
        throw new QualificationError(
          'RESUME_PARAM_MISMATCH',
          `interrupt-recovery checkpoint counts (${ckpt.syntheticCount}/${ckpt.realCryptoCount}) differ from requested (${syntheticCount}/${realCryptoCount})`,
        );
      }
      const rawScenarios = Array.isArray(ckpt.scenarios) ? [...ckpt.scenarios] : [];
      const seenIndices = new Set();
      for (const s of rawScenarios) {
        if (!Number.isSafeInteger(s?.index) || s.index < 0 || s.index >= syntheticCount + realCryptoCount) {
          throw new QualificationError('RESUME_PARAM_MISMATCH', `saved scenario index ${s?.index} out of bounds`);
        }
        if (seenIndices.has(s.index)) {
          throw new QualificationError('DUPLICATE_RESULT', `duplicate scenario index ${s.index} in checkpoint`);
        }
        seenIndices.add(s.index);
        const expectedKind = s.index < syntheticCount ? 'synthetic' : 'real-tfhe-wasm';
        if (s.kind !== expectedKind) {
          throw new QualificationError(
            'RESUME_PARAM_MISMATCH',
            `saved scenario #${s.index} has kind=${s.kind} incompatible with expected=${expectedKind}`,
          );
        }
      }
      scenarios = rawScenarios;
    }

    const doneIndices = new Set(scenarios.map((s) => s.index));
    const recordScenario = (entry) => {
      scenarios.push(entry);
      scenarios.sort((a, b) => a.index - b.index);
      doneIndices.add(entry.index);
      writeJsonAtomic(absOut, 'interrupt-recovery-checkpoint.json', {
        schema: 'ghostpay.p13.tfhe-interrupt-recovery/v1',
        seed: normSeed,
        gitCommit: provenance.gitCommit,
        lockfileSha256: provenance.lockfileSha256,
        syntheticCount,
        realCryptoCount,
        completedCount: scenarios.length,
        targetCount: syntheticCount + realCryptoCount,
        scenarios,
      });
    };

  let newThisRun = 0;
  for (let i = 0; i < syntheticCount; i += 1) {
    if (doneIndices.has(i)) continue;
    if (maxScenariosPerRun !== null && newThisRun >= maxScenariosPerRun) break;
    newThisRun += 1;

    const modeIdx = i % 5;
    const scenarioDir = join(absOut, `syn-${i}`);
    nodeFs.mkdirSync(scenarioDir, { recursive: true });
    const scenarioSeed = normalizeSeed(`${normSeed.slice(0, 24)}${String(i).padStart(8, '0')}`);
    const flagDirty = allowDirty ? '--allow-dirty' : '--require-clean';
    const t0 = performance.now();

    try {
      if (modeIdx === 0 || modeIdx === 1 || modeIdx === 2) {
        const sig = modeIdx === 0 ? 'SIGTERM' : modeIdx === 1 ? 'SIGINT' : 'SIGKILL';
        const child = spawn(
          process.execPath,
          [harnessPath, scenarioDir, '--runs', '6', '--seed', scenarioSeed, flagDirty],
          { stdio: 'pipe' },
        );
        await waitForCheckpointRounds(join(scenarioDir, 'tfhe-checkpoint.json'), 1, 15_000);
        child.kill(sig);
        const exit1 = await waitExit(child);
        if (sig === 'SIGTERM' && exit1.code !== 143) throw new Error(`expected 143, got ${exit1.code}`);
        if (sig === 'SIGINT' && exit1.code !== 130) throw new Error(`expected 130, got ${exit1.code}`);

        const ckptMid = readRegularJsonFile(join(scenarioDir, 'tfhe-checkpoint.json'), { code: 'CHECKPOINT_CORRUPT' });
        const roundsBefore = ckptMid.node.completedRounds;

        const res2 = spawnSync(
          process.execPath,
          [harnessPath, scenarioDir, '--runs', '6', '--resume', flagDirty],
          { encoding: 'utf8', timeout: 15_000 },
        );
        if (res2.status !== 0) throw new Error(`resume exited ${res2.status}: ${res2.stderr}`);
        const finalRec = readRegularJsonFile(join(scenarioDir, 'tfhe-local.json'), { code: 'MALFORMED_RECEIPT' });
        if (finalRec.node.completedRounds !== 6 || finalRec.node.rounds.length !== 6) {
          throw new Error(`unexpected final round count ${finalRec.node.completedRounds}`);
        }
        verifyReceiptFile(join(scenarioDir, 'tfhe-local.json'), {
          repoRoot,
          allowDirty,
          requireClean: !allowDirty,
          checkCurrentRepo: true,
        });
        recordScenario({
          index: i,
          kind: 'synthetic',
          fault: sig,
          status: 'passed',
          roundsBeforeInterrupt: roundsBefore,
          finalRounds: finalRec.node.completedRounds,
          durationMs: Number((performance.now() - t0).toFixed(1)),
          error: null,
        });
      } else if (modeIdx === 3) {
        // Corrupt checkpoint refusal
        const r = buildEmptyReceiptV2({
          runId: `syn-corrupt-${i}`,
          seed: scenarioSeed,
          crsBits: 64,
          targetRuns: 2,
          concurrency: 1,
          provenance,
        });
        nodeFs.writeFileSync(join(scenarioDir, 'tfhe-checkpoint.json'), '{"broken": ');
        const res = spawnSync(
          process.execPath,
          [harnessPath, scenarioDir, '--runs', '2', '--resume', flagDirty],
          { encoding: 'utf8', timeout: 10_000 },
        );
        if (res.status === 0) throw new Error(`corrupt checkpoint should not resume cleanly`);
        void r;
        recordScenario({
          index: i,
          kind: 'synthetic',
          fault: 'CORRUPT_CHECKPOINT',
          status: 'passed',
          roundsBeforeInterrupt: 0,
          finalRounds: 0,
          durationMs: Number((performance.now() - t0).toFixed(1)),
          error: null,
        });
      } else {
        // Seed mismatch refusal on resume
        const resInit = spawnSync(
          process.execPath,
          [harnessPath, scenarioDir, '--runs', '1', '--seed', scenarioSeed, flagDirty],
          { encoding: 'utf8', timeout: 10_000 },
        );
        if (resInit.status !== 0) throw new Error(`initial run failed: ${resInit.stderr}`);
        const otherSeed = 'f'.repeat(32);
        const resMismatch = spawnSync(
          process.execPath,
          [harnessPath, scenarioDir, '--runs', '2', '--resume', '--seed', otherSeed, flagDirty],
          { encoding: 'utf8', timeout: 10_000 },
        );
        if (resMismatch.status === 0) throw new Error('seed mismatch on resume unexpectedly succeeded');
        recordScenario({
          index: i,
          kind: 'synthetic',
          fault: 'RESUME_PARAM_MISMATCH',
          status: 'passed',
          roundsBeforeInterrupt: 1,
          finalRounds: 1,
          durationMs: Number((performance.now() - t0).toFixed(1)),
          error: null,
        });
      }
    } catch (err) {
      recordScenario({
        index: i,
        kind: 'synthetic',
        fault: `mode_${modeIdx}`,
        status: 'failed',
        roundsBeforeInterrupt: 0,
        finalRounds: 0,
        durationMs: Number((performance.now() - t0).toFixed(1)),
        error: sanitizeDiagnostic(err, { repoRoot }),
      });
    } finally {
      nodeFs.rmSync(scenarioDir, { recursive: true, force: true });
    }
  }

  // Real TFHE WASM child-process interrupt/resume scenarios
  const remainingRealCount = Array.from({ length: realCryptoCount }, (_, j) => syntheticCount + j).filter(
    (idx) => !doneIndices.has(idx),
  ).length;
  const canStartReal =
    realCryptoCount > 0 &&
    remainingRealCount > 0 &&
    (maxScenariosPerRun === null || newThisRun < maxScenariosPerRun) &&
    (maxRealPerRun === null || maxRealPerRun > 0);

  if (canStartReal) {
    const tfheLocalCli = resolve(repoRoot, 'packages/confidential-amounts/qualification/tfhe-local.mjs');
    let crsSourcePath = crsCachePath;
    if (!crsSourcePath || !nodeFs.existsSync(crsSourcePath)) {
      const cacheDir = join(absOut, 'crs-cache');
      const warm = spawnSync(
        process.execPath,
        [tfheLocalCli, cacheDir, '--runs', '1', '--crs-bits', '64', '--seed', normSeed, allowDirty ? '--allow-dirty' : '--require-clean'],
        { encoding: 'utf8', timeout: 240_000 },
      );
      if (warm.status !== 0) {
        throw new Error(`failed to initialize real TFHE CRS cache: ${warm.stderr}`);
      }
      crsSourcePath = join(cacheDir, 'crs-64.bin');
    }

    let realRunThisInvoke = 0;
    for (let j = 0; j < realCryptoCount; j += 1) {
      const idx = syntheticCount + j;
      if (doneIndices.has(idx)) continue;
      if (maxRealPerRun !== null && realRunThisInvoke >= maxRealPerRun) break;
      if (maxScenariosPerRun !== null && newThisRun >= maxScenariosPerRun) break;
      realRunThisInvoke += 1;
      newThisRun += 1;

      const scenarioDir = join(absOut, `real-${j}`);
      nodeFs.mkdirSync(scenarioDir, { recursive: true });
      copyVerifiedCrs(crsSourcePath, scenarioDir);
      const scenarioSeed = normalizeSeed(`${normSeed.slice(0, 24)}aa${String(j).padStart(6, '0')}`);
      const sig = j === 4 ? 'SIGKILL' : j === 3 ? 'SIGINT' : 'SIGTERM';
      const flagDirty = allowDirty ? '--allow-dirty' : '--require-clean';
      const t0 = performance.now();

      try {
        const child = spawn(
          process.execPath,
          [tfheLocalCli, scenarioDir, '--runs', '2', '--crs-bits', '64', '--seed', scenarioSeed, flagDirty],
          { stdio: 'pipe' },
        );
        await waitForCheckpointRounds(join(scenarioDir, 'tfhe-checkpoint.json'), 1, 240_000);
        child.kill(sig);
        const exit1 = await waitExit(child);
        if (sig === 'SIGTERM' && exit1.code !== 143) throw new Error(`expected exit 143, got ${exit1.code}`);
        if (sig === 'SIGINT' && exit1.code !== 130) throw new Error(`expected exit 130, got ${exit1.code}`);

        const mid = readRegularJsonFile(join(scenarioDir, 'tfhe-checkpoint.json'), { code: 'CHECKPOINT_CORRUPT' });
        const roundsBefore = mid.node.completedRounds;

        const res2 = spawnSync(
          process.execPath,
          [tfheLocalCli, scenarioDir, '--runs', '2', '--crs-bits', '64', '--resume', flagDirty],
          { encoding: 'utf8', timeout: 240_000 },
        );
        if (res2.status !== 0) throw new Error(`real resume failed (${res2.status}): ${res2.stderr}`);
        verifyReceiptFile(join(scenarioDir, 'tfhe-local.json'), {
          repoRoot,
          allowDirty,
          requireClean: !allowDirty,
          checkCurrentRepo: true,
        });
        const finalRec = readRegularJsonFile(join(scenarioDir, 'tfhe-local.json'), { code: 'MALFORMED_RECEIPT' });
        if (finalRec.node.completedRounds !== 2 || finalRec.node.rounds.length !== 2) {
          throw new Error(`expected 2 deduplicated real rounds, got ${finalRec.node.completedRounds}`);
        }
        recordScenario({
          index: idx,
          kind: 'real-tfhe-wasm',
          fault: sig,
          status: 'passed',
          roundsBeforeInterrupt: roundsBefore,
          finalRounds: finalRec.node.completedRounds,
          durationMs: Number((performance.now() - t0).toFixed(1)),
          error: null,
        });
      } catch (err) {
        recordScenario({
          index: idx,
          kind: 'real-tfhe-wasm',
          fault: sig,
          status: 'failed',
          roundsBeforeInterrupt: 0,
          finalRounds: 0,
          durationMs: Number((performance.now() - t0).toFixed(1)),
          error: sanitizeDiagnostic(err, { repoRoot }),
        });
      } finally {
        nodeFs.rmSync(scenarioDir, { recursive: true, force: true });
      }
    }
  }

    scenarios.sort((a, b) => a.index - b.index);
    const targetCount = syntheticCount + realCryptoCount;
    const syntheticDone = scenarios.filter((s) => s.kind === 'synthetic').length;
    const realDone = scenarios.filter((s) => s.kind === 'real-tfhe-wasm').length;
    const isComplete =
      scenarios.length === targetCount &&
      syntheticDone === syntheticCount &&
      realDone === realCryptoCount;
    const passedScenarios = scenarios.filter((s) => s.status === 'passed').length;
    const failedScenarios = scenarios.length - passedScenarios;

    if (!isComplete) {
      removeRegularFileIfExists(absOut, 'interrupt-recovery-report.json');
      removeRegularFileIfExists(absOut, 'interrupt-recovery-report.md');
      return {
        schema: 'ghostpay.p13.tfhe-interrupt-recovery/v1',
        kind: 'interrupt-recovery',
        recordedAt: new Date().toISOString(),
        seed: normSeed,
        provenance,
        status: 'incomplete',
        exitCode: 2,
        totalScenarios: scenarios.length,
        targetScenarios: targetCount,
        syntheticCount,
        realCryptoCount,
        passedScenarios,
        failedScenarios,
        scenarios,
      };
    }

    const report = {
      schema: 'ghostpay.p13.tfhe-interrupt-recovery/v1',
      kind: 'interrupt-recovery',
      recordedAt: new Date().toISOString(),
      seed: normSeed,
      provenance,
      status: failedScenarios === 0 ? 'passed' : 'failed',
      exitCode: failedScenarios === 0 ? 0 : 1,
      totalScenarios: scenarios.length,
      syntheticCount,
      realCryptoCount,
      passedScenarios,
      failedScenarios,
      scenarios,
    };
    writeJsonAtomic(absOut, 'interrupt-recovery-report.json', report);
    writeTextAtomic(absOut, 'interrupt-recovery-report.md', formatStressMarkdown(report));
    return report;
  } finally {
    lock.release();
  }
}

export async function runConcurrencyBatch({
  outDir,
  levels = [1, 2, 4, 8],
  maxLevelsPerRun = null,
  resume = false,
  maxRssMB = 6000,
  seed,
  crsCachePath = null,
  repoRoot = DEFAULT_REPO_ROOT,
  allowDirty = false,
}) {
  if (!Array.isArray(levels) || levels.length === 0 || !levels.every((n) => Number.isSafeInteger(n) && n >= 1 && n <= 8)) {
    throw new QualificationError('INVALID_ARGS', 'concurrency levels must be a non-empty list of integers in [1, 8]');
  }
  if (maxLevelsPerRun !== null && (!Number.isSafeInteger(maxLevelsPerRun) || maxLevelsPerRun < 1)) {
    throw new QualificationError('INVALID_ARGS', '--max-levels-per-run must be a safe integer >= 1');
  }
  if (!Number.isSafeInteger(maxRssMB) || maxRssMB < 256 || maxRssMB > 65_536) {
    throw new QualificationError('INVALID_ARGS', '--max-rss-mb must be a safe integer in [256, 65536]');
  }
  const normSeed = normalizeSeed(seed);
  const absOut = assertSafeDir(outDir);
  const lock = acquireRunLock(absOut, { runId: `stress-conc-${randomUUID()}`, recoverStale: true });
  try {
    removeRegularFileIfExists(absOut, 'concurrency-report.json');
    removeRegularFileIfExists(absOut, 'concurrency-report.md');
    const provenance = captureProvenance({ repoRoot, verifyWasm: true });
    if (!allowDirty && provenance.gitDirty) {
      throw new QualificationError('DIRTY_WORKING_TREE', 'working tree is dirty; pass --allow-dirty for local runs or commit changes');
    }
    const ckptPath = resolveSafeChild(absOut, 'concurrency-checkpoint.json');

    let results = [];
    if (resume) {
      if (!nodeFs.existsSync(ckptPath)) {
        throw new QualificationError('CHECKPOINT_MISSING', 'no concurrency-checkpoint.json found to resume');
      }
      const ckpt = readRegularJsonFile(ckptPath, { code: 'CHECKPOINT_CORRUPT' });
      if (ckpt.seed !== normSeed) {
        throw new QualificationError('SEED_MISMATCH', `concurrency checkpoint seed ${ckpt.seed} differs from ${normSeed}`);
      }
      if (ckpt.gitCommit !== provenance.gitCommit) {
        throw new QualificationError('COMMIT_MISMATCH', `concurrency checkpoint commit ${String(ckpt.gitCommit)} differs from ${provenance.gitCommit}`);
      }
      if (ckpt.lockfileSha256 !== provenance.lockfileSha256) {
        throw new QualificationError('LOCKFILE_MISMATCH', 'concurrency checkpoint lockfile SHA-256 differs from current');
      }
      if (ckpt.maxRssMB !== maxRssMB) {
        throw new QualificationError(
          'RESUME_PARAM_MISMATCH',
          `concurrency checkpoint maxRssMB=${ckpt.maxRssMB} differs from requested ${maxRssMB}`,
        );
      }
      if (!Array.isArray(ckpt.results)) {
        throw new QualificationError('CHECKPOINT_CORRUPT', 'concurrency checkpoint results missing');
      }
      const levelSet = new Set(levels);
      const seenLevels = new Set();
      for (const r of ckpt.results) {
        if (!Number.isSafeInteger(r?.concurrency) || !levelSet.has(r.concurrency)) {
          throw new QualificationError(
            'RESUME_PARAM_MISMATCH',
            `saved concurrency level ${r?.concurrency} is incompatible with requested levels`,
          );
        }
        if (seenLevels.has(r.concurrency)) {
          throw new QualificationError('DUPLICATE_RESULT', `duplicate concurrency level ${r.concurrency} in checkpoint`);
        }
        seenLevels.add(r.concurrency);
      }
      results = [...ckpt.results];
    }

  const doneLevels = new Set(results.map((r) => r.concurrency));
  const pendingLevels = levels.filter((lvl) => !doneLevels.has(lvl));

  let crsSourcePath = crsCachePath;
  if (pendingLevels.length > 0 && (maxLevelsPerRun === null || maxLevelsPerRun > 0)) {
    if (!crsSourcePath || !nodeFs.existsSync(crsSourcePath)) {
      const cacheDir = join(absOut, 'crs-cache');
      await runTfheQualification(
        parseRunnerArgs([cacheDir, '--runs', '1', '--crs-bits', '64', '--seed', normSeed, ...(allowDirty ? ['--allow-dirty'] : ['--require-clean'])]),
        { repoRoot },
      );
      crsSourcePath = join(cacheDir, 'crs-64.bin');
    }
  }

  let ranThisInvoke = 0;
  for (const concurrency of pendingLevels) {
    if (maxLevelsPerRun !== null && ranThisInvoke >= maxLevelsPerRun) break;
    ranThisInvoke += 1;

    const levelDir = join(absOut, `c-${concurrency}`);
    nodeFs.mkdirSync(levelDir, { recursive: true });
    copyVerifiedCrs(crsSourcePath, levelDir);
    const levelSeed = normalizeSeed(`${normSeed.slice(0, 24)}cc${String(concurrency).padStart(6, '0')}`);
    const targetRuns = concurrency;
    const t0 = performance.now();
    const res = await runTfheQualification(
      parseRunnerArgs([
        levelDir,
        '--runs',
        String(targetRuns),
        '--crs-bits',
        '64',
        '--concurrency',
        String(concurrency),
        '--seed',
        levelSeed,
        '--max-rss-mb',
        String(maxRssMB),
        ...(allowDirty ? ['--allow-dirty'] : ['--require-clean']),
      ]),
      { repoRoot },
    );
    const wallMs = Number((performance.now() - t0).toFixed(1));
    const rec = res.receipt;
    let verified = false;
    if (res.exitCode === 0) {
      try {
        verifyReceiptFile(join(levelDir, 'tfhe-local.json'), {
          repoRoot,
          allowDirty,
          requireClean: !allowDirty,
          checkCurrentRepo: true,
        });
        verified = true;
      } catch {
        verified = false;
      }
    }
    const rounds = rec.node?.rounds ?? [];
    results.push({
      concurrency,
      targetRuns,
      completedRounds: rec.node?.completedRounds ?? 0,
      status: rec.status,
      exitCode: res.exitCode,
      verified,
      wallMs,
      rssPeakMB: rec.node?.rssPeakMB ?? null,
      encryptProveMs: computeLatencyStats(rounds.map((r) => r.encryptProveMs)),
      verifyExpandDecryptMs: computeLatencyStats(rounds.map((r) => r.verifyExpandDecryptMs)),
      receiptDigest: rec.integrity?.digest ?? null,
    });
    results.sort((a, b) => levels.indexOf(a.concurrency) - levels.indexOf(b.concurrency));
    writeJsonAtomic(absOut, 'concurrency-checkpoint.json', {
      schema: 'ghostpay.p13.tfhe-concurrency/v1',
      seed: normSeed,
      gitCommit: provenance.gitCommit,
      lockfileSha256: provenance.lockfileSha256,
      maxRssMB,
      results,
    });
  }

    results.sort((a, b) => levels.indexOf(a.concurrency) - levels.indexOf(b.concurrency));
    const isComplete = levels.every((lvl) => results.some((r) => r.concurrency === lvl));
    if (!isComplete) {
      removeRegularFileIfExists(absOut, 'concurrency-report.json');
      removeRegularFileIfExists(absOut, 'concurrency-report.md');
      return {
        schema: 'ghostpay.p13.tfhe-concurrency/v1',
        kind: 'concurrency',
        recordedAt: new Date().toISOString(),
        seed: normSeed,
        maxRssMB,
        provenance,
        status: 'incomplete',
        exitCode: 2,
        results,
      };
    }

    const allPassed = results.every((r) => r.status === 'passed' && r.verified === true);
    const hasFailed = results.some((r) => r.status === 'failed' || r.verified === false);
    const report = {
      schema: 'ghostpay.p13.tfhe-concurrency/v1',
      kind: 'concurrency',
      recordedAt: new Date().toISOString(),
      seed: normSeed,
      maxRssMB,
      provenance,
      status: allPassed ? 'passed' : hasFailed ? 'failed' : 'partial',
      exitCode: allPassed ? 0 : 1,
      results,
    };
    writeJsonAtomic(absOut, 'concurrency-report.json', report);
    writeTextAtomic(absOut, 'concurrency-report.md', formatStressMarkdown(report));
    return report;
  } finally {
    lock.release();
  }
}

export function formatStressMarkdown(report) {
  const dateLabel = (report.recordedAt ?? '').slice(0, 10) || 'unknown';
  if (report.kind === 'interrupt-recovery') {
    const lines = [
      `# P13 TFHE Interruption and Recovery Stress Report (${dateLabel})`,
      '',
      `- **Status:** \`${report.status}\``,
      `- **Seed:** \`${report.seed}\``,
      `- **Git Commit:** \`${report.provenance?.gitCommit}\``,
      `- **Scenarios:** ${report.passedScenarios}/${report.totalScenarios} passed (${report.syntheticCount} synthetic child-process + ${report.realCryptoCount} real TFHE WASM child-process)`,
      '',
      '| Fault / Scenario | Kind | Count | Passed |',
      '| --- | --- | --- | --- |',
    ];
    const groups = new Map();
    for (const s of report.scenarios ?? []) {
      const k = `${s.kind}|${s.fault}`;
      const g = groups.get(k) ?? { kind: s.kind, fault: s.fault, total: 0, passed: 0 };
      g.total += 1;
      if (s.status === 'passed') g.passed += 1;
      groups.set(k, g);
    }
    for (const g of groups.values()) {
      lines.push(`| ${g.fault} | ${g.kind} | ${g.total} | ${g.passed} |`);
    }
    if (report.failedScenarios > 0) {
      lines.push('', '## Failures', '');
      for (const s of (report.scenarios ?? []).filter((x) => x.status !== 'passed')) {
        lines.push(`- #${s.index} (${s.kind}/${s.fault}): ${s.error}`);
      }
    }
    lines.push('');
    return lines.join('\n');
  }

  const lines = [
    `# P13 TFHE Worker Concurrency Matrix Report (${dateLabel})`,
    '',
    `- **Status:** \`${report.status}\``,
    `- **Seed:** \`${report.seed}\``,
    `- **Git Commit:** \`${report.provenance?.gitCommit}\``,
    `- **Memory Ceiling:** ${report.maxRssMB} MB`,
    '',
    '| Concurrency | Rounds Completed | Status | Verified | Wall (ms) | Peak RSS (MB) | Enc+Prove p50 (ms) | Ver+Dec p50 (ms) |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...(report.results ?? []).map(
      (r) =>
        `| ${r.concurrency} | ${r.completedRounds}/${r.targetRuns} | ${r.status} | ${r.verified} | ${r.wallMs} | ${r.rssPeakMB ?? '-'} | ${r.encryptProveMs?.p50 ?? '-'} | ${r.verifyExpandDecryptMs?.p50 ?? '-'} |`,
    ),
    '',
  ];
  return lines.join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const parseStrictInt = (flag, raw, min, max) => {
    if (typeof raw !== 'string' || raw.startsWith('--') || !/^-?\d+$/.test(raw.trim())) {
      throw new QualificationError('INVALID_ARGS', `${flag} requires an integer in [${min}, ${max}]`);
    }
    const n = Number(raw.trim());
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      throw new QualificationError('INVALID_ARGS', `${flag} out of range [${min}, ${max}]: ${raw}`);
    }
    return n;
  };
  const requireValue = (flag, raw) => {
    if (typeof raw !== 'string' || raw.trim() === '' || raw.startsWith('-')) {
      throw new QualificationError('INVALID_ARGS', `${flag} requires a value`);
    }
    return raw;
  };
  try {
    const args = process.argv.slice(2);
    let mode = '';
    let outDir = '/tmp/p13-tfhe-stress';
    let seedRaw;
    let crsCachePath = null;
    let jsonOut = null;
    let mdOut = null;
    let allowDirty = false;
    let requireClean = false;
    let resume = false;
    let syntheticRaw = '45';
    let realRaw = '5';
    let maxRealRaw = null;
    let maxScenRaw = null;
    let levelsRaw = '1,2,4,8';
    let maxLevelsRaw = null;
    let maxRssRaw = '6000';

    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === '--mode') mode = requireValue(a, args[++i]);
      else if (a === '--out') outDir = requireValue(a, args[++i]);
      else if (a === '--seed') seedRaw = requireValue(a, args[++i]);
      else if (a === '--crs-cache') crsCachePath = requireValue(a, args[++i]);
      else if (a === '--json-out') jsonOut = requireValue(a, args[++i]);
      else if (a === '--md-out') mdOut = requireValue(a, args[++i]);
      else if (a === '--allow-dirty') allowDirty = true;
      else if (a === '--require-clean') requireClean = true;
      else if (a === '--resume') resume = true;
      else if (a === '--synthetic') syntheticRaw = requireValue(a, args[++i]);
      else if (a === '--real') realRaw = requireValue(a, args[++i]);
      else if (a === '--max-real-per-run') maxRealRaw = requireValue(a, args[++i]);
      else if (a === '--max-scenarios-per-run') maxScenRaw = requireValue(a, args[++i]);
      else if (a === '--levels') levelsRaw = requireValue(a, args[++i]);
      else if (a === '--max-levels-per-run') maxLevelsRaw = requireValue(a, args[++i]);
      else if (a === '--max-rss-mb') maxRssRaw = requireValue(a, args[++i]);
      else {
        throw new QualificationError('INVALID_ARGS', `unknown or unexpected argument: ${a}`);
      }
    }
    if (requireClean && allowDirty) {
      throw new QualificationError('INVALID_ARGS', 'cannot combine --require-clean and --allow-dirty');
    }
    const seed = normalizeSeed(seedRaw ?? generateSeed());

    let report;
    if (mode === 'interrupt-recovery') {
      const syntheticCount = parseStrictInt('--synthetic', syntheticRaw, 0, 1000);
      const realCryptoCount = parseStrictInt('--real', realRaw, 0, 100);
      if (syntheticCount + realCryptoCount < 1) {
        throw new QualificationError('INVALID_ARGS', 'interrupt-recovery requires synthetic + real >= 1');
      }
      report = await runInterruptRecoveryBatch({
        outDir,
        syntheticCount,
        realCryptoCount,
        maxRealPerRun: maxRealRaw !== null ? parseStrictInt('--max-real-per-run', maxRealRaw, 0, 100) : null,
        maxScenariosPerRun: maxScenRaw !== null ? parseStrictInt('--max-scenarios-per-run', maxScenRaw, 0, 1000) : null,
        resume,
        seed,
        crsCachePath,
        repoRoot: DEFAULT_REPO_ROOT,
        allowDirty,
      });
    } else if (mode === 'concurrency') {
      const levels = [];
      for (const tok of levelsRaw.split(',')) {
        const trimmed = tok.trim();
        if (!trimmed) {
          throw new QualificationError('INVALID_ARGS', `empty token in --levels: ${levelsRaw}`);
        }
        const n = parseStrictInt('--levels', trimmed, 1, 8);
        if (!levels.includes(n)) levels.push(n);
      }
      if (levels.length === 0) {
        throw new QualificationError('INVALID_ARGS', '--levels must include at least one valid level in [1, 8]');
      }
      const maxRssMB = parseStrictInt('--max-rss-mb', maxRssRaw, 256, 65_536);
      report = await runConcurrencyBatch({
        outDir,
        levels,
        maxLevelsPerRun: maxLevelsRaw !== null ? parseStrictInt('--max-levels-per-run', maxLevelsRaw, 1, 8) : null,
        resume,
        maxRssMB,
        seed,
        crsCachePath,
        repoRoot: DEFAULT_REPO_ROOT,
        allowDirty,
      });
    } else {
      throw new QualificationError('INVALID_ARGS', 'usage: tfhe-stress.mjs --mode <interrupt-recovery|concurrency> --out <dir> [--seed <hex>] ...');
    }

    if (report.status !== 'incomplete') {
      if (jsonOut) {
        const p = resolve(jsonOut);
        writeJsonAtomic(dirname(p), basename(p), report);
      }
      if (mdOut) {
        const p = resolve(mdOut);
        writeTextAtomic(dirname(p), basename(p), formatStressMarkdown(report));
      }
    }
    process.stdout.write(`${JSON.stringify({ mode, status: report.status, exitCode: report.exitCode ?? null })}\n`);
    if ((report.exitCode ?? (report.status === 'passed' ? 0 : 1)) !== 0) {
      process.exitCode = report.exitCode ?? 1;
    }
  } catch (err) {
    const code = err instanceof QualificationError ? err.code : 'STRESS_FAILED';
    process.stderr.write(`${code}: ${sanitizeDiagnostic(err?.message ?? String(err))}\n`);
    process.exitCode = 1;
  }
}
