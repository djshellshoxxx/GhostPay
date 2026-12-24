import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const mochaRequire = createRequire(require.resolve('mocha'));
const solcRequire = createRequire(require.resolve('solc'));
const mochaCli = require.resolve('mocha/bin/mocha.js');

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ghostpay-dependency-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function runMocha(directory, args) {
  return spawnSync(process.execPath, [mochaCli, '--no-config', '--no-package', ...args], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

test('Mocha serializes worker options without mutating functions or losing RegExp/Date', () => {
  const { BufferedWorkerPool } = mochaRequire('./lib/nodejs/buffered-worker-pool');
  const callback = () => 'kept in parent';
  const options = { grep: /^kept/i, date: new Date('2026-01-01T00:00:00Z'), callback, nested: [1, undefined] };
  const serialized = BufferedWorkerPool.serializeOptions(options);
  const restored = vm.runInNewContext(`(${serialized})`, {}, { timeout: 1000 });
  assert.equal(restored.grep.test('KEPT worker'), true);
  assert.equal(restored.date.toISOString(), options.date.toISOString());
  assert.equal(restored.callback, undefined);
  assert.equal(restored.nested[0], 1);
  assert.equal(restored.nested[1], undefined);
  assert.equal(options.callback, callback);
});

test('Mocha discovers nested globs, honors minimatch ignores, and runs parallel workers', (t) => {
  const directory = fixture(t);
  mkdirSync(join(directory, 'nested'));
  writeFileSync(join(directory, 'first.spec.cjs'), "it('kept first', () => {}); it('filtered', () => { throw Error('grep failed'); });\n");
  writeFileSync(join(directory, 'nested', 'second.spec.cjs'), "it('kept second', () => {});\n");
  writeFileSync(join(directory, 'nested', 'ignored.spec.cjs'), "throw Error('ignore failed');\n");
  for (const parallel of [[], ['--parallel', '--jobs', '2']]) {
    const result = runMocha(directory, [
      '**/*.spec.cjs', '--ignore', '**/ignored.spec.cjs', '--grep', '^kept', '--reporter', 'json', ...parallel,
    ]);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.stats.passes, 2);
    assert.equal(report.stats.failures, 0);
  }
});

test('Mocha watch discovery retains Glob pattern objects and dotfile matching', () => {
  const glob = mochaRequire('glob');
  const { minimatch } = mochaRequire('minimatch');
  const patterns = new glob.Glob('test/*.{js,cjs}', {
    dot: true, magicalBraces: true, windowsPathsNoEscape: true,
  }).patterns;
  const strings = patterns.map((pattern) => pattern.globString());
  for (const pattern of patterns) {
    assert.equal(pattern.pattern(), 'test');
    assert.ok(pattern.rest());
    assert.notEqual(typeof pattern.rest().pattern(), 'string');
  }
  for (const name of ['test/first.js', 'test/second.cjs']) {
    assert.equal(strings.some((pattern) => minimatch(name, pattern)), true);
  }
  assert.equal(strings.some((pattern) => minimatch('test/other.ts', pattern)), false);
  assert.equal(minimatch('test/.hidden.cjs', 'test/*.cjs', { dot: true, windowsPathsNoEscape: true }), true);
});

test('Mocha failure reporter still renders unified and inline diffs', (t) => {
  const directory = fixture(t);
  writeFileSync(join(directory, 'failure.cjs'), "const assert = require('node:assert/strict'); it('diff output', () => assert.equal('actual line\\n', 'expected line\\n'));\n");
  for (const inline of [[], ['--inline-diffs']]) {
    const result = runMocha(directory, ['failure.cjs', '--no-color', ...inline]);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /actual/);
    assert.match(result.stdout, /expected/);
    assert.doesNotMatch(result.stdout + result.stderr, /TypeError|ERR_REQUIRE_ESM/);
  }
});

test('solc tmp API writes and removes SMT files and rejects traversal prefixes', (t) => {
  const directory = fixture(t);
  const tmp = solcRequire('tmp');
  const file = tmp.fileSync({ postfix: '.smt2', tmpdir: directory });
  writeFileSync(file.name, '(check-sat)');
  assert.equal(readFileSync(file.name, 'utf8'), '(check-sat)');
  file.removeCallback();
  assert.equal(existsSync(file.name), false);
  assert.throws(() => tmp.fileSync({ prefix: '../escape-', tmpdir: directory }));
  assert.throws(() => tmp.fileSync({ postfix: '/../escape', tmpdir: directory }));
  assert.throws(() => tmp.fileSync({ prefix: ['../escape-'], tmpdir: directory }));
  assert.throws(() => tmp.fileSync({ prefix: { includes: () => false, toString: () => '../escape-' }, tmpdir: directory }));

  const solver = join(directory, 'solver.cjs');
  writeFileSync(solver, "const fs = require('node:fs'); const input = fs.readFileSync(process.argv[2], 'utf8'); if (input !== '(check-sat)') process.exit(1); process.stdout.write('unsat');\n");
  const { smtSolver } = solcRequire('./smtsolver.js');
  assert.equal(smtSolver('(check-sat)', { command: process.execPath, params: JSON.stringify(solver) }), 'unsat');
});

test('Sentry request extraction preserves ordinary cookie parsing and middleware values', () => {
  const sentryRequire = createRequire(require.resolve('@sentry/node'));
  const { extractNodeRequestData } = sentryRequire('@sentry/utils');
  const request = {
    method: 'GET',
    url: '/local-tooling-check',
    headers: {
      host: 'localhost',
      cookie: 'mode=local; label=ordinary%20value; empty=; quoted="kept"; mode=later',
    },
  };
  assert.deepEqual(extractNodeRequestData(request, ['cookies']), {
    cookies: { mode: 'local', label: 'ordinary value', empty: '', quoted: 'kept' },
  });
  assert.deepEqual(extractNodeRequestData({ ...request, headers: {} }, ['cookies']), { cookies: {} });
  const middlewareCookies = { mode: 'middleware', label: 'already decoded' };
  const extracted = extractNodeRequestData({ ...request, cookies: middlewareCookies }, ['cookies']);
  assert.equal(extracted.cookies, middlewareCookies);
  assert.deepEqual(middlewareCookies, { mode: 'middleware', label: 'already decoded' });
});

// ---------------------------------------------------------------------------------------------------------------
// BL-07: viem must resolve to exactly one version, and Dependabot must evaluate a viem bump alone.
//
// viem is pinned in three places that have to move together: every workspace package.json, the root `overrides`
// entry for the @0xbow/privacy-pools-core-sdk subtree (a Privacy Pools v1 SDK, paused scope), and the lockfile
// that npm derives from them. Dependabot edits workspace pins and the lockfile but not the override, so a lone viem
// bump leaves the SDK subtree on the old version: two viem copies, mismatched client types, red type checks.
// These guards make that state fail in script tests with a message that names the fix. They read files only.
// ---------------------------------------------------------------------------------------------------------------

const VIEM_BUMP_RULE =
  'A viem bump has to move the root override (package.json overrides, @0xbow/privacy-pools-core-sdk subtree) and ' +
  'the workspace pins in one PR, then regenerate package-lock.json so exactly one viem version resolves.';

/** At most `limit` items joined with ", ", then "and N more", so a 25-workspace failure stays readable in CI output. */
function summarize(items, limit = 3) {
  const shown = items.slice(0, limit).join(', ');
  return items.length > limit ? `${shown} and ${items.length - limit} more` : shown;
}

const readJson = (relative) => JSON.parse(readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8'));

/** The package name a lockfile entry installs: an explicit `name` (npm alias) wins over the install path. */
function lockEntryName(key, entry) {
  if (typeof entry.name === 'string') return entry.name;
  const marker = key.lastIndexOf('node_modules/');
  return marker < 0 ? undefined : key.slice(marker + 'node_modules/'.length);
}

/** Every installed copy of viem in a lockfile v2/v3 `packages` map, wherever it is nested. */
function lockedViemCopies(lock) {
  assert.ok(
    lock !== null && typeof lock === 'object' && lock.packages !== null && typeof lock.packages === 'object',
    'package-lock.json has no `packages` map (lockfileVersion 2 or 3 expected), so viem cannot be checked',
  );
  const copies = [];
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (entry === null || typeof entry !== 'object' || entry.link === true) continue;
    if (lockEntryName(key, entry) === 'viem') copies.push({ key, version: entry.version });
  }
  return copies;
}

/** Returns the single resolved viem version, or fails closed (no viem, an unreadable version, or several versions). */
function assertSingleViemVersion(lock) {
  const copies = lockedViemCopies(lock);
  assert.ok(copies.length > 0, `package-lock.json contains no viem entry, so this guard would pass vacuously. ${VIEM_BUMP_RULE}`);
  for (const { key, version } of copies) {
    assert.equal(typeof version, 'string', `package-lock.json entry ${key} has no viem version. ${VIEM_BUMP_RULE}`);
  }
  const versions = [...new Set(copies.map(({ version }) => version))].sort();
  const perVersion = versions.map((version) => {
    const keys = copies.filter((copy) => copy.version === version).map(({ key }) => key);
    return `${version} (${keys.length} cop${keys.length === 1 ? 'y' : 'ies'}: ${summarize(keys)})`;
  });
  assert.equal(
    versions.length,
    1,
    `${VIEM_BUMP_RULE} package-lock.json resolves ${versions.length} viem versions: ${perVersion.join('; ')}.`,
  );
  return versions[0];
}

/**
 * Every `viem` range declared in the root overrides (at any depth) and in the workspace manifests.
 * npm override keys are `name` or `name@range`, and a value is either the replacement string or an object whose
 * "." entry is the replacement for the package itself (npm docs, package.json `overrides`).
 */
const isViemOverrideKey = (name) => /^viem(@|$)/.test(name);

function declaredViemPins(rootManifest, workspaceManifests) {
  const pins = [];
  const walk = (node, path) => {
    for (const [name, value] of Object.entries(node ?? {})) {
      const where = `package.json overrides ${path} ${name}`.replace(/\s+/g, ' ').trim();
      if (isViemOverrideKey(name) && typeof value === 'string') pins.push({ where, range: value });
      else if (isViemOverrideKey(name) && value !== null && typeof value === 'object' && typeof value['.'] === 'string') {
        pins.push({ where: `${where} "."`, range: value['.'] });
      }
      if (value !== null && typeof value === 'object') walk(value, `${path} ${name}`.trim());
    }
  };
  walk(rootManifest.overrides, '');
  for (const { directory, manifest } of workspaceManifests) {
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const range = manifest[section]?.viem;
      if (range !== undefined) pins.push({ where: `${directory}/package.json ${section}`, range });
    }
  }
  return pins;
}

/** Fails when any declared viem pin differs from the resolved version (exact pins only, never a range). */
function assertViemPinsAgree(resolved, pins) {
  const stray = pins.filter(({ range }) => range !== resolved);
  assert.equal(
    stray.length,
    0,
    `${VIEM_BUMP_RULE} ${stray.length} declared viem pins differ from the resolved ${resolved}: ${summarize(stray.map(({ where, range }) => `${where} = ${range}`))}.`,
  );
}

/** package.json manifests of the workspaces named by the root `workspaces` globs (only `<dir>/*` globs exist today). */
function workspaceManifests(rootManifest) {
  const found = [];
  for (const glob of rootManifest.workspaces) {
    assert.match(glob, /^[\w.-]+(?:\/[\w.-]+)*\/\*$/, `unsupported workspaces glob ${glob}; extend this helper before relying on the viem guard`);
    const base = glob.slice(0, -2);
    for (const entry of readdirSync(new URL(`../../${base}/`, import.meta.url), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const directory = `${base}/${entry.name}`;
      const file = new URL(`../../${directory}/package.json`, import.meta.url);
      if (existsSync(file)) found.push({ directory, manifest: JSON.parse(readFileSync(file, 'utf8')) });
    }
  }
  return found;
}

test('package-lock.json resolves exactly one viem version across the root and every workspace', () => {
  assert.match(assertSingleViemVersion(readJson('package-lock.json')), /^\d+\.\d+\.\d+$/);
});

test('every declared viem pin (root override and workspaces) equals the one resolved viem version', () => {
  const root = readJson('package.json');
  const pins = declaredViemPins(root, workspaceManifests(root));
  assert.ok(
    pins.some(({ where }) => where.startsWith('package.json overrides')),
    'root override for viem is missing; if it was removed on purpose, update this guard in the same PR',
  );
  assert.ok(pins.length > 2, 'expected the root override plus the workspace pins');
  assertViemPinsAgree(assertSingleViemVersion(readJson('package-lock.json')), pins);
});

const lockWith = (extra) => ({
  lockfileVersion: 3,
  packages: { '': { name: 'ghostpay' }, 'node_modules/viem': { version: '2.57.13' }, ...extra },
});

test('viem lockfile guard fails on a second copy however it is nested or aliased, and names the fix', () => {
  const second = '2.58.11';
  const hostile = {
    'nested under the SDK subtree (the Dependabot bump of #1001)': {
      'node_modules/@0xbow/privacy-pools-core-sdk/node_modules/viem': { version: second },
    },
    'nested under a workspace': { 'packages/example/node_modules/viem': { version: second } },
    'npm alias of viem under another name': { 'node_modules/viem-next': { name: 'viem', version: second } },
    'copy with no version': { 'node_modules/other/node_modules/viem': {} },
  };
  for (const [label, extra] of Object.entries(hostile)) {
    assert.throws(() => assertSingleViemVersion(lockWith(extra)), (error) => {
      assert.match(error.message, /package\.json overrides, @0xbow\/privacy-pools-core-sdk subtree/, label);
      assert.match(error.message, /workspace pins in one PR/, label);
      if (label !== 'copy with no version') assert.match(error.message, new RegExp(`${second.replaceAll('.', '\\.')}`), label);
      return true;
    }, label);
  }
});

test('viem guard failures lead with the fix and stay short on a Dependabot-shaped lockfile', () => {
  // PR 1001 shape: the root keeps the override version while every workspace gets its own copy of the bumped viem.
  const workspaceCopies = Object.fromEntries(
    Array.from({ length: 25 }, (_, index) => [`packages/pkg-${String(index).padStart(2, '0')}/node_modules/viem`, { version: '2.58.11' }]),
  );
  assert.throws(() => assertSingleViemVersion(lockWith(workspaceCopies)), (error) => {
    assert.ok(error.message.startsWith(VIEM_BUMP_RULE), `the fix must come first, got: ${error.message.slice(0, 80)}`);
    assert.ok(error.message.length < 700, `message is ${error.message.length} characters long`);
    assert.match(error.message, /2\.57\.13 \(1 copy/);
    assert.match(error.message, /2\.58\.11 \(25 copies/);
    assert.match(error.message, /packages\/pkg-00\/node_modules\/viem/);
    assert.match(error.message, /and 22 more/);
    assert.doesNotMatch(error.message, /pkg-24/);
    return true;
  });

  const stalePins = Array.from({ length: 25 }, (_, index) => ({ where: `packages/pkg-${index}/package.json dependencies`, range: '2.58.11' }));
  assert.throws(() => assertViemPinsAgree('2.57.13', stalePins), (error) => {
    assert.ok(error.message.startsWith(VIEM_BUMP_RULE), `the fix must come first, got: ${error.message.slice(0, 80)}`);
    assert.ok(error.message.length < 700, `message is ${error.message.length} characters long`);
    assert.match(error.message, /25 declared viem pins differ from the resolved 2\.57\.13/);
    assert.match(error.message, /packages\/pkg-0\/package\.json dependencies = 2\.58\.11/);
    assert.match(error.message, /and 22 more/);
    return true;
  });
});

test('viem lockfile guard fails closed on a lockfile it cannot read and ignores links and aliases away from viem', () => {
  assert.throws(() => assertSingleViemVersion({ lockfileVersion: 1, dependencies: { viem: { version: '2.57.13' } } }), /no `packages` map/);
  assert.throws(() => assertSingleViemVersion(null), /no `packages` map/);
  assert.throws(() => assertSingleViemVersion({ lockfileVersion: 3, packages: { '': {} } }), /no viem entry/);
  // The same version at two paths is one resolved version; links and a package that merely lives at a viem path do not count.
  const benign = lockWith({
    'packages/example/node_modules/viem': { version: '2.57.13' },
    'node_modules/@ghostpay/example': { resolved: 'packages/example', link: true },
    'node_modules/imposter/node_modules/viem': { name: 'not-viem', version: '1.0.0' },
  });
  assert.equal(assertSingleViemVersion(benign), '2.57.13');
});

test('viem pin guard fails on a range, a stale override or a stale workspace pin, and names the fix', () => {
  const root = { overrides: { '@0xbow/privacy-pools-core-sdk': { viem: '2.57.13' } } };
  const ok = [{ directory: 'packages/a', manifest: { dependencies: { viem: '2.57.13' } } }];
  assert.deepEqual(declaredViemPins(root, ok).map(({ range }) => range), ['2.57.13', '2.57.13']);
  assertViemPinsAgree('2.57.13', declaredViemPins(root, ok));

  const stale = [
    ['workspace pin moved without the override', root, [{ directory: 'packages/a', manifest: { dependencies: { viem: '2.58.11' } } }]],
    ['override moved without the workspaces', { overrides: { '@0xbow/privacy-pools-core-sdk': { viem: '2.58.11' } } }, ok],
    ['range instead of an exact pin', root, [{ directory: 'packages/a', manifest: { devDependencies: { viem: '^2.57.13' } } }]],
    ['top-level viem override', { overrides: { viem: '2.58.11' } }, ok],
    // npm accepts `name@range` keys and an object value whose "." entry is the replacement for the package itself.
    ['versioned top-level viem override key', { overrides: { 'viem@^2.0.0': '2.58.11' } }, ok],
    ['object-form viem override under the SDK', { overrides: { '@0xbow/privacy-pools-core-sdk': { viem: { '.': '2.58.11' } } } }, ok],
    ['versioned viem key under the SDK', { overrides: { '@0xbow/privacy-pools-core-sdk': { 'viem@2.57.13': '2.58.11' } } }, ok],
    ['object-form versioned top-level viem override', { overrides: { 'viem@2.57.13': { '.': '2.58.11' } } }, ok],
  ];
  for (const [label, rootManifest, workspaces] of stale) {
    assert.throws(() => assertViemPinsAgree('2.57.13', declaredViemPins(rootManifest, workspaces)), (error) => {
      assert.match(error.message, /workspace pins in one PR/, label);
      return true;
    }, label);
  }
  // Every accepted viem override form is recorded, and look-alike names are not.
  const forms = {
    'object form with a "." entry': { '@0xbow/privacy-pools-core-sdk': { viem: { '.': '2.57.13' } } },
    'versioned key': { 'viem@^2.0.0': '2.57.13' },
    'versioned key with an object value': { '@0xbow/privacy-pools-core-sdk': { 'viem@2.57.13': { '.': '2.57.13' } } },
  };
  for (const [label, overrides] of Object.entries(forms)) {
    assert.deepEqual(declaredViemPins({ overrides }, ok).map(({ range }) => range), ['2.57.13', '2.57.13'], label);
  }
  const lookalikes = { 'viem-extras': '1.0.0', viemx: '1.0.0', 'viemx@1.0.0': '1.0.0', 'not-viem': { '.': '1.0.0' }, '@scope/viem': '1.0.0' };
  assert.deepEqual(declaredViemPins({ overrides: lookalikes }, ok).map(({ range }) => range), ['2.57.13']);
});

// Dependabot assigns a dependency to the first group it matches, in file order (GitHub Docs: Dependabot options
// reference, `groups`; `*` is the only wildcard; exclude-patterns win; absent filters match everything).
const DEPENDABOT_TYPES = ['major', 'minor', 'patch'];
const DEPENDENCY_TYPES = ['production', 'development'];

function parseDependabot(text) {
  // js-yaml is not a declared root dependency; take the copy mocha ships, as the tests above do for glob and minimatch.
  // load() uses the safe schema and throws on duplicate mapping keys (checked against the installed 4.x).
  return mochaRequire('js-yaml').load(text);
}

function globMatches(pattern, name) {
  return new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(name);
}

function dependabotGroupFor(groups, name, updateType, dependencyType) {
  for (const [group, rule] of Object.entries(groups)) {
    if ((rule['applies-to'] ?? 'version-updates') !== 'version-updates') continue;
    if (rule.patterns !== undefined && !rule.patterns.some((pattern) => globMatches(pattern, name))) continue;
    if ((rule['exclude-patterns'] ?? []).some((pattern) => globMatches(pattern, name))) continue;
    if (rule['update-types'] !== undefined && !rule['update-types'].includes(updateType)) continue;
    if (rule['dependency-type'] !== undefined && rule['dependency-type'] !== dependencyType) continue;
    return group;
  }
  return undefined;
}

/** Fails unless, for every update type, viem lands in a group whose only pattern is the exact name `viem`. */
function assertViemEvaluatedAlone(config) {
  const blocks = (config?.updates ?? []).filter((update) => update['package-ecosystem'] === 'npm');
  assert.ok(blocks.length > 0, 'dependabot.yml has no npm update block');
  for (const block of blocks) {
    const groups = block.groups;
    assert.ok(groups !== null && typeof groups === 'object' && Object.keys(groups).length > 0, 'npm update block has no groups');
    // Integer-like keys are reordered by JavaScript objects, which would hide a file-order bug from this check.
    for (const name of Object.keys(groups)) assert.doesNotMatch(name, /^(0|[1-9]\d*)$/, `group name ${name} is reordered by parsers`);
    for (const updateType of DEPENDABOT_TYPES) {
      for (const dependencyType of DEPENDENCY_TYPES) {
        const owner = dependabotGroupFor(groups, 'viem', updateType, dependencyType);
        const where = `a ${updateType} ${dependencyType} viem update`;
        assert.notEqual(owner, undefined, `${where} is in no Dependabot group. ${VIEM_BUMP_RULE}`);
        const { patterns } = groups[owner];
        assert.ok(
          Array.isArray(patterns) && patterns.length > 0 && patterns.every((pattern) => pattern === 'viem'),
          `${where} lands in group ${owner}, which is not a viem-only group (patterns: ${JSON.stringify(patterns)}), so it ` +
            `would travel with unrelated updates. Give viem its own first group. ${VIEM_BUMP_RULE}`,
        );
        for (const other of ['ox', 'abitype', '@noble/curves', 'viem-extras']) {
          assert.notEqual(dependabotGroupFor(groups, other, updateType, dependencyType), owner, `${other} must not join the viem group`);
        }
      }
    }
  }
}

const NPM_BLOCK = (groups) => `version: 2\nupdates:\n  - package-ecosystem: npm\n    directory: /\n    groups:\n${groups}`;
const REST_GROUPS = '      npm-minor-patch:\n        update-types: ["minor", "patch"]\n      npm-major:\n        update-types: ["major"]\n';
const VIEM_GROUP = '      viem:\n        patterns: ["viem"]\n';

test('.github/dependabot.yml evaluates a viem bump alone, in its own group', () => {
  assertViemEvaluatedAlone(parseDependabot(readFileSync(new URL('../../.github/dependabot.yml', import.meta.url), 'utf8')));
});

test('Dependabot viem isolation guard rejects every way viem could still travel with other updates', () => {
  const rejected = {
    'no viem group (the layout on main)': NPM_BLOCK(REST_GROUPS),
    'viem group listed after the catch-all groups': NPM_BLOCK(REST_GROUPS + VIEM_GROUP),
    'viem group shared with another dependency': NPM_BLOCK('      viem:\n        patterns: ["viem", "ox"]\n' + REST_GROUPS),
    'viem group widened by a wildcard': NPM_BLOCK('      viem:\n        patterns: ["vie*"]\n' + REST_GROUPS),
    'viem group without patterns (matches everything)': NPM_BLOCK('      viem:\n        update-types: ["major", "minor", "patch"]\n' + REST_GROUPS),
    'viem group that skips major bumps': NPM_BLOCK('      viem:\n        patterns: ["viem"]\n        update-types: ["minor", "patch"]\n' + REST_GROUPS),
    'viem group limited to development dependencies': NPM_BLOCK('      viem:\n        patterns: ["viem"]\n        dependency-type: development\n' + REST_GROUPS),
    'viem group that only applies to security updates': NPM_BLOCK('      viem:\n        patterns: ["viem"]\n        applies-to: security-updates\n' + REST_GROUPS),
    'viem group excluded from itself': NPM_BLOCK('      viem:\n        patterns: ["viem"]\n        exclude-patterns: ["viem"]\n' + REST_GROUPS),
    'integer-named group that parsers would reorder': NPM_BLOCK(REST_GROUPS + '      "1":\n        patterns: ["viem"]\n'),
    'no npm block at all': 'version: 2\nupdates:\n  - package-ecosystem: github-actions\n    directory: /\n',
  };
  for (const [label, yaml] of Object.entries(rejected)) {
    assert.throws(() => assertViemEvaluatedAlone(parseDependabot(yaml)), label);
  }
  // A duplicated group key must not let the second definition silently replace the first.
  assert.throws(() => parseDependabot(NPM_BLOCK(VIEM_GROUP + VIEM_GROUP + REST_GROUPS)), /duplicat/i);
});

test('Dependabot viem isolation guard accepts a first viem-only group and an exclusion-based layout', () => {
  assertViemEvaluatedAlone(parseDependabot(NPM_BLOCK(VIEM_GROUP + REST_GROUPS)));
  const excluded = REST_GROUPS.replaceAll('update-types:', 'exclude-patterns: ["viem"]\n        update-types:');
  assertViemEvaluatedAlone(parseDependabot(NPM_BLOCK(excluded + VIEM_GROUP)));
});
