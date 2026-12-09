#!/usr/bin/env node
// Verify a stress-replay results directory: `node scripts/stress/verify-results.mjs <resultsDir> [--allow-skipped]`.
// Exit 0 only for a complete, consistent, all-passing run; 1 for a clean but unsuccessful or incomplete run; 2 when the
// evidence itself is corrupt, truncated, inconsistent or unsafe to read; 64 for a usage error.
import { verifyResultsDir } from './results.mjs';

const args = process.argv.slice(2);
const allowSkipped = args.includes('--allow-skipped');
const rest = args.filter((argument) => argument !== '--allow-skipped');
if (rest.length !== 1 || rest[0].startsWith('-')) {
  process.stderr.write('usage: verify-results.mjs <resultsDir> [--allow-skipped]\n');
  process.exitCode = 64;
} else {
  const verdict = verifyResultsDir(rest[0], { allowSkipped });
  process.stdout.write(`${JSON.stringify(verdict)}\n`);
  process.exitCode = verdict.exitCode;
}
