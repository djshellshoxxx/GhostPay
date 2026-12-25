// Regression tests for workflow logic (audit L7-M4). No network. The selection of CI jobs (audit L7-L4: docs-only pull
// requests, renames, long change lists) is tested in ci-plan.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { internalDeps, loadRepo } from '../agent/workspaces.mjs';
import { jobKey, jobsOf, pathsMatch, trigger } from './workflow-model.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const noJq = spawnSync('jq', ['--version']).status === 0 ? false : 'jq not installed';

/** The `run: |` script of the step `- id: <id>` in a workflow, dedented. */
function stepScript(workflow, id, key = 'id') {
  const lines = workflow.split('\n');
  const start = lines.findIndex((l) => l.trim() === `- ${key}: ${id}`);
  assert.ok(start >= 0, `step ${id} not found`);
  const stepIndent = lines[start].indexOf('-');
  let i = start + 1;
  while (i < lines.length && !/^\s*run: \|\s*$/.test(lines[i])) {
    assert.ok(lines[i].trim() === '' || lines[i].search(/\S/) > stepIndent, `step ${id} has no run: | block`);
    i++;
  }
  const runIndent = lines[i].search(/\S/);
  const body = [];
  for (i++; i < lines.length && (lines[i].trim() === '' || lines[i].search(/\S/) > runIndent); i++) body.push(lines[i]);
  const indent = Math.min(...body.filter((l) => l.trim() !== '').map((l) => l.search(/\S/)));
  return `${body.map((l) => l.slice(indent)).join('\n')}\n`;
}

test('Pages mirror builds every workspace lib from source, never from the Actions cache (audit L7-M4)', () => {
  const pages = read('.github/workflows/pages.yml');
  assert.doesNotMatch(pages, /uses:\s*\.\/\.github\/actions\/setup-node-libs/, 'the composite action uses the npm download cache');
  assert.doesNotMatch(pages, /uses:\s*actions\/cache(\/restore)?@/, 'no Actions cache restore at all');
  const setupNode = /uses: actions\/setup-node@[0-9a-f]{40} # v\S+/.exec(read('.github/actions/setup-node-libs/action.yml'))?.[0];
  assert.ok(setupNode !== undefined);
  assert.ok(pages.includes(setupNode), 'same pinned actions/setup-node as the rest of CI');
  // The published site is built by scripts/pages/build-pages.sh (typecheck, vite build, bundle scan, site verification).
  const order = ['npm ci --ignore-scripts', 'rm -rf packages/*/dist', 'npm run build:libs', 'bash scripts/pages/build-pages.sh'].map((s) => pages.indexOf(s));
  assert.ok(order.every((at) => at >= 0), `missing step: ${JSON.stringify(order)}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'install, clean, build libs, then build the app');
  // Every job builds its libraries from source: as many clean builds as jobs that run npm ci.
  const count = (needle) => pages.split(needle).length - 1;
  assert.equal(count('rm -rf packages/*/dist'), count('npm run build:libs'));
  assert.ok(count('npm run build:libs') >= 3, 'site, acceptance and release-gates each build libraries from source');
  // foundry-toolchain's own RPC cache is off as well.
  for (const m of pages.matchAll(/uses: foundry-rs\/foundry-toolchain@[0-9a-f]{40}[^\n]*\n((?: {8,}.*\n)+)/g)) {
    assert.match(m[1], /cache: false/, 'foundry-toolchain without its Actions cache');
  }
});

// A committed signed manifest under apps/web/deployments/ fails any web build that has no verification key.
test('web builds from the committed manifests receive the release public keys, and no other step does', () => {
  const env = 'GHOSTPAY_RELEASE_PUBKEYS: ${{ vars.GHOSTPAY_RELEASE_PUBKEYS }}';
  for (const [file, command] of [
    ['ci.yml', 'npm run build'],
    ['hosting-kit.yml', 'npm run build --workspace @ghostpay/web'],
    ['release.yml', 'bash scripts/release-build.sh'],
    ['nightly.yml', 'bash scripts/repro-check.sh --head'],
  ]) {
    const wf = read(`.github/workflows/${file}`);
    const keyed = wf.split(/\n(?= {6}- )/).filter((step) => step.includes(env));
    assert.equal(keyed.length, 1, `${file}: exactly one step is given the keys`);
    assert.ok(keyed[0].split('\n').some((l) => l.trim().replace(/^- /, '') === `run: ${command}`), `${file}: that step runs ${command}`);
    // Never workflow- or job-wide: Playwright and qualify-lean builds choose their own keys and manifests.
    assert.equal(wf.split('GHOSTPAY_RELEASE_PUBKEYS:').length - 1, 1, file);
  }
});

test('hosting-kit qualification runs for app-only changes and ties the package to the commit', () => {
  const wf = read('.github/workflows/hosting-kit.yml');
  const { workspaces } = loadRepo(root);
  const edges = internalDeps(workspaces);
  const closure = new Set();
  for (const stack = ['apps/web']; stack.length;) {
    const loc = stack.pop();
    if (!closure.has(loc)) { closure.add(loc); stack.push(...edges.get(loc)); }
  }
  for (const event of ['pull_request', 'push']) {
    const { paths } = trigger(wf, event);
    const starts = (f) => pathsMatch(paths, [f]);
    for (const f of ['tools/portable-hosting-kit/src/x.ts', 'tools/portable-hosting-kit/test/cli.test.mjs', '.github/workflows/hosting-kit.yml', '.github/actions/setup-node-libs/action.yml',
      'apps/web/public/_headers', 'apps/web/index.html', 'apps/web/help.html', 'apps/web/vite.config.ts', 'apps/web/scripts/x.mjs', 'apps/web/locales/en.json',
      'package.json', 'package-lock.json', 'tsconfig.base.json', 'scripts/build-workspaces.mjs', 'THIRD_PARTY.md']) assert.ok(starts(f), `${event}: ${f}`);
    // Every library in the web bundle starts it, and a package the bundle cannot contain does not.
    for (const { location } of workspaces) for (const f of ['src/x.ts', 'package.json']) assert.equal(starts(`${location}/${f}`), closure.has(location), `${event}: ${location}/${f}`);
    for (const f of ['docs/a.md', 'apps/web/README.md', 'apps/web/src/x.test.tsx', 'packages/pool-contracts/src/X.sol']) assert.ok(!starts(f), `${event}: ${f}`);
  }
  assert.deepEqual(trigger(wf, 'pull_request').types, ['opened', 'synchronize', 'reopened', 'ready_for_review']);
  for (const [id, body] of Object.entries(jobsOf(wf))) assert.equal(jobKey(body, 'if'), "github.event_name != 'pull_request' || github.event.pull_request.draft == false", `${id}: not on drafts`);
  assert.notEqual(trigger(wf, 'workflow_dispatch'), null, 'manual trigger stays');
  assert.match(wf, /concurrency:\n  group: .*\n  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/, 'cancel only for pull_request');
  const qualify = wf.slice(wf.indexOf('\n  qualify-ghostpay-web:'));
  // Existing behavior: the package records the commit (manifest source.commit via --git-dir) and a SHA label; verify re-checks the archive.
  assert.match(qualify, /--label "ci-\$\{GITHUB_SHA::12\}"/, 'label carries the commit SHA');
  assert.match(qualify, /--git-dir \.\.\/\.\./, 'manifest records the git commit');
  assert.match(qualify, /ghostpay-host\.mjs verify "\$RUNNER_TEMP\/ghostpay-web\.zip"/, 'archive is verified');
});


test('native workspace shard receives the executable pinned compiler and fails before tests when it is missing', { skip: noJq }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'gp-native-workflow-'));
  try {
    const bin = join(directory, 'bin');
    mkdirSync(bin);
    mkdirSync(join(directory, 'packages/contracts'), { recursive: true });
    writeFileSync(join(bin, 'anvil'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(bin, 'forge'), `#!/usr/bin/env bash
set -euo pipefail
[ "$*" = build ]
[ "\${STUB_COMPILER:-}" = missing ] && exit 0
mkdir -p "$TEST_SOLC_ROOT/.svm/0.8.28"
printf '#!/bin/sh\nexit 0\n' > "$TEST_SOLC_ROOT/.svm/0.8.28/solc-0.8.28"
chmod +x "$TEST_SOLC_ROOT/.svm/0.8.28/solc-0.8.28"
`, { mode: 0o755 });
    writeFileSync(join(bin, 'npm'), `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = query ]; then
  printf '[{"location":"packages/aaa"},{"location":"packages/chain-adapters"}]\n'
  exit 0
fi
[ "$*" = 'test -w packages/chain-adapters --if-present' ]
[ "\${REQUIRE_ANVIL:-}" = 1 ]
[ -x "\${ANVIL_BIN:-}" ]
[ -x "\${SOLC_BIN:-}" ]
[ "$SOLC_BIN" = "$TEST_SOLC_ROOT/.svm/0.8.28/solc-0.8.28" ]
printf 'native tests invoked\n' >> "$TEST_SOLC_ROOT/calls"
`, { mode: 0o755 });
    const script = join(directory, 'unit-tests.sh');
    // Redirect the compiler cache path into the disposable fixture without changing the process home directory.
    writeFileSync(script, stepScript(read('.github/workflows/ci.yml'), 'Unit tests', 'name').replaceAll('$HOME/.svm', '$TEST_SOLC_ROOT/.svm'));
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GROUP: 'rest-1', TEST_SOLC_ROOT: directory };
    const result = spawnSync('bash', [script], { cwd: directory, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(readFileSync(join(directory, 'calls'), 'utf8'), 'native tests invoked\n');
    rmSync(join(directory, '.svm'), { recursive: true });
    rmSync(join(directory, 'calls'));
    const missing = spawnSync('bash', [script], { cwd: directory, env: { ...env, STUB_COMPILER: 'missing' }, encoding: 'utf8' });
    assert.notEqual(missing.status, 0, 'an absent compiler must fail the shard');
    assert.throws(() => readFileSync(join(directory, 'calls')), { code: 'ENOENT' }, 'tests must not run when the required compiler is unavailable');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
