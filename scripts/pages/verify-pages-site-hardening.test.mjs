import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkHtml, checkLeanReport } from './verify-pages-site.mjs';

const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' https: wss:; object-src 'none'; base-uri 'none'; form-action 'none'" />`;
const INDEX = `<!doctype html><html><head>${CSP}<link rel="icon" href="./favicon.svg"><script type="module" crossorigin src="./assets/index-abc.js"></script></head><body><aside class="gp-pages-mirror" aria-label="GitHub Pages mirror notice" id="gp-pages-mirror" lang="en" dir="ltr"><p><strong>GitHub Pages mirror.</strong></p></aside><div id="root"></div></body></html>`;

test('checkHtml rejects broadened default-src, script-src-elem overrides, and reversed/duplicate CSP metas', () => {
  const wideDefault = INDEX.replace("default-src 'self'", "default-src 'self' 'unsafe-inline'");
  assert.ok(checkHtml('a.html', wideDefault).some((p) => p.includes("exact default-src 'self'")));

  const elemOverride = INDEX.replace("script-src 'self'", "script-src 'self'; script-src-elem 'unsafe-inline'");
  assert.ok(checkHtml('a.html', elemOverride).some((p) => p.includes('script-src-elem')));

  const duplicateBad = INDEX.replace('</head>', `<meta content="default-src 'self'; script-src 'unsafe-inline'; object-src 'none'; base-uri 'none'" http-equiv='Content-Security-Policy'></head>`);
  assert.ok(checkHtml('a.html', duplicateBad).some((p) => p.includes('script-src')));

  const singleQuotedGood = INDEX.replace(CSP, `<meta content="default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'" http-equiv='Content-Security-Policy'>`);
  assert.deepEqual(checkHtml('a.html', singleQuotedGood), []);
});

test('checkHtml rejects data-src script bypass, entity-encoded javascript:, whitespace-split schemes, srcset/xlink:href/refresh', () => {
  const cases = [
    [INDEX.replace('src="./assets/index-abc.js"', 'data-src="./assets/index-abc.js"'), 'inline <script>'],
    [INDEX.replace('./favicon.svg', '&#106;avascript:alert(1)'), 'reference with scheme'],
    [INDEX.replace('./favicon.svg', 'java&#x09;script:alert(1)'), 'reference with scheme'],
    [INDEX.replace('</body>', '<svg><image xlink:href="https://evil.example/x.svg"/></svg></body>'), 'non-relative reference'],
    [INDEX.replace('</body>', '<img srcset="./ok.png 1x, https://evil.example/x.png 2x"></body>'), 'non-relative reference'],
    [INDEX.replace('</head>', '<meta http-equiv="refresh" content="0;url=https://evil.example/"></head>'), 'non-relative reference'],
    [INDEX.replace('</body>', '<form action="https://evil.example/"></form></body>'), 'non-relative reference'],
  ];
  for (const [html, needle] of cases) {
    const probs = checkHtml('x.html', html);
    assert.ok(probs.some((p) => p.includes(needle)), `expected "${needle}" in: ${probs.join('; ')}`);
  }
});

test('checkLeanReport fails closed on missing worker chunks, empty module lists, and missing renderedLength', () => {
  const base = { format: 'ghostpay-lean-build/1', profile: 'lean', chunks: [{ fileName: 'a.js', modules: [{ id: 'src/main.tsx', renderedLength: 1 }] }] };
  assert.ok(checkLeanReport({ ...base, workers: [{}] }).some((p) => /worker 0 has no chunks/.test(p)));
  assert.ok(checkLeanReport({ ...base, workers: [{ chunks: [{ fileName: 'w.js', modules: [] }] }] }).some((p) => /no module list/.test(p)));
  assert.ok(checkLeanReport({ ...base, workers: [{ chunks: [{ fileName: 'w.js', modules: [{ id: 'packages/pool-sdk/a.js' }] }] }] }).some((p) => /missing or malformed renderedLength/.test(p)));
});

import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifySite } from './verify-pages-site.mjs';

test('checkHtml rejects backslash URLs, slash-separated event handlers, and iframe srcdoc', () => {
  const cases = [
    [INDEX.replace('./assets/index-abc.js', '\\\\evil.example/x.js'), 'non-relative reference'],
    [INDEX.replace('./favicon.svg', '/\\\\evil.example/a.png'), 'non-relative reference'],
    [INDEX.replace('</body>', '<img/onerror=alert(1)></body>'), 'inline event handler'],
    [INDEX.replace('</body>', '<svg/onload=alert(1)></svg></body>'), 'inline event handler'],
    [INDEX.replace('</body>', '<iframe srcdoc="<script>alert(1)</script>"></iframe></body>'), 'iframe srcdoc'],
  ];
  for (const [html, needle] of cases) {
    const probs = checkHtml('x.html', html);
    assert.ok(probs.some((p) => p.includes(needle)), `expected "${needle}" in: ${probs.join('; ')}`);
  }
});

test('checkLeanReport rejects exclusionTestOverride, zero rendered app/worker modules, and non-array publicCopied', () => {
  const base = {
    format: 'ghostpay-lean-build/1',
    profile: 'lean',
    chunks: [{ fileName: 'assets/a.js', modules: [{ id: 'src/main.tsx', renderedLength: 10 }] }],
    workers: [{ chunks: [{ fileName: 'assets/w.js', modules: [{ id: 'src/lib/scanner.worker.ts', renderedLength: 5 }] }] }],
    publicCopied: [],
  };
  assert.ok(checkLeanReport({ ...base, exclusionTestOverride: ['VITE_FOO'] }).some((p) => /exclusionTestOverride/.test(p)));
  assert.ok(checkLeanReport({ ...base, chunks: [{ fileName: 'assets/a.js', modules: [{ id: 'src/main.tsx', renderedLength: 0 }] }] }).some((p) => /no rendered application module evidence/.test(p)));
  assert.ok(checkLeanReport({ ...base, workers: [{ chunks: [{ fileName: 'assets/w.js', modules: [{ id: 'src/lib/scanner.worker.ts', renderedLength: 0 }] }] }] }).some((p) => /no rendered Worker module evidence/.test(p)));
  assert.ok(checkLeanReport({ ...base, publicCopied: 'bad' }).some((p) => /publicCopied/.test(p)));
});

test('verifySite refuses symlinked root, CSS/legacy sourceMappingURL comments, and non-object build-info.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-pages-hardening-'));
  try {
    const site = join(dir, 'site');
    const link = join(dir, 'site-link');
    mkdirSync(join(site, 'assets'), { recursive: true });
    symlinkSync(site, link);
    writeFileSync(join(site, '.nojekyll'), '');
    writeFileSync(join(site, 'index.html'), INDEX);
    writeFileSync(join(site, 'build-info.json'), 'null');
    writeFileSync(join(site, 'assets', 'index-abc.js'), 'export const x = 1;\n//@ sourceMappingURL=x.js.map\n');
    writeFileSync(join(site, 'assets', 'app.css'), 'body{}\n/*# sourceMappingURL=app.css.map */\n');
    const report = {
      format: 'ghostpay-lean-build/1',
      profile: 'lean',
      chunks: [{ fileName: 'assets/index-abc.js', modules: [{ id: 'src/main.tsx', renderedLength: 10 }] }],
      workers: [{ chunks: [{ fileName: 'assets/w.js', modules: [{ id: 'src/w.ts', renderedLength: 5 }] }] }],
    };
    assert.ok(verifySite(link, report).problems.some((p) => /symlink/.test(p)));
    const probs = verifySite(site, report).problems;
    assert.ok(probs.some((p) => p.includes('assets/index-abc.js: sourceMappingURL')), probs.join('; '));
    assert.ok(probs.some((p) => p.includes('assets/app.css: sourceMappingURL')), probs.join('; '));
    assert.ok(probs.some((p) => p.includes('build-info.json: not an object')), probs.join('; '));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
