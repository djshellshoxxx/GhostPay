// CLI regressions use isolated synthetic workspaces; no install, network, or project build is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function fixture(t, { installed = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ghostpay-affected-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts/agent'), { recursive: true });
  for (const name of ['affected.mjs', 'workspaces.mjs'])
    copyFileSync(new URL(name, import.meta.url), join(root, 'scripts/agent', name));
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    private: true, name: 'affected-cli-fixture', workspaces: ['packages/*', 'apps/*'],
  }));
  if (installed) mkdirSync(join(root, 'node_modules'));
  for (const [location, name, dependency] of [
    ['packages/a', 'a'], ['packages/b', 'b', 'a'], ['apps/web', 'web', 'b'],
  ]) {
    mkdirSync(join(root, location), { recursive: true });
    writeFileSync(join(root, location, 'package.json'), JSON.stringify({
      name: `@fixture/${name}`, version: '1.0.0', private: true,
      ...(dependency ? { dependencies: { [`@fixture/${dependency}`]: '1.0.0' } } : {}),
      scripts: Object.fromEntries(['build', 'typecheck', 'lint', 'test'].map((check) =>
        [check, `node ../../record.mjs ${check} ${name}`])),
    }));
  }
  writeFileSync(join(root, 'record.mjs'), `
    import assert from 'node:assert/strict';
    import { appendFileSync, existsSync, readFileSync } from 'node:fs';
    const marker = new URL('./executed.txt', import.meta.url);
    const [check, name] = process.argv.slice(2);
    const prior = existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\\n') : [];
    if (check === 'build' && name === 'b') assert.ok(prior.includes('build:a'), 'dependency a must build first');
    const entry = check + ':' + name;
    appendFileSync(marker, entry + '\\n');
    if (entry === process.env.GHOSTPAY_AFFECTED_FIXTURE_FAIL) {
      console.error('synthetic fixture requested failure: ' + entry);
      process.exit(7);
    }
  `);
  const marker = join(root, 'executed.txt');
  return {
    marker,
    entries: () => existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : [],
    run: (args, fail = '') => {
      const result = spawnSync(process.execPath, [join(root, 'scripts/agent/affected.mjs'), ...args], {
        cwd: root, encoding: 'utf8', timeout: 20_000,
        env: { ...process.env, GHOSTPAY_AFFECTED_FIXTURE_FAIL: fail },
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      return result;
    },
  };
}

for (const installed of [false, true]) {
  test(`unmapped --run refuses incomplete validation before dependency checks (installed=${installed})`, (t) => {
    const f = fixture(t, { installed });
    const result = f.run(['--files', '.github/workflows/ci.yml', '--run']);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /incomplete validation/i);
    assert.match(result.stderr, /\.github\/workflows\/ci\.yml/);
    assert.doesNotMatch(result.stderr, /node_modules missing/);
    assert.equal(existsSync(f.marker), false);
  });
}

test('mixed mapped and unmapped changes cannot start dependency builds or checks', (t) => {
  const f = fixture(t);
  const result = f.run(['--files', 'packages/a/src/change.ts,infra/web/nginx.conf', '--run', '--checks', 'typecheck,lint,test']);
  assert.equal(existsSync(f.marker), false, 'an incomplete plan must not execute a workspace script');
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /infra\/web\/nginx\.conf/);
});

test('unmapped --run --json preserves a parseable plan while refusing execution', (t) => {
  const f = fixture(t);
  const result = f.run(['--files', '.github/workflows/ci.yml', '--run', '--json']);
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).unmapped, ['.github/workflows/ci.yml']);
  assert.match(result.stderr, /incomplete validation/i);
  assert.equal(existsSync(f.marker), false);
});

test('read-only planning needs no dependencies and preserves unmapped warnings', (t) => {
  const f = fixture(t, { installed: false });
  const result = f.run(['--files', 'packages/a/src/change.ts,infra/web/nginx.conf']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Affected workspaces \(3\)/);
  assert.match(result.stdout, /Unmapped .*infra\/web\/nginx\.conf/);
  assert.equal(existsSync(f.marker), false);
});

test('JSON planning needs no dependencies and retains dependent build order', (t) => {
  const f = fixture(t, { installed: false });
  const result = f.run(['--files', 'packages/a/src/change.ts,infra/web/nginx.conf', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.deepEqual(plan.affected, ['apps/web', 'packages/a', 'packages/b']);
  assert.deepEqual(plan.builds, ['packages/a', 'packages/b']);
  assert.deepEqual(plan.unmapped, ['infra/web/nginx.conf']);
  assert.equal(existsSync(f.marker), false);
});

test('mapped execution builds dependencies first and runs every requested check', (t) => {
  const f = fixture(t);
  const result = f.run(['--files', 'packages/a/src/change.ts', '--run', '--checks', 'typecheck,lint,test']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.entries(), [
    'build:a', 'build:b',
    'typecheck:web', 'typecheck:a', 'typecheck:b',
    'lint:web', 'lint:a', 'lint:b',
    'test:web', 'test:a', 'test:b',
  ]);
});

test('mapped dependency build failure remains a failure and stops further execution', (t) => {
  const f = fixture(t);
  const result = f.run(['--files', 'packages/a/src/change.ts', '--run'], 'build:a');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /synthetic fixture requested failure: build:a/);
  assert.deepEqual(f.entries(), ['build:a']);
});

test('mapped check failure remains a failure and does not start later check groups', (t) => {
  const f = fixture(t);
  const result = f.run(['--files', 'packages/a/src/change.ts', '--run', '--checks', 'typecheck,lint,test'], 'typecheck:web');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /synthetic fixture requested failure: typecheck:web/);
  assert.ok(f.entries().includes('typecheck:web'));
  assert.ok(f.entries().every((entry) => !entry.startsWith('lint:') && !entry.startsWith('test:')));
});
