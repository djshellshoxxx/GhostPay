// D-CI2 (d2): draft pull requests run only the fast lane; the required aggregates fail (never skip) on a draft; heavy
// jobs run once the PR is marked ready and on main; heavy non-ci workflows are off pull requests or draft-gated.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');
const ci = read('.github/workflows/ci.yml');

/** Top-level job blocks of a workflow, keyed by job id (text from the id line to the next job id). */
function jobsOf(workflow) {
  const body = workflow.slice(workflow.indexOf('\njobs:\n') + '\njobs:\n'.length);
  const out = {};
  const ids = [...body.matchAll(/^ {2}([a-z][a-z0-9-]*):\n/gm)];
  ids.forEach((m, i) => { out[m[1]] = body.slice(m.index, i + 1 < ids.length ? ids[i + 1].index : undefined); });
  return out;
}
const ifOf = (block) => /^ {4}if: (.*)$/m.exec(block)?.[1];
const needsOf = (block) => {
  const m = /^ {4}needs: (.*)$/m.exec(block)?.[1];
  return m === undefined ? [] : m.startsWith('[') ? m.slice(1, -1).split(',').map((s) => s.trim()) : [m.trim()];
};
/** The literal `run: |` script of the step with the given id (or the first step), dedented. */
function runScript(block, id) {
  const from = id === undefined ? block.indexOf('run: |') : block.indexOf('run: |', block.indexOf(`- id: ${id}`));
  assert.ok(from >= 0, `run script ${id ?? ''} not found`);
  const lines = block.slice(from).split('\n').slice(1);
  const indent = /^ */.exec(lines[0])[0].length;
  const script = [];
  for (const line of lines) {
    if (line.trim() !== '' && /^ */.exec(line)[0].length < indent) break;
    script.push(line.slice(indent));
  }
  return script.join('\n');
}
function bash(script, env) {
  const out = spawnSync('bash', ['-c', script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  return { status: out.status, text: `${out.stdout}${out.stderr}` };
}

const jobs = jobsOf(ci);
const FAST = ['changes', 'ts-typecheck', 'ts-lint', 'ts-check', 'secrets-and-egress'];
const AGGREGATES = { typescript: ['ts-typecheck', 'ts-lint', 'ts-check', 'ts-test', 'ts-test-relayer'], browser: ['e2e', 'ghostid-native', 'lean-candidate'],
  contracts: ['contracts-test', 'contracts-coverage', 'contracts-static', 'contracts-slither', 'contracts-extra'] };
const HEAVY = Object.keys(jobs).filter((id) => !FAST.includes(id) && !(id in AGGREGATES));

test('ci.yml re-runs when a draft is marked ready, and keeps the PR-only cancellation', () => {
  assert.match(ci, /^ {2}pull_request:\n {4}types: \[opened, synchronize, reopened, ready_for_review, converted_to_draft\]\n/m);
  assert.match(ci, /^ {2}push:\n {4}branches: \[main\]\n/m);
  assert.match(ci, /concurrency:\n {2}group: .*\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\n/);
  assert.match(ci, /^permissions:\n {2}contents: read\n/m);
});

test('every ci.yml job is classified, and only the fast lane runs on a draft', () => {
  assert.deepEqual(HEAVY.sort(), ['contracts-coverage', 'contracts-extra', 'contracts-slither', 'contracts-static', 'contracts-test', 'e2e',
    'ghostid-native', 'lean-candidate', 'ts-test', 'ts-test-relayer']);
  for (const id of HEAVY) {
    assert.deepEqual(needsOf(jobs[id]), ['changes'], id);
    assert.equal(ifOf(jobs[id]), "needs.changes.outputs.code == 'true' && needs.changes.outputs.full == 'true'", `${id} must be full-suite only`);
  }
  for (const id of ['ts-typecheck', 'ts-lint', 'ts-check']) assert.equal(ifOf(jobs[id]), "needs.changes.outputs.code == 'true'", `${id} stays in the fast lane`);
  assert.equal(ifOf(jobs['secrets-and-egress']), undefined, 'secrets-and-egress is never gated');
  // The fast PR-only checks of the workflows moved off pull requests still run on every PR, after the build.
  const check = jobs['ts-check'];
  const build = check.indexOf('- run: npm run build\n');
  for (const command of ['node --test scripts/pages/*.test.mjs', 'npm run test:compiled -w @ghostpay/cli']) {
    assert.ok(check.indexOf(`run: ${command}\n`) > build && build > 0, `ts-check runs ${command} after npm run build`);
    assert.ok(read(`.github/workflows/${command.includes('pages') ? 'pages' : 'cli-operator'}.yml`).includes(command), `${command} is the same command as its source workflow`);
  }
  assert.deepEqual(needsOf(jobs['secrets-and-egress']), []);
});

test('the changes job reports full=false only for a draft pull request', () => {
  const mode = runScript(jobs.changes, 'mode');
  const dir = mkdtempSync(join(tmpdir(), 'gp-ci-mode-'));
  let n = 0;
  const full = (env) => {
    const out = join(dir, `out-${n++}`);
    assert.equal(bash(mode, { ...env, GITHUB_OUTPUT: out }).status, 0);
    return /^full=(\w+)$/m.exec(readFileSync(out, 'utf8'))?.[1];
  };
  assert.equal(full({ EVENT: 'pull_request', DRAFT: 'true' }), 'false');
  assert.equal(full({ EVENT: 'pull_request', DRAFT: 'false' }), 'true', 'ready (or marked ready) pull request');
  assert.equal(full({ EVENT: 'push', DRAFT: '' }), 'true', 'main');
  assert.equal(full({ EVENT: 'workflow_dispatch', DRAFT: '' }), 'true');
  rmSync(dir, { recursive: true, force: true });
  assert.match(jobs.changes, /full: \$\{\{ steps\.mode\.outputs\.full \}\}/);
  assert.match(jobs.changes, /DRAFT: \$\{\{ github\.event\.pull_request\.draft \}\}/);
});

test('each required aggregate needs its whole lane, always runs, and fails (never skips) on a draft', () => {
  const covered = new Set();
  for (const [id, lane] of Object.entries(AGGREGATES)) {
    const block = jobs[id];
    assert.equal(ifOf(block), 'always()', `${id}: a skipped required check counts as passing`);
    assert.deepEqual(needsOf(block).sort(), ['changes', ...lane].sort(), id);
    lane.forEach((job) => covered.add(job));
    const script = runScript(block);
    const ok = { CHANGES: 'success', CODE: 'true', FULL: 'true' };
    const run = (env, results) => bash(script, { ...ok, ...env, RESULTS: results ?? ['success', ...lane.map(() => 'success')].join(' ') });
    assert.equal(run({}).status, 0, `${id}: all lanes succeeded`);
    const draft = run({ FULL: 'false' }, ['success', ...lane.map(() => 'skipped')].join(' '));
    assert.equal(draft.status, 1, `${id}: must fail on a draft`);
    assert.match(draft.text, /draft: full suite runs when the PR is marked ready/);
    assert.equal(run({ FULL: 'false' }).status, 1, `${id}: a draft fails even if everything happened to succeed`);
    assert.equal(run({ CODE: 'false' }, ['success', ...lane.map(() => 'skipped')].join(' ')).status, 0, `${id}: docs-only skip is unchanged`);
    for (const bad of ['failure', 'cancelled', 'skipped', 'neutral']) {
      assert.equal(run({}, ['success', ...lane.map((_, i) => (i === 0 ? bad : 'success'))].join(' ')).status, 1, `${id}: ${bad} on a code change`);
    }
    assert.equal(run({ CHANGES: 'failure', FULL: '', CODE: '' }).status, 1, `${id}: a failed changes job fails it`);
    assert.equal(run({ FULL: '' }).status, 1, `${id}: unknown mode fails`);
  }
  assert.deepEqual([...covered].sort(), [...HEAVY, 'ts-check', 'ts-lint', 'ts-typecheck'].sort(), 'every gated job has a required aggregate');
});

test('heavy non-ci workflows are off pull requests, or draft-gated where they are the only gate for their paths', () => {
  for (const file of ['beta-acceptance.yml', 'cli-operator.yml', 'pages.yml']) {
    const wf = read(`.github/workflows/${file}`);
    const on = wf.slice(wf.indexOf('\non:'), wf.indexOf('\npermissions:'));
    assert.doesNotMatch(on, /^ {2}pull_request(_target)?:/m, `${file} moved off pull requests`);
    assert.match(on, /^ {2}push:\n {4}branches: \[main\]\n/m, `${file} runs after merge`);
    assert.match(on, /^ {2}workflow_dispatch:/m, `${file} stays dispatchable`);
  }
  for (const file of ['integration.yml', 'mobile-browser-qualification.yml', 'contract-analysis.yml', 'hosting-kit.yml', 'tor-static.yml', 'device-compatibility.yml']) {
    const wf = read(`.github/workflows/${file}`);
    assert.match(wf, /^ {2}pull_request:\n {4}paths:\n(?: {6}.*\n)+ {4}types: \[opened, synchronize, reopened, ready_for_review\]\n/m, file);
    for (const [id, block] of Object.entries(jobsOf(wf))) {
      if (/needs: /.test(block) && file === 'hosting-kit.yml' && id !== 'kit') continue;
      assert.equal(ifOf(block), "github.event_name != 'pull_request' || !github.event.pull_request.draft", `${file}:${id}`);
    }
  }
  // Pages: a push never publishes (only a dispatch on main with deploy=true does).
  assert.match(read('.github/workflows/pages.yml'), /if \[ "\$EVENT" = workflow_dispatch \] && \[ "\$REF" = refs\/heads\/main \] && \[ "\$DEPLOY" = true \]/);
});

test('no workflow cancels a run on main', () => {
  for (const file of ['ci.yml', 'beta-acceptance.yml', 'cli-operator.yml', 'pages.yml', 'hosting-kit.yml', 'integration.yml', 'mobile-browser-qualification.yml', 'contract-analysis.yml', 'tor-static.yml']) {
    const wf = read(`.github/workflows/${file}`);
    if (!/^ {2}push:\n {4}branches: \[main\]/m.test(wf)) continue;
    const cancel = /^ {2}cancel-in-progress: (.*)$/m.exec(wf)?.[1];
    assert.ok(cancel === 'false' || cancel === "${{ github.event_name == 'pull_request' }}", `${file}: cancel-in-progress ${cancel}`);
    // cancel-in-progress: false still keeps only one pending run per group, and a newer pending run replaces it. With a
    // per-commit group for pushes, each merged commit gets its own run; runs for a burst of merges execute concurrently
    // (runner load scales with the burst; Pages publish still serialises through the job-level pages-deploy group).
    const group = /^ {2}group: (.*)$/m.exec(wf)?.[1] ?? '';
    assert.ok(group.includes("${{ github.event_name == 'push' && github.sha || github.ref }}"), `${file}: push runs need a per-commit group (${group})`);
  }
});
