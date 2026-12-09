import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  computeLatencyStats,
  formatSummaryMarkdown,
  generateSummary,
} from './tfhe-summary.mjs';
import { verifyReceiptFile } from './tfhe-verify.mjs';
import {
  PINNED_WASM,
  QualificationError,
  captureProvenance,
} from './tfhe-provenance.mjs';
import { classifyU64Value, deriveTestId, deriveU64 } from './tfhe-prng.mjs';
import { buildEmptyReceiptV2, sealReceipt } from './tfhe-schema.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function makeReceipt() {
  const provenance = captureProvenance({ repoRoot: REPO_ROOT, verifyWasm: true });
  const r = buildEmptyReceiptV2({
    runId: 'sum-test-1',
    seed: '0123456789abcdef0123456789abcdef',
    crsBits: 64,
    targetRuns: 3,
    concurrency: 2,
    provenance,
  });
  r.status = 'passed';
  r.exitCode = 0;
  r.completedAt = '2026-12-08T18:10:00.000Z';
  r.setup = {
    status: 'passed',
    wasmInitMs: 25,
    localKeygenMs: 7,
    localServerKeyMs: 1100,
    crsSource: 'loaded',
    crsLoadOrGenerateMs: 50,
    crsSha256: 'b'.repeat(64),
    sizes: { publicKey: 33018, crs: 3428584, provenList: 18794 },
  };
  r.node.status = 'passed';
  r.node.verifiedAndDecrypted = true;
  r.node.completedRounds = 3;
  r.node.rssPeakMB = 400;
  r.node.rounds = [
    {
      roundIndex: 0,
      testId: deriveTestId('node-round', r.parameters.seed, 0),
      status: 'passed',
      valueBitsClass: classifyU64Value(deriveU64(r.parameters.seed, 0)),
      encryptProveMs: 100,
      verifyExpandDecryptMs: 200,
      provenListBytes: 18794,
      workerId: 0,
      error: null,
    },
    {
      roundIndex: 1,
      testId: deriveTestId('node-round', r.parameters.seed, 1),
      status: 'passed',
      valueBitsClass: classifyU64Value(deriveU64(r.parameters.seed, 1)),
      encryptProveMs: 150,
      verifyExpandDecryptMs: 250,
      provenListBytes: 18794,
      workerId: 1,
      error: null,
    },
    {
      roundIndex: 2,
      testId: deriveTestId('node-round', r.parameters.seed, 2),
      status: 'passed',
      valueBitsClass: classifyU64Value(deriveU64(r.parameters.seed, 2)),
      encryptProveMs: 300,
      verifyExpandDecryptMs: 500,
      provenListBytes: 18794,
      workerId: 0,
      error: null,
    },
  ];
  r.negative.status = 'passed';
  for (const k of ['wrongUser', 'wrongContract', 'wrongChain', 'tamperedProof', 'truncated', 'paddedProof', 'wrongPublicKey']) {
    r.negative.checks[k] = {
      testId: `neg-${k}`,
      status: 'passed',
      expectedRefusal: true,
      refused: true,
      durationMs: 5,
      diagnostic: null,
    };
  }
  r.negative.checks.kindIsUint64 = {
    testId: 'neg-kindIsUint64',
    status: 'passed',
    expectedRefusal: false,
    refused: false,
    durationMs: 5,
    diagnostic: null,
  };
  r.browsers = {
    'tor-browser': {
      requested: false,
      status: 'unqualified',
      browserVersion: null,
      userAgent: null,
      crossOriginIsolated: null,
      wasmVerified: false,
      wasmSha256: null,
      wasmFetchVerifyInitMs: null,
      encryptProveU64Ms: null,
      provenListBytes: null,
      nodeVerifiedAndDecrypted: false,
      nodeTamperedBrowserProofRefused: null,
      browserNegativeTruncatedRefused: null,
      jsHeapUsedMB: null,
      egressLoopbackOnly: true,
      egressBlockedCount: 0,
      egressOrigins: [],
      servedPaths: [],
      reason: 'Tor Browser not installed; Chromium never substituted',
    },
  };
  return sealReceipt(r);
}

test('computeLatencyStats and generateSummary compute exact percentiles and markdown', () => {
  const stats = computeLatencyStats([100, 300, 150]);
  assert.equal(stats.count, 3);
  assert.equal(stats.min, 100);
  assert.equal(stats.p50, 150);
  assert.equal(stats.max, 300);

  const rec = makeReceipt();
  const sum = generateSummary(rec);
  assert.equal(sum.status, 'passed');
  assert.equal(sum.node.completedRounds, 3);
  assert.equal(sum.negative.passed, 8);
  assert.equal(sum.provenance.wasmSha256, PINNED_WASM.sha256);

  const md = formatSummaryMarkdown(sum);
  assert.match(md, /sum-test-1/);
  assert.match(md, /tor-browser.*unqualified/);
});

test('verifyReceiptFile and tfhe-verify CLI validate intact receipts and fail nonzero on tampering, mismatch, or bad browser args', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-verify-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const rec = makeReceipt();
  const path = join(dir, 'receipt.json');
  writeFileSync(path, JSON.stringify(rec, null, 2));

  assert.doesNotThrow(() => verifyReceiptFile(path, { repoRoot: REPO_ROOT, allowDirty: true }));
  assert.throws(
    () => verifyReceiptFile(path, { expectedCommit: '0'.repeat(40), allowDirty: true }),
    (e) => e instanceof QualificationError && e.code === 'COMMIT_MISMATCH',
  );

  const verifyCli = resolve(REPO_ROOT, 'packages/confidential-amounts/qualification/tfhe-verify.mjs');
  const okRun = spawnSync(process.execPath, [verifyCli, path, '--allow-dirty'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(okRun.status, 0);

  const tampered = { ...rec, node: { ...rec.node, rssPeakMB: 12345 } };
  const badPath = join(dir, 'tampered.json');
  writeFileSync(badPath, JSON.stringify(tampered, null, 2));
  const badRun = spawnSync(process.execPath, [verifyCli, badPath, '--allow-dirty'], { encoding: 'utf8', timeout: 5000 });
  assert.notEqual(badRun.status, 0);
  assert.match(badRun.stderr, /integrity|RECEIPT_INTEGRITY_MISMATCH/i);

  for (const badBrowsersArg of [['--require-browsers', ''], ['--require-browsers', ','], ['--require-browsers', 'chromium,'], ['--require-browsers', '--allow-dirty'], ['--require-browsers', 'unknown-browser']]) {
    const cliFail = spawnSync(process.execPath, [verifyCli, path, ...badBrowsersArg], { encoding: 'utf8', timeout: 5000 });
    assert.notEqual(cliFail.status, 0);
    assert.match(cliFail.stderr, /INVALID_ARGS|unknown browser|--require-browsers/i);
  }
});
