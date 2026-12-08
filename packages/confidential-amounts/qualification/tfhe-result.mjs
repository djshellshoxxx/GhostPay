// Acceptance policy for the local representative TFHE workload only, not live protocol qualification.
import { assertSanitizedReceipt } from './tfhe-diagnostics.mjs';
import { PINNED_WASM, QualificationError, compareProvenance } from './tfhe-provenance.mjs';
import {
  BROWSER_STATUSES,
  EXEC_STATUSES,
  OVERALL_STATUSES,
  RECEIPT_SCHEMA_V2,
  REQUIRED_NEGATIVE_CHECKS,
  REQUIRED_NEGATIVE_CHECKS_V2,
  assertPlainData,
  verifyReceiptIntegrity,
} from './tfhe-schema.mjs';

const LOOPBACK_ORIGIN_RE = /^http:\/\/127\.0\.0\.1:(?:<ephemeral>|\d+)$/;

function hasOwn(obj, key) {
  return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}

function ownVal(obj, key) {
  if (!hasOwn(obj, key)) return undefined;
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || !('value' in desc)) {
    throw new QualificationError('MALFORMED_RECEIPT', `accessor property disallowed for ${key}`);
  }
  return desc.value;
}

export function assertTfheReceiptV2(
  receipt,
  { expectedProvenance = undefined, requiredBrowsers = [], allowDirty = false, requireClean = false } = {},
) {
  assertPlainData(receipt);
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    throw new QualificationError('MALFORMED_RECEIPT', 'TFHE receipt must be a plain object');
  }
  if (receipt.schema !== RECEIPT_SCHEMA_V2) {
    throw new QualificationError('SCHEMA_UNSUPPORTED', `unsupported TFHE receipt schema: ${String(receipt.schema)}`);
  }
  verifyReceiptIntegrity(receipt);
  assertSanitizedReceipt(receipt);

  if (!OVERALL_STATUSES.includes(receipt.status)) {
    throw new QualificationError('MALFORMED_RECEIPT', `invalid overall receipt status: ${String(receipt.status)}`);
  }
  compareProvenance(receipt.provenance, expectedProvenance, { allowDirty, requireClean });

  if (receipt.status !== 'passed') {
    throw new QualificationError('QUALIFICATION_FAILED', `TFHE qualification did not pass (status=${receipt.status})`);
  }
  if (receipt.exitCode !== 0) {
    throw new QualificationError('CONTRADICTORY_RECEIPT', `passing receipt cannot have non-zero exitCode (${String(receipt.exitCode)})`);
  }
  if (typeof receipt.completedAt !== 'string' || receipt.completedAt.length === 0) {
    throw new QualificationError('MALFORMED_RECEIPT', 'passing receipt requires completedAt timestamp');
  }

  // Parameters
  const params = receipt.parameters;
  if (!params || typeof params !== 'object') {
    throw new QualificationError('MALFORMED_RECEIPT', 'receipt missing parameters');
  }
  if (!Number.isSafeInteger(params.targetRuns) || params.targetRuns < 1) {
    throw new QualificationError('MALFORMED_RECEIPT', 'targetRuns must be a positive integer');
  }
  if (!Number.isSafeInteger(params.crsBits) || params.crsBits < 1) {
    throw new QualificationError('MALFORMED_RECEIPT', 'crsBits must be a positive integer');
  }
  if (typeof params.seed !== 'string' || !/^[0-9a-f]{16,64}$/.test(params.seed)) {
    throw new QualificationError('MALFORMED_RECEIPT', 'receipt missing deterministic hex seed');
  }

  // Setup
  const setup = receipt.setup;
  if (!setup || setup.status !== 'passed' || !/^[0-9a-f]{64}$/.test(String(setup.crsSha256 ?? ''))) {
    throw new QualificationError('QUALIFICATION_FAILED', 'TFHE setup step did not pass with verified CRS digest');
  }

  // Node rounds & deduplication
  const node = receipt.node;
  if (!node || typeof node !== 'object') {
    throw new QualificationError('MALFORMED_RECEIPT', 'receipt missing node section');
  }
  if (node.status !== 'passed' || node.verifiedAndDecrypted !== true) {
    throw new QualificationError('QUALIFICATION_FAILED', 'TFHE Node verification and decryption did not pass');
  }
  if (node.failedRounds !== 0 || node.skippedRounds !== 0 || node.interruptedRounds !== 0) {
    throw new QualificationError('CONTRADICTORY_RECEIPT', 'passing Node section cannot report failed/skipped/interrupted rounds');
  }
  if (!Array.isArray(node.rounds) || node.completedRounds !== params.targetRuns || node.rounds.length !== params.targetRuns) {
    throw new QualificationError(
      'INCOMPLETE_ROUNDS',
      `completed rounds mismatch: completed=${node.completedRounds}, recorded=${Array.isArray(node.rounds) ? node.rounds.length : 'invalid'}, target=${params.targetRuns}`,
    );
  }

  const seenIndices = new Set();
  const seenTestIds = new Set();
  for (const round of node.rounds) {
    if (!round || typeof round !== 'object') {
      throw new QualificationError('MALFORMED_RECEIPT', 'malformed round entry');
    }
    if (!EXEC_STATUSES.includes(round.status) || round.status !== 'passed') {
      throw new QualificationError('QUALIFICATION_FAILED', `Node round ${round.roundIndex} did not pass (status=${round.status})`);
    }
    if (!Number.isSafeInteger(round.roundIndex) || round.roundIndex < 0 || round.roundIndex >= params.targetRuns) {
      throw new QualificationError('MALFORMED_RECEIPT', `roundIndex out of range: ${round.roundIndex}`);
    }
    if (seenIndices.has(round.roundIndex)) {
      throw new QualificationError('DUPLICATE_RESULT', `duplicate roundIndex ${round.roundIndex}`);
    }
    seenIndices.add(round.roundIndex);
    if (typeof round.testId !== 'string' || round.testId.length === 0) {
      throw new QualificationError('MALFORMED_RECEIPT', `missing testId on round ${round.roundIndex}`);
    }
    if (seenTestIds.has(round.testId)) {
      throw new QualificationError('DUPLICATE_RESULT', `duplicate testId ${round.testId}`);
    }
    seenTestIds.add(round.testId);
    if (
      typeof round.encryptProveMs !== 'number' ||
      round.encryptProveMs < 0 ||
      typeof round.verifyExpandDecryptMs !== 'number' ||
      round.verifyExpandDecryptMs < 0 ||
      round.error !== null
    ) {
      throw new QualificationError('CONTRADICTORY_RECEIPT', `round ${round.roundIndex} has invalid timings or non-null error`);
    }
  }

  // Negative checks
  const neg = receipt.negative;
  if (!neg || neg.status !== 'passed' || !neg.checks || typeof neg.checks !== 'object' || Array.isArray(neg.checks)) {
    throw new QualificationError('QUALIFICATION_FAILED', 'TFHE negative checks section did not pass');
  }
  for (const name of REQUIRED_NEGATIVE_CHECKS_V2) {
    if (!hasOwn(neg.checks, name)) {
      throw new QualificationError('MISSING_REQUIRED_CHECK', `TFHE required check missing: ${name}`);
    }
  }
  for (const [name, check] of Object.entries(neg.checks)) {
    if (!check || typeof check !== 'object') {
      throw new QualificationError('MALFORMED_RECEIPT', `malformed negative check: ${name}`);
    }
    if (!EXEC_STATUSES.includes(check.status) || check.status !== 'passed') {
      throw new QualificationError('QUALIFICATION_FAILED', `TFHE negative check did not pass: ${name} (${check.status})`);
    }
    if (typeof check.expectedRefusal !== 'boolean' || typeof check.refused !== 'boolean' || check.refused !== check.expectedRefusal) {
      throw new QualificationError('CONTRADICTORY_RECEIPT', `negative check ${name} outcome (${check.refused}) disagrees with expected (${check.expectedRefusal})`);
    }
    if (typeof check.testId !== 'string' || check.testId.length === 0) {
      throw new QualificationError('MALFORMED_RECEIPT', `missing testId on negative check ${name}`);
    }
    if (seenTestIds.has(check.testId)) {
      throw new QualificationError('DUPLICATE_RESULT', `duplicate testId ${check.testId}`);
    }
    seenTestIds.add(check.testId);
  }

  // Browsers
  const browsers = receipt.browsers ?? {};
  if (typeof browsers !== 'object' || Array.isArray(browsers)) {
    throw new QualificationError('MALFORMED_RECEIPT', 'browsers field must be a map');
  }
  const requiredSet = new Set(requiredBrowsers);
  for (const reqBrowser of requiredSet) {
    if (!hasOwn(browsers, reqBrowser)) {
      throw new QualificationError('BROWSER_UNQUALIFIED', `required browser missing from receipt: ${reqBrowser}`);
    }
  }
  for (const [name, b] of Object.entries(browsers)) {
    if (!b || typeof b !== 'object' || !BROWSER_STATUSES.includes(b.status)) {
      throw new QualificationError('MALFORMED_RECEIPT', `invalid browser entry for ${name}`);
    }
    const mustPass = b.requested === true || requiredSet.has(name);
    if (mustPass) {
      if (b.status !== 'passed') {
        throw new QualificationError('BROWSER_UNQUALIFIED', `browser ${name} qualification did not pass (status=${b.status})`);
      }
      if (b.wasmVerified !== true || b.wasmSha256 !== PINNED_WASM.sha256) {
        throw new QualificationError('WASM_HASH_MISMATCH', `browser ${name} did not verify pinned TFHE WASM`);
      }
      if (b.nodeVerifiedAndDecrypted !== true) {
        throw new QualificationError('BROWSER_UNQUALIFIED', `browser ${name} Node verification and decryption did not pass`);
      }
      if (b.egressLoopbackOnly !== true || b.egressBlockedCount !== 0) {
        throw new QualificationError('EGRESS_VIOLATION', `browser ${name} had non-loopback or blocked network activity`);
      }
      if (!Array.isArray(b.egressOrigins) || b.egressOrigins.length === 0 || !b.egressOrigins.every((o) => LOOPBACK_ORIGIN_RE.test(String(o)))) {
        throw new QualificationError('EGRESS_VIOLATION', `browser ${name} egressOrigins invalid or empty`);
      }
    } else if (b.status === 'failed' || b.status === 'interrupted') {
      throw new QualificationError('QUALIFICATION_FAILED', `browser ${name} recorded failure/interruption (${b.status})`);
    }
  }
}

export function assertTfheQualification(result, { browserRequired = false, requireV2 = false, ...v2Options } = {}) {
  if (result?.schema === RECEIPT_SCHEMA_V2 || requireV2) {
    const requiredBrowsers = v2Options.requiredBrowsers ?? (browserRequired ? ['chromium'] : []);
    return assertTfheReceiptV2(result, { ...v2Options, requiredBrowsers });
  }

  // Legacy v1 receipt validation (kept strictly hardened for existing callers/tests).
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('TFHE qualification result must be an object');
  }
  const status = ownVal(result, 'status');
  if (status !== undefined && status !== 'passed') {
    throw new Error(`TFHE qualification did not pass: status=${String(status)}`);
  }
  const runs = ownVal(result, 'runs');
  if (!Number.isSafeInteger(runs) || runs < 1) {
    throw new Error('TFHE qualification requires at least one completed Node round');
  }
  assertPlainData(result);
  if (ownVal(result, 'nodeVerifiedAndDecrypted') !== true) {
    throw new Error('TFHE Node verification and decryption did not pass');
  }
  const wasm = ownVal(result, 'wasm');
  if (wasm !== undefined) {
    if (!wasm || ownVal(wasm, 'size') !== PINNED_WASM.size || ownVal(wasm, 'sha256') !== PINNED_WASM.sha256) {
      throw new Error('TFHE WASM metadata mismatch');
    }
  }
  const timings = ownVal(result, 'timingsMs');
  if (timings !== undefined) {
    const enc = ownVal(timings, 'encryptProveU64');
    const ver = ownVal(timings, 'verifyExpandDecrypt');
    if (enc !== undefined && (!Array.isArray(enc) || enc.length !== runs)) {
      throw new Error('TFHE encryptProveU64 count does not match completed runs');
    }
    if (ver !== undefined && (!Array.isArray(ver) || ver.length !== runs)) {
      throw new Error('TFHE verifyExpandDecrypt count does not match completed runs');
    }
  }
  const negative = ownVal(result, 'negative');
  for (const name of REQUIRED_NEGATIVE_CHECKS) {
    if (ownVal(negative, name) !== true) {
      throw new Error(`TFHE required check did not pass: ${name}`);
    }
  }
  for (const [name, passed] of Object.entries(negative)) {
    if (passed !== true) throw new Error(`TFHE check did not pass: ${name}`);
  }
  const browser = ownVal(result, 'browser');
  if (browserRequired || browser !== undefined) {
    if (!browser || ownVal(browser, 'nodeVerifiedAndDecrypted') !== true) {
      throw new Error('TFHE browser verification and decryption did not pass');
    }
    const egress = ownVal(browser, 'egressOrigins');
    if (egress !== undefined) {
      if (!Array.isArray(egress) || egress.length === 0 || !egress.every((o) => LOOPBACK_ORIGIN_RE.test(String(o)))) {
        throw new Error('TFHE browser egressOrigins must be loopback-only');
      }
    }
  }
}
