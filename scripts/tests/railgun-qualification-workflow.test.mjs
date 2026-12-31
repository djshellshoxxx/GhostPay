// The promises of .github/workflows/railgun-qualification.yml and of its scripts in scripts/railgun. No network.
//   node --test scripts/tests/railgun-qualification-workflow.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { problemsOf } from '../railgun/check-evidence.mjs';
import { EXPECTED, WANTED, judgeProbes, judgeTests } from '../railgun/engines.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const NAME = 'railgun-qualification.yml';
const WORKFLOWS = join(root, '.github/workflows');
const SCRIPTS = join(root, 'scripts/railgun');
const workflow = readFileSync(join(WORKFLOWS, NAME), 'utf8');

/** `owner/repo@sha # version` of every action that the other workflows and the local actions use. */
const KNOWN_PINS = new Set(
  [...readdirSync(WORKFLOWS).filter((f) => f !== NAME).map((f) => join(WORKFLOWS, f)),
    ...readdirSync(join(root, '.github/actions')).map((d) => join(root, '.github/actions', d, 'action.yml'))]
    .flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/uses: ([^\s@]+@[0-9a-f]{40} # v\S+)/g)].map((m) => m[1])),
);
/** What starts the workflow, exactly. */
const TRIGGERS = `
  pull_request:
    paths:
      - '.github/workflows/railgun-qualification.yml'
      - 'scripts/railgun/**'
      - 'scripts/lib/is-main.mjs'
      - 'scripts/tests/railgun-qualification-workflow.test.mjs'
      - 'scripts/integration/prepare-external-fixtures.mjs'
      - 'scripts/integration/external-fixtures.pins.json'
      - 'apps/web/src/features/railgun/**'
      - 'apps/web/e2e/railgun*'
      - 'apps/web/e2e/railgun/**'
      - 'apps/web/playwright.railgun.config.ts'
      - 'apps/web/index.html'
      - 'apps/web/public/_headers'
      - 'apps/web/vite.config.ts'
      - 'apps/web/package.json'
      - 'apps/web/src/App.tsx'
      - 'apps/web/scripts/scan-bundle.mjs'
      - 'apps/web/scripts/isMain.mjs'
      - 'apps/web/scripts/localBuildProfile.mjs'
      - 'apps/web/e2e/devnet/scan-dist.mjs'
      - 'packages/settlement-*/**'
      - 'packages/external-pools*/**'
      - 'tools/railgun-*/**'
      - 'package-lock.json'
  schedule:
    - cron: '23 5 * * *'
  workflow_dispatch:`;
/** The inputs of every action, exactly. `JOB` and `ENGINE` stand for the values of the job. */
const INPUTS = {
  'actions/checkout': ['ref: ${{ github.event.pull_request.head.sha || github.sha }}', 'fetch-depth: 1', 'persist-credentials: false'],
  'actions/setup-node': ["node-version: '22'", 'cache: npm', 'cache-dependency-path: |', '  package-lock.json', '  tools/railgun-qualification/package-lock.json', '  tools/railgun-runtime/package-lock.json'],
  'foundry-rs/foundry-toolchain': ['version: v1.8.5'],
  'actions/cache': ['path: ~/.cache/ms-playwright', "key: railgun-playwright-${{ runner.os }}-ENGINE-${{ hashFiles('package-lock.json', 'tools/railgun-runtime/package-lock.json') }}"],
  'actions/upload-artifact': ['name: railgun-JOB-evidence', 'path: ${{ runner.temp }}/railgun-evidence/*.json', 'if-no-files-found: error', 'retention-days: 14'],
};
const RUNTIME = 'working-directory: tools/railgun-runtime';
const HARNESS = 'working-directory: tools/railgun-qualification';
const SHA_OF_BUILD = 'RUNTIME_SHA256: ${{ needs.build.outputs.runtime-sha256 }}';
const PREPARE = ['actions/checkout', 'actions/setup-node', 'foundry-rs/foundry-toolchain', ['run: bash scripts/railgun/prepare.sh']];
/**
 * Every step of every job, exactly and in order: the name of an action, or the lines of a command without its `name`.
 * A list of forbidden words does not see `cmd &`, `if ! cmd`, another `shell:` or a flag such as `--allow-dirty`. So a
 * change of a command, of its folder or of its environment needs a reviewed edit here.
 */
const STEPS = {
  build: [...PREPARE,
    ['id: runtime', RUNTIME, 'run: |', '  npm run build', "  sha256=\"$(sha256sum dist/railgun-runtime/manifest.json | cut -d ' ' -f 1)\"", '  echo "sha256=$sha256" >> "$GITHUB_OUTPUT"']],
  runtime: [...PREPARE, 'actions/cache', ['run: ./tools/railgun-runtime/node_modules/.bin/playwright install --with-deps chromium'],
    [RUNTIME, 'run: |', '  npm run check', '  bash ../../scripts/railgun/run-tests.sh 0 0 npm test'],
    [RUNTIME, 'env:', `  ${SHA_OF_BUILD}`, 'run: |', '  npm run build', '  node build.mjs --out "$RUNNER_TEMP/runtime-second"', '  diff -r dist/railgun-runtime "$RUNNER_TEMP/runtime-second"',
      '  echo "$RUNTIME_SHA256  dist/railgun-runtime/manifest.json" | sha256sum -c -'],
    [RUNTIME, 'run: bash ../../scripts/railgun/run-tests.sh 0 0 npm run test:browser'],
    [RUNTIME, 'run: bash ../../scripts/railgun/run-tests.sh 0 0 npm run test:e2e']],
  harness: [...PREPARE,
    [HARNESS, 'run: bash ../../scripts/railgun/run-tests.sh 3 0 npm test'],
    [HARNESS, 'run: npm run e2e'],
    [HARNESS, 'env:', "  REQUIRE_ANVIL: '1'", 'run: bash ../../scripts/railgun/run-tests.sh 0 1 node --test test/port.e2e.test.mjs'],
    [HARNESS, 'env:', "  REQUIRE_ANVIL: '1'", 'run: bash ../../scripts/railgun/run-tests.sh 0 0 node --test test/recovery.e2e.test.mjs'],
    [`${HARNESS}/evidence`, 'run: node ../../../scripts/railgun/check-evidence.mjs "$RUNNER_TEMP/railgun-evidence" local-e2e.json port-e2e.json recovery-e2e.json'],
    'actions/upload-artifact'],
  app: [...PREPARE, 'actions/cache', ['run: ./node_modules/.bin/playwright install --with-deps chromium'],
    ['run: npm run test:e2e:railgun -w @ghostpay/web'],
    ['env:', `  ${SHA_OF_BUILD}`, 'run: |', '  node apps/web/e2e/railgun/evidence.mjs --out "$RUNNER_TEMP/railgun-browser.json"',
      '  node scripts/railgun/check-evidence.mjs "$RUNNER_TEMP/railgun-evidence" "$RUNNER_TEMP/railgun-browser.json"'],
    'actions/upload-artifact'],
  engines: [...PREPARE, 'actions/cache', ['run: ./tools/railgun-runtime/node_modules/.bin/playwright install --with-deps ${{ matrix.engine }}'],
    ['env:', '  ENGINE: ${{ matrix.engine }}', 'run: |', '  node scripts/railgun/engines.mjs "$ENGINE" --out "$RUNNER_TEMP/runtime-$ENGINE.json"',
      '  node scripts/railgun/check-evidence.mjs "$RUNNER_TEMP/railgun-evidence" "$RUNNER_TEMP/runtime-$ENGINE.json"'],
    'actions/upload-artifact'],
};

/** Lines under `key:` at `indent`, without empty lines. No YAML package is declared, so this reads the block style of the file. */
function block(lines, key, indent) {
  const pad = ' '.repeat(indent);
  const start = lines.findIndex((l) => l.startsWith(`${pad}${key}:`));
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && l.trim() !== '' && l.search(/\S/) <= indent);
  return lines.slice(start + 1, end < 0 ? undefined : end).filter((l) => l.trim() !== '');
}
const value = (lines, key, indent) => lines.find((l) => l.startsWith(`${' '.repeat(indent)}${key}: `))?.slice(indent + key.length + 2).replace(/ #.*$/, '').trim();
function steps(job) {
  const out = [];
  for (const l of block(job, 'steps', 4) ?? []) {
    if (l.startsWith('      - ')) out.push([]);
    out.at(-1)?.push(l.replace(/^ {6}- /, '        '));
  }
  return out;
}

/** Every broken promise as one line of text. */
function broken(text) {
  const problems = [];
  const want = (ok, what) => { if (!ok) problems.push(what); };
  const lines = text.split('\n').filter((l) => !/^\s*#/.test(l));
  const code = lines.join('\n');

  const keysOf = (list, indent) => list.filter((l) => l.search(/\S/) === indent && !l.trim().startsWith('- ')).map((l) => l.trim().replace(/:.*$/, '')).join();
  want(keysOf(lines, 0) === 'name,on,permissions,concurrency,defaults,jobs', `top keys: ${keysOf(lines, 0)}`);
  want(`\n${(block(lines, 'on', 0) ?? []).join('\n')}` === TRIGGERS, 'the triggers changed');

  want((block(lines, 'permissions', 0) ?? []).join().trim() === 'contents: read', 'top permissions are not contents: read');
  want(!/:\s*write\b|write-all|read-all/.test(code), 'a write permission');
  want(!/\bsecrets\b|github\.token|GITHUB_TOKEN|GH_TOKEN/i.test(code), 'a secret or a token');
  want(!/continue-on-error/.test(code), 'continue-on-error');
  want(!/^\s*(?:- )?if:/m.test(code), 'a condition can skip a step or a job');
  want(!/\|\||;\s*true\b|set \+|\bexit 0\b/.test(code.replace(/\$\{\{.*?\}\}/g, '')), 'a command hides a failure');
  want(/\$\{\{ github\.event_name == 'pull_request' \}\}/.test(value(block(lines, 'concurrency', 0) ?? [], 'cancel-in-progress', 2) ?? ''), 'older runs of a pull request are not cancelled');
  want(value(block(lines, 'concurrency', 0) ?? [], 'group', 2) === 'railgun-qualification-${{ github.event.pull_request.number || github.run_id }}', 'the concurrency group changed');
  want((block(lines, 'defaults', 0) ?? []).join('\n') === '  run:\n    shell: bash', 'steps run without pipefail');

  const jobs = block(lines, 'jobs', 0) ?? [];
  const names = jobs.filter((l) => /^ {2}\S/.test(l)).map((l) => l.trim().slice(0, -1));
  want(names.join() === Object.keys(STEPS).join(), `jobs: ${names.join()}`);
  for (const name of names) {
    const job = block(jobs, name, 2);
    const extra = { build: 'outputs,', engines: 'strategy,' }[name] ?? '';
    want(keysOf(job, 4) === `name,${name === 'build' ? '' : 'needs,'}runs-on,timeout-minutes,permissions,${extra}steps`, `${name}: keys ${keysOf(job, 4)}`);
    want(value(job, 'runs-on', 4) === 'ubuntu-24.04', `${name}: another runner`);
    if (name === 'engines') want((block(job, 'strategy', 4) ?? []).map((l) => l.slice(6)).join('\n') === 'fail-fast: false\nmatrix:\n  engine: [firefox, webkit]', 'engines: the matrix changed');
    const minutes = Number(value(job, 'timeout-minutes', 4));
    want(minutes > 0 && minutes <= 25, `${name}: timeout ${minutes}`);
    want((block(job, 'permissions', 4) ?? []).join().trim() === 'contents: read', `${name}: permissions`);
    want(name === 'build' || value(job, 'needs', 4) === 'build', `${name}: does not wait for the build`);
    const outputs = block(job, 'outputs', 4) ?? [];
    want(outputs.length === 0 || (name === 'build' && outputs.join().trim() === 'runtime-sha256: ${{ steps.runtime.outputs.sha256 }}'), `${name}: outputs`);

    const all = steps(job).map((step) => step.map((l) => l.slice(8)));
    const wanted = STEPS[name] ?? [];
    want(all.length === wanted.length, `${name}: ${all.length} steps, not ${wanted.length}`);
    for (const [i, step] of all.entries()) {
      const uses = step.find((l) => l.startsWith('uses: '))?.slice(6).trim();
      if (uses === undefined) {
        const found = step.filter((l) => !l.startsWith('name: ')).join('\n');
        want(Array.isArray(wanted[i]) && found === wanted[i].join('\n'), `${name}: step ${i + 1} is not the agreed one:\n${found}`);
        continue;
      }
      want(KNOWN_PINS.has(uses), `not a pin that this repository already uses: ${uses}`);
      const action = uses.split('@')[0];
      want(action === wanted[i], `${name}: step ${i + 1} is ${action}, not ${wanted[i]}`);
      const engine = name === 'engines' ? '${{ matrix.engine }}' : 'chromium';
      const inputs = (INPUTS[action] ?? []).map((l) => `  ${l.replace('ENGINE', engine).replace('JOB', name === 'engines' ? engine : name)}`);
      want(step.slice(1).join('\n') === ['with:', ...inputs].join('\n') && step[0].startsWith('uses: '), `${name}: ${action} has other inputs:\n${step.join('\n')}`);
    }
  }
  return problems;
}

test('the RAILGUN qualification workflow keeps its promises', () => {
  assert.ok(KNOWN_PINS.size > 5);
  assert.deepEqual(broken(workflow), []);
});

test('the check above sees each broken promise', () => {
  assert.deepEqual(broken(workflow), []);
  const swap = (from, to) => (t) => t.replace(from, to);
  const step = (text) => (t) => t.replace('      - run: bash scripts/railgun/prepare.sh\n', `${text}\n      - run: bash scripts/railgun/prepare.sh\n`);
  const upload = (path) => step(`      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2\n        with:\n          name: x\n          path: ${path}\n          if-no-files-found: error`);
  const mutants = {
    'write permission': swap(/permissions:\n {2}contents: read/, 'permissions:\n  contents: write'),
    'job permission': swap(/permissions:\n {6}contents: read/, 'permissions:\n      contents: read\n      actions: read'),
    'target trigger': swap('  pull_request:', '  pull_request_target:'),
    'lost path': swap("      - 'tools/railgun-*/**'\n", ''),
    secret: step('      - run: echo "${{ secrets.TOKEN }}"'),
    'continue-on-error': step('      - run: npm test\n        continue-on-error: true'),
    condition: step('      - run: npm test\n        if: always()'),
    'or true': swap('run: npm run e2e', 'run: npm run e2e || true'),
    'allowed skip': swap('run-tests.sh 0 0 npm run test:e2e', 'run-tests.sh 5 0 npm run test:e2e'),
    'tag instead of a SHA': swap(/actions\/checkout@[0-9a-f]{40}/, 'actions/checkout@v7'),
    'new action': step('      - uses: other/action@3d3c42e5aac5ba805825da76410c181273ba90b1 # v1.0.0'),
    'libs cache with build output': step('      - uses: ./.github/actions/setup-node-libs'),
    credentials: swap('persist-credentials: false', 'persist-credentials: true'),
    'full history': swap('fetch-depth: 1', 'fetch-depth: 0'),
    'runtime dist upload': upload('tools/railgun-runtime/dist'),
    'circuit file upload': upload('tools/railgun-runtime/.cache/artifacts'),
    'evidence folder of the tree': swap('${{ runner.temp }}/railgun-evidence/*.json', 'tools/railgun-qualification/evidence/*.json'),
    'cache of a build': swap('path: ~/.cache/ms-playwright', 'path: tools/railgun-runtime/dist'),
    'empty upload': swap('if-no-files-found: error', 'if-no-files-found: warn'),
    'long job': swap('timeout-minutes: 25', 'timeout-minutes: 60'),
    'no cancel': swap(/cancel-in-progress: .*/, 'cancel-in-progress: false'),
    'no pipefail': swap(/defaults:\n {2}run:\n(?: {4}#.*\n)* {4}shell: bash\n/, ''),
    'lost command': swap('          node build.mjs --out "$RUNNER_TEMP/runtime-second"\n', ''),
    'todo allowed in the recovery': swap('run-tests.sh 0 0 node --test test/recovery', 'run-tests.sh 0 1 node --test test/recovery'),
    // V4CI-2: the changes below left the first version of this test green.
    'V4CI-2 a: a step shell without -e': swap('      - run: npm run test:e2e:railgun -w @ghostpay/web', '      - shell: bash {0}\n        run: |\n          npm run test:e2e:railgun -w @ghostpay/web\n          echo done'),
    'V4CI-2 a: a job shell without -e': swap('  harness:\n', '  harness:\n    defaults:\n      run:\n        shell: bash {0}\n'),
    'V4CI-2 a: a top shell without -e': swap('    shell: bash\n', '    shell: bash {0}\n'),
    'V4CI-2 b: a command in the background': swap('run: npm run e2e\n', 'run: npm run e2e & sleep 1\n'),
    'V4CI-2 b: a negated command': swap('run: npm run e2e\n', 'run: "if ! npm run e2e; then echo red; fi"\n'),
    'V4CI-2 c: no WebKit': swap('engine: [firefox, webkit]', 'engine: [firefox]'),
    'V4CI-2 c: Chromium only': swap('engine: [firefox, webkit]', 'engine: [chromium]'),
    'V4CI-2 c: an engine taken out': swap('engine: [firefox, webkit]', 'engine: [firefox, webkit]\n        exclude:\n          - engine: webkit'),
    'V4CI-2 d: evidence of a dirty tree': swap('evidence.mjs --out', 'evidence.mjs --allow-dirty --out'),
    'V4CI-2 e: no SHA of the build in the app job': swap('          RUNTIME_SHA256: ${{ needs.build.outputs.runtime-sha256 }}\n        run: |\n          node apps', '          X: y\n        run: |\n          node apps'),
    'V4CI-2 f: no REQUIRE_ANVIL': swap("REQUIRE_ANVIL: '1'", "REQUIRE_X: '1'"),
    'V4CI-2 g: only for some branches': swap('  pull_request:\n', '  pull_request:\n    branches: [release]\n'),
    'V4CI-2 g: only for some events': swap('  pull_request:\n', '  pull_request:\n    types: [labeled]\n'),
    'V4CI-2 h: the scripts do not start it': swap("      - 'scripts/railgun/**'\n", ''),
    'V4CI-2 h: the fixture pins do not start it': swap("      - 'scripts/integration/external-fixtures.pins.json'\n", ''),
    'W6-SHARED-2: the page policy does not start it': swap("      - 'apps/web/index.html'\n", ''),
    'W6-SHARED-2: the hosting policy does not start it': swap("      - 'apps/web/public/_headers'\n", ''),
    'no schedule': swap("    - cron: '23 5 * * *'", "    - cron: '23 5 1 1 *'"),
    'another repository': swap('          fetch-depth: 1\n', '          fetch-depth: 1\n          repository: other/repo\n'),
    'a larger cache by a second path': swap('path: ~/.cache/ms-playwright', 'path: |\n            ~/.cache/ms-playwright\n            tools/railgun-runtime/dist'),
    'one more file in the evidence folder': swap('local-e2e.json port-e2e.json recovery-e2e.json', 'local-e2e.json port-e2e.json recovery-e2e.json; cp ../.cache/x.json "$RUNNER_TEMP/railgun-evidence"'),
    'one waiting manual run': swap('github.event.pull_request.number || github.run_id', 'github.ref'),
    'self-hosted runner': swap('runs-on: ubuntu-24.04', 'runs-on: self-hosted'),
    'lost job': swap(/\n {2}harness:\n[\s\S]*?(?=\n {2}app:\n)/, ''),
  };
  for (const [name, change] of Object.entries(mutants)) {
    const text = change(workflow);
    assert.notEqual(text, workflow, `${name}: the change did not apply`);
    assert.notDeepEqual(broken(text), [], name);
  }
});

test('the scripts of the workflow hide no failure and carry no secret', () => {
  for (const f of readdirSync(SCRIPTS)) {
    const text = readFileSync(join(SCRIPTS, f), 'utf8');
    assert.doesNotMatch(text, /\|\| (?:true|:|echo)|set \+e|continue-on-error|exit 0|secrets\.|_TOKEN/, f);
    if (f.endsWith('.sh')) assert.match(text, /^set -euo pipefail$/m, f);
  }
  // Every script that a step names is there.
  for (const [, f] of workflow.matchAll(/scripts\/railgun\/([a-z-]+\.(?:sh|mjs))/g)) assert.ok(existsSync(join(SCRIPTS, f)), f);
});

test('release and Pages workflows do not name the RAILGUN tools', () => {
  for (const f of ['release.yml', 'pages.yml', 'hosting-kit.yml']) assert.doesNotMatch(readFileSync(join(WORKFLOWS, f), 'utf8'), /tools\/railgun|railgun-runtime/, f);
});

const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rg-workflow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('V4CI-1 run-tests.sh: a failure, a skip, a todo and a missing summary end with an error', (t) => {
  const run = (skips, todos, ...command) => spawnSync('bash', [join(SCRIPTS, 'run-tests.sh'), skips, todos, ...command], { encoding: 'utf8' }).status;
  const says = (skips, todos, text) => run(skips, todos, 'bash', '-c', `printf '${text}\\n'`);
  assert.equal(says('0', '0', 'ℹ skipped 0\\nℹ todo 0'), 0);
  assert.equal(says('0', '0', '\\033[34mℹ skipped 0\\033[39m\\n\\033[34mℹ todo 0\\033[39m'), 0);
  assert.equal(says('0', '0', '# skipped 0\\n# todo 0'), 0);
  assert.equal(says('3', '1', 'ℹ skipped 3\\nℹ todo 1'), 0);
  assert.equal(says('0', '0', 'ℹ skipped 1\\nℹ todo 0'), 1);
  assert.equal(says('3', '0', 'ℹ skipped 0\\nℹ todo 0'), 1);
  assert.equal(says('0', '0', 'ℹ skipped 0\\nℹ todo 1'), 1);
  assert.equal(says('0', '1', 'ℹ skipped 0\\nℹ todo 0'), 1);
  assert.equal(says('0', '1', 'ℹ skipped 0\\nℹ todo 2'), 1);
  assert.equal(says('0', '0', 'ℹ skipped 0'), 1);
  assert.equal(says('0', '0', 'nothing'), 1);
  assert.equal(says('0', '0', 'ℹ skipped 0\\nℹ todo 0\\nℹ skipped 0\\nℹ todo 0'), 1);
  assert.equal(run('0', '0', 'bash', '-c', 'printf "ℹ skipped 0\\nℹ todo 0\\n"; exit 7'), 7);

  // The same with the real test runner: it ends with 0 for a failing test that is marked todo.
  const file = join(temp(t), 'x.test.mjs');
  const env = { ...process.env, NODE_TEST_CONTEXT: undefined };
  const real = (options, body) => {
    writeFileSync(file, `import { test } from 'node:test';\ntest('x', ${options}, () => { ${body} });\n`);
    const alone = spawnSync(process.execPath, ['--test', file], { env }).status;
    return [alone, spawnSync('bash', [join(SCRIPTS, 'run-tests.sh'), '0', '0', process.execPath, '--test', file], { env }).status];
  };
  assert.deepEqual(real('{}', ''), [0, 0]);
  assert.deepEqual(real('{}', "throw new Error('x')"), [1, 1]);
  assert.deepEqual(real("{ todo: 'later' }", "throw new Error('x')"), [0, 1]);
  assert.deepEqual(real("{ skip: 'later' }", ''), [0, 1]);
});

test('prepare.sh: a failed download ends it before the next step', (t) => {
  const dir = temp(t);
  for (const d of ['scripts/railgun', 'tools/railgun-qualification', 'tools/railgun-runtime', 'bin']) mkdirSync(join(dir, d), { recursive: true });
  copyFileSync(join(SCRIPTS, 'prepare.sh'), join(dir, 'scripts/railgun/prepare.sh'));
  for (const name of ['npm', 'node']) {
    writeFileSync(join(dir, 'bin', name), `#!/bin/bash\necho "${name} $*" >> "$CALLS"\ncase "${name} $*" in *"$FAIL"*) exit 9 ;; esac\n`);
    chmodSync(join(dir, 'bin', name), 0o755);
  }
  const run = (fail) => {
    const calls = join(dir, `calls-${fail.length}`);
    const { status } = spawnSync('bash', [join(dir, 'scripts/railgun/prepare.sh')], { encoding: 'utf8', env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, CALLS: calls, FAIL: fail } });
    return { status, calls: readFileSync(calls, 'utf8').trim().split('\n').length };
  };
  assert.deepEqual(run('nothing fails here'), { status: 0, calls: 6 });
  assert.deepEqual(run('npm ci'), { status: 9, calls: 1 });
  assert.deepEqual(run('prepare-external-fixtures.mjs'), { status: 9, calls: 4 });
  assert.deepEqual(run('run artifacts'), { status: 9, calls: 5 });
  assert.deepEqual(run('build:libs'), { status: 9, calls: 6 });
});

test('check-evidence.mjs takes only a pass of this commit', (t) => {
  const head = 'a'.repeat(40);
  const runtimeSha256 = 'b'.repeat(64);
  const now = { head, runtimeSha256 };
  const harness = { kind: 'railgun-adapter-real-sdk-port-e2e', base: { commit: head, changedFiles: [] }, result: 'PASS', checks: [{ id: 'x', pass: true }], defects: [], residuals: [{ id: 'R1-W1c-D1.engineAssertedPoi' }] };
  const recovery = { ...harness, kind: 'railgun-recovery-real-sdk-e2e', residuals: [] };
  const { defects: _d, residuals: _r, ...local } = { ...harness, kind: 'railgun-sdk-local-e2e' };
  const fixed = { id: 'X-1', severity: 'high', reproduced: false };
  const defect = { ...fixed, reproduced: true };
  const browser = { format: 'ghostpay-railgun-browser/1', commit: head, dirty: false, runtimeManifestSha256: runtimeSha256, counts: { passed: 2, knownDefects: 1, other: 0 } };
  const engine = { format: 'ghostpay-railgun-engine/1', commit: head, dirty: false, browser: { name: 'webkit' }, result: 'supported', problems: [] };
  for (const good of [harness, recovery, local, { ...harness, defects: [fixed] }, browser, engine]) assert.deepEqual(problemsOf(good, now), []);
  const bad = [
    { ...harness, base: { ...harness.base, commit: 'c'.repeat(40) } }, { ...harness, base: { ...harness.base, changedFiles: ['x'] } }, { ...harness, base: undefined },
    { ...harness, result: 'FAIL' }, { ...harness, checks: [] }, { ...harness, checks: [{ id: 'x', pass: false }] },
    // V4CI-1: a reproduced defect leaves `result` at PASS. An unknown residual hides a test in the same way.
    { ...harness, defects: [defect] }, { ...recovery, defects: [fixed, defect] }, { ...local, defects: [defect] }, { ...harness, defects: [{ ...fixed, reproduced: undefined }] }, { ...harness, defects: undefined }, { ...recovery, defects: undefined },
    { ...harness, residuals: [] }, { ...harness, residuals: [...harness.residuals, { id: 'new' }] }, { ...recovery, residuals: harness.residuals }, { ...local, residuals: harness.residuals },
    { ...browser, commit: 'c'.repeat(40) }, { ...browser, dirty: true }, { ...browser, runtimeManifestSha256: 'd'.repeat(64) }, { ...browser, counts: { passed: 2, other: 1 } },
    { ...engine, commit: 'c'.repeat(40) }, { ...engine, result: 'failed' }, { ...engine, problems: ['x'] }, { ...engine, dirty: true },
    // V4CI-3: the other result needs an edit of EXPECTED, and so does an unknown engine.
    { ...engine, result: 'unsupported browser' }, { ...engine, browser: { name: 'other' } }, { ...engine, browser: undefined },
    { kind: 'manifest' }, {}, null,
  ];
  for (const e of bad) assert.notDeepEqual(problemsOf(e, now), [], JSON.stringify(e));

  // The evidence that git tracks comes from an earlier commit, so a run that wrote nothing cannot hand it out. It is read from
  // the commit: after a local run the file in the checkout is a new one.
  const dir = temp(t);
  const out = join(dir, 'evidence');
  const old = join(dir, 'port-e2e.json');
  writeFileSync(old, execFileSync('git', ['-C', root, 'show', 'HEAD:tools/railgun-qualification/evidence/port-e2e.json'], { maxBuffer: 1 << 26 }));
  const r = spawnSync(process.execPath, [join(SCRIPTS, 'check-evidence.mjs'), out, old], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /made from commit/);
  assert.equal(existsSync(out), false, 'nothing is copied');
});

test('engines.mjs: "unsupported browser" comes only from the check of the runtime', () => {
  const works = { mode: 'none', started: 'started', code: 'ok', fatal: null, rpc: 5, databases: 1 };
  const refuses = { mode: 'none', started: 'started', code: 'csp-not-enforced', fatal: 'csp-not-enforced', rpc: 0, databases: 0 };
  assert.equal(judgeProbes([works, works]), 'supported');
  assert.equal(judgeProbes([refuses, refuses]), 'unsupported browser');
  assert.throws(() => judgeProbes([works, refuses]), /one header mode only/);
  for (const p of [
    { ...works, code: 'store-locked', fatal: 'store-locked' }, { ...works, started: 'worker', code: 'worker' }, { ...works, started: 'csp', code: 'csp' }, { ...works, fatal: 'fatal' },
    { ...refuses, rpc: 1 }, { ...refuses, databases: 1 }, { ...refuses, fatal: null },
  ]) assert.throws(() => judgeProbes([works, p]), /neither started nor refused/, JSON.stringify(p));
  assert.throws(() => judgeProbes([]), /no probe/);
});

test('engines.mjs: every wanted test has to run and pass', () => {
  const source = readFileSync(join(root, 'tools/railgun-runtime/test/runtime.browser.test.mjs'), 'utf8');
  const names = [...source.matchAll(/^ *test\(['`](.+?)['`],/gm)].flatMap(([, name]) => (name.includes('${mode}') ? ['none', 'hosting'].map((h) => name.replace('${mode}', h)) : [name]));
  const tests = names.filter((n) => Object.keys(WANTED).some((id) => n.includes(id))).map((name) => ({ name, ok: true, skipped: false, todo: false }));
  assert.deepEqual(judgeTests(tests), [], 'the counts in engines.mjs fit the test file');
  assert.notDeepEqual(judgeTests(tests.slice(1)), []);
  assert.notDeepEqual(judgeTests([]), []);
  assert.notDeepEqual(judgeTests(tests.map((x, i) => (i === 0 ? { ...x, ok: false } : x))), []);
  assert.notDeepEqual(judgeTests(tests.map((x, i) => (i === 0 ? { ...x, skipped: true } : x))), []);
  assert.notDeepEqual(judgeTests(tests.map((x, i) => (i === 0 ? { ...x, todo: true } : x))), []);
  assert.notDeepEqual(judgeTests([...tests, { name: 'file', ok: false, skipped: false }]), []);
});

/**
 * engines.mjs as the job runs it, with a page and a test file that the test controls. `page` changes the defaults of the
 * stub set-up, and `edit` changes the script.
 */
function engineRun(t, { engine = 'firefox', page = '', tests = '', edit = (x) => x }) {
  const dir = temp(t);
  for (const d of ['scripts/railgun', 'tools/railgun-runtime/test']) mkdirSync(join(dir, d), { recursive: true });
  const source = readFileSync(join(SCRIPTS, 'engines.mjs'), 'utf8');
  writeFileSync(join(dir, 'scripts/railgun/engines.mjs'), edit(source));
  mkdirSync(join(dir, 'scripts/lib'));
  copyFileSync(join(SCRIPTS, '../lib/is-main.mjs'), join(dir, 'scripts/lib/is-main.mjs'));
  writeFileSync(join(dir, 'tools/railgun-runtime/test/browser.testutil.mjs'), `
    export const HEADER_MODES = ['none', 'hosting'];
    export const newKey = () => '00';
    const works = { name: process.env.RG_BROWSER, start: async () => 'started', boot: async () => ({ ok: true }), fatal: null, startAll: async () => {} };
    const refuses = { boot: async () => ({ ok: false, code: 'csp-not-enforced' }), fatal: 'csp-not-enforced' };
    const page = { ...works, ${page} };
    export async function startAll() {
      await page.startAll();
      return { tap: { methods: [] }, browser: { browserType: () => ({ name: () => page.name }), version: () => '1.0' }, close: async () => {} };
    }
    export async function openPage() {
      return { rg: async (what) => (what === 'start' ? page.start() : page.fatal), call: () => page.boot(), bootArgs: () => ({}), page: { evaluate: async () => 0 }, close: async () => {} };
    }`);
  const good = Object.entries(WANTED).flatMap(([id, n]) => Array.from({ length: n }, (_, i) => `test('${id}: ${i}', () => {});`)).join('\n');
  writeFileSync(join(dir, 'tools/railgun-runtime/test/runtime.browser.test.mjs'), `import { test } from 'node:test';\n${good}\n${tests}\n`);
  const git = (...args) => assert.equal(spawnSync('git', ['-C', dir, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', '-c', 'commit.gpgsign=false', ...args]).status, 0);
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'x');
  const out = join(temp(t), 'evidence.json');
  const summary = join(temp(t), 'summary.md');
  writeFileSync(summary, '');
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(dir, 'scripts/railgun/engines.mjs'), engine, '--out', out], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined, GITHUB_STEP_SUMMARY: summary },
  });
  return { status, text: stdout + stderr, summary: readFileSync(summary, 'utf8'), evidence: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null };
}

test('V4CI-2 engines.mjs: the exit code is 0 only for a full pass in the engine that was asked for', (t) => {
  const pass = engineRun(t, {});
  assert.equal(pass.status, 0, pass.text);
  assert.match(pass.summary, /^### RAILGUN runtime in firefox 1\.0\n\nSupported: 11 passed, 0 problems/);
  assert.deepEqual([pass.evidence.result, pass.evidence.dirty, pass.evidence.browser.name, pass.evidence.problems], ['supported', false, 'firefox', []]);

  for (const [what, tests] of Object.entries({
    'a failing test': "test('RT-W01: x', () => { throw new Error('x'); });", 'a failing todo test': "test('RT-W01: x', { todo: true }, () => { throw new Error('x'); });",
    'a skipped test': "test('RT-W01: x', { skip: true }, () => {});", 'a file that breaks': "throw new Error('x');",
  })) {
    const r = engineRun(t, { tests });
    assert.equal(r.status, 1, what);
    assert.match(r.summary, /^### RAILGUN runtime in firefox 1\.0: failed\n/, what);
    assert.equal(r.evidence.result, 'failed', what);
  }
  const other = engineRun(t, { page: "name: 'chromium'" });
  assert.equal(other.status, 1);
  assert.match(other.summary, /failed\n\n {4}the test set-up started chromium, not firefox/);
  const unknown = engineRun(t, { engine: 'constructor' });
  assert.equal(unknown.status, 1);
  assert.match(unknown.text, /usage/);
});

test('V4CI-3 engines.mjs: a result other than the expected one is an error, in both directions', (t) => {
  assert.deepEqual(Object.keys(EXPECTED), ['firefox', 'webkit', 'chromium']);
  for (const x of Object.values(EXPECTED)) assert.ok(['supported', 'unsupported browser'].includes(x));
  assert.equal(EXPECTED.chromium, 'supported');
  // Here "supported" is expected of every engine, whatever the table says, except where the test changes it.
  const table = (firefox) => (source) => {
    const text = source.replace(/firefox: '[a-z ]+'/, `firefox: '${firefox}'`);
    assert.match(text, new RegExp(`firefox: '${firefox}'`));
    return text;
  };
  const lost = engineRun(t, { page: '...refuses', edit: table('supported') });
  assert.equal(lost.status, 1);
  assert.match(lost.summary, /: failed\n\nUnsupported browser: .*\n- the result is "unsupported browser", and EXPECTED .* says "supported"/);
  assert.equal(lost.evidence.result, 'failed');
  const agreed = engineRun(t, { page: '...refuses', edit: table('unsupported browser') });
  assert.equal(agreed.status, 0, agreed.text);
  assert.match(agreed.summary, /^### RAILGUN runtime in firefox 1\.0\n\nUnsupported browser/);
  assert.equal(agreed.evidence.result, 'unsupported browser');
  assert.equal(engineRun(t, { edit: table('unsupported browser') }).status, 1);
});

test('V4CI-4 engines.mjs: an error before the result is in the job summary too', (t) => {
  for (const [page, reason] of [
    ["startAll: async () => { throw new Error('\\x1b[31mno browser here\\x1b[39m\\nsecond line'); }", / {4}no browser here\n {4}second line\n/],
    ["start: async () => 'worker'", /neither started nor refused/],
    ["boot: async () => ({ ok: false, code: 'store-locked' }), fatal: 'store-locked'", /store-locked/],
  ]) {
    const r = engineRun(t, { page });
    assert.equal(r.status, 1);
    assert.match(r.summary, /^### RAILGUN runtime in firefox: failed\n\n {4}/);
    assert.match(r.summary, reason);
    assert.equal(r.evidence, null, 'no evidence');
  }
});

test('V4CI-5 engines.mjs: a step without an end stops at its limit and is named', (t) => {
  const never = 'async () => new Promise((r) => { setTimeout(r, 1e8); })';
  const short = (source) => {
    const text = source.replace(/_LIMIT = [0-9_]+;/g, '_LIMIT = 1_500;');
    assert.equal(text.match(/_LIMIT = 1_500;/g).length, 3);
    return text;
  };
  for (const [change, reason] of [
    [{ page: `startAll: ${never}` }, /no answer in 1500 ms: set-up with firefox/],
    [{ page: `start: ${never}` }, /no answer in 1500 ms: start in firefox, none headers/],
    [{ page: `boot: ${never}` }, /no answer in 1500 ms: boot in firefox, none headers/],
    [{ tests: `test('RT-W01: x', ${never});` }, /1\.0: failed\n/],
  ]) {
    const r = engineRun(t, { ...change, edit: short });
    assert.equal(r.status, 1, r.text);
    assert.match(r.summary, reason);
  }
});
