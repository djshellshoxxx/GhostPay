// node --test scripts/tests/symlinked-entry.test.mjs   (needs `npm ci` and `npm run build:libs`; no network, no anvil)
// Node resolves symlinks for import.meta.url but keeps them in process.argv[1]. A script that compares the two as text
// runs nothing in a checkout reached through a symlinked directory and still exits 0, so a gate passes unread. Each
// script here is started that way, with arguments that make it answer at once. Only a script that ran can answer.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'symlinked-entry-'));
const links = [];
// The space also catches a comparison with a hand-built file:// URL, which percent-encodes it.
const linkTo = (target, name) => {
  const link = join(tmp, name);
  symlinkSync(target, link);
  links.push(link);
  return link;
};
after(() => {
  for (const link of links) unlinkSync(link); // Never let the recursive removal see a link into the checkout.
  rmSync(tmp, { recursive: true, force: true });
});
const checkout = linkTo(ROOT, 'linked checkout');
writeFileSync(join(tmp, 'empty.md'), '# none\n');

// Scripts that take no argument and would write or clone: a copy of them with nothing to work on.
for (const dir of ['apps/web/scripts', 'scripts/integration', 'scripts/lib']) {
  cpSync(join(ROOT, dir), join(tmp, 'copy', dir), { recursive: true });
}
const copy = linkTo(join(tmp, 'copy'), 'linked copy');
mkdirSync(join(tmp, 'no-commands'));

const run = (base, script, args, env) => spawnSync(process.execPath, [join(base, script), ...args], {
  cwd: tmp, encoding: 'utf8', timeout: 60_000, env: { ...process.env, GHOSTPAY_RELEASE_PUBKEYS: '', ...env },
});

const BAD_KEY = { GHOSTPAY_RELEASE_PUBKEYS: 'x' };
// [script, arguments, environment, exit status (null: either verdict), what it prints, base]
const CASES = [
  ['apps/web/scripts/embed-sri.mjs', [], {}, 1, /ghostpay-embed-v1\.js is missing/, copy],
  ['apps/web/scripts/scan-bundle.mjs', [], BAD_KEY, 1, /each key must be a 33-byte/],
  ['apps/web/scripts/validate-deployments.mjs', [], BAD_KEY, 1, /each key must be a 33-byte/],
  ['scripts/agent/nav-index.mjs', ['--bogus'], {}, 1, /Unknown arguments: --bogus/],
  ['scripts/agent/package-map.mjs', ['--check'], {}, null, /PACKAGE_MAP\.md is (current|stale)/],
  ['scripts/agent/search.mjs', ['--help'], {}, 0, /Usage: node scripts\/agent\/search\.mjs/],
  ['scripts/audit/mythril-evidence.mjs', [], {}, 2, /Usage: mythril-evidence/],
  ['scripts/check-tx-review-guard.mjs', [], {}, null, /tx-review guard: /],
  ['apps/web/e2e/devnet/prepare-devnet-manifest.mjs', [], {}, 2, /usage: prepare-devnet-manifest\.mjs/],
  ['apps/web/e2e/experience/size-budget.mjs', [], {}, 2, /usage: size-budget\.mjs/],
  ['scripts/contract-analysis/mythril-disposition-check.mjs', [], {}, 2, /--report is required/],
  ['scripts/coordination/reconcile-claims.mjs', [], {}, 1, /Missing --repo/],
  ['scripts/integration/prepare-external-fixtures.mjs', [], { PATH: join(tmp, 'no-commands') }, 1, /git ENOENT/, copy],
  ['scripts/pages/serve-pages.mjs', [], {}, 2, /usage: serve-pages\.mjs/],
  ['scripts/pages/verify-pages-artifact.mjs', [], {}, 2, /usage: node verify-pages-artifact/],
  ['scripts/pages/verify-pages-site.mjs', [], {}, 2, /usage: verify-pages-site/],
  ['scripts/privacy-pools/build-upstream-contracts.mjs', [], {}, 2, /usage: build-upstream-contracts/],
  ['scripts/privacy-pools/sepolia-fork-e2e.mjs', [], {}, 2, /--artifacts is required/],
  ['scripts/privacy-pools/stage-artifacts.mjs', [], {}, 2, /give exactly one output directory/],
  ['scripts/privacy-pools/verify-sepolia-deployment.mjs', ['--bogus'], {}, 2, /Unknown option '--bogus'/],
  ['scripts/privacy-test-lanes.mjs', ['list'], {}, 0, /^[\w-]+\t/m],
  ['scripts/qa/tor-privacy/artifact-audit.mjs', [], {}, 2, /usage: artifact-audit/],
  ['scripts/qa/tor-privacy/check-requirement-ids.mjs', ['--file', join(tmp, 'empty.md')], {}, 1, /no section 1 lane-case rows/],
  ['scripts/qa/tor-privacy/chromium-session.mjs', [], { TORQA_PLAYWRIGHT: 'file:///nonexistent.mjs' }, 1, /ERR_MODULE_NOT_FOUND/],
  ['scripts/qa/tor-privacy/i2p-assess.mjs', [], { TORQA_REEXEC: '1', TORQA_FIREFOX_BIN: '' }, 2, /missing env TORQA_FIREFOX_BIN/],
  ['scripts/qa/tor-privacy/native-stress.mjs', [], { TORQA_ARTIFACT: '/nonexistent' }, 2, /TORQA_ARTIFACT has no index\.html/],
  ['scripts/railgun/check-evidence.mjs', [], {}, 1, /usage: check-evidence\.mjs/],
  ['scripts/railgun/engines.mjs', [], {}, 1, /usage: engines\.mjs/],
  ['scripts/recovery/stealth-export-recover.mjs', [], {}, 2, /a file is required/],
  ['apps/web/e2e/railgun/evidence.mjs', ['--report', '/nonexistent'], {}, 1, /ENOENT/],
  ['tools/railgun-runtime/serve/server.mjs', [], {}, 1, /usage: node serve\/server\.mjs/],
  ['tools/offline-recovery/build.mjs', [], {}, 2, /Usage: node tools\/offline-recovery\/build\.mjs/],
  ['verification/independent-beta/harness/build.mjs', ['--profile', 'bogus'], {}, 1, /unknown profile bogus/],
];

for (const [script, args, env, status, says, base = checkout] of CASES) {
  test(`${script} runs when reached through a symlink`, () => {
    const r = run(base, script, args, env);
    assert.match(`${r.stdout}${r.stderr}`, says, `exit ${r.status}`);
    if (status !== null) assert.equal(r.status, status, r.stderr);
  });
}

// The other RAILGUN tools need packages of their own that no script test installs, so their guard is only read.
test('no RAILGUN tool compares process.argv[1] by itself', () => {
  const files = spawnSync('git', ['-C', ROOT, 'ls-files', 'scripts/railgun', 'tools/railgun-*', 'apps/web/e2e/railgun'], { encoding: 'utf8' }).stdout.split('\n').filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length > 20, `${files.length} files`);
  assert.deepEqual(files.filter((f) => readFileSync(join(ROOT, f), 'utf8').includes('process.argv[1]')), []);
});

for (const helper of ['scripts/lib/is-main.mjs', 'apps/web/scripts/isMain.mjs']) {
  test(`${helper} is true for the program node started and false for a module it imports`, () => {
    const dir = join(tmp, `helper-${String(links.length)}`);
    mkdirSync(dir);
    cpSync(join(ROOT, helper), join(dir, 'helper.mjs'));
    writeFileSync(join(dir, 'lib.mjs'), "import { isMain } from './helper.mjs';\nexport const lib = () => isMain(import.meta.url);\n");
    writeFileSync(join(dir, 'main.mjs'), "import { isMain } from './helper.mjs';\nimport { lib } from './lib.mjs';\nconsole.log(isMain(import.meta.url), lib());\n");
    const linkedDir = linkTo(dir, `linked dir ${String(links.length)}`);
    const linkedFile = linkTo(join(dir, 'main.mjs'), `linked-file-${String(links.length)}.mjs`);
    for (const argv of [
      [join(dir, 'main.mjs')],
      [join(linkedDir, 'main.mjs')],
      [linkedFile],
      ['--preserve-symlinks-main', join(linkedDir, 'main.mjs')],
    ]) {
      const r = spawnSync(process.execPath, argv, { encoding: 'utf8' });
      assert.equal(r.stdout, 'true false\n', `${argv.join(' ')}: ${r.stderr}`);
    }
    // No program file at all (node -e): an argument is not an entry point.
    const imported = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(join(dir, 'main.mjs'))})`, 'no-such-file'], { encoding: 'utf8' });
    assert.equal(imported.stdout, 'false false\n', imported.stderr);
  });
}
