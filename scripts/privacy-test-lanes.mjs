#!/usr/bin/env node
// Local, source-bound privacy test lanes. A green lane is not feature completion or an audit.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

/** Fail closed on partial, skipped, empty, or internally inconsistent Vitest reports. */
export function validateTestReport(report, filters, testNamePattern) {
  const pattern = testNamePattern === undefined ? undefined : new RegExp(testNamePattern);
  if (report?.success !== true || !Number.isSafeInteger(report.numTotalTests) || report.numTotalTests < 1
    || report.numFailedTests !== 0 || report.numTodoTests !== 0
    || !Number.isSafeInteger(report.numPendingTests) || report.numPendingTests < 0
    || (!pattern && report.numPendingTests !== 0)
    || report.numPassedTests + report.numPendingTests !== report.numTotalTests || !Array.isArray(report.testResults)
    || report.testResults.length === 0) throw new Error('Required tests failed, were skipped, or did not run');
  let count = 0, passed = 0, selected = 0, excluded = 0;
  const selectedFiles = [];
  for (const file of report.testResults) {
    if (file.status !== 'passed' || typeof file.name !== 'string' || !Array.isArray(file.assertionResults)
      || file.assertionResults.length === 0) {
      throw new Error('A required test file did not complete every assertion');
    }
    let fileSelected = 0;
    for (const assertion of file.assertionResults) {
      if (!['passed', 'pending', 'skipped'].includes(assertion.status)) throw new Error('Invalid assertion outcome');
      if (assertion.status === 'passed') passed++;
      if (!pattern || pattern.test(assertion.fullName ?? assertion.title ?? '')) {
        if (assertion.status !== 'passed') throw new Error('A selected required assertion was skipped');
        selected++; fileSelected++;
      } else excluded++;
    }
    if (fileSelected) selectedFiles.push(file.name);
    count += file.assertionResults.length;
  }
  if (count !== report.numTotalTests || passed !== report.numPassedTests) throw new Error('Assertion counts do not match the report totals');
  if (selected === 0) throw new Error('No selected assertions executed');
  for (const filter of filters) {
    if (!selectedFiles.some(name => name.replaceAll('\\', '/').includes(filter))) {
      throw new Error(`Required test filter did not execute: ${filter}`);
    }
  }
  return { passed: selected, files: selectedFiles, skipped: 0, ...(pattern ? { excluded } : {}) };
}

export function summarizeLane(lane, groups, before, after) {
  const status = before !== after ? 'source-changed' : groups.length === 0 ? 'blocked'
    : groups.every(group => group.status === 'passed') ? 'passed' : 'failed';
  return { lane, status, assertionsPassed: groups.reduce((n, group) => n + (group.passed ?? 0), 0),
    featureComplete: false, securityCertified: false,
    meaning: 'Bounded local regression/stress evidence only; see separate completion gates and qualification gaps.' };
}

/** Hash current source, including uncommitted tests; an unchanged HEAD alone is insufficient. */
export function sourceSnapshot(repo) {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const names = [...new Set(execFileSync('git', ['ls-files', '-c', '-o', '--exclude-standard', '-z'],
    { cwd: repo, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\0').filter(Boolean))].sort();
  const inputs = names.filter(name => /^(packages|apps|scripts|test-vectors|\.github)\//.test(name)
    && (/\.(?:[cm]?js|tsx?|json|sol|circom|ya?ml|sha256)$/.test(name) || name.endsWith('/ceremony/transcript.txt') || name.endsWith('/SHA256SUMS'))
    || ['package.json', 'package-lock.json', 'eslint.config.js', 'tsconfig.json', 'tsconfig.base.json'].includes(name));
  const entries = inputs.map(name => ({ path: name, sha256: existsSync(join(repo, name)) ? sha(readFileSync(join(repo, name))) : 'deleted' }));
  return { head, sha256: sha(JSON.stringify(entries)), files: entries.length, inputs: entries };
}

/** Compile declared workspace dependencies before tests can resolve their ignored dist entries. */
export function buildTestDependencies(repo, workspace, output, built = new Set()) {
  const index = new Map();
  for (const base of ['packages', 'apps']) for (const name of readdirSync(join(repo, base))) {
    const path = join(base, name), manifest = join(repo, path, 'package.json');
    if (existsSync(manifest)) { const pkg = JSON.parse(readFileSync(manifest, 'utf8')); index.set(pkg.name, { path, pkg }); }
  }
  const target = JSON.parse(readFileSync(join(repo, workspace, 'package.json'), 'utf8'));
  const visiting = new Set();
  const visit = (name, buildSelf = true) => {
    if (built.has(name)) return;
    if (visiting.has(name)) throw new Error('Workspace dependency cycle');
    const item = index.get(name); if (!item) return;
    visiting.add(name);
    for (const dep of Object.keys({ ...item.pkg.dependencies, ...item.pkg.devDependencies, ...item.pkg.optionalDependencies }).sort()) visit(dep);
    visiting.delete(name);
    if (buildSelf && item.pkg.scripts?.build) {
      const result = spawnSync('npm', ['run', 'build', '--workspace', name], { cwd: repo, encoding: 'utf8',
        timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
      writeFileSync(join(output, `build-${name.replaceAll(/[^a-zA-Z0-9_-]/g, '_')}.log`), `${result.stdout ?? ''}${result.stderr ?? ''}`);
      if (result.error || result.status !== 0) throw new Error(`Workspace build did not pass: ${name}`);
    }
    built.add(name);
  };
  // Web tests import relayer source for compatibility tests although it is not a web runtime dependency.
  if (workspace === 'apps/web') visit('@ghostpay/relayer-guard');
  visit(target.name, workspace !== 'apps/web');
}

export function buildSnapshot(repo) {
  const entries = [];
  const walk = path => {
    if (!existsSync(path)) return;
    for (const name of readdirSync(path).sort()) {
      const file = join(path, name);
      if (statSync(file).isDirectory()) walk(file);
      else if (/\.(?:[cm]?js|json|wasm|zkey|r1cs)$/.test(name)) entries.push({ path: file.slice(repo.length + 1), sha256: sha(readFileSync(file)) });
    }
  };
  for (const name of readdirSync(join(repo, 'packages')).sort()) walk(join(repo, 'packages', name, 'dist'));
  walk(join(repo, 'packages', 'pool-circuits', 'build'));
  for (const name of ['contracts', 'pool-contracts', 'payer-hiding-contracts']) walk(join(repo, 'packages', name, 'out'));
  return { sha256: sha(JSON.stringify(entries)), files: entries.length, inputs: entries };
}

function parseArgs(args) {
  const lane = args.shift();
  const out = { lane, repo: resolve(HERE, '..'), mode: 'functional', output: undefined };
  while (args.length) {
    const flag = args.shift();
    if (flag === '--stress') out.mode = 'stress';
    else if (flag === '--repo' || flag === '--out') {
      const value = args.shift();
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
      out[flag === '--repo' ? 'repo' : 'output'] = resolve(value);
    } else throw new Error(`Unknown option: ${flag}`);
  }
  return out;
}

async function main() {
  const registryPath = join(HERE, 'privacy-test-lanes.json');
  const registryBytes = readFileSync(registryPath);
  const runnerBytes = readFileSync(fileURLToPath(import.meta.url));
  const registry = JSON.parse(registryBytes.toString('utf8'));
  const args = parseArgs(process.argv.slice(2));
  if (args.lane === 'list' || args.lane === undefined) {
    for (const [id, lane] of Object.entries(registry.lanes)) console.log(`${id}\t${lane.title}`);
    return;
  }
  const lane = registry.lanes[args.lane];
  if (!lane) throw new Error('Unknown lane; run with list to see the separate suites');
  const groups = lane[args.mode];
  if (!Array.isArray(groups) || groups.length === 0) throw new Error('No required tests are registered for this lane/mode');
  const output = args.output ?? join(args.repo, '.privacy-test-results', `${args.lane}-${args.mode}`);
  mkdirSync(output, { recursive: true });
  rmSync(join(output, 'summary.json'), { force: true });
  const before = sourceSnapshot(args.repo);
  const results = [];
  const built = new Set();
  for (const [i, group] of groups.entries()) {
    const cwd = join(args.repo, group.workspace);
    const reportPath = join(output, `group-${i + 1}.json`);
    const vitest = join(args.repo, 'node_modules/vitest/vitest.mjs');
    if (!existsSync(vitest) || !existsSync(join(cwd, 'package.json'))) throw new Error('Install the pinned workspace dependencies first');
    buildTestDependencies(args.repo, group.workspace, output, built);
    const buildBefore = buildSnapshot(args.repo);
    rmSync(reportPath, { force: true });
    const argv = [vitest, 'run', ...group.filters, '--maxWorkers=1', '--no-file-parallelism',
      '--reporter=json', `--outputFile=${reportPath}`, '--coverage=false'];
    if (group.testNamePattern) argv.push('--testNamePattern', group.testNamePattern);
    const started = performance.now();
    const child = spawnSync(process.execPath, argv, { cwd, env: { ...process.env,
      ...(group.env ?? {}), CI: 'true' }, encoding: 'utf8', timeout: group.timeoutMs ?? 600_000,
      maxBuffer: 32 * 1024 * 1024 });
    const log = `${child.stdout ?? ''}${child.stderr ?? ''}`;
    writeFileSync(join(output, `group-${i + 1}.log`), log);
    let validated;
    let failure;
    try {
      if (child.error || child.status !== 0) throw new Error('Test process failed or exceeded its bounded time budget');
      validated = validateTestReport(JSON.parse(readFileSync(reportPath, 'utf8')), group.filters, group.testNamePattern);
      if (buildSnapshot(args.repo).sha256 !== buildBefore.sha256) throw new Error('Compiled dependency bytes changed during the test');
    } catch (error) { failure = error.message; }
    const result = { workspace: group.workspace, filters: group.filters, command: [process.execPath, ...argv],
      exitCode: child.status, durationMs: Math.round(performance.now() - started),
      build: buildBefore, status: failure ? 'failed' : 'passed', ...validated, ...(failure ? { failure } : {}) };
    results.push(result);
    console.log(`${args.lane}/${args.mode}: ${group.workspace}: ${result.status}${validated ? ` (${validated.passed} assertions, zero required skips, ${validated.excluded ?? 0} intentionally excluded)` : ''}`);
  }
  const after = sourceSnapshot(args.repo);
  const summary = { schema: 'ghostpay.privacy-test-lane/v1', ...summarizeLane(args.lane, results, before.sha256, after.sha256),
    title: lane.title, mode: args.mode, node: process.version, platform: `${process.platform}-${process.arch}`,
    registrySha256: sha(registryBytes), runnerSha256: sha(runnerBytes),
    source: before, sourceAfter: { head: after.head, sha256: after.sha256 }, groups: results,
    stressDefinition: lane.stressDefinition ?? 'Deterministic cases and budgets are documented in the selected source files.' };
  if (sha(registryBytes) !== sha(readFileSync(registryPath)) || sha(runnerBytes) !== sha(readFileSync(fileURLToPath(import.meta.url)))) summary.status = 'runner-changed';
  writeFileSync(join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(`Result: ${summary.status}; ${summary.assertionsPassed} assertions. Completion/security certification: not established.`);
  if (summary.status !== 'passed') process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
