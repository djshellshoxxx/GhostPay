// Regression tests for the emitted-artifact shared-core privacy retention check (owner clarification, AGENTS.md
// 2026-11-25). The companion of release-exclusions.test.mjs: that one proves stopped products are absent, this one
// proves owner-retained core privacy modules are present and still guarded by tests.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { STOPPED_PRODUCTS, stoppedProductForModule } from '../../apps/web/scripts/stoppedProducts.mjs';
import {
  CORE_MECHANISMS, ROOT, checkReportRetention, checkSiteRetention, checkSource, checkTable, repoPathOfModule, verifyCoreRetention,
} from '../release/verify-core-retention.mjs';

const CLI = fileURLToPath(new URL('../release/verify-core-retention.mjs', import.meta.url));

/** The bundler id the lean writer records for a repo path: apps/web-relative, workspace packages from dist when built. */
function leanId(repoPath, { dist = false } = {}) {
  if (repoPath.startsWith('apps/web/')) return repoPath.slice('apps/web/'.length);
  return dist ? `../../${repoPath.replace('/src/', '/dist/').replace(/\.tsx?$/, '.js')}` : `../../${repoPath}`;
}

/** A well-formed lean report that renders every artifact module of the table where the table says it must be. */
function fullReport(table = CORE_MECHANISMS, { omit = '', dist = false } = {}) {
  const app = new Map();
  const worker = new Map();
  for (const m of table) {
    for (const mod of m.modules) {
      if (mod.in === 'none' || mod.path === omit) continue;
      const target = mod.in === 'worker' ? worker : app;
      target.set(mod.path, { id: leanId(mod.path, { dist }), renderedLength: 100 });
    }
  }
  worker.set('apps/web/src/lib/workerEntryPadding.ts', { id: 'src/lib/workerEntryPadding.ts', renderedLength: 1 });
  return {
    format: 'ghostpay-lean-build/1',
    profile: 'lean',
    chunks: [{ fileName: 'assets/index-abc.js', modules: [...app.values()] }],
    workers: [{ chunks: [{ fileName: 'assets/scanner.worker-def.js', modules: [...worker.values()] }] }],
    publicCopied: [],
  };
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'ghostpay-core-retention-'));
}

function writeFile(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

test('the core table is well formed and shares no path with any stopped-product pattern', () => {
  assert.deepEqual(checkTable(), []);
  assert.ok(CORE_MECHANISMS.length >= 18, 'every AGENTS.md shared-core mechanism is listed');
  for (const m of CORE_MECHANISMS) {
    for (const p of [...m.modules.map((x) => x.path), ...m.tests]) {
      assert.equal(stoppedProductForModule(p), undefined, `${m.id} ${p}`);
      if (p.startsWith('apps/web/')) assert.equal(stoppedProductForModule(p.slice('apps/web/'.length)), undefined, `${m.id} ${p}`);
      else assert.equal(stoppedProductForModule(`../../${p}`), undefined, `${m.id} ${p}`);
    }
  }
});

test('every listed module and guarding test exists in this checkout and each test names its module', () => {
  assert.deepEqual(checkSource(), []);
});

test('a table entry that names a stopped-product module is refused, so the two release checks cannot overlap', () => {
  for (const product of STOPPED_PRODUCTS) assert.ok(product.modules.length > 0);
  const overlap = [{ id: 'C90', name: 'bad', modules: [{ path: 'apps/web/src/features/ghostpos/Terminal.tsx', in: 'app' }], tests: ['apps/web/src/lib/x.test.ts'] }];
  assert.match(checkTable(overlap).join('\n'), /C90: core module apps\/web\/src\/features\/ghostpos\/Terminal\.tsx matches stopped product F09/);
  const pkgOverlap = [{ id: 'C91', name: 'bad', modules: [{ path: 'packages/ux-fiat/src/index.ts', in: 'app' }], tests: ['packages/ux-fiat/src/index.test.ts'] }];
  const problems = checkTable(pkgOverlap).join('\n');
  assert.match(problems, /C91: core module packages\/ux-fiat\/src\/index\.ts matches stopped product F13/);
  assert.match(problems, /C91: guarding test packages\/ux-fiat\/src\/index\.test\.ts matches stopped product F13/);
});

test('table shape problems are reported, never ignored', () => {
  assert.deepEqual(checkTable([]), ['core retention table is empty']);
  const dup = { id: 'C01', name: 'x', modules: [{ path: 'apps/web/src/a.ts', in: 'app' }], tests: ['apps/web/src/a.test.ts'] };
  assert.match(checkTable([dup, dup]).join('\n'), /C01: duplicate mechanism id/);
  assert.match(checkTable([{ ...dup, modules: [] }]).join('\n'), /C01: lists no module/);
  assert.match(checkTable([{ ...dup, tests: [] }]).join('\n'), /C01: lists no guarding test/);
  assert.match(checkTable([{ ...dup, modules: [{ path: '../x.ts', in: 'app' }] }]).join('\n'), /not a safe relative path/);
  assert.match(checkTable([{ ...dup, modules: [{ path: 'a.ts', in: 'page' }] }]).join('\n'), /invalid placement/);
  assert.match(checkTable([{ ...dup, id: 'X1' }]).join('\n'), /invalid id/);
});

test('a complete report passes, from package sources or from built dist files', () => {
  for (const dist of [false, true]) {
    const r = checkReportRetention(fullReport(CORE_MECHANISMS, { dist }));
    assert.deepEqual(r.problems, [], `dist=${String(dist)}`);
    assert.ok(r.modules > 0);
    assert.deepEqual([...r.chunks].sort(), ['assets/index-abc.js', 'assets/scanner.worker-def.js']);
  }
});

test('RED: removing any one core module from the lean site fails, naming the mechanism and module', () => {
  for (const m of CORE_MECHANISMS) {
    for (const mod of m.modules) {
      if (mod.in === 'none') continue;
      // A module listed under several mechanisms (session, scanPrivacy, sweep) must be reported under each of them.
      const { problems } = checkReportRetention(fullReport(CORE_MECHANISMS, { omit: mod.path }));
      assert.ok(problems.some((p) => p.startsWith(`${m.id} `) && p.endsWith(`: ${mod.path}`)), `${m.id} ${mod.path}: ${problems.join('; ')}`);
    }
  }
});

test('placement is enforced: the scanner core must be in the Worker, application modules in an application chunk', () => {
  const report = fullReport();
  const workerModules = report.workers[0].chunks[0].modules;
  const scanner = workerModules.findIndex((x) => x.id === 'src/lib/scannerCore.ts');
  report.chunks[0].modules.push(workerModules.splice(scanner, 1)[0]);
  const problems = checkReportRetention(report).problems.join('\n');
  assert.match(problems, /C01 .*not rendered into the scanner Worker of the lean site: apps\/web\/src\/lib\/scannerCore\.ts/);
  assert.match(problems, /C13 .*not rendered into the scanner Worker of the lean site: apps\/web\/src\/lib\/scannerCore\.ts/);

  const moved = fullReport();
  const i = moved.chunks[0].modules.findIndex((x) => x.id === 'src/lib/clipboardPrivacy.ts');
  moved.workers[0].chunks[0].modules.push(moved.chunks[0].modules.splice(i, 1)[0]);
  assert.match(checkReportRetention(moved).problems.join('\n'), /C07 .*not rendered into an application chunk of the lean site: apps\/web\/src\/lib\/clipboardPrivacy\.ts/);
});

test('a tree-shaken (renderedLength 0) or malformed module record is not proof of presence', () => {
  for (const bad of [0, -1, Number.NaN, '100', undefined]) {
    const report = fullReport();
    report.chunks[0].modules.find((x) => x.id === 'src/lib/destinationReuse.ts').renderedLength = bad;
    assert.match(checkReportRetention(report).problems.join('\n'), /C03 Address-reuse warnings: core module not rendered .*destinationReuse\.ts/, String(bad));
  }
});

test('a report that cannot prove what it rendered fails closed', () => {
  assert.deepEqual(checkReportRetention(null).problems, ['lean report is not an object']);
  assert.deepEqual(checkReportRetention([]).problems, ['lean report is not an object']);
  assert.match(checkReportRetention({ ...fullReport(), profile: 'full' }).problems.join('\n'), /only verified for the lean profile/);
  assert.match(checkReportRetention({ ...fullReport(), format: 'other' }).problems.join('\n'), /unexpected format/);
  assert.match(checkReportRetention({ ...fullReport(), chunks: [] }).problems.join('\n'), /no application chunks/);
  assert.match(checkReportRetention({ ...fullReport(), workers: undefined }).problems.join('\n'), /no Worker build evidence/);
  assert.match(checkReportRetention({ ...fullReport(), workers: [{ chunks: [] }] }).problems.join('\n'), /worker 0 has no chunk list/);
  const broken = fullReport();
  broken.chunks.push({ fileName: '', modules: [] });
  assert.match(checkReportRetention(broken).problems.join('\n'), /chunk 1 is malformed/);
});

test('module ids normalize to repo paths; absolute and escaping ids never count', () => {
  assert.equal(repoPathOfModule('src/lib/session.ts'), 'apps/web/src/lib/session.ts');
  assert.equal(repoPathOfModule('../../packages/core-crypto/dist/stealth.js'), 'packages/core-crypto/dist/stealth.js');
  assert.equal(repoPathOfModule('../../node_modules/@ghostpay/core-crypto/dist/keys.js'), 'packages/core-crypto/dist/keys.js');
  assert.equal(repoPathOfModule('src\\lib\\qr.ts?worker'), 'apps/web/src/lib/qr.ts');
  assert.equal(repoPathOfModule('/home/user/GhostPay/apps/web/src/lib/session.ts'), undefined);
  assert.equal(repoPathOfModule('../../../elsewhere/src/lib/session.ts'), undefined);
  assert.equal(repoPathOfModule(''), undefined);
  assert.equal(repoPathOfModule(42), undefined);
});

test('RED: a deleted, emptied or unrelated guarding test fails the source check', () => {
  const root = tempDir();
  try {
    const table = [{ id: 'C01', name: 'Clipboard cleanup', modules: [{ path: 'apps/web/src/lib/clipboardPrivacy.ts', in: 'app' }],
      tests: ['apps/web/src/lib/clipboardPrivacy.test.ts'] }];
    writeFile(root, 'apps/web/src/lib/clipboardPrivacy.ts', 'export const x = 1;\n');
    writeFile(root, 'apps/web/src/lib/clipboardPrivacy.test.ts', "import { x } from './clipboardPrivacy';\n");
    assert.deepEqual(checkSource(root, table), []);

    writeFile(root, 'apps/web/src/lib/clipboardPrivacy.test.ts', "import { y } from './somethingElse';\n");
    assert.match(checkSource(root, table).join('\n'), /guarding test apps\/web\/src\/lib\/clipboardPrivacy\.test\.ts names none of clipboardPrivacy/);
    writeFile(root, 'apps/web/src/lib/clipboardPrivacy.test.ts', '');
    assert.match(checkSource(root, table).join('\n'), /guarding test missing: apps\/web\/src\/lib\/clipboardPrivacy\.test\.ts/);
    rmSync(join(root, 'apps/web/src/lib/clipboardPrivacy.test.ts'));
    assert.match(checkSource(root, table).join('\n'), /guarding test missing: apps\/web\/src\/lib\/clipboardPrivacy\.test\.ts/);
    rmSync(join(root, 'apps/web/src/lib/clipboardPrivacy.ts'));
    assert.match(checkSource(root, table).join('\n'), /core module missing from the checkout: apps\/web\/src\/lib\/clipboardPrivacy\.ts/);

    // Workspace-package tests import the barrel, so a test in the module's own package is accepted.
    const pkgTable = [{ id: 'C02', name: 'Keys', modules: [{ path: 'packages/core-crypto/src/keys.ts', in: 'app' }],
      tests: ['packages/core-crypto/src/vectors.test.ts'] }];
    writeFile(root, 'packages/core-crypto/src/keys.ts', 'export const k = 1;\n');
    writeFile(root, 'packages/core-crypto/src/vectors.test.ts', "import { k } from './index.js';\n");
    assert.deepEqual(checkSource(root, pkgTable), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('every chunk that carries a core module must be emitted into the site', () => {
  const site = tempDir();
  try {
    writeFile(site, 'assets/index-abc.js', 'x');
    assert.deepEqual(checkSiteRetention(site, new Set(['assets/index-abc.js'])), []);
    assert.deepEqual(checkSiteRetention(site, new Set(['assets/scanner.worker-def.js'])), ['core chunk was not emitted into the site: assets/scanner.worker-def.js']);
    assert.match(checkSiteRetention(site, new Set(['../outside.js'])).join('\n'), /not a safe relative path/);
  } finally {
    rmSync(site, { recursive: true, force: true });
  }
});

test('CLI: green on a complete report and site, red (exit 1) when a core module is removed, usage exit 2', () => {
  const dir = tempDir();
  try {
    const site = join(dir, 'site');
    writeFile(site, 'assets/index-abc.js', 'x');
    writeFile(site, 'assets/scanner.worker-def.js', 'x');
    writeFileSync(join(dir, 'ok.json'), JSON.stringify(fullReport()));
    const ok = spawnSync(process.execPath, [CLI, join(dir, 'ok.json'), site], { encoding: 'utf8', cwd: ROOT });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /^Core privacy retention verified: 22 mechanisms, \d+ core modules rendered into the lean site and emitted, \d+ guarding test files present\.$/m);

    writeFileSync(join(dir, 'bad.json'), JSON.stringify(fullReport(CORE_MECHANISMS, { omit: 'apps/web/src/lib/walletDisclosure.ts' })));
    const bad = spawnSync(process.execPath, [CLI, join(dir, 'bad.json'), site], { encoding: 'utf8', cwd: ROOT });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Core privacy retention verification FAILED:\n - C10 External wallet disclosure: core module not rendered into an application chunk of the lean site: apps\/web\/src\/lib\/walletDisclosure\.ts/);

    const noSite = spawnSync(process.execPath, [CLI, join(dir, 'ok.json'), join(dir, 'missing')], { encoding: 'utf8', cwd: ROOT });
    assert.equal(noSite.status, 1);
    assert.match(noSite.stderr, /site directory not found/);

    const unreadable = verifyCoreRetention(join(dir, 'absent.json'));
    assert.match(unreadable.problems.join('\n'), /cannot read lean report/);

    const usage = spawnSync(process.execPath, [CLI], { encoding: 'utf8', cwd: ROOT });
    assert.equal(usage.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Optional real-artifact proof: set GHOSTPAY_LEAN_EVIDENCE to a build-pages.sh output directory (<out>, holding
// evidence/ghostpay-lean-build.json and site/). Skipped otherwise; a skip is not a pass.
const evidence = process.env.GHOSTPAY_LEAN_EVIDENCE;
test('real lean artifact retains every core module', { skip: evidence === undefined ? 'GHOSTPAY_LEAN_EVIDENCE not set' : false }, () => {
  const { problems } = verifyCoreRetention(join(evidence, 'evidence/ghostpay-lean-build.json'), join(evidence, 'site'));
  assert.deepEqual(problems, []);
});
