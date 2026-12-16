// Unit tests for lib/runtime-analysis.mjs with synthetic captures. No browser is started here. Each rule gets a mutation of a
// known-clean capture and must produce a specific finding; the clean capture must produce no `fail`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { makeCanaries } from './lib/canary.mjs';
import { clone, cleanCapture } from './lib/capture-fixture.mjs';
import { analyzeCapture, RUNTIME_DETECTORS } from './lib/runtime-analysis.mjs';

const canaries = makeCanaries();
const run = (cap) => analyzeCapture(cap, canaries);
const hit = (findings, detector, level, re) => findings.some((x) => x.detector === detector && x.level === level && re.test(x.message));
const withCap = (mutate) => { const c = clone(cleanCapture(canaries)); mutate(c); return run(c); };
const fails = (findings) => findings.filter((x) => x.level === 'fail');

test('clean synthetic capture: no fail, documented plaintext RPC key is a warn, BSB-04 is a warn', () => {
  const r = run(cleanCapture(canaries));
  assert.deepEqual(fails(r), []);
  assert.ok(hit(r, 'AUD-RT-STORAGE', 'warn', /stores rpcKey in plaintext/));
  assert.ok(hit(r, 'AUD-RT-FRAME', 'warn', /BSB-04/));
  assert.ok(hit(r, 'AUD-RT-IDENTITY', 'info', /leaves no localStorage/));
  assert.ok(r.every((x) => RUNTIME_DETECTORS.includes(x.detector)), 'every finding id is a registered detector');
});

test('findings never contain a canary value', () => {
  const c = clone(cleanCapture(canaries));
  c.console.push({ phase: 'load', type: 'log', canary: ['spendKey'], text: 'x' });
  c.storageFinal.local.push(['ghostpay.leak', canaries.spendKey]);
  const text = JSON.stringify(run(c));
  for (const v of Object.values(canaries)) assert.ok(!text.includes(v));
});

const mutations = [
  ['unexpected off-site subresource', 'AUD-RT-NET', /unexpected off-site request/, (c) => c.requests.push({ ...c.requests[1], origin: 'https://cdn.example', path: '/x.js', resourceType: 'script', outcome: 'aborted' })],
  ['off-site navigation outside the external-link phase', 'AUD-RT-NET', /unexpected off-site request/, (c) => { c.requests[2].phase = 'load'; }],
  ['RPC host reached with a non-fulfilled outcome', 'AUD-RT-NET', /unexpected off-site request/, (c) => { c.requests[1].outcome = 'aborted'; }],
  ['Referer on an off-site request', 'AUD-RT-REFERER', /carried a Referer/, (c) => { c.requests[2].referer = 'http://127.0.0.1:1/GhostPay/'; }],
  ['canary in an off-site URL (not the RPC key)', 'AUD-RT-LEAK', /canary memo appears in the URL/, (c) => { c.requests[2].urlCanary = ['memo']; }],
  ['RPC key in a non-RPC off-site URL', 'AUD-RT-LEAK', /canary rpcKey appears in the URL/, (c) => { c.requests[2].urlCanary = ['rpcKey']; }],
  ['canary in a request header', 'AUD-RT-LEAK', /request header/, (c) => { c.requests[1].headerCanary = ['viewKey']; }],
  ['canary in a request body', 'AUD-RT-LEAK', /body of a request/, (c) => { c.requests[1].postCanary = ['spendKey']; }],
  ['canary in a same-origin URL', 'AUD-RT-LEAK', /same-origin request/, (c) => { c.requests[0].urlCanary = ['signKey']; }],
  ['WebSocket opened', 'AUD-RT-NET', /WebSocket opened/, (c) => c.websockets.push({ phase: 'load', origin: 'wss://x.invalid' })],
  ['error reporting after injected error', 'AUD-RT-ERRSINK', /error reporting path/, (c) => { c.errorInjection.requestsDuring = 1; }],
  ['external link sends Referer', 'AUD-RT-REFERER', /sent a Referer/, (c) => { c.externalLink.referer = 'http://x/'; }],
  ['external link produced no request', 'AUD-RT-REFERER', /did not run/, (c) => { c.externalLink.requested = false; }],
  ['canary printed to the console', 'AUD-RT-CONSOLE', /canary vaultPass was printed/, (c) => c.console.push({ phase: 'vault-save', type: 'log', canary: ['vaultPass'], text: '' })],
  ['canary in an uncaught error outside injection', 'AUD-RT-PAGEERR', /canary memo appears/, (c) => c.pageErrors.push({ phase: 'invoice', canary: ['memo'], text: 'boom' })],
  ['canary in the page URL', 'AUD-RT-URL', /page URL/, (c) => { c.urls[0].canary = ['invoicePass']; }],
  ['canary in document.title', 'AUD-RT-URL', /document\.title/, (c) => { c.urls[0].titleCanary = ['memo']; }],
  ['canary in window.name', 'AUD-RT-URL', /window\.name/, (c) => { c.urls[0].nameCanary = ['itemDesc']; }],
  ['fragment still present after opening the invoice', 'AUD-RT-URL', /fragment is still/, (c) => { c.urls[0].hash = true; }],
  ['frame element present', 'AUD-RT-CHANNEL', /embedded frame/, (c) => { c.urls[0].iframes = 1; }],
  ['spend key in localStorage plaintext', 'AUD-RT-STORAGE', /stores canary spendKey in plaintext/, (c) => c.storageFinal.local.push(['ghostpay.x', canaries.spendKey])],
  ['spend key hex-upper in sessionStorage', 'AUD-RT-STORAGE', /stores canary spendKey in plaintext/, (c) => c.storageFinal.session.push(['ghostpay.x', canaries.spendKey.toUpperCase()])],
  ['passphrase base64-embedded in IndexedDB', 'AUD-RT-STORAGE', /stores canary keystorePass in plaintext/, (c) => c.storageFinal.idb.push({ name: 'ghostpay-x', version: 1, stores: [{ name: 's', keyPath: null, records: [{ key: 'k', value: { blob: Buffer.from(`pre-${canaries.keystorePass}-post`).toString('base64') } }] }] })],
  ['raw key bytes in an IndexedDB typed array', 'AUD-RT-STORAGE', /stores canary viewKey in plaintext/, (c) => c.storageFinal.idb.push({ name: 'ghostpay-x', version: 1, stores: [{ name: 's', keyPath: null, records: [{ key: 'k', value: { __b64: Buffer.from(canaries.viewKey, 'hex').toString('base64') } }] }] })],
  ['relayer token stored under another key', 'AUD-RT-STORAGE', /stores canary relayerToken in plaintext/, (c) => c.storageFinal.local.push(['ghostpay.other', `https://r.invalid/${canaries.relayerToken}`])],
  ['URL with credentials stored', 'AUD-RT-STORAGE', /embedded credentials/, (c) => c.storageFinal.local.push(['ghostpay.cred', 'https://user:pw@host.invalid/'])],
  ['cookie present', 'AUD-RT-STORAGE', /cookie/, (c) => { c.storageFinal.cookies = 'id=1'; }],
  ['CacheStorage present', 'AUD-RT-STORAGE', /CacheStorage/, (c) => { c.storageFinal.caches = ['v1']; }],
  ['service worker registered', 'AUD-RT-STORAGE', /service worker registration/, (c) => { c.storageFinal.serviceWorkers = 1; }],
  ['generated random stored', 'AUD-RT-STORAGE', /random value generated/, (c) => { c.randoms = ['ab'.repeat(32)]; c.storageFinal.local.push(['ghostpay.r', 'ab'.repeat(32)]); }],
  ['persistent state after a fresh load', 'AUD-RT-IDENTITY', /first load with no user action left persistent state/, (c) => { c.storageAfterLoad.local = [['ghostpay.id', 'x']]; }],
  ['fresh loads differ (random install id)', 'AUD-RT-IDENTITY', /different persistent state/, (c) => { c.identity.a.local = [['ghostpay.id', 'a']]; c.identity.b.local = [['ghostpay.id', 'b']]; }],
  ['fresh load makes off-site requests', 'AUD-RT-NET', /fresh load/, (c) => { c.identity.offSiteB = 1; }],
  ['step failed', 'AUD-RT-STEPS', /did not complete/, (c) => { c.steps[2] = { name: 'keys', ok: false, error: 'timeout' }; }],
  ['step missing in a full run', 'AUD-RT-STEPS', /never ran/, (c) => { c.steps.pop(); }],
  ['frame test missing', 'AUD-RT-FRAME', /frame test missing/, (c) => { c.frame = null; }],
  ['window.open', 'AUD-RT-CHANNEL', /forbidden API window\.open/, (c) => { c.hooks.calls['window.open'] = { n: 1, sites: ['assets/p.js:1:1'], detail: [], phases: ['load'] }; }],
  ['postMessage to any origin', 'AUD-RT-CHANNEL', /forbidden API window\.postMessage/, (c) => { c.hooks.calls['window.postMessage'] = { n: 1, sites: ['assets/p.js:1:1'], detail: ['targetOrigin=*'], phases: ['load'] }; }],
  ['sendBeacon', 'AUD-RT-CHANNEL', /forbidden API navigator\.sendBeacon/, (c) => { c.hooks.calls['navigator.sendBeacon'] = { n: 1, sites: ['assets/p.js:1:1'], detail: [], phases: ['load'] }; }],
  ['WebSocket constructed', 'AUD-RT-CHANNEL', /forbidden API new WebSocket/, (c) => { c.hooks.calls['new WebSocket'] = { n: 1, sites: ['assets/p.js:1:1'], detail: ['wss://x'], phases: ['load'] }; }],
  ['service worker register', 'AUD-RT-CHANNEL', /forbidden API serviceWorker\.register/, (c) => { c.hooks.calls['serviceWorker.register'] = { n: 1, sites: ['assets/p.js:1:1'], detail: [], phases: ['load'] }; }],
  ['XMLHttpRequest', 'AUD-RT-CHANNEL', /forbidden API xhr\.open/, (c) => { c.hooks.calls['xhr.open'] = { n: 1, sites: ['assets/p.js:1:1'], detail: [], phases: ['load'] }; }],
  ['window message listener', 'AUD-RT-CHANNEL', /window:message listener/, (c) => { c.hooks.listeners['window:message'] = 1; }],
  ['popup', 'AUD-RT-CHANNEL', /popup/, (c) => c.popups.push({ phase: 'load' })],
  ['iframe created at run time', 'AUD-RT-CHANNEL', /<iframe>/, (c) => { c.hooks.calls['document.createElement'].detail.push('iframe'); }],
  ['script created at run time', 'AUD-RT-CHANNEL', /<script>/, (c) => { c.hooks.calls['document.createElement'].detail.push('script'); }],
  ['BroadcastChannel message carries a canary', 'AUD-RT-CHANNEL', /BroadcastChannel message carried canary/, (c) => { c.hooks.calls['broadcastChannel.postMessage'] = { n: 1, sites: ['assets/p.js:1:1'], detail: ['spendKey'], phases: ['load'] }; }],
  ['BroadcastChannel with a foreign name', 'AUD-RT-CHANNEL', /does not follow/, (c) => c.hooks.calls['new BroadcastChannel'].detail.push('shared-channel')],
  ['history.replaceState with a canary', 'AUD-RT-URL', /put canary memo into the URL/, (c) => { c.hooks.calls['history.replaceState'] = { n: 1, sites: ['assets/p.js:1:1'], detail: [{ canary: ['memo'], query: false, hash: true }], phases: ['load'] }; }],
  ['history.pushState with a query', 'AUD-RT-URL', /query string/, (c) => { c.hooks.calls['history.pushState'] = { n: 1, sites: ['assets/p.js:1:1'], detail: [{ canary: [], query: true, hash: false }], phases: ['load'] }; }],
  ['hook installation problem', 'AUD-RT-FINGERPRINT', /hook installation problem/, (c) => { c.hooks.log.push('hook navigator.userAgent failed: x'); }],
  ['unclassified API', 'AUD-RT-FINGERPRINT', /unclassified API navigator\.newThing/, (c) => { c.hooks.calls['navigator.newThing'] = { n: 1, sites: ['assets/p.js:1:1'], detail: [], phases: ['load'] }; }],
  ['clipboard without a user action', 'AUD-RT-FINGERPRINT', /clipboard\.writeText/, (c) => { c.hooks.calls['clipboard.writeText'] = { n: 1, sites: ['assets/p.js:1:1'], detail: [], phases: ['load'] }; }],
];

// Residual risks and reviewer decisions are warns; everything else must block the audit.
const WARN_ONLY = new Set(['BroadcastChannel with a foreign name', 'history.pushState with a query', 'hook installation problem', 'unclassified API', 'clipboard without a user action', 'generated random stored']);

for (const [name, detector, re, mutate] of mutations) {
  test(`mutation: ${name}`, () => {
    const level = WARN_ONLY.has(name) ? 'warn' : 'fail';
    const r = withCap(mutate);
    const found = r.find((x) => x.detector === detector && re.test(x.message));
    assert.ok(found, `${name}: no ${detector} finding matching ${re}; got ${r.filter((x) => x.level !== 'info').map((x) => x.detector + ': ' + x.message.slice(0, 60)).join(' | ')}`);
    assert.equal(found.level, level, `${name} should be ${level}`);
  });
}

for (const api of ['navigator.userAgent', 'navigator.platform', 'navigator.hardwareConcurrency', 'navigator.deviceMemory', 'navigator.plugins', 'navigator.getBattery', 'navigator.mediaDevices', 'screen.width', 'screen.colorDepth', 'window.outerWidth', 'Date.getTimezoneOffset', 'Intl.DateTimeFormat.resolvedOptions', 'canvas.toDataURL', 'canvas.toBlob', 'canvas2d.getImageData', 'WebGLRenderingContext.getParameter', 'WebGL2RenderingContext.getExtension', 'new AudioContext', 'new FontFace', 'new RTCPeerConnection', 'document.fonts', 'document.cookie.set', 'caches.open', 'WebAssembly.instantiate', 'mediaDevices.getUserMedia']) {
  test(`fingerprint/channel API forbidden when called from app code: ${api}`, () => {
    const r = withCap((c) => { c.hooks.calls[api] = { n: 2, sites: ['assets/index-X.js:9:9'], detail: [], phases: ['load'] }; });
    assert.ok(r.some((x) => x.level === 'fail' && x.message.includes(`forbidden API ${api}`)), `${api} not flagged`);
  });
  test(`same API read only by the harness is excluded: ${api}`, () => {
    const r = withCap((c) => { c.hooks.calls[api] = { n: 2, sites: [], detail: [], phases: ['load'] }; });
    assert.deepEqual(fails(r), []);
  });
}

test('clean capture tolerates a load-only scenario (frame/identity/external results absent)', () => {
  const r = withCap((c) => { c.scenario = 'load-only'; c.steps = [{ name: 'load', ok: true }]; c.frame = null; c.identity = null; c.externalLink = null; c.errorInjection = null; c.urls = []; });
  assert.deepEqual(fails(r), []);
});

test('property: any single canary in any request field is a fail unless it is the RPC key on the RPC host', () => {
  const names = Object.keys(canaries);
  fc.assert(fc.property(fc.constantFrom(...names), fc.constantFrom('urlCanary', 'headerCanary', 'postCanary'), fc.integer({ min: 0, max: 2 }), (name, field, idx) => {
    const r = withCap((c) => { c.requests[idx][field] = [name]; });
    const allowed = idx === 1 && field === 'urlCanary' && (name === 'rpcKey' || name === 'relayerToken');
    const failing = fails(r).some((x) => x.detector === 'AUD-RT-LEAK');
    assert.equal(failing, !allowed, `${name} in ${field} of request ${idx}`);
  }), { numRuns: 200 });
});

test('property: a canary placed in any storage area is reported with the right severity', () => {
  const names = Object.keys(canaries);
  fc.assert(fc.property(fc.constantFrom(...names), fc.constantFrom('plain', 'upper', 'base64', 'json', 'urlenc'), fc.constantFrom('local', 'session'), (name, form, area) => {
    const v = canaries[name];
    const shaped = { plain: v, upper: v.toUpperCase(), base64: Buffer.from(`x${v}y`).toString('base64'), json: JSON.stringify({ a: { b: v } }), urlenc: encodeURIComponent(v) }[form];
    const r = withCap((c) => { c.storageFinal[area].push(['ghostpay.prop', shaped]); });
    assert.ok(fails(r).some((x) => x.detector === 'AUD-RT-STORAGE' && x.message.includes(`canary ${name}`)), `${name}/${form}/${area} not found`);
  }), { numRuns: 200 });
});

test('hostile capture values do not throw and never pass silently', () => {
  fc.assert(fc.property(fc.jsonValue(), (junk) => {
    const c = clone(cleanCapture(canaries));
    c.storageFinal.local.push(['ghostpay.junk', JSON.stringify(junk)]);
    c.console.push({ phase: 'x', type: 'log', canary: [], text: JSON.stringify(junk) });
    const r = run(c);
    assert.ok(Array.isArray(r));
    assert.ok(r.every((x) => ['fail', 'warn', 'info'].includes(x.level)));
  }), { numRuns: 100 });
  assert.ok(hit(run({}), 'AUD-RT-ANALYSIS', 'fail', /threw/), 'a malformed capture is a fail, not a pass');
});
