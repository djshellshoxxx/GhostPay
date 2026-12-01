#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEATURES } from './registry.mjs';
import { PROFILES, parseOptions, selectFeatures, summarizeFeature, runBounded, childEnvironment } from './lib/runner.mjs';
import { interpretVitest, safeRepositoryFile } from './lib/evidence.mjs';

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0) throw new Error('SOURCE_IDENTITY_UNAVAILABLE');
  return result.stdout;
};
const runtimeDiff = () => hash(git('diff', 'HEAD', '--binary', '--', 'packages', 'apps', 'scripts', 'test-vectors',
  'package.json', 'package-lock.json', 'tsconfig.base.json'));
function outputFolder() {
  let cursor = root;
  for (const part of ['.integration-fixtures', 'feature-qualification']) {
    cursor = join(cursor, part);
    if (!existsSync(cursor)) mkdirSync(cursor);
    cursor = realpathSync(cursor);
    const offset = relative(root, cursor);
    if (offset.startsWith('..') || isAbsolute(offset)) throw new Error('OUTPUT_PATH_OUTSIDE_REPOSITORY');
  }
  return mkdtempSync(join(cursor, 'run-'));
}

function toolHashes(path = 'tools/feature-qualification', result = {}) {
  for (const entry of readdirSync(join(root, path), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink()) throw new Error('TOOL_SYMLINK_NOT_SUPPORTED');
    const name = `${path}/${entry.name}`;
    if (entry.isDirectory()) toolHashes(name, result);
    else if (/\.(?:mjs|ts|json)$/.test(name)) {
      if (Object.keys(result).length >= 200) throw new Error('TOOL_SOURCE_LIMIT');
      const file = safeRepositoryFile(root, name);
      if (statSync(file).size > 1024 * 1024) throw new Error('TOOL_SOURCE_LIMIT');
      result[name] = hash(readFileSync(file));
    }
  }
  return result;
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const selected = selectFeatures(FEATURES, options.features);
  if (options.list) {
    console.log(JSON.stringify({ features: FEATURES, profiles: PROFILES, completeness: 'No test-only run certifies completion' }, null, 2));
    return 0;
  }
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('NODE_22_REQUIRED');
  const limits = PROFILES[options.profile];
  const out = outputFolder();
  const source = {
    commit: git('rev-parse', 'HEAD').trim(), tree: git('rev-parse', 'HEAD^{tree}').trim(),
    dirty: git('status', '--porcelain', '--untracked-files=all').length > 0,
    trackedDiffSha256: hash(git('diff', 'HEAD', '--binary')),
    runtimeDiffSha256: runtimeDiff(),
    registrySha256: hash(readFileSync(safeRepositoryFile(root, 'tools/feature-qualification/registry.mjs'))),
    lockfileSha256: hash(readFileSync(safeRepositoryFile(root, 'package-lock.json'))),
    toolSourceSha256: toolHashes(),
  };
  const report = { schema: 'ghostpay.feature-qualification/v1', source, node: process.version,
    profile: options.profile, seed: options.seed, limits,
    network: 'No network permitted by these trusted synthetic campaigns; guard is not a hostile-code sandbox',
    completionStatus: 'unverified', startedAt: new Date().toISOString(), features: [] };
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  const overall = setTimeout(cancel, 15 * 60_000); overall.unref();
  try {
    for (const feature of selected) {
      const checks = [];
      for (const check of feature.checks) {
        if (controller.signal.aborted) { checks.push({ status: 'cancelled', assertions: 0 }); break; }
        let file;
        try { file = safeRepositoryFile(root, check.file); }
        catch { checks.push({ status: 'blocked', assertions: 0, reason: 'CAMPAIGN_ABSENT_OR_INVALID' }); continue; }
        const raw = join(out, `${feature.id}.vitest.json`);
        const vitest = safeRepositoryFile(root, 'node_modules/vitest/vitest.mjs');
        const child = await runBounded(process.execPath, [`--max-old-space-size=${limits.heapMiB}`, vitest, 'run', file,
          '--config', safeRepositoryFile(root, 'tools/feature-qualification/vitest.config.mjs'),
          '--testNamePattern', `^\\[${feature.id}\\] `, '--reporter=json', '--outputFile', raw], {
          cwd: root, timeoutMs: limits.timeoutMs, maxOutputBytes: 1024 * 1024, signal: controller.signal,
          env: childEnvironment(process.env, { ...limits, seed: options.seed }),
        });
        let interpreted = { status: 'blocked', assertions: 0, reason: 'REPORT_MISSING_OR_INVALID' };
        try {
          if (statSync(raw).size > 16 * 1024 * 1024) throw new Error('REPORT_TOO_LARGE');
          interpreted = interpretVitest(JSON.parse(readFileSync(raw, 'utf8')), check.tag);
        } catch { /* A missing, oversized or malformed report cannot establish success. */ }
        if (child.status !== 'passed') interpreted.status = child.status;
        checks.push({ ...interpreted, durationMs: child.durationMs, outputBytes: child.outputBytes,
          exitCode: child.exitCode, campaignSha256: hash(readFileSync(file)), file: check.file });
      }
      const summary = summarizeFeature(feature, checks);
      report.features.push(summary);
      console.log(`${feature.id}: tests=${summary.testStatus}; completion=unverified`);
      // Retain completed evidence even if a subsequent child/run is cancelled.
      writeFileSync(join(out, 'summary.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
      if (controller.signal.aborted) break;
    }
  } finally {
    clearTimeout(overall); process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
  }
  report.finishedAt = new Date().toISOString();
  report.selectedFeatures = selected.map((f) => f.id);
  report.cancelled = controller.signal.aborted;
  report.sourceChangedDuringRun = git('rev-parse', 'HEAD').trim() !== source.commit || runtimeDiff() !== source.runtimeDiffSha256 ||
    JSON.stringify(toolHashes()) !== JSON.stringify(source.toolSourceSha256);
  report.reproducibleCommittedRun = !source.dirty && !report.sourceChangedDuringRun;
  report.testStatus = report.features.some((f) => f.testStatus === 'failed') || report.cancelled ? 'failed'
    : report.sourceChangedDuringRun || report.features.length !== selected.length || report.features.some((f) => f.testStatus === 'blocked') ? 'blocked' : 'passed';
  writeFileSync(join(out, 'summary.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  console.log(`Evidence: ${relative(root, join(out, 'summary.json')).replaceAll('\\', '/')}`);
  return report.testStatus === 'failed' ? 1 : report.testStatus === 'blocked' ? 2 : 0;
}

try { process.exitCode = await main(); }
catch { console.error('QUALIFICATION_CONFIG_OR_INFRASTRUCTURE_ERROR: inspect local setup; no completion evidence established'); process.exitCode = 2; }
