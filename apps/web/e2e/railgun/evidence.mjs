#!/usr/bin/env node
// Turns the JSON report of `npm run test:e2e:railgun -w @ghostpay/web` into evidence/railgun-browser.json. The file holds
// the results and what they were made from, and nothing from a page: no address, no amount, no error text.
//
//   node apps/web/e2e/railgun/evidence.mjs [--allow-dirty] [--report <file>] [--out <file>]
//
// It refuses a report from another commit, a report or a tree with changes (unless --allow-dirty), and a report in which
// a required spec is missing or did not pass.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../../..');
const EVIDENCE = 'apps/web/e2e/railgun/evidence/';

const range = (prefix, from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${String(from + i).padStart(2, '0')}`);
/** Every spec that a complete run has, with the projects that have to run it. */
export const REQUIRED = [
  ...[...range('RT-E', 1, 8), ...range('RT-R', 2, 5), ...range('RT-S', 7, 9), 'ASMV-F1', 'ASMV-F2', 'ASMV-F3', 'V3-ASM-F2'].map((id) => ({ id, projects: ['railgun-desktop'] })),
  { id: 'RT-E09', projects: ['railgun-desktop', 'railgun-pixel-7', 'railgun-iphone-se', 'railgun-ipad-mini', 'railgun-pixel-7-arabic'] },
];

const specsOf = (suite) => [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(specsOf)];

/**
 * @param {object} report The JSON report of Playwright.
 * @param {{ head: string, changed: readonly string[], allowDirty: boolean }} now
 * @returns {{ evidence: object, problems: string[] }} `problems` is empty when the run is complete and passed.
 */
export function makeEvidence(report, { head, changed, allowDirty }) {
  const problems = [];
  const run = report.config?.metadata?.railgun ?? {};
  if (run.commit !== head) problems.push(`the report is from commit ${String(run.commit)}, and HEAD is ${head}`);
  const dirty = run.dirty !== false || changed.length > 0;
  if (dirty && !allowDirty) problems.push(`the tree has changes${run.dirty === false ? '' : ' in the run'}: ${changed.slice(0, 5).join(', ') || 'see the run'}`);
  if (!/^[0-9a-f]{64}$/.test(String(run.runtimeManifestSha256))) problems.push('the report names no runtime build');
  for (const e of report.errors ?? []) problems.push(`the run has an error: ${String(e.message).split('\n')[0].slice(0, 120)}`);

  const facts = { browser: new Set(), 'contract-build': new Set() };
  const results = (report.suites ?? []).flatMap(specsOf).flatMap((spec) => spec.tests.map((test) => {
    const last = test.results.at(-1);
    for (const a of test.annotations ?? []) if (a.type in facts) facts[a.type].add(a.description);
    // A test that is expected to fail names a known defect. It counts as such and never as passed.
    const known = test.expectedStatus === 'failed';
    const result = test.status !== 'expected' ? (known ? 'known defect is gone' : last?.status ?? 'not-run') : known ? 'known-defect' : last?.status ?? 'not-run';
    return { id: /^([A-Z0-9]+(?:-[A-Z0-9]+)+):/.exec(spec.title)?.[1] ?? null, title: spec.title, project: test.projectName, result, durationMs: last?.duration ?? 0 };
  }));
  for (const { id, projects } of REQUIRED) {
    for (const project of projects) if (!results.some((r) => r.id === id && r.project === project)) problems.push(`${id} did not run in ${project}`);
  }
  for (const r of results) if (r.result !== 'passed' && r.result !== 'known-defect') problems.push(`${r.title} (${r.project}): ${r.result}`);
  const one = (name) => {
    const [value, ...more] = facts[name];
    if (value === undefined || more.length > 0) problems.push(`the report names ${value === undefined ? 'no' : 'more than one'} ${name}`);
    return value ?? '';
  };
  const [browser, version] = one('browser').split(' ');
  const [implementationCodeHash, build] = one('contract-build').split(/ (.*)/s);
  return {
    problems,
    evidence: {
      format: 'ghostpay-railgun-browser/1', commit: run.commit ?? null, dirty, startedAt: report.stats?.startTime ?? null, durationMs: Math.round(report.stats?.duration ?? 0),
      playwright: report.config?.version ?? null, browser: { name: browser, version }, chain: 'anvil 31337, test tokens only', runtimeManifestSha256: run.runtimeManifestSha256 ?? null,
      contracts: { implementationCodeHash, build },
      counts: { passed: results.filter((r) => r.result === 'passed').length, knownDefects: results.filter((r) => r.result === 'known-defect').length, other: results.filter((r) => !['passed', 'known-defect'].includes(r.result)).length },
      results,
    },
  };
}

function main(args) {
  const valueOf = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : resolve(args[i + 1] ?? ''); };
  const git = (...a) => execFileSync('git', ['-C', REPO, ...a], { encoding: 'utf8' });
  const changed = git('status', '--porcelain', '--untracked-files=all').split('\n').filter((l) => l !== '').map((l) => l.slice(3)).filter((f) => !f.startsWith(EVIDENCE));
  const report = JSON.parse(readFileSync(valueOf('--report', join(REPO, 'apps/web/test-results/railgun/report.json')), 'utf8'));
  const { evidence, problems } = makeEvidence(report, { head: git('rev-parse', 'HEAD').trim(), changed, allowDirty: args.includes('--allow-dirty') });
  if (problems.length > 0) {
    console.error(`No evidence was written:\n${problems.map((p) => ` - ${p}`).join('\n')}`);
    return 1;
  }
  const out = valueOf('--out', join(HERE, 'evidence/railgun-browser.json'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`${out}: ${evidence.counts.passed} passed, ${evidence.counts.knownDefects} known defects, commit ${evidence.commit}${evidence.dirty ? ' (dirty)' : ''}`);
  return 0;
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
