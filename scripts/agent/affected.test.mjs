// Run the real CLI in a small, local Git repo. No npm install, remote, or mutable origin/main needed.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'ghostpay-affected-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // Allow a nested node --test and keep Git writes inside the fixture even under a hook.
  const env = { ...process.env };
  for (const key of ['NODE_TEST_CONTEXT', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'])
    delete env[key];
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, encoding: 'utf8', env, stdio: 'pipe' });
  const git = (...args) => run('git', ...args).trim();
  const cli = (...args) => run(process.execPath, 'scripts/agent/affected.mjs', ...args);
  const write = (path, text = '') => writeFileSync(join(cwd, path), text);
  for (const dir of ['scripts/agent', 'scripts/tests', 'scripts/pages', 'apps', 'packages'])
    mkdirSync(join(cwd, dir), { recursive: true });
  for (const file of ['affected.mjs', 'workspaces.mjs'])
    copyFileSync(new URL(file, import.meta.url), join(cwd, 'scripts/agent', file));
  for (const [name, dependencies] of [['a', {}], ['b', { a: '*' }], ['c', { b: '*' }]]) {
    mkdirSync(join(cwd, 'packages', name));
    write(`packages/${name}/package.json`, JSON.stringify({ name, dependencies, scripts: { build: 'tsc' } }));
  }
  git('init', '-q');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  return { cwd, env, cli, git, write, plan: (...args) => JSON.parse(cli('--json', ...args)) };
}

test('pinned plan includes both rename owners, staged, unstaged and non-ignored untracked paths', (t) => {
  const { git, plan, write } = fixture(t);
  write('packages/a/original.ts', 'moved');
  write('packages/a/unstaged.ts');
  write('.gitignore', '*.ignored\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('mv', 'packages/a/original.ts', 'packages/b/é space.ts');
  git('commit', '-qm', 'rename');
  write('packages/b/staged.ts');
  git('add', 'packages/b/staged.ts');
  write('packages/a/unstaged.ts', 'edited');
  write('packages/b/local.ts');
  write('packages/c/x.ignored');

  const result = plan('--base', base);
  assert.equal(result.baseSha, base);
  assert.equal(result.mergeBase, base);
  assert.equal(result.files, 5);
  assert.deepEqual(result.paths, [
    'packages/a/original.ts', 'packages/a/unstaged.ts', 'packages/b/local.ts',
    'packages/b/staged.ts', 'packages/b/é space.ts',
  ]);
  assert.deepEqual(result.direct, ['packages/a', 'packages/b']);
  assert.deepEqual(result.affected, ['packages/a', 'packages/b', 'packages/c']);
});

test('--direct keeps prerequisites, leaves defaults intact and cannot narrow global checks', (t) => {
  const { plan } = fixture(t);
  const args = ['--files', 'packages/b/x.ts'];
  const direct = plan(...args, '--direct');
  assert.equal(direct.baseSha, null);
  assert.equal(direct.directOnly, true);
  assert.deepEqual(direct.affected, ['packages/b']);
  assert.deepEqual(direct.builds, ['packages/a']);
  assert.deepEqual(plan(...args).affected, ['packages/b', 'packages/c']);
  const global = ['--files', 'package-lock.json'];
  assert.deepEqual(plan(...global, '--direct'), plan(...global));
});

test('Pages changes run new tests, direct mode scopes script checks, deleted tests are skipped', (t) => {
  const { cwd, cli, git, write } = fixture(t);
  write('scripts/tests/other.test.mjs', "console.log('other suite ran');");
  write('scripts/pages/deleted.test.mjs', 'process.exit(1);');
  git('add', '.');
  rmSync(join(cwd, 'scripts/pages/deleted.test.mjs'));
  write('scripts/pages/local.test.mjs', "console.log('local test ran');");
  const args = ['--files', './scripts/pages/local.test.mjs', '--run'];
  const direct = cli(...args, '--direct');
  assert.match(direct, /local test ran/);
  assert.doesNotMatch(direct, /other suite ran/);
  const full = cli(...args);
  assert.match(full, /local test ran/);
  assert.match(full, /other suite ran/);
});

function buildFixture(t) {
  const f = fixture(t);
  const { cwd, env } = f;
  mkdirSync(join(cwd, 'node_modules'));
  writeFileSync(join(cwd, 'npm'), "#!/usr/bin/env node\nconsole.log('stub npm', ...process.argv.slice(2));\n", { mode: 0o755 });
  env.PATH = cwd + delimiter + env.PATH;

  return f;
}

test('--prepare runs only prerequisite builds in order without a Git base or checks', (t) => {
  const { cli } = buildFixture(t);
  const output = cli('--prepare', 'packages/c');
  assert.deepEqual(output.match(/^stub npm .+$/gm), [
    'stub npm run build -w packages/a',
    'stub npm run build -w packages/b',
  ]);
  assert.match(output, /No target build or checks ran/);
  assert.doesNotMatch(cli('--prepare', 'packages/a'), /stub npm/);
});

test('--prepare shares prerequisites in dependency order across targets and duplicates', (t) => {
  const { cwd, cli, write } = buildFixture(t);
  mkdirSync(join(cwd, 'packages/d'));
  write('packages/d/package.json', JSON.stringify({ name: 'd', dependencies: { a: '*' }, scripts: { build: 'tsc' } }));
  mkdirSync(join(cwd, 'apps/web'));
  write('apps/web/package.json', JSON.stringify({ name: 'web', dependencies: { d: '*' }, scripts: { build: 'vite' } }));
  const targets = ['apps/web', 'packages/c', 'packages/b', 'packages/c'];
  for (const paths of [targets, targets.toReversed()]) {
    const output = cli('--prepare', ...paths);
    assert.deepEqual(output.match(/^stub npm .+$/gm), [
      'stub npm run build -w packages/a',
      'stub npm run build -w packages/b',
      'stub npm run build -w packages/d',
    ]);
    assert.doesNotMatch(output, /No target build/);
  }
});

test('--prepare rejects invalid targets and mixed modes before running anything', (t) => {
  const { cli } = buildFixture(t);
  assert.throws(() => cli('--prepare'), /--prepare WORKSPACE alone/);
  assert.throws(() => cli('--prepare', 'packages/unknown'), /Unknown workspace/);
  assert.throws(() => cli('--prepare', 'packages/c', 'packages/unknown'), (error) => {
    assert.match(error.stderr, /Unknown workspace directory "packages\/unknown"/);
    assert.equal(error.stdout, '');
    return true;
  });
  assert.throws(() => cli('--prepare', 'packages/a', '--run'), /--prepare WORKSPACE alone/);
  assert.throws(() => cli('--files', 'package.json', '--prepare', 'packages/a'), /--prepare WORKSPACE alone/);
});

test('iteration skips only repeated TypeScript builds and preserves custom commands and hooks', (t) => {
  const { cwd, cli, write } = buildFixture(t);
  const tsc = 'tsc -p tsconfig.build.json';
  const nested = 'npm run build -w a -w b --if-present && ' + tsc;
  const manifest = (name, scripts, dependencies = {}) =>
    write(`packages/${name}/package.json`, JSON.stringify({ name, scripts, dependencies }));
  const consumer = (scripts) => manifest('c', scripts, { a: '*', b: '*' });
  manifest('a', { build: tsc });
  manifest('b', { build: tsc });
  consumer({ build: nested });
  mkdirSync(join(cwd, 'apps', 'web'));
  write('apps/web/package.json', JSON.stringify({ name: 'web', dependencies: { c: '*' } }));
  const prepare = () => cli('--prepare', 'apps/web').match(/^stub npm .+$/gm);
  const optimized = prepare();
  assert.deepEqual(optimized, [
    'stub npm run build -w packages/a',
    'stub npm run build -w packages/b',
    'stub npm exec --offline --no -w packages/c -- tsc -p tsconfig.build.json',
  ]);

  const run = (...args) => cli('--files', 'apps/web/main.ts', '--run', ...args).match(/^stub npm .+$/gm);
  assert.deepEqual(run('--direct'), optimized);
  assert.equal(run().at(-1), 'stub npm run build -w packages/c');

  for (const scripts of [
    { build: nested, postbuild: 'hook' },
    { build: nested + ' && check' },
    { build: nested.replace('-w b', '-w other') },
  ]) {
    consumer(scripts);
    assert.equal(prepare().at(-1), 'stub npm run build -w packages/c');
  }
  consumer({ build: nested });
  manifest('a', { prebuild: 'hook', build: tsc });
  assert.equal(prepare().at(-1), 'stub npm run build -w packages/c');
});

test('a run with unmapped paths still runs the mapped checks but exits 2, never 0', (t) => {
  const { cwd, env, write } = fixture(t);
  mkdirSync(join(cwd, 'node_modules'));
  write('package.json', JSON.stringify({ private: true, workspaces: ['packages/*'] }));
  write('packages/c/package.json', JSON.stringify({
    name: 'c', version: '1.0.0', scripts: { test: `node -e "require('node:fs').writeFileSync('ran','')"` },
  }));
  const run = (files) => spawnSync(process.execPath, ['scripts/agent/affected.mjs', '--files', files, '--run', '--checks', 'test'], {
    cwd, env, encoding: 'utf8',
  });
  const mapped = run('packages/c/x.ts');
  assert.equal(mapped.status, 0, mapped.stderr);
  rmSync(join(cwd, 'packages/c/ran'));

  const mixed = run('packages/c/x.ts,infra/web/nginx.conf');
  assert.equal(mixed.status, 2, mixed.stderr);
  assert.match(mixed.stderr, /INCOMPLETE: no check mapping for infra\/web\/nginx\.conf\./);
  assert.ok(existsSync(join(cwd, 'packages/c/ran')));
  assert.equal(run('infra/web/nginx.conf').status, 2);
});

test('web checks include test-only receipt imports and the relayer harness dependencies', () => {
  const plan = (path) => JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL('affected.mjs', import.meta.url)), '--json', '--files', path,
  ], { encoding: 'utf8' }));
  const web = plan('apps/web/src/test/system-invariants/lifecycle.regressions.test.ts');
  for (const dep of ['packages/ux-receipts', 'packages/relayer-guard']) {
    assert.ok(web.builds.includes(dep), dep);
    assert.ok(plan(dep + '/src/index.ts').affected.includes('apps/web'), dep);
  }
  assert.ok(!web.builds.includes('apps/relayer'));
});
