// Drift gate for THIRD_PARTY.md (BL-06).
//
// THIRD_PARTY.md embeds a block generated from package-lock.json by docs/tools/third-party-table.mjs, so it
// goes stale whenever a dependency is added, removed or bumped. This test runs the generator's own --check, so
// CI fails on drift through the existing `node --test scripts/tests/*.test.mjs` step without a workflow edit.
//
// Because the register embeds exact versions, EVERY dependency-bump pull request (Dependabot included) fails
// this test until `node docs/tools/third-party-table.mjs --write` is run on that branch. The failure message
// says so. The generator reads only package-lock.json and package.json files; it needs no network.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function run(cwd, args) {
  const result = spawnSync(process.execPath, [join(cwd, GENERATOR), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, NO_COLOR: '1' },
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
