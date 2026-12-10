#!/usr/bin/env node
/**
 * Non-destructive critical-guard mutation runner for GP-SYSTEM-INVARIANTS-A.
 * Executes the 12-mutant critical-guard suite without touching any production
 * file in the working tree and prints a structured JSON summary.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const webDir = resolve(root, 'apps/web');
const vitestBin = resolve(root, 'node_modules/.bin/vitest');
const tmp = mkdtempSync(join(tmpdir(), 'gp-sysinv-mut-'));
const outFile = join(tmp, 'mutation-report.json');

try {
  const start = Date.now();
  execFileSync(
    vitestBin,
    ['run', 'src/test/system-invariants/mutation.test.ts', '--reporter=json', `--outputFile=${outFile}`],
    { cwd: webDir, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const elapsedMs = Date.now() - start;
  const parsed = JSON.parse(readFileSync(outFile, 'utf8'));
  const assertions = parsed.testResults.flatMap((f) => f.assertionResults);
  const mutantAssertions = assertions.filter((a) => a.title.startsWith('kills mutant '));
  const killed = mutantAssertions.filter((a) => a.status === 'passed').length;
  const survived = mutantAssertions.filter((a) => a.status !== 'passed').length;

  const summary = {
    timestamp: new Date().toISOString(),
    suite: 'apps/web/src/test/system-invariants/mutation.test.ts',
    totalMutants: mutantAssertions.length,
    killed,
    survived,
    killRatePercent: mutantAssertions.length === 0 ? 0 : Math.round((killed / mutantAssertions.length) * 1000) / 10,
    elapsedMs,
    mutants: mutantAssertions.map((a) => ({ title: a.title, status: a.status })),
  };

  console.log(JSON.stringify(summary, null, 2));
  process.exit(survived === 0 && killed > 0 ? 0 : 1);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
