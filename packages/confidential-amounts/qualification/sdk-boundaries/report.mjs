import { assertPlainData, canonicalJson, verifyReceiptIntegrity } from '../tfhe-schema.mjs';
import { compareProvenance } from '../tfhe-provenance.mjs';
import { hasCompleteSignatureEvidence, summarizeSignatureBoundary } from './signatures.mjs';

export const SCHEMA = 'ghostpay.p13.sdk-boundaries/v1';
const RAW_IDS = ['suffix-zero-1', 'suffix-nonzero-1', 'suffix-zero-16', 'suffix-nonzero-16',
  'suffix-nonzero-4096', 'concatenated-proofs', 'truncated-tail-1', 'prefixed-byte'];
const SEMANTIC_IDS = ['wrong-contract', 'wrong-user', 'wrong-chain'];
const ATTESTED_CONTROL_IDS = ['sdk-envelope-node', 'adapter-valid-node', 'sdk-envelope-web',
  'adapter-valid-web', 'sdk-envelope-cleartext', 'adapter-valid-cleartext',
  'adapter-valid-two-signatures', 'generic-parser-preserves-extra-data', 'sdk-rejection-fixed-error-and-request-options'];
const ATTESTED_NAMED_IDS = ['zero-returned-handles', 'extra-returned-handle', 'indexed-object-instead-of-array',
  'null-result', 'null-handles', 'null-handle', 'number-handle', 'short-handle', 'zero-handle',
  'wrong-handle-chain', 'wrong-handle-type', 'wrong-handle-version', 'wrong-handle-index', 'computed-handle',
  'missing-proof', 'non-string-proof', 'empty-proof', 'odd-hex-proof', 'non-hex-proof', 'zero-proof-handles',
  'extra-proof-handle-count', 'zero-proof-signatures', 'extra-proof-signature-count', 'mismatched-proof-handle',
  'missing-route-extra-data', 'wrong-route-extra-data', 'truncated-signature', 'trailing-zero', 'trailing-nonzero',
  'trailing-64-bytes'];
const ATTESTED_CASE_IDS = [...['node', 'web'].flatMap((runtime) => ATTESTED_NAMED_IDS.map((id) => `${runtime}:${id}`)),
  ...Array.from({ length: 128 }, (_, i) => `node:seeded-${String(i).padStart(3, '0')}`)];
const VERIFIED_MUTATION_IDS = ['suffix-zero-1', 'concatenated-proofs'];
const SOURCE_HASH_IDS = ['src/backends/zama-sdk.ts', 'src/backends/zama.ts', 'dist/backends/zama-sdk.js', 'dist/backends/zama.js',
  'qualification/sdk-boundaries/raw.mjs', 'qualification/sdk-boundaries/attested.mjs',
  'qualification/sdk-boundaries/signatures.mjs', 'qualification/sdk-boundaries/report.mjs', 'qualification/sdk-boundaries/run.mjs']
  .map((p) => `packages/confidential-amounts/${p}`);
const UPSTREAM_HASH_IDS = ['core/coprocessor/InputProof-p.ts', 'core/coprocessor/ZkProof-p.ts', 'core/coprocessor/verifyInputProof.ts',
  '_esm/core/coprocessor/InputProof-p.js', '_esm/core/coprocessor/ZkProof-p.js', '_esm/core/coprocessor/verifyInputProof.js',
  '_esm/core/modules/encrypt/module/api-p.js', '_esm/core/modules/encrypt/module/init-p.js'];
const SHA256 = /^[0-9a-f]{64}$/;

function exactIds(rows, ids, identify = (r) => r.id) {
  return Array.isArray(rows) && rows.length === ids.length
    && new Set(rows.map(identify)).size === ids.length && ids.every((id) => rows.some((r) => identify(r) === id));
}

/** Fail closed on incomplete evidence; derived verdicts never trust a stored status label. */
export function summarizeBoundaries({ raw, attested, signatures }) {
  const rawComplete = raw?.canonicalControl?.id === 'canonical-u64-max'
    && Number.isSafeInteger(raw.canonicalControl.proofBytes) && raw.canonicalControl.proofBytes > 0
    && raw.canonicalControl.strictAccepted === true && raw.canonicalControl.sdkParserAccepted === true
    && raw.canonicalControl.verifiedAndDecrypted === true
    && exactIds(raw.cases, RAW_IDS) && exactIds(raw.semanticControls, SEMANTIC_IDS)
    && raw.cases.every((r) => r.expectedStrictAcceptance === false && r.expectedSdkParserAcceptance === false
      && typeof r.strictAccepted === 'boolean' && typeof r.sdkParserAccepted === 'boolean'
      && typeof r.rawDeserializerAccepted === 'boolean'
      && (r.rawDeserializerAccepted ? typeof r.rawReserializesToCanonical === 'boolean' : r.rawReserializesToCanonical === null)
      && (r.sdkParserAccepted ? typeof r.handleEqualsCanonical === 'boolean' : r.handleEqualsCanonical === null)
      && (VERIFIED_MUTATION_IDS.includes(r.id) ? r.rawVerifiedAndDecrypted === true : r.rawVerifiedAndDecrypted === null));
  const rawContainment = rawComplete && raw.cases.every((r) => r.expectedStrictAcceptance === false && r.strictAccepted === false)
    && raw.semanticControls.every((r) => r.canonicalityAccepted === true && r.verificationRefused === true);
  const rawSdk = rawComplete && raw.cases.every((r) => r.expectedSdkParserAcceptance === false && r.sdkParserAccepted === false);
  const attestedComplete = exactIds(attested?.controls, ATTESTED_CONTROL_IDS)
    && exactIds(attested?.cases, ATTESTED_CASE_IDS, (r) => `${r.runtime}:${r.id}`)
    && attested.controls.every((r) => r.passed === true)
    && attested.cases.every((r) => r.expectedAccepted === false && r.oracle?.valid === false
      && typeof r.actualAccepted === 'boolean');
  const attestedOutput = attestedComplete && attested.cases.every((r) => r.actualAccepted === false
    && r.closes === 1 && r.encryptCalls === 1 && r.requestCorrect === true && r.fixedError === true && r.passed === true);
  const signaturesPassed = summarizeSignatureBoundary(signatures?.controls, signatures?.cases) === 'passed';
  const all = rawContainment && rawSdk && attestedOutput && signaturesPassed;
  return {
    status: all ? 'passed' : 'blocked',
    rawContainment: rawContainment ? 'passed' : 'blocked',
    rawSdkCanonicality: rawSdk ? 'passed' : 'blocked',
    localAttestationSignatures: signaturesPassed ? 'passed' : 'blocked',
    ghostpayAdapterOutput: attestedOutput ? 'passed' : 'blocked',
    evidenceComplete: Boolean(rawComplete && attestedComplete && hasCompleteSignatureEvidence(signatures?.controls, signatures?.cases)),
    rawSdkAcceptedNoncanonical: rawComplete ? raw.cases.filter((r) => r.sdkParserAccepted === true).length : null,
    rawStrictRejected: rawComplete ? raw.cases.filter((r) => r.strictAccepted === false).length : null,
    rawIdentityDivergenceCases: rawComplete ? raw.cases.filter((r) => r.rawReserializesToCanonical === true
      && r.handleEqualsCanonical === false).length : null,
    rawVerifiedMutationControls: rawComplete ? raw.cases.filter((r) => r.rawVerifiedAndDecrypted === true).length : null,
    adapterMalformedCases: attestedComplete ? attested.cases.length : null,
    adapterMalformedAccepted: attestedComplete ? attested.cases.filter((r) => r.actualAccepted === true).length : null,
    signatureControlsPassed: signatures?.controls?.filter((r) => r.passed === true).length ?? 0,
    signatureNegativesPassed: signatures?.cases?.filter((r) => r.passed === true).length ?? 0,
  };
}

export function verifyBoundaryReport(report) {
  assertPlainData(report);
  verifyReceiptIntegrity(report);
  if (report.schema !== SCHEMA) throw new Error('unexpected SDK boundary report schema');
  const p = report.provenance;
  const hashMap = (map, required) => map !== null && typeof map === 'object' && !Array.isArray(map)
    && required.every((path) => typeof map[path] === 'string' && SHA256.test(map[path]))
    && Object.values(map).every((hash) => typeof hash === 'string' && SHA256.test(hash));
  if (!p || !/^[0-9a-f]{40}$/.test(p.gitCommit) || p.gitDirty !== false || !SHA256.test(p.lockfileSha256)
    || !hashMap(p.runnerFiles, ['packages/confidential-amounts/qualification/tfhe-provenance.mjs'])
    || !hashMap(report.executedFileSha256, SOURCE_HASH_IDS) || !hashMap(report.upstreamFileSha256, UPSTREAM_HASH_IDS)
    || !report.compiler || !/^\d+\.\d+\.\d+$/.test(report.compiler.version) || !SHA256.test(report.compiler.packageJsonSha256)
    || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(report.compiler.lockIntegrity)) {
    throw new Error('missing or malformed SDK boundary source binding');
  }
  compareProvenance(p, undefined, { requireClean: true });
  const expected = summarizeBoundaries(report);
  if (!expected.evidenceComplete || canonicalJson(report.summary) !== canonicalJson(expected)
    || report.status !== expected.status) throw new Error('incomplete or contradictory SDK boundary evidence');
  if (report.settlement !== 'disabled' || report.network.sdkHttpFetchAttempts !== 0
    || report.network.liveServicesExercised !== false) throw new Error('invalid local-only qualification scope');
  return expected;
}

export function formatBoundaryMarkdown(report) {
  const s = verifyBoundaryReport(report);
  return `# P13 SDK boundary qualification\n\n`
    + `**Verdict: ${report.status.toUpperCase()}. Settlement remains disabled.**\n\n`
    + `Source commit: \`${report.provenance.gitCommit}\`; Node ${report.runtime.node}.\n\n`
    + `| Boundary | Result | Evidence |\n| --- | --- | --- |\n`
    + `| Strict raw-proof containment | ${s.rawContainment} | ${s.rawStrictRejected}/8 malformed raw inputs refused; canonical proof verified/decrypted |\n`
    + `| Actual SDK raw parser | ${s.rawSdkCanonicality} | ${s.rawSdkAcceptedNoncanonical}/8 noncanonical inputs accepted |\n`
    + `| Actual SDK local signature verification | ${s.localAttestationSignatures} | ${s.signatureControlsPassed}/3 positive controls; ${s.signatureNegativesPassed}/14 negatives |\n`
    + `| GhostPay adapter, injected SDK outputs | ${s.ghostpayAdapterOutput} | ${s.adapterMalformedAccepted}/${s.adapterMalformedCases} malformed outputs accepted |\n\n`
    + `${s.rawIdentityDivergenceCases} recorded mutations reserialized to the original canonical TFHE object while producing a different SDK handle. `
    + `${s.rawVerifiedMutationControls} required mutation controls (one-zero-byte suffix and concatenated proof), plus the original proof, verified and decrypted. `
    + `These are local encoding/identity observations, not proof forgery or live settlement acceptance.\n\n`
    + `The final attested inputProof is a different format with signed variable-length extraData. `
    + `The local signature boundary result is ${s.localAttestationSignatures}; its controls include changed extraData with the old signature and correctly signed extraData. `
    + `The ${s.adapterMalformedAccepted} accepted synthetic malformed responses measure output-shape checks at the tested adapter; higher-level composition is not represented as bypassed.\n\n`
    + `The receipt binds the lockfile, installed packages, actual SDK source/WASM, qualification files, and freshly built adapter files. `
    + `Its SHA-256 digest detects corruption; it is not an authenticated audit attestation.\n\n`
    + `No native browser, Tor, live relayer/coprocessor/KMS, network CRS, transaction or settlement was exercised. `
    + `No production source, dependency pin, manifest or activation flag was changed.\n`;
}
