#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEATURES } from './registry.mjs';
import { MUTATIONS, normalizeSource, applyMutation, assessSensitivity, countAssertionFailures } from './lib/mutations.mjs';
import { childEnvironment, runBounded } from './lib/runner.mjs';
import { interpretVitest, safeRepositoryFile } from './lib/evidence.mjs';

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hash = (data) => createHash('sha256').update(data).digest('hex');
function directory() {
  let path = root;
  for (const segment of ['.integration-fixtures', 'feature-qualification']) {
    path = join(path, segment);
    if (!existsSync(path)) mkdirSync(path);
    path = realpathSync(path);
    const offset = relative(root, path);
    if (offset.startsWith('..') || isAbsolute(offset)) throw new Error('VALIDATION_OUTPUT_OUTSIDE_REPOSITORY');
  }
  return mkdtempSync(join(path, 'mutation-'));
}
const read = (path) => readFileSync(safeRepositoryFile(root, path));
const snapshot = () => Object.fromEntries(MUTATIONS.map((m) => [m.source, hash(read(m.source))]));
const toolFiles = ['validate-tools.mjs', 'mutation.config.mjs', 'vitest.config.mjs', 'registry.mjs',
  'lib/mutations.mjs', 'lib/runner.mjs', 'lib/evidence.mjs', 'lib/no-network.ts', 'campaigns/shared.ts',
  ...new Set(FEATURES.flatMap((feature) => (feature.checks ?? []).map((check) => check.file.replace('tools/feature-qualification/', ''))))];

async function main() {
  if (process.argv.length !== 2) throw new Error('VALIDATION_NO_ARGUMENTS');
  const folder = directory(); const run = relative(join(root, '.integration-fixtures', 'feature-qualification'), folder);
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (head.status !== 0) throw new Error('VALIDATION_SOURCE_UNAVAILABLE');
  const before = snapshot();
  const report = { schema: 'ghostpay.tool-mutation-sensitivity/v1', commit: head.stdout.trim(),
    node: process.version, seed: 'tool-sensitivity-20261201', startedAt: new Date().toISOString(),
    sourceDiskSha256: before, cases: [], status: 'incomplete', mutationTargetsUnchanged: false };
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  report.toolSha256 = Object.fromEntries(toolFiles.map((file) => [file, hash(read(`tools/feature-qualification/${file}`))]));
  report.lockfileSha256 = hash(read('package-lock.json'));
  const timer = setTimeout(cancel, 15 * 60_000); timer.unref();
  try {
    for (const mutation of MUTATIONS) {
      const feature = FEATURES.find((f) => f.id === mutation.feature);
      const check = feature.checks[0];
      const result = { id: mutation.id, feature: feature.id, healthyPassed: false, mutantDetected: false, verdict: 'blocked' };
      let healthy;
      for (const id of ['none', mutation.id]) {
        if (controller.signal.aborted) break;
        const raw = join(folder, `${mutation.id}.${id}.vitest.json`);
        const processResult = await runBounded(process.execPath, ['--max-old-space-size=768',
          safeRepositoryFile(root, 'node_modules/vitest/vitest.mjs'), 'run', safeRepositoryFile(root, check.file),
          '--config', safeRepositoryFile(root, 'tools/feature-qualification/mutation.config.mjs'),
          '--testNamePattern', `^\\[${feature.id}\\] `, '--reporter=json', '--outputFile', raw], {
          cwd: root, timeoutMs: 180_000, maxOutputBytes: 1024 * 1024, signal: controller.signal,
          env: { ...childEnvironment(process.env, { seed: report.seed, cases: 32, stress: 16, schedules: 16 }),
            GP_TOOL_VALIDATION_RUN: run, GP_TOOL_MUTATION: id },
        });
        let evidence = { status: 'blocked', assertions: 0, failedAssertions: 0 };
        try {
          if (statSync(raw).size > 16 * 1024 * 1024) throw new Error('VALIDATION_REPORT_LIMIT');
          const parsed = JSON.parse(readFileSync(raw, 'utf8'));
          evidence = { ...interpretVitest(parsed, check.tag), failedAssertions: countAssertionFailures(parsed, check.tag) };
        } catch { /* No assertion evidence means no sensitivity claim. */ }
        if (id === 'none') {
          healthy = { ...evidence, processStatus: processResult.status };
          result.healthyPassed = processResult.status === 'passed' && evidence.status === 'passed';
          result.baselineProcessStatus = processResult.status;
          result.baselineAssertions = evidence.assertions;
          result.baselineDurationMs = processResult.durationMs;
          if (!result.healthyPassed) break;
        }
        else {
          let applied = false;
          try {
            const marker = JSON.parse(readFileSync(join(folder, `${id}.applied.json`), 'utf8'));
            const source = read(mutation.source).toString('utf8');
            const originalSha256 = hash(normalizeSource(source));
            const mutatedSha256 = hash(applyMutation(id, source));
            applied = marker.id === id && marker.originalSha256 === originalSha256 && marker.mutatedSha256 === mutatedSha256;
            result.expectedMutationSha256 = mutatedSha256;
          } catch { /* A parser/import crash or a missing transform is not a killed mutant. */ }
          result.verdict = assessSensitivity(healthy, { ...evidence, processStatus: processResult.status }, applied);
          result.mutantDetected = result.verdict === 'detected';
          result.assertionFailures = evidence.failedAssertions;
          result.mutantProcessStatus = processResult.status;
          result.mutantDurationMs = processResult.durationMs;
        }
      }
      report.cases.push(result);
      console.log(`${mutation.id}: healthy=${result.healthyPassed}; detected=${result.mutantDetected}`);
      writeFileSync(join(folder, 'sensitivity.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
      if (controller.signal.aborted || result.verdict === 'blocked') break;
    }
  } finally {
    clearTimeout(timer); process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
  }
  report.mutationTargetsUnchanged = JSON.stringify(before) === JSON.stringify(snapshot());
  report.finishedAt = new Date().toISOString();
  report.status = !report.mutationTargetsUnchanged || report.cases.some((r) => r.verdict === 'missed') ? 'failed'
    : !controller.signal.aborted && report.cases.length === MUTATIONS.length && report.cases.every((r) => r.mutantDetected) ? 'passed' : 'blocked';
  writeFileSync(join(folder, 'sensitivity.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  console.log(`Evidence: ${relative(root, join(folder, 'sensitivity.json')).replaceAll('\\', '/')}`);
  return report.status === 'passed' ? 0 : report.status === 'blocked' ? 2 : 1;
}
try { process.exitCode = await main(); }
catch { console.error('TOOL_SENSITIVITY_BLOCKED: no mutation-sensitivity claim established'); process.exitCode = 2; }
