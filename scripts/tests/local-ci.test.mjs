import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../dev/local-ci.sh', import.meta.url));
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const which = (name) => execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();

// Runs the scripts-tests step in a throwaway repository with only stubbed node and Foundry tools on PATH.
function runStep({ tools = ['forge', 'anvil', 'cast'], fail = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'local-ci-'));
  dirs.push(root);
  const bin = join(root, 'bin');
  const calls = join(root, 'calls');
  for (const d of ['bin', 'home', 'logs', 'repo/scripts/dev', 'repo/packages/contracts'])
    mkdirSync(join(root, d), { recursive: true });
  for (const suite of ['testnet', 'regtest', 'tests', 'agent', 'pages', 'recovery']) {
    mkdirSync(join(root, 'repo/scripts', suite));
    writeFileSync(join(root, 'repo/scripts', suite, 'x.test.mjs'), '');
  }
  copyFileSync(script, join(root, 'repo/scripts/dev/local-ci.sh'));
  for (const name of ['bash', 'git', 'mkdir', 'mktemp']) symlinkSync(which(name), join(bin, name));
  for (const name of ['node', ...tools]) {
    writeFileSync(
      join(bin, name),
      `#!${which('bash')}
line="${name} $* REQUIRE_ANVIL=\${REQUIRE_ANVIL-} cwd=\${PWD##*/}"
echo "$line" >> "$CALLS"
{ true >&3; } 2>/dev/null && echo "fd 3 open in ${name}" >> "$CALLS"
[[ -n "$FAIL" && "$line" == *"$FAIL"* ]] && exit 1
exit 0
`,
    );
    chmodSync(join(bin, name), 0o755);
  }
  const env = { PATH: bin, HOME: join(root, 'home'), CALLS: calls, FAIL: fail, GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync(which('git'), ['init', '-q'], { cwd: join(root, 'repo'), env });
  const r = spawnSync(
    which('bash'),
    ['scripts/dev/local-ci.sh', '--only', 'scripts-tests', '--log', join(root, 'logs')],
    { cwd: join(root, 'repo'), env, encoding: 'utf8' },
  );
  const made = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];
  return { status: r.status, stdout: r.stdout, calls: made };
}

const suites = (...names) => names.map((n) => `scripts/${n}/x.test.mjs`).join(' ');
const main = (...names) => `node --test ${suites(...names)} REQUIRE_ANVIL= cwd=repo`;
const forgeBuild = 'forge build REQUIRE_ANVIL= cwd=contracts';
const recovery = `node --test ${suites('recovery')} REQUIRE_ANVIL=1 cwd=repo`;

describe('local-ci.sh scripts-tests', () => {
  it('runs the same script suites as CI', () => {
    const r = runStep();
    assert.equal(r.status, 0, r.stdout);
    assert.deepEqual(r.calls, [main('testnet', 'regtest', 'tests', 'agent', 'pages'), forgeBuild, recovery]);
    assert.doesNotMatch(r.stdout, /skipping/);
  });

  for (const missing of ['cast', 'anvil', 'forge']) {
    it(`visibly skips recovery without ${missing}`, () => {
      const r = runStep({ tools: ['forge', 'anvil', 'cast'].filter((t) => t !== missing) });
      assert.equal(r.status, 0, r.stdout);
      const names =
        missing === 'cast'
          ? ['regtest', 'tests', 'agent', 'pages']
          : ['testnet', 'regtest', 'tests', 'agent', 'pages'];
      assert.deepEqual(r.calls, [main(...names)]);
      assert.match(r.stdout, /skipping scripts\/recovery/);
    });
  }

  // A background process of a step must not keep the caller's stdout open.
  it('gives the step commands no extra descriptor', () => {
    const r = runStep();
    assert.deepEqual(r.calls.filter((c) => c.startsWith('fd ')), []);
  });

  for (const [what, fail] of [
    ['the first suite run', 'scripts/regtest'],
    ['the pages suite', 'scripts/pages'],
    ['forge build', 'forge build'],
    ['the recovery suite', 'scripts/recovery'],
  ]) {
    it(`fails the step when ${what} fails`, () => {
      const r = runStep({ fail });
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stdout, /^FAIL scripts-tests/m);
      if (fail === 'scripts/regtest' || fail === 'scripts/pages') assert.ok(r.calls.includes(recovery), r.calls.join('\n'));
      if (fail === 'forge build') assert.ok(!r.calls.includes(recovery), r.calls.join('\n'));
    });
  }
});

describe('local-ci.sh --list', () => {
  it('lists core beta packages without stopped or paused packages', () => {
    const r = spawnSync(which('bash'), [script, '--list'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    const steps = r.stdout.trim().split('\n');
    for (const pkg of [
      'core-crypto',
      'invoice-schema',
      'payment-uri',
      'chain-adapters',
      'sdk',
      'address-safety',
      'secret-box',
      'tx-review',
      'qr-exchange',
      'net-transport',
      'scan-source',
      'light-indexer',
      'ux-vault',
      'ux-receipts',
      'i18n',
      'sandbox',
    ]) {
      assert.ok(steps.includes(`pkg-${pkg}`), `missing pkg-${pkg}`);
    }
    for (const excluded of [
      'confidential-amounts',
      'confidential-contracts',
      'pool-circuits',
      'pool-contracts',
      'pool-prover',
      'pool-sdk',
      'external-pools',
      'external-pools-privacypools',
      'external-pools-railgun',
      'donation',
      'merchant-billing',
      'merchant-multisig',
    ]) {
      assert.ok(!steps.includes(`pkg-${excluded}`), `unexpected pkg-${excluded}`);
    }
  });
});
