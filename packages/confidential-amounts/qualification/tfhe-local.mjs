#!/usr/bin/env node
// P13-07 representative bounded REAL crypto workload (local only, no network, no provider).
//
// What it is: the TFHE WASM module that @fhevm/sdk 0.13.2 bundles (pinned by size and sha256), used directly to
// generate a LOCAL key, a LOCAL small PKE CRS, encrypt u64 values with a ZK proof of encryption bound to fhEVM-style
// metadata (contract | user | acl | chainId), verify, expand and decrypt them. With --browser / --browsers the
// encrypt+prove step runs in the requested Playwright browser(s) from the same pinned WASM under loopback-only
// active route guards, and Node independently verifies and decrypts each browser's proof.
//
// What it is NOT: Zama's network key, the Sepolia CRS (capacity 2048), the relayer input-proof service, the KMS or any
// chain. It cannot satisfy P13-07-A01.
//
// Usage: node qualification/tfhe-local.mjs <outDir> [--runs N] [--crs-bits B] [--seed HEX]
//        [--concurrency C] [--browser] [--browsers LIST] [--resume] [--duration-seconds S]
//        [--max-rss-mb M] [--allow-dirty] [--require-clean] [--json-only]
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeDiagnostic } from './tfhe-diagnostics.mjs';
import { QualificationError } from './tfhe-provenance.mjs';
import { parseRunnerArgs, runTfheQualification } from './tfhe-runner.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

async function main() {
  const opts = parseRunnerArgs(process.argv.slice(2));
  const result = await runTfheQualification(opts, { repoRoot: REPO_ROOT });
  const payload = opts.jsonOnly ? result.summary : result.receipt;
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = result.exitCode;
}

main().catch((err) => {
  const code = err instanceof QualificationError ? err.code : 'RUNNER_FAILED';
  process.stderr.write(`${code}: ${sanitizeDiagnostic(err, { repoRoot: REPO_ROOT })}\n`);
  process.exitCode = 1;
});
