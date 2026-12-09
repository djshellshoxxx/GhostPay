#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { captureProvenance, sha256Hex } from '../tfhe-provenance.mjs';
import { sealReceipt } from '../tfhe-schema.mjs';
import { sanitizeDiagnostic } from '../tfhe-diagnostics.mjs';
import { SCHEMA, formatBoundaryMarkdown, summarizeBoundaries, verifyBoundaryReport } from './report.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
const req = createRequire(import.meta.url);
const SEED = '20261208888800012026120888880001';

function hashFiles(base, paths) {
  return Object.fromEntries(paths.sort().map((path) => [path, sha256Hex(readFileSync(join(base, path)))]));
}

function filesIn(directory, prefix = '') {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? filesIn(join(directory, entry.name), path) : [path];
  });
}

function buildAndCapture() {
  const compiler = req.resolve('typescript/bin/tsc');
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  const compilerPackage = req.resolve('typescript/package.json');
  const compilerVersion = JSON.parse(readFileSync(compilerPackage, 'utf8')).version;
  if (compilerVersion !== lock.packages['node_modules/typescript'].version) throw new Error('compiler pin mismatch');
  for (const name of ['invoice-schema', 'confidential-amounts']) {
    execFileSync(process.execPath, [compiler, '-p', `packages/${name}/tsconfig.build.json`], {
      cwd: ROOT, stdio: 'pipe', timeout: 60_000,
    });
  }
  // Dynamic adapter imports happen only after this build. Hash the exact executed output as well as source.
  const artifactFiles = [];
  for (const name of ['invoice-schema', 'confidential-amounts']) {
    for (const subdir of ['src', 'dist']) {
      const prefix = `packages/${name}/${subdir}`;
      artifactFiles.push(...filesIn(join(ROOT, prefix)).filter((p) => /\.(?:js|ts)$/.test(p)
        && !/\.(?:test|testutil|d)\.ts$/.test(p)).map((p) => `${prefix}/${p}`));
    }
  }
  const boundaryPrefix = 'packages/confidential-amounts/qualification/sdk-boundaries';
  artifactFiles.push(...filesIn(join(ROOT, boundaryPrefix)).map((p) => `${boundaryPrefix}/${p}`));
  const engineRoot = dirname(req.resolve('@fhevm/sdk/package.json'));
  const sdkPaths = [
    'core/coprocessor/InputProof-p.ts', 'core/coprocessor/ZkProof-p.ts', 'core/coprocessor/verifyInputProof.ts',
    'core/coprocessor/createCoprocessorEip712.ts', 'core/modules/encrypt/module/api-p.ts', 'core/modules/encrypt/mock.ts',
    '_esm/core/coprocessor/InputProof-p.js', '_esm/core/coprocessor/ZkProof-p.js', '_esm/core/coprocessor/verifyInputProof.js',
    '_esm/core/coprocessor/createCoprocessorEip712.js', '_esm/core/modules/encrypt/module/api-p.js',
    '_esm/core/modules/encrypt/module/init-p.js', '_esm/core/handle/FhevmHandle.js',
  ];
  return {
    provenance: captureProvenance({ repoRoot: ROOT }),
    compiler: { version: compilerVersion, packageJsonSha256: sha256Hex(readFileSync(compilerPackage)),
      lockIntegrity: lock.packages['node_modules/typescript'].integrity },
    executedFileSha256: hashFiles(ROOT, artifactFiles),
    upstreamFileSha256: hashFiles(engineRoot, sdkPaths),
  };
}

async function main() {
  if (process.argv.length !== 3 || process.argv[2].startsWith('-')) {
    throw new Error('Usage: node qualification/sdk-boundaries/run.mjs NEW_OUTPUT_DIRECTORY');
  }
  const out = resolve(process.argv[2]);
  // Exclusive fresh directory prevents concurrent writers and stale reports from prior campaigns.
  mkdirSync(out, { mode: 0o700 });
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const originalFetch = globalThis.fetch;
  let sdkHttpFetchAttempts = 0;
  globalThis.fetch = () => { sdkHttpFetchAttempts++; return Promise.reject(new Error('network refused by offline qualification')); };
  try {
    console.log('Building and binding exact local sources');
    const binding = buildAndCapture();
    if (binding.provenance.gitDirty) throw new Error('SDK boundary qualification requires a clean committed source tree');
    const [{ runAttestedBoundaryChecks }, { runSignatureBoundaryChecks }, { runRawBoundaryChecks }] = await Promise.all([
      import('./attested.mjs'), import('./signatures.mjs'), import('./raw.mjs'),
    ]);
    const attested = await runAttestedBoundaryChecks();
    const signatures = await runSignatureBoundaryChecks();
    const raw = await runRawBoundaryChecks({ repoRoot: ROOT, seed: SEED,
      onStage: (stage) => console.log(`Local TFHE: ${stage}`) });
    const finalProvenance = captureProvenance({ repoRoot: ROOT });
    if (finalProvenance.gitCommit !== binding.provenance.gitCommit || finalProvenance.gitDirty) {
      throw new Error('source tree changed during SDK boundary qualification');
    }
    const currentHashes = hashFiles(ROOT, Object.keys(binding.executedFileSha256));
    if (JSON.stringify(currentHashes) !== JSON.stringify(binding.executedFileSha256)) {
      throw new Error('executed source or build changed during SDK boundary qualification');
    }
    const summary = summarizeBoundaries({ raw, attested, signatures });
    const report = sealReceipt({
      schema: SCHEMA, status: summary.status, startedAt, completedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - started), seed: SEED,
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
      ...binding, network: { sdkHttpFetchAttempts, liveServicesExercised: false },
      settlement: 'disabled', raw, attested, signatures, summary,
    });
    verifyBoundaryReport(report);
    writeFileSync(join(out, 'sdk-boundaries.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    writeFileSync(join(out, 'sdk-boundaries.md'), formatBoundaryMarkdown(report), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ status: report.status, ...summary, digest: report.integrity.digest }));
    process.exitCode = summary.status === 'passed' ? 0 : 1;
  } catch (error) {
    // Fresh per-run directory and fixed error classification: a failed run cannot leave a false passing receipt.
    writeFileSync(join(out, 'incomplete.json'), `${JSON.stringify({ schema: SCHEMA, status: 'incomplete', startedAt,
      completedAt: new Date().toISOString(), diagnostic: sanitizeDiagnostic(error, { repoRoot: ROOT }), sdkHttpFetchAttempts }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    throw error;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

await main().catch((error) => {
  console.error(sanitizeDiagnostic(error, { repoRoot: ROOT }));
  process.exitCode = 2;
});
