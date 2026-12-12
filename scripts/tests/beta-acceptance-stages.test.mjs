import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Exercise the real shell entry point. Stage commands below are fixtures for its
// dispatch, exit status and saved evidence, not payment or browser acceptance.
function runner(t) {
  const root = mkdtempSync(join(tmpdir(), 'ghostpay-beta-runner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['bin', 'node_modules', 'scripts/beta', 'scripts/devnet']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  const script = join(root, 'scripts/beta/acceptance.sh');
  copyFileSync(new URL('../beta/acceptance.sh', import.meta.url), script);
  for (const tool of ['anvil', 'forge', 'cast', 'npm']) {
    writeFileSync(join(root, 'bin', tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  for (const name of ['up.sh', 'down.sh', 'e2e.mjs']) writeFileSync(join(root, 'scripts/devnet', name), '');
  writeFileSync(join(root, 'scripts/devnet/lib.sh'), 'anvil_alive() { return 1; }\n');
  writeFileSync(join(root, 'scripts/beta/cli-devnet.e2e.mjs'), '');
  writeFileSync(join(root, 'scripts/beta/browser-devnet.sh'),
    'echo "browser fixture mode=${BROWSER_DEVNET_MODE:-default}"\nexit "${FIXTURE_BROWSER_STATUS:-0}"\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture'], { cwd: root });

  return (args, mode = '', browserStatus = '0') => {
    const result = spawnSync('bash', [script, '--skip-build', ...args], {
      cwd: root, encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH,
        BROWSER_DEVNET_MODE: mode, FIXTURE_BROWSER_STATUS: browserStatus },
    });
    assert.ifError(result.error);
    const logPath = /^log: (.+)$/m.exec(result.stdout)?.[1];
    return { status: result.status, output: result.stdout + result.stderr,
      log: logPath && existsSync(logPath) ? readFileSync(logPath, 'utf8') : '' };
  };
}

test('the default run records all three stages and full acceptance', t => {
  const run = runner(t)([]);
  assert.equal(run.status, 0, run.output);
  for (const stage of ['lib', 'cli', 'browser']) assert.match(run.log, new RegExp('^PASS ' + stage + ' ', 'm'));
  assert.match(run.log, /^ACCEPTANCE OK$/m);
});

test('a selected subset reports only its own success', t => {
  const run = runner(t)(['--stages=cli'], 'reconciliation');
  assert.equal(run.status, 0, run.output);
  assert.match(run.log, /^PASS cli /m);
  assert.match(run.log, /^SELECTED STAGES OK$/m);
  assert.doesNotMatch(run.log, /^ACCEPTANCE OK$|^PASS (lib|browser) /m);
});

test('a Node reconciliation run cannot satisfy the browser stage', t => {
  const run = runner(t)([], 'reconciliation');
  assert.equal(run.status, 2, run.output);
  assert.match(run.output, /reconciliation/);
  assert.doesNotMatch(run.output, /== stage |ACCEPTANCE OK/);
});

test('the opt-in Pages browser journey is identified in the saved result', t => {
  const run = runner(t)([], 'pages');
  assert.equal(run.status, 0, run.output);
  assert.match(run.log, /browser fixture mode=pages/);
  assert.match(run.log, /^PASS browser \(pages\) /m);
  assert.match(run.log, /^SELECTED STAGES OK$/m);
  assert.doesNotMatch(run.log, /^ACCEPTANCE OK$/m);
});

test('a failing browser command propagates to the saved result and exit code', t => {
  const run = runner(t)([], 'default', '17');
  assert.equal(run.status, 1, run.output);
  assert.match(run.log, /^FAIL browser exit=17 /m);
  assert.match(run.log, /^ACCEPTANCE FAILED$/m);
  assert.doesNotMatch(run.log, /^(?:ACCEPTANCE|SELECTED STAGES) OK$/m);
});
