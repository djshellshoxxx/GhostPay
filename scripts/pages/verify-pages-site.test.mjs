// node --test scripts/pages/verify-pages-site.test.mjs
// Negative and positive cases for the GitHub Pages site verifier. Fixtures are synthetic; no build is needed.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkHtml, checkLeanReport, checkManifestDir, checkText, sha256sums, verifySite } from './verify-pages-site.mjs';

const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' https: wss:; object-src 'none'; base-uri 'none'; form-action 'none'" />`;
const INDEX = `<!doctype html><html><head>${CSP}<link rel="icon" href="./favicon.svg"><script type="module" crossorigin src="./assets/index-abc.js"></script></head><body><aside class="gp-pages-mirror" aria-label="GitHub Pages mirror notice" id="gp-pages-mirror" lang="en" dir="ltr"><p><strong>GitHub Pages mirror.</strong></p></aside><div id="root"></div></body></html>`;
const REPORT = {
  format: 'ghostpay-lean-build/1',
  profile: 'lean',
  chunks: [{ fileName: 'assets/index-abc.js', modules: [{ id: 'src/main.tsx', renderedLength: 10 }] }],
  workers: [{ chunks: [{ fileName: 'assets/scanner.worker-x.js', modules: [{ id: 'src/lib/scanner.worker.ts', renderedLength: 5 }] }] }],
};

const sri = (text) => createHash('sha256').update(text).digest('base64');
function reader(script = 'document.title = 1;', style = 'body{margin:0}') {
  const csp = `default-src 'none'; script-src 'sha256-${sri(script)}'; style-src 'sha256-${sri(style)}'; connect-src 'none'; form-action 'none'; base-uri 'none'`;
  return `<!doctype html><head><meta http-equiv="Content-Security-Policy" content="${csp}"><style>${style}</style></head><body><form></form><script>${script}</script></body>`;
}
const READERS = ['recovery/ghostpay-offline-recovery.html', 'recovery/payment-journal-reader.html'];

function site(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-pages-'));
  const files = {
    '.nojekyll': '',
    'index.html': INDEX,
    'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    'build-info.json': JSON.stringify({ app: 'ghostpay-web', version: '0.1.0', commit: 'a'.repeat(40), manifestsSha256: 'd'.repeat(64) }),
    'assets/index-abc.js': 'console.log(1);',
    [READERS[0]]: reader(),
    [READERS[1]]: reader('const a = "<b onclick=x href=y>";'),
    ...extra,
  };
  for (const [rel, body] of Object.entries(files)) {
    if (body === null) continue;
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

test('a minimal lean site passes and SHA256SUMS lists every file sorted', (t) => {
  const dir = site();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { problems, files } = verifySite(dir, REPORT, { expectCommit: 'a'.repeat(40), expectManifestsSha256: 'd'.repeat(64) });
  assert.deepEqual(problems, []);
  const sums = sha256sums(dir, files).trim().split('\n');
  assert.equal(sums.length, files.length);
  assert.deepEqual(sums.map((l) => l.split('  ./')[1]), [...files].sort());
});

test('only the two offline recovery readers may carry an inline script, pinned by their own policy', (t) => {
  const check = (extra) => {
    const dir = site(extra);
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return verifySite(dir, REPORT).problems;
  };
  assert.deepEqual(check({}), []);
  assert.ok(check({ [READERS[1]]: null }).some((p) => p === `${READERS[1]}: offline recovery reader missing`));
  for (const other of ['recovery/other.html', 'payment-journal-reader.html']) {
    assert.ok(check({ [other]: reader() }).some((p) => p.includes(`${other}: inline <script> without src`)), other);
  }
  const good = reader();
  const cases = [
    [good.replace('document.title = 1;', 'document.title = 2;'), 'Content-Security-Policy'],
    [good.replace('body{margin:0}', 'body{margin:1px}'), 'Content-Security-Policy'],
    [good.replace("connect-src 'none'", 'connect-src https:'), 'Content-Security-Policy'],
    [good.replace('</body>', '<script>x()</script></body>'), 'exactly one inline <script>'],
    [good.replace('<script>', '<script src="./assets/index-abc.js">'), 'exactly one inline <script>'],
    [good.replace('</head>', '<style>a{}</style></head>'), 'exactly one inline <style>'],
    [good.replace('<head>', '<head><meta http-equiv="refresh" content="0;url=x">'), 'http-equiv'],
    [good.replace('<form>', '<form action="https://example.test/">'), 'outside its own script'],
    [good.replace('<form>', '<img src="./x.png"><form>'), 'outside its own script'],
    [good.replace('<form>', '<form onsubmit="x()">'), 'outside its own script'],
  ];
  for (const [html, needle] of cases) assert.ok(check({ [READERS[0]]: html }).some((p) => p.includes(needle)), needle);
});

test('reader links are added by the Pages build only: other servers answer a missing reader with the app page', () => {
  const source = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const help = source('../../apps/web/help.html');
  const build = source('./build-pages.sh');
  const slot = '<span id="gp-reader-downloads"></span>';
  assert.ok(help.includes(slot) && build.includes(slot));
  assert.doesNotMatch(help, /href="\.\/recovery\//);
  for (const rel of READERS) assert.ok(build.includes(`href="./${rel}" download`), rel);
});

test('missing .nojekyll, index.html or build-info.json fails', (t) => {
  const dir = site({ '.nojekyll': null, 'index.html': null, 'build-info.json': null });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { problems } = verifySite(dir, REPORT);
  assert.ok(problems.some((p) => p.includes('.nojekyll')));
  assert.ok(problems.some((p) => p.includes('index.html missing')));
  assert.ok(problems.some((p) => p.includes('build-info.json missing')));
});

test('source maps, _headers, lean evidence, unknown extensions and symlinks are refused', (t) => {
  const dir = site({ 'assets/index-abc.js.map': '{}', '_headers': '/*\n  X-Frame-Options: DENY', 'ghostpay-lean-build.json': '{}', 'tool.exe': 'MZ' });
  symlinkSync('/etc/passwd', join(dir, 'link.txt'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { problems } = verifySite(dir, REPORT);
  for (const needle of ['source map', '_headers: must not be published', 'ghostpay-lean-build.json: must not be published', 'tool.exe: extension', 'link.txt: symlink']) {
    assert.ok(problems.some((p) => p.includes(needle)), needle);
  }
});

test('index.html without the mirror banner fails', (t) => {
  const dir = site({ 'index.html': INDEX.replace(/<aside class="gp-pages-mirror"[^]*?<\/aside>/, '') });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.ok(verifySite(dir, REPORT).problems.some((p) => p.includes('mirror banner missing')));
});

test('commit and manifest digest must match the approved build', (t) => {
  const dir = site();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { problems } = verifySite(dir, REPORT, { expectCommit: 'b'.repeat(40), expectManifestsSha256: 'e'.repeat(64) });
  assert.ok(problems.some((p) => p.includes('commit')));
  assert.ok(problems.some((p) => p.includes('manifest digest')));
});

test('HTML: CSP is required and script-src must be self or none', () => {
  assert.ok(checkHtml('a.html', '<html></html>').some((p) => p.includes('missing meta Content-Security-Policy')));
  const loose = INDEX.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'");
  assert.ok(checkHtml('a.html', loose).some((p) => p.includes('script-src')));
  const none = INDEX.replace("script-src 'self'", "script-src 'none'");
  assert.deepEqual(checkHtml('a.html', none), []);
});

test('HTML: inline scripts, handlers, <base> and absolute or external resource references are refused', () => {
  const cases = [
    [INDEX.replace('</body>', '<script>alert(1)</script></body>'), 'inline <script>'],
    [INDEX.replace('<div id="root">', '<div id="root" onclick="x()">'), 'inline event handler'],
    [INDEX.replace('<head>', '<head><base href="/">'), '<base>'],
    [INDEX.replace('./assets/index-abc.js', '/GhostPay/assets/index-abc.js'), 'non-relative reference'],
    [INDEX.replace('./favicon.svg', 'https://cdn.example/favicon.svg'), 'non-relative reference'],
    [INDEX.replace('./favicon.svg', '//cdn.example/favicon.svg'), 'non-relative reference'],
    [INDEX.replace('./favicon.svg', 'javascript:alert(1)'), 'reference with scheme'],
    [INDEX.replace('</body>', '<a href="https://example.org/" target="_blank">x</a></body>'), 'rel=noopener'],
  ];
  for (const [html, needle] of cases) assert.ok(checkHtml('x.html', html).some((p) => p.includes(needle)), needle);
  // External plain navigation links are allowed (help pages cite specifications).
  assert.deepEqual(checkHtml('x.html', INDEX.replace('</body>', '<a href="https://eips.ethereum.org/EIPS/eip-5564" rel="noopener noreferrer">EIP</a></body>')), []);
});

test('HTML: commented CSP is not an active browser policy', () => {
  const commented = INDEX.replace(CSP, `<!-- ${CSP} -->`);
  assert.ok(checkHtml('x.html', commented).some((p) => p.includes('missing meta Content-Security-Policy')));
});

test('HTML: external script and image refs are refused regardless of attribute quoting', () => {
  for (const html of [
    INDEX.replace('src="./assets/index-abc.js"', "src='https://cdn.example.org/payload.js'"),
    INDEX.replace('href="./favicon.svg"', 'href=//cdn.example.org/favicon.svg'),
    INDEX.replace('src="./assets/index-abc.js"', 'src=/OtherSite/assets/index.js'),
  ]) {
    assert.ok(checkHtml('x.html', html).some((p) => p.includes('non-relative reference')));
  }
  assert.deepEqual(checkHtml('x.html', INDEX.replace('src="./assets/index-abc.js"', "src='./assets/index-abc.js'")), []);
});

test('HTML: comments cannot introduce fake scripts and single-quoted blank targets require noopener', () => {
  assert.deepEqual(checkHtml('x.html', `${INDEX}<!-- <script>alert('comment only')</script> -->`), []);
  const bad = INDEX.replace('</body>', "<a href='https://example.org/' target='_blank'>x</a></body>");
  assert.ok(checkHtml('x.html', bad).some((p) => p.includes('rel=noopener')));
  assert.deepEqual(checkHtml('x.html', bad.replace("target='_blank'", "target='_blank' rel='noopener noreferrer'")), []);
});

test('secret-shaped strings and public anvil keys are refused; curve constants are not', () => {
  assert.ok(checkText('a.js', 'k="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"').length > 0);
  assert.ok(checkText('a.js', 'u="https://mainnet.infura.io/v3/0123456789abcdef0123456789abcdef"').length > 0);
  assert.ok(checkText('a.js', 'u="https://eth-mainnet.g.alchemy.com/v2/abcdefghijklmnopqrstuvwxyz012345"').length > 0);
  assert.ok(checkText('a.js', `t="ghp_${'A'.repeat(36)}"`).length > 0);
  assert.ok(checkText('a.js', `-----BEGIN EC PRIVATE ${'KEY'}-----`).length > 0); // split: see scripts/scan-secrets.sh
  // secp256k1 group order: a 64-hex constant that every bundle legitimately contains.
  assert.deepEqual(checkText('a.js', 'n=0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n'), []);
});

test('lean report: wrong profile, missing workers and excluded modules fail', () => {
  assert.ok(checkLeanReport({ ...REPORT, profile: 'full' }).some((p) => p.includes('lean profile')));
  assert.ok(checkLeanReport({ ...REPORT, workers: [] }).some((p) => p.includes('worker evidence')));
  for (const id of ['../../apps/relayer/src/server.ts', 'src/features/btc/BtcView.tsx', 'src/features/solana/x.ts', 'src/features/tron/x.ts', 'src/features/policy/PolicyView.tsx', 'src/features/future/p14-shielded/ShieldedPoolDisclosure.tsx', '../../packages/policy-scheme/dist/index.js', '../../node_modules/@ghostpay/chain-solana/dist/index.js', 'node:fs',
    '../../node_modules/@ghostpay/pool-prover/dist/worker.js', '../../packages/pool-sdk/dist/index.js',
    '../../node_modules/snarkjs/build/browser.esm.js', '../../node_modules/ffjavascript/build/browser.esm.js',
    '../../node_modules/r1csfile/node_modules/ffjavascript/src/f1field.js', '../../node_modules/wasmcurves/index.js',
    '../../node_modules/wasmbuilder/index.js', '../../node_modules/fastfile/src/fastfile.js', '../../node_modules/r1csfile/src/r1csfile.js',
    '../../node_modules/@iden3/binfileutils/src/binfileutils.js', '../../node_modules/@iden3/bigarray/src/bigarray.js']) {
    const bad = { ...REPORT, chunks: [{ fileName: 'a.js', modules: [{ id, renderedLength: 1 }] }] };
    assert.ok(checkLeanReport(bad).some((p) => p.includes('excluded module')), id);
  }
  // Dormant confidential amounts (P13) and its FHE SDK must never be bundled into the Pages site (#844 review V10 INFO-4).
  for (const id of ['../../packages/confidential-amounts/dist/index.js', '../../node_modules/@ghostpay/confidential-amounts/dist/payment.js', '../../node_modules/@zama-fhe/sdk/dist/esm/index.js']) {
    const bad = { ...REPORT, chunks: [{ fileName: 'a.js', modules: [{ id, renderedLength: 1 }] }] };
    assert.ok(checkLeanReport(bad).some((p) => p.includes('excluded module')), id);
  }
  // Names that merely contain an excluded package name are not excluded.
  for (const id of ['../../node_modules/snarkjs-types/index.js', '../../node_modules/my-ffjavascript/index.js', 'src/lib/wasmcurvesNote.ts', '../../node_modules/fastfile-lite/index.js', '../../node_modules/@iden3/js-crypto/index.js']) {
    assert.deepEqual(checkLeanReport({ ...REPORT, chunks: [{ fileName: 'a.js', modules: [{ id, renderedLength: 1 }] }] }), [], id);
  }
  // A tree-shaken (zero-length) reference is not rendered code.
  assert.deepEqual(checkLeanReport({ ...REPORT, chunks: [{ fileName: 'a.js', modules: [{ id: 'src/features/btc/x.ts', renderedLength: 0 }] }] }), []);
});

test('manifests: testnets only; mainnet chain ids fail closed', () => {
  assert.deepEqual(checkManifestDir(['README.md']), { problems: [], chainIds: [] });
  assert.deepEqual(checkManifestDir(['84532.json', '11155111.json']).chainIds, [84532, 11155111].sort((a, b) => a - b));
  for (const id of [1, 8453, 10, 42161, 137, 56, 43114, 31337]) {
    assert.ok(checkManifestDir([`${String(id)}.json`]).problems.length === 1, String(id));
  }
});

test('HTML: comment and script scanning is spec-shaped and fails closed (no single-pass regex bypass)', () => {
  const evil = '<script>alert(1)</script>';
  const flagged = (html, needle) => assert.ok(checkHtml('x.html', html).some((p) => p.includes(needle)), `${needle} :: ${html.slice(0, 60)}`);
  // `<!-->` and `<!--->` are empty comments for a browser; a lazy `<!--...-->` regex would hide the script after them.
  flagged(`${INDEX}<!--> ${evil} -->`, 'inline <script>');
  flagged(`${INDEX}<!---> ${evil} -->`, 'inline <script>');
  // `--!>` also closes a comment in browsers.
  flagged(`${INDEX}<!-- x --!> ${evil}`, 'inline <script>');
  // Re-formed comment opener after one strip pass must not make the verifier see a "comment" that browsers do not.
  flagged(`${INDEX}<!<!--  -->--> ${evil}`, 'inline <script>');
  flagged(`${INDEX}<<!---->!-- x --> ${evil} <!-- y -->`, 'inline <script>');
  // Unterminated comment: fail closed.
  flagged(`${INDEX}<!-- never closed ${evil}`, 'unterminated');
  // Script end tags per HTML spec: `</script` + whitespace, `/` or `>`; case-insensitive.
  for (const end of ['</script >', '</SCRIPT\n>', '</script foo="bar">', '</script\t\n bar>', '</script/>', '</ScRiPt>']) {
    flagged(INDEX.replace('</body>', `<script>alert(1)${end}</body>`), 'inline <script>');
    // The element must end at the end tag: a remote ref after it is still scanned.
    flagged(INDEX.replace('</body>', `<script src="./a.js">${end}<img src="https://evil.example/x.png"></body>`), 'non-relative reference');
    flagged(INDEX.replace('</body>', `<script src="./a.js">alert(1)${end}</body>`), 'inline body');
  }
  // Unterminated script at EOF: fail closed.
  flagged(`${INDEX}<script src="./a.js">alert(1)`, 'unterminated');
  flagged(`${INDEX}<script src="./a.js"`, 'unterminated');
  // `>` inside a quoted attribute does not end the open tag.
  flagged(INDEX.replace('</body>', '<script data-x="a>b">alert(1)</script></body>'), 'inline <script>');
  // Comment text inside a script body is not a comment start for the verifier.
  flagged(INDEX.replace('</body>', '<script src="./a.js"><!-- </script><img src="https://evil.example/x.png"> -->'), 'non-relative reference');
  // Still-accepted shapes.
  assert.deepEqual(checkHtml('x.html', `${INDEX}<!-- a --><!---->< !-- not a comment --><!-- <script>x</script> -->`.replace('< !-- not a comment -->', '')), []);
  assert.deepEqual(checkHtml('x.html', INDEX.replace('</script>', '</SCRIPT >')), []);
});

test('HTML: CSP meta parsing handles single quotes, reversed attributes, unquoted tokens, and multiple CSP tags', () => {
  const singleQuotedLoose = INDEX.replace(
    CSP,
    `<meta http-equiv='Content-Security-Policy' content="default-src 'self'; script-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'">`,
  );
  assert.ok(checkHtml('x.html', singleQuotedLoose).some((p) => p.includes('script-src')));

  const reversedAttrLoose = INDEX.replace(
    CSP,
    `<meta content="default-src 'self'; script-src 'unsafe-eval'; object-src 'none'; base-uri 'none'" http-equiv="Content-Security-Policy">`,
  );
  assert.ok(checkHtml('x.html', reversedAttrLoose).some((p) => p.includes('script-src')));

  const unquotedHttpEquiv = INDEX.replace(
    CSP,
    `<meta http-equiv=Content-Security-Policy content="default-src 'self'; script-src 'unsafe-inline'; object-src 'none'; base-uri 'none'">`,
  );
  assert.ok(checkHtml('x.html', unquotedHttpEquiv).some((p) => p.includes('script-src')));

  const secondLoose = INDEX.replace(
    CSP,
    `${CSP}<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'">`,
  );
  assert.ok(checkHtml('x.html', secondLoose).some((p) => p.includes('script-src')));

  const validReversedSingle = INDEX.replace(
    CSP,
    `<meta content="default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'" http-equiv='Content-Security-Policy' />`,
  );
  assert.deepEqual(checkHtml('x.html', validReversedSingle), []);
});

test('lean report: normalizes traversal, virtual, file URL, query/hash, and checks paused/excluded modules and renderedLength', () => {
  for (const id of [
    '../../packages/core/../confidential-amounts/dist/index.js',
    'file:///repo/packages/policy-scheme/dist/index.js',
    '\0node:fs',
    'virtual:node:crypto?raw',
    'browser-external:node:buffer',
    '../../packages/confidential-contracts/dist/index.js',
    '../../packages/chain-evm-extra/dist/index.js',
    '../../packages/payer-hiding-contracts/dist/index.js',
    '../../node_modules/@railgun-community/wallet/dist/index.js',
    '../../node_modules/@0xbow/privacy-pools-core-sdk/dist/index.js',
    '../../node_modules/@fhevm/sdk/dist/index.js',
    '../../node_modules/tfhe/tfhe.js',
    '../../node_modules/node-tfhe/index.js',
    '../../node_modules/tkms/index.js',
    '../../node_modules/fhevmjs/lib/index.js',
    '../../node_modules/poseidon-lite/index.js',
    '../../node_modules/@zk-kit/imt/dist/index.js',
    '../../node_modules/circomlib/src/poseidon.js',
    '../../node_modules/.pnpm/@zama-fhe+sdk@1.0.0/node_modules/@zama-fhe/sdk/index.js',
    '../../packages/confidential-amounts/dist/index.js?v=1#top',
  ]) {
    const bad = { ...REPORT, chunks: [{ fileName: 'a.js', modules: [{ id, renderedLength: 1 }] }] };
    assert.ok(checkLeanReport(bad).some((p) => p.includes('excluded module')), id);
  }

  for (const badLen of [undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, '10']) {
    const bad = { ...REPORT, chunks: [{ fileName: 'a.js', modules: [{ id: 'src/main.tsx', renderedLength: badLen }] }] };
    assert.ok(checkLeanReport(bad).some((p) => p.includes('renderedLength')), String(badLen));
  }
});

test('HTML: a CSP meta tag that a browser ignores counts as missing', () => {
  const policy = `content="default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'"`;
  for (const tag of [
    `<meta http-equiv=" Content-Security-Policy" ${policy}>`,
    `<meta http-equiv="Content-Security-Policy " ${policy}>`,
    `<meta http-equiv="Content-Security-Policy\u00a0" ${policy}>`,
    `<meta http-equiv\u00a0="Content-Security-Policy" ${policy}>`,
    `<meta\u00a0http-equiv="Content-Security-Policy" ${policy}>`,
    `<meta http-equiv="x" http-equiv="Content-Security-Policy" ${policy}>`,
    `<meta http-equiv="x>" ${policy} data-x='http-equiv="Content-Security-Policy"'>`,
  ]) {
    assert.ok(checkHtml('x.html', INDEX.replace(CSP, tag)).some((p) => p.includes('missing meta Content-Security-Policy')), tag);
  }
  for (const tag of [
    `<META\n\tHTTP-EQUIV = 'content-security-policy'\f${policy}/>`,
    `<meta data-x="a>b" http-equiv=Content-Security-Policy ${policy}>`,
  ]) {
    assert.deepEqual(checkHtml('x.html', INDEX.replace(CSP, tag)), [], tag);
  }
});

test('HTML: malformed meta tags are read like a browser reads them and never stall the check', () => {
  // A child process, because a loop that never ends would also block an in-process test timeout.
  const child = (html) => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { checkHtml } from ${JSON.stringify(new URL('./verify-pages-site.mjs', import.meta.url).href)};
       console.log(JSON.stringify(JSON.parse(process.argv[1]).map((h) => checkHtml('x.html', h))));`,
      JSON.stringify(html)], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(run.status, 0, run.stderr || String(run.error ?? run.signal));
    return JSON.parse(run.stdout).map((problems) => problems.some((p) => p.includes('missing meta Content-Security-Policy')));
  };
  const tags = ['<meta charset="utf-8"">', '<meta x==">">', '<meta content=a="x>y">', '<meta =>', '<meta x=>', '<meta "\'>'];
  assert.deepEqual(child(tags.map((tag) => INDEX.replace(CSP, `${tag}${CSP}`))), tags.map(() => false));
  const without = [...tags.map((tag) => INDEX.replace(CSP, tag)), '<meta', '<meta ', '<meta x', '<meta x=', '<meta x="', '<meta x="y"'];
  assert.deepEqual(child(without), without.map(() => true));
});

test('lean report: an excluded module below a directory named with # or ? is still found', () => {
  for (const id of ['../../vendor/#1/node_modules/snarkjs/main.js', '../../vendor/a?b/node_modules/snarkjs/main.js']) {
    const bad = { ...REPORT, chunks: [{ fileName: 'a.js', modules: [{ id, renderedLength: 1 }] }] };
    assert.ok(checkLeanReport(bad).some((p) => p.includes('excluded module')), id);
  }
});
