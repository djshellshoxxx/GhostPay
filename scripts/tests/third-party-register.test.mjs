// Drift gate for THIRD_PARTY.md (BL-06).
//
// THIRD_PARTY.md embeds a block generated from package-lock.json by docs/tools/third-party-table.mjs, so it
// goes stale whenever a dependency is added, removed or bumped. This test runs the generator's own --check. CI
// runs it through the existing `node --test scripts/tests/*.test.mjs` step of the `ts-test` job, so no workflow
// edit was needed.
//
// Because the register embeds exact versions, EVERY dependency-bump pull request (Dependabot included) fails
// this test until `node docs/tools/third-party-table.mjs --write` is run on that branch. The failure message
// says so. The generator reads only package-lock.json and package.json files; it needs no network.
//
// WHERE THE GATE DOES NOT RUN: the `changes` job in .github/workflows/ci.yml treats a pull request as docs-only
// when every changed file matches ^(docs/.*|.*\.md)$, and then skips `ts-test`; the `typescript` aggregate check
// accepts `skipped`. THIRD_PARTY.md and docs/tools/third-party-table.mjs both match that pattern. So this test
// runs on pushes to main and on pull requests that change at least one non-docs file (package-lock.json and every
// package.json included, so every dependency bump), but NOT on a pull request that touches only the register
// and/or the generator (a hand edit inside the generated block, or a curation edit to the generator's NOTES). On
// such a pull request, run `node --test scripts/tests/third-party-register.test.mjs` locally before pushing; if
// it is skipped in CI the drift only surfaces on the push-to-main run after merge. Closing the gap needs a ci.yml
// change (for example excluding THIRD_PARTY.md and docs/tools/third-party-table.mjs from the docs-only filter),
// which is outside the paths BL-06 owns and is left to the owner of the workflow.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GENERATOR = 'docs/tools/third-party-table.mjs';
const BEGIN = '<!-- BEGIN GENERATED: docs/tools/third-party-table.mjs -->';
const END = '<!-- END GENERATED -->';

const REMEDY =
  'Run `node docs/tools/third-party-table.mjs --write` and commit the regenerated THIRD_PARTY.md. ' +
  'The register embeds exact versions, so every dependency-bump pull request (Dependabot included) fails this check ' +
  'until --write is run on that branch; after a rebase, regenerate instead of merging the table by hand.';

function run(cwd, args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [join(cwd, GENERATOR), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, NO_COLOR: '1', ...extraEnv },
  });
  assert.equal(result.error, undefined, `generator did not start: ${result.error?.message}`);
  return result;
}

/**
 * Hermetic copy of the only files the generator reads. There is deliberately no node_modules here, so the copy
 * also proves the register does not depend on what happens to be installed on the machine that regenerates it.
 */
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ghostpay-third-party-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'docs', 'tools'), { recursive: true });
  for (const file of ['package.json', 'package-lock.json', 'THIRD_PARTY.md', GENERATOR]) {
    cpSync(join(ROOT, file), join(dir, file));
  }
  return dir;
}

/** Sandbox whose THIRD_PARTY.md was regenerated from its own lockfile, so it starts in a known-good state. */
function freshSandbox(t) {
  const dir = sandbox(t);
  const written = run(dir, ['--write']);
  assert.equal(written.status, 0, `--write failed in the sandbox: ${written.stderr}`);
  const checked = run(dir, ['--check']);
  assert.equal(checked.status, 0, `--check must pass right after --write: ${checked.stderr}`);
  return dir;
}

const read = (dir, file) => readFileSync(join(dir, file), 'utf8');

function generatedBlock(markdown) {
  const a = markdown.indexOf(BEGIN);
  const b = markdown.indexOf(END);
  assert.ok(a >= 0 && b > a, 'generated block markers are present');
  return { a, b, block: markdown.slice(a, b + END.length) };
}

test('THIRD_PARTY.md matches package-lock.json (generator --check exits 0)', () => {
  const result = run(ROOT, ['--check']);
  assert.equal(
    result.status,
    0,
    `THIRD_PARTY.md is out of date relative to package-lock.json.\n${REMEDY}\n--- generator stderr ---\n${result.stderr}`,
  );
  assert.match(result.stdout, /THIRD_PARTY\.md is up to date/);
});

/**
 * WP6-V3: dependencies in a workspace package.json that the lockfile does not record the same way, in both directions.
 * `npm ci` does not report a missing workspace-to-workspace edge, and the register generator reads only the lockfile, so
 * without this check the register goes stale while every gate is green.
 */
function lockfileEdgeDrift(root) {
  const readJson = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
  const locked = readJson('package-lock.json').packages;
  const workspaces = [''];
  for (const pattern of readJson('package.json').workspaces) {
    assert.match(pattern, /^[a-z]+\/\*$/, 'this check expands only patterns of the form <dir>/*');
    const parent = pattern.slice(0, -2);
    for (const name of readdirSync(join(root, parent)).sort()) {
      if (existsSync(join(root, parent, name, 'package.json'))) workspaces.push(`${parent}/${name}`);
    }
  }
  const drift = [];
  for (const path of workspaces) {
    const label = path === '' ? 'package.json' : `${path}/package.json`;
    if (locked[path] === undefined) {
      drift.push(`${label}: no lockfile entry`);
      continue;
    }
    const manifest = readJson(label);
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const want = manifest[field] ?? {};
      const have = locked[path][field] ?? {};
      for (const name of [...new Set([...Object.keys(want), ...Object.keys(have)])].sort()) {
        if (want[name] !== have[name]) drift.push(`${label} ${field} ${name}: manifest ${want[name] ?? 'none'}, lockfile ${have[name] ?? 'none'}`);
      }
    }
  }
  return drift;
}

test('WP6-V3 package-lock.json records the dependencies of every workspace package.json', () => {
  assert.deepEqual(
    lockfileEdgeDrift(ROOT),
    [],
    'package-lock.json does not match the workspace manifests. Run `npm install --package-lock-only --ignore-scripts` and ' +
      `keep only the lines named here (npm 10 also drops the libc fields). Then: ${REMEDY}`,
  );
});

test('WP6-V3 a workspace dependency that is missing, extra or changed in the lockfile is detected', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ghostpay-lock-edges-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['packages/a', 'apps/web']) mkdirSync(join(dir, name), { recursive: true });
  const write = (web, lockWeb, extra = {}) => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ workspaces: ['packages/*', 'apps/*'] }));
    writeFileSync(join(dir, 'packages/a/package.json'), JSON.stringify({ name: 'a' }));
    writeFileSync(join(dir, 'apps/web/package.json'), JSON.stringify(web));
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'packages/a': { name: 'a' }, 'apps/web': lockWeb, ...extra } }));
    return lockfileEdgeDrift(dir);
  };
  assert.deepEqual(write({ dependencies: { a: '0.1.0' } }, { dependencies: { a: '0.1.0' } }), []);
  assert.deepEqual(write({ dependencies: { a: '0.1.0' } }, {}), ['apps/web/package.json dependencies a: manifest 0.1.0, lockfile none']);
  assert.deepEqual(write({}, { devDependencies: { a: '0.1.0' } }), ['apps/web/package.json devDependencies a: manifest none, lockfile 0.1.0']);
  assert.deepEqual(write({ peerDependencies: { a: '0.1.0' } }, { peerDependencies: { a: '0.2.0' } }), ['apps/web/package.json peerDependencies a: manifest 0.1.0, lockfile 0.2.0']);
  assert.deepEqual(write({}, {}, { 'packages/a': undefined }), ['packages/a/package.json: no lockfile entry']);
});

test('a clean checkout without node_modules regenerates the committed register byte for byte', (t) => {
  // The generator falls back to an installed package.json for lockfile entries without a licence. If that made
  // the output depend on the machine, --check would pass locally and fail in CI (or the reverse).
  const dir = sandbox(t);
  const result = run(dir, ['--check']);
  assert.equal(
    result.status,
    0,
    `the committed register is not reproducible without node_modules.\n${REMEDY}\n${result.stderr}`,
  );
});

test('--check fails when a dependency row is removed from the generated block', (t) => {
  const dir = freshSandbox(t);
  const original = read(dir, 'THIRD_PARTY.md');
  const { block } = generatedBlock(original);
  const lines = block.split('\n');
  const index = lines.findIndex((line) => line.startsWith('| `viem` |'));
  assert.ok(index > 0, 'fixture has a viem row to remove');
  lines.splice(index, 1);
  writeFileSync(join(dir, 'THIRD_PARTY.md'), original.replace(block, lines.join('\n')));

  const result = run(dir, ['--check']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /THIRD_PARTY\.md is out of date/);
  assert.match(result.stderr, /--write/);
  assert.doesNotMatch(result.stdout, /up to date/);
});

test('--check fails when a dependency bump changes a version in the lockfile', (t) => {
  // Models a Dependabot pull request: package-lock.json moves, THIRD_PARTY.md does not.
  const dir = freshSandbox(t);
  const lockFile = join(dir, 'package-lock.json');
  const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
  const entry = lock.packages['node_modules/viem'];
  assert.ok(entry, 'fixture lockfile has viem');
  const bumped = entry.version.replace(/\d+$/, (patch) => String(Number(patch) + 1));
  assert.notEqual(bumped, entry.version);
  entry.version = bumped;
  writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);

  const result = run(dir, ['--check']);
  assert.equal(result.status, 1, 'a version bump must be reported as drift');
  assert.match(result.stderr, /out of date/);

  assert.equal(run(dir, ['--write']).status, 0);
  assert.ok(
    read(dir, 'THIRD_PARTY.md').includes(`| \`viem\` | ${bumped} |`),
    '--write records the bumped version',
  );
  assert.equal(run(dir, ['--check']).status, 0, 'drift is repaired by --write');
});

test('--write is idempotent and only rewrites the generated block', (t) => {
  const dir = freshSandbox(t);
  const first = read(dir, 'THIRD_PARTY.md');
  const { a, b } = generatedBlock(first);
  const hand = `${first.slice(0, a)}\nHand-written sentinel outside the block.\n\n${first.slice(a, b + END.length)}\n\nTrailing hand-written sentinel.\n`;
  writeFileSync(join(dir, 'THIRD_PARTY.md'), hand);

  assert.equal(run(dir, ['--check']).status, 0, 'prose outside the generated block is not drift');
  assert.equal(run(dir, ['--write']).status, 0);
  assert.equal(read(dir, 'THIRD_PARTY.md'), hand, '--write on an up-to-date file changes nothing');
});

test('--check reports hand-edits inside the generated block as drift', (t) => {
  const dir = freshSandbox(t);
  const original = read(dir, 'THIRD_PARTY.md');
  const { block } = generatedBlock(original);
  writeFileSync(
    join(dir, 'THIRD_PARTY.md'),
    original.replace(block, block.replace(END, `hand edit\n\n${END}`)),
  );
  assert.equal(run(dir, ['--check']).status, 1);
});

test('--check never reports up to date when the markers are missing', (t) => {
  const dir = freshSandbox(t);
  writeFileSync(join(dir, 'THIRD_PARTY.md'), '# Third-party register\n\nNo generated block here.\n');
  const result = run(dir, ['--check']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /markers not found/);
  assert.doesNotMatch(result.stdout, /up to date/);
});

test('--check never reports up to date when package-lock.json is truncated', (t) => {
  const dir = freshSandbox(t);
  const lockFile = join(dir, 'package-lock.json');
  const raw = readFileSync(lockFile, 'utf8');
  writeFileSync(lockFile, raw.slice(0, Math.floor(raw.length / 2)));
  const result = run(dir, ['--check']);
  assert.notEqual(result.status, 0, 'a corrupt lockfile must not pass the gate');
  assert.doesNotMatch(result.stdout, /up to date/);
});

test('the register has a curated entry for @bufbuild/protobuf, the btc-silent-payments runtime dependency', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'packages/btc-silent-payments/package.json'), 'utf8'));
  const version = pkg.dependencies?.['@bufbuild/protobuf'];
  assert.match(version ?? '', /^\d+\.\d+\.\d+$/, 'btc-silent-payments pins @bufbuild/protobuf exactly');

  const row = readFileSync(join(ROOT, 'THIRD_PARTY.md'), 'utf8')
    .split('\n')
    .find((line) => line.startsWith('| `@bufbuild/protobuf` |'));
  assert.ok(row, `THIRD_PARTY.md has no row for @bufbuild/protobuf ${version}. ${REMEDY}`);
  assert.ok(row.includes(`| ${version} |`), `register row must carry the pinned version ${version}: ${row}`);
  assert.ok(row.includes('Apache-2.0 AND BSD-3-Clause'), `register row must carry both licences: ${row}`);
  assert.ok(
    row.includes('direct: btc-silent-payments (runtime)'),
    `row must name the direct runtime user: ${row}`,
  );
  assert.ok(
    !row.includes('Transitive dependency'),
    `a direct dependency needs a curated purpose and review note: ${row}`,
  );
});

test('the install-script facts name every lockfile entry that has an install script', () => {
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  const withScripts = Object.entries(lock.packages)
    .filter(([path, entry]) => path && entry.hasInstallScript)
    .map(([path]) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length));
  assert.ok(withScripts.length > 0, 'lockfile still has install-script entries to describe');

  const markdown = readFileSync(join(ROOT, 'THIRD_PARTY.md'), 'utf8');
  const facts = markdown.split('\n').find((line) => line.startsWith('Facts established'));
  assert.ok(facts, 'the "Facts established" paragraph exists');
  for (const name of withScripts) {
    assert.ok(facts.includes(`\`${name}\``), `facts paragraph must name install-script package ${name}`);
  }
  if (withScripts.length > 1) {
    assert.doesNotMatch(
      markdown,
      /\bonly\b[^.|\n]*\binstall script/i,
      'THIRD_PARTY.md claims a single install script but the lockfile has more than one',
    );
  }
});

// Locales whose collation differs from English for at least one pair of package names in the lockfile (cs, sk:
// "ch" sorts after "h"; et, lt: different letter order), plus ones that happen to agree with English and C.
const LOCALES = ['cs_CZ.UTF-8', 'sk_SK.UTF-8', 'et_EE.UTF-8', 'lt_LT.UTF-8', 'sv_SE.UTF-8', 'tr_TR.UTF-8', 'de_DE.UTF-8', 'C'];

test('row order is locale independent: --check passes under every locale', () => {
  // Precondition: this runtime really collates differently under LC_ALL=cs_CZ.UTF-8. Otherwise the loop below
  // could pass without exercising anything.
  const probe = (locale) =>
    spawnSync(process.execPath, ['-e', "process.stdout.write(String('ch'.localeCompare('d')))"], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: locale },
    }).stdout;
  assert.notEqual(probe('cs_CZ.UTF-8'), probe('C'), 'node must honour LC_ALL for collation, or this test proves nothing');

  for (const locale of LOCALES) {
    const result = run(ROOT, ['--check'], { LC_ALL: locale });
    assert.equal(
      result.status,
      0,
      `--check must not depend on the machine locale, but it failed under LC_ALL=${locale}.\n${result.stderr}`,
    );
  }
});

// All direct runtime dependencies now have a recorded purpose and review scope.
// Keep the exception list empty, including when refreshing a donor or lockfile.
const KNOWN_UNCURATED_DIRECT_RUNTIME = [];

/** Names of direct runtime dependencies whose register row still has a generic, uncurated purpose. */
function uncuratedDirectRuntime(markdown) {
  const start = markdown.indexOf('### Runtime closure');
  const end = markdown.indexOf('### Build, test and tooling');
  assert.ok(start >= 0 && end > start, 'the register has a runtime closure section');
  const names = new Set();
  for (const line of markdown.slice(start, end).split('\n')) {
    if (!line.startsWith('| `')) continue;
    // | label | version | licence | used; how | purpose | review note |   (cells may contain escaped pipes)
    const [, label, , , usedBy, purpose, review] = line.split(/(?<!\\)\|/).map((cell) => cell.trim());
    if (!/; direct: .*\(runtime\)/.test(usedBy)) continue;
    if (purpose && !/^(Transitive dependency|Nested copy of )/.test(purpose) && review && review !== '-') continue;
    names.add(label.match(/^`([^`]+)`/)[1]);
  }
  return [...names].sort();
}

test('every direct runtime dependency has a curated purpose and review note', () => {
  const found = uncuratedDirectRuntime(readFileSync(join(ROOT, 'THIRD_PARTY.md'), 'utf8'));
  const added = found.filter((name) => !KNOWN_UNCURATED_DIRECT_RUNTIME.includes(name));
  assert.deepEqual(
    added,
    [],
    `direct runtime dependencies with no curated purpose or review note: ${added.join(', ')}. SECURITY.md requires ` +
      'both. Add a NOTES entry to docs/tools/third-party-table.mjs, then run `node docs/tools/third-party-table.mjs --write`.',
  );
  const stale = KNOWN_UNCURATED_DIRECT_RUNTIME.filter((name) => !found.includes(name));
  assert.deepEqual(
    stale,
    [],
    `${stale.join(', ')} now has a curated purpose or is no longer a direct runtime dependency: remove it from KNOWN_UNCURATED_DIRECT_RUNTIME.`,
  );
});

test('a new direct runtime dependency without a curated note is detected', (t) => {
  const dir = freshSandbox(t);
  const before = read(dir, 'THIRD_PARTY.md');
  const candidate = before
    .slice(before.indexOf('### Runtime closure'), before.indexOf('### Build, test and tooling'))
    .split('\n')
    .map((line) => line.match(/^\| `([^`]+)` \| ([^|]+) \| [^|]+ \| [^|]*; via [^|]+ \| Transitive dependency of /))
    .find(Boolean);
  assert.ok(candidate, 'fixture register has a transitive runtime package to promote to a direct dependency');
  const [, name, version] = candidate;
  assert.ok(!KNOWN_UNCURATED_DIRECT_RUNTIME.includes(name));
  assert.ok(!uncuratedDirectRuntime(before).includes(name), `${name} is not yet a direct runtime dependency`);

  // Model a pull request that adds `name` to a workspace's runtime dependencies.
  const lockFile = join(dir, 'package-lock.json');
  const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
  assert.ok(lock.packages[`node_modules/${name}`], 'fixture lockfile has a top-level copy of the package');
  const workspace = Object.keys(lock.packages).find((path) => path.startsWith('packages/') && !path.includes('node_modules'));
  assert.ok(workspace, 'fixture lockfile has a workspace package');
  lock.packages[workspace].dependencies = { ...lock.packages[workspace].dependencies, [name]: version.trim() };
  writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
  const written = run(dir, ['--write']);
  assert.equal(written.status, 0, written.stderr);

  const after = uncuratedDirectRuntime(read(dir, 'THIRD_PARTY.md'));
  assert.ok(after.includes(name), `${name} must be reported once a workspace depends on it directly: ${after.join(', ')}`);
});

test('installed licence evidence must match reviewed files for packages missing licence metadata', (t) => {
  const dir = freshSandbox(t);
  const pkg = 'node_modules/memorystream';
  const target = join(dir, pkg);
  mkdirSync(target, { recursive: true });
  const lock = JSON.parse(read(dir, 'package-lock.json'));
  writeFileSync(join(target, 'package.json'), JSON.stringify({ version: lock.packages[pkg].version }));
  for (const state of ['missing', 'changed']) {
    if (state === 'changed') writeFileSync(join(target, 'LICENSE'), 'unreviewed');
    const result = run(dir, ['--verify']);
    assert.equal(result.status, 1, state);
    assert.match(result.stdout, /MISMATCH node_modules\/memorystream\/LICENSE/);
  }
});

test('the Privacy Pools SDK row warns that its Apache-2.0 label does not cover the inlined GPL prover', () => {
  const row = readFileSync(join(ROOT, 'THIRD_PARTY.md'), 'utf8')
    .split('\n')
    .find((line) => line.startsWith('| `@0xbow/privacy-pools-core-sdk` |'));
  assert.ok(row, 'THIRD_PARTY.md has no row for the Privacy Pools SDK');
  for (const required of [/GPL-3\.0/, /snarkjs/, /ffjavascript/, /inlines/]) {
    assert.match(row, required, `the SDK row must record the inlined GPL code. ${REMEDY}`);
  }
});
