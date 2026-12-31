// The promises of .github/workflows/railgun-qualification.yml and of its scripts in scripts/railgun. No network.
//   node --test scripts/tests/railgun-qualification-workflow.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { problemsOf } from '../railgun/check-evidence.mjs';
import { WANTED, judgeProbes, judgeTests } from '../railgun/engines.mjs';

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
const TRIGGER_PATHS = [
  '.github/workflows/railgun-qualification.yml', 'apps/web/src/features/railgun/**', 'apps/web/e2e/railgun*', 'apps/web/e2e/railgun/**',
  'apps/web/playwright.railgun.config.ts', 'packages/settlement-*/**', 'packages/external-pools*/**', 'tools/railgun-*/**', 'package-lock.json',
];
/** Commands that a job must run, in this order. */
const COMMANDS = {
  build: ['bash scripts/railgun/prepare.sh', 'npm run build'],
  runtime: ['bash scripts/railgun/prepare.sh', 'npm run check', 'run-tests.sh 0 npm test', 'npm run build', 'node build.mjs --out', 'diff -r', 'sha256sum -c -', 'run-tests.sh 0 npm run test:browser', 'run-tests.sh 0 npm run test:e2e'],
  harness: ['bash scripts/railgun/prepare.sh', 'run-tests.sh 3 npm test', 'npm run e2e', 'run-tests.sh 0 node --test test/port.e2e.test.mjs', 'run-tests.sh 0 node --test test/recovery.e2e.test.mjs', 'check-evidence.mjs'],
  app: ['bash scripts/railgun/prepare.sh', 'npm run test:e2e:railgun -w @ghostpay/web', 'e2e/railgun/evidence.mjs', 'check-evidence.mjs'],
  engines: ['bash scripts/railgun/prepare.sh', 'scripts/railgun/engines.mjs', 'check-evidence.mjs'],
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

  const on = block(lines, 'on', 0) ?? [];
  const triggers = on.filter((l) => /^ {2}\S/.test(l)).map((l) => l.trim().replace(/:.*$/, ''));
  want(triggers.join() === 'pull_request,schedule,workflow_dispatch', `triggers: ${triggers.join()}`);
  const paths = (block(on, 'pull_request', 2) ?? []).map((l) => /^ {6}- '(.+)'$/.exec(l)?.[1]).filter(Boolean);
  for (const p of TRIGGER_PATHS) want(paths.includes(p), `no trigger for ${p}`);
  want(!paths.some((p) => p.startsWith('!')), 'a trigger path is taken out');

  want((block(lines, 'permissions', 0) ?? []).join().trim() === 'contents: read', 'top permissions are not contents: read');
  want(!/:\s*write\b|write-all|read-all/.test(code), 'a write permission');
  want(!/\bsecrets\b|github\.token|GITHUB_TOKEN|GH_TOKEN/i.test(code), 'a secret or a token');
  want(!/continue-on-error/.test(code), 'continue-on-error');
  want(!/^\s*(?:- )?if:/m.test(code), 'a condition can skip a step or a job');
  want(!/\|\||;\s*true\b|set \+|\bexit 0\b/.test(code.replace(/\$\{\{.*?\}\}/g, '')), 'a command hides a failure');
  want(/\$\{\{ github\.event_name == 'pull_request' \}\}/.test(value(block(lines, 'concurrency', 0) ?? [], 'cancel-in-progress', 2) ?? ''), 'older runs of a pull request are not cancelled');
  want(value(block(lines, 'concurrency', 0) ?? [], 'group', 2)?.includes('github.ref'), 'the concurrency group has no ref');
  want(value(block(block(lines, 'defaults', 0) ?? [], 'run', 2) ?? [], 'shell', 4) === 'bash', 'steps run without pipefail');

  const jobs = block(lines, 'jobs', 0) ?? [];
  const names = jobs.filter((l) => /^ {2}\S/.test(l)).map((l) => l.trim().slice(0, -1));
  want(names.join() === Object.keys(COMMANDS).join(), `jobs: ${names.join()}`);
  for (const name of names) {
    const job = block(jobs, name, 2);
    const minutes = Number(value(job, 'timeout-minutes', 4));
    want(minutes > 0 && minutes <= 25, `${name}: timeout ${minutes}`);
    want((block(job, 'permissions', 4) ?? []).join().trim() === 'contents: read', `${name}: permissions`);
    want(name === 'build' || value(job, 'needs', 4) === 'build', `${name}: does not wait for the build`);
    const outputs = block(job, 'outputs', 4) ?? [];
    want(outputs.length === 0 || (name === 'build' && outputs.join().trim() === 'runtime-sha256: ${{ steps.runtime.outputs.sha256 }}'), `${name}: outputs`);

    const all = steps(job);
    let at = -1;
    const run = all.map((s) => (value(s, 'uses', 8) === undefined ? s.join('\n') : '')).join('\n');
    for (const c of COMMANDS[name] ?? []) {
      const next = run.indexOf(c, at + 1);
      want(next > at, `${name}: "${c}" is missing or in the wrong place`);
      at = Math.max(at, next);
    }
    want(!/run-tests\.sh [1-9]/.test(run) || name === 'harness', `${name}: allows skipped tests`);
    for (const step of all) {
      const uses = step.find((l) => l.startsWith('        uses: '))?.slice(14).trim();
      if (uses === undefined) continue;
      want(KNOWN_PINS.has(uses), `not a pin that this repository already uses: ${uses}`);
      const input = block(step, 'with', 8) ?? [];
      if (uses.startsWith('actions/checkout@')) {
        want(value(input, 'persist-credentials', 10) === 'false', `${name}: checkout keeps the credentials`);
        want(value(input, 'fetch-depth', 10) === '1', `${name}: checkout is not shallow`);
        want(value(input, 'ref', 10) === '${{ github.event.pull_request.head.sha || github.sha }}', `${name}: checkout of another commit`);
      } else if (uses.startsWith('actions/setup-node@')) {
        want(value(input, 'cache', 10) === 'npm', `${name}: setup-node caches something else`);
      } else if (uses.startsWith('actions/cache@')) {
        want(value(input, 'path', 10) === '~/.cache/ms-playwright', `${name}: a cache holds more than browsers`);
        want(/hashFiles\('package-lock\.json', 'tools\/railgun-runtime\/package-lock\.json'\)/.test(value(input, 'key', 10)), `${name}: the cache key has no lockfile`);
      } else if (uses.startsWith('actions/upload-artifact@')) {
        want(value(input, 'path', 10) === '${{ runner.temp }}/railgun-evidence/*.json', `${name}: uploads something else than evidence`);
        want(value(input, 'if-no-files-found', 10) === 'error', `${name}: an upload without files passes`);
      } else {
        want(uses.startsWith('foundry-rs/foundry-toolchain@') && value(input, 'version', 10) === 'v1.8.5', `${name}: unexpected action ${uses}`);
      }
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
    'allowed skip': swap('run-tests.sh 0 npm run test:e2e', 'run-tests.sh 5 npm run test:e2e'),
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

test('run-tests.sh: a failure, a skip and a missing summary end with an error', () => {
  const run = (expected, command) => spawnSync('bash', [join(SCRIPTS, 'run-tests.sh'), expected, 'bash', '-c', command], { encoding: 'utf8' }).status;
  assert.equal(run('0', 'echo "ℹ skipped 0"'), 0);
  assert.equal(run('0', 'printf "\\033[34mℹ skipped 0\\033[39m\\n"'), 0);
  assert.equal(run('0', 'echo "# skipped 0"'), 0);
  assert.equal(run('3', 'echo "ℹ skipped 3"'), 0);
  assert.equal(run('0', 'echo "ℹ skipped 1"'), 1);
  assert.equal(run('3', 'echo "ℹ skipped 0"'), 1);
  assert.equal(run('0', 'echo nothing'), 1);
  assert.equal(run('0', 'echo "ℹ skipped 0"; echo "ℹ skipped 0"'), 1);
  assert.equal(run('0', 'echo "ℹ skipped 0"; exit 7'), 7);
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
  const harness = { kind: 'railgun-adapter-real-sdk-port-e2e', base: { commit: head, changedFiles: [] }, result: 'PASS', checks: [{ id: 'x', pass: true }] };
  const browser = { format: 'ghostpay-railgun-browser/1', commit: head, dirty: false, runtimeManifestSha256: runtimeSha256, counts: { passed: 2, knownDefects: 1, other: 0 } };
  const engine = { format: 'ghostpay-railgun-engine/1', commit: head, dirty: false, result: 'unsupported browser', problems: [] };
  for (const good of [harness, browser, engine, { ...engine, result: 'supported' }]) assert.deepEqual(problemsOf(good, now), []);
  const bad = [
    { ...harness, base: { ...harness.base, commit: 'c'.repeat(40) } }, { ...harness, base: { ...harness.base, changedFiles: ['x'] } }, { ...harness, base: undefined },
    { ...harness, result: 'FAIL' }, { ...harness, checks: [] }, { ...harness, checks: [{ id: 'x', pass: false }] },
    { ...browser, commit: 'c'.repeat(40) }, { ...browser, dirty: true }, { ...browser, runtimeManifestSha256: 'd'.repeat(64) }, { ...browser, counts: { passed: 2, other: 1 } },
    { ...engine, commit: 'c'.repeat(40) }, { ...engine, result: 'failed' }, { ...engine, problems: ['x'] }, { ...engine, dirty: true },
    { kind: 'manifest' }, {}, null,
  ];
  for (const e of bad) assert.notDeepEqual(problemsOf(e, now), [], JSON.stringify(e));

  // The evidence that git tracks comes from an earlier commit, so a run that wrote nothing cannot hand it out.
  const out = join(temp(t), 'evidence');
  const old = join(root, 'tools/railgun-qualification/evidence/port-e2e.json');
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
  const perMode = source.slice(source.indexOf('for (const mode of HEADER_MODES)'), source.indexOf('\n}\n', source.indexOf('for (const mode of HEADER_MODES)')));
  const names = [...source.matchAll(/^ *test\(['`](.+?)['`],/gm)].flatMap((m) => (perMode.includes(m[0]) ? ['none', 'hosting'].map((h) => m[1].replace('${mode}', h)) : [m[1]]));
  const tests = names.filter((n) => Object.keys(WANTED).some((id) => n.includes(id))).map((name) => ({ name, ok: true, skipped: false }));
  assert.deepEqual(judgeTests(tests), [], 'the counts in engines.mjs fit the test file');
  assert.notDeepEqual(judgeTests(tests.slice(1)), []);
  assert.notDeepEqual(judgeTests([]), []);
  assert.notDeepEqual(judgeTests(tests.map((x, i) => (i === 0 ? { ...x, ok: false } : x))), []);
  assert.notDeepEqual(judgeTests(tests.map((x, i) => (i === 0 ? { ...x, skipped: true } : x))), []);
  assert.notDeepEqual(judgeTests([...tests, { name: 'file', ok: false, skipped: false }]), []);
});
