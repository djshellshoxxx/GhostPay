// Versioned schema (v2), deterministic canonicalization, integrity sealing, and plain-data validation
// for P13 local TFHE qualification receipts.
import { createHash, timingSafeEqual } from 'node:crypto';
import { types as utilTypes } from 'node:util';
import { assertSanitizedReceipt } from './tfhe-diagnostics.mjs';
import { QualificationError } from './tfhe-provenance.mjs';

export const RECEIPT_SCHEMA_V2 = 'ghostpay.p13.tfhe-local-qualification/v2';

export const OVERALL_STATUSES = Object.freeze(['passed', 'failed', 'interrupted', 'incomplete']);
export const EXEC_STATUSES = Object.freeze(['passed', 'failed', 'skipped', 'interrupted', 'incomplete']);
export const BROWSER_STATUSES = Object.freeze([
  'passed',
  'failed',
  'skipped',
  'interrupted',
  'unavailable',
  'unqualified',
]);

export const REQUIRED_NEGATIVE_CHECKS = Object.freeze([
  'wrongUser',
  'wrongContract',
  'wrongChain',
  'tamperedProof',
  'truncated',
  'wrongPublicKey',
  'kindIsUint64',
]);

export const REQUIRED_NEGATIVE_CHECKS_V2 = Object.freeze([...REQUIRED_NEGATIVE_CHECKS, 'paddedProof']);
export const REQUIRED_NEGATIVE_EXPECTATIONS_V2 = Object.freeze({
  wrongUser: true,
  wrongContract: true,
  wrongChain: true,
  tamperedProof: true,
  truncated: true,
  paddedProof: true,
  wrongPublicKey: true,
  kindIsUint64: false,
});

export const DEFAULT_LOCAL_LIMITS = Object.freeze([
  'Uses a local disposable keypair and local compact PKE CRS (default 64-bit capacity), not Sepolia capacity 2048.',
  'Does not contact the Zama relayer, threshold KMS, or any JSON-RPC endpoint.',
  'Does not satisfy P13-07-A01 (approved network configuration) or P13-07-A05 (external audit); P13 settlement stays disabled.',
]);

/** Validates plain JSON-compatible data using own enumerable data descriptors only (no getters/proxies/cycles). */
export function assertPlainData(value, path = '$', depth = 0, seen = new Set()) {
  if (depth > 32) {
    throw new QualificationError('MALFORMED_RECEIPT', `object nesting exceeds limit at ${path}`);
  }
  if (value === null) return;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return;
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new QualificationError('MALFORMED_RECEIPT', `non-finite number at ${path}`);
    }
    return;
  }
  if (t !== 'object') {
    throw new QualificationError('MALFORMED_RECEIPT', `unsupported value type ${t} at ${path}`);
  }
  if (utilTypes.isProxy(value)) {
    throw new QualificationError('MALFORMED_RECEIPT', `proxy disallowed at ${path}`);
  }
  if (seen.has(value)) {
    throw new QualificationError('MALFORMED_RECEIPT', `cyclic reference at ${path}`);
  }
  seen.add(value);
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      throw new QualificationError('MALFORMED_RECEIPT', `non-plain array prototype at ${path}`);
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === 'symbol') {
        throw new QualificationError('MALFORMED_RECEIPT', `symbol property disallowed at ${path}`);
      }
      if (key === 'length') continue;
      const idx = Number(key);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= value.length || String(idx) !== key) {
        throw new QualificationError('MALFORMED_RECEIPT', `non-index array property disallowed at ${path}.${key}`);
      }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !desc.enumerable || !('value' in desc)) {
        throw new QualificationError('MALFORMED_RECEIPT', `non-enumerable or accessor array property disallowed at ${path}.${key}`);
      }
    }
    for (let i = 0; i < value.length; i += 1) {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (!desc || !('value' in desc)) {
        throw new QualificationError('MALFORMED_RECEIPT', `accessor or sparse array element at ${path}[${i}]`);
      }
      assertPlainData(desc.value, `${path}[${i}]`, depth + 1, seen);
    }
    seen.delete(value);
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new QualificationError('MALFORMED_RECEIPT', `non-plain object prototype at ${path}`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') {
      throw new QualificationError('MALFORMED_RECEIPT', `symbol key disallowed at ${path}`);
    }
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new QualificationError('MALFORMED_RECEIPT', `disallowed own key ${key} at ${path}`);
    }
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !('value' in desc)) {
      throw new QualificationError('MALFORMED_RECEIPT', `accessor property disallowed at ${path}.${key}`);
    }
    if (!desc.enumerable) {
      throw new QualificationError('MALFORMED_RECEIPT', `non-enumerable property disallowed at ${path}.${key}`);
    }
    if (desc.value === undefined) continue;
    assertPlainData(desc.value, `${path}.${key}`, depth + 1, seen);
  }
  seen.delete(value);
}

export function canonicalJson(value) {
  assertPlainData(value);
  const encode = (v) => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map((item) => encode(item)).join(',')}]`;
    const keys = Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${encode(v[k])}`).join(',')}}`;
  };
  return encode(value);
}

export function stripIntegrityForDigest(receipt) {
  assertPlainData(receipt);
  if (Array.isArray(receipt) || receipt === null || typeof receipt !== 'object') {
    throw new QualificationError('MALFORMED_RECEIPT', 'receipt root must be an object');
  }
  const clone = {};
  for (const k of Object.keys(receipt)) {
    if (k === 'integrity') continue;
    clone[k] = receipt[k];
  }
  return clone;
}

export function computeReceiptDigest(receipt) {
  const payload = stripIntegrityForDigest(receipt);
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

export function sealReceipt(receipt) {
  assertPlainData(receipt);
  assertSanitizedReceipt(receipt);
  const body = stripIntegrityForDigest(receipt);
  const digest = computeReceiptDigest(body);
  return {
    ...body,
    integrity: {
      algorithm: 'sha256',
      canonicalVersion: 1,
      digest,
    },
  };
}

export function verifyReceiptIntegrity(receipt) {
  assertPlainData(receipt);
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    throw new QualificationError('RECEIPT_INTEGRITY_MISMATCH', 'receipt must be an object');
  }
  const integ = receipt.integrity;
  if (
    !integ ||
    typeof integ !== 'object' ||
    Array.isArray(integ) ||
    Object.getPrototypeOf(integ) !== Object.prototype ||
    integ.algorithm !== 'sha256' ||
    integ.canonicalVersion !== 1 ||
    typeof integ.digest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(integ.digest)
  ) {
    throw new QualificationError('RECEIPT_INTEGRITY_MISMATCH', 'receipt integrity envelope missing or malformed');
  }
  const integKeys = Reflect.ownKeys(integ).sort();
  if (
    integKeys.length !== 3 ||
    integKeys[0] !== 'algorithm' ||
    integKeys[1] !== 'canonicalVersion' ||
    integKeys[2] !== 'digest'
  ) {
    throw new QualificationError('RECEIPT_INTEGRITY_MISMATCH', 'receipt integrity envelope contains unexpected keys');
  }
  const expectedHex = computeReceiptDigest(receipt);
  const actualBuf = Buffer.from(integ.digest, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new QualificationError('RECEIPT_INTEGRITY_MISMATCH', 'receipt SHA-256 integrity digest mismatch');
  }
}

export function buildEmptyReceiptV2({
  runId,
  seed,
  crsBits,
  targetRuns,
  concurrency,
  provenance,
  maxRssMB = null,
  durationLimitSeconds = null,
  resumedFromRunId = null,
  resumeCount = 0,
  startedAt = new Date().toISOString(),
}) {
  return {
    schema: RECEIPT_SCHEMA_V2,
    runId,
    status: 'incomplete',
    exitCode: null,
    kind: 'representative-bounded-real-crypto (local key, local CRS); NOT the approved network configuration',
    startedAt,
    completedAt: null,
    resumedFromRunId,
    resumeCount,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    parameters: {
      crsBits,
      targetRuns,
      concurrency,
      seed,
      maxRssMB,
      durationLimitSeconds,
    },
    provenance,
    setup: {
      status: 'incomplete',
      wasmInitMs: null,
      localKeygenMs: null,
      localServerKeyMs: null,
      crsSource: null,
      crsLoadOrGenerateMs: null,
      crsSha256: null,
      sizes: { publicKey: null, crs: null, provenList: null },
    },
    node: {
      status: 'incomplete',
      verifiedAndDecrypted: false,
      completedRounds: 0,
      failedRounds: 0,
      skippedRounds: 0,
      interruptedRounds: 0,
      rssPeakMB: null,
      rounds: [],
    },
    negative: {
      status: 'incomplete',
      checks: {},
    },
    browsers: {},
    limits: [...DEFAULT_LOCAL_LIMITS],
  };
}
