import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const workflow = readFileSync(
  new URL('../../.github/workflows/ghostpay-parallel-review.yml', import.meta.url),
  'utf8',
);

test('four distinct funded research lanes run in parallel', () => {
  for (const name of [
    'security-review', 'acceptance-tests', 'release-qualification', 'documentation-ux',
  ]) assert.ok(workflow.includes(`lane: ${name}`));
  assert.match(workflow, /max-parallel: 4/);
  assert.match(workflow, /fail-fast: false/);
  assert.ok(workflow.includes("cron: '43 10,22 * * *'"));
});

test('pull request validation does not start paid jobs', () => {
  assert.match(workflow, /github.event_name != 'pull_request'/);
  assert.match(workflow, /node --test scripts\/tests\/ghostpay-parallel-review-workflow\.test\.mjs/);
});

test('worker may write only its evidence and not application source', () => {
  assert.match(workflow, /Do not alter application code/);
  assert.match(workflow, /test -z "\$\(git diff --name-only HEAD\)"/);
  assert.match(workflow, /research-output\.md\|research-agent-log\.txt\|active-pr-ownership\.md/);
  assert.match(workflow, /steps.verify.outcome == 'success'/);
  assert.match(workflow, /permission-profile: ':workspace'/);
});

test('reports require provenance, independent tests and conflict analysis', () => {
  for (const title of ['Question', 'Current evidence', 'Findings',
    'Proposed independent tests', 'Ownership and overlaps',
    'Remaining uncertainties', 'Sources']) {
    assert.ok(workflow.includes(`## ${title}`), title);
  }
  assert.match(workflow, /PR #47 owns the integrated client-only core/);
  assert.match(workflow, /PR #52 owns a/);
});

test('publisher rejects duplicate lane PRs and conflicting document paths', () => {
  assert.match(workflow, /Existing research PR owns \$LANE/);
  assert.match(workflow, /grep -Fxq "\$dest" owned-paths\.txt/);
  assert.match(workflow, /draft: true/);
  assert.match(workflow, /docs\/research\/parallel-reviews/);
});

test('cost accounting never asserts an enforced ten-dollar limit', () => {
  assert.match(workflow, /'target_api_usd':10/);
  assert.match(workflow, /'actual_api_usd':None/);
  assert.match(workflow, /'hard_spending_cap':False/);
  assert.match(workflow, /timeout-minutes: 45/);
});

test('PR ownership preflight passes no fork-controlled free text to the agent (audit F-2)', () => {
  const line = workflow.split('\n').find((l) => l.includes('--jq') && l.includes('head.sha'));
  assert.ok(line, 'ownership --jq line present');
  assert.match(line, /select\(\.head\.repo\.full_name == \.base\.repo\.full_name\)/);
  assert.doesNotMatch(line, /\.title|\.head\.ref|\.body/);
});

// Execute the shipped shell with synthetic runner outcomes. No agent, GitHub
// request, credential, or paid workflow is used by these regressions.
function step(id) {
  const lines = workflow.split('\n');
  let start = lines.findIndex((line) => line.trim() === `id: ${id}`);
  assert.ok(start >= 0, `workflow step ${id} exists`);
  while (start > 0 && !/^      - /.test(lines[start])) start--;
  let end = start + 1;
  while (end < lines.length && !/^      - |^  [a-z][\w-]*:/.test(lines[end])) end++;
  return lines.slice(start, end).join('\n');
}

function runScript(block) {
  const lines = block.split('\n');
  const start = lines.findIndex((line) => line.trim() === 'run: |');
  assert.ok(start >= 0, 'step has executable shell');
  return lines.slice(start + 1).map((line) => line.slice(10)).join('\n');
}

function runStep(id, env = {}, prepare = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ghostpay-research-outcome-'));
  try {
    const summary = join(dir, 'summary');
    const output = join(dir, 'output');
    writeFileSync(summary, '');
    writeFileSync(output, '');
    prepare(dir);
    const result = spawnSync('bash', ['-c', runScript(step(id))], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_OUTPUT: output,
        GITHUB_RUN_ID: '123',
        GITHUB_REPOSITORY: 'djshellshoxxx/GhostPay',
        LANE: 'security-review',
        ...env,
      },
    });
    return {
      ...result,
      summary: readFileSync(summary, 'utf8'),
      output: readFileSync(output, 'utf8'),
      staged: existsSync(join(dir, 'docs/research/parallel-reviews/security-review-123.md')),
      cost: existsSync(join(dir, 'research-cost.json'))
        ? JSON.parse(readFileSync(join(dir, 'research-cost.json'), 'utf8')) : null,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const researchSuccess = {
  JOB_RESULT: 'success', PREFLIGHT_RESULT: 'success', CODEX_RESULT: 'success', VERIFY_RESULT: 'success', ARTIFACT_RESULT: 'success',
};
const publicationSuccess = {
  JOB_RESULT: 'success', DOWNLOAD_RESULT: 'success', STAGE_RESULT: 'success', DISPOSITION: 'ready',
  CREATE_RESULT: 'success', PR_NUMBER: '42', PR_OPERATION: 'created',
};

test('research and download failures remain failures while diagnostic uploads always run', () => {
  assert.doesNotMatch(step('codex'), /continue-on-error:\s*true/);
  assert.doesNotMatch(step('download'), /continue-on-error:\s*true/);
  assert.match(step('research_outcome'), /if: always\(\)/);
  assert.match(step('research_outcome'), /ARTIFACT_RESULT: \$\{\{ steps\.publishable\.outcome \}\}/);
  assert.match(workflow, /name: Upload evidence and cost report\n\s+if: always\(\)/);
  assert.ok(workflow.indexOf('id: research_outcome') > workflow.indexOf('id: publishable'));
});

test('a verified report is the only successful research outcome', () => {
  const ok = runStep('research_outcome', researchSuccess);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.summary, /verified_report/);
  for (const [key, result] of [
    ['JOB_RESULT', 'failure'], ['JOB_RESULT', 'cancelled'], ['JOB_RESULT', ''],
    ['PREFLIGHT_RESULT', 'failure'], ['CODEX_RESULT', 'failure'],
    ['VERIFY_RESULT', 'failure'], ['ARTIFACT_RESULT', 'failure'],
    ['CODEX_RESULT', 'skipped'], ['VERIFY_RESULT', 'skipped'],
    ['ARTIFACT_RESULT', 'skipped'], ['CODEX_RESULT', 'cancelled'],
    ['CODEX_RESULT', ''], ['CODEX_RESULT', 'unexpected'],
  ]) {
    const bad = runStep('research_outcome', { ...researchSuccess, [key]: result });
    assert.notEqual(bad.status, 0, `${key}=${result}: ${bad.stdout}`);
    assert.doesNotMatch(bad.summary, /Outcome: `verified_report`/);
  }
});

test('publication can continue after another lane fails but cannot run after cancellation', () => {
  const publish = workflow.slice(workflow.indexOf('\n  publish:'));
  assert.match(publish, /if: \$\{\{ !cancelled\(\) && github\.event_name != 'pull_request'/);
  assert.doesNotMatch(publish.split('\n    runs-on:')[0], /always\(\)|needs\.research\.result == 'success'/);
  assert.match(step('publication_outcome'), /if: always\(\)/);
  assert.doesNotMatch(step('publication_outcome'), /continue-on-error:\s*true/);
});

test('publication requires a successful action and a real PR, including an unchanged existing PR', () => {
  for (const operation of ['created', 'updated', 'none']) {
    const r = runStep('publication_outcome', { ...publicationSuccess, PR_OPERATION: operation });
    assert.equal(r.status, 0, `${operation}: ${r.stdout}${r.stderr}`);
    assert.match(r.summary, operation === 'none' ? /unchanged/ : /published/);
  }
  for (const override of [
    { JOB_RESULT: 'failure' }, { JOB_RESULT: 'cancelled' }, { JOB_RESULT: '' },
    { DOWNLOAD_RESULT: 'failure' }, { DOWNLOAD_RESULT: 'skipped' },
    { STAGE_RESULT: 'failure' }, { CREATE_RESULT: 'failure' }, { CREATE_RESULT: 'skipped' },
    { PR_NUMBER: '' }, { PR_NUMBER: '0' }, { PR_NUMBER: '-1' }, { PR_NUMBER: '42\n::warning::bad' },
    { PR_OPERATION: 'closed' }, { PR_OPERATION: 'unexpected' }, { PR_OPERATION: '' },
    { DISPOSITION: '' }, { DISPOSITION: 'unexpected' },
  ]) {
    const r = runStep('publication_outcome', { ...publicationSuccess, ...override });
    assert.notEqual(r.status, 0, `${JSON.stringify(override)}: ${r.stdout}`);
    assert.doesNotMatch(r.summary, /::warning::bad/);
  }
});

test('a deliberate existing-lane hold is visible without claiming publication', () => {
  const held = { ...publicationSuccess, DISPOSITION: 'held-existing', CREATE_RESULT: 'skipped', PR_NUMBER: '', PR_OPERATION: '' };
  const r = runStep('publication_outcome', held);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.summary, /held_existing/);
  assert.doesNotMatch(r.summary, /Outcome: `published`/);
  for (const override of [{ STAGE_RESULT: 'failure' }, { DOWNLOAD_RESULT: 'failure' }, { CREATE_RESULT: 'success' }]) {
    assert.notEqual(runStep('publication_outcome', { ...held, ...override }).status, 0);
  }
});

test('outcome summaries do not echo unexpected lane or runner strings', () => {
  const payload = 'unknown\n::warning::SENSITIVE_MARKER';
  for (const [id, values] of [['research_outcome', researchSuccess], ['publication_outcome', publicationSuccess]]) {
    const r = runStep(id, { ...values, LANE: payload });
    assert.notEqual(r.status, 0);
    assert.ok(!`${r.stdout}${r.stderr}${r.summary}`.includes('SENSITIVE_MARKER'));
  }
});

function prepareStage(dir, { prs = [], fail = false } = {}) {
  mkdirSync(join(dir, 'incoming'));
  writeFileSync(join(dir, 'incoming/research-output.md'), 'Synthetic verified report.\n');
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'prs.json'), JSON.stringify(prs));
  writeFileSync(join(dir, 'bin/gh'), `#!${process.execPath}
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (${JSON.stringify(fail)}) process.exit(42);
if (args[0] !== 'api') process.exit(64);
const path = args.find((a) => a.startsWith('repos/'));
if (!path) process.exit(65);
const data = path.includes('/files') ? [] : JSON.parse(readFileSync('prs.json', 'utf8'));
const filter = args[args.indexOf('--jq') + 1];
const r = spawnSync('jq', ['-r', filter], { input: JSON.stringify(data), encoding: 'utf8' });
process.stdout.write(r.stdout ?? '');
process.stderr.write(r.stderr ?? '');
process.exit(r.status ?? 66);
`, { mode: 0o755 });
}

function researchPr({ fork = false, base = 'main' } = {}) {
  return {
    number: 10,
    head: { ref: 'codex/ghostpay-research-security-review-previous', repo: { full_name: fork ? 'someone/GhostPay' : 'djshellshoxxx/GhostPay' } },
    base: { ref: base, repo: { full_name: 'djshellshoxxx/GhostPay' } },
  };
}

test('the actual staging script reports an existing same-repository main lane as held', () => {
  const r = runStep('stage', {}, (dir) => prepareStage(dir, { prs: [researchPr()] }));
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.match(r.output, /^disposition=held-existing$/m);
  assert.doesNotMatch(r.output, /^ready=true$/m);
  assert.equal(r.staged, false);
});

test('fork and other-base research PRs cannot impersonate an existing main lane', () => {
  for (const options of [{ fork: true }, { base: 'other-work' }]) {
    const r = runStep('stage', {}, (dir) => prepareStage(dir, { prs: [researchPr(options)] }));
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.match(r.output, /^disposition=ready$/m);
    assert.match(r.output, /^ready=true$/m);
    assert.equal(r.staged, true);
  }
});

test('an ownership API failure refuses staging before writing a publishable document', () => {
  const r = runStep('stage', {}, (dir) => prepareStage(dir, { fail: true }));
  assert.notEqual(r.status, 0);
  assert.equal(r.staged, false);
  assert.doesNotMatch(r.output, /^ready=true$/m);
});

test('cost summary preserves the literal dollar target and unknown billed cost', () => {
  const r = runStep('cost', { CODEX_RESULT: 'failure', VERIFY_RESULT: 'skipped' });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.match(r.summary, /Research API target: \$10; billed amount unknown, not capped\./);
  assert.equal(r.cost.target_api_usd, 10);
  assert.equal(r.cost.actual_api_usd, null);
  assert.equal(r.cost.hard_spending_cap, false);
  assert.equal(r.cost.codex_status, 'failure');
});
