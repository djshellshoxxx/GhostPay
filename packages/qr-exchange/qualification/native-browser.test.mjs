// node --test packages/qr-exchange/qualification/native-browser.test.mjs
// Pure-helper tests for the native-browser qualification runner (no browser, no network).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  STATUS_VALUES,
  Y4M_H,
  Y4M_W,
  buildY4m,
  classifyRequestUrl,
  contentType,
  findNodeModule,
  mapStaticPath,
  parseArgs,
  qrLumaFrame,
  quantile,
  redactUrl,
  renderMatrixMarkdown,
  slope,
  summarize,
} from './native-browser/lib.mjs';

test('parseArgs defaults and options', () => {
  const d = parseArgs([]);
  assert.deepEqual(d.engines, ['chromium', 'firefox', 'webkit']);
  assert.equal(d.lifecycle, 1000);
  assert.equal(d.lifecycleOther, 400);
  assert.equal(d.dist, undefined);
  assert.equal(d.lifecycleVariant, 'library');
  const o = parseArgs(['--engines', 'webkit,chromium,webkit', '--lifecycle', '5', '--lifecycle-other', '0', '--skip-build', '--only', 'f1,h', '--dist', '/x/dist', '--lifecycle-variant', 'raw']);
  assert.equal(o.lifecycleVariant, 'raw');
  assert.deepEqual(o.engines, ['webkit', 'chromium']);
  assert.equal(o.lifecycle, 5);
  assert.equal(o.lifecycleOther, 0);
  assert.equal(o.skipBuild, true);
  assert.deepEqual(o.only, ['f1', 'h']);
  assert.equal(o.dist, '/x/dist');
});

test('parseArgs rejects bad input', () => {
  assert.throws(() => parseArgs(['--engines', 'edge']), /unknown engine/);
  assert.throws(() => parseArgs(['--engines', '']), /needs/);
  assert.throws(() => parseArgs(['--lifecycle', '-1']), /integer/);
  assert.throws(() => parseArgs(['--lifecycle', '1.5']), /integer/);
  assert.throws(() => parseArgs(['--lifecycle', '999999']), /must be/);
  assert.throws(() => parseArgs(['--lifecycle']), /needs a value/);
  assert.throws(() => parseArgs(['--lifecycle', '--skip-build']), /needs a value/);
  assert.throws(() => parseArgs(['--lifecycle-variant', 'fast']), /unknown lifecycle variant/);
  assert.throws(() => parseArgs(['--nope']), /unknown option/);
});

test('mapStaticPath stays inside its mount', () => {
  const root = mkdtempSync(join(tmpdir(), 'nb-test-'));
  try {
    mkdirSync(join(root, 'a'));
    writeFileSync(join(root, 'a', 'x.js'), '1');
    const mounts = [{ prefix: '/dist/', dir: join(root, 'a') }, { prefix: '/', dir: root }];
    assert.equal(mapStaticPath('/dist/x.js', mounts), join(root, 'a', 'x.js'));
    assert.equal(mapStaticPath('/a/x.js', mounts), join(root, 'a', 'x.js'));
    for (const bad of ['/dist/../x.js', '/dist/%2e%2e/x.js', '/dist/..%2fx.js', '/dist/a%5cb', '/dist/a\\b', '/dist/', '/dist/x%00.js', '/../etc/passwd', 'dist/x.js', '/dist/%zz']) {
      assert.equal(mapStaticPath(bad, mounts), null, bad);
    }
    assert.equal(mapStaticPath('/%2e%2e/etc/passwd', mounts), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('contentType serves only known extensions', () => {
  assert.match(contentType('a/b.mjs'), /javascript/);
  assert.match(contentType('x.html'), /html/);
  assert.equal(contentType('x.exe'), undefined);
  assert.equal(contentType('noext'), undefined);
});

test('findNodeModule walks up and misses cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'nb-test-'));
  try {
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(root, 'p', 'q'), { recursive: true });
    assert.equal(findNodeModule('pkg', join(root, 'p', 'q')), join(root, 'node_modules', 'pkg'));
    assert.equal(findNodeModule('definitely-not-here-xyz', join(root, 'p')), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('classifyRequestUrl counts only non-local network schemes as external', () => {
  const c = { port: 4321, aliasHosts: ['insecure.test'] };
  assert.equal(classifyRequestUrl('http://127.0.0.1:4321/dist/camera.js', c), 'local');
  assert.equal(classifyRequestUrl('http://insecure.test:4321/', c), 'local');
  assert.equal(classifyRequestUrl('http://127.0.0.1:9999/', c), 'external');
  assert.equal(classifyRequestUrl('http://evil.test:4321/', c), 'external');
  assert.equal(classifyRequestUrl('https://127.0.0.1:4321/', c), 'external');
  assert.equal(classifyRequestUrl('ws://127.0.0.1:4321/', c), 'local');
  assert.equal(classifyRequestUrl('https://example.com/x', c), 'external');
  assert.equal(classifyRequestUrl('data:text/plain,hi', c), 'non-network');
  assert.equal(classifyRequestUrl('blob:http://127.0.0.1:4321/uuid', c), 'non-network');
  assert.equal(classifyRequestUrl('not a url', c), 'external');
  assert.equal(redactUrl('https://example.com/secret?a=b#c'), 'https://example.com');
  assert.equal(redactUrl('nope'), '(unparseable)');
});

test('buildY4m has a valid header, frame count and size', () => {
  const size = 21;
  const dark = Array.from({ length: size * size }, (_, i) => i % 3 === 0);
  const m = { size, version: 1, dark };
  const luma = qrLumaFrame(m);
  assert.equal(luma.length, Y4M_W * Y4M_H);
  assert.ok(luma.includes(16) && luma.includes(235), 'both dark and light pixels present');
  const buf = buildY4m([m, m], { framesPerCode: 3, blankFrames: 1 });
  const header = `YUV4MPEG2 W${Y4M_W} H${Y4M_H} F10:1 Ip A1:1 C420jpeg\n`;
  assert.equal(buf.subarray(0, header.length).toString('ascii'), header);
  const frameBytes = 'FRAME\n'.length + Y4M_W * Y4M_H * 1.5;
  assert.equal(buf.length, header.length + frameBytes * (2 * (3 + 1)));
  assert.throws(() => buildY4m([]), /1\.\.64/);
  assert.throws(() => buildY4m(Array.from({ length: 65 }, () => m)), /1\.\.64/);
});

test('quantile and slope', () => {
  assert.equal(quantile([3, 1, 2], 0), 1);
  assert.equal(quantile([3, 1, 2], 1), 3);
  assert.equal(quantile([3, 1, 2], 0.5), 2);
  assert.equal(quantile([1, 2], 0.5), 1.5);
  assert.ok(Number.isNaN(quantile([], 0.5)));
  assert.equal(slope([0, 1, 2, 3], [5, 7, 9, 11]), 2);
  assert.ok(Number.isNaN(slope([1], [1])));
  assert.ok(Number.isNaN(slope([2, 2, 2], [1, 2, 3])));
});

test('summarize counts statuses and rejects invalid ones', () => {
  const checks = [
    { id: 'a', engines: { x: { status: 'pass' }, y: { status: 'unavailable' } } },
    { id: 'b', engines: { x: { status: 'fail' }, y: { status: 'not-applicable' } } },
    { id: 'c', engines: { x: { status: 'pass' } } },
  ];
  const s = summarize(checks, ['x', 'y']);
  assert.deepEqual(s.perEngine.x, { pass: 2, fail: 1, unavailable: 0, 'not-applicable': 0 });
  assert.deepEqual(s.perEngine.y, { pass: 0, fail: 0, unavailable: 1, 'not-applicable': 1 });
  assert.equal(s.overall.pass + s.overall.fail + s.overall.unavailable + s.overall['not-applicable'], 5);
  assert.deepEqual([...STATUS_VALUES].sort(), ['fail', 'not-applicable', 'pass', 'unavailable']);
  assert.throws(() => summarize([{ id: 'z', engines: { x: { status: 'skipped' } } }], ['x']), /invalid status/);
});

test('renderMatrixMarkdown never renders unavailable as pass', () => {
  const checks = [
    { id: 'a1', title: 'feature', req: 'a', engines: { x: { status: 'unavailable', notes: 'no engine' }, y: { status: 'pass', fidelity: 'SUBSTITUTE', notes: 'ok' } } },
  ];
  const report = {
    generatedAt: 'now', date: '2026-12-09', source: { sha: 'abc' }, command: 'cmd', playwright: '1.64.1', os: 'linux', engineOrder: ['x', 'y'],
    engines: { x: { browserName: 'X', version: undefined, headless: true, unavailableReason: 'launch failed' }, y: { browserName: 'Y', version: '1', headless: true, cameraSource: 'canvas' } },
    totals: summarize(checks, ['x', 'y']), checks, limitations: ['not a phone'],
    network: { externalRequests: 0, localRequests: 3, controlAttempted: 1, controlBlocked: 1 },
  };
  const md = renderMatrixMarkdown(report);
  assert.match(md, /\| `a1` feature \| a \| UNAVAILABLE \| PASS \(SUBSTITUTE\) \|/);
  assert.match(md, /UNAVAILABLE: launch failed/);
  assert.match(md, /NOT iOS Safari/);
  assert.match(md, /External \(non-localhost\) requests[^\n]*\*\*0\*\*/);
});
