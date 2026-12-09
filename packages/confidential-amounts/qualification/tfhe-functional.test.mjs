import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { acquireRunLock } from './tfhe-checkpoint.mjs';
import { PINNED_WASM, QualificationError, captureProvenance } from './tfhe-provenance.mjs';
import { parseRunnerArgs, runTfheQualification } from './tfhe-runner.mjs';
import { RECEIPT_SCHEMA_V2, sealReceipt } from './tfhe-schema.mjs';
import { verifyReceiptFile } from './tfhe-verify.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function makeFakeEngine({ onRoundDelayMs = 0, failOnRound = -1, failNeg = null } = {}) {
  return async () => ({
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
      if (onRoundDelayMs > 0) await new Promise((r) => setTimeout(r, onRoundDelayMs));
      if (roundIndex === failOnRound) throw new Error('injected round failure');
      return Buffer.from(`proof:${value.toString()}`);
    },
    async verifyDecrypt(proofBytes) {
      const txt = Buffer.from(proofBytes).toString('utf8');
      if (txt.startsWith('proof:')) return BigInt(txt.slice(6));
      throw new Error('invalid proof');
    },
    async runNegativeSuite({ seed }) {
      const checks = {};
      for (const name of ['wrongUser', 'wrongContract', 'wrongChain', 'tamperedProof', 'truncated', 'paddedProof', 'wrongPublicKey']) {
        const passed = name !== failNeg;
        checks[name] = {
          testId: `neg-${seed.slice(0, 8)}-${name}`,
          status: passed ? 'passed' : 'failed',
          expectedRefusal: true,
          refused: passed,
          durationMs: 1,
          diagnostic: passed ? 'refused' : 'unexpectedly accepted',
        };
      }
      checks.kindIsUint64 = {
        testId: `neg-${seed.slice(0, 8)}-kindIsUint64`,
        status: failNeg === 'kindIsUint64' ? 'failed' : 'passed',
        expectedRefusal: false,
        refused: failNeg === 'kindIsUint64',
        durationMs: 1,
        diagnostic: null,
      };
      return checks;
    },
  });
}

test('functional: full run creates sealed v2 receipt + summaries and verifies offline', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-func-full-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const opts = parseRunnerArgs([
    dir,
    '--runs',
    '4',
    '--crs-bits',
    '64',
    '--seed',
    '0123456789abcdef0123456789abcdef',
    '--browsers',
    'chromium',
    '--allow-dirty',
  ]);
  const res = await runTfheQualification(opts, {
    repoRoot: REPO_ROOT,
    engineFactory: makeFakeEngine(),
    browserRunner: async () => ({
      requested: true,
      status: 'passed',
      browserVersion: '158.0.0.0',
      userAgent: 'TestChrome/158',
      crossOriginIsolated: false,
      wasmVerified: true,
      wasmSha256: PINNED_WASM.sha256,
      wasmFetchVerifyInitMs: 12,
      encryptProveU64Ms: 25,
      provenListBytes: 64,
      nodeVerifiedAndDecrypted: true,
      nodeTamperedBrowserProofRefused: true,
      browserNegativeTruncatedRefused: true,
      jsHeapUsedMB: 2.1,
      egressLoopbackOnly: true,
      egressBlockedCount: 0,
      egressOrigins: ['http://127.0.0.1:<ephemeral>'],
      servedPaths: ['/', '/tfhe.js', '/tfhe_bg.wasm'],
      reason: null,
    }),
    registerSignalHandlers: false,
  });

  assert.equal(res.exitCode, 0);
  assert.equal(res.receipt.schema, RECEIPT_SCHEMA_V2);
  assert.equal(res.receipt.status, 'passed');
  assert.equal(res.receipt.node.completedRounds, 4);
  assert.ok(existsSync(join(dir, 'tfhe-local.json')));
  assert.ok(existsSync(join(dir, 'tfhe-checkpoint.json')));
  assert.ok(existsSync(join(dir, 'tfhe-summary.json')));
  assert.ok(existsSync(join(dir, 'tfhe-summary.md')));

  assert.doesNotThrow(() =>
    verifyReceiptFile(join(dir, 'tfhe-local.json'), {
      repoRoot: REPO_ROOT,
      requiredBrowsers: ['chromium'],
      allowDirty: true,
      checkCurrentRepo: true,
    }),
  );
});

test('functional: child process SIGTERM interruption persists atomic checkpoint and resumes without duplicate rounds', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-func-sigterm-'));
  const helper = join(dir, 'child-harness.mjs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const runnerUrl = new URL('./tfhe-runner.mjs', import.meta.url).href;
  const provUrl = new URL('./tfhe-provenance.mjs', import.meta.url).href;
  writeFileSync(
    helper,
    `
import { parseRunnerArgs, runTfheQualification } from ${JSON.stringify(runnerUrl)};
import { PINNED_WASM } from ${JSON.stringify(provUrl)};
const opts = parseRunnerArgs(process.argv.slice(2));
const engineFactory = async () => ({
  tfheDir: '/fake', wasmPath: '/fake/w', wasmBytes: Buffer.alloc(8), wasmMeta: { ...PINNED_WASM, verified: true },
  crsBytes: Buffer.from('crs'), pkBytes: Buffer.from('pk'),
  setup: { status: 'passed', wasmInitMs: 1, localKeygenMs: 1, localServerKeyMs: 1, crsSource: 'generated', crsLoadOrGenerateMs: 1, crsSha256: 'd'.repeat(64), sizes: { publicKey: 1, crs: 3, provenList: null } },
  async encryptProve(v) { await new Promise((r) => setTimeout(r, 80)); return Buffer.from('proof:' + v.toString()); },
  async verifyDecrypt(b) { return BigInt(Buffer.from(b).toString('utf8').slice(6)); },
  async runNegativeSuite({ seed }) {
    const out = {};
    for (const k of ['wrongUser', 'wrongContract', 'wrongChain', 'tamperedProof', 'truncated', 'paddedProof', 'wrongPublicKey']) {
      out[k] = { testId: 'neg-' + seed.slice(0, 8) + '-' + k, status: 'passed', expectedRefusal: true, refused: true, durationMs: 1, diagnostic: 'ok' };
    }
    out.kindIsUint64 = { testId: 'neg-' + seed.slice(0, 8) + '-kindIsUint64', status: 'passed', expectedRefusal: false, refused: false, durationMs: 1, diagnostic: null };
    return out;
  },
});
const res = await runTfheQualification(opts, { repoRoot: ${JSON.stringify(REPO_ROOT)}, engineFactory });
process.exit(res.exitCode);
`,
  );

  const outSub = join(dir, 'run-out');
  const child = spawn(
    process.execPath,
    [helper, outSub, '--runs', '6', '--seed', 'abcdef0123456789abcdef0123456789', '--allow-dirty'],
    { stdio: 'pipe' },
  );

  // Wait until checkpoint shows >= 2 rounds completed, then send SIGTERM.
  await new Promise((resolveWait, rejectWait) => {
    const deadline = Date.now() + 8000;
    const poll = setInterval(() => {
      try {
        const ckptFile = join(outSub, 'tfhe-checkpoint.json');
        if (existsSync(ckptFile)) {
          const parsed = JSON.parse(readFileSync(ckptFile, 'utf8'));
          if ((parsed.node?.completedRounds ?? 0) >= 2) {
            clearInterval(poll);
            child.kill('SIGTERM');
            resolveWait();
          }
        }
      } catch {
        // Retry if read hits non-existent window
      }
      if (Date.now() > deadline) {
        clearInterval(poll);
        child.kill('SIGKILL');
        rejectWait(new Error('timed out waiting for 2 checkpointed rounds'));
      }
    }, 30);
  });

  const code = await new Promise((resolveExit) => child.on('exit', (c) => resolveExit(c)));
  assert.equal(code, 143);

  const interruptedReceipt = JSON.parse(readFileSync(join(outSub, 'tfhe-local.json'), 'utf8'));
  assert.equal(interruptedReceipt.status, 'interrupted');
  assert.equal(interruptedReceipt.exitCode, 143);
  const completedBefore = interruptedReceipt.node.completedRounds;
  assert.ok(completedBefore >= 2 && completedBefore < 6, `expected partial rounds, got ${completedBefore}`);

  // Resume without specifying seed (adopts checkpoint seed) and finish all 6 rounds.
  const resumed = spawnSync(
    process.execPath,
    [helper, outSub, '--runs', '6', '--resume', '--allow-dirty'],
    { encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(resumed.status, 0, resumed.stderr);

  const finalReceipt = JSON.parse(readFileSync(join(outSub, 'tfhe-local.json'), 'utf8'));
  assert.equal(finalReceipt.status, 'passed');
  assert.equal(finalReceipt.exitCode, 0);
  assert.equal(finalReceipt.resumeCount, 1);
  assert.equal(finalReceipt.resumedFromRunId, interruptedReceipt.runId);
  assert.equal(finalReceipt.node.completedRounds, 6);
  assert.equal(finalReceipt.node.rounds.length, 6);
  const indices = finalReceipt.node.rounds.map((r) => r.roundIndex);
  assert.deepEqual(indices, [0, 1, 2, 3, 4, 5]);
});

test('functional: failed browser verification and failed negative check always return nonzero exit and status=failed', async (t) => {
  const dir1 = mkdtempSync(join(tmpdir(), 'p13-func-badbrowser-'));
  const dir2 = mkdtempSync(join(tmpdir(), 'p13-func-badneg-'));
  t.after(() => {
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  });

  const resBrowserFail = await runTfheQualification(
    parseRunnerArgs([dir1, '--runs', '1', '--browsers', 'chromium', '--allow-dirty']),
    {
      repoRoot: REPO_ROOT,
      engineFactory: makeFakeEngine(),
      browserRunner: async () => ({
        requested: true,
        status: 'failed',
        browserVersion: '158.0',
        userAgent: 'Test',
        crossOriginIsolated: false,
        wasmVerified: true,
        wasmSha256: PINNED_WASM.sha256,
        wasmFetchVerifyInitMs: 10,
        encryptProveU64Ms: 20,
        provenListBytes: 10,
        nodeVerifiedAndDecrypted: false,
        nodeTamperedBrowserProofRefused: false,
        browserNegativeTruncatedRefused: true,
        jsHeapUsedMB: 1.0,
        egressLoopbackOnly: true,
        egressBlockedCount: 0,
        egressOrigins: ['http://127.0.0.1:<ephemeral>'],
        servedPaths: ['/'],
        reason: 'decrypt mismatch',
      }),
      registerSignalHandlers: false,
    },
  );
  assert.equal(resBrowserFail.exitCode, 1);
  assert.equal(resBrowserFail.receipt.status, 'failed');

  const resNegFail = await runTfheQualification(
    parseRunnerArgs([dir2, '--runs', '1', '--allow-dirty']),
    {
      repoRoot: REPO_ROOT,
      engineFactory: makeFakeEngine({ failNeg: 'wrongChain' }),
      registerSignalHandlers: false,
    },
  );
  assert.equal(resNegFail.exitCode, 1);
  assert.equal(resNegFail.receipt.status, 'failed');
  assert.throws(() => verifyReceiptFile(join(dir2, 'tfhe-local.json'), { allowDirty: true }), QualificationError);
});

test('functional: concurrent writer collision and CLI nonzero exit on bad args', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-func-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const held = acquireRunLock(dir, { runId: 'active-writer', recoverStale: true });
  try {
    await assert.rejects(
      () =>
        runTfheQualification(parseRunnerArgs([dir, '--runs', '1', '--allow-dirty']), {
          repoRoot: REPO_ROOT,
          engineFactory: makeFakeEngine(),
          registerSignalHandlers: false,
        }),
      (e) => e instanceof QualificationError && e.code === 'CONCURRENT_WRITER_ACTIVE',
    );
  } finally {
    held.release();
  }

  const cliPath = resolve(REPO_ROOT, 'packages/confidential-amounts/qualification/tfhe-local.mjs');
  const badCli = spawnSync(process.execPath, [cliPath, dir, '--runs', '0'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(badCli.status, 1);
  assert.match(badCli.stderr, /INVALID_ARGS/);
});

test('functional: permission failure on read-only output directory fails cleanly without corrupting files', async (t) => {
  if (process.getuid?.() === 0) return; // root bypasses POSIX chmod 0500
  const dir = mkdtempSync(join(tmpdir(), 'p13-func-perm-'));
  t.after(() => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  });

  writeFileSync(join(dir, 'existing.json'), '{"keep":true}\n');
  chmodSync(dir, 0o500);
  await assert.rejects(
    () =>
      runTfheQualification(parseRunnerArgs([dir, '--runs', '1', '--allow-dirty']), {
        repoRoot: REPO_ROOT,
        engineFactory: makeFakeEngine(),
        registerSignalHandlers: false,
      }),
    (e) => e instanceof QualificationError && e.code === 'PERMISSION_DENIED',
  );
  chmodSync(dir, 0o700);
  assert.equal(readFileSync(join(dir, 'existing.json'), 'utf8'), '{"keep":true}\n');
});

test('functional: duration-seconds budget cutoff produces incomplete status and nonzero exit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-func-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const res = await runTfheQualification(
    parseRunnerArgs([dir, '--runs', '5', '--duration-seconds', '1', '--allow-dirty']),
    {
      repoRoot: REPO_ROOT,
      engineFactory: makeFakeEngine({ onRoundDelayMs: 650 }),
      registerSignalHandlers: false,
    },
  );
  assert.equal(res.exitCode, 2);
  assert.equal(res.receipt.status, 'incomplete');
  assert.ok(res.receipt.node.completedRounds < 5);
  assert.throws(() => verifyReceiptFile(join(dir, 'tfhe-local.json'), { allowDirty: true }), QualificationError);
});

test('functional: SIGTERM interrupts synchronous microtask-only engines instead of starving signal delivery', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-func-syncsig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const helper = join(dir, 'sync-sig-helper.mjs');
  const runnerUrl = new URL('./tfhe-runner.mjs', import.meta.url).href;
  const provUrl = new URL('./tfhe-provenance.mjs', import.meta.url).href;
  writeFileSync(
    helper,
    `
import { parseRunnerArgs, runTfheQualification } from ${JSON.stringify(runnerUrl)};
import { PINNED_WASM } from ${JSON.stringify(provUrl)};
const busyWait = (ms) => { const end = Date.now() + ms; while (Date.now() < end) {} };
const opts = parseRunnerArgs(process.argv.slice(2));
const engineFactory = async () => ({
  tfheDir: '/fake', wasmPath: '/fake/w', wasmBytes: Buffer.alloc(8), wasmMeta: { ...PINNED_WASM, verified: true },
  crsBytes: Buffer.from('crs'), pkBytes: Buffer.from('pk'),
  setup: { status: 'passed', wasmInitMs: 1, localKeygenMs: 1, localServerKeyMs: 1, crsSource: 'generated', crsLoadOrGenerateMs: 1, crsSha256: 'd'.repeat(64), sizes: { publicKey: 1, crs: 3, provenList: null } },
  encryptProve(v) { busyWait(90); return Buffer.from('proof:' + v.toString()); },
  verifyDecrypt(b) { busyWait(90); return BigInt(Buffer.from(b).toString('utf8').slice(6)); },
  runNegativeSuite({ seed }) {
    const out = {};
    for (const k of ['wrongUser', 'wrongContract', 'wrongChain', 'tamperedProof', 'truncated', 'paddedProof', 'wrongPublicKey']) {
      out[k] = { testId: 'neg-' + seed.slice(0, 8) + '-' + k, status: 'passed', expectedRefusal: true, refused: true, durationMs: 1, diagnostic: 'ok' };
    }
    out.kindIsUint64 = { testId: 'neg-' + seed.slice(0, 8) + '-kindIsUint64', status: 'passed', expectedRefusal: false, refused: false, durationMs: 1, diagnostic: null };
    return out;
  },
});
const res = await runTfheQualification(opts, { repoRoot: ${JSON.stringify(REPO_ROOT)}, engineFactory });
process.exit(res.exitCode);
`,
  );

  const outSub = join(dir, 'run-out');
  const child = spawn(
    process.execPath,
    [helper, outSub, '--runs', '4', '--seed', '11223344556677889900aabbccddeeff', '--allow-dirty'],
    { stdio: 'pipe' },
  );

  await new Promise((resolveWait, rejectWait) => {
    const deadline = Date.now() + 8000;
    const poll = setInterval(() => {
      try {
        const ckptFile = join(outSub, 'tfhe-checkpoint.json');
        if (existsSync(ckptFile)) {
          const parsed = JSON.parse(readFileSync(ckptFile, 'utf8'));
          if ((parsed.node?.completedRounds ?? 0) >= 1) {
            clearInterval(poll);
            child.kill('SIGTERM');
            resolveWait();
          }
        }
      } catch {
        // Retry across rename window
      }
      if (Date.now() > deadline) {
        clearInterval(poll);
        child.kill('SIGKILL');
        rejectWait(new Error('timed out waiting for round 1 checkpoint'));
      }
    }, 15);
  });

  const code = await new Promise((resolveExit) => child.on('exit', (c) => resolveExit(c)));
  assert.equal(code, 143);
  const rec = JSON.parse(readFileSync(join(outSub, 'tfhe-local.json'), 'utf8'));
  assert.equal(rec.status, 'interrupted');
  assert.ok(rec.node.completedRounds >= 1 && rec.node.completedRounds < 4, `unexpected rounds=${rec.node.completedRounds}`);
});

test('functional: maxRssMB guard completes within budget and stops cleanly with incomplete/exit 2 when exceeded', async (t) => {
  const dirOk = mkdtempSync(join(tmpdir(), 'p13-func-rss-ok-'));
  const dirMem = mkdtempSync(join(tmpdir(), 'p13-func-rss-mem-'));
  t.after(() => {
    rmSync(dirOk, { recursive: true, force: true });
    rmSync(dirMem, { recursive: true, force: true });
  });

  const okRes = await runTfheQualification(
    parseRunnerArgs([
      dirOk,
      '--runs',
      '2',
      '--crs-bits',
      '64',
      '--seed',
      '0123456789abcdef0123456789abcdef',
      '--max-rss-mb',
      '65536',
      '--allow-dirty',
    ]),
    { repoRoot: REPO_ROOT, engineFactory: makeFakeEngine(), registerSignalHandlers: false },
  );
  assert.equal(okRes.exitCode, 0);
  assert.equal(okRes.receipt.status, 'passed');
  assert.equal(okRes.receipt.node.completedRounds, 2);
  assert.ok(okRes.receipt.node.rssPeakMB > 0);
  assert.equal(verifyReceiptFile(join(dirOk, 'tfhe-local.json'), { repoRoot: REPO_ROOT, allowDirty: true }).ok, true);

  const memOpts = {
    ...parseRunnerArgs([
      dirMem,
      '--runs',
      '4',
      '--crs-bits',
      '64',
      '--seed',
      '0123456789abcdef0123456789abcdef',
      '--max-rss-mb',
      '256',
      '--allow-dirty',
    ]),
    maxRssMB: 1,
  };
  const memRes = await runTfheQualification(memOpts, {
    repoRoot: REPO_ROOT,
    engineFactory: makeFakeEngine(),
    registerSignalHandlers: false,
  });
  assert.equal(memRes.exitCode, 2);
  assert.equal(memRes.receipt.status, 'incomplete');
  assert.ok(memRes.receipt.limits.some((line) => /memory guard/i.test(line)));
});

test('functional Wave B: clears stale tfhe-local.json before start and fails fast on dirty tree before engine startup', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-func-stale-clear-'));
  const dirDirty = mkdtempSync(join(tmpdir(), 'p13-func-dirty-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dirDirty, { recursive: true, force: true });
  });

  writeFileSync(join(dir, 'tfhe-local.json'), '{"status":"passed","stale":true}\n');
  await assert.rejects(
    () =>
      runTfheQualification(parseRunnerArgs([dir, '--runs', '1', '--allow-dirty']), {
        repoRoot: REPO_ROOT,
        engineFactory: async () => {
          throw new Error('injected startup failure');
        },
        registerSignalHandlers: false,
      }),
    /injected startup failure/,
  );
  assert.equal(existsSync(join(dir, 'tfhe-local.json')), false, 'stale prior passing tfhe-local.json must be removed at startup');

  let engineStarted = false;
  const prov = captureProvenance({ repoRoot: REPO_ROOT, verifyWasm: true });
  await assert.rejects(
    () =>
      runTfheQualification(parseRunnerArgs([dirDirty, '--runs', '1', '--require-clean']), {
        repoRoot: REPO_ROOT,
        captureProvenanceFn: () => ({ ...prov, gitDirty: true }),
        engineFactory: async () => {
          engineStarted = true;
          return makeFakeEngine()();
        },
        registerSignalHandlers: false,
      }),
    (e) => e instanceof QualificationError && e.code === 'DIRTY_WORKING_TREE',
  );
  assert.equal(engineStarted, false, 'dirty tree without --allow-dirty must fail before starting TFHE engine');
});
