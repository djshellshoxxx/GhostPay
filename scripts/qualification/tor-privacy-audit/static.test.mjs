// Unit tests and mutation controls for the static detectors, on a synthetic site. Node results only: not browser
// evidence and not Tor Browser evidence.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { classifyRef, DETECTORS, entryJsPath, runControls, runStatic } from './lib/detectors.mjs';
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
  assert.ok(results.length >= 98, `expected at least 98 controls, ran ${results.length}: a control was dropped (raise this number when one is added)`);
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

// ---- F-W1-01: canvas read bound is a per-source expectation: baseline 2, plus 1 only with the qr-exchange marker ----
const MARKER = 'READBACK_UNRELIABLE';
const READ = (n) => Array.from({ length: n }, (_, i) => `r${i}.getContext("2d");r${i}.getImageData(0,0,1,1);`).join('');
const canvasFails = (site) => fails(site).filter((f) => f.detector === 'AUD-BROWSER-API' && /canvas (?:2d getContext|getImageData)/.test(f.message));
const withJs = (text, path) => { const s = syntheticSite(); const p = path ?? entryJs(s); s.files.set(p, `${s.files.get(p)}\n${text}\n`); return s; };

test('canvas reads: the synthetic baseline sits at the main-equivalent bound of 2 reads each', () => {
  const info = runStatic(syntheticSite()).filter((f) => f.detector === 'AUD-BROWSER-API' && f.level === 'info' && /canvas/.test(f.message)).map((f) => f.message);
  assert.equal(info.length, 2);
  for (const m of info) assert.match(m, /: 2x \(bound 2\)/);
});

test('canvas reads: a third read without the qr-exchange marker fails (a new read on main-equivalent still fails)', () => {
  const f = canvasFails(withJs(READ(1)));
  assert.equal(f.length, 2, JSON.stringify(f));
  for (const x of f) assert.match(x.message, /used 3x, reviewed bound is 2/);
});

test('canvas reads: a third read with the marker as a string literal in the same file is the reviewed exception', () => {
  const s = withJs(`${READ(1)}throw new E("${MARKER}");`);
  assert.deepEqual(canvasFails(s), []);
  const info = runStatic(s).filter((f) => f.detector === 'AUD-BROWSER-API' && f.level === 'info' && /canvas/.test(f.message));
  assert.equal(info.length, 2);
  for (const f of info) {
    assert.match(f.message, /3x \(bound 3/);
    assert.match(f.message, /readers\.ts/);
    assert.match(f.message, /READBACK_UNRELIABLE/);
  }
});

test('canvas reads: a fourth read fails even with the marker', () => {
  const f = canvasFails(withJs(`${READ(2)}throw new E("${MARKER}");`));
  assert.equal(f.length, 2, JSON.stringify(f));
  for (const x of f) assert.match(x.message, /used 4x, reviewed bound is 3/);
});

test('canvas reads: the marker as a plain template literal (how the minified bundle quotes it) counts, one with a substitution does not', () => {
  assert.deepEqual(canvasFails(withJs(`${READ(1)}throw new E(\`${MARKER}\`);`)), [], 'a backtick literal with no substitution is the marker');
  assert.equal(canvasFails(withJs(`${READ(1)}var m=\`${MARKER}\${x}\`;`)).length, 2, 'a template that continues into a substitution is not the marker');
  assert.equal(canvasFails(withJs(`${READ(1)}var m=\`\${x}${MARKER}\`;`)).length, 2, 'a template that starts after a substitution is not the marker');
});

test('canvas reads: the marker only counts as a string literal in the file that holds the reads', () => {
  assert.equal(canvasFails(withJs(`${READ(1)}var m="x${MARKER}x";`)).length, 2, 'a longer literal is not the marker');
  assert.equal(canvasFails(withJs(`${READ(1)}/* ${MARKER} */ var m=${MARKER};`)).length, 2, 'a comment or an identifier is not the marker');
  const elsewhere = withJs(READ(1));
  elsewhere.files.set('assets/other-ZZZZ9999.js', `throw new E("${MARKER}");\n`);
  assert.equal(canvasFails(elsewhere).length, 2, 'the marker in another file does not widen the bound');
});

test('canvas reads: the reviewed reason for the exception is written in the policy', async () => {
  const { API_POLICY } = await import('./lib/policy.mjs');
  for (const id of ['canvas 2d getContext', 'canvas getImageData']) {
    const rule = API_POLICY.find((r) => r.id === id);
    assert.equal(rule.max, 2, `${id}: baseline stays 2`);
    assert.equal(rule.plus.length, 1);
    assert.equal(rule.plus[0].add, 1);
    assert.equal(rule.plus[0].marker, MARKER);
    assert.equal(rule.plus[0].why, 'synthetic readback fidelity check in qr-exchange readers.ts, runs only after a user-chosen image produced no QR, touches no user pixels');
  }
});

// ---- F-W2-05: W2 storage and form-field names are reviewed only when the repository inventory carries the W2 row ----
const W2_NAMES = ['ghostpay.journal-backup.v1', 'ghostpay.journal-backup.ack.v1', 'ghostpay-journal-backup-export', 'ghostpay-journal-backup-restore'];
const W2_JS = 'localStorage.setItem("ghostpay.journal-backup.v1",m);sessionStorage.setItem("ghostpay.journal-backup.ack.v1",a);var f=[{name:"ghostpay-journal-backup-export"},{name:"ghostpay-journal-backup-restore"}];';
const w2Row = (patch = {}) => ({
  id: 'journal-backup-state', transport: 'none', sensitiveData: [], automatic: true,
  storageNames: ['ghostpay.journal-backup.v1', 'ghostpay.journal-backup.ack.v1'],
  formFieldNames: ['ghostpay-journal-backup-export', 'ghostpay-journal-backup-restore'],
  ...patch,
});
async function siteWithInventory(surfaces) {
  const { inventoryFromJson } = await import('./lib/inventory.mjs');
  const s = withJs(W2_JS);
  if (surfaces !== null) s.inventory = inventoryFromJson({ surfaces });
  return s;
}
const storageFails = (site) => fails(site).filter((f) => f.detector === 'AUD-STORAGE-INVENTORY');

test('W2 names: without the W2 inventory row all four are unclassified, and the message names the row to add', async () => {
  const f = storageFails(await siteWithInventory(null));
  assert.deepEqual(f.map((x) => x.message.match(/unclassified name: (\S+)/)?.[1]).sort(), [...W2_NAMES].sort());
  for (const x of f) assert.match(x.message, /journal-backup-state/);
  assert.equal(storageFails(await siteWithInventory([{ id: 'local-browser-storage', transport: 'none', sensitiveData: [], storageNames: [] }])).length, 4);
});

test('W2 names: with the W2 inventory row listing them, none fails and each is reported as inventory-backed', async () => {
  const s = await siteWithInventory([w2Row()]);
  assert.deepEqual(storageFails(s), []);
  const info = runStatic(s).filter((f) => f.detector === 'AUD-STORAGE-INVENTORY' && f.level === 'info').map((f) => f.message);
  for (const name of W2_NAMES) assert.ok(info.some((m) => m.includes(name) && m.includes('journal-backup-state')), name);
  assert.ok(info.some((m) => m.includes('localStorage ghostpay.journal-backup.v1')));
  assert.ok(info.some((m) => m.includes('sessionStorage ghostpay.journal-backup.ack.v1')));
});

test('W2 names: a row that does not list a name, lists it under the wrong field, or sends data does not back it', async () => {
  const missing = storageFails(await siteWithInventory([w2Row({ storageNames: ['ghostpay.journal-backup.v1'] })]));
  assert.deepEqual(missing.map((x) => x.message.match(/unclassified name: (\S+)/)?.[1]), ['ghostpay.journal-backup.ack.v1']);
  const wrongField = storageFails(await siteWithInventory([w2Row({ storageNames: [...w2Row().storageNames, 'ghostpay-journal-backup-export'], formFieldNames: ['ghostpay-journal-backup-restore'] })]));
  assert.deepEqual(wrongField.map((x) => x.message.match(/unclassified name: (\S+)/)?.[1]), ['ghostpay-journal-backup-export']);
  assert.equal(storageFails(await siteWithInventory([w2Row({ transport: 'json-rpc-http' })])).length, 4, 'a row that is not zero-egress backs nothing');
  assert.equal(storageFails(await siteWithInventory([w2Row({ sensitiveData: ['payer account'] })])).length, 4, 'a row that sends data backs nothing');
  assert.equal(storageFails(await siteWithInventory([w2Row({ id: 'other-row' })])).length, 4, 'the row id is the marker');
});

test('W2 names: the inventory never widens anything else (an unrelated new name still fails)', async () => {
  const s = await siteWithInventory([w2Row({ storageNames: [...w2Row().storageNames, 'ghostpay.recent-payees.v1'] })]);
  s.files.set(entryJsPath(s), `${s.files.get(entryJsPath(s))}\nlocalStorage.setItem("ghostpay.recent-payees.v1",x);\n`);
  assert.deepEqual(storageFails(s).map((x) => x.message.match(/unclassified name: (\S+)/)?.[1]), ['ghostpay.recent-payees.v1']);
});

test('loadInventory: reads the repository inventory by row id, and refuses a file that is not an inventory', async () => {
  const { loadInventory, inventoryFromJson } = await import('./lib/inventory.mjs');
  const real = loadInventory(new URL('../../../docs/privacy/network-egress-inventory.json', import.meta.url).pathname);
  assert.ok(real.rows.size >= 30);
  assert.ok(real.rows.has('local-browser-storage'));
  assert.throws(() => inventoryFromJson({}), /surfaces/);
  assert.throws(() => inventoryFromJson({ surfaces: [{ id: 1 }] }), /id/);
  assert.throws(() => loadInventory('/nonexistent/inventory.json'), /inventory/i);
});

test('mutation controls still detect their plants when the run was given an inventory that carries the W2 row', async () => {
  // run.mjs attaches the checkout's inventory to the site, and cloneSite carries it into every control. A control that
  // relies on "no inventory" must say so itself, or it would be missed exactly when auditing the W2 artifact.
  const s = await siteWithInventory([w2Row()]);
  const bad = runControls(s, cloneSite).filter((r) => !r.ok);
  assert.deepEqual(bad, [], bad.map((b) => `${b.detector}: ${b.control}: ${b.detail}`).join('\n'));
});

test('mutation controls hold on an artifact that already carries the reviewed third canvas read and the marker (the W1 shape)', () => {
  // The controls run on the real artifact too. On W1 it already has 3 reads and the marker, so a control that adds "one
  // more read" to a baseline of 2 would overshoot and report a false positive for its negative control.
  const s = withJs(`${READ(1)}throw new E(\`${MARKER}\`);`);
  assert.deepEqual(canvasFails(s), [], 'the starting point is the reviewed W1 state');
  const bad = runControls(s, cloneSite).filter((r) => !r.ok);
  assert.deepEqual(bad, [], bad.map((b) => `${b.detector}: ${b.control}: ${b.detail}`).join('\n'));
});
