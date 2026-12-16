// SUPPLY-CHAIN-CI-07 (BL-02): a release job that can mint a sigstore identity or store an attestation runs build
// code with that identity, so every action it uses must be GitHub-owned (`actions/*`) or in this repository (`./`).
// The rule covers a job that declares `id-token: write` or `attestations: write`, inherits either from the workflow
// level, or asks for `write-all`; a local composite action or reusable workflow is followed, so a `./` wrapper
// cannot hide a third-party step. It deliberately covers `release.yml` only: the repository-wide first-party rule
// (E-CI-03) and the read-only `verify` job are separate decisions.
// No YAML dependency is declared, so workflow text is read by indentation (comments and block scalars removed).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../..', import.meta.url));
const RELEASE = '.github/workflows/release.yml';

const readRepo = (rel) => {
  try {
    const path = join(root, rel);
    return statSync(path).isFile() ? readFileSync(path, 'utf8') : undefined;
  } catch { return undefined; }
};

const indentOf = (line) => line.length - line.trimStart().length;

// Structural lines only: whole-line comments and the bodies of `|` / `>` block scalars (a `run:` script may
// mention anything) are dropped, unless `keepScalars` is set. Each entry keeps its 1-based source line number.
function codeLines(text, keepScalars = false) {
  const out = [];
  let scalarIndent = -1;
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    if (scalarIndent >= 0) {
      if (line.trim() === '' || indentOf(line) > scalarIndent) { if (keepScalars && !/^\s*#/.test(line)) out.push({ no: i + 1, text: line }); return; }
      scalarIndent = -1;
    }
    if (/^\s*#/.test(line)) return;
    out.push({ no: i + 1, text: line });
    const key = /^(\s*(?:-\s+)*)[^\s#:][^#]*?:\s+[|>][+-]?[0-9]?\s*(?:#.*)?$/.exec(line);
    if (key) scalarIndent = key[1].length;
  });
  return out;
}

function jobsOf(lines) {
  const at = lines.findIndex((l) => /^jobs:\s*$/.test(l.text));
  assert.ok(at >= 0, 'workflow has no top-level jobs: key');
  const jobs = {};
  let current;
  for (const line of lines.slice(at + 1)) {
    if (/^\S/.test(line.text)) break;
    const id = /^ {2}([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line.text)?.[1];
    if (id) { current = id; jobs[id] = []; } else if (current && line.text.trim() !== '') jobs[current].push(line);
  }
  return { header: lines.slice(0, at), jobs };
}

// undefined: none declared. A string for `read-all` / `write-all`. Otherwise an object of scope -> access.
function permissionsIn(lines, indent) {
  const at = lines.findIndex((l) => indentOf(l.text) === indent && /^\s*permissions:/.test(l.text));
  if (at < 0) return undefined;
  const head = lines[at].text.replace(/^\s*permissions:\s*/, '').replace(/\s+#.*$/, '').trim();
  if (head.startsWith('{')) {
    return Object.fromEntries(head.slice(1, -1).split(',').map((pair) => pair.split(':').map((s) => s.trim())).filter((p) => p[0]));
  }
  if (head !== '') return head;
  const scopes = {};
  for (const line of lines.slice(at + 1)) {
    if (line.text.trim() === '') continue;
    if (indentOf(line.text) <= indent) break;
    const m = /^\s*([A-Za-z-]+):\s*([A-Za-z-]+)\s*(?:#.*)?$/.exec(line.text);
    if (m) scopes[m[1]] = m[2];
  }
  return scopes;
}

const canSign = (permissions) => permissions === 'write-all'
  || (typeof permissions === 'object' && ['id-token', 'attestations'].some((scope) => permissions[scope] === 'write'));

// Every `uses` key, including ones that do not have the plain `uses: value` shape (flow style): a value of
// undefined is reported as unparseable instead of being skipped.
function usesIn(lines) {
  const found = [];
  for (const line of lines) {
    if (!/\buses\s*:/.test(line.text)) continue;
    const m = /^\s*(?:-\s+)*uses:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))\s*(?:#.*)?$/.exec(line.text);
    found.push({ no: line.no, value: m ? (m[1] ?? m[2] ?? m[3]) : undefined, text: line.text.trim() });
  }
  return found;
}

const GITHUB_OWNED = /^actions\/[A-Za-z0-9_.-]+(?:\/(?!.*\.\.)[A-Za-z0-9_./-]+)?@[A-Za-z0-9_./-]+$/;
const IN_REPO = /^\.\/(?!.*\.\.)[A-Za-z0-9_./-]*$/;

function refViolations(use, where, readText, seen) {
  const at = `${where}:${use.no}`;
  if (use.value === undefined) return [`${at} cannot read \`${use.text}\``];
  const ref = use.value;
  if (GITHUB_OWNED.test(ref)) return [];
  if (!IN_REPO.test(ref)) return [`${at} ${ref}`];
  const rel = ref.slice(2).replace(/\/+$/, '');
  const candidates = /\.ya?ml$/.test(rel) ? [rel] : [rel === '' ? 'action.yml' : `${rel}/action.yml`, rel === '' ? 'action.yaml' : `${rel}/action.yaml`];
  const file = candidates.find((candidate) => readText(candidate) !== undefined);
  if (file === undefined) return [`${at} ${ref} (local action or workflow not found)`];
  if (seen.has(file)) return [];
  seen.add(file);
  return usesIn(codeLines(readText(file))).flatMap((inner) => refViolations(inner, `${file} via ${ref}`, readText, seen));
}

// { signing: ids of jobs that can mint an identity or attestation, violations: third-party or unreadable uses }.
function analyse(workflowRel, readText = readRepo) {
  const { header, jobs } = jobsOf(codeLines(readText(workflowRel)));
  const inherited = permissionsIn(header, 0);
  const signing = [];
  const violations = [];
  for (const [id, lines] of Object.entries(jobs)) {
    if (lines.length === 0) continue;
    const own = permissionsIn(lines, indentOf(lines[0].text));
    if (!canSign(own === undefined ? inherited : own)) continue;
    signing.push(id);
    const seen = new Set();
    for (const use of usesIn(lines)) violations.push(...refViolations(use, `${workflowRel} job ${id}`, readText, seen));
  }
  return { signing, violations };
}

const withFiles = (files) => (rel) => files[rel];
const wf = (body, header = 'permissions:\n  contents: read\n') => `name: t\non: push\n${header}jobs:\n${body}`;
const stepsOf = (...uses) => uses.map((u) => `      - uses: ${u}\n`).join('');
const SHA = 'a'.repeat(40);

test('the release job that signs and attests uses only GitHub-owned and in-repo actions', () => {
  const { signing, violations } = analyse(RELEASE);
  assert.ok(signing.includes('build'), `build must be recognised as a signing job, saw ${JSON.stringify(signing)}`);
  assert.deepEqual(violations, []);
});

test('the release build path needs no Foundry: no build step, release script or workspace build script calls it', () => {
  const tool = /(?:^|[\s;&|(`'"])(?:forge|anvil|cast|chisel|solc)(?=$|[\s;&|)`'"])/;
  const buildJob = jobsOf(codeLines(readFileSync(join(root, RELEASE), 'utf8'), true)).jobs.build.map((l) => l.text);
  assert.ok(buildJob.some((l) => l.includes('scripts/release-build.sh')), 'the build job runs the release build script');
  assert.deepEqual(buildJob.filter((l) => /foundry/i.test(l) || tool.test(l)), [], 'the build job installs or calls Foundry');
  const buildScript = readFileSync(join(root, 'scripts/release-build.sh'), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l));
  assert.deepEqual(buildScript.filter((l) => tool.test(l)), [], 'scripts/release-build.sh');
  const offenders = [];
  for (const group of ['packages', 'apps']) {
    for (const dir of readdirSync(join(root, group))) {
      const manifest = readRepo(`${group}/${dir}/package.json`);
      if (manifest === undefined) continue;
      const scripts = JSON.parse(manifest).scripts ?? {};
      for (const name of ['prebuild', 'build', 'postbuild']) if (tool.test(scripts[name] ?? '')) offenders.push(`${group}/${dir} ${name}: ${scripts[name]}`);
    }
  }
  assert.deepEqual(offenders, [], 'a workspace build script that calls Foundry would fail the release build job');
});

test('without forge on PATH the release manifest differs only in tools.forge, and no gate reads the tools block', { skip: process.platform === 'win32' }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'ghostpay-no-forge-'));
  try {
    for (const dir of ['scripts', 'deployments', 'apps/web/deployments', 'out', 'stub']) mkdirSync(join(directory, dir), { recursive: true });
    const script = join(directory, 'scripts/gen-release-manifest.mjs');
    copyFileSync(join(root, 'scripts/gen-release-manifest.mjs'), script);
    writeFileSync(join(directory, 'package-lock.json'), '{}');
    writeFileSync(join(directory, 'out/web.tar.gz'), 'artifact');
    writeFileSync(join(directory, 'out/sbom.json'), '{}');
    writeFileSync(join(directory, 'stub/forge'), '#!/bin/sh\necho "forge Version: 1.8.5-stable"\n');
    chmodSync(join(directory, 'stub/forge'), 0o755);
    const base = (process.env.PATH ?? '').split(delimiter).filter((dir) => dir !== '' && !existsSync(join(dir, 'forge')));
    const generate = (path) => {
      const result = spawnSync(process.execPath, [script, '--out-dir', join(directory, 'out'), '--tarball', 'web.tar.gz', '--version', 'v0.0.0',
        '--commit', 'a'.repeat(40), '--source-date-epoch', '1', '--lockfile', join(directory, 'package-lock.json'), '--sbom', 'sbom.json'],
      { encoding: 'utf8', env: { ...process.env, PATH: path.join(delimiter) } });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const withForge = generate([join(directory, 'stub'), ...base]);
    const withoutForge = generate(base);
    assert.match(withForge.tools.forge, /^forge Version: 1\.8\.5/);
    assert.equal(withoutForge.tools.forge, 'not-installed');
    const { tools: toolsWith, ...restWith } = withForge;
    const { tools: toolsWithout, ...restWithout } = withoutForge;
    assert.deepEqual(restWithout, restWith, 'nothing outside the tools block depends on forge');
    assert.deepEqual({ ...toolsWithout, forge: undefined }, { ...toolsWith, forge: undefined }, 'no other tool entry depends on forge');
  } finally { rmSync(directory, { recursive: true, force: true }); }
  // The cross-build and release gates must not compare the tools block (it records the builder's machine).
  const code = (file) => readFileSync(join(root, file), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(code('scripts/repro-check.sh'), /\btools\b/);
  assert.doesNotMatch(code('scripts/verify-release.sh'), /\btools\b/);
});

test('checker: a third-party action in a signing job is reported with its line, in any permission form', () => {
  const foreign = `foundry-rs/foundry-toolchain@${SHA}`;
  const own = (perm) => wf(`  build:\n    permissions:\n${perm}    steps:\n${stepsOf(`actions/checkout@${SHA}`, foreign)}`);
  for (const [why, perm] of [
    ['id-token', '      id-token: write\n'],
    ['attestations', '      attestations: write\n'],
    ['both with comments', '      contents: read\n      id-token: write       # sigstore\n      attestations: write   # store\n'],
  ]) {
    const result = analyse('w.yml', withFiles({ 'w.yml': own(perm) }));
    assert.deepEqual(result.signing, ['build'], why);
    assert.deepEqual(result.violations, [`w.yml job build:${own(perm).split('\n').findIndex((l) => l.includes('foundry-rs')) + 1} ${foreign}`], why);
  }
  const flow = analyse('w.yml', withFiles({ 'w.yml': wf(`  build:\n    permissions: { contents: read, id-token: write }\n    steps:\n${stepsOf(foreign)}`) }));
  assert.equal(flow.violations.length, 1, 'flow-style permissions');
  const all = analyse('w.yml', withFiles({ 'w.yml': wf(`  build:\n    permissions: write-all\n    steps:\n${stepsOf(foreign)}`) }));
  assert.equal(all.violations.length, 1, 'write-all');
});

test('checker: permissions inherited from the workflow level count, and a job-level override removes them', () => {
  const header = 'permissions:\n  id-token: write\n  contents: read\n';
  const body = `  inherits:\n    steps:\n${stepsOf(`foundry-rs/x@${SHA}`)}  narrowed:\n    permissions:\n      contents: read\n    steps:\n${stepsOf(`foundry-rs/x@${SHA}`)}`;
  const result = analyse('w.yml', withFiles({ 'w.yml': wf(body, header) }));
  assert.deepEqual(result.signing, ['inherits']);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0], /job inherits/);
});

test('checker: a job without signing permissions is not constrained (the read-only verify job keeps its own tooling)', () => {
  const readOnly = analyse('w.yml', withFiles({ 'w.yml': wf(`  verify:\n    permissions:\n      contents: read\n    steps:\n${stepsOf(`foundry-rs/x@${SHA}`)}`) }));
  assert.deepEqual(readOnly, { signing: [], violations: [] });
  const none = analyse('w.yml', withFiles({ 'w.yml': wf(`  verify:\n    steps:\n${stepsOf(`foundry-rs/x@${SHA}`)}`) }));
  assert.deepEqual(none, { signing: [], violations: [] });
});

test('checker: look-alike owners, docker images, quoted values and trailing comments do not pass as first-party', () => {
  const cases = [`actions-evil/checkout@${SHA}`, `actionsx/checkout@${SHA}`, `my-actions/checkout@${SHA}`, `Evil/actions/checkout@${SHA}`,
    'docker://alpine:3', `actions/checkout/../../evil/repo@${SHA}`, 'actions/checkout', '*anchor', `owner/repo/.github/workflows/w.yml@${SHA}`];
  for (const ref of cases) {
    const result = analyse('w.yml', withFiles({ 'w.yml': wf(`  build:\n    permissions:\n      id-token: write\n    steps:\n${stepsOf(ref)}`) }));
    assert.equal(result.violations.length, 1, ref);
  }
  for (const spelled of [`"foundry-rs/x@${SHA}"`, `'foundry-rs/x@${SHA}'`, `foundry-rs/x@${SHA} # v1`]) {
    const result = analyse('w.yml', withFiles({ 'w.yml': wf(`  build:\n    permissions:\n      id-token: write\n    steps:\n${stepsOf(spelled)}`) }));
    assert.equal(result.violations.length, 1, spelled);
    assert.match(result.violations[0], /foundry-rs\/x@a{40}$/, spelled);
  }
  const ok = analyse('w.yml', withFiles({ 'w.yml': wf(`  build:\n    permissions:\n      id-token: write\n    steps:\n${stepsOf(`actions/checkout@${SHA}`, `actions/cache/restore@${SHA}`, `"actions/setup-node@${SHA}"`)}`) }));
  assert.deepEqual(ok, { signing: ['build'], violations: [] });
});

test('checker: comments and run-script text are ignored, but a hidden or flow-style uses fails closed', () => {
  const script = `  build:\n    permissions:\n      id-token: write\n    steps:\n      # - uses: foundry-rs/x@${SHA}\n      - run: |\n          echo "uses: foundry-rs/x@${SHA}"\n          cat <<EOF\n          uses: other/y@${SHA}\n          EOF\n      - uses: actions/checkout@${SHA}\n`;
  assert.deepEqual(analyse('w.yml', withFiles({ 'w.yml': wf(script) })), { signing: ['build'], violations: [] });
  const after = `${script}      - name: after the script\n        uses: foundry-rs/x@${SHA}\n`;
  assert.equal(analyse('w.yml', withFiles({ 'w.yml': wf(after) })).violations.length, 1, 'a step after a run block is still read');
  const flow = analyse('w.yml', withFiles({ 'w.yml': wf(`  build:\n    permissions:\n      id-token: write\n    steps: [{ uses: foundry-rs/x@${SHA} }]\n`) }));
  assert.equal(flow.violations.length, 1);
  assert.match(flow.violations[0], /cannot read/);
});

test('checker: a reusable workflow call in a signing job is checked like a step', () => {
  const call = (ref) => wf(`  attest:\n    uses: ${ref}\n    permissions:\n      id-token: write\n`);
  assert.equal(analyse('w.yml', withFiles({ 'w.yml': call(`owner/repo/.github/workflows/x.yml@${SHA}`) })).violations.length, 1);
  const local = analyse('w.yml', withFiles({ 'w.yml': call('./.github/workflows/x.yml'), '.github/workflows/x.yml': wf(`  j:\n    steps:\n${stepsOf(`foundry-rs/x@${SHA}`)}`) }));
  assert.equal(local.violations.length, 1, 'the called workflow is followed');
  assert.match(local.violations[0], /\.github\/workflows\/x\.yml via \.\/\.github\/workflows\/x\.yml/);
});

test('checker: a local composite action is followed, including a cycle, a missing target and the real setup-forge wrapper', () => {
  const caller = (ref) => wf(`  build:\n    permissions:\n      id-token: write\n    steps:\n${stepsOf(ref)}`);
  const action = (...uses) => `runs:\n  using: composite\n  steps:\n${stepsOf(...uses)}`;
  const files = {
    'a.yml': caller('./.github/actions/wrap'),
    '.github/actions/wrap/action.yml': action(`actions/cache@${SHA}`, './.github/actions/inner'),
    '.github/actions/inner/action.yaml': action(`foundry-rs/x@${SHA}`),
  };
  const nested = analyse('a.yml', withFiles(files));
  assert.equal(nested.violations.length, 1);
  assert.match(nested.violations[0], /inner\/action\.yaml via \.\/\.github\/actions\/inner/);
  const cycle = analyse('a.yml', withFiles({ 'a.yml': caller('./loop'), 'loop/action.yml': action('./loop') }));
  assert.deepEqual(cycle.violations, [], 'a self-referencing local action terminates');
  const missing = analyse('a.yml', withFiles({ 'a.yml': caller('./.github/actions/nowhere') }));
  assert.match(missing.violations[0], /not found/);
  const escape = analyse('a.yml', withFiles({ 'a.yml': caller('./../escape'), '../escape/action.yml': action(`actions/cache@${SHA}`) }));
  assert.equal(escape.violations.length, 1, 'a local path that leaves the checkout is not trusted even if it resolves');
  // The repository's own wrapper installs foundry-toolchain: using it from a signing job must be caught.
  const real = analyse('a.yml', (rel) => (rel === 'a.yml' ? caller('./.github/actions/setup-forge') : readRepo(rel)));
  assert.ok(real.violations.some((v) => v.includes('foundry-rs/foundry-toolchain@')), JSON.stringify(real.violations));
});
