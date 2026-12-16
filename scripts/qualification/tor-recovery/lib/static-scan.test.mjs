// node --test scripts/qualification/tor-recovery/lib/static-scan.test.mjs
// Positive controls for the static independence scan: every way a single-file page can depend on a remote host or
// a hosted GhostPay origin must be reported, and a self-contained page must scan clean.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { scanStaticArtifact } from './static-scan.mjs';

const sha = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const page = ({ head = '', body = '', script = 'document.title = "x";', style = 'body{margin:0}' } = {}) => {
  const csp = `default-src 'none'; script-src ${sha(script)}; style-src ${sha(style)}; connect-src 'none'; form-action 'none'; base-uri 'none'`;
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${csp}">${head}<style>${style}</style></head><body>${body}<script>${script}</script></body></html>`;
};

test('a self-contained page has no external references, no network API use and a matching CSP', () => {
  const r = scanStaticArtifact(page({ body: '<a href="#top">top</a><form id="f"><input type="file"></form>' }));
  assert.deepEqual(r.externalReferences, []);
  assert.deepEqual(r.networkApis, []);
  assert.deepEqual(r.csp.problems, []);
  assert.equal(r.csp.scriptHashMatches, true);
  assert.equal(r.csp.styleHashMatches, true);
});

test('every URL-bearing element and attribute form is reported', () => {
  const cases = {
    'script src': '<script src="https://cdn.example/x.js"></script>',
    'link href': '<link rel="stylesheet" href="//cdn.example/x.css">',
    img: '<img src="https://img.example/p.png">',
    'img srcset': '<img srcset="https://img.example/p.png 2x">',
    iframe: '<iframe src="https://frame.example/"></iframe>',
    'anchor to hosted app': '<a href="https://ghostpay.github.io/app/">open the app</a>',
    'form action': '<form action="https://collect.example/"></form>',
    'formaction button': '<button formaction="https://collect.example/">go</button>',
    'meta refresh': '<meta http-equiv="refresh" content="0;url=https://elsewhere.example/">',
    base: '<base href="https://base.example/">',
    object: '<object data="https://o.example/x"></object>',
    embed: '<embed src="https://e.example/x">',
    ping: '<a href="#" ping="https://ping.example/">p</a>',
    'relative file': '<script src="reader.js"></script>',
    'inline style url': '<div style="background:url(https://s.example/b.png)">x</div>',
  };
  for (const [name, html] of Object.entries(cases)) {
    const r = scanStaticArtifact(page({ body: html }));
    assert.ok(r.externalReferences.length > 0, `${name} was not reported`);
  }
});

test('stylesheet @import and url() are reported', () => {
  assert.ok(scanStaticArtifact(page({ style: '@import url("https://f.example/a.css");' })).externalReferences.length > 0);
  assert.ok(scanStaticArtifact(page({ style: 'a{background:url(https://f.example/a.png)}' })).externalReferences.length > 0);
  assert.deepEqual(scanStaticArtifact(page({ style: 'a{color:red;font:1rem/1.5 system-ui}' })).externalReferences, []);
});

test('network, worker, storage and dynamic-import use is found by syntax, not by words in strings', () => {
  const script = [
    'const copy = "we fetch the file; use fetch(url) later; WebSocket is not used";',
    'fetch("https://x.example");',
    'new XMLHttpRequest();',
    'new WebSocket("wss://x.example");',
    'navigator.sendBeacon("/b", "x");',
    'new Worker("w.js");',
    'navigator.serviceWorker.register("sw.js");',
    'import("https://x.example/m.js");',
    'window.localStorage.getItem("k");',
    'indexedDB.open("db");',
    'document.createElement("script");',
    'eval("1");',
  ].join('\n');
  const r = scanStaticArtifact(page({ script }));
  const names = r.networkApis.map((h) => h.api).sort();
  assert.deepEqual(names, ['Worker', 'WebSocket', 'XMLHttpRequest', 'createElement(script)', 'eval', 'fetch', 'import()', 'sendBeacon', 'serviceWorker'].sort());
  assert.deepEqual(r.storageReferences.map((h) => h.api).sort(), ['indexedDB', 'localStorage']);
});

test('words inside string literals and locale tables are not network use', () => {
  const r = scanStaticArtifact(page({ script: 'const t = {"a":"files are fetched from https://example.org/docs","b":"WebSocket"}; document.title = t.a;' }));
  assert.deepEqual(r.networkApis, []);
  assert.deepEqual(r.externalReferences, []);
  assert.deepEqual(r.urlStrings.map((s) => s.value), ['files are fetched from https://example.org/docs']);
});

test('URL-looking string literals are listed for review but are not references', () => {
  const r = scanStaticArtifact(page({ script: 'const u = "https://ghostpay.example/path"; const v = "not a url";' }));
  assert.deepEqual(r.urlStrings.map((s) => s.value), ['https://ghostpay.example/path']);
  assert.deepEqual(r.externalReferences, []);
});

test('CSP problems: missing directive, unsafe-inline, host source, wrong hash and no CSP are all reported', () => {
  const html = page();
  const withCsp = (csp) => html.replace(/content="[^"]*"/, `content="${csp}"`);
  assert.ok(scanStaticArtifact(withCsp("default-src 'none'; script-src 'unsafe-inline'; style-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'")).csp.problems.some((p) => /unsafe-inline/.test(p)));
  assert.ok(scanStaticArtifact(withCsp("default-src https://cdn.example; connect-src 'none'; form-action 'none'; base-uri 'none'")).csp.problems.some((p) => /default-src/.test(p)));
  assert.ok(scanStaticArtifact(withCsp("default-src 'none'; script-src 'sha256-AAAA'; style-src 'sha256-AAAA'; connect-src 'none'; form-action 'none'; base-uri 'none'")).csp.scriptHashMatches === false);
  assert.ok(scanStaticArtifact(withCsp("default-src 'none'; script-src 'self'; style-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'")).csp.problems.some((p) => /script-src/.test(p)));
  assert.ok(scanStaticArtifact(withCsp("default-src 'none'")).csp.problems.some((p) => /connect-src|form-action|base-uri/.test(p)));
  assert.ok(scanStaticArtifact('<html><head></head><body></body></html>').csp.problems.some((p) => /no Content-Security-Policy/.test(p)));
});

test('a page with a second inline script or an event-handler attribute is reported', () => {
  assert.ok(scanStaticArtifact(page({ body: '<script>1</script>' })).csp.problems.some((p) => /inline script/.test(p)));
  assert.ok(scanStaticArtifact(page({ body: '<button onclick="x()">x</button>' })).csp.problems.some((p) => /event-handler/.test(p)));
});
