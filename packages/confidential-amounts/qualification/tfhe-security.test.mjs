import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { resolveSafeChild, writeJsonAtomic } from './tfhe-checkpoint.mjs';
import { assertSanitizedReceipt, sanitizeDiagnostic } from './tfhe-diagnostics.mjs';
import { PINNED_WASM, QualificationError, captureProvenance, compareProvenance } from './tfhe-provenance.mjs';
import { classifyU64Value, deriveTestId, deriveU64 } from './tfhe-prng.mjs';
import { assertTfheReceiptV2 } from './tfhe-result.mjs';
import { buildEmptyReceiptV2, sealReceipt } from './tfhe-schema.mjs';
import { verifyReceiptFile } from './tfhe-verify.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function makeCleanSealedReceipt() {
  const provenance = captureProvenance({ repoRoot: REPO_ROOT, verifyWasm: true });
  const r = buildEmptyReceiptV2({
    runId: 'sec-test-1',
    seed: '0123456789abcdef0123456789abcdef',
    crsBits: 64,
    targetRuns: 1,
    concurrency: 1,
    provenance,
  });
  r.status = 'passed';
  r.exitCode = 0;
  r.completedAt = '2026-12-08T18:20:00.000Z';
  r.setup = {
    status: 'passed',
    wasmInitMs: 1,
    localKeygenMs: 1,
    localServerKeyMs: 1,
    crsSource: 'generated',
    crsLoadOrGenerateMs: 1,
    crsSha256: 'a'.repeat(64),
    sizes: { publicKey: 100, crs: 200, provenList: 50 },
  };
  const roundVal = deriveU64(r.parameters.seed, 0);
  r.node = {
    status: 'passed',
    verifiedAndDecrypted: true,
    completedRounds: 1,
    failedRounds: 0,
    skippedRounds: 0,
    interruptedRounds: 0,
    rssPeakMB: 300,
    rounds: [
      {
        roundIndex: 0,
        testId: deriveTestId('node-round', r.parameters.seed, 0),
        status: 'passed',
        valueBitsClass: classifyU64Value(roundVal),
        encryptProveMs: 10,
        verifyExpandDecryptMs: 20,
        provenListBytes: 50,
        workerId: 0,
        error: null,
      },
    ],
  };
  r.negative.status = 'passed';
  for (const name of ['wrongUser', 'wrongContract', 'wrongChain', 'tamperedProof', 'truncated', 'paddedProof', 'wrongPublicKey']) {
    r.negative.checks[name] = {
      testId: `neg-${name}`,
      status: 'passed',
      expectedRefusal: true,
      refused: true,
      durationMs: 1,
      diagnostic: 'refused',
    };
  }
  r.negative.checks.kindIsUint64 = {
    testId: 'neg-kindIsUint64',
    status: 'passed',
    expectedRefusal: false,
    refused: false,
    durationMs: 1,
    diagnostic: null,
  };
  r.browsers = {
    chromium: {
      requested: true,
      status: 'passed',
      browserVersion: '158.0.0.0',
      userAgent: 'TestChrome/158',
      crossOriginIsolated: false,
      wasmVerified: true,
      wasmSha256: PINNED_WASM.sha256,
      wasmFetchVerifyInitMs: 10,
      encryptProveU64Ms: 20,
      provenListBytes: 50,
      nodeVerifiedAndDecrypted: true,
      nodeTamperedBrowserProofRefused: true,
      browserNegativeTruncatedRefused: true,
      jsHeapUsedMB: 2.0,
      egressLoopbackOnly: true,
      egressBlockedCount: 0,
      egressOrigins: ['http://127.0.0.1:<ephemeral>'],
      servedPaths: ['/'],
      reason: null,
    },
  };
  return sealReceipt(r);
}

test('security: rejects false-positive pass states, skipped tests, and contradictory counts', () => {
  const base = makeCleanSealedReceipt();
  assert.doesNotThrow(() => assertTfheReceiptV2(base, { allowDirty: true }));

  const skippedNode = structuredClone(base);
  skippedNode.node.skippedRounds = 1;
  assert.throws(() => assertTfheReceiptV2(sealReceipt(skippedNode), { allowDirty: true }), QualificationError);

  const missingNeg = structuredClone(base);
  delete missingNeg.negative.checks.wrongPublicKey;
  assert.throws(() => assertTfheReceiptV2(sealReceipt(missingNeg), { allowDirty: true }), /wrongPublicKey/);

  const unexecutedBrowser = structuredClone(base);
  unexecutedBrowser.browsers.chromium.status = 'skipped';
  assert.throws(() => assertTfheReceiptV2(sealReceipt(unexecutedBrowser), { allowDirty: true }), /chromium/);
});

test('security: blocks non-loopback or blocked browser egress and unverified browser WASM', () => {
  const base = makeCleanSealedReceipt();

  const blockedEgress = structuredClone(base);
  blockedEgress.browsers.chromium.egressBlockedCount = 1;
  assert.throws(() => assertTfheReceiptV2(sealReceipt(blockedEgress), { allowDirty: true }), /EGRESS|non-loopback|blocked/i);

  const foreignEgress = structuredClone(base);
  foreignEgress.browsers.chromium.egressOrigins = ['https://evil.example'];
  assert.throws(() => assertTfheReceiptV2(sealReceipt(foreignEgress), { allowDirty: true }), /egress/i);

  const badBrowserWasm = structuredClone(base);
  badBrowserWasm.browsers.chromium.wasmSha256 = '0'.repeat(64);
  assert.throws(() => assertTfheReceiptV2(sealReceipt(badBrowserWasm), { allowDirty: true }), /WASM/i);
});

test('security: detects receipt tampering, stale commit, dirty tree, dependency substitution, and oversized files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-sec-tamper-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const base = makeCleanSealedReceipt();
  const cleanProv = { ...base.provenance, gitDirty: false };
  const path = join(dir, 'tfhe-local.json');
  writeJsonAtomic(dir, 'tfhe-local.json', base);

  // Tamper one hex char of receipt digest -> fails integrity
  const tampered = structuredClone(base);
  const last = tampered.integrity.digest.slice(-1) === '0' ? '1' : '0';
  tampered.integrity.digest = tampered.integrity.digest.slice(0, -1) + last;
  writeFileSync(path, JSON.stringify(tampered));
  assert.throws(() => verifyReceiptFile(path, { allowDirty: true }), /RECEIPT_INTEGRITY_MISMATCH|integrity/i);

  // Dirty provenance rejected by default without allowDirty
  assert.throws(
    () => compareProvenance({ ...cleanProv, gitDirty: true }, cleanProv),
    (e) => e instanceof QualificationError && e.code === 'DIRTY_WORKING_TREE',
  );

  // Stale commit mismatch -> rejected
  assert.throws(
    () => compareProvenance({ ...cleanProv, gitCommit: '1'.repeat(40) }, cleanProv),
    (e) => e instanceof QualificationError && e.code === 'COMMIT_MISMATCH',
  );

  // Dependency substitution -> rejected
  const swappedDep = structuredClone(cleanProv);
  swappedDep.dependencies['@zama-fhe/sdk'].integrity = 'sha512-substituted';
  assert.throws(
    () => compareProvenance(swappedDep, cleanProv),
    (e) => e instanceof QualificationError && e.code === 'DEPENDENCY_MISMATCH',
  );

  // Oversized receipt > 16 MiB -> rejected before JSON parse
  const hugePath = join(dir, 'huge.json');
  writeFileSync(hugePath, Buffer.alloc(16 * 1024 * 1024 + 10, 0x20));
  assert.throws(() => verifyReceiptFile(hugePath), /exceeds/i);
});

test('security: blocks prototype pollution, sensitive keys/material, and symlink file replacement', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-sec-fs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const polluted = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.throws(() => assertTfheReceiptV2(polluted), QualificationError);

  const pem = '-----BEGIN ' + 'PRIVATE ' + 'KEY-----secret';
  const ghp = 'ghp' + '_' + 'B'.repeat(36);
  const cleanDiag = sanitizeDiagnostic(`failed with ${pem} and ${ghp}`);
  assert.doesNotMatch(cleanDiag, /PRIVATE KEY/);
  assert.doesNotMatch(cleanDiag, /ghp_/);

  const leak = makeCleanSealedReceipt();
  leak.clientKey = 'forbidden';
  assert.throws(() => assertSanitizedReceipt(leak), /sensitive key/i);

  const outside = join(dir, 'outside');
  writeFileSync(outside, 'immutable');
  const link = join(dir, 'tfhe-local.json');
  symlinkSync(outside, link);
  assert.throws(() => resolveSafeChild(dir, 'tfhe-local.json'), /symlink/i);
});
