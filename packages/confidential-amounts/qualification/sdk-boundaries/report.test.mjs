import assert from 'node:assert/strict';
import test from 'node:test';
import { sealReceipt } from '../tfhe-schema.mjs';
import { PINNED_SDK_EXPECTATIONS, PINNED_WASM } from '../tfhe-provenance.mjs';
import { runAttestedBoundaryChecks } from './attested.mjs';
import { runSignatureBoundaryChecks } from './signatures.mjs';
import { SCHEMA, formatBoundaryMarkdown, summarizeBoundaries, verifyBoundaryReport } from './report.mjs';

function bindingFixture() {
  const h = 'a'.repeat(64);
  const sources = ['src/backends/zama-sdk.ts', 'src/backends/zama.ts', 'dist/backends/zama-sdk.js', 'dist/backends/zama.js',
    'qualification/sdk-boundaries/raw.mjs', 'qualification/sdk-boundaries/attested.mjs',
    'qualification/sdk-boundaries/signatures.mjs', 'qualification/sdk-boundaries/report.mjs', 'qualification/sdk-boundaries/run.mjs'];
  const upstream = ['core/coprocessor/InputProof-p.ts', 'core/coprocessor/ZkProof-p.ts', 'core/coprocessor/verifyInputProof.ts',
    '_esm/core/coprocessor/InputProof-p.js', '_esm/core/coprocessor/ZkProof-p.js', '_esm/core/coprocessor/verifyInputProof.js',
    '_esm/core/modules/encrypt/module/api-p.js', '_esm/core/modules/encrypt/module/init-p.js'];
  return {
    provenance: { gitCommit: 'b'.repeat(40), gitDirty: false, lockfileSha256: h,
      dependencies: structuredClone(PINNED_SDK_EXPECTATIONS), wasm: { ...PINNED_WASM, verified: true },
      runnerFiles: { 'packages/confidential-amounts/qualification/tfhe-provenance.mjs': h } },
    compiler: { version: '5.9.3', packageJsonSha256: h, lockIntegrity: `sha512-${'A'.repeat(86)}==` },
    executedFileSha256: Object.fromEntries(sources.map((p) => [`packages/confidential-amounts/${p}`, h])),
    upstreamFileSha256: Object.fromEntries(upstream.map((p) => [p, h])),
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
  };
}

// Synthetic raw observations exercise the reporting logic, not TFHE cryptography.
function rawFixture() {
  return {
    canonicalControl: { id: 'canonical-u64-max', proofBytes: 18794, strictAccepted: true, sdkParserAccepted: true, verifiedAndDecrypted: true },
    cases: ['suffix-zero-1', 'suffix-nonzero-1', 'suffix-zero-16', 'suffix-nonzero-16',
      'suffix-nonzero-4096', 'concatenated-proofs', 'truncated-tail-1', 'prefixed-byte'].map((id, i) => ({
      id, expectedStrictAcceptance: false, strictAccepted: false, expectedSdkParserAcceptance: false, sdkParserAccepted: i < 6,
      rawDeserializerAccepted: i < 6, rawReserializesToCanonical: i < 6 ? true : null,
      handleEqualsCanonical: i < 6 ? false : null,
      rawVerifiedAndDecrypted: i === 0 || i === 5 ? true : null,
    })),
    semanticControls: ['wrong-contract', 'wrong-user', 'wrong-chain'].map((id) => ({ id, canonicalityAccepted: true, verificationRefused: true })),
  };
}

async function observed() {
  return { raw: rawFixture(), attested: await runAttestedBoundaryChecks(), signatures: await runSignatureBoundaryChecks() };
}

test('report distinguishes strict containment and authentic local signatures from observed parser/adapter gaps', async () => {
  const data = await observed();
  const summary = summarizeBoundaries(data);
  assert.equal(summary.status, 'blocked');
  assert.equal(summary.rawContainment, 'passed');
  assert.equal(summary.localAttestationSignatures, 'passed');
  assert.equal(summary.rawSdkCanonicality, 'blocked');
  assert.equal(summary.ghostpayAdapterOutput, 'blocked');
  assert.equal(summary.evidenceComplete, true);
  assert.equal(summary.rawSdkAcceptedNoncanonical, 6);
  assert.equal(summary.adapterMalformedAccepted, data.attested.cases.filter((r) => r.actualAccepted).length);
});

test('empty, missing, duplicated and renamed evidence cannot qualify', async () => {
  const base = await observed();
  for (const mutate of [
    (d) => { d.raw.cases = []; },
    (d) => { d.raw.cases.pop(); },
    (d) => { d.raw.cases[1] = d.raw.cases[0]; },
    (d) => { d.raw.canonicalControl.verifiedAndDecrypted = false; },
    (d) => { delete d.raw.cases[0].sdkParserAccepted; },
    (d) => { d.attested.cases.pop(); },
    (d) => { d.attested.cases[0].id = 'unexecuted-case'; },
    (d) => { d.attested.cases[0] = d.attested.cases[1]; },
    (d) => { d.attested.controls[0].passed = false; },
    (d) => { d.signatures.cases = []; },
    (d) => { d.signatures.cases[1] = d.signatures.cases[0]; },
  ]) {
    const data = structuredClone(base);
    mutate(data);
    assert.equal(summarizeBoundaries(data).status, 'blocked');
  }
  assert.equal(summarizeBoundaries({}).status, 'blocked');
});

test('claimed passed statuses never override malformed acceptance or failed cleanup', async () => {
  const data = await observed();
  data.raw.status = data.attested.status = data.signatures.status = 'passed';
  for (const row of data.attested.cases) row.passed = true;
  assert.equal(summarizeBoundaries(data).status, 'blocked');
  // A hypothetical repaired result is a reporting unit-test fixture only.
  for (const row of data.raw.cases) {
    row.sdkParserAccepted = false;
    row.handleEqualsCanonical = null;
  }
  for (const row of data.attested.cases) {
    row.actualAccepted = false;
    row.fixedError = true;
  }
  assert.equal(summarizeBoundaries(data).status, 'passed');
  data.attested.cases[0].closes = 0;
  assert.equal(summarizeBoundaries(data).status, 'blocked');
});

test('sealed blocked receipts verify, while tampering and resealed false-pass claims fail', async () => {
  const data = await observed();
  const summary = summarizeBoundaries(data);
  const report = sealReceipt({ schema: SCHEMA, status: summary.status, summary, ...data,
    ...bindingFixture(),
    settlement: 'disabled', network: { sdkHttpFetchAttempts: 0, liveServicesExercised: false } });
  assert.equal(verifyBoundaryReport(report).status, 'blocked');
  const tampered = structuredClone(report);
  tampered.status = 'passed';
  assert.throws(() => verifyBoundaryReport(tampered), { code: 'RECEIPT_INTEGRITY_MISMATCH' });
  assert.throws(() => verifyBoundaryReport(sealReceipt(tampered)), /contradictory/);
  const traffic = { ...report, network: { sdkHttpFetchAttempts: 1, liveServicesExercised: false } };
  assert.throws(() => verifyBoundaryReport(sealReceipt(traffic)), /local-only/);
  const partial = structuredClone(report);
  partial.raw.cases.pop();
  partial.summary = summarizeBoundaries(partial);
  assert.throws(() => verifyBoundaryReport(sealReceipt(partial)), /incomplete/);
});

test('resealed contradictory raw observations cannot support claims of verification or handle divergence', async () => {
  const data = await observed();
  const summary = summarizeBoundaries(data);
  const report = { schema: SCHEMA, status: summary.status, summary, ...data, ...bindingFixture(),
    settlement: 'disabled', network: { sdkHttpFetchAttempts: 0, liveServicesExercised: false } };
  for (const mutate of [
    (r) => { r.raw.cases[0].rawVerifiedAndDecrypted = false; },
    (r) => { delete r.raw.cases[0].rawVerifiedAndDecrypted; },
    (r) => { r.raw.cases[0].rawReserializesToCanonical = false; },
    (r) => { r.raw.cases[0].handleEqualsCanonical = true; },
    (r) => { delete r.raw.cases[0].rawDeserializerAccepted; },
  ]) {
    const changed = structuredClone(report);
    mutate(changed);
    assert.throws(() => verifyBoundaryReport(sealReceipt(changed)));
  }
  const changed = structuredClone(report);
  changed.raw.cases[0].handleEqualsCanonical = true;
  changed.summary = summarizeBoundaries(changed);
  const sealed = sealReceipt(changed);
  assert.equal(verifyBoundaryReport(sealed).rawIdentityDivergenceCases, 5);
  assert.match(formatBoundaryMarkdown(sealed), /5 recorded mutations/);
});

test('source and executed artifact binding cannot be missing or malformed in a verified report', async () => {
  const data = await observed();
  const summary = summarizeBoundaries(data);
  const report = { schema: SCHEMA, status: summary.status, summary, ...data, ...bindingFixture(),
    settlement: 'disabled', network: { sdkHttpFetchAttempts: 0, liveServicesExercised: false } };
  for (const mutate of [
    (r) => { delete r.executedFileSha256; },
    (r) => { r.executedFileSha256 = {}; },
    (r) => { delete r.upstreamFileSha256; },
    (r) => { r.provenance.gitCommit = 'dummy'; },
    (r) => { delete r.provenance.gitDirty; },
    (r) => { r.provenance.gitDirty = true; },
    (r) => { r.provenance.lockfileSha256 = 'wrong'; },
    (r) => { delete r.compiler; },
    (r) => { r.provenance.dependencies['@fhevm/sdk'].version = '0.13.3'; },
    (r) => { r.executedFileSha256['packages/confidential-amounts/dist/backends/zama-sdk.js'] = 'wrong'; },
  ]) {
    const changed = structuredClone(report);
    mutate(changed);
    assert.throws(() => verifyBoundaryReport(sealReceipt(changed)));
  }
});
