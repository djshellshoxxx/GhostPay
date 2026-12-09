// P12 selective-disclosure dormancy guard (M3 P0 containment, ledger P12F-005).
// Fails if any tracked source outside packages/selective-disclosure imports it (bare specifier, or a relative
// path into any packages/selective-disclosure directory, including another checkout), if a manifest depends on
// it, if the web vite config aliases it, or if a built apps/web/dist contains its domain strings.
// Explicit exemption: QA_EXEMPT_PREFIXES (mission QA harnesses that never ship). Not detected: computed or
// template-literal specifiers and triple-slash references. Root override: P12F_DORMANCY_ROOT.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const PKG = '@ghostpay/selective-disclosure';
const PKG_DIR = 'packages/selective-disclosure';
const SELF = 'scripts/tests/p12-dormancy.test.mjs';
// P12 final QA harnesses exercise the dormant package from a review worktree; they are not built into any app.
const QA_EXEMPT_PREFIXES = ['scripts/p12-final/'];
const PKG_PATH_RE = /(?:^|\/)packages\/selective-disclosure(?:\/|$)/;
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const ROOT = resolve(process.env.P12F_DORMANCY_ROOT ?? fileURLToPath(new URL('../..', import.meta.url)));

const SPEC_RES = [
  /\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimport\.meta\.resolve\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

export function isOffendingSpecifier(spec, fileRel, root) {
  if (spec === PKG || spec.startsWith(PKG + '/')) return true;
  if (spec.startsWith('.')) {
    const target = relative(root, resolve(root, dirname(fileRel), spec)).split(sep).join('/');
    return PKG_PATH_RE.test(target);
  }
  return false;
}

/** Scan [{path, text}] (repo-relative, posix) and return offenders. */
export function scanSources(files, root) {
  const out = [];
  for (const { path, text } of files) {
    if (path === SELF || path.startsWith(PKG_DIR + '/')) continue;
    if (QA_EXEMPT_PREFIXES.some((pre) => path.startsWith(pre))) continue;
    if (!/^(apps|packages|scripts)\//.test(path) || !SOURCE_EXT.test(path)) continue;
    for (const re of SPEC_RES) {
      for (const m of text.matchAll(re)) {
        if (isOffendingSpecifier(m[1], path, root)) out.push(`${path}: ${m[0]}`);
      }
    }
  }
  return out;
}

/** package.json texts -> offenders (dependency fields naming the package). */
export function scanManifests(manifests) {
  const out = [];
  for (const { path, text } of manifests) {
    if (path === `${PKG_DIR}/package.json`) continue;
    let json;
    try { json = JSON.parse(text); } catch { out.push(`${path}: unparseable`); continue; }
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      if (json[field] && Object.hasOwn(json[field], PKG)) out.push(`${path}: ${field}`);
    }
  }
  return out;
}

export function scanViteAlias(text) {
  return /selective-disclosure/.test(text) ? ['vite config references selective-disclosure'] : [];
}

function trackedFiles(root) {
  const out = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  return out.split('\0').filter(Boolean).filter((p) => existsSync(join(root, p)));
}
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const tracked = trackedFiles(ROOT);

test('dormancy: no source outside packages/selective-disclosure imports or reaches into it', () => {
  const files = tracked.filter((p) => /^(apps|packages|scripts)\//.test(p) && SOURCE_EXT.test(p) && p !== SELF && !p.startsWith(PKG_DIR + '/'))
    .map((path) => ({ path, text: read(path) }));
  assert.ok(files.length > 100, `scanner saw only ${files.length} files; file list looks wrong (root ${ROOT})`);
  assert.deepEqual(scanSources(files, ROOT), []);
});

test('dormancy: no other workspace manifest depends on @ghostpay/selective-disclosure', () => {
  const manifests = tracked.filter((p) => p.endsWith('package.json')).map((path) => ({ path, text: read(path) }));
  assert.ok(manifests.some((m) => m.path === 'apps/web/package.json'));
  assert.ok(manifests.some((m) => m.path === 'packages/cli/package.json'));
  assert.deepEqual(scanManifests(manifests), []);
});

test('dormancy: apps/web vite config does not alias selective-disclosure', () => {
  const configs = tracked.filter((p) => /^apps\/web\/vite[^/]*\.config\.[cm]?[jt]s$|^apps\/web\/vite\.config\.[cm]?[jt]s$/.test(p));
  assert.ok(configs.includes('apps/web/vite.config.ts'), 'apps/web/vite.config.ts not tracked');
  for (const c of configs) assert.deepEqual(scanViteAlias(read(c)), [], c);
});

test('dormancy self-test: scanner flags synthetic offenders and ignores clean/exempt input', () => {
  const root = '/r';
  const bad = [
    { path: 'apps/web/src/a.ts', text: `import { x } from '${PKG}';` },
    { path: 'apps/web/src/b.ts', text: `import { x } from '${PKG}/receipt';` },
    { path: 'packages/cli/src/c.ts', text: `const m = await import('${PKG}');` },
    { path: 'packages/cli/src/d.cjs', text: `const m = require('${PKG}/x');` },
    { path: 'packages/foo/src/e.ts', text: `import x from '../../selective-disclosure/src/index.js';` },
    { path: 'scripts/f.mjs', text: `import '../packages/selective-disclosure/dist/index.js';` },
    { path: 'scripts/g.mjs', text: `export * from '../packages/selective-disclosure/src/x.js'` },
    { path: 'scripts/h.mjs', text: `import '../.wt/831/packages/selective-disclosure/dist/index.js';` },
  ];
  assert.equal(scanSources(bad, root).length, bad.length);
  const clean = [
    { path: 'apps/web/src/ok.ts', text: `import { y } from '@ghostpay/ux-vault'; const s = '${PKG}';` },
    { path: 'packages/selective-disclosure/src/self.ts', text: `import '${PKG}';` },
    { path: 'packages/selective-disclosure/bench/b.mjs', text: `import '../src/index.js';` },
    { path: SELF, text: `import '${PKG}';` },
    { path: 'packages/foo/src/h.ts', text: `import '../../selective-disclosure-other/x.js';` },
    { path: 'packages/foo/src/i.ts', text: `import '../../other/packages/selective-disclosure-x/y.js';` },
    { path: 'scripts/p12-final/browser/e.mjs', text: `import '../../../.wt/831/packages/selective-disclosure/dist/index.js';` },
  ];
  assert.deepEqual(scanSources(clean, root), []);
  const m = (field) => [{ path: 'apps/web/package.json', text: JSON.stringify({ [field]: { [PKG]: '*' } }) }];
  for (const f of ['dependencies', 'devDependencies', 'peerDependencies']) assert.equal(scanManifests(m(f)).length, 1, f);
  assert.deepEqual(scanManifests([{ path: `${PKG_DIR}/package.json`, text: JSON.stringify({ dependencies: { [PKG]: '*' } }) }]), []);
  assert.equal(scanViteAlias(`alias: { '${PKG}': 'x' }`).length, 1);
});

function* walk(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* walk(p); else yield p;
  }
}
const distDir = join(ROOT, 'apps/web/dist');
test('dormancy: apps/web/dist emits no ghostpay.sd. statement ids', { skip: existsSync(distDir) ? false : `apps/web/dist absent under ${ROOT}; build not performed, check NOT run` }, () => {
  const hits = [];
  for (const f of walk(distDir)) if (readFileSync(f).includes('ghostpay.sd.')) hits.push(relative(distDir, f));
  assert.deepEqual(hits, []);
});
