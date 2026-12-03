// Pins that CI actually runs every Tor test (including the OpenPGP source-signature tests) with
// gpg available, and that a CI run without gpg fails instead of skipping them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const workflowPath = fileURLToPath(new URL('../../.github/workflows/tor-static.yml', import.meta.url));
const sourceTest = fileURLToPath(new URL('./source-verification.test.mjs', import.meta.url));
const workflow = readFileSync(workflowPath, 'utf8');

// The `run:` text of each step in the qualify job, keyed by step name (indented YAML block scalars).
function steps() {
  const result = [];
  const lines = workflow.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const name = /^ {6}- name: (.+)$/.exec(lines[i]);
    if (!name) continue;
    const body = [];
    for (let j = i + 1; j < lines.length && !/^ {6}- /.test(lines[j]) && !/^ {0,4}\S/.test(lines[j]); j += 1) body.push(lines[j]);
    result.push({ name: name[1], body: body.join('\n') });
  }
  return result;
}

test('the Tor workflow runs every scripts/tor test file, with gpg required', () => {
  const all = steps();
  const testStep = all.find((step) => /node --test scripts\/tor\/\*\.test\.mjs(\s|$)/.test(step.body));
  assert.ok(testStep, 'a step runs node --test scripts/tor/*.test.mjs');
  assert.match(testStep.body, /REQUIRE_GPG: '1'/);
  const tests = readdirSync(fileURLToPath(new URL('.', import.meta.url))).filter((name) => name.endsWith('.test.mjs'));
  assert.ok(tests.includes('source-verification.test.mjs') && tests.includes('workflow.test.mjs'), tests.join(','));

  const gpgStep = all.findIndex((step) => /command -v gpg/.test(step.body));
  assert.ok(gpgStep >= 0, 'a step makes gpg available');
  assert.ok(gpgStep < all.indexOf(testStep), 'gpg is ensured before the tests run');
  const { body } = all[gpgStep];
  // The runner's own gpg, else the distribution package; never a third-party action or download.
  assert.match(body, /if ! command -v gpg >\/dev\/null 2>&1; then/);
  assert.match(body, /sudo apt-get install -y --no-install-recommends gnupg/);
  assert.match(body, /\n\s+gpg --version/);
  assert.doesNotMatch(body, /curl|wget|uses:/);
});

test('without gpg, a CI run of the source-signature tests fails rather than skipping', (t) => {
  const empty = mkdtempSync(join(tmpdir(), 'ghostpay-no-gpg-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  for (const env of [{ CI: 'true' }, { REQUIRE_GPG: '1' }]) {
    // PATH holds no gpg; the test runner is started by absolute path.
    const result = spawnSync(process.execPath, ['--test', sourceTest], {
      encoding: 'utf8', env: { PATH: empty, HOME: empty, ...env },
    });
    assert.notEqual(result.status, 0, JSON.stringify(env));
    assert.match(result.stdout, /not ok \d+ - gpg is required in CI/);
  }
  // Outside CI the same run only skips the gpg cases (a skip is not a pass, and CI never takes this path).
  const local = spawnSync(process.execPath, ['--test', sourceTest], { encoding: 'utf8', env: { PATH: empty, HOME: empty } });
  assert.equal(local.status, 0, local.stdout);
  assert.match(local.stdout, /# skipped [1-9]/);
});
