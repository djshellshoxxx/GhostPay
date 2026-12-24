// SUPPLY-CHAIN-CI-07 (BL-02): a release job that can mint a sigstore identity or store an attestation runs build
// code with that identity, so every action it uses must be GitHub-owned (`actions/*`) or in this repository (`./`).
// The rule covers a job that declares `id-token: write` or `attestations: write`, inherits either from the workflow
// level, or asks for `write-all`; a local composite action or reusable workflow is followed, so a `./` wrapper
// cannot hide a third-party step. It deliberately covers `release.yml` only: the repository-wide first-party rule
// (E-CI-03) and the read-only `verify` job are separate decisions.
// No YAML dependency is declared, so workflow text is read by indentation (comments and block scalars removed). The
// reader is not a YAML parser and fails closed instead: a permissions key, value or layout it does not recognise counts
// as signing or throws, an alias, merge key or escaped key is reported (GitHub accepts anchors and aliases), and a job
// that mentions a signing scope or write-all with no readable permissions key throws. Not covered: the image of a local
// docker action, and what a followed `./` action downloads at run time.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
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
    const key = /^(\s*(?:-\s+)*)[^\s#:][^#]*?:\s+[|>](?:[0-9][+-]?|[+-][0-9]?)?\s*(?:#.*)?$/.exec(line);
    if (key) scalarIndent = key[1].length;
  });
  return out;
}

// Drops a trailing `# comment`: a `#` that starts the text or follows whitespace, outside a quoted scalar. A quote
// only opens a scalar where a node can start, so an apostrophe inside a plain scalar does not hide a comment.
function stripComment(text) {
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === '"') { if (c === '\\') i += 1; else if (c === '"') quote = ''; continue; }
    if (quote === "'") { if (c === "'") quote = ''; continue; }
    if ((c === '"' || c === "'") && (i === 0 || /[\s[{,]/.test(text[i - 1])) && /(?:^|[:\-[{,?])$/.test(text.slice(0, i).trimEnd())) quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i).trimEnd();
  }
  return text.trimEnd();
}

// The string a one-line scalar stands for, or null when it cannot be known without a YAML parser: an escape, alias,
// anchor, tag, expression, or a block or multi-line form.
function scalarOf(raw) {
  const text = raw.trim();
  const double = /^"([^"\\]*)"$/.exec(text);
  if (double) return double[1];
  const single = /^'((?:[^']|'')*)'$/.exec(text);
  if (single) return single[1].replaceAll("''", "'");
  return /^[A-Za-z0-9_./][A-Za-z0-9_./@:+~-]*$/.test(text) ? text : null;
}

// `key: value` on one line (a leading `- ` is allowed). key is null when it cannot be resolved; undefined when the
// line is not a one-line mapping entry.
function entryOf(text) {
  const m = /^\s*(?:-\s+)*("[^"]*"|'[^']*'|[^\s"'][^:]*?)\s*:(?:\s+(.*?))?\s*$/.exec(stripComment(text));
  return m ? { key: scalarOf(m[1]), value: m[2] ?? '' } : undefined;
}

// YAML this reader cannot follow. GitHub accepts anchors and aliases (they can repeat a whole job), and an escaped key
// can spell any word, so they are reported instead of skipped.
const ALIAS = /(?:^\s*(?:-\s+)*|:\s+|[[{,]\s*)\*[^\s,\]}]/;
const MERGE_KEY = /^\s*(?:-\s+)*["']?<<["']?\s*:/;
const ESCAPED_KEY = /"(?:[^"\\]|\\.)*\\(?:[^"\\]|\\.)*"\s*:(?:\s|$)/;
function hiddenSyntax(lines) {
  const found = [];
  for (const line of lines) {
    const text = stripComment(line.text);
    if (ALIAS.test(text) || MERGE_KEY.test(text)) found.push({ no: line.no, why: 'a YAML alias or merge key' });
    else if (ESCAPED_KEY.test(text)) found.push({ no: line.no, why: 'a quoted key with an escape' });
  }
  return found;
}

function jobsOf(lines) {
  const at = lines.findIndex((l) => /^jobs:\s*(?:#.*)?$/.test(l.text));
  assert.ok(at >= 0, 'workflow has no top-level jobs: key');
  const jobs = Object.create(null);
  let current;
  let jobIndent;
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.text.trim() === '') continue;
    const indent = indentOf(line.text);
    if (indent === 0) { end = i; break; }
    jobIndent ??= indent;
    if (indent < jobIndent) throw new Error(`line ${line.no}: indented less than the job ids above it`);
    if (indent > jobIndent) { jobs[current].push(line); continue; }
    const id = /^("[^"\\]+"|'[^']+'|[A-Za-z0-9_-]+)\s*:$/.exec(stripComment(line.text).trim())?.[1];
    if (id === undefined) throw new Error(`line ${line.no}: cannot read this job header (expected \`id:\` alone on its line)`);
    current = scalarOf(id);
    if (current in jobs) throw new Error(`line ${line.no}: job ${current} is declared twice`);
    jobs[current] = [];
  }
  // Top-level keys may sit after the jobs block too, so the workflow-level lines are everything outside it.
  return { header: [...lines.slice(0, at), ...lines.slice(end)], jobs };
}

const SIGNING_SCOPES = ['id-token', 'attestations'];
const PERMISSIONS_KEY = /^\s*["']?permissions["']?\s*:/;

// Whether one `scope: access` entry can grant a signing identity. A scope or access that cannot be read counts as granting it.
const entryGrantsSigning = (entry) => entry === undefined || entry.key === null
  || (SIGNING_SCOPES.includes(entry.key) && !['none', 'read'].includes(scalarOf(entry.value)));

// undefined: no permissions key at this level. Otherwise whether the declaration can grant a signing identity. Fail
// closed: `write-all`, a signing scope that is not `none` or `read`, and anything this reader does not recognise (an
// unknown word, an unreadable key or value, a flow mapping over several lines, an empty block) all count as granting one.
function signsIn(lines, indent) {
  const keys = lines.map((line, at) => ({ line, at })).filter(({ line }) => indentOf(line.text) === indent && PERMISSIONS_KEY.test(line.text));
  if (keys.length === 0) return undefined;
  if (keys.length > 1) throw new Error(`line ${keys[1].line.no}: more than one permissions key at the same level`);
  const head = stripComment(keys[0].line.text.replace(PERMISSIONS_KEY, '')).trim();
  if (head.startsWith('{')) {
    if (!head.endsWith('}')) return true;
    const inner = head.slice(1, -1).trim();
    return inner !== '' && inner.split(',').some((pair) => entryGrantsSigning(entryOf(pair)));
  }
  if (head !== '') return scalarOf(head) !== 'read-all';
  let entryIndent;
  let seen = false;
  for (const line of lines.slice(keys[0].at + 1)) {
    if (line.text.trim() === '') continue;
    const here = indentOf(line.text);
    if (here <= indent) break;
    entryIndent ??= here;
    seen = true;
    if (here !== entryIndent || entryGrantsSigning(entryOf(line.text))) return true;
  }
  return !seen;
}

// Backstop for a job (or the workflow level) with no permissions key this reader found: it must not mention a signing
// scope or write-all anywhere else, whatever the quoting, or the key is there in a form the reader missed.
const SIGNING_WORDS = /id-token|attestations|write-all/;
const NONE_SCOPE = /^\s*["']?(?:id-token|attestations)["']?\s*:\s*["']?none["']?\s*$/;
function assertNoSigningMention(lines, where) {
  const text = lines.map((line) => ({ no: line.no, text: stripComment(line.text) }));
  const hit = text.find((line) => SIGNING_WORDS.test(line.text) && !NONE_SCOPE.test(line.text));
  if (hit) throw new Error(`${where} line ${hit.no} mentions a signing permission (\`${hit.text.trim()}\`) but no permissions key this check can read was found`);
}

// Every `uses` key, including ones that do not have the plain `uses: value` shape (flow style, quoted key): a value
// of undefined is reported as unreadable instead of being skipped.
const USES_KEY = /(?<![A-Za-z0-9_-])["']?uses["']?\s*:/;
const USES_ENTRY = /^\s*(?:-\s+)*["']?uses["']?\s*:(?:\s+(.*?))?\s*$/;
function usesIn(lines) {
  const found = [];
  for (const line of lines) {
    const text = stripComment(line.text);
    if (!USES_KEY.test(text)) continue;
    const m = USES_ENTRY.exec(text);
    found.push({ no: line.no, value: m ? scalarOf(m[1] ?? '') ?? undefined : undefined, text: line.text.trim() });
  }
  return found;
}

const GITHUB_OWNED = /^actions\/[A-Za-z0-9_.-]+(?:\/(?!.*\.\.)[A-Za-z0-9_./-]+)?@[A-Za-z0-9_./-]+$/;
const IN_REPO = /^\.\/(?!.*\.\.)[A-Za-z0-9_./-]*$/;

const hiddenViolations = (hidden, where) => hidden.map((h) => `${where}:${h.no} uses ${h.why}, which this check cannot follow`);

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
  const inner = codeLines(readText(file));
  const hidden = hiddenSyntax(inner);
  const reported = new Set(hidden.map((h) => h.no));
  return [...hiddenViolations(hidden, `${file} (via ${ref})`),
    ...usesIn(inner).filter((u) => !reported.has(u.no)).flatMap((u) => refViolations(u, `${file} via ${ref}`, readText, seen))];
}

// { signing: ids of jobs that can mint an identity or attestation, violations: third-party or unreadable uses }.
// Reading problems that make a job's permissions unknowable throw instead of returning a clean result.
function analyse(workflowRel, readText = readRepo) {
  const lines = codeLines(readText(workflowRel));
  const hidden = hiddenSyntax(lines);
  const reported = new Set(hidden.map((h) => h.no));
  const violations = hiddenViolations(hidden, workflowRel);
  const { header, jobs } = jobsOf(lines);
  const inherited = signsIn(header, 0);
  if (inherited === undefined) assertNoSigningMention(header, `${workflowRel} workflow level`);
  const signing = [];
  for (const [id, jobLines] of Object.entries(jobs)) {
    if (jobLines.length === 0) continue;
    const own = signsIn(jobLines, Math.min(...jobLines.map((l) => indentOf(l.text))));
    if (!(own ?? inherited ?? false)) {
      if (own === undefined) assertNoSigningMention(jobLines, `${workflowRel} job ${id}`);
      continue;
    }
    signing.push(id);
    const seen = new Set();
    for (const use of usesIn(jobLines)) if (!reported.has(use.no)) violations.push(...refViolations(use, `${workflowRel} job ${id}`, readText, seen));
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

// Foundry tools by name. `SHELL_TOOL` reads command text (workflow `run:`, shell scripts, package.json scripts);
// `CODE_TOOL` reads JavaScript/TypeScript, where a tool is only ever started from a string literal.
const SHELL_TOOL = /(?:^|[\s;&|(`'"])(?:forge|anvil|cast|chisel|solc)(?=$|[\s;&|)`'"])/m;
const CODE_TOOL = /['"`](?:[^'"`\s]*\/)?(?:forge|anvil|cast|chisel|solc)(?=['"`\s])/;
// gen-release-manifest.mjs is the one build-path file that names forge: it records `forge --version`, or
// `not-installed`. The next test runs it with and without forge to show that is all it does with the tool.
const RECORDS_TOOL_VERSIONS = 'scripts/gen-release-manifest.mjs';
// The release verifiers name anvil in a message about its public development key; that is prose, not a command.
const KNOWN_PROSE = 'contains public anvil development private key';
const SOURCE_REF = /[A-Za-z0-9_@./-]+\.(?:sh|mjs|cjs|js|mts|cts|ts)\b/g;

const stripSourceComments = (rel, text) => (rel.endsWith('.sh')
  ? text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
  : text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1'));

// A repository file named by a path-like token in text read from `dir`: `$here/x.mjs` and `scripts/x.mjs` resolve
// by trying the token with leading segments dropped, relative to that directory and to the repository root.
function referencedFile(token, dir) {
  const parts = token.split('/').filter((part) => part !== '' && part !== '.');
  for (let drop = 0; drop < parts.length; drop += 1) {
    for (const base of [dir, root]) {
      const rel = relative(root, resolve(base, ...parts.slice(drop)));
      if (rel.startsWith('..') || /(?:^|\/)(?:node_modules|dist|\.git)\//.test(rel)) continue;
      if (readRepo(rel) !== undefined) return rel;
    }
  }
  return undefined;
}

// What the release `build` job can execute: its own steps, scripts/release-build.sh, the root scripts it runs, every
// workspace prebuild/build/postbuild script, and (following path-like references, `import`s included) every script
// those start, plus the vite config of a workspace that builds with vite. Static: it reads text, it does not run it.
function buildPath() {
  const buildJob = jobsOf(codeLines(readFileSync(join(root, RELEASE), 'utf8'), true)).jobs.build.map((l) => l.text).join('\n');
  const rootScripts = JSON.parse(readRepo('package.json')).scripts ?? {};
  const entries = [{ label: `${RELEASE} job build`, text: buildJob, dir: root }];
  for (const name of ['build', 'build:libs']) entries.push({ label: `package.json script ${name}`, text: rootScripts[name] ?? '', dir: root });
  const pending = ['scripts/release-build.sh'];
  for (const group of ['packages', 'apps']) {
    for (const dir of readdirSync(join(root, group)).sort()) {
      const manifest = readRepo(`${group}/${dir}/package.json`);
      if (manifest === undefined) continue;
      const scripts = JSON.parse(manifest).scripts ?? {};
      for (const name of ['prebuild', 'build', 'postbuild']) {
        if (scripts[name] === undefined) continue;
        entries.push({ label: `${group}/${dir} ${name}`, text: scripts[name], dir: join(root, group, dir) });
        if (/\bvite\b/.test(scripts[name])) pending.push(...['ts', 'mts', 'js', 'mjs'].map((ext) => `${group}/${dir}/vite.config.${ext}`).filter((rel) => readRepo(rel) !== undefined));
      }
    }
  }
  const files = new Map();
  const queue = [...pending];
  for (const entry of entries) for (const token of entry.text.match(SOURCE_REF) ?? []) { const rel = referencedFile(token, entry.dir); if (rel !== undefined) queue.push(rel); }
  while (queue.length > 0) {
    const rel = queue.pop();
    if (files.has(rel)) continue;
    const text = readRepo(rel);
    files.set(rel, text);
    for (const token of stripSourceComments(rel, text).match(SOURCE_REF) ?? []) { const found = referencedFile(token, join(root, dirname(rel))); if (found !== undefined) queue.push(found); }
  }
  return { entries, files };
}

test('the release build path needs no Foundry: nothing it runs, directly or through the files it starts, calls it', () => {
  const { entries, files } = buildPath();
  const buildJob = entries[0].text.split('\n');
  assert.ok(buildJob.some((l) => l.includes('scripts/release-build.sh')), 'the build job runs the release build script');
  assert.deepEqual(buildJob.filter((l) => /foundry/i.test(l) && !/^\s*#/.test(l)), [], 'the build job installs or calls Foundry');
  // Guard the scan itself: if the reference reader stopped following the build path, an empty result would look clean.
  for (const rel of ['scripts/release-build.sh', 'scripts/lib-common.sh', 'scripts/build-workspaces.mjs', 'scripts/check-chain-matrix.mjs',
    RECORDS_TOOL_VERSIONS, 'scripts/normalize-sbom.mjs', 'apps/web/vite.config.ts', 'apps/web/scripts/scan-bundle.mjs', 'packages/cli/stamp-build.mjs']) {
    assert.ok(files.has(rel), `the build-path scan must reach ${rel}; it reached ${[...files.keys()].join(', ')}`);
  }
  const offenders = entries.filter(({ text }) => SHELL_TOOL.test(text)).map(({ label, text }) => `${label}: ${text}`);
  for (const [rel, text] of files) {
    if (rel === RECORDS_TOOL_VERSIONS) continue;
    if ((rel.endsWith('.sh') ? SHELL_TOOL : CODE_TOOL).test(stripSourceComments(rel, text).replaceAll(KNOWN_PROSE, ''))) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], 'something the release build runs calls a Foundry tool, which the attesting job no longer installs');
});

// That the gates ignore the tools block is shown by running them, not by searching their text: see the tests named
// "tools block" in release-verify.test.mjs and release-repro-check.test.mjs.
test('without forge on PATH the release manifest differs only in tools.forge', { skip: process.platform === 'win32' }, () => {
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

// The checker reads text by indentation, so every YAML spelling that changes how a key or value looks has to be
// understood or has to fail loudly (never pass). The `equivalent` spellings below parse to the same data as their plain
// form under PyYAML 6.0.3 (cross-checked once while writing the test; no YAML parser is a declared dependency here, and
// whether GitHub accepts each one is not verified). The `refused` ones are not understood and are refused on purpose.
const FOREIGN = `foundry-rs/x@${SHA}`;
const foreignStep = `      - uses: ${FOREIGN}\n`;
const jobWith = (permissionLines) => `  build:\n${permissionLines}    steps:\n${foreignStep}`;
const expectSigning = (text, why) => {
  const result = analyse('w.yml', withFiles({ 'w.yml': text }));
  assert.deepEqual(result.signing, ['build'], `${why}: build must be a signing job`);
  assert.equal(result.violations.length, 1, `${why}: the third-party step must be reported`);
  assert.match(result.violations[0], /foundry-rs\/x@a{40}$/, why);
};

test('checker: equivalent spellings of a signing permission are all recognised', () => {
  const spellings = [
    ['comment after the permissions key', '    permissions: # sigstore\n      id-token: write\n'],
    ['comment after the permissions key, attestations', '    permissions: # store\n      contents: read\n      attestations: write\n'],
    ['double-quoted value', '    permissions:\n      id-token: "write"\n'],
    ['single-quoted value', "    permissions:\n      id-token: 'write'\n"],
    ['double-quoted key', '    permissions:\n      "id-token": write\n'],
    ['single-quoted key and value', "    permissions:\n      'attestations': 'write'\n"],
    ['quoted permissions key', '    "permissions":\n      id-token: write\n'],
    ['quoted write-all', '    permissions: "write-all"\n'],
    ['write-all with a comment', '    permissions: write-all # everything\n'],
    ['flow style with quoted key and value', '    permissions: { "id-token": "write" }\n'],
    ['flow style with a trailing comment', '    permissions: { id-token: write } # sigstore\n'],
    ['flow style continued on the next line', '    permissions: { contents: read,\n      id-token: write }\n'],
  ];
  for (const [why, permissionLines] of spellings) expectSigning(wf(jobWith(permissionLines)), why);
});

test('checker: a permission this reader does not recognise counts as a signing permission', () => {
  const refused = [
    ['a value that is not a known permission word', '    permissions: everything\n'],
    ['id-token set from an expression', '    permissions:\n      id-token: ${{ vars.sign }}\n'],
    ['id-token with a YAML tag', '    permissions:\n      id-token: !!str write\n'],
    ['id-token with an anchor', '    permissions:\n      id-token: &w write\n'],
    ['id-token without a value', '    permissions:\n      id-token:\n'],
    ['a permissions key with nothing under it', '    permissions:\n'],
    ['an entry that is not a one-line mapping entry', '    permissions:\n      - id-token\n'],
    ['entries at two indentations', '    permissions:\n      contents: read\n        id-token: write\n'],
  ];
  for (const [why, permissionLines] of refused) expectSigning(wf(jobWith(permissionLines)), why);
});

test('checker: equivalent job layouts and workflow-level placements still reach a signing job', () => {
  const permission = '    permissions:\n      id-token: write\n';
  const layouts = [
    ['double-quoted job id', wf(`  "build":\n${permission}    steps:\n${foreignStep}`)],
    ['single-quoted job id', wf(`  'build':\n${permission}    steps:\n${foreignStep}`)],
    ['comment after the job id', wf(`  build: # attest\n${permission}    steps:\n${foreignStep}`)],
    ['comment after the jobs key', wf(jobWith(permission)).replace('jobs:', 'jobs: # all jobs')],
    ['four-space job indentation', wf(`    build:\n      permissions:\n        id-token: write\n      steps:\n        - uses: ${FOREIGN}\n`)],
    ['workflow permissions written after the jobs block', `${wf(`  build:\n    steps:\n${foreignStep}`, '')}permissions:\n  id-token: write\n`],
    ['quoted workflow permissions written after the jobs block', `${wf(`  build:\n    steps:\n${foreignStep}`, '')}"permissions": write-all\n`],
    ['workflow permissions with a comment after the key', wf(`  build:\n    steps:\n${foreignStep}`, 'permissions: # all jobs\n  id-token: write\n')],
    ['double-quoted uses key', wf(`  build:\n${permission}    steps:\n      - "uses": ${FOREIGN}\n`)],
    ['single-quoted uses key', wf(`  build:\n${permission}    steps:\n      - 'uses': ${FOREIGN}\n`)],
    ['uses key with a space before the colon', wf(`  build:\n${permission}    steps:\n      - uses : ${FOREIGN}\n`)],
    ['uses key after another key in the step', wf(`  build:\n${permission}    steps:\n      - name: x\n        "uses": ${FOREIGN}\n`)],
  ];
  for (const [why, text] of layouts) expectSigning(text, why);
});

test('checker: permission spellings that grant no signing identity are not treated as signing', () => {
  const quiet = [
    ['id-token none', '    permissions:\n      id-token: none\n      contents: read\n'],
    ['quoted id-token none', '    permissions:\n      "id-token": "none"\n'],
    ['read-all', '    permissions: read-all\n'],
    ['quoted read-all with a comment', '    permissions: "read-all" # least privilege\n'],
    ['empty flow mapping', '    permissions: {}\n'],
    ['flow mapping without signing scopes', '    permissions: { contents: read, pull-requests: write }\n'],
    ['comment after the key without signing scopes', '    permissions: # read only\n      contents: read\n'],
    ['signing words only inside a comment', '    permissions:\n      contents: read   # id-token: write is not granted here\n'],
  ];
  for (const [why, permissionLines] of quiet) {
    assert.deepEqual(analyse('w.yml', withFiles({ 'w.yml': wf(jobWith(permissionLines)) })), { signing: [], violations: [] }, why);
  }
  const header = analyse('w.yml', withFiles({ 'w.yml': wf(jobWith(''), 'permissions: # none\n  id-token: none\n  contents: read\n') }));
  assert.deepEqual(header, { signing: [], violations: [] }, 'workflow-level id-token none');
});

test('checker: an alias, merge key or escaped key is reported, never skipped', () => {
  const permission = '    permissions:\n      id-token: write\n';
  const reported = [
    ['an alias step standing for a third-party step defined in another job',
      `  verify:\n    steps:\n      - &s\n        uses: ${FOREIGN}\n  build:\n${permission}    steps:\n      - *s\n`, /:\d+ uses a YAML alias/],
    ['a merge key', `  build:\n    <<: *defaults\n    steps:\n      - uses: actions/checkout@${SHA}\n`, /uses a YAML alias or merge key/],
    ['an alias as the permissions value', `  build:\n    permissions: *p\n    steps:\n      - uses: actions/checkout@${SHA}\n`, /uses a YAML alias/],
    ['a uses key spelled with an escape', `  build:\n${permission}    steps:\n      - "u\\x73es": ${FOREIGN}\n`, /uses a quoted key with an escape/],
    ['an id-token scope spelled with an escape', `  build:\n    permissions:\n      "id\\x2dtoken": write\n    steps:\n${foreignStep}`, /uses a quoted key with an escape/],
  ];
  for (const [why, body, pattern] of reported) {
    const result = analyse('w.yml', withFiles({ 'w.yml': wf(body) }));
    assert.ok(result.violations.some((v) => pattern.test(v)), `${why}: ${JSON.stringify(result)}`);
  }
  const header = analyse('w.yml', withFiles({ 'w.yml': wf(jobWith(permission), 'permissions: *p\n') }));
  assert.ok(header.violations.some((v) => /alias/.test(v)), 'alias at workflow level');
  assert.ok(header.signing.includes('build'), 'an alias used as the permissions value is not read as read-only');
  // An alias on the uses line itself is one violation, not two.
  assert.equal(analyse('w.yml', withFiles({ 'w.yml': wf(`  build:\n${permission}    steps:\n      - uses: *a\n`) })).violations.length, 1);
});

test('checker: a layout the reader cannot take apart throws instead of returning a clean result', () => {
  const permission = '    permissions:\n      id-token: write\n';
  const cases = [
    ['a flow-style job', `  build: { permissions: { id-token: write }, steps: [] }\n`, /job header/],
    ['an alias standing for a whole job', `  base: &b\n    steps:\n      - uses: ${FOREIGN}\n  build: *b\n`, /job header/],
    ['a quoted job id with an escape', `  "bu\\x69ld":\n${permission}    steps:\n${foreignStep}`, /job header/],
    ['a job declared twice', `  build:\n    steps: []\n  build:\n${permission}    steps:\n${foreignStep}`, /declared twice/],
    ['a line indented less than the job ids', `    build:\n      steps: []\n  other:\n    steps: []\n`, /indented less/],
    ['a permissions key spelled with an escape', `  build:\n    "permi\\x73sions":\n      id-token: write\n    steps:\n${foreignStep}`, /signing permission/],
    ['an explicit-key permissions entry', `  build:\n    ? permissions\n    : id-token: write\n    steps:\n${foreignStep}`, /signing permission/],
    ['a signing scope in a job whose permissions key is not found', `  build:\n    steps: []\n    env: { x: id-token }\n`, /signing permission/],
    ['two permissions keys in one job', `  build:\n    permissions:\n      contents: read\n    permissions:\n      id-token: write\n    steps:\n${foreignStep}`, /more than one permissions key/],
  ];
  for (const [why, body, pattern] of cases) {
    assert.throws(() => analyse('w.yml', withFiles({ 'w.yml': wf(body) })), pattern, why);
  }
  assert.throws(() => analyse('w.yml', withFiles({ 'w.yml': `name: t\non: push\n` })), /jobs/, 'no jobs key');
  assert.throws(() => analyse('w.yml', withFiles({ 'w.yml': wf(jobWith(''), 'env:\n  K: write-all\n') })), /signing permission/, 'workflow level with no readable permissions key');
});

test('checker: an alias or escaped key inside a followed local action is reported as a violation', () => {
  const caller = wf('  build:\n    permissions:\n      id-token: write\n    steps:\n      - uses: ./.github/actions/wrap\n');
  const aliased = `runs:\n  using: composite\n  steps:\n    - &s\n      uses: actions/cache@${SHA}\n    - *s\n`;
  const result = analyse('a.yml', withFiles({ 'a.yml': caller, '.github/actions/wrap/action.yml': aliased }));
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0], /wrap\/action\.yml.*alias/);
  const escaped = `runs:\n  using: composite\n  steps:\n    - "u\\x73es": ${FOREIGN}\n`;
  const second = analyse('a.yml', withFiles({ 'a.yml': caller, '.github/actions/wrap/action.yml': escaped }));
  assert.equal(second.violations.length, 1);
  assert.match(second.violations[0], /escape/);
});
