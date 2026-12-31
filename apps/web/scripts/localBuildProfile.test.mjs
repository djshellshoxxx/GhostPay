import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ALLOW_FLAGS_ENV,
  EMBED_SDK_FILES,
  collectChunkModules,
  copyPublicFiltered,
  localBuildProfilePlugins,
  parseProfile,
  selectAppEntry,
  writeReportExclusive,
} from './localBuildProfile.mjs';
import { LEAN_STRIPPED_MESSAGE_PREFIXES, STOPPED_ACTIVATION_FLAGS, activeStoppedFlags, stripStoppedCatalogMessages } from './stoppedProducts.mjs';

function tmp() {
  return mkdtempSync(join(tmpdir(), 'gp-profile-'));
}

test('parseProfile defaults to full and rejects anything else', () => {
  assert.equal(parseProfile(undefined), 'full');
  assert.equal(parseProfile('full'), 'full');
  assert.equal(parseProfile('lean'), 'lean');
  for (const bad of ['', 'Lean', 'LEAN', 'lean ', 'minimal', '1']) {
    assert.throws(() => parseProfile(bad), /GHOSTPAY_LOCAL_BUILD_PROFILE/);
  }
});

test('selectAppEntry only redirects ./App from main.tsx in lean', () => {
  const lean = '/x/src/AppLean.tsx';
  assert.equal(selectAppEntry('lean', './App', '/x/src/main.tsx', lean), lean);
  assert.equal(selectAppEntry('full', './App', '/x/src/main.tsx', lean), undefined);
  assert.equal(selectAppEntry('lean', './App', '/x/src/other.tsx', lean), undefined);
  assert.equal(selectAppEntry('lean', './AppShell', '/x/src/main.tsx', lean), undefined);
  assert.equal(selectAppEntry('lean', './App', undefined, lean), undefined);
});

test('copyPublicFiltered drops only embed SDKs and keeps every other byte', () => {
  const src = tmp();
  const out = tmp();
  mkdirSync(join(src, 'deployments'));
  writeFileSync(join(src, '_headers'), 'h\n');
  writeFileSync(join(src, 'deployments', 'README.md'), 'r\n');
  writeFileSync(join(src, 'ghostpay-embed-v1.js'), 'v1');
  writeFileSync(join(src, 'ghostpay-embed-v2.js'), 'v2');
  const copied = copyPublicFiltered(src, out, EMBED_SDK_FILES);
  assert.deepEqual([...copied].sort(), ['_headers', 'deployments/README.md']);
  assert.equal(readFileSync(join(out, '_headers'), 'utf8'), 'h\n');
  assert.equal(readFileSync(join(out, 'deployments', 'README.md'), 'utf8'), 'r\n');
  assert.equal(existsSync(join(out, 'ghostpay-embed-v1.js')), false);
  assert.equal(existsSync(join(out, 'ghostpay-embed-v2.js')), false);
  assert.deepEqual(readdirSync(out).sort(), ['_headers', 'deployments']);
});

test('copyPublicFiltered refuses symlinks without following them', () => {
  const src = tmp();
  const out = tmp();
  const outside = tmp();
  writeFileSync(join(outside, 'secret.txt'), 's');
  symlinkSync(outside, join(src, 'linkdir'));
  assert.throws(() => copyPublicFiltered(src, out, EMBED_SDK_FILES), /symlink|special/i);
  assert.equal(existsSync(join(out, 'linkdir')), false);
  const src2 = tmp();
  symlinkSync(join(outside, 'secret.txt'), join(src2, 'f.txt'));
  assert.throws(() => copyPublicFiltered(src2, tmp(), EMBED_SDK_FILES), /symlink|special/i);
});

test('writeReportExclusive requires an absolute path and never overwrites', () => {
  const dir = tmp();
  const file = join(dir, 'report.json');
  assert.throws(() => writeReportExclusive('relative/report.json', { a: 1 }), /absolute/i);
  writeReportExclusive(file, { a: 1 });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { a: 1 });
  assert.throws(() => writeReportExclusive(file, { a: 2 }), /EEXIST/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { a: 1 });
});

test('collectChunkModules fails honestly without module metadata', () => {
  assert.throws(() => collectChunkModules({ 'a.js': { type: 'chunk', fileName: 'a.js' } }), /module metadata/i);
  const ok = collectChunkModules({
    'a.js': { type: 'chunk', fileName: 'a.js', modules: { '/m.ts': { renderedLength: 5 } } },
    'a.css': { type: 'asset', fileName: 'a.css' },
  });
  assert.deepEqual(ok, [{ fileName: 'a.js', modules: [{ id: '/m.ts', renderedLength: 5 }] }]);
});

test('incomplete or nonfinite rendered lengths cannot become exclusion evidence', () => {
  for (const value of [undefined, NaN, Infinity, -Infinity, -1, '1', null]) {
    const data = value === undefined ? {} : { renderedLength: value };
    assert.throws(
      () => collectChunkModules({ 'x.js': { type: 'chunk', fileName: 'x.js', modules: { '/x.ts': data } } }),
      /renderedLength/,
    );
  }
  for (const entry of [null, undefined, 'x', 5]) {
    assert.throws(
      () => collectChunkModules({ 'x.js': { type: 'chunk', fileName: 'x.js', modules: { '/x.ts': entry } } }),
      /malformed|renderedLength/,
    );
  }
});

test('valid zero-length modules are kept as not rendered, distinct from absent evidence', () => {
  const ok = collectChunkModules({
    'a.js': { type: 'chunk', fileName: 'a.js', modules: { '/z.ts': { renderedLength: 0 }, '/m.ts': { renderedLength: 7 } } },
  });
  assert.deepEqual(ok, [{ fileName: 'a.js', modules: [{ id: '/m.ts', renderedLength: 7 }, { id: '/z.ts', renderedLength: 0 }] }]);
  assert.deepEqual(
    collectChunkModules({ 'e.js': { type: 'chunk', fileName: 'e.js', modules: {} } }),
    [{ fileName: 'e.js', modules: [] }],
  );
});

test('a symlink public ROOT is refused instead of reading outside it', () => {
  const temp = mkdtempSync(join(tmpdir(), 'gp-root-link-'));
  try {
    mkdirSync(join(temp, 'real'));
    writeFileSync(join(temp, 'real', 'private-fixture.txt'), 'synthetic');
    symlinkSync(join(temp, 'real'), join(temp, 'public'));
    assert.throws(() => copyPublicFiltered(join(temp, 'public'), join(temp, 'out'), []), /symlink|directory/i);
    assert.equal(existsSync(join(temp, 'out', 'private-fixture.txt')), false);
    writeFileSync(join(temp, 'plainfile'), 'x');
    assert.throws(() => copyPublicFiltered(join(temp, 'plainfile'), join(temp, 'out2'), []), /directory/i);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('module report cannot be emitted inside the resolved web output (relative and absolute outDir)', () => {
  const temp = mkdtempSync(join(tmpdir(), 'gp-report-path-'));
  try {
    const make = (report) => {
      const plugins = localBuildProfilePlugins({
        env: { GHOSTPAY_LOCAL_BUILD_PROFILE: 'full', GHOSTPAY_LOCAL_MODULE_REPORT: report },
        leanAppPath: join(temp, 'src', 'AppLean.tsx'),
        publicDir: join(temp, 'public'),
      });
      return plugins.find((x) => x.name === 'ghostpay-local-profile-output');
    };
    assert.throws(() => make(join(temp, 'dist', 'report.json')).configResolved({ root: temp, build: { outDir: 'dist' } }), /output/i);
    assert.throws(() => make(join(temp, 'abs-dist', 'r.json')).configResolved({ root: temp, build: { outDir: join(temp, 'abs-dist') } }), /output/i);
    assert.throws(() => make(join(temp, 'dist', '..local', 'r.json')).configResolved({ root: temp, build: { outDir: 'dist' } }), /output/i);
    assert.doesNotThrow(() => make(join(temp, 'external-report.json')).configResolved({ root: temp, build: { outDir: 'dist' } }));
    assert.doesNotThrow(() => make(join(temp, 'dist-sibling', 'r.json')).configResolved({ root: temp, build: { outDir: 'dist' } }));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

function leanOutput(extra = {}) {
  return localBuildProfilePlugins({
    env: { GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean' },
    leanAppPath: '/fixture/src/AppLean.tsx',
    publicDir: '/fixture/public',
    workerEvidence: [],
    ...extra,
  }).find((plugin) => plugin.name === 'ghostpay-local-profile-output');
}

function chunk(id, renderedLength = 1, renderedExports = []) {
  return { 'entry.js': { type: 'chunk', fileName: 'entry.js', modules: { [id]: { renderedLength, renderedExports } } } };
}

test('full and lean both build Help and Privacy through the app bundler entry set', () => {
  for (const env of [{}, { GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean' }]) {
    const plugins = localBuildProfilePlugins({ env, leanAppPath: '/fixture/src/AppLean.tsx', publicDir: '/fixture/public' });
    const entries = plugins.find((plugin) => plugin.name === 'ghostpay-local-html-entries');
    assert.ok(entries);
    assert.equal(entries.apply, 'build');
    const config = {};
    entries.config(config);
    assert.deepEqual(config.build.rolldownOptions.input, {
      index: '/fixture/index.html', help: '/fixture/help.html', privacy: '/fixture/privacy.html',
    });
    if (env.GHOSTPAY_LOCAL_BUILD_PROFILE === undefined) {
      assert.deepEqual(plugins.map((plugin) => plugin.name), ['ghostpay-local-html-entries']);
    }
  }
});

test('HTML entry wiring preserves explicit bundler inputs and stays out of Worker builds', () => {
  const opts = { env: {}, leanAppPath: '/fixture/src/AppLean.tsx', publicDir: '/fixture/public' };
  const entries = localBuildProfilePlugins(opts).find((plugin) => plugin.name === 'ghostpay-local-html-entries');
  for (const input of ['/fixture/custom.html', ['/fixture/custom.html'], { checkout: '/fixture/custom.html' }]) {
    const config = { build: { rolldownOptions: { input } } };
    entries.config(config);
    assert.deepEqual(new Set(Object.values(config.build.rolldownOptions.input)), new Set([
      '/fixture/custom.html', '/fixture/index.html', '/fixture/help.html', '/fixture/privacy.html',
    ]));
    if (!Array.isArray(input) && typeof input === 'object') assert.equal(config.build.rolldownOptions.input.checkout, input.checkout);
  }
  const topLevel = { input: { custom: '/fixture/custom.html' } };
  entries.config(topLevel);
  assert.equal(topLevel.build.rolldownOptions.input.custom, '/fixture/custom.html');
  const legacy = { build: { rollupOptions: { input: '/fixture/legacy.html' } } };
  entries.config(legacy);
  assert.ok(legacy.build.rolldownOptions.input.includes('/fixture/legacy.html'));
  const conflicting = { build: { rolldownOptions: { input: { 'ghostpay-help': '/fixture/other.html' } } } };
  assert.throws(() => entries.config(conflicting), /entry name already used/);
  for (const profile of ['full', 'lean']) {
    assert.equal(localBuildProfilePlugins({ ...opts, env: { GHOSTPAY_LOCAL_BUILD_PROFILE: profile }, worker: true })
      .some((plugin) => plugin.name === 'ghostpay-local-html-entries'), false);
  }
});

test('standalone document entries keep their explicit styles without inheriting the app-only print CSS', () => {
  const entries = localBuildProfilePlugins({ env: {}, leanAppPath: '/fixture/src/AppLean.tsx', publicDir: '/fixture/public' })
    .find((plugin) => plugin.name === 'ghostpay-local-html-entries');
  assert.equal(entries.transformIndexHtml.order, 'post');
  const ownStyle = '<link rel="stylesheet" href="./help.css" />';
  const appStyle = '<link rel="stylesheet" crossorigin href="./assets/app-hash.css">';
  const html = `<head>${ownStyle}${appStyle}</head><body>Help text</body>`;
  const bundle = { 'assets/app-hash.css': { type: 'asset', fileName: 'assets/app-hash.css', source: 'body * { visibility: hidden }' } };
  for (const page of ['help.html', 'privacy.html']) {
    assert.equal(entries.transformIndexHtml.handler(html, { filename: `/fixture/${page}`, bundle }),
      `<head>${ownStyle}</head><body>Help text</body>`);
  }
  assert.equal(entries.transformIndexHtml.handler(html, { filename: '/fixture/index.html', bundle }), html);
  assert.equal(entries.transformIndexHtml.handler(html, { filename: '/fixture/help.html', bundle: {} }), html);
});

test('lean entry redirection is bound to the configured web root, not another main.tsx', () => {
  assert.equal(selectAppEntry('lean', './App', '/other/src/main.tsx', '/fixture/src/AppLean.tsx'), undefined);
});

test('lean rejects rendered optional features even when no external report was requested', () => {
  for (const id of ['/fixture/src/App.tsx', '/fixture/src/features/btc/BtcView.tsx', '/fixture/src/features/solana/SolanaView.tsx',
    '/fixture/src/features/tron/TronView.tsx', '/fixture/src/features/policy/PolicyView.tsx', '/fixture/src/components/TagArchive.tsx', '/fixture/src/components/BackupPanel.tsx',
    '/fixture/src/lib/tagArchive.ts', '/fixture/src/lib/embedProtocol.ts', '/fixture/packages/policy-scheme/src/index.ts',
    '/fixture/src/features/privacypools/PrivacyPoolsView.tsx', '/fixture/src/features/railgun/RailgunView.tsx', '/fixture/src/features/future/railgun-settlement/ProviderSelector.tsx',
    '/fixture/packages/settlement-provider/dist/index.js', '/fixture/packages/settlement-railgun/dist/index.js',
    '/fixture/node_modules/@ghostpay/settlement-railgun/dist/index.js', '/fixture/tools/railgun-runtime/src/worker.ts',
    '/fixture/node_modules/@railgun-community/engine/dist/index.js']) {
    assert.throws(() => leanOutput().generateBundle({}, chunk(id)), /lean|deferred|excluded/i, id);
  }
});

test('lean rejects rendered stopped-product modules (owner stop-work containment)', () => {
  for (const [product, id] of [
    ['F01', '/fixture/../../packages/ux-links/dist/tip.js'], ['F02', '/fixture/src/features/future/ghoststore/catalog.ts'],
    ['F04', '/fixture/src/views/MerchantDashboard.tsx'], ['F08', '/fixture/src/features/future/ghostid/OfflineProfileReview.tsx'],
    ['F09', '/fixture/../../examples/pos-terminal/pos-session.js'], ['F11', '/fixture/src/features/ghostteams/membership.ts'],
    ['F12', '/fixture/src/features/ghostbridge/handoff.ts'], ['F13', '/fixture/src/features/fiat-conversion/terms.ts'],
    ['F14', '/fixture/src/features/future/multichain-routing/route.ts'], ['P07', '/fixture/src/features/device-sync/pair.ts'],
    ['FUTURE', '/fixture/src/features/future/ghostproof/review.ts'],
    ['FUTURE', '/fixture/../../packages/confidential-amounts/dist/future/p13/index.js'],
  ]) {
    assert.throws(() => leanOutput().generateBundle({}, chunk(id)), new RegExp(`stopped-product module \\(${product} `), id);
    assert.throws(() => leanOutput({ worker: true, workerEvidence: [] }).generateBundle({}, chunk(id)), /stopped-product/, `${id} worker`);
  }
  for (const id of ['/fixture/src/components/MerchantProfilePanel.tsx', '/fixture/src/views/Scan.tsx', '/fixture/../../packages/ux-links/dist/uri.js']) {
    try {
      leanOutput().generateBundle({}, chunk(id));
    } catch (e) {
      assert.doesNotMatch(String(e), /stopped-product/, id);
    }
  }
  assert.doesNotThrow(() => leanOutput().generateBundle({}, chunk('/fixture/src/features/future/ghostid/OfflineProfileReview.tsx', 0)));
  // Query suffixes and NUL-prefixed virtual ids still resolve to the product module.
  assert.throws(() => leanOutput().generateBundle({}, chunk('/fixture/src/features/future/ghostid/OfflineProfileReview.tsx?worker')), /stopped-product module \(F08 /);
});

test('stopped-product guard ignores product-like names above the web root (checkout path)', () => {
  for (const root of ['/home/u/ghostpos-demo/GhostPay/apps/web', '/srv/offramp/GhostPay/apps/web', '/w/device-sync/GhostPay/apps/web']) {
    const output = leanOutput({ leanAppPath: `${root}/src/AppLean.tsx`, publicDir: `${root}/public` });
    assert.doesNotThrow(() => output.generateBundle({}, chunk(`${root}/src/views/Pay.tsx`)), root);
    assert.throws(() => output.generateBundle({}, chunk(`${root}/src/features/future/ghostid/x.tsx`)), /stopped-product/, root);
  }
});

test('lean requires real nonempty chunk-module facts without a report flag', () => {
  assert.throws(() => leanOutput().generateBundle({}, { 'entry.js': { type: 'chunk', fileName: 'entry.js' } }), /metadata/i);
  assert.throws(() => leanOutput().generateBundle({}, {}), /chunk|metadata/i);
  const missingExports = chunk('/fixture/src/AppLean.tsx');
  delete missingExports['entry.js'].modules['/fixture/src/AppLean.tsx'].renderedExports;
  assert.throws(() => leanOutput().generateBundle({}, missingExports), /export|metadata/i);
});

test('shared embed notification is admitted but embedding startup exports fail', () => {
  assert.doesNotThrow(() => leanOutput().generateBundle({}, chunk('/fixture/src/lib/embedHost.ts', 4, ['notifyEmbedDone'])));
  for (const name of ['startEmbedHost', 'readProfileFromSearch', 'fetchMerchantProfile']) {
    assert.throws(() => leanOutput().generateBundle({}, chunk('/fixture/src/lib/embedHost.ts', 4, [name])), /embed|lean|export/i);
  }
});

test('lean Worker hook rejects deferred modules and captures actual module facts', () => {
  const workerEvidence = [];
  const plugin = leanOutput({ worker: true, workerEvidence });
  assert.throws(() => plugin.generateBundle({}, chunk('/fixture/src/features/btc/scan.ts')), /lean|deferred|excluded/i);
  plugin.generateBundle({}, chunk('/fixture/src/lib/scanner.worker.ts', 80, ['scan']));
  assert.equal(workerEvidence.length, 1);
  assert.equal(workerEvidence[0].chunks[0].modules[0].id, 'src/lib/scanner.worker.ts');
});

test('lean final output refuses missing Worker proof', () => {
  const dir = tmp();
  const publicDir = join(dir, 'public');
  mkdirSync(publicDir);
  const plugin = leanOutput({ publicDir });
  plugin.configResolved({ root: dir, build: { outDir: 'dist' } });
  const bundle = chunk('/fixture/src/AppLean.tsx');
  plugin.generateBundle({}, bundle);
  assert.throws(() => plugin.writeBundle({}, bundle), /worker.*(proof|evidence)|missing.*worker/i);
});

test('lean emitted evidence contains actual app/Worker facts with source-relative ids', () => {
  const dir = tmp();
  const publicDir = join(dir, 'public');
  mkdirSync(publicDir);
  writeFileSync(join(publicDir, '_headers'), 'headers\n');
  for (const sdk of EMBED_SDK_FILES) writeFileSync(join(publicDir, sdk), 'preserved source, excluded output');
  const workerEvidence = [];
  const opts = { publicDir, leanAppPath: join(dir, 'src', 'AppLean.tsx'), workerEvidence };
  leanOutput({ ...opts, worker: true }).generateBundle({}, chunk(join(dir, 'src', 'lib', 'scanner.worker.ts'), 80, ['scan']));
  const plugin = leanOutput(opts);
  plugin.configResolved({ root: dir, build: { outDir: 'dist' } });
  const bundle = chunk(join(dir, 'src', 'AppLean.tsx'), 20, ['App']);
  plugin.generateBundle({}, bundle);
  plugin.writeBundle({}, bundle);
  const text = readFileSync(join(dir, 'dist', 'ghostpay-lean-build.json'), 'utf8');
  const report = JSON.parse(text);
  assert.equal(report.profile, 'lean');
  assert.equal(report.chunks[0].modules[0].id, 'src/AppLean.tsx');
  assert.equal(report.workers[0].chunks[0].modules[0].id, 'src/lib/scanner.worker.ts');
  assert.equal(text.includes(dir), false);
  assert.deepEqual(report.publicCopied, ['_headers']);
  for (const sdk of EMBED_SDK_FILES) assert.equal(existsSync(join(dir, 'dist', sdk)), false);
});

test('lean refuses a newly added uninspected executable public asset', () => {
  const dir = tmp();
  const publicDir = join(dir, 'public');
  mkdirSync(publicDir);
  writeFileSync(join(publicDir, 'unreviewed.js'), 'not executed');
  const workerEvidence = [];
  const opts = { publicDir, leanAppPath: join(dir, 'src', 'AppLean.tsx'), workerEvidence };
  leanOutput({ ...opts, worker: true }).generateBundle({}, chunk(join(dir, 'src/lib/scanner.worker.ts'), 10, []));
  const plugin = leanOutput(opts);
  plugin.configResolved({ root: dir, build: { outDir: 'dist' } });
  const bundle = chunk(join(dir, 'src/AppLean.tsx'), 10, ['App']);
  plugin.generateBundle({}, bundle);
  assert.throws(() => plugin.writeBundle({}, bundle), /executable|public.*asset/i);
});

test('external evidence is rechecked against the actual output override', () => {
  const dir = tmp();
  const publicDir = join(dir, 'public');
  mkdirSync(publicDir);
  const plugin = leanOutput({ publicDir, env: { GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean', GHOSTPAY_LOCAL_MODULE_REPORT: join(dir, 'actual', 'proof.json') } });
  plugin.configResolved({ root: dir, build: { outDir: 'dist' } });
  assert.throws(() => plugin.writeBundle({ dir: join(dir, 'actual') }), /output directory/i);
});

test('nonempty lean chunks cannot omit all module provenance', () => {
  assert.throws(() => leanOutput().generateBundle({}, { 'entry.js': { type: 'chunk', fileName: 'entry.js', code: 'untracked()', modules: {} } }), /module|metadata/i);
});

function outputFixture() {
  const dir = tmp();
  const publicDir = join(dir, 'public');
  mkdirSync(publicDir);
  const workerEvidence = [];
  const opts = { publicDir, leanAppPath: join(dir, 'src/AppLean.tsx'), workerEvidence };
  leanOutput({ ...opts, worker: true }).generateBundle({}, chunk(join(dir, 'src/lib/scanner.worker.ts'), 10, []));
  const plugin = leanOutput(opts);
  plugin.configResolved({ root: dir, build: { outDir: 'dist' } });
  const bundle = chunk(join(dir, 'src/AppLean.tsx'), 10, ['App']);
  plugin.generateBundle({}, bundle);
  return { dir, plugin, bundle };
}

test('a later-emitted executable asset must also have Worker module proof', () => {
  const { plugin, bundle } = outputFixture();
  bundle['late.js'] = { type: 'asset', fileName: 'late.js', source: 'uninspected source, never executed' };
  assert.throws(() => plugin.writeBundle({}, bundle), /asset.*proof/i);
});

test('unreported public HTML remains rejected, including Help and Privacy filenames', () => {
  for (const name of ['help.html', 'privacy.html', 'unreported.HTM']) {
    const { dir, plugin, bundle } = outputFixture();
    writeFileSync(join(dir, 'public', name), '<p>unreported public document</p>');
    assert.throws(() => plugin.writeBundle({}, bundle), /public asset is executable and has no module proof/);
    assert.equal(existsSync(join(dir, 'dist', name)), false);
  }
});

test('bundler-reported Help and Privacy HTML are admitted at their stable URLs', () => {
  const { dir, plugin, bundle } = outputFixture();
  const finalBundle = { ...bundle };
  mkdirSync(join(dir, 'dist'));
  for (const name of ['help.html', 'privacy.html']) {
    const source = `<p>bundler entry ${name}</p>`;
    finalBundle[name] = { type: 'asset', fileName: name, source };
    writeFileSync(join(dir, 'dist', name), source);
  }
  assert.doesNotThrow(() => plugin.writeBundle({}, finalBundle));
  for (const name of ['help.html', 'privacy.html']) {
    assert.equal(readFileSync(join(dir, 'dist', name), 'utf8'), `<p>bundler entry ${name}</p>`);
  }
  const report = JSON.parse(readFileSync(join(dir, 'dist', 'ghostpay-lean-build.json'), 'utf8'));
  assert.deepEqual(report.publicCopied, [], 'HTML must be reported by the bundler, not copied from public');
});

test('stale unreported output code is refused without deleting it', () => {
  const { dir, plugin, bundle } = outputFixture();
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist', 'stale.js'), 'unreported source, never executed');
  assert.throws(() => plugin.writeBundle({}, bundle), /output.*(module|proof|executable)/i);
  assert.equal(readFileSync(join(dir, 'dist', 'stale.js'), 'utf8'), 'unreported source, never executed');
});

test('unreported stale HTML and HTM output is refused without deleting it', () => {
  for (const name of ['stale.html', 'other.HTM']) {
    const { dir, plugin, bundle } = outputFixture();
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', name), '<p>unreported inert document</p>');
    assert.throws(() => plugin.writeBundle({}, bundle), /output.*(module|proof|executable)/i);
    assert.equal(readFileSync(join(dir, 'dist', name), 'utf8'), '<p>unreported inert document</p>');
  }
});

test('actual bundle-reported index HTML remains admitted', () => {
  const { dir, plugin, bundle } = outputFixture();
  bundle['index.html'] = { type: 'asset', fileName: 'index.html', source: '<p>bundler entry</p>' };
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist', 'index.html'), '<p>bundler entry</p>');
  assert.doesNotThrow(() => plugin.writeBundle({}, bundle));
  assert.equal(readFileSync(join(dir, 'dist', 'index.html'), 'utf8'), '<p>bundler entry</p>');
});


test('final writeBundle HTML metadata admits HTML emitted after generateBundle', () => {
  const { dir, plugin, bundle } = outputFixture();
  const finalBundle = { ...bundle, 'index.html': { type: 'asset', fileName: 'index.html', source: '<p>final emitted entry</p>' } };
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist', 'index.html'), '<p>final emitted entry</p>');
  assert.equal('index.html' in bundle, false, 'early snapshot must not supply the later HTML evidence');
  assert.doesNotThrow(() => plugin.writeBundle({}, finalBundle));
  assert.equal(readFileSync(join(dir, 'dist', 'index.html'), 'utf8'), '<p>final emitted entry</p>');
});

test('final reported HTML does not admit an unrelated stale HTML file', () => {
  const { dir, plugin, bundle } = outputFixture();
  const finalBundle = { ...bundle, 'index.html': { type: 'asset', fileName: 'index.html', source: '<p>final entry</p>' } };
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist', 'index.html'), '<p>final entry</p>');
  writeFileSync(join(dir, 'dist', 'stale.html'), '<p>unreported</p>');
  assert.throws(() => plugin.writeBundle({}, finalBundle), /output.*(module|proof|executable)/i);
  assert.equal(readFileSync(join(dir, 'dist', 'stale.html'), 'utf8'), '<p>unreported</p>');
});

test('final bundle metadata rechecks late executable assets and deferred app modules', () => {
  const { plugin, bundle } = outputFixture();
  assert.throws(() => plugin.writeBundle({}, { ...bundle, 'late.js': { type: 'asset', fileName: 'late.js', source: 'never executed' } }), /asset.*proof/i);
  assert.throws(() => plugin.writeBundle({}, chunk('/fixture/src/features/btc/scan.ts')), /lean|deferred|excluded/i);
});

test('lean final output refuses absent final bundle metadata', () => {
  const { plugin } = outputFixture();
  assert.throws(() => plugin.writeBundle({}), /final.*metadata/i);
});

function leanEntry(env = { GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean' }) {
  return localBuildProfilePlugins({ env, leanAppPath: '/fixture/src/AppLean.tsx', publicDir: '/fixture/public' })
    .find((plugin) => plugin.name === 'ghostpay-local-lean-entry');
}

test('lean refuses every truthy stopped-product activation flag from env files or the process environment', () => {
  const entry = leanEntry();
  for (const { flag } of STOPPED_ACTIVATION_FLAGS) {
    for (const value of ['1', 'true', 'yes', ' on ']) {
      // config.env is Vite's resolved env: .env, .env.production, .env.*.local and process VITE_* variables.
      assert.throws(() => entry.configResolved({ env: { MODE: 'production', [flag]: value } }), new RegExp(`activation flag.*${flag}`), `${flag}=${value}`);
    }
    for (const value of [undefined, '', '0', 'false', 'FALSE', ' 0 ']) {
      assert.doesNotThrow(() => entry.configResolved({ env: { MODE: 'production', [flag]: value } }), `${flag}=${String(value)}`);
    }
    assert.throws(() => leanEntry({ GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean', [flag]: '1' }).configResolved({ env: {} }), new RegExp(flag));
  }
  for (const flag of ['VITE_GHOSTID_OFFLINE_REVIEW', 'VITE_EMBED_IFRAME', 'VITE_GHOSTPAY_EXPERIMENTAL_POLICY', 'VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN', 'VITE_GHOSTPAY_PRIVACY_POOLS_V1']) {
    assert.ok(STOPPED_ACTIVATION_FLAGS.some((f) => f.flag === flag), flag);
  }
  assert.deepEqual(activeStoppedFlags({ VITE_GHOSTPAY_PAGES_ORIGIN: 'https://example.test' }), []);
  // The full profile adds no lean entry plugin: development keeps honouring the flags.
  assert.equal(leanEntry({ VITE_GHOSTID_OFFLINE_REVIEW: '1' }), undefined);
});

test('lean strips stopped-product copy from shipped locale catalogs and nothing else', () => {
  const entry = leanEntry();
  const catalog = { _meta: { locale: 'es', status: 'reviewed' }, messages: { 'pay.title': 'Pagar', 'ghostId.review.title': 'Revisar', 'railgun.nav': 'RAILGUN', 'privacyPools.title': 'Fondos', 'railgunner.keep': 'r', 'merchantProfile.x': 'Perfil', 'ghostIdea.keep': 'k' } };
  const out = entry.transform(JSON.stringify(catalog), '/fixture/locales/es.json?import');
  const parsed = JSON.parse(out.code);
  assert.deepEqual(parsed.messages, { 'pay.title': 'Pagar', 'railgunner.keep': 'r', 'merchantProfile.x': 'Perfil', 'ghostIdea.keep': 'k' });
  assert.deepEqual(parsed._meta, catalog._meta);
  assert.equal(entry.transform(JSON.stringify(catalog), '/fixture/src/data/ghostId.json'), undefined);
  assert.equal(entry.transform(JSON.stringify(catalog), '/other/locales/es.json'), undefined);
  for (const bad of ['[]', '{"messages":[]}', '{"_meta":{}}', 'not json']) assert.throws(() => entry.transform(bad, '/fixture/locales/en.json'), undefined, bad);
  assert.deepEqual(stripStoppedCatalogMessages(JSON.stringify(catalog)).removed, ['ghostId.review.title', 'railgun.nav', 'privacyPools.title']);
  assert.ok(LEAN_STRIPPED_MESSAGE_PREFIXES.every((p) => Object.isFrozen(p) && p.reason.length > 0));
});

test('lean catalog strip matches the real web root through a symlinked checkout and refuses raw locale imports', () => {
  const dir = tmp();
  try {
    const real = join(dir, 'real-web');
    mkdirSync(join(real, 'locales'), { recursive: true });
    symlinkSync(real, join(dir, 'link-web'));
    const entry = localBuildProfilePlugins({ env: { GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean' }, leanAppPath: join(dir, 'link-web', 'src', 'AppLean.tsx'), publicDir: join(dir, 'link-web', 'public') })
      .find((plugin) => plugin.name === 'ghostpay-local-lean-entry');
    const catalog = JSON.stringify({ _meta: {}, messages: { 'ghostId.review.title': 'x', 'pay.title': 'Pay' } });
    for (const id of [join(real, 'locales', 'en.json'), join(dir, 'link-web', 'locales', 'en.json')]) {
      assert.deepEqual(JSON.parse(entry.transform(catalog, id).code).messages, { 'pay.title': 'Pay' }, id);
    }
    for (const q of ['raw', 'url', 'inline']) assert.throws(() => entry.transform(catalog, `${join(real, 'locales', 'en.json')}?${q}`), /cannot strip/, q);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the test-only override admits a flagged lean exclusion build only from the process env, exactly "1", with a warning', () => {
  const warnings = [];
  const config = (env) => ({ env: { MODE: 'production', ...env }, logger: { warn: (m) => warnings.push(m) } });
  const allowed = leanEntry({ GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean', [ALLOW_FLAGS_ENV]: '1' });
  assert.doesNotThrow(() => allowed.configResolved(config({ VITE_GHOSTID_OFFLINE_REVIEW: '1' })));
  assert.match(warnings.join(), /Not a release artifact/);
  for (const value of ['true', 'yes', '0', '']) {
    assert.throws(() => leanEntry({ GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean', [ALLOW_FLAGS_ENV]: value }).configResolved(config({ VITE_GHOSTID_OFFLINE_REVIEW: '1' })), /refuses/, value);
  }
  // An env file cannot supply it: only VITE_* keys reach config.env, and the override is read from the process env.
  assert.throws(() => leanEntry().configResolved(config({ VITE_GHOSTID_OFFLINE_REVIEW: '1', [ALLOW_FLAGS_ENV]: '1' })), /refuses/);
});

test('build-pages.sh builds in a cleared environment that cannot carry the lean exclusion-test override', () => {
  const script = readFileSync(new URL('../../../scripts/pages/build-pages.sh', import.meta.url), 'utf8');
  const call = script.slice(script.indexOf('env -i '), script.indexOf("bash -c 'npx --no -- tsc"));
  assert.ok(call.length > 0 && call.startsWith('env -i '));
  assert.doesNotMatch(call, new RegExp(ALLOW_FLAGS_ENV));
  assert.doesNotMatch(script, new RegExp(ALLOW_FLAGS_ENV));
});

test('a lean build admitted by the exclusion-test override is marked in its report; a normal lean build is not', () => {
  for (const override of [true, false]) {
    const dir = tmp();
    try {
      const publicDir = join(dir, 'public');
      mkdirSync(publicDir);
      const workerEvidence = [];
      const env = { GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean', ...(override ? { [ALLOW_FLAGS_ENV]: '1' } : {}) };
      const plugins = localBuildProfilePlugins({ env, publicDir, leanAppPath: join(dir, 'src', 'AppLean.tsx'), workerEvidence });
      const entry = plugins.find((p) => p.name === 'ghostpay-local-lean-entry');
      const output = plugins.find((p) => p.name === 'ghostpay-local-profile-output');
      const flagged = { env: { MODE: 'production', ...(override ? { VITE_GHOSTID_OFFLINE_REVIEW: '1', VITE_EMBED_IFRAME: 'true' } : {}) }, logger: { warn: () => {} } };
      entry.configResolved(flagged);
      localBuildProfilePlugins({ env, publicDir, leanAppPath: join(dir, 'src', 'AppLean.tsx'), workerEvidence, worker: true })
        .find((p) => p.name === 'ghostpay-local-profile-output').generateBundle({}, chunk(join(dir, 'src', 'lib', 'scanner.worker.ts'), 80, ['scan']));
      output.configResolved({ root: dir, build: { outDir: 'dist' } });
      const bundle = chunk(join(dir, 'src', 'AppLean.tsx'), 20, ['App']);
      output.generateBundle({}, bundle);
      output.writeBundle({}, bundle);
      const report = JSON.parse(readFileSync(join(dir, 'dist', 'ghostpay-lean-build.json'), 'utf8'));
      if (override) assert.deepEqual(report.exclusionTestOverride, ['VITE_GHOSTID_OFFLINE_REVIEW', 'VITE_EMBED_IFRAME']);
      else assert.equal(Object.hasOwn(report, 'exclusionTestOverride'), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('RT-G01 lean build refuses both RAILGUN variables, from a Vite env file or the process environment', () => {
  const values = { VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN: '1', VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256: 'ab'.repeat(32) };
  for (const [flag, value] of Object.entries(values)) {
    const refusal = new RegExp(`lean build refuses stopped-product activation flag.*${flag}`);
    const fromFile = () => leanEntry().configResolved({ env: { MODE: 'production', [flag]: value } });
    const fromProcess = () => leanEntry({ GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean', [flag]: value }).configResolved({ env: {} });
    assert.throws(fromFile, refusal, `${flag} from a Vite env file`);
    assert.throws(fromProcess, refusal, `${flag} from the process environment`);
  }
});
