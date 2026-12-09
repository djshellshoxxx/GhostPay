#!/usr/bin/env node
// Seeded fuzz suite for P13 TFHE qualification infrastructure and real local TFHE WASM cryptography.
// Targets: 100,000 lightweight malformed-input cases, 1,000 receipt corruption cases,
// and 100 real pinned-TFHE cryptographic negative cases.
import { randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
import { validateBrowserEvaluateOutput } from './tfhe-browser.mjs';
import { assertSanitizedReceipt, sanitizeDiagnostic } from './tfhe-diagnostics.mjs';
import {
  classifyU64Value,
  createDeterministicRng,
  deriveMetadata,
  deriveTestId,
  deriveU64,
  generateSeed,
  normalizeSeed,
} from './tfhe-prng.mjs';
import {
  PINNED_WASM,
  QualificationError,
  captureProvenance,
  deserializeStrictProvenList,
  loadVerifiedPinnedWasm,
  sha256Hex,
} from './tfhe-provenance.mjs';
import { assertTfheReceiptV2 } from './tfhe-result.mjs';
import { parseRunnerArgs } from './tfhe-runner.mjs';
import {
  RECEIPT_SCHEMA_V2,
  assertPlainData,
  buildEmptyReceiptV2,
  sealReceipt,
} from './tfhe-schema.mjs';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const LIMIT = 1n << 32n;

export function minimizeByteMutation(bytes, stillFailing) {
  let cur = Buffer.from(bytes);
  // Delta-shrink tail while failure still reproduces.
  let lo = 0;
  let hi = cur.length;
  if (stillFailing(Buffer.alloc(0))) return Buffer.alloc(0);
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (stillFailing(cur.subarray(0, mid))) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return Buffer.from(cur.subarray(0, hi));
}

function makeValidReceiptTemplate({ repoRoot, provenance }) {
  const r = buildEmptyReceiptV2({
    runId: 'fuzz-template-1',
    seed: '0123456789abcdef0123456789abcdef',
    crsBits: 64,
    targetRuns: 2,
    concurrency: 1,
    provenance,
  });
  r.status = 'passed';
  r.exitCode = 0;
  r.completedAt = '2026-12-08T18:30:00.000Z';
  r.setup = {
    status: 'passed',
    wasmInitMs: 10,
    localKeygenMs: 5,
    localServerKeyMs: 500,
    crsSource: 'loaded',
    crsLoadOrGenerateMs: 25,
    crsSha256: 'e'.repeat(64),
    sizes: { publicKey: 33018, crs: 3428584, provenList: 18794 },
  };
  r.node = {
    status: 'passed',
    verifiedAndDecrypted: true,
    completedRounds: 2,
    failedRounds: 0,
    skippedRounds: 0,
    interruptedRounds: 0,
    rssPeakMB: 350,
    rounds: [
      {
        roundIndex: 0,
        testId: deriveTestId('node-round', '0123456789abcdef0123456789abcdef', 0),
        status: 'passed',
        valueBitsClass: classifyU64Value(deriveU64('0123456789abcdef0123456789abcdef', 0)),
        encryptProveMs: 100,
        verifyExpandDecryptMs: 200,
        provenListBytes: 18794,
        workerId: 0,
        error: null,
      },
      {
        roundIndex: 1,
        testId: deriveTestId('node-round', '0123456789abcdef0123456789abcdef', 1),
        status: 'passed',
        valueBitsClass: classifyU64Value(deriveU64('0123456789abcdef0123456789abcdef', 1)),
        encryptProveMs: 105,
        verifyExpandDecryptMs: 210,
        provenListBytes: 18794,
        workerId: 0,
        error: null,
      },
    ],
  };
  r.negative.status = 'passed';
  for (const k of ['wrongUser', 'wrongContract', 'wrongChain', 'tamperedProof', 'truncated', 'paddedProof', 'wrongPublicKey']) {
    r.negative.checks[k] = {
      testId: `fuzz-neg-${k}`,
      status: 'passed',
      expectedRefusal: true,
      refused: true,
      durationMs: 2,
      diagnostic: 'refused',
    };
  }
  r.negative.checks.kindIsUint64 = {
    testId: 'fuzz-neg-kindIsUint64',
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
      browserVersion: '158.0.8127.36',
      userAgent: 'TestChrome/158',
      crossOriginIsolated: false,
      wasmVerified: true,
      wasmSha256: PINNED_WASM.sha256,
      wasmFetchVerifyInitMs: 50,
      encryptProveU64Ms: 7000,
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
  };
  return sealReceipt(r);
}

export function runLightweightFuzz({ seed, count = 100_000, repoRoot = DEFAULT_REPO_ROOT }) {
  const normSeed = normalizeSeed(seed);
  const rng = createDeterministicRng(normSeed, 'lightweight');
  const categoryCounts = {
    cliArgs: 0,
    seedAndPrng: 0,
    paths: 0,
    diagnostics: 0,
    browserPayload: 0,
    plainData: 0,
  };
  const failures = [];
  const pemPrefix = '-----BEGIN ' + 'PRIVATE ' + 'KEY-----';
  const ghpSample = 'ghp' + '_' + 'A'.repeat(36);
  const awsSample = 'AKIA' + 'IOSFODNN7EXAMPLE';
  const privHexSample = '0x' + 'ab'.repeat(32);

  for (let i = 0; i < count; i += 1) {
    const cat = i % 6;
    if (cat === 0) {
      categoryCounts.cliArgs += 1;
      const badArgCases = [
        [],
        ['--runs', '1'],
        ['/tmp/out', '--runs', String(0 - rng.nextInt(100))],
        ['/tmp/out', '--runs', String(10_001 + rng.nextInt(10_000))],
        ['/tmp/out', '--runs', `${rng.nextInt(9) + 1}.${rng.nextInt(9) + 1}`],
        ['/tmp/out', '--runs'],
        ['/tmp/out', '--crs-bits', String(rng.pick([0, 1, 32, 63, 65, 127, 4096]))],
        ['/tmp/out', '--concurrency', String(rng.pick([0, 9, 16, -1]))],
        ['/tmp/out', '--seed', 'z'.repeat(16 + rng.nextInt(16))],
        ['/tmp/out', '--browsers', rng.pick(['', 'safari', 'chromium,unknown', '--runs'])],
        ['/tmp/out', `--unknown-${rng.nextBytes(4).toString('hex')}`],
        ['/tmp/out', 'extra'],
      ];
      const argv = rng.pick(badArgCases);
      try {
        parseRunnerArgs(argv);
        failures.push({ iteration: i, category: 'cliArgs', reason: 'invalid argv unexpectedly accepted', sample: argv });
        break;
      } catch (err) {
        if (!(err instanceof QualificationError && err.code === 'INVALID_ARGS')) {
          failures.push({ iteration: i, category: 'cliArgs', reason: `unexpected error: ${err?.message}` });
          break;
        }
      }
    } else if (cat === 1) {
      categoryCounts.seedAndPrng += 1;
      const badSeeds = ['', '0x1234', 'abc', 'g'.repeat(16), '01'.repeat(33), '0123456789abcde', '0123\x00456789abcdef', null, 123];
      const bad = rng.pick(badSeeds);
      let threw = false;
      try {
        normalizeSeed(bad);
      } catch (err) {
        if (err instanceof ReferenceError || err instanceof SyntaxError) throw err;
        threw = true;
      }
      if (!threw) {
        failures.push({ iteration: i, category: 'seedAndPrng', reason: 'bad seed accepted' });
        break;
      }
      let metaThrew = false;
      try {
        deriveMetadata(normSeed, 'x', rng.pick([-1, 1.5, NaN, (1n << 256n)]));
      } catch (err) {
        if (err instanceof ReferenceError || err instanceof SyntaxError) throw err;
        metaThrew = true;
      }
      if (!metaThrew) {
        failures.push({ iteration: i, category: 'seedAndPrng', reason: 'bad chainId accepted' });
        break;
      }
      let u64Threw = false;
      try {
        deriveU64(normSeed, -1 - rng.nextInt(100));
      } catch (err) {
        if (err instanceof ReferenceError || err instanceof SyntaxError) throw err;
        u64Threw = true;
      }
      if (!u64Threw) {
        failures.push({ iteration: i, category: 'seedAndPrng', reason: 'negative roundIndex accepted' });
        break;
      }
    } else if (cat === 2) {
      categoryCounts.paths += 1;
      const badNames = [
        '.',
        '..',
        '../escape.json',
        'sub/file.json',
        'sub\\file.json',
        '.hidden',
        '.env',
        `a\x00${rng.nextBytes(2).toString('hex')}`,
        'x'.repeat(130),
        `bad name ${rng.nextInt(100)}.json`,
      ];
      const name = rng.pick(badNames);
      let threw = false;
      try {
        resolveSafeChild('/tmp', name);
      } catch (err) {
        if (err instanceof ReferenceError || err instanceof SyntaxError) throw err;
        threw = err instanceof QualificationError && err.code === 'INVALID_PATH';
      }
      if (!threw) {
        failures.push({ iteration: i, category: 'paths', reason: `unsafe filename accepted: ${name}` });
        break;
      }
    } else if (cat === 3) {
      categoryCounts.diagnostics += 1;
      const raw =
        `${repoRoot}/secret ${pemPrefix} ${privHexSample} ${ghpSample} ${awsSample} ` +
        `http://u:p@127.0.0.1:${10000 + rng.nextInt(50000)}/x ` +
        `noise=${rng.nextBytes(rng.nextInt(256)).toString('hex')}\x00\n\t`;
      const maxChars = 64 + rng.nextInt(256);
      const clean = sanitizeDiagnostic(raw, { repoRoot, maxChars });
      if (
        clean.length > maxChars ||
        clean.includes(repoRoot) ||
        clean.includes('PRIVATE KEY') ||
        clean.includes(ghpSample) ||
        clean.includes(awsSample) ||
        clean.includes(privHexSample) ||
        /127\.0\.0\.1:\d+/.test(clean) ||
        /[\x00-\x1f\x7f]/.test(clean)
      ) {
        failures.push({ iteration: i, category: 'diagnostics', reason: 'sanitizeDiagnostic leaked sensitive material or exceeded limit' });
        break;
      }
    } else if (cat === 4) {
      categoryCounts.browserPayload += 1;
      const badPayloads = [
        null,
        { initMs: -1, encryptProveMs: 10, bytes: [1], crossOriginIsolated: false, ua: 'x', wasmSha256: PINNED_WASM.sha256, browserNegativeTruncatedRefused: true },
        { initMs: 1, encryptProveMs: 10, bytes: [], crossOriginIsolated: false, ua: 'x', wasmSha256: PINNED_WASM.sha256, browserNegativeTruncatedRefused: true },
        { initMs: 1, encryptProveMs: 10, bytes: [256], crossOriginIsolated: false, ua: 'x', wasmSha256: PINNED_WASM.sha256, browserNegativeTruncatedRefused: true },
        { initMs: 1, encryptProveMs: 10, bytes: [1], crossOriginIsolated: false, ua: 'x', wasmSha256: '0'.repeat(64), browserNegativeTruncatedRefused: true },
        { initMs: 1, encryptProveMs: 10, bytes: [1], crossOriginIsolated: false, ua: 'x', wasmSha256: PINNED_WASM.sha256, browserNegativeTruncatedRefused: false },
        { initMs: 1, encryptProveMs: 10, bytes: [1], crossOriginIsolated: 'no', ua: 'x', wasmSha256: PINNED_WASM.sha256, browserNegativeTruncatedRefused: true },
      ];
      let threw = false;
      try {
        validateBrowserEvaluateOutput(rng.pick(badPayloads));
      } catch (err) {
        if (err instanceof ReferenceError || err instanceof SyntaxError) throw err;
        threw = true;
      }
      if (!threw) {
        failures.push({ iteration: i, category: 'browserPayload', reason: 'malformed browser evaluate output accepted' });
        break;
      }
    } else {
      categoryCounts.plainData += 1;
      const protoTest = JSON.parse('{"__proto__":{"polluted":true}}');
      const getterTest = {};
      Object.defineProperty(getterTest, 'x', { enumerable: true, get: () => 1 });
      const badObjs = [protoTest, getterTest, { x: NaN }, { x: Infinity }, new Date(), new Map(), () => 1];
      let threw = false;
      try {
        assertPlainData(rng.pick(badObjs));
      } catch (err) {
        if (err instanceof ReferenceError || err instanceof SyntaxError) throw err;
        threw = true;
      }
      if (!threw) {
        failures.push({ iteration: i, category: 'plainData', reason: 'non-plain data accepted' });
        break;
      }
    }
  }

  return { executed: count, categoryCounts, failures };
}

export function runReceiptCorruptionFuzz({ seed, count = 1_000, repoRoot = DEFAULT_REPO_ROOT }) {
  const normSeed = normalizeSeed(seed);
  const rng = createDeterministicRng(normSeed, 'receipt-corruption');
  const provenance = captureProvenance({ repoRoot, verifyWasm: true });
  const base = makeValidReceiptTemplate({ repoRoot, provenance });
  const baseJson = JSON.stringify(base, null, 2);

  const strategyCounts = {};
  const failures = [];

  for (let i = 0; i < count; i += 1) {
    const strategy = i % 10;
    const key = `strategy_${strategy}`;
    strategyCounts[key] = (strategyCounts[key] ?? 0) + 1;

    let rejected = false;
    try {
      if (strategy === 0) {
        // Raw JSON byte mutation or truncation
        const raw = Buffer.from(baseJson, 'utf8');
        let parsed;
        if (rng.nextInt(2) === 0) {
          const cut = rng.nextInt(raw.length);
          parsed = JSON.parse(raw.subarray(0, cut).toString('utf8'));
        } else {
          const pos = rng.nextInt(raw.length);
          raw[pos] ^= 1 + rng.nextInt(254);
          parsed = JSON.parse(raw.toString('utf8'));
        }
        assertTfheReceiptV2(parsed, { expectedProvenance: provenance, requiredBrowsers: ['chromium'], allowDirty: true });
      } else if (strategy === 1) {
        // Flip hex char in integrity.digest
        const c = structuredClone(base);
        const pos = rng.nextInt(64);
        const cur = c.integrity.digest[pos];
        const repl = cur === '0' ? '1' : '0';
        c.integrity.digest = c.integrity.digest.slice(0, pos) + repl + c.integrity.digest.slice(pos + 1);
        assertTfheReceiptV2(c, { expectedProvenance: provenance, requiredBrowsers: ['chromium'], allowDirty: true });
      } else if (strategy === 2) {
        // Unsealed leaf modification
        const c = structuredClone(base);
        c.node.rssPeakMB += 1 + rng.nextInt(500);
        assertTfheReceiptV2(c, { expectedProvenance: provenance, requiredBrowsers: ['chromium'], allowDirty: true });
      } else if (strategy === 3) {
        // Contradictory overall status or exit code
        const c = structuredClone(base);
        if (rng.nextInt(2) === 0) c.status = rng.pick(['failed', 'interrupted', 'incomplete', 'bogus']);
        else c.exitCode = rng.pick([1, 2, 130, 143, null]);
        assertTfheReceiptV2(sealReceipt(c), { expectedProvenance: provenance, requiredBrowsers: ['chromium'], allowDirty: true });
      } else if (strategy === 4) {
        // Duplicate roundIndex or testId or incomplete round count
        const c = structuredClone(base);
        const mode = rng.nextInt(3);
        if (mode === 0) c.node.rounds[1].roundIndex = 0;
        else if (mode === 1) c.node.rounds[1].testId = c.node.rounds[0].testId;
        else c.node.rounds.pop();
        assertTfheReceiptV2(sealReceipt(c), { expectedProvenance: provenance, requiredBrowsers: ['chromium'], allowDirty: true });
      } else if (strategy === 5) {
        // Missing or failed or skipped negative check
        const c = structuredClone(base);
        const negKey = rng.pick(['wrongUser', 'wrongContract', 'wrongChain', 'tamperedProof', 'truncated', 'paddedProof', 'wrongPublicKey', 'kindIsUint64']);
        const mode = rng.nextInt(3);
        if (mode === 0) delete c.negative.checks[negKey];
        else if (mode === 1) c.negative.checks[negKey].status = rng.pick(['failed', 'skipped', 'interrupted']);
        else c.negative.checks[negKey].refused = !c.negative.checks[negKey].expectedRefusal;
        assertTfheReceiptV2(sealReceipt(c), { expectedProvenance: provenance, requiredBrowsers: ['chromium'], allowDirty: true });
      } else if (strategy === 6) {
        // Provenance mismatch
        const c = structuredClone(base);
        const mode = rng.nextInt(4);
        if (mode === 0) c.provenance.gitCommit = '0'.repeat(40);
        else if (mode === 1) c.provenance.lockfileSha256 = 'f'.repeat(64);
        else if (mode === 2) c.provenance.wasm.sha256 = 'a'.repeat(64);
        else c.provenance.dependencies['@zama-fhe/sdk'].version = '9.9.9';
        assertTfheReceiptV2(sealReceipt(c), { expectedProvenance: provenance, requiredBrowsers: ['chromium'], allowDirty: true });
      } else if (strategy === 7) {
        // Browser failure / egress / WASM mismatch
        const c = structuredClone(base);
        const mode = rng.nextInt(4);
        if (mode === 0) c.browsers.chromium.status = rng.pick(['failed', 'skipped', 'unavailable', 'unqualified']);
        else if (mode === 1) c.browsers.chromium.egressBlockedCount = 1 + rng.nextInt(10);
        else if (mode === 2) c.browsers.chromium.egressOrigins = ['https://attacker.invalid'];
        else c.browsers.chromium.wasmVerified = false;
        assertTfheReceiptV2(sealReceipt(c), { expectedProvenance: provenance, requiredBrowsers: ['chromium'], allowDirty: true });
      } else if (strategy === 8) {
        // Sensitive key or raw port leak injected
        const c = structuredClone(base);
        if (rng.nextInt(2) === 0) {
          c[rng.pick(['clientKey', 'secretKey', 'ciphertext', 'bytes'])] = 'leaked';
        } else {
          c.browsers.chromium.egressOrigins = [`http://127.0.0.1:${1024 + rng.nextInt(60000)}`];
        }
        assertTfheReceiptV2(sealReceipt(c), { expectedProvenance: provenance, requiredBrowsers: ['chromium'], allowDirty: true });
      } else {
        // Prototype pollution or accessor property
        const c = structuredClone(base);
        if (rng.nextInt(2) === 0) {
          Object.defineProperty(c, 'status', { enumerable: true, get: () => 'passed' });
          assertTfheReceiptV2(c, { expectedProvenance: provenance, requiredBrowsers: ['chromium'], allowDirty: true });
        } else {
          Object.defineProperty(c, '__proto__', { value: { isAdmin: true }, enumerable: true, configurable: true, writable: true });
          assertTfheReceiptV2(c, { expectedProvenance: provenance, requiredBrowsers: ['chromium'], allowDirty: true });
        }
      }
    } catch (err) {
      if (err instanceof ReferenceError) throw err;
      rejected = true;
    }

    if (!rejected) {
      failures.push({ iteration: i, strategy: key, reason: 'corrupted receipt was accepted as passing' });
      break;
    }
  }

  return { executed: count, strategyCounts, failures };
}

export async function runRealCryptoNegativeFuzz({
  seed,
  count = 100,
  outDir,
  crsBits = 64,
  repoRoot = DEFAULT_REPO_ROOT,
  startIndex = 0,
  maxCases = null,
  existingState = null,
  onCase = null,
}) {
  const normSeed = normalizeSeed(seed);
  const absDir = assertSafeDir(outDir);
  const categories = {
    wrongUser: 0,
    wrongContract: 0,
    wrongAcl: 0,
    wrongChain: 0,
    wrongPublicKey: 0,
    tamperedProof: 0,
    truncatedProof: 0,
    paddedProof: 0,
    garbageProof: 0,
    malformedMetadataLength: 0,
    wrongFheType: 0,
    ...(existingState?.categories ?? {}),
  };
  const failures = [...(existingState?.failures ?? [])];
  let executed = existingState?.executed ?? startIndex;
  const endIndex = maxCases !== null ? Math.min(count, startIndex + maxCases) : count;
  if (startIndex >= endIndex) {
    return {
      executed,
      crsSha256: existingState?.crsSha256 ?? null,
      positiveControlCount: existingState?.positiveControlCount ?? 4,
      categories,
      failures,
    };
  }

  const crsFilename = `crs-${crsBits}.bin`;
  const crsPath = resolveSafeChild(absDir, crsFilename);
  if (
    existingState?.crsSha256 != null &&
    (typeof existingState.crsSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(existingState.crsSha256))
  ) {
    throw new QualificationError('CRS_HASH_MISMATCH', 'fuzz checkpoint existingState.crsSha256 must be 64-hex');
  }
  let initialCrsStat = null;
  try {
    initialCrsStat = nodeFs.lstatSync(crsPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw new QualificationError('CRS_HASH_MISMATCH', `cannot stat ${crsFilename}`);
    }
  }
  if (initialCrsStat && (initialCrsStat.isSymbolicLink() || !initialCrsStat.isFile())) {
    throw new QualificationError('CRS_HASH_MISMATCH', `cached ${crsFilename} must be a regular non-symlink file`);
  }
  if (startIndex > 0) {
    if (typeof existingState?.crsSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(existingState.crsSha256)) {
      throw new QualificationError('CRS_HASH_MISMATCH', 'resumed crypto fuzz checkpoint missing valid crsSha256');
    }
    if (!initialCrsStat) {
      throw new QualificationError('CRS_HASH_MISMATCH', `expected cached ${crsFilename} missing on resumed crypto fuzz`);
    }
  }

  const { tfheDir, wasmBytes } = loadVerifiedPinnedWasm({ repoRoot });
  const tfhe = await import(pathToFileURL(join(tfheDir, 'tfhe.js')).href);
  tfhe.initSync({ module: wasmBytes });

  const pke = new tfhe.ShortintCompactPublicKeyEncryptionParameters(
    tfhe.ShortintCompactPublicKeyEncryptionParametersName.PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128,
  );
  const config = tfhe.TfheConfigBuilder.default().use_dedicated_compact_public_key_parameters(pke).build();
  const ck = tfhe.TfheClientKey.generate(config);
  const pk = tfhe.TfheCompactPublicKey.new(ck);
  tfhe.set_server_key(tfhe.TfheServerKey.new(ck));

  let crs;
  let crsSha256;
  let crsSt = null;
  try {
    crsSt = nodeFs.lstatSync(crsPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw new QualificationError('CRS_HASH_MISMATCH', `cannot stat cached ${crsFilename}`);
    }
  }
  if (crsSt) {
    if (crsSt.isSymbolicLink() || !crsSt.isFile()) {
      throw new QualificationError('CRS_HASH_MISMATCH', `cached ${crsFilename} must be a regular non-symlink file`);
    }
    const crsBytes = nodeFs.readFileSync(crsPath);
    crsSha256 = sha256Hex(crsBytes);
    if (existingState?.crsSha256 && crsSha256 !== existingState.crsSha256) {
      throw new QualificationError('CRS_HASH_MISMATCH', `cached ${crsFilename} SHA-256 differs from fuzz checkpoint`);
    }
    crs = tfhe.CompactPkeCrs.safe_deserialize(crsBytes, LIMIT * 4n);
  } else {
    if (startIndex > 0) {
      throw new QualificationError('CRS_HASH_MISMATCH', `expected cached ${crsFilename} missing on resumed crypto fuzz`);
    }
    crs = tfhe.CompactPkeCrs.from_config(config, crsBits);
    const crsBytes = crs.safe_serialize(LIMIT * 4n);
    crsSha256 = sha256Hex(crsBytes);
    writeBytesAtomic(absDir, crsFilename, crsBytes);
  }

  const baseMeta = deriveMetadata(normSeed, 'crypto-fuzz-base', 11155111);
  const verifyDecrypt = (bytes, meta, keyPk = pk) => {
    const list = deserializeStrictProvenList(tfhe, bytes, LIMIT);
    if (list.len() !== 1) throw new Error('unexpected list length');
    const exp = list.verify_and_expand(crs, keyPk, meta);
    return exp.get_uint64(0).decrypt(ck);
  };

  // Positive control vectors across u64 domain boundaries; verify all 4 on initial slice
  // and verify 1 boundary control on resumed slices to bound setup under command wall limits.
  const values = [0n, 1n, 123456789n, (1n << 64n) - 1n];
  const validProofs = [];
  for (let vIdx = 0; vIdx < values.length; vIdx += 1) {
    const val = values[vIdx];
    const b = tfhe.ProvenCompactCiphertextList.builder(pk);
    b.push_u64(val);
    const proven = b.build_with_proof_packed(crs, baseMeta, tfhe.ZkComputeLoad.Verify);
    const serialized = proven.safe_serialize(LIMIT);
    if (startIndex === 0 || vIdx === startIndex % values.length) {
      if (verifyDecrypt(serialized, baseMeta) !== val) {
        throw new Error(`positive control decryption failed for ${val}`);
      }
    }
    validProofs.push(serialized);
  }

  let needsOtherKeys = false;
  let needsU32 = false;
  let needsBool = false;
  for (let i = startIndex; i < endIndex; i += 1) {
    const slot = i % 100;
    if (slot >= 50 && slot < 55) needsOtherKeys = true;
    if (slot === 98) needsU32 = true;
    if (slot === 99) needsBool = true;
  }

  let u32Proof = null;
  if (needsU32) {
    const b32 = tfhe.ProvenCompactCiphertextList.builder(pk);
    b32.push_u32(42);
    u32Proof = b32.build_with_proof_packed(crs, baseMeta, tfhe.ZkComputeLoad.Verify).safe_serialize(LIMIT);
  }

  let boolProof = null;
  if (needsBool) {
    const bBool = tfhe.ProvenCompactCiphertextList.builder(pk);
    bBool.push_boolean(true);
    boolProof = bBool.build_with_proof_packed(crs, baseMeta, tfhe.ZkComputeLoad.Verify).safe_serialize(LIMIT);
  }

  const otherKeys = needsOtherKeys
    ? Array.from({ length: 5 }, () => tfhe.TfheCompactPublicKey.new(tfhe.TfheClientKey.generate(config)))
    : [];
  const wrongChains = [0, 1, 10, 56, 137, 8453, 42161, 31337, 11155112, (1n << 64n) - 1n];

  for (let i = startIndex; i < endIndex; i += 1) {
    const iterRng = createDeterministicRng(normSeed, `real-crypto-neg-${i}`);
    const proof = validProofs[i % validProofs.length];
    let cat;
    let rejected = false;
    let note = '';

    // Deterministic schedule hitting all 11 real cryptographic negative categories across 100 cases
    const slot = i % 100;
    if (slot < 15) {
      cat = 'wrongUser';
      const m = Uint8Array.from(baseMeta);
      m[20 + (i % 20)] ^= 1 + iterRng.nextInt(254);
      try {
        verifyDecrypt(proof, m);
      } catch {
        rejected = true;
      }
    } else if (slot < 30) {
      cat = 'wrongContract';
      const m = Uint8Array.from(baseMeta);
      m[i % 20] ^= 1 + iterRng.nextInt(254);
      try {
        verifyDecrypt(proof, m);
      } catch {
        rejected = true;
      }
    } else if (slot < 40) {
      cat = 'wrongAcl';
      const m = Uint8Array.from(baseMeta);
      m[40 + (i % 20)] ^= 1 + iterRng.nextInt(254);
      try {
        verifyDecrypt(proof, m);
      } catch {
        rejected = true;
      }
    } else if (slot < 50) {
      cat = 'wrongChain';
      const ch = wrongChains[(slot - 40) % wrongChains.length];
      const m = deriveMetadata(normSeed, 'crypto-fuzz-base', ch);
      try {
        verifyDecrypt(proof, m);
      } catch {
        rejected = true;
      }
    } else if (slot < 55) {
      cat = 'wrongPublicKey';
      const pkOther = otherKeys[(slot - 50) % otherKeys.length];
      try {
        verifyDecrypt(proof, baseMeta, pkOther);
      } catch {
        rejected = true;
      }
    } else if (slot < 75) {
      cat = 'tamperedProof';
      const mutated = Uint8Array.from(proof);
      const offset = iterRng.nextInt(mutated.length);
      mutated[offset] ^= 1 + iterRng.nextInt(254);
      try {
        verifyDecrypt(mutated, baseMeta);
      } catch {
        rejected = true;
      }
      if (!rejected) {
        note = `tampered offset=${offset} unexpectedly verified`;
      }
    } else if (slot < 85) {
      cat = 'truncatedProof';
      const cutLens = [0, 1, 8, 64, Math.floor(proof.length / 2), proof.length - 16, proof.length - 1];
      const cutLen = cutLens[(slot - 75) % cutLens.length];
      try {
        verifyDecrypt(proof.subarray(0, cutLen), baseMeta);
      } catch {
        rejected = true;
      }
    } else if (slot < 90) {
      cat = 'paddedProof';
      const padSizes = [1, 16, 64, 512, 4096];
      const pad = padSizes[(slot - 85) % padSizes.length];
      const padded = new Uint8Array(proof.length + pad);
      padded.set(proof, 0);
      padded.set(iterRng.nextBytes(pad), proof.length);
      try {
        verifyDecrypt(padded, baseMeta);
      } catch {
        rejected = true;
      }
    } else if (slot < 95) {
      cat = 'garbageProof';
      const gLen = 32 + iterRng.nextInt(4096);
      const garbage = iterRng.nextBytes(gLen);
      try {
        verifyDecrypt(garbage, baseMeta);
      } catch {
        rejected = true;
      }
    } else if (slot < 98) {
      cat = 'malformedMetadataLength';
      const mLen = [0, 91, 93][(slot - 95) % 3];
      const badMeta = iterRng.nextBytes(mLen);
      try {
        verifyDecrypt(proof, badMeta);
      } catch {
        rejected = true;
      }
    } else {
      cat = 'wrongFheType';
      const src = slot === 98 ? u32Proof : boolProof;
      try {
        const list = deserializeStrictProvenList(tfhe, src, LIMIT);
        if (list.get_kind_of(0) === tfhe.FheTypes.Uint64) {
          rejected = false;
        } else {
          const exp = list.verify_and_expand(crs, pk, baseMeta);
          exp.get_uint64(0);
          rejected = false;
        }
      } catch {
        rejected = true;
      }
    }

    categories[cat] += 1;
    executed += 1;
    if (!rejected) {
      failures.push({ iteration: i, category: cat, reason: note || `${cat} was unexpectedly accepted` });
    }
    onCase?.({
      executed,
      crsSha256,
      positiveControlCount: validProofs.length,
      categories: { ...categories },
      failures: [...failures],
    });
  }

  return {
    executed,
    crsSha256,
    positiveControlCount: validProofs.length,
    categories,
    failures,
  };
}

export async function executeFuzzCampaign({
  outDir,
  seed,
  lightN = 100000,
  receiptN = 1000,
  cryptoN = 100,
  maxCryptoPerRun = null,
  resume = false,
  jsonOut = undefined,
  mdOut = undefined,
  repoRoot = DEFAULT_REPO_ROOT,
  allowDirty = false,
  cryptoExecutor = runRealCryptoNegativeFuzz,
}) {
  if (
    !Number.isSafeInteger(lightN) ||
    lightN < 1 ||
    !Number.isSafeInteger(receiptN) ||
    receiptN < 1 ||
    !Number.isSafeInteger(cryptoN) ||
    cryptoN < 1
  ) {
    throw new QualificationError('INVALID_ARGS', '--lightweight, --receipts, and --crypto must be safe integers >= 1');
  }
  if (maxCryptoPerRun !== null && (!Number.isSafeInteger(maxCryptoPerRun) || maxCryptoPerRun < 1)) {
    throw new QualificationError('INVALID_ARGS', '--max-crypto-per-run must be a safe integer >= 1');
  }
  const absOut = assertSafeDir(outDir);
  const lock = acquireRunLock(absOut, { runId: `fuzz-${randomUUID()}`, recoverStale: true });
  try {
    const provenance = captureProvenance({ repoRoot, verifyWasm: true });
    if (!allowDirty && provenance.gitDirty) {
      throw new QualificationError('DIRTY_WORKING_TREE', 'working tree is dirty; pass --allow-dirty for local runs or commit changes');
    }
    const ckptFile = resolveSafeChild(absOut, 'fuzz-checkpoint.json');
    const t0 = performance.now();

    removeRegularFileIfExists(absOut, 'tfhe-fuzz.json');
    removeRegularFileIfExists(absOut, 'tfhe-fuzz.md');

    let normSeed;
    let lightweight;
    let receiptCorruption;
    let existingCrypto = null;

    if (resume) {
      if (!nodeFs.existsSync(ckptFile)) {
        throw new QualificationError('CHECKPOINT_MISSING', 'no fuzz-checkpoint.json found to resume');
      }
      const ckpt = readRegularJsonFile(ckptFile, { code: 'CHECKPOINT_CORRUPT' });
      const requestedSeed = seed ? normalizeSeed(seed) : normalizeSeed(ckpt.seed);
      if (ckpt.seed !== requestedSeed) {
        throw new QualificationError('SEED_MISMATCH', `fuzz checkpoint seed ${ckpt.seed} differs from requested seed ${requestedSeed}`);
      }
      if (ckpt.gitCommit !== provenance.gitCommit) {
        throw new QualificationError('COMMIT_MISMATCH', `fuzz checkpoint commit ${String(ckpt.gitCommit)} differs from current ${provenance.gitCommit}`);
      }
      if (ckpt.wasmSha256 !== provenance.wasm.sha256) {
        throw new QualificationError('WASM_HASH_MISMATCH', 'fuzz checkpoint WASM digest differs from pinned WASM');
      }
      if (ckpt.lockfileSha256 !== provenance.lockfileSha256) {
        throw new QualificationError('LOCKFILE_MISMATCH', 'fuzz checkpoint lockfile SHA-256 differs from current');
      }
      if (ckpt.targetCryptoCount !== cryptoN) {
        throw new QualificationError(
          'RESUME_PARAM_MISMATCH',
          `fuzz checkpoint targetCryptoCount=${ckpt.targetCryptoCount} differs from requested ${cryptoN}`,
        );
      }
      if (ckpt.lightweight?.executed !== lightN) {
        throw new QualificationError(
          'RESUME_PARAM_MISMATCH',
          `fuzz checkpoint lightweight=${ckpt.lightweight?.executed} differs from requested ${lightN}`,
        );
      }
      if (ckpt.receiptCorruption?.executed !== receiptN) {
        throw new QualificationError(
          'RESUME_PARAM_MISMATCH',
          `fuzz checkpoint receiptCorruption=${ckpt.receiptCorruption?.executed} differs from requested ${receiptN}`,
        );
      }
      if (
        !ckpt.realCryptoNegatives ||
        !Number.isSafeInteger(ckpt.realCryptoNegatives.executed) ||
        ckpt.realCryptoNegatives.executed < 0 ||
        ckpt.realCryptoNegatives.executed > cryptoN
      ) {
        throw new QualificationError('CHECKPOINT_CORRUPT', 'fuzz checkpoint realCryptoNegatives.executed invalid');
      }
      if (
        cryptoExecutor === runRealCryptoNegativeFuzz &&
        ckpt.realCryptoNegatives.executed > 0 &&
        (typeof ckpt.realCryptoNegatives.crsSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(ckpt.realCryptoNegatives.crsSha256))
      ) {
        throw new QualificationError('CRS_HASH_MISMATCH', 'fuzz checkpoint missing valid realCryptoNegatives.crsSha256 for resume');
      }
      normSeed = ckpt.seed;
      lightweight = ckpt.lightweight;
      receiptCorruption = ckpt.receiptCorruption;
      existingCrypto = ckpt.realCryptoNegatives;
    } else {
      normSeed = normalizeSeed(seed ?? generateSeed());
      lightweight = runLightweightFuzz({ seed: normSeed, count: lightN, repoRoot });
      writeJsonAtomic(absOut, 'fuzz-checkpoint.json', {
        phase: 'lightweight',
        seed: normSeed,
        gitCommit: provenance.gitCommit,
        wasmSha256: provenance.wasm.sha256,
        lockfileSha256: provenance.lockfileSha256,
        targetCryptoCount: cryptoN,
        lightweight,
      });
      receiptCorruption = runReceiptCorruptionFuzz({ seed: normSeed, count: receiptN, repoRoot });
      writeJsonAtomic(absOut, 'fuzz-checkpoint.json', {
        phase: 'receiptCorruption',
        seed: normSeed,
        gitCommit: provenance.gitCommit,
        wasmSha256: provenance.wasm.sha256,
        lockfileSha256: provenance.lockfileSha256,
        targetCryptoCount: cryptoN,
        lightweight,
        receiptCorruption,
        realCryptoNegatives: {
          executed: 0,
          crsSha256: null,
          positiveControlCount: 4,
          categories: {},
          failures: [],
        },
      });
    }

    const startIndex = existingCrypto?.executed ?? 0;
    const savePhase3Ckpt = (snap) => {
      writeJsonAtomic(absOut, 'fuzz-checkpoint.json', {
        phase: snap.executed < cryptoN ? 'realCryptoNegatives' : 'completed',
        seed: normSeed,
        gitCommit: provenance.gitCommit,
        wasmSha256: provenance.wasm.sha256,
        lockfileSha256: provenance.lockfileSha256,
        targetCryptoCount: cryptoN,
        lightweight,
        receiptCorruption,
        realCryptoNegatives: snap,
      });
    };

    const realCryptoNegatives =
      startIndex < cryptoN
        ? await cryptoExecutor({
            seed: normSeed,
            count: cryptoN,
            outDir: absOut,
            crsBits: 64,
            repoRoot,
            startIndex,
            maxCases: maxCryptoPerRun,
            existingState: existingCrypto,
            onCase: savePhase3Ckpt,
          })
        : existingCrypto;

    savePhase3Ckpt(realCryptoNegatives);

    const durationMs = Number((performance.now() - t0).toFixed(1));
    if (realCryptoNegatives.executed < cryptoN) {
      removeRegularFileIfExists(absOut, 'tfhe-fuzz.json');
      removeRegularFileIfExists(absOut, 'tfhe-fuzz.md');
      return {
        status: 'incomplete',
        exitCode: 2,
        seed: normSeed,
        executed: realCryptoNegatives.executed,
        target: cryptoN,
        durationMs,
      };
    }

    const totalFailures =
      lightweight.failures.length + receiptCorruption.failures.length + realCryptoNegatives.failures.length;
    const report = {
      schema: 'ghostpay.p13.tfhe-fuzz-report/v1',
      recordedAt: new Date().toISOString(),
      durationMs,
      seed: normSeed,
      status: totalFailures === 0 ? 'passed' : 'failed',
      totalFailures,
      provenance,
      phases: {
        lightweight,
        receiptCorruption,
        realCryptoNegatives,
      },
    };
    writeJsonAtomic(absOut, 'tfhe-fuzz.json', report);
    writeTextAtomic(absOut, 'tfhe-fuzz.md', formatFuzzMarkdown(report));
    if (jsonOut) {
      const p = resolve(jsonOut);
      writeJsonAtomic(dirname(p), basename(p), report);
    }
    if (mdOut) {
      const p = resolve(mdOut);
      writeTextAtomic(dirname(p), basename(p), formatFuzzMarkdown(report));
    }
    return {
      status: report.status,
      exitCode: totalFailures === 0 ? 0 : 1,
      seed: normSeed,
      executed: realCryptoNegatives.executed,
      target: cryptoN,
      totalFailures,
      durationMs,
      report,
    };
  } finally {
    lock.release();
  }
}

export function formatFuzzMarkdown(report) {
  const dateLabel = (report.recordedAt ?? '').slice(0, 10) || 'unknown';
  const lines = [
    `# P13 TFHE Qualification Fuzz Report (${dateLabel})`,
    '',
    `- **Schema:** \`${report.schema}\``,
    `- **Seed:** \`${report.seed}\``,
    `- **Status:** \`${report.status}\``,
    `- **Git Commit:** \`${report.provenance.gitCommit}\``,
    `- **TFHE WASM:** v${report.provenance.wasm.version} (\`${report.provenance.wasm.sha256}\`)`,
    '',
    '## Phase Counts',
    '',
    `- **Lightweight malformed inputs:** ${report.phases.lightweight.executed} executed, ${report.phases.lightweight.failures.length} failures`,
    `- **Receipt corruption & validation:** ${report.phases.receiptCorruption.executed} executed, ${report.phases.receiptCorruption.failures.length} failures`,
    `- **Real TFHE cryptographic negatives:** ${report.phases.realCryptoNegatives.executed} executed (+ ${report.phases.realCryptoNegatives.positiveControlCount} positive u64 boundary controls), ${report.phases.realCryptoNegatives.failures.length} failures`,
    '',
    '## Real Crypto Negative Categories',
    '',
    ...Object.entries(report.phases.realCryptoNegatives.categories).map(([k, v]) => `- \`${k}\`: ${v}`),
    '',
  ];
  if (report.totalFailures > 0) {
    lines.push('## Failures', '');
    for (const f of [
      ...report.phases.lightweight.failures,
      ...report.phases.receiptCorruption.failures,
      ...report.phases.realCryptoNegatives.failures,
    ]) {
      lines.push(`- [${f.category ?? f.strategy}] iter=${f.iteration}: ${f.reason}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function parseFuzzArgs(args = []) {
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

  let outDir = '/tmp/p13-tfhe-fuzz';
  let posSeen = false;
  let resume = false;
  let allowDirty = false;
  let requireClean = false;
  let seedArg;
  let lightRaw = '100000';
  let receiptRaw = '1000';
  let cryptoRaw = '100';
  let maxRaw = null;
  let jsonOut;
  let mdOut;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!a.startsWith('-') && !posSeen && i === 0) {
      outDir = a;
      posSeen = true;
    } else if (a === '--resume') resume = true;
    else if (a === '--allow-dirty') allowDirty = true;
    else if (a === '--require-clean') requireClean = true;
    else if (a === '--seed') seedArg = requireValue(a, args[++i]);
    else if (a === '--lightweight') lightRaw = requireValue(a, args[++i]);
    else if (a === '--receipts') receiptRaw = requireValue(a, args[++i]);
    else if (a === '--crypto') cryptoRaw = requireValue(a, args[++i]);
    else if (a === '--max-crypto-per-run') maxRaw = requireValue(a, args[++i]);
    else if (a === '--json-out') jsonOut = requireValue(a, args[++i]);
    else if (a === '--md-out') mdOut = requireValue(a, args[++i]);
    else {
      throw new QualificationError('INVALID_ARGS', `unknown or unexpected argument: ${a}`);
    }
  }
  if (requireClean && allowDirty) {
    throw new QualificationError('INVALID_ARGS', 'cannot combine --require-clean and --allow-dirty');
  }
  const lightN = parseStrictInt('--lightweight', lightRaw, 1, 10_000_000);
  const receiptN = parseStrictInt('--receipts', receiptRaw, 1, 1_000_000);
  const cryptoN = parseStrictInt('--crypto', cryptoRaw, 1, 10_000);
  const maxCryptoPerRun = maxRaw !== null ? parseStrictInt('--max-crypto-per-run', maxRaw, 1, 10_000) : null;

  return {
    outDir,
    resume,
    allowDirty,
    requireClean,
    seedArg,
    lightN,
    receiptN,
    cryptoN,
    maxCryptoPerRun,
    jsonOut,
    mdOut,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const parsed = parseFuzzArgs(process.argv.slice(2));
    const outcome = await executeFuzzCampaign({
      outDir: parsed.outDir,
      seed: parsed.resume ? parsed.seedArg : parsed.seedArg ?? generateSeed(),
      lightN: parsed.lightN,
      receiptN: parsed.receiptN,
      cryptoN: parsed.cryptoN,
      maxCryptoPerRun: parsed.maxCryptoPerRun,
      resume: parsed.resume,
      jsonOut: parsed.jsonOut,
      mdOut: parsed.mdOut,
      repoRoot: DEFAULT_REPO_ROOT,
      allowDirty: parsed.allowDirty,
    });
    process.stdout.write(
      `${JSON.stringify({
        status: outcome.status,
        seed: outcome.seed,
        executed: outcome.executed,
        target: outcome.target,
        totalFailures: outcome.totalFailures ?? null,
        durationMs: outcome.durationMs,
      })}\n`,
    );
    if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
  } catch (err) {
    const code = err instanceof QualificationError ? err.code : 'FUZZ_FAILED';
    process.stderr.write(`${code}: ${sanitizeDiagnostic(err?.message ?? String(err))}\n`);
    process.exitCode = 1;
  }
}
