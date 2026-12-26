// The path-filtered qualification workflows: which change starts which of them, that drafts and superseded pushes cost
// nothing, and that every test they no longer repeat still runs somewhere. Table-driven and read from the workflow
// text, so a filter is tested here and not on hosted runners. ci.yml and its plan are not covered here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { internalDeps, loadRepo } from '../agent/workspaces.mjs';
import { jobKey, jobsOf, needsOf, pathsMatch, readWorkflow, root, startsOnPullRequest, trigger } from './workflow-model.mjs';

const FILES = {
  integration: 'integration.yml',
  beta: 'beta-acceptance.yml',
  mobile: 'mobile-browser-qualification.yml',
  tor: 'tor-browser-compatibility.yml',
  cli: 'cli-operator.yml',
  analysis: 'contract-analysis.yml',
  p13chrome: 'p13-settlement-browser.yml',
  p13tfhe: 'p13-tfhe-qualification.yml',
};
const workflows = Object.fromEntries(Object.entries(FILES).map(([k, f]) => [k, readWorkflow(f)]));
const started = (files, action = 'ready_for_review') => Object.keys(FILES).filter((k) => startsOnPullRequest(workflows[k], { action, files }));

test('path filter model: the last matching pattern wins and one included file is enough', () => {
  const paths = ['packages/**', '!**/*.md', 'packages/a/KEEP.md'];
  for (const [files, expected] of [
    [['packages/a/x.ts'], true], [['packages/a/README.md'], false], [['packages/a/KEEP.md'], true],
    [['README.md'], false], [['packages/a/README.md', 'packages/b/x.ts'], true], [[], false],
  ]) assert.equal(pathsMatch(paths, files), expected, files.join());
  assert.equal(pathsMatch(['a/*.ts'], ['a/b/x.ts']), false, '* stays inside one directory');
});

test('a pull request that is ready starts only the qualifications its files need', () => {
  for (const [file, expected] of [
    ['docs/README.md', []],
    ['apps/web/README.md', []],
    ['apps/web/src/App.tsx', ['beta']],
    ['apps/web/src/lib/invoice.test.ts', []],
    ['apps/web/src/views/CreateInvoice.tsx', ['beta', 'tor']],
    ['apps/web/src/views/Settings.tsx', ['beta', 'tor']],
    ['apps/web/src/views/SellerKeys.tsx', ['beta', 'mobile']],
    ['apps/web/e2e/devices.spec.ts', ['mobile']],
    ['apps/web/e2e/devnet-journey.spec.ts', ['beta']],
    ['apps/web/e2e/receipt-c10.spec.ts', []],
    ['apps/relayer/src/server.ts', ['beta']],
    ['packages/core-crypto/src/stealth.ts', ['beta', 'cli']],
    ['packages/core-crypto/src/stealth.test.ts', []],
    ['packages/ux-core/src/index.ts', []],
    ['packages/cli/src/bin.ts', ['beta', 'cli']],
    ['packages/cli/src/c04.backupRecovery.test.ts', ['cli']],
    ['packages/btc-silent-payments/src/index.ts', ['integration', 'beta', 'cli']],
    ['packages/contracts/src/GhostPayRouter.sol', ['beta', 'analysis']],
    ['packages/contracts/test/Ordinary.t.sol', []],
    ['packages/contracts/test/MythrilRouter.t.sol', ['analysis']],
    ['packages/contracts/test/utils/ERC5564Announcer.sol', ['beta', 'analysis']],
    ['packages/contracts/script/devnet/DeployDevnet.s.sol', ['beta']],
    ['packages/payer-hiding-contracts/src/X.sol', []],
    // Canceled FHE and frozen P14 start nothing but their own qualification.
    ['packages/confidential-contracts/contracts/X.sol', []],
    ['packages/pool-contracts/src/X.sol', []],
    ['packages/pool-sdk/src/index.ts', []],
    ['packages/confidential-amounts/src/abi.ts', ['p13chrome', 'p13tfhe']],
    ['packages/confidential-amounts/src/future/p13/settlement/evidence.test.ts', ['p13chrome']],
    ['docs/future/modules/P13-confidential-amounts/evidence/continuation-20261204.json', ['p13tfhe']],
    ['infra/integration/docker-compose.yml', ['integration']],
    ['scripts/devnet/e2e.mjs', ['integration', 'beta']],
    ['package-lock.json', ['beta', 'mobile', 'cli']],
    ['.github/workflows/ci.yml', []],
    ['.github/workflows/nightly.yml', []],
    ['.github/workflows/release.yml', []],
  ]) assert.deepEqual(started([file]), expected, file);
});

test('each workflow starts on its own file and on every listed path that has no wildcard', () => {
  for (const [k, wf] of Object.entries(workflows)) {
    assert.ok(started([`.github/workflows/${FILES[k]}`]).includes(k), k);
    for (const p of trigger(wf, 'pull_request').paths.filter((x) => !/[*!]/.test(x))) {
      assert.ok(readFileSync(join(root, p)).length > 0, `${k}: ${p} exists`);
      assert.ok(started([p]).includes(k), `${k}: ${p}`);
    }
  }
});

test('the filters cover the whole workspace closure of what the workflow builds', () => {
  const { workspaces } = loadRepo(root);
  const edges = internalDeps(workspaces);
  const closure = (roots) => {
    const seen = new Set();
    for (const stack = [...roots]; stack.length;) {
      const loc = stack.pop();
      if (!seen.has(loc)) { seen.add(loc); stack.push(...edges.get(loc)); }
    }
    return seen;
  };
  for (const [k, roots] of [['beta', ['apps/web', 'apps/relayer', 'packages/cli']], ['cli', ['packages/cli']]]) {
    const needed = closure(roots);
    for (const { location } of workspaces) for (const f of ['src/x.ts', 'package.json']) {
      assert.equal(started([`${location}/${f}`]).includes(k), needed.has(location), `${k}: ${location}/${f}`);
    }
  }
});

test('the mobile filter covers every spec the mobile project runs and the e2e helpers they import', () => {
  const dir = 'apps/web/e2e';
  const config = readFileSync(join(root, 'apps/web/playwright.mobile.config.ts'), 'utf8');
  const patterns = [...config.matchAll(/\/((?:[^/\n]|\\\/)+\\\.spec\\\.ts\$)\//g)].map((m) => new RegExp(m[1]));
  const specs = readdirSync(join(root, dir)).filter((f) => patterns.some((p) => p.test(f)));
  assert.ok(specs.length >= 8, specs.join());
  const seen = new Set();
  for (const stack = specs.map((f) => `${dir}/${f}`); stack.length;) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, rel] of readFileSync(join(root, file), 'utf8').matchAll(/(?:from|import)\s*\(?'(\.\/[^']+)'/g)) {
      const found = ['', '.ts', '.mjs'].map((e) => join(dir, rel) + e).find((p) => existsSync(join(root, p)));
      assert.ok(found, `${file} imports ${rel}`);
      stack.push(found);
    }
  }
  assert.ok(seen.has(`${dir}/flowMocks.ts`));
  assert.deepEqual([...seen].filter((f) => !started([f]).includes('mobile')), []);
});

test('drafts start no job; ready for review starts all of them', () => {
  for (const [k, wf] of Object.entries(workflows)) {
    assert.deepEqual(trigger(wf, 'pull_request').types, ['opened', 'synchronize', 'reopened', 'ready_for_review'], k);
    assert.notEqual(trigger(wf, 'workflow_dispatch'), null, `${k}: manual run`);
    const jobs = jobsOf(wf);
    for (const [id, body] of Object.entries(jobs)) {
      const held = needsOf(body).length > 0 && jobKey(body, 'if') === undefined; // skipped together with the job it needs
      if (!held) assert.equal(jobKey(body, 'if'), "github.event_name != 'pull_request' || github.event.pull_request.draft == false", `${k}: ${id}`);
    }
  }
});

test('a newer push cancels the superseded pull request run and nothing else', () => {
  const groups = new Set();
  for (const [k, wf] of Object.entries(workflows)) {
    const m = /\nconcurrency:\n {2}group: (.+)\n {2}cancel-in-progress: (.+)\n/.exec(wf);
    assert.ok(m, k);
    assert.equal(m[2], "${{ github.event_name == 'pull_request' }}", k);
    // One group per pull request. Every other run has its own group: a shared one would drop a run that is still queued.
    assert.match(m[1], /^[a-z0-9-]+-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}$/, k);
    groups.add(m[1]);
  }
  assert.equal(groups.size, Object.keys(FILES).length, 'no two workflows share a group');
});

test('what a pull request no longer starts still runs every night', () => {
  for (const k of ['integration', 'p13chrome', 'p13tfhe']) assert.match(workflows[k], /\n {2}schedule:\n {4}- cron: /, k);
  assert.match(workflows.integration, /SUITES: \$\{\{ inputs\.suites \|\| 'evm,btc,solana' \}\}/, 'the nightly runs every suite');
  assert.match(readWorkflow('nightly.yml'), /uses: \.\/\.github\/workflows\/contract-analysis\.yml/);
});

test('tests dropped here as duplicates are part of a suite that ci.yml runs', () => {
  // CLI: three steps are skipped on Linux pull requests only. The compiled-CLI tests exist nowhere else and always run.
  const steps = workflows.cli.split(/\n(?= {6}- )/).slice(1);
  const step = (command) => steps.find((s) => s.includes(`run: ${command}`));
  for (const c of ['npm run test:cli-build', 'npm run typecheck -w @ghostpay/cli', 'npm test -w @ghostpay/cli -- --maxWorkers=2']) {
    assert.match(step(c), /- if: runner\.os != 'Linux' \|\| github\.event_name != 'pull_request'\n/, c);
  }
  for (const c of ['npm run build:cli', 'npm run test:compiled -w @ghostpay/cli']) assert.doesNotMatch(step(c), /\bif:/, c);
  assert.match(workflows.cli, /os: \[ubuntu-24\.04, windows-latest, macos-latest\]/);
  const ci = readWorkflow('ci.yml');
  assert.match(ci, /node --test [^\n]*scripts\/tests\/\*\.test\.mjs/, 'build-cli.test.mjs');
  assert.match(ci, /run: npm run typecheck\n/);
  // TFHE qualification: its Node tests are the first half of the package's own test script.
  const script = JSON.parse(readFileSync(join(root, 'packages/confidential-amounts/package.json'), 'utf8')).scripts.test;
  assert.deepEqual(workflows.p13tfhe.match(/node --test .+/g), ['node --test packages/confidential-amounts/qualification/tfhe-reconcile.test.mjs'], 'only the evidence check stays');
  for (const t of ['tfhe-prng', 'tfhe-diagnostics', 'tfhe-provenance', 'tfhe-result', 'tfhe-checkpoint', 'tfhe-browser', 'tfhe-summary', 'tfhe-runner',
    'tfhe-reconcile', 'tfhe-functional', 'tfhe-security', 'tfhe-fuzz', 'tfhe-stress', 'chromium-path', 'browser-artifacts/verify']) {
    assert.ok(script.includes(`qualification/${t}.test.mjs`), t);
  }
});

test('Tor qualification builds the site once and tests exactly that artifact on both origins', () => {
  const jobs = jobsOf(workflows.tor);
  assert.equal(workflows.tor.split('scripts/pages/build-pages.sh').length - 1, 1);
  assert.match(jobs.site, /name: tor-pages-site\n {10}path: \$\{\{ runner\.temp \}\}\/tor-pages\/site\n {10}include-hidden-files: true\n {10}if-no-files-found: error/);
  assert.deepEqual(needsOf(jobs.qualify), ['site']);
  assert.match(jobs.qualify, /download-artifact@[0-9a-f]{40} # v\S+\n {8}with:\n {10}name: tor-pages-site\n {10}path: \$\{\{ runner\.temp \}\}\/tor-pages\/site\n/);
  assert.match(jobs.qualify, /origin: \[pages-https, onion\]/);
});
