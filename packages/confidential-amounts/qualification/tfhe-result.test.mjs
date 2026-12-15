// Tests acceptance of reported outcomes, not cryptography. The actual workload supplies real crypto evidence.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { assertTfheQualification } from './tfhe-result.mjs';

const passing = () => ({
  runs: 1,
  nodeVerifiedAndDecrypted: true,
  negative: {
    wrongUser: true,
    wrongContract: true,
    wrongChain: true,
    tamperedProof: true,
    truncated: true,
    wrongPublicKey: true,
    kindIsUint64: true,
  },
});

test('accepts the completed Node workload and a requested passing browser workload', () => {
  assert.doesNotThrow(() => assertTfheQualification(passing()));
  assert.doesNotThrow(() => assertTfheQualification({
    ...passing(), browser: { nodeVerifiedAndDecrypted: true },
  }, { browserRequired: true }));
});

test('rejects missing or skipped Node success', () => {
  for (const runs of [undefined, 0, -1, 1.5, NaN]) {
    assert.throws(() => assertTfheQualification({ ...passing(), runs }), /completed Node round|non-finite/);
  }
  for (const verdict of [undefined, false, 'true']) {
    assert.throws(() => assertTfheQualification({
      ...passing(), nodeVerifiedAndDecrypted: verdict,
    }), /Node verification and decryption/);
  }
});

test('each required check must be present and exactly true', () => {
  for (const name of Object.keys(passing().negative)) {
    for (const verdict of [undefined, false, 'true']) {
      const result = passing();
      result.negative[name] = verdict;
      assert.throws(() => assertTfheQualification(result), /required check did not pass/);
    }
  }
  assert.throws(() => assertTfheQualification({ ...passing(), negative: undefined }), /required check/);
  assert.throws(() => assertTfheQualification({
    ...passing(), negative: { ...passing().negative, addedRegression: false },
  }), /addedRegression/);
});

test('a requested browser cannot be absent or report a failed/omitted verdict', () => {
  for (const browser of [undefined, {}, { nodeVerifiedAndDecrypted: false }, { nodeVerifiedAndDecrypted: 'true' }]) {
    assert.throws(() => assertTfheQualification({ ...passing(), browser }, { browserRequired: true }), /browser verification/);
  }
  assert.throws(() => assertTfheQualification({
    ...passing(), browser: { nodeVerifiedAndDecrypted: false },
  }), /browser verification/);
});

test('failed browser result exits nonzero at the same final acceptance boundary used by the runner', () => {
  const moduleUrl = new URL('./tfhe-result.mjs', import.meta.url).href;
  const script = `import { assertTfheQualification } from ${JSON.stringify(moduleUrl)};
assertTfheQualification(JSON.parse(process.argv[1]), { browserRequired: true });`;
  const failed = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({
    ...passing(), browser: { nodeVerifiedAndDecrypted: false },
  })], { encoding: 'utf8', timeout: 5000 });
  assert.equal(failed.error, undefined);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /TFHE browser verification and decryption did not pass/);

  const passed = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({
    ...passing(), browser: { nodeVerifiedAndDecrypted: true },
  })], { encoding: 'utf8', timeout: 5000 });
  assert.equal(passed.error, undefined);
  assert.equal(passed.status, 0);
});

import {
  RECEIPT_SCHEMA_V2,
  buildEmptyReceiptV2,
  canonicalJson,
  sealReceipt,
  verifyReceiptIntegrity,
} from './tfhe-schema.mjs';
import { PINNED_WASM, QualificationError, captureProvenance } from './tfhe-provenance.mjs';
import { classifyU64Value, deriveTestId, deriveU64 } from './tfhe-prng.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function makeValidV2({ runs = 2, browsers = {} } = {}) {
  const provenance = captureProvenance({ repoRoot: REPO_ROOT, verifyWasm: true });
  const r = buildEmptyReceiptV2({
    runId: 'run-test-001',
    seed: '0123456789abcdef0123456789abcdef',
    crsBits: 64,
    targetRuns: runs,
    concurrency: 1,
    provenance,
  });
  r.status = 'passed';
  r.exitCode = 0;
  r.completedAt = '2026-12-08T18:00:00.000Z';
  r.setup = {
    status: 'passed',
    wasmInitMs: 25,
    localKeygenMs: 8,
    localServerKeyMs: 1200,
    crsSource: 'generated',
    crsLoadOrGenerateMs: 4000,
    crsSha256: 'a'.repeat(64),
    sizes: { publicKey: 33018, crs: 3428584, provenList: 18794 },
  };
  r.node.status = 'passed';
  r.node.verifiedAndDecrypted = true;
  r.node.completedRounds = runs;
  r.node.rssPeakMB = 350;
  for (let i = 0; i < runs; i += 1) {
    const val = deriveU64(r.parameters.seed, i);
    r.node.rounds.push({
      roundIndex: i,
      testId: deriveTestId('node-round', r.parameters.seed, i),
      status: 'passed',
      valueBitsClass: classifyU64Value(val),
      encryptProveMs: 1000 + i,
      verifyExpandDecryptMs: 2000 + i,
      provenListBytes: 18794,
      workerId: 0,
      error: null,
    });
  }
  r.negative.status = 'passed';
  for (const name of ['wrongUser', 'wrongContract', 'wrongChain', 'tamperedProof', 'truncated', 'paddedProof', 'wrongPublicKey']) {
    r.negative.checks[name] = {
      testId: `neg-${name}-${'0'.repeat(8)}`,
      status: 'passed',
      expectedRefusal: true,
      refused: true,
      durationMs: 12,
      diagnostic: null,
    };
  }
  r.negative.checks.kindIsUint64 = {
    testId: `neg-kindIsUint64-${'0'.repeat(8)}`,
    status: 'passed',
    expectedRefusal: false,
    refused: false,
    durationMs: 1,
    diagnostic: null,
  };
  r.browsers = browsers;
  return sealReceipt(r);
}

test('v2 receipt canonicalization, integrity sealing, and strict validation pass on complete valid receipt', () => {
  const valid = makeValidV2({
    runs: 2,
    browsers: {
      chromium: {
        requested: true,
        status: 'passed',
        browserVersion: '158.0.8127.36',
        userAgent: 'HeadlessChrome/158.0.0.0',
        crossOriginIsolated: false,
        wasmVerified: true,
        wasmSha256: PINNED_WASM.sha256,
        wasmFetchVerifyInitMs: 60,
        encryptProveU64Ms: 7500,
        provenListBytes: 18794,
        nodeVerifiedAndDecrypted: true,
        nodeTamperedBrowserProofRefused: true,
        browserNegativeTruncatedRefused: true,
        jsHeapUsedMB: 3.5,
        egressLoopbackOnly: true,
        egressBlockedCount: 0,
        egressOrigins: ['http://127.0.0.1:<ephemeral>'],
        servedPaths: ['/', '/tfhe.js', '/tfhe_bg.wasm'],
        reason: null,
      },
    },
  });
  assert.equal(valid.schema, RECEIPT_SCHEMA_V2);
  assert.doesNotThrow(() => verifyReceiptIntegrity(valid));
  assert.doesNotThrow(() => assertTfheQualification(valid, { requireV2: true, requiredBrowsers: ['chromium'], allowDirty: true }));
  assert.equal(canonicalJson({ b: 2, a: 1 }), '{"a":1,"b":2}');
});

test('v2 validator rejects tampered digest, duplicate round/testId, wrong counts, and contradictory states', () => {
  const tampered = makeValidV2();
  tampered.node.rssPeakMB = 999;
  assert.throws(() => verifyReceiptIntegrity(tampered), /RECEIPT_INTEGRITY_MISMATCH|integrity/i);
  assert.throws(() => assertTfheQualification(tampered, { requireV2: true, allowDirty: true }), /integrity/i);

  const dupRound = makeValidV2({ runs: 2 });
  dupRound.node.rounds[1].roundIndex = 0;
  const sealedDup = sealReceipt(dupRound);
  assert.throws(() => assertTfheQualification(sealedDup, { requireV2: true, allowDirty: true }), /duplicate roundIndex/i);

  const dupTestId = makeValidV2({ runs: 2 });
  dupTestId.node.rounds[1].testId = dupTestId.node.rounds[0].testId;
  assert.throws(() => assertTfheQualification(sealReceipt(dupTestId), { requireV2: true, allowDirty: true }), /duplicate testId|deterministic testId/i);

  const interruptedRound = makeValidV2({ runs: 2 });
  interruptedRound.node.rounds[1].status = 'interrupted';
  assert.throws(() => assertTfheQualification(sealReceipt(interruptedRound), { requireV2: true, allowDirty: true }), /round/i);

  const skippedNeg = makeValidV2({ runs: 2 });
  skippedNeg.negative.checks.wrongChain.status = 'skipped';
  assert.throws(() => assertTfheQualification(sealReceipt(skippedNeg), { requireV2: true, allowDirty: true }), /negative/i);

  const badExit = makeValidV2({ runs: 2 });
  badExit.exitCode = 1;
  assert.throws(() => assertTfheQualification(sealReceipt(badExit), { requireV2: true, allowDirty: true }), /exitCode/i);

  const failedBrowser = makeValidV2({
    runs: 1,
    browsers: {
      firefox: {
        requested: true,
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
        reason: 'not installed',
      },
    },
  });
  assert.throws(() => assertTfheQualification(failedBrowser, { requireV2: true, requiredBrowsers: ['firefox'], allowDirty: true }), /firefox|browser/i);
});

test('v2 validator rejects getter proxies and prototype-polluted inputs', () => {
  const base = makeValidV2();
  const getterObj = { ...base };
  Object.defineProperty(getterObj, 'status', {
    enumerable: true,
    get() {
      return 'passed';
    },
  });
  assert.throws(() => assertTfheQualification(getterObj, { requireV2: true, allowDirty: true }), /accessor|plain/i);
});

test('v2 validator requires paddedProof, rejects Proxy and non-enumerable smuggling, and enforces SDK dependency pins', () => {
  const missingPadded = makeValidV2();
  // Base helper has 7 legacy checks until updated or when paddedProof is removed
  delete missingPadded.negative.checks.paddedProof;
  assert.throws(
    () => assertTfheQualification(sealReceipt(missingPadded), { requireV2: true, allowDirty: true }),
    /paddedProof|MISSING_REQUIRED_CHECK/,
  );

  const base = makeValidV2();
  const proxied = new Proxy(base, {
    get(target, prop, recv) {
      return Reflect.get(target, prop, recv);
    },
  });
  assert.throws(() => assertTfheQualification(proxied, { requireV2: true, allowDirty: true }), /proxy|plain/i);

  const nonEnum = { ...base };
  Object.defineProperty(nonEnum, 'hiddenTrap', { enumerable: false, value: 'bad' });
  assert.throws(() => assertTfheQualification(nonEnum, { requireV2: true, allowDirty: true }), /non-enumerable|plain/i);

  const swappedDep = makeValidV2();
  swappedDep.provenance.dependencies['@fhevm/sdk'] = {
    version: '0.13.2',
    integrity: 'sha512-tampered',
    packageJsonSha256: swappedDep.provenance.dependencies['@fhevm/sdk'].packageJsonSha256,
  };
  assert.throws(
    () => assertTfheQualification(sealReceipt(swappedDep), { requireV2: true, allowDirty: true }),
    /dependency|DEPENDENCY_MISMATCH/i,
  );
});

test('v2 validator enforces negative polarities, deterministic testId/valueBitsClass, browser negative booleans, timestamps, and integrity keys (H-1/H-2/H-6)', () => {
  // H-1: inverted kindIsUint64 polarity or missing refusal on refusal check rejected
  const wrongPolarity = makeValidV2();
  wrongPolarity.negative.checks.kindIsUint64.expectedRefusal = true;
  wrongPolarity.negative.checks.kindIsUint64.refused = true;
  assert.throws(
    () => assertTfheQualification(sealReceipt(wrongPolarity), { requireV2: true, allowDirty: true }),
    /kindIsUint64|polarity|expectedRefusal/i,
  );

  const wrongTestId = makeValidV2();
  wrongTestId.node.rounds[0].testId = 'forged-test-id';
  assert.throws(
    () => assertTfheQualification(sealReceipt(wrongTestId), { requireV2: true, allowDirty: true }),
    /deterministic testId/i,
  );

  const wrongClass = makeValidV2();
  wrongClass.node.rounds[0].valueBitsClass = 'boundary-0';
  assert.throws(
    () => assertTfheQualification(sealReceipt(wrongClass), { requireV2: true, allowDirty: true }),
    /valueBitsClass/i,
  );

  // H-2: unrequested browser with passed status & partial browser negative checks rejected
  const baseBrowser = {
    requested: true,
    status: 'passed',
    browserVersion: '158.0.8127.36',
    userAgent: 'HeadlessChrome/158.0.0.0',
    crossOriginIsolated: false,
    wasmVerified: true,
    wasmSha256: PINNED_WASM.sha256,
    wasmFetchVerifyInitMs: 60,
    encryptProveU64Ms: 7500,
    provenListBytes: 18794,
    nodeVerifiedAndDecrypted: true,
    nodeTamperedBrowserProofRefused: true,
    browserNegativeTruncatedRefused: true,
    jsHeapUsedMB: 3.5,
    egressLoopbackOnly: true,
    egressBlockedCount: 0,
    egressOrigins: ['http://127.0.0.1:<ephemeral>'],
    servedPaths: ['/', '/tfhe.js', '/tfhe_bg.wasm'],
    reason: null,
  };
  const unreqPassed = makeValidV2({ runs: 1, browsers: { chromium: { ...baseBrowser, requested: false } } });
  assert.throws(
    () => assertTfheQualification(unreqPassed, { requireV2: true, allowDirty: true }),
    /unrequested/i,
  );

  const missingBrowserNeg = makeValidV2({
    runs: 1,
    browsers: { chromium: { ...baseBrowser, nodeTamperedBrowserProofRefused: false } },
  });
  assert.throws(
    () => assertTfheQualification(missingBrowserNeg, { requireV2: true, requiredBrowsers: ['chromium'], allowDirty: true }),
    /tamper or truncation/i,
  );
  const missingTruncatedNeg = makeValidV2({
    runs: 1,
    browsers: { chromium: { ...baseBrowser, browserNegativeTruncatedRefused: false } },
  });
  assert.throws(
    () => assertTfheQualification(missingTruncatedNeg, { requireV2: true, requiredBrowsers: ['chromium'], allowDirty: true }),
    /tamper or truncation/i,
  );

  // H-6: extra keys on integrity envelope and array extra property smuggling rejected
  const extraIntegrity = makeValidV2();
  extraIntegrity.integrity.smuggled = 'x';
  assert.throws(() => verifyReceiptIntegrity(extraIntegrity), QualificationError);

  const extraArrayProp = makeValidV2();
  extraArrayProp.node.rounds.smuggled = 'x';
  assert.throws(
    () => assertTfheQualification(extraArrayProp, { requireV2: true, allowDirty: true }),
    /non-index array property/i,
  );

  const badTimestamp = makeValidV2();
  badTimestamp.completedAt = 'not-an-iso-timestamp';
  assert.throws(
    () => assertTfheQualification(sealReceipt(badTimestamp), { requireV2: true, allowDirty: true }),
    /completedAt|ISO/i,
  );
});
