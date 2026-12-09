// P12 selective-disclosure dormancy guard (M3 P0 containment, ledger P12F-005).
// Fails if any tracked source file anywhere in the repo outside packages/selective-disclosure references it
// (bare specifier, or a relative/root path into any packages/selective-disclosure directory, including another
// checkout) through import/export/require/import()/import.meta.resolve, a literal template import(), new URL(...,
// import.meta.url), import.meta.glob, an HTML <script src> or a triple-slash reference; if a manifest depends on or
// bundles it; if the web vite config aliases it; or if a built apps/web/dist contains its statement ids.
// Explicit file-level exemptions: QA_EXEMPT_FILES (mission QA harnesses that are never built into an app).
// Not detected: specifiers computed at runtime (string concatenation, interpolated templates, env-derived paths)
// and tsconfig `paths` aliases. The dist test skips when apps/web/dist is absent (rest-0 CI job builds packages
// only); apps/web/e2e/p12f-dormancy-bundle.spec.ts repeats the bundle check in the e2e job, which builds the
// app. Root override: P12F_DORMANCY_ROOT.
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
// Keep this list file-level: a directory prefix could later hold shipped code.
const QA_EXEMPT_FILES = new Set([
  'scripts/p12-final/browser/sd-harness-entry.mjs',
  'scripts/p12-final/fuzz/c5-sd-envelope.mjs',
]);
const PKG_PATH_RE = /(?:^|\/)packages\/selective-disclosure(?:\/|$)/;
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|vue|svelte|html?)$/;
const ROOT = resolve(process.env.P12F_DORMANCY_ROOT ?? fileURLToPath(new URL('../..', import.meta.url)));

const SPEC_RES = [
  /\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimport\.meta\.resolve\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimport\s*\(\s*`([^`$]+)`\s*\)/g,
  /\brequire\s*\(\s*`([^`$]+)`\s*\)/g,
  /\bnew\s+URL\s*\(\s*['"`]([^'"`$]+)['"`]\s*,\s*import\.meta\.url/g,
  /<script\b[^>]*\bsrc\s*=\s*['"]([^'"]+)['"]/gi,
  /\/\/\/\s*<reference\s+(?:path|types)\s*=\s*['"]([^'"]+)['"]/g,
];
// import.meta.glob / globEager take one pattern or an array of patterns; each literal is checked.
const GLOB_RE = /\bimport\.meta\.glob(?:Eager)?\s*(?:<[^>]*>)?\s*\(\s*(\[[^\]]*\]|['"`][^'"`]+['"`])/g;
const QUOTED_RE = /['"`]([^'"`]+)['"`]/g;

export function isOffendingSpecifier(spec, fileRel, root) {
  if (spec.startsWith('!')) spec = spec.slice(1);
  if (spec === PKG || spec.startsWith(PKG + '/')) return true;
  if (spec.startsWith('/')) return PKG_PATH_RE.test(spec);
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
    if (QA_EXEMPT_FILES.has(path) || !SOURCE_EXT.test(path)) continue;
    for (const re of SPEC_RES) {
      for (const m of text.matchAll(re)) {
        if (isOffendingSpecifier(m[1], path, root)) out.push(`${path}: ${m[0]}`);
      }
    }
    for (const g of text.matchAll(GLOB_RE)) {
      for (const q of g[1].matchAll(QUOTED_RE)) {
        if (isOffendingSpecifier(q[1], path, root)) out.push(`${path}: import.meta.glob ${q[0]}`);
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
    for (const field of ['bundleDependencies', 'bundledDependencies']) {
      if (Array.isArray(json[field]) && json[field].includes(PKG)) out.push(`${path}: ${field}`);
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
  const files = tracked.filter((p) => SOURCE_EXT.test(p) && p !== SELF && !p.startsWith(PKG_DIR + '/'))
    .map((path) => ({ path, text: read(path) }));
  assert.ok(files.length > 100, `scanner saw only ${files.length} files; file list looks wrong (root ${ROOT})`);
  for (const dir of ['apps/', 'packages/', 'scripts/', 'examples/']) {
    assert.ok(files.some((f) => f.path.startsWith(dir)), `no tracked source under ${dir}; file list looks wrong`);
  }
  // Exemptions must name files this tree tracks (skipped when scanning another tree via P12F_DORMANCY_ROOT).
  if (!process.env.P12F_DORMANCY_ROOT) {
    for (const f of QA_EXEMPT_FILES) assert.ok(tracked.includes(f), `stale exemption ${f}: not tracked`);
  }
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
    { path: 'examples/x/a.mjs', text: `import { x } from '${PKG}';` },
    { path: 'integrations/y/b.ts', text: `export { x } from '${PKG}/receipt';` },
    { path: 'tools/z.cjs', text: `require(\`${PKG}\`);` },
    { path: 'apps/web/src/t.ts', text: `const m = await import(\`${PKG}/x\`);` },
    { path: 'apps/web/src/w.ts', text: `new Worker(new URL('../../../packages/selective-disclosure/dist/w.js', import.meta.url));` },
    { path: 'apps/web/src/g1.ts', text: `import.meta.glob('../../../packages/selective-disclosure/src/*.ts');` },
    { path: 'apps/web/src/g2.ts', text: `import.meta.glob<string>(['./ok/*.ts', '!../../../packages/selective-disclosure/x/*.ts']);` },
    { path: 'apps/web/src/r.ts', text: `/// <reference types="${PKG}" />` },
    { path: 'apps/web/index.html', text: `<script type="module" src="/packages/selective-disclosure/dist/index.js"></script>` },
    { path: 'scripts/p12-final/other.mjs', text: `import '${PKG}';` },
  ];
  for (const f of bad) assert.equal(scanSources([f], root).length, 1, `expected exactly one offender: ${f.path}`);
  const clean = [
    { path: 'apps/web/src/ok.ts', text: `import { y } from '@ghostpay/ux-vault'; const s = '${PKG}';` },
    { path: 'packages/selective-disclosure/src/self.ts', text: `import '${PKG}';` },
    { path: 'packages/selective-disclosure/bench/b.mjs', text: `import '../src/index.js';` },
    { path: SELF, text: `import '${PKG}';` },
    { path: 'packages/foo/src/h.ts', text: `import '../../selective-disclosure-other/x.js';` },
    { path: 'packages/foo/src/i.ts', text: `import '../../other/packages/selective-disclosure-x/y.js';` },
    { path: 'scripts/p12-final/browser/sd-harness-entry.mjs', text: `import '../../../.wt/831/packages/selective-disclosure/dist/index.js';` },
    { path: 'apps/web/src/w2.ts', text: `new Worker(new URL('./scanWorker.ts', import.meta.url)); import.meta.glob('./locales/*.json');` },
    { path: 'apps/web/index.html', text: `<script type="module" src="/src/main.tsx"></script>` },
  ];
  assert.deepEqual(scanSources(clean, root), []);
  const m = (field) => [{ path: 'apps/web/package.json', text: JSON.stringify({ [field]: { [PKG]: '*' } }) }];
  for (const f of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) assert.equal(scanManifests(m(f)).length, 1, f);
  assert.equal(scanManifests([{ path: 'x/package.json', text: JSON.stringify({ bundleDependencies: [PKG] }) }]).length, 1);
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
