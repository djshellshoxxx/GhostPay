// The CI plan (.github/actions/ci-plan) and the ci.yml jobs that follow it. Table-driven over changed-file scenarios, so
// a change to the selection is tested here and not on hosted runners. No network and no npm: the gate and unit-test
// scripts are taken from ci.yml and run against stubs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FROZEN_WORKSPACES, FULL_JOBS, changedFiles, planFor } from '../../.github/actions/ci-plan/plan.mjs';
import { commandsFor } from '../../.github/actions/ci-plan/draft-gate.mjs';
import { dependents, loadRepo } from '../agent/workspaces.mjs';
import { jobKey, jobsOf, needsOf, readWorkflow, root, trigger } from './workflow-model.mjs';

const ci = readWorkflow('ci.yml');
const jobs = jobsOf(ci);
const repo = loadRepo(root);
const GATES = { typescript: 'typescript', contracts: 'contracts', 'e2e-gate': 'e2e' };
const noJq = spawnSync('jq', ['--version']).status === 0 ? false : 'jq not installed';

const affectedBy = (files) => JSON.parse(execFileSync(process.execPath, ['scripts/agent/affected.mjs', '--json', '--files', files.join(',')], { cwd: root, encoding: 'utf8' }));
const plan = (files, over = {}) => planFor({ event: 'pull_request', files, defaultBase: true, ...over, ...(over.draft ? { affected: affectedBy(files) } : {}) });

/** The first `run: |` script of a job, or of its step called `step`, dedented. */
function script(body, step) {
  const lines = body.split('\n');
  const from = step ? lines.findIndex((l) => l.trim() === `- name: ${step}`) : 0;
  assert.ok(from >= 0, `step ${step} not found`);
  const at = lines.findIndex((l, i) => i >= from && /^ {8}run: \|$/.test(l));
  const end = lines.findIndex((l, i) => i > at && l.trim() !== '' && l.search(/\S/) <= 8);
  return `${lines.slice(at + 1, end < 0 ? undefined : end).map((l) => l.slice(10)).join('\n')}\n`;
}

function inTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-plan-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a run gets the tier of its event, draft state and caller', () => {
  const code = ['packages/core-crypto/src/x.ts'];
  for (const [input, tier] of [
    [{ event: 'pull_request', draft: true }, 'draft'],
    [{ event: 'pull_request' }, 'full'],
    [{ event: 'push' }, 'full'],
    [{ event: 'workflow_dispatch' }, 'all'],
    [{ event: 'schedule', requested: 'frozen' }, 'frozen'],
    [{ event: 'workflow_dispatch', requested: 'frozen' }, 'frozen'],
    [{ event: 'push', requested: 'all' }, 'all'],
  ]) assert.equal(planFor({ files: code, ...input, affected: affectedBy(code) }).tier, tier, JSON.stringify(input));
  assert.throws(() => planFor({ event: 'push', requested: 'nightly', files: code }), /unknown tier/);
});

test('only a pull request that is entirely documentation skips every job', () => {
  for (const draft of [true, false]) {
    assert.deepEqual(plan(['docs/a.md', 'README.md', 'packages/cli/README.md'], { draft }).jobs, []);
    assert.notDeepEqual(plan(['docs/a.md', 'apps/web/src/x.ts'], { draft }).jobs, []);
  }
  // Stacked on another branch: a later retarget starts no run, so green gates would vouch for the code below it.
  assert.deepEqual(plan(['docs/a.md'], { defaultBase: false }).jobs, FULL_JOBS, 'documentation stacked on a code branch');
  assert.deepEqual(plan(['docs/a.md'], { defaultBase: false, draft: true }).jobs, [], 'the gates do not run on a draft anyway');
  assert.match(jobs.plan, /\n {10}DEFAULT_BASE: \$\{\{ github\.base_ref == github\.event\.repository\.default_branch \}\}\n/);
  assert.deepEqual(planFor({ event: 'push', files: ['docs/a.md'] }).jobs, FULL_JOBS, 'a push to main always runs everything');
  assert.deepEqual(plan([]).jobs, FULL_JOBS, 'an empty change list');
  assert.deepEqual(plan(null).jobs, FULL_JOBS, 'an unknown change list');
  assert.deepEqual(plan([...Array(3500).keys()].map((i) => `docs/p${i}.md`).concat('packages/core-crypto/src/x.ts')).jobs, FULL_JOBS, 'code after 3500 documents');
});

test('ready for review runs the full matrix; a frozen suite joins when its own files changed', () => {
  const cases = [
    // changed file, frozen suites, GhostID opt-in leg
    ['apps/web/src/App.tsx', false, false],
    ['packages/core-crypto/src/x.ts', false, false],
    ['packages/contracts/src/X.sol', false, false],
    ['package-lock.json', false, false],
    ['test-vectors/stealth-export.json', false, false],
    ['.github/workflows/nightly.yml', false, false],
    ['packages/confidential-contracts/contracts/X.sol', true, false],
    ['packages/confidential-amounts/src/x.ts', true, false],
    ['packages/pool-sdk/src/x.ts', true, false],
    ['packages/pool-contracts/src/X.sol', true, false],
    // pool-contracts tests the verifiers of pool-circuits, and all of P14 shares one vector file.
    ['packages/pool-circuits/verifiers/WithdrawVerifier.sol', true, false],
    ['test-vectors/shielded-pool.json', true, false],
    ['apps/web/src/features/future/ghostid/x.ts', false, true],
    ['apps/web/e2e/future-ghostid.spec.ts', false, true],
    ['apps/web/scripts/localBuildProfile.mjs', false, true],
    // A change to how the suites run is tested by running them.
    ['.github/workflows/ci.yml', true, true],
    ['.github/actions/setup-forge/action.yml', true, true],
  ];
  for (const event of ['pull_request', 'push']) for (const [file, frozen, ghostid] of cases) {
    const p = planFor({ event, files: [file] });
    assert.deepEqual(p.jobs, FULL_JOBS, file);
    assert.deepEqual(p.groups, ['web', 'rest-0', 'rest-1', ...(frozen ? ['frozen'] : [])], file);
    assert.deepEqual(p.forge, ['payer-hiding-contracts', ...(frozen ? ['pool-contracts'] : [])], file);
    assert.equal(p.ghostidOptIn, ghostid, file);
  }
  for (const p of [plan(null), planFor({ event: 'workflow_dispatch', files: null })]) {
    assert.deepEqual([p.groups.at(-1), p.forge.at(-1), p.ghostidOptIn], ['frozen', 'pool-contracts', true], 'unknown changes and manual runs include every frozen suite');
  }
});

test('nightly runs exactly the frozen suites', () => {
  const p = planFor({ event: 'schedule', requested: 'frozen', files: null });
  assert.deepEqual([p.jobs, p.groups, p.forge, p.ghostidOptIn], [['ts-build', 'ts-test', 'ghostid-native', 'contracts-extra'], ['frozen'], ['pool-contracts'], true]);
  const nightly = jobsOf(readWorkflow('nightly.yml'));
  assert.match(nightly['frozen-suites'], /^ {4}uses: \.\/\.github\/workflows\/ci\.yml\n {4}with:\n {6}tier: frozen\n/m);
  assert.match(readWorkflow('nightly.yml'), /\n {2}schedule:\n {4}- cron:/);
});

test('a draft gets one gate over the affected scope, and no change is without a check', () => {
  const gate = (files) => plan(files, { draft: true }).gate;
  assert.deepEqual(plan(['apps/web/src/App.tsx'], { draft: true }).jobs, ['draft-gate']);
  const web = gate(['apps/web/src/App.tsx']);
  assert.deepEqual(web, { typecheck: ['apps/web'], lint: ['apps/web'], test: [], web: true, forge: [], scripts: false, kit: false });
  const lib = gate(['packages/core-crypto/src/x.ts']);
  assert.deepEqual([lib.lint, lib.web, lib.forge, lib.scripts], [['packages/core-crypto'], false, [], false]);
  assert.ok(lib.typecheck.includes('apps/web') && lib.typecheck.includes('packages/cli') && lib.test.includes('packages/cli'), 'dependents are included');
  assert.ok(!lib.test.includes('packages/pool-sdk'), 'an unchanged frozen dependent waits for the nightly');
  assert.ok(gate(['packages/pool-sdk/src/x.ts']).test.includes('packages/pool-sdk'), 'a changed frozen package is tested');
  assert.deepEqual(gate(['packages/contracts/src/X.sol']).forge, ['packages/contracts']);
  const lock = gate(['package-lock.json', 'packages/hops/src/x.ts']);
  assert.deepEqual([lock.typecheck.length, lock.lint, lock.test, lock.scripts, lock.forge], [repo.workspaces.length - FROZEN_WORKSPACES.length, ['packages/hops'], ['packages/hops'], true, []]);
  for (const f of ['.github/workflows/ci.yml', 'scripts/release-build.sh', 'scripts/tests/x.test.mjs', 'infra/x', 'deploy/x', 'tools/x', 'new-root-file']) assert.equal(gate([f]).scripts, true, f);
  assert.throws(() => plan(null, { draft: true, affected: undefined }), 'a draft whose changes are unknown fails');
});

test('no active workspace depends on a frozen one', () => {
  const rev = dependents(repo.workspaces);
  for (const w of FROZEN_WORKSPACES) assert.deepEqual(rev.get(w).filter((d) => !FROZEN_WORKSPACES.includes(d)), [], w);
});

test('the change list comes from git: renames count at both ends and a bad base is unknown, not empty', () => inTemp((dir) => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'diff.renames', GIT_CONFIG_VALUE_0: 'false' };
  const git = (args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: dir, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] });
  const commit = () => { git(['add', '-A']); git(['commit', '-q', '-m', 'x', '--no-gpg-sign']); return git(['rev-parse', 'HEAD']).trim(); };
  git(['init', '-q']);
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, 'src/x.ts'), 'same text\n'.repeat(20));
  const base = commit();
  renameSync(join(dir, 'src/x.ts'), join(dir, 'docs/x.md'));
  commit();
  assert.deepEqual(changedFiles(base, git), ['docs/x.md', 'src/x.ts']);
  assert.deepEqual(planFor({ event: 'pull_request', files: changedFiles(base, git) }).jobs, FULL_JOBS, 'a file moved out of the code is a code change');
  for (const bad of ['', undefined, 'main', '0'.repeat(40), 'a'.repeat(40)]) assert.equal(changedFiles(bad, git), null, String(bad));
}));

test('the planner writes one JSON value per output that ci.yml reads', () => inTemp((dir) => {
  const out = join(dir, 'out');
  writeFileSync(out, '');
  const r = spawnSync(process.execPath, ['.github/actions/ci-plan/plan.mjs'], { cwd: root, encoding: 'utf8', env: { ...process.env, EVENT: 'schedule', DRAFT: '', TIER: 'frozen', BASE: '', GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: '' } });
  assert.equal(r.status, 0, r.stderr);
  const written = readFileSync(out, 'utf8').trimEnd().split('\n').map((l) => l.slice(0, l.indexOf('=')));
  assert.deepEqual(written, [...ci.matchAll(/^ {6}(\w+): \$\{\{ steps\.plan\.outputs\.\1 \}\}$/gm)].map((m) => m[1]));
  const draft = spawnSync(process.execPath, ['.github/actions/ci-plan/plan.mjs'], { cwd: root, encoding: 'utf8', env: { ...process.env, EVENT: 'pull_request', DRAFT: 'true', TIER: '', BASE: '', GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' } });
  assert.notEqual(draft.status, 0, 'a draft without a base fails the plan job');
}));

test('ci.yml: every job follows the plan and is held by exactly one gate', () => {
  assert.deepEqual(trigger(ci, 'pull_request'), { types: ['opened', 'synchronize', 'reopened', 'ready_for_review'], paths: null });
  assert.deepEqual(Object.keys(jobs).sort(), ['plan', 'draft-gate', 'secrets-and-egress', ...FULL_JOBS, ...Object.keys(GATES)].sort());
  for (const id of ['draft-gate', ...FULL_JOBS]) {
    assert.equal(jobKey(jobs[id], 'if'), `contains(fromJSON(needs.plan.outputs.jobs), '${id}')`);
    assert.ok(needsOf(jobs[id]).includes('plan'), id);
  }
  for (const id of ['plan', 'secrets-and-egress']) assert.deepEqual([jobKey(jobs[id], 'if'), needsOf(jobs[id])], [undefined, []], `${id} always runs`);
  const held = Object.keys(GATES).flatMap((g) => needsOf(jobs[g])).filter((n) => n !== 'plan' && n !== 'ts-build');
  assert.deepEqual(held.sort(), FULL_JOBS.filter((j) => j !== 'ts-build').sort());
  for (const [id, body] of Object.entries(jobs)) if (/libs: artifact/.test(body)) assert.ok(needsOf(body).includes('ts-build'), `${id} waits for the libraries`);
  assert.match(ci, /\nconcurrency:\n {2}group: ci-\$\{\{ inputs\.tier \|\| github\.event_name \}\}-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\n/);
});

test('ci.yml: the gates never report their required name for a draft', () => {
  for (const [id, name] of Object.entries(GATES)) {
    assert.equal(jobKey(jobs[id], 'name'), `\${{ github.event.pull_request.draft && '${name} (not run on drafts)' || '${name}' }}`);
    assert.equal(jobKey(jobs[id], 'if'), 'always() && github.event.pull_request.draft != true');
  }
});

test('ci.yml: a gate fails on every result that the plan does not expect', { skip: noJq }, () => inTemp((dir) => {
  for (const id of Object.keys(GATES)) {
    const needs = needsOf(jobs[id]);
    const run = (planned, over = {}) => {
      const value = Object.fromEntries(needs.map((n) => [n, { result: planned.includes(n) ? 'success' : 'skipped', outputs: {} }]));
      value.plan = { result: 'success', outputs: { jobs: JSON.stringify(planned) } };
      return spawnSync('bash', ['-c', script(jobs[id])], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, NEEDS: JSON.stringify({ ...value, ...over }) } }).status;
    };
    assert.equal(run(FULL_JOBS), 0, `${id}: full matrix green`);
    assert.equal(run([]), 0, `${id}: documentation only`);
    for (const need of needs) for (const result of ['failure', 'cancelled', 'skipped', '']) {
      const outputs = need === 'plan' ? { jobs: JSON.stringify(FULL_JOBS) } : {};
      assert.notEqual(run(FULL_JOBS, { [need]: { result, outputs } }), 0, `${id}: ${need} ended as '${result}'`);
    }
    for (const need of needs.filter((n) => n !== 'plan')) for (const result of ['success', 'failure', 'cancelled']) {
      assert.notEqual(run([], { [need]: { result, outputs: {} } }), 0, `${id}: ${need} was not planned but ended as '${result}'`);
    }
    for (const outputs of [{}, { jobs: '' }, { jobs: 'x' }]) assert.notEqual(run(FULL_JOBS, { plan: { result: 'success', outputs } }), 0, `${id}: plan without a job list`);
    assert.notEqual(run(FULL_JOBS, { plan: { result: 'failure', outputs: {} } }), 0, `${id}: the plan failed and everything was skipped`);
  }
}));

test('ci.yml: the test groups together run every workspace that has tests, each once', { skip: noJq }, () => inTemp((dir) => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  mkdirSync(join(dir, 'packages/contracts'), { recursive: true });
  const stub = (name, body) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
  stub('anvil', 'exit 0');
  stub('forge', 'mkdir -p "$SVM/0.8.28"; cp "$0" "$SVM/0.8.28/solc-0.8.28"');
  stub('npm', 'if [ "$1" = query ]; then [ -z "${QUERY_FAILS:-}" ] || exit 1; cat "$WORKSPACES"; else echo "${REQUIRE_ANVIL:-0} $*" >> "$CALLS"; fi');
  stub('node', 'echo "node $*" >> "$CALLS"');
  const file = join(dir, 'workspaces.json');
  writeFileSync(file, JSON.stringify(repo.workspaces.map((w) => ({ location: w.location }))));
  const unit = script(jobs['ts-test'], 'Unit tests').replaceAll('$HOME/.svm', '$SVM');
  const run = (GROUP, over = {}) => {
    const calls = join(dir, `calls-${GROUP}`);
    writeFileSync(calls, '');
    const r = spawnSync('bash', ['-c', unit], { cwd: dir, encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, SVM: join(dir, 'svm'), CALLS: calls, WORKSPACES: file, GROUP, ...over } });
    return { status: r.status, stderr: r.stderr, calls: readFileSync(calls, 'utf8') };
  };
  const seen = [];
  const anvil = [];
  // forge first: the web group relies on the preceding step for solc.
  for (const g of ['rest-0', 'rest-1', 'web', 'frozen']) {
    const r = run(g);
    assert.equal(r.status, 0, `${g}: ${r.stderr}`);
    for (const line of r.calls.split('\n').filter((l) => / test /.test(l))) {
      const ws = [...line.matchAll(/-w (\S+)/g)].map((m) => m[1]);
      seen.push(...ws);
      if (line.startsWith('1 ')) anvil.push(...ws);
    }
    assert.equal(/node --test scripts\/testnet\//.test(r.calls) && /node --test scripts\/recovery\//.test(r.calls), g === 'rest-0', 'script tests run once, in rest-0');
  }
  assert.deepEqual(seen.toSorted(), repo.workspaces.map((w) => w.location).sort());
  assert.deepEqual(anvil.sort(), ['apps/relayer', 'apps/web', 'packages/chain-adapters', 'packages/light-indexer', 'packages/policy-scheme'], 'these anvil suites must run, not skip');
  assert.deepEqual(seen.slice(-FROZEN_WORKSPACES.length).sort(), [...FROZEN_WORKSPACES].sort());
  assert.notEqual(run('rest-0', { QUERY_FAILS: '1' }).status, 0, 'a shard without a workspace list fails');
}));

test('the draft gate builds what it checks, runs anvil suites with anvil and stays off coverage', () => {
  const lines = (files) => commandsFor(plan(files, { draft: true }).gate, repo, { anvil: '/a', solc: '/s' })
    .map(({ cmd, args, cwd, env }) => `${cwd ? `${cwd}: ` : ''}${env?.REQUIRE_ANVIL ? 'anvil ' : ''}${[cmd, ...args].join(' ')}`);
  const web = lines(['apps/web/src/App.tsx']);
  assert.deepEqual(web.slice(0, 2), ['npm run build:libs', 'packages/contracts: forge build']);
  assert.ok(web.includes('npm run typecheck -w apps/web') && web.includes('npm run lint -w apps/web'));
  assert.ok(web.includes('apps/web: anvil npx vitest run --config vite.config.ts --changed HEAD^1 --coverage.enabled=false'));
  assert.ok(!web.some((l) => l.includes('nocov')), 'the CPU-heavy pass waits for the full matrix');
  assert.ok(lines(['packages/chain-adapters/src/x.ts']).some((l) => /^anvil npm run test .*packages\/chain-adapters/.test(l)));
  const pool = lines(['packages/payer-hiding-contracts/src/X.sol']);
  assert.deepEqual(pool.map((l) => l.replace('packages/payer-hiding-contracts: ', '')), ['bash scripts/fetch-entrypoint.sh', 'forge build --sizes', 'forge test', 'forge fmt --check', 'bash scripts/check-natspec.sh']);
  const scripts = lines(['scripts/tests/x.test.mjs']);
  assert.ok(scripts[0] === 'npm run build:libs' && !scripts.some((l) => l.includes('typecheck')) && scripts.some((l) => l.includes('scripts/tests/ci-plan.test.mjs')) && scripts.some((l) => l.startsWith('anvil node --test scripts/recovery/')));
  assert.deepEqual(lines([]), []);
  // Code without a workspace: the examples, the locale catalogs and the hosting kit have their own checks.
  for (const c of [web, scripts, lines(['examples/pos-terminal/pos-logic.js'])]) {
    for (const check of ['scripts/check-chain-matrix.mjs', '--test apps/web/scripts/localBuildProfile.test.mjs', '--test examples/merchant-checkout/money.test.mjs examples/pos-terminal/parity.test.mjs examples/pos-terminal/session.test.mjs', 'scripts/i18n/check.mjs']) {
      assert.ok(c.includes(`node ${check}`), check);
      assert.ok(jobs['ts-check'].includes(`run: node ${check}\n`), `${check} is the command of ts-check`);
    }
  }
  assert.ok(lines(['tools/portable-hosting-kit/src/x.mjs']).includes('tools/portable-hosting-kit: npm run check'));
  assert.ok(!web.some((l) => l.includes('portable-hosting-kit')));
});
