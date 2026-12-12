// Hardened P13 local TFHE qualification runner with atomic checkpointing, resumable rounds,
// strict provenance verification, bounded diagnostics, signal handling, and worker concurrency.
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { SUPPORTED_BROWSERS } from './browser-path.mjs';
import { runBrowserQualification } from './tfhe-browser.mjs';
import {
  acquireRunLock,
  assertSafeDir,
  createCheckpointManager,
  loadForResume,
  removeRegularFileIfExists,
  resolveSafeChild,
  writeBytesAtomic,
  writeJsonAtomic,
  writeTextAtomic,
} from './tfhe-checkpoint.mjs';
import { sanitizeDiagnostic } from './tfhe-diagnostics.mjs';
import { classifyU64Value, deriveMetadata, deriveTestId, deriveU64, generateSeed, normalizeSeed } from './tfhe-prng.mjs';
export { classifyU64Value };
import {
  QualificationError,
  captureProvenance,
  deserializeStrictProvenList,
  loadVerifiedPinnedWasm,
  sha256Hex,
} from './tfhe-provenance.mjs';
import { assertTfheReceiptV2 } from './tfhe-result.mjs';
import { buildEmptyReceiptV2, sealReceipt } from './tfhe-schema.mjs';
import { formatSummaryMarkdown, generateSummary } from './tfhe-summary.mjs';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const LIMIT = 1n << 32n;
const ALLOWED_CRS_BITS = new Set([64, 128, 256, 512, 1024, 2048]);
const yieldForSignals = () => new Promise((resolveYield) => setTimeout(resolveYield, 25));

function parseIntFlag(flag, raw, min, max) {
  if (raw === undefined || raw.startsWith('--')) {
    throw new QualificationError('INVALID_ARGS', `${flag} requires an integer value`);
  }
  if (!/^\d+$/.test(raw)) {
    throw new QualificationError('INVALID_ARGS', `${flag} must be a non-negative integer, got: ${raw}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new QualificationError('INVALID_ARGS', `${flag} must be between ${min} and ${max}, got: ${raw}`);
  }
  return n;
}

export function parseRunnerArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new QualificationError(
      'INVALID_ARGS',
      'usage: tfhe-local.mjs <outDir> [--runs N] [--crs-bits B] [--seed HEX] [--concurrency C] [--browser] [--browsers LIST] [--resume] [--duration-seconds S] [--max-rss-mb M] [--allow-dirty] [--require-clean] [--no-recover-stale-lock] [--json-only]',
    );
  }
  const outDir = argv[0];
  if (typeof outDir !== 'string' || outDir.trim() === '' || outDir.startsWith('-') || outDir.includes('\0')) {
    throw new QualificationError('INVALID_ARGS', 'first argument must be a valid output directory path');
  }

  let runs = 3;
  let crsBits = 64;
  let concurrency = 1;
  let seed;
  let seedExplicit = false;
  const browsers = [];
  let resume = false;
  let durationLimitSeconds = null;
  let maxRssMB = null;
  let allowDirty = false;
  let requireClean = false;
  let recoverStaleLock = true;
  let jsonOnly = false;

  const addBrowser = (name) => {
    if (!SUPPORTED_BROWSERS.includes(name)) {
      throw new QualificationError('INVALID_ARGS', `unsupported browser target: ${name}`);
    }
    if (!browsers.includes(name)) browsers.push(name);
  };

  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--runs') runs = parseIntFlag('--runs', argv[++i], 1, 10_000);
    else if (a === '--crs-bits') {
      crsBits = parseIntFlag('--crs-bits', argv[++i], 64, 2048);
      if (!ALLOWED_CRS_BITS.has(crsBits)) {
        throw new QualificationError('INVALID_ARGS', `--crs-bits must be one of 64,128,256,512,1024,2048`);
      }
    } else if (a === '--concurrency') concurrency = parseIntFlag('--concurrency', argv[++i], 1, 8);
    else if (a === '--seed') {
      const val = argv[++i];
      try {
        seed = normalizeSeed(val);
        seedExplicit = true;
      } catch (err) {
        throw new QualificationError('INVALID_ARGS', err.message);
      }
    } else if (a === '--browser') addBrowser('chromium');
    else if (a === '--browsers') {
      const raw = argv[++i];
      if (!raw || raw.startsWith('--')) {
        throw new QualificationError('INVALID_ARGS', '--browsers requires a comma-separated list');
      }
      const items = raw.split(',').map((s) => s.trim());
      if (items.length === 0 || items.some((item) => item === '')) {
        throw new QualificationError('INVALID_ARGS', '--browsers list cannot contain empty entries');
      }
      for (const item of items) addBrowser(item);
    } else if (a === '--resume') resume = true;
    else if (a === '--duration-seconds') durationLimitSeconds = parseIntFlag('--duration-seconds', argv[++i], 1, 86_400);
    else if (a === '--max-rss-mb') maxRssMB = parseIntFlag('--max-rss-mb', argv[++i], 256, 65_536);
    else if (a === '--allow-dirty') allowDirty = true;
    else if (a === '--require-clean') requireClean = true;
    else if (a === '--no-recover-stale-lock') recoverStaleLock = false;
    else if (a === '--json-only') jsonOnly = true;
    else {
      throw new QualificationError('INVALID_ARGS', `unknown or unexpected argument: ${a}`);
    }
  }
  if (requireClean && allowDirty) {
    throw new QualificationError('INVALID_ARGS', 'cannot combine --require-clean and --allow-dirty');
  }

  return {
    outDir,
    runs,
    crsBits,
    concurrency,
    seed: seed ?? generateSeed(),
    seedExplicit,
    browsers,
    resume,
    durationLimitSeconds,
    maxRssMB,
    allowDirty,
    requireClean,
    recoverStaleLock,
    jsonOnly,
  };
}

export function refusedWithDiagnostic(fn, { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  try {
    fn();
    return { refused: false, diagnostic: 'unexpectedly accepted' };
  } catch (err) {
    if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof TypeError) {
      throw err;
    }
    return { refused: true, diagnostic: sanitizeDiagnostic(err, { repoRoot }) || 'rejected' };
  }
}

export async function createRealTfheEngine({ repoRoot = DEFAULT_REPO_ROOT, outDir, crsBits, cachedCrsSha256 = null }) {
  const { tfheDir, wasmPath, wasmBytes, wasmMeta } = loadVerifiedPinnedWasm({ repoRoot });
  const crsFilename = `crs-${crsBits}.bin`;
  const crsFile = resolveSafeChild(outDir, crsFilename);
  if (cachedCrsSha256 && !nodeFs.existsSync(crsFile)) {
    throw new QualificationError('CRS_HASH_MISMATCH', `expected cached ${crsFilename} is missing on resume`);
  }
  const ms = (t) => Number((performance.now() - t).toFixed(1));

  let t = performance.now();
  const tfhe = await import(pathToFileURL(join(tfheDir, 'tfhe.js')).href);
  tfhe.initSync({ module: wasmBytes });
  const wasmInitMs = ms(t);

  const pke = new tfhe.ShortintCompactPublicKeyEncryptionParameters(
    tfhe.ShortintCompactPublicKeyEncryptionParametersName.PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128,
  );
  const config = tfhe.TfheConfigBuilder.default().use_dedicated_compact_public_key_parameters(pke).build();

  t = performance.now();
  const ck = tfhe.TfheClientKey.generate(config);
  const pk = tfhe.TfheCompactPublicKey.new(ck);
  const localKeygenMs = ms(t);

  t = performance.now();
  tfhe.set_server_key(tfhe.TfheServerKey.new(ck));
  const localServerKeyMs = ms(t);

  let crs;
  let crsBytes;
  let crsSource;
  let crsLoadOrGenerateMs;
  t = performance.now();
  if (nodeFs.existsSync(crsFile)) {
    crsBytes = nodeFs.readFileSync(crsFile);
    const actualHash = sha256Hex(crsBytes);
    if (cachedCrsSha256 && actualHash !== cachedCrsSha256) {
      throw new QualificationError('CRS_HASH_MISMATCH', `cached ${crsFilename} SHA-256 mismatch`);
    }
    crs = tfhe.CompactPkeCrs.safe_deserialize(crsBytes, LIMIT * 4n);
    crsLoadOrGenerateMs = ms(t);
    crsSource = 'loaded';
  } else {
    crs = tfhe.CompactPkeCrs.from_config(config, crsBits);
    crsLoadOrGenerateMs = ms(t);
    crsBytes = crs.safe_serialize(LIMIT * 4n);
    writeBytesAtomic(outDir, crsFilename, crsBytes);
    crsSource = 'generated';
  }
  const crsSha256 = sha256Hex(crsBytes);
  const pkBytes = pk.safe_serialize(LIMIT);

  const verifyDecrypt = (provenBytes, meta) => {
    const list = deserializeStrictProvenList(tfhe, provenBytes, LIMIT);
    if (list.len() !== 1) throw new Error('unexpected list length');
    const exp = list.verify_and_expand(crs, pk, meta);
    return exp.get_uint64(0).decrypt(ck);
  };

  const encryptProve = (value, meta) => {
    const b = tfhe.ProvenCompactCiphertextList.builder(pk);
    b.push_u64(value);
    const proven = b.build_with_proof_packed(crs, meta, tfhe.ZkComputeLoad.Verify);
    return proven.safe_serialize(LIMIT);
  };

  const runNegativeSuite = async ({ sampleProofBytes, sampleMeta, seed, onCheck, signalCheck = null }) => {
    const contract = sampleMeta.subarray(0, 20);
    const user = sampleMeta.subarray(20, 40);
    const acl = sampleMeta.subarray(40, 60);
    const altMeta = (tag, chainId = 11155111) => deriveMetadata(seed, tag, chainId);

    const otherCk = tfhe.TfheClientKey.generate(config);
    const otherPk = tfhe.TfheCompactPublicKey.new(otherCk);

    const tampered = Uint8Array.from(sampleProofBytes);
    tampered[Math.max(0, tampered.length - 40)] ^= 0x01;
    const padded = new Uint8Array(sampleProofBytes.length + 1);
    padded.set(sampleProofBytes, 0);
    padded[sampleProofBytes.length] = 0x01;

    const specs = [
      [
        'wrongUser',
        true,
        () => {
          const m = Uint8Array.from(sampleMeta);
          m.set(altMeta('neg-wrong-user').subarray(20, 40), 20);
          verifyDecrypt(sampleProofBytes, m);
        },
      ],
      [
        'wrongContract',
        true,
        () => {
          const m = Uint8Array.from(sampleMeta);
          m.set(altMeta('neg-wrong-contract').subarray(0, 20), 0);
          verifyDecrypt(sampleProofBytes, m);
        },
      ],
      [
        'wrongChain',
        true,
        () => {
          const m = new Uint8Array(92);
          m.set(contract, 0);
          m.set(user, 20);
          m.set(acl, 40);
          m[91] = 1; // chainId = 1
          verifyDecrypt(sampleProofBytes, m);
        },
      ],
      ['tamperedProof', true, () => verifyDecrypt(tampered, sampleMeta)],
      ['truncated', true, () => verifyDecrypt(sampleProofBytes.subarray(0, sampleProofBytes.length - 1), sampleMeta)],
      ['paddedProof', true, () => verifyDecrypt(padded, sampleMeta)],
      [
        'wrongPublicKey',
        true,
        () => {
          const l = deserializeStrictProvenList(tfhe, sampleProofBytes, LIMIT);
          l.verify_and_expand(crs, otherPk, sampleMeta);
        },
      ],
    ];

    const checks = {};
    for (const [name, expectedRefusal, fn] of specs) {
      await yieldForSignals();
      if (signalCheck?.()) return checks;
      const t0 = performance.now();
      const res = refusedWithDiagnostic(fn, { repoRoot });
      const check = {
        testId: deriveTestId('neg', seed, name),
        status: res.refused === expectedRefusal ? 'passed' : 'failed',
        expectedRefusal,
        refused: res.refused,
        durationMs: ms(t0),
        diagnostic: res.refused ? res.diagnostic : 'unexpectedly accepted',
      };
      checks[name] = check;
      onCheck?.(name, check);
    }

    await yieldForSignals();
    if (signalCheck?.()) return checks;
    const tKind = performance.now();
    let isUint64 = false;
    let kindDiag = null;
    try {
      isUint64 =
        deserializeStrictProvenList(tfhe, sampleProofBytes, LIMIT).get_kind_of(0) === tfhe.FheTypes.Uint64;
    } catch (err) {
      kindDiag = sanitizeDiagnostic(err, { repoRoot });
    }
    const kindCheck = {
      testId: deriveTestId('neg', seed, 'kindIsUint64'),
      status: isUint64 ? 'passed' : 'failed',
      expectedRefusal: false,
      refused: !isUint64,
      durationMs: ms(tKind),
      diagnostic: kindDiag,
    };
    checks.kindIsUint64 = kindCheck;
    onCheck?.('kindIsUint64', kindCheck);
    return checks;
  };

  return {
    tfheDir,
    wasmPath,
    wasmBytes,
    wasmMeta,
    crsBytes,
    pkBytes,
    setup: {
      status: 'passed',
      wasmInitMs,
      localKeygenMs,
      localServerKeyMs,
      crsSource,
      crsLoadOrGenerateMs,
      crsSha256,
      sizes: {
        publicKey: pkBytes.length,
        crs: crsBytes.length,
        provenList: null,
      },
    },
    encryptProve,
    verifyDecrypt,
    runNegativeSuite,
  };
}

export function runWorkerBatch({ workerScript, workerData, onRound, checkBudget, activeWorkers }) {
  return new Promise((resolvePromise) => {
    const stopSab = new SharedArrayBuffer(4);
    const stopView = new Int32Array(stopSab);
    const worker = new Worker(workerScript, {
      workerData: { ...workerData, stopFlag: stopSab },
    });
    const signalStop = () => {
      Atomics.store(stopView, 0, 1);
      try {
        worker.postMessage({ type: 'stop' });
      } catch {
        // ignore
      }
    };
    const entry = { worker, signalStop };
    activeWorkers?.push(entry);
    let settled = false;
    const timer = setInterval(() => {
      if (checkBudget()) {
        signalStop();
      }
    }, 250);
    timer.unref?.();

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      if (activeWorkers) {
        const idx = activeWorkers.indexOf(entry);
        if (idx >= 0) activeWorkers.splice(idx, 1);
      }
      Promise.resolve(worker.terminate())
        .catch(() => undefined)
        .finally(() => {
          resolvePromise(outcome);
        });
    };

    worker.on('message', (msg) => {
      if (msg?.type === 'round') {
        onRound(msg.round, msg.rssMB);
        if (checkBudget()) {
          signalStop();
        }
      } else if (msg?.type === 'stopped') {
        finish({ ok: false, stopped: true });
      } else if (msg?.type === 'done') {
        finish({ ok: true, stopped: false });
      } else if (msg?.type === 'fatal') {
        finish({ ok: false, stopped: false, error: msg.error });
      }
    });
    worker.on('error', (err) => {
      finish({ ok: false, stopped: false, error: sanitizeDiagnostic(err) });
    });
    worker.on('exit', (code) => {
      finish({ ok: code === 0, stopped: false, error: code === 0 ? null : `worker exited ${code}` });
    });
  });
}

export async function runTfheQualification(
  rawOptions,
  {
    repoRoot = DEFAULT_REPO_ROOT,
    env = process.env,
    engineFactory = createRealTfheEngine,
    browserRunner = runBrowserQualification,
    captureProvenanceFn = captureProvenance,
    registerSignalHandlers = true,
  } = {},
) {
  const opts = rawOptions;
  const absOut = assertSafeDir(opts.outDir);
  const runId = `tfhe-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`;
  const lock = acquireRunLock(absOut, { runId, recoverStale: opts.recoverStaleLock });
  removeRegularFileIfExists(absOut, 'tfhe-local.json');
  const ckptMgr = createCheckpointManager({ outDir: absOut });

  let receipt = null;
  let interruptedSignal = null;
  let interruptedExitCode = null;
  const activeWorkers = [];

  const onSigInt = () => {
    interruptedSignal = 'SIGINT';
    interruptedExitCode = 130;
    for (const entry of activeWorkers) {
      entry.signalStop();
    }
  };
  const onSigTerm = () => {
    interruptedSignal = 'SIGTERM';
    interruptedExitCode = 143;
    for (const entry of activeWorkers) {
      entry.signalStop();
    }
  };

  if (registerSignalHandlers) {
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  const startMs = performance.now();
  let latchedBudgetReason = null;
  let rssPeakMB = Math.round(process.memoryUsage().rss / 1e6);
  const budgetExceeded = () => {
    if (interruptedSignal) return 'interrupted';
    if (latchedBudgetReason) return latchedBudgetReason;
    if (opts.durationLimitSeconds !== null) {
      const elapsedSec = (performance.now() - startMs) / 1000;
      if (elapsedSec >= opts.durationLimitSeconds) {
        latchedBudgetReason = 'duration';
        return latchedBudgetReason;
      }
    }
    if (opts.maxRssMB !== null) {
      const rssMB = Math.max(rssPeakMB, process.memoryUsage().rss / 1e6);
      if (rssMB > opts.maxRssMB) {
        latchedBudgetReason = 'memory';
        return latchedBudgetReason;
      }
    }
    return null;
  };

  try {
    const provenance = captureProvenanceFn({ repoRoot, verifyWasm: true });
    if (!opts.allowDirty && provenance.gitDirty) {
      throw new QualificationError(
        'DIRTY_WORKING_TREE',
        'working tree is dirty; pass --allow-dirty for local development runs or commit changes',
      );
    }
    let completedByIndex = new Map();
    let seed = opts.seed;
    let resumedFromRunId = null;
    let resumeCount = 0;
    let cachedCrsSha256 = null;

    if (opts.resume) {
      const loaded = loadForResume(absOut, provenance, {
        crsBits: opts.crsBits,
        seed: opts.seedExplicit ? opts.seed : undefined,
        targetRuns: opts.runs,
        allowDirty: opts.allowDirty,
        requireClean: opts.requireClean,
      });
      completedByIndex = loaded.completedByIndex;
      seed = loaded.seed;
      resumedFromRunId = loaded.receipt.runId;
      resumeCount = (loaded.receipt.resumeCount ?? 0) + 1;
      cachedCrsSha256 = loaded.receipt.setup?.crsSha256 ?? null;
    }

    receipt = buildEmptyReceiptV2({
      runId,
      seed,
      crsBits: opts.crsBits,
      targetRuns: opts.runs,
      concurrency: opts.concurrency,
      provenance,
      maxRssMB: opts.maxRssMB,
      durationLimitSeconds: opts.durationLimitSeconds,
      resumedFromRunId,
      resumeCount,
    });
    for (const round of [...completedByIndex.values()].sort((a, b) => a.roundIndex - b.roundIndex)) {
      receipt.node.rounds.push(round);
    }
    receipt.node.completedRounds = receipt.node.rounds.length;
    ckptMgr.save(receipt);

    const engine = await engineFactory({
      repoRoot,
      outDir: absOut,
      crsBits: opts.crsBits,
      cachedCrsSha256,
    });
    receipt.setup = engine.setup;
    ckptMgr.save(receipt);

    const missingIndices = [];
    for (let i = 0; i < opts.runs; i += 1) {
      if (!completedByIndex.has(i)) missingIndices.push(i);
    }

    rssPeakMB = Math.max(rssPeakMB, Math.round(process.memoryUsage().rss / 1e6));
    let sampleProofBytes = null;
    let sampleMeta = null;
    const ms = (t) => Number((performance.now() - t).toFixed(1));

    const recordRound = (round, workerRssMB = null) => {
      if (receipt.node.rounds.some((r) => r.roundIndex === round.roundIndex)) {
        throw new QualificationError('DUPLICATE_RESULT', `duplicate roundIndex recorded: ${round.roundIndex}`);
      }
      if (workerRssMB !== null) rssPeakMB = Math.max(rssPeakMB, workerRssMB);
      rssPeakMB = Math.max(rssPeakMB, Math.round(process.memoryUsage().rss / 1e6));
      receipt.node.rounds.push(round);
      receipt.node.rounds.sort((a, b) => a.roundIndex - b.roundIndex);
      receipt.node.completedRounds = receipt.node.rounds.filter((r) => r.status === 'passed').length;
      receipt.node.failedRounds = receipt.node.rounds.filter((r) => r.status === 'failed').length;
      receipt.node.skippedRounds = receipt.node.rounds.filter((r) => r.status === 'skipped').length;
      receipt.node.interruptedRounds = receipt.node.rounds.filter((r) => r.status === 'interrupted').length;
      receipt.node.rssPeakMB = rssPeakMB;
      if (round.provenListBytes) {
        receipt.setup.sizes.provenList = round.provenListBytes;
      }
      ckptMgr.save(receipt);
    };

    if (missingIndices.length > 0 && !budgetExceeded()) {
      const useWorkers = opts.concurrency > 1 && engineFactory === createRealTfheEngine;
      if (useWorkers) {
        const workerCount = Math.min(opts.concurrency, missingIndices.length);
        const buckets = Array.from({ length: workerCount }, () => []);
        missingIndices.forEach((idx, pos) => buckets[pos % workerCount].push(idx));
        const workerScript = resolve(fileURLToPath(new URL('./tfhe-worker.mjs', import.meta.url)));

        // Serialize saves smoothly in event loop while workers execute concurrently.
        const workerOutcomes = await Promise.all(
          buckets.map((roundIndices, workerId) =>
            runWorkerBatch({
              workerScript,
              workerData: {
                tfheDir: engine.tfheDir,
                wasmPath: engine.wasmPath,
                crsBytes: engine.crsBytes,
                crsSha256: engine.setup.crsSha256,
                seed,
                roundIndices,
                workerId,
                repoRoot,
              },
              onRound: (round, workerRss) => recordRound(round, workerRss),
              checkBudget: () => budgetExceeded() !== null,
              activeWorkers,
            }),
          ),
        );
        for (const outcome of workerOutcomes) {
          if (outcome && !outcome.ok && !outcome.stopped && outcome.error) {
            receipt.limits = [
              ...(Array.isArray(receipt.limits) ? receipt.limits : []),
              `Worker batch failed: ${sanitizeDiagnostic(outcome.error, { repoRoot }) || 'worker error'}`,
            ];
          }
        }
      } else {
        for (const roundIndex of missingIndices) {
          await yieldForSignals();
          if (budgetExceeded()) break;
          const value = deriveU64(seed, roundIndex);
          const meta = deriveMetadata(seed, `node-round-${roundIndex}`, 11155111);
          const testId = deriveTestId('node-round', seed, roundIndex);
          try {
            const tEnc = performance.now();
            const proofBytes = await engine.encryptProve(value, meta, {
              roundIndex,
              signalCheck: () => interruptedSignal !== null,
            });
            const encryptProveMs = ms(tEnc);
            await yieldForSignals();
            if (budgetExceeded()) {
              if (interruptedSignal) break;
              break;
            }
            const tVer = performance.now();
            const decrypted = await engine.verifyDecrypt(proofBytes, meta, { roundIndex });
            const verifyExpandDecryptMs = ms(tVer);
            if (decrypted !== value) throw new Error('decrypt mismatch');
            sampleProofBytes = proofBytes;
            sampleMeta = meta;
            recordRound({
              roundIndex,
              testId,
              status: 'passed',
              valueBitsClass: classifyU64Value(value),
              encryptProveMs,
              verifyExpandDecryptMs,
              provenListBytes: proofBytes.length,
              workerId: 0,
              error: null,
            });
            await yieldForSignals();
          } catch (err) {
            recordRound({
              roundIndex,
              testId,
              status: interruptedSignal ? 'interrupted' : 'failed',
              valueBitsClass: classifyU64Value(value),
              encryptProveMs: null,
              verifyExpandDecryptMs: null,
              provenListBytes: null,
              workerId: 0,
              error: sanitizeDiagnostic(err, { repoRoot }),
            });
            if (interruptedSignal) break;
          }
        }
      }
    }

    await yieldForSignals();
    receipt.node.rssPeakMB = Math.max(rssPeakMB, Math.round(process.memoryUsage().rss / 1e6));
    const budgetStop = budgetExceeded();
    if (interruptedSignal || budgetStop === 'interrupted') {
      receipt.status = 'interrupted';
      receipt.exitCode = interruptedExitCode ?? 130;
      receipt.node.status = 'interrupted';
      receipt.completedAt = new Date().toISOString();
      const sealed = ckptMgr.saveFinal(receipt);
      const summary = generateSummary(sealed);
      writeJsonAtomic(absOut, 'tfhe-summary.json', summary);
      writeTextAtomic(absOut, 'tfhe-summary.md', formatSummaryMarkdown(summary));
      return { receipt: sealed, summary, exitCode: receipt.exitCode };
    }

    if (budgetStop === 'duration' || budgetStop === 'memory') {
      receipt.status = 'incomplete';
      receipt.exitCode = 2;
      receipt.node.status = receipt.node.completedRounds === opts.runs ? 'passed' : 'incomplete';
      receipt.completedAt = new Date().toISOString();
      receipt.limits = [
        ...receipt.limits,
        `Stopped cleanly on ${budgetStop} guard before finishing full target (${receipt.node.completedRounds}/${opts.runs} rounds).`,
      ];
      const sealed = ckptMgr.saveFinal(receipt);
      const summary = generateSummary(sealed);
      writeJsonAtomic(absOut, 'tfhe-summary.json', summary);
      writeTextAtomic(absOut, 'tfhe-summary.md', formatSummaryMarkdown(summary));
      return { receipt: sealed, summary, exitCode: 2 };
    }

    const allRoundsPassed =
      receipt.node.completedRounds === opts.runs &&
      receipt.node.failedRounds === 0 &&
      receipt.node.skippedRounds === 0 &&
      receipt.node.interruptedRounds === 0;
    receipt.node.verifiedAndDecrypted = allRoundsPassed;
    receipt.node.status = allRoundsPassed ? 'passed' : 'failed';
    ckptMgr.save(receipt);

    if (allRoundsPassed) {
      if (!sampleProofBytes) {
        const lastIdx = opts.runs - 1;
        sampleMeta = deriveMetadata(seed, `node-round-${lastIdx}`, 11155111);
        sampleProofBytes = await engine.encryptProve(deriveU64(seed, lastIdx), sampleMeta, { roundIndex: lastIdx });
        receipt.setup.sizes.provenList = sampleProofBytes.length;
      }

      await yieldForSignals();
      if (!interruptedSignal) {
        const checks = await engine.runNegativeSuite({
          sampleProofBytes,
          sampleMeta,
          seed,
          signalCheck: () => interruptedSignal !== null,
          onCheck: (name, check) => {
            receipt.negative.checks[name] = check;
            ckptMgr.save(receipt);
          },
        });
        if (!interruptedSignal) {
          receipt.negative.checks = checks;
          const negAllPass = Object.values(checks).every((c) => c.status === 'passed' && c.refused === c.expectedRefusal);
          receipt.negative.status = negAllPass ? 'passed' : 'failed';
          ckptMgr.save(receipt);
        }
      }

      for (const browserName of opts.browsers) {
        if (interruptedSignal) break;
        const browserMeta = deriveMetadata(seed, `browser-${browserName}`, 11155111);
        const browserResult = await browserRunner({
          browserName,
          tfheDir: engine.tfheDir,
          wasmBytes: engine.wasmBytes,
          pkBytes: engine.pkBytes,
          crsBytes: engine.crsBytes,
          metaBytes: browserMeta,
          verifyDecrypt: (bytes, meta) => engine.verifyDecrypt(bytes, meta, { browserName }),
          value: 123456789n,
          env,
          repoRoot,
        });
        receipt.browsers[browserName] = browserResult;
        ckptMgr.save(receipt);
      }
    }

    if (interruptedSignal) {
      receipt.status = 'interrupted';
      receipt.exitCode = interruptedExitCode ?? 130;
    } else {
      const candidate = {
        ...structuredClone(receipt),
        completedAt: new Date().toISOString(),
        status: 'passed',
        exitCode: 0,
      };
      let valPassed = false;
      try {
        const tempSealed = sealReceipt(candidate);
        assertTfheReceiptV2(tempSealed, {
          expectedProvenance: provenance,
          requiredBrowsers: opts.browsers,
          allowDirty: opts.allowDirty,
          requireClean: opts.requireClean,
        });
        valPassed = true;
      } catch (valErr) {
        receipt.status = 'failed';
        receipt.exitCode = 1;
        receipt.limits = [
          ...(Array.isArray(receipt.limits) ? receipt.limits : []),
          `Final receipt validation failed: ${sanitizeDiagnostic(valErr, { repoRoot }) || 'validation error'}`,
        ];
      }
      if (valPassed) {
        receipt.completedAt = candidate.completedAt;
        receipt.status = 'passed';
        receipt.exitCode = 0;
      }
    }

    receipt.completedAt = receipt.completedAt ?? new Date().toISOString();
    const finalReceipt = ckptMgr.saveFinal(receipt);
    const summary = generateSummary(finalReceipt);
    writeJsonAtomic(absOut, 'tfhe-summary.json', summary);
    writeTextAtomic(absOut, 'tfhe-summary.md', formatSummaryMarkdown(summary));
    return { receipt: finalReceipt, summary, exitCode: finalReceipt.exitCode };
  } finally {
    if (registerSignalHandlers) {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    }
    lock.release();
  }
}
