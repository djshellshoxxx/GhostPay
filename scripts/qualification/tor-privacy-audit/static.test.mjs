// Unit tests and mutation controls for the static detectors, on a synthetic site. Node results only: not browser
// evidence and not Tor Browser evidence.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { classifyRef, DETECTORS, runControls, runStatic } from './lib/detectors.mjs';
import { syntheticSite } from './lib/fixtures.mjs';
import { cloneSite, entryJs } from './lib/site.mjs';

const fails = (site) => runStatic(site).filter((f) => f.level === 'fail');

test('the synthetic baseline site has no failing finding', () => {
  assert.deepEqual(fails(syntheticSite()), []);
});

test('every detector has at least two mutation controls', () => {
  for (const d of DETECTORS) assert.ok(d.controls.length >= 2, `${d.id} has ${d.controls.length} controls`);
});

test('every mutation control is detected by its detector (and the negative control is not)', () => {
  const results = runControls(syntheticSite(), cloneSite);
  const bad = results.filter((r) => !r.ok);
  assert.deepEqual(bad, [], bad.map((b) => `${b.detector}: ${b.control}: ${b.detail}`).join('\n'));
  assert.ok(results.length >= 60, `expected at least 60 controls, ran ${results.length}`);
});

test('a control that plants nothing is reported as undetected, not silently ok', () => {
  const quiet = { ...DETECTORS[0], controls: [{ name: 'noop', plant: () => undefined }] };
  const r = runControls(syntheticSite(), cloneSite, [quiet]);
  assert.equal(r[0].ok, false);
});

test('classifyRef: relative, escape, root-relative, protocol-relative, entities already decoded', () => {
  assert.equal(classifyRef('./a.js').kind, 'relative');
  assert.equal(classifyRef('assets/a.js').kind, 'relative');
  assert.equal(classifyRef('../x.js').kind, 'escapes-base');
  assert.equal(classifyRef('../../x.js', 'a/b.html').kind, 'escapes-base');
  assert.equal(classifyRef('/x.js').kind, 'root-relative');
  assert.equal(classifyRef('//h.example/x').kind, 'protocol-relative');
  assert.equal(classifyRef('HTTPS://H.Example/x').host, 'h.example');
  assert.equal(classifyRef('javascript:alert(1)').kind, 'javascript');
  assert.equal(classifyRef('data:image/png;base64,AA==').mime, 'image/png');
  assert.equal(classifyRef('#gpi=v1.abc').kind, 'fragment');
});

test('evasions: uppercase tags, unquoted attributes, newlines inside tags and tabs are still seen', () => {
  const s = syntheticSite();
  s.files.set('index.html', s.files.get('index.html').replace('</head>', '<SCRIPT\n  SRC=//cdn.example/x.js\n></SCRIPT></head>'));
  assert.ok(fails(s).some((f) => f.detector === 'AUD-ORIGIN-HTML'));
  const s2 = syntheticSite();
  s2.files.set('index.html', s2.files.get('index.html').replace('</head>', '<link\trel=stylesheet\thref=\'https://x.example/a.css\'></head>'));
  assert.ok(fails(s2).some((f) => f.detector === 'AUD-ORIGIN-HTML'));
});

test('a mention inside a string literal is not code: documented limit, runtime capture covers the real read', () => {
  const s = syntheticSite();
  const p = entryJs(s);
  s.files.set(p, `${s.files.get(p)}\nconst t="navigator.userAgent";`);
  assert.deepEqual(fails(s), []);
});

test('property: a violation planted between random benign statements is always found', () => {
  const benign = ['var a=1;', 'function f(x){return x+1}', 'const s="hello world";', 'let t=`x${1+1}y`;', 'if(a>1){a--}', 'const r=/ab+c/g;', 'a=b/c/d;', '/* note */'];
  const planted = ['var u=navigator.userAgent;', 'new WebSocket(x);', 'document.cookie="a=b";', 'fetch("https://t.example/c");', 'navigator.sendBeacon(u,d);', 'new AudioContext();'];
  fc.assert(fc.property(
    fc.array(fc.constantFrom(...benign), { maxLength: 12 }),
    fc.constantFrom(...planted),
    fc.nat({ max: 12 }),
    fc.array(fc.constantFrom(...benign), { maxLength: 12 }),
    (before, bad, _n, after) => {
      const s = syntheticSite();
      const p = entryJs(s);
      s.files.set(p, [s.files.get(p), ...before, bad, ...after].join('\n'));
      return fails(s).length > 0;
    },
  ), { numRuns: 300, seed: 20261216 });
});

test('property: benign noise alone never fails (no false positives from random benign statements)', () => {
  const benign = ['var a=1;', 'function f(x){return x+1}', 'const s="hello navigator.userAgent world";', 'let t=`x${1+1}y`;', 'if(a>1){a--}', 'const r=/WebSocket/g;', 'a=b/c/d;'];
  fc.assert(fc.property(fc.array(fc.constantFrom(...benign), { maxLength: 30 }), (xs) => {
    const s = syntheticSite();
    const p = entryJs(s);
    s.files.set(p, [s.files.get(p), ...xs].join('\n'));
    return fails(s).length === 0;
  }), { numRuns: 300, seed: 20261217 });
});

test('hostile text never makes a detector throw', () => {
  const alphabet = ['<', '>', '"', "'", '`', '${', '}', '/', '*', '\\', '\n', 'a', 'http://', 'url(', '@import', '<script>', '</script>', '<!--', '&#', 'ghostpay.', '\u0000', '‮'];
  fc.assert(fc.property(fc.array(fc.constantFrom(...alphabet), { maxLength: 80 }), (parts) => {
    const noise = parts.join('');
    const s = syntheticSite();
    s.files.set('index.html', noise);
    s.files.set('appearance.css', noise);
    s.files.set(entryJs(s), noise);
    const out = runStatic(s);
    return out.every((f) => !/detector threw/.test(f.message));
  }), { numRuns: 300, seed: 20261218 });
});
