#!/usr/bin/env node
// Standalone offline verifier for P13 TFHE v2 qualification receipts.
// Rejects incomplete, tampered, corrupted, stale, or mismatched receipts with nonzero exit status.
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUPPORTED_BROWSERS } from './browser-path.mjs';
import { QualificationError, captureProvenance } from './tfhe-provenance.mjs';
import { assertTfheReceiptV2 } from './tfhe-result.mjs';
import { generateSummary } from './tfhe-summary.mjs';

const MAX_RECEIPT_BYTES = 16 * 1024 * 1024;
const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

export function verifyReceiptFile(
  receiptPath,
  {
    repoRoot = DEFAULT_REPO_ROOT,
    expectedCommit = undefined,
    expectedLockfile = undefined,
    requiredBrowsers = [],
    allowDirty = false,
    requireClean = false,
    checkCurrentRepo = false,
  } = {},
) {
  if (typeof receiptPath !== 'string' || receiptPath.trim() === '' || receiptPath.includes('\0')) {
    throw new QualificationError('INVALID_PATH', 'receipt path is required');
  }
  const abs = resolve(receiptPath);
  const st = lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new QualificationError('INVALID_PATH', 'receipt path must be a regular non-symlink file');
  }
  if (st.size > MAX_RECEIPT_BYTES) {
    throw new QualificationError('MALFORMED_RECEIPT', `receipt exceeds ${MAX_RECEIPT_BYTES} byte limit`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (err) {
    throw new QualificationError('MALFORMED_RECEIPT', `invalid receipt JSON: ${err?.message ?? 'parse error'}`);
  }

  let expectedProvenance;
  if (checkCurrentRepo) {
    expectedProvenance = captureProvenance({ repoRoot, verifyWasm: true });
  }
  assertTfheReceiptV2(parsed, {
    expectedProvenance,
    requiredBrowsers,
    allowDirty,
    requireClean,
  });

  if (expectedCommit && parsed.provenance?.gitCommit !== expectedCommit) {
    throw new QualificationError(
      'COMMIT_MISMATCH',
      `receipt commit ${parsed.provenance?.gitCommit} does not match expected ${expectedCommit}`,
    );
  }
  if (expectedLockfile && parsed.provenance?.lockfileSha256 !== expectedLockfile) {
    throw new QualificationError(
      'LOCKFILE_MISMATCH',
      `receipt lockfile ${parsed.provenance?.lockfileSha256} does not match expected ${expectedLockfile}`,
    );
  }
  return { ok: true, summary: generateSummary(parsed) };
}

function parseVerifyArgs(argv) {
  if (argv.length === 0 || argv[0].startsWith('-')) {
    throw new QualificationError(
      'INVALID_ARGS',
      'usage: tfhe-verify.mjs <receipt.json> [--expected-commit <sha>] [--expected-lockfile <sha256>] [--require-browsers <list>] [--check-repo] [--allow-dirty] [--require-clean]',
    );
  }
  const receiptPath = argv[0];
  let expectedCommit;
  let expectedLockfile;
  let requiredBrowsers = [];
  let allowDirty = false;
  let requireClean = false;
  let checkCurrentRepo = false;

  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--allow-dirty') allowDirty = true;
    else if (a === '--require-clean') requireClean = true;
    else if (a === '--check-repo') checkCurrentRepo = true;
    else if (a === '--expected-commit') {
      expectedCommit = argv[++i];
      if (!expectedCommit || !/^[0-9a-f]{40}$/.test(expectedCommit)) {
        throw new QualificationError('INVALID_ARGS', '--expected-commit requires 40-hex commit SHA');
      }
    } else if (a === '--expected-lockfile') {
      expectedLockfile = argv[++i];
      if (!expectedLockfile || !/^[0-9a-f]{64}$/.test(expectedLockfile)) {
        throw new QualificationError('INVALID_ARGS', '--expected-lockfile requires 64-hex SHA-256');
      }
    } else if (a === '--require-browsers') {
      const list = argv[++i];
      if (!list || list.startsWith('--')) {
        throw new QualificationError('INVALID_ARGS', '--require-browsers requires comma-separated names');
      }
      const rawTokens = list.split(',').map((s) => s.trim());
      if (rawTokens.length === 0 || rawTokens.some((tok) => tok === '')) {
        throw new QualificationError('INVALID_ARGS', '--require-browsers cannot contain empty browser names');
      }
      requiredBrowsers = rawTokens;
      for (const b of requiredBrowsers) {
        if (!SUPPORTED_BROWSERS.includes(b)) {
          throw new QualificationError('INVALID_ARGS', `unknown browser in --require-browsers: ${b}`);
        }
      }
    } else {
      throw new QualificationError('INVALID_ARGS', `unknown argument: ${a}`);
    }
  }
  if (requireClean && allowDirty) {
    throw new QualificationError('INVALID_ARGS', 'cannot combine --require-clean and --allow-dirty');
  }
  return {
    receiptPath,
    expectedCommit,
    expectedLockfile,
    requiredBrowsers,
    allowDirty,
    requireClean,
    checkCurrentRepo,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const opts = parseVerifyArgs(process.argv.slice(2));
    const res = verifyReceiptFile(opts.receiptPath, opts);
    process.stdout.write(`${JSON.stringify({ verified: true, runId: res.summary.runId, status: res.summary.status, digest: res.summary.receiptDigest })}\n`);
  } catch (err) {
    const code = err instanceof QualificationError ? err.code : 'VERIFY_FAILED';
    const { sanitizeDiagnostic } = await import('./tfhe-diagnostics.mjs');
    process.stderr.write(`${code}: ${sanitizeDiagnostic(err?.message ?? String(err))}\n`);
    process.exit(1);
  }
}
