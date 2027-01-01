// Guard module and CSP self-check, against a fake worker scope. The real worker and the real CSP: runtime.browser.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installGuards, selfCheck, PROBE_URL } from '../src/guards.mjs';
import { RUNTIME_CSP, isRuntimePolicy } from '../src/csp.mjs';
import { ENGINE_DB, ENGINE_LOCK } from '../src/names.mjs';
import { DB_NAME } from '../src/store.mjs';

const ORIGIN = 'http://127.0.0.1:4100';
function scope(over = {}) {
  const calls = [];
  class Xhr { open(...a) { calls.push(['xhr', ...a]); } }
  class Any { constructor(...a) { calls.push(['new', ...a]); } }
  const listeners = new Map();
  const s = {
    origin: ORIGIN,
    fetch: async (u, i) => { calls.push(['fetch', String(u), i]); return 'response'; },
    XMLHttpRequest: Xhr, WebSocket: Any, WebSocketStream: Any, EventSource: Any, WebTransport: Any, Worker: Any, SharedWorker: Any, BroadcastChannel: Any, RTCPeerConnection: Any,
    importScripts: (...a) => calls.push(['importScripts', ...a]),
    navigator: { sendBeacon: () => true },
    addEventListener: (t, f) => listeners.set(t, [...(listeners.get(t) ?? []), f]),
    removeEventListener: (t, f) => listeners.set(t, (listeners.get(t) ?? []).filter((x) => x !== f)),
    ...over,
  };
  return { s, calls, emit: (t, e) => (listeners.get(t) ?? []).forEach((f) => f(e)) };
}

test('RT-W01 guards: fetch and XHR reach the own origin only', async () => {
  const { s, calls } = scope();
  const g = installGuards(s);
  assert.equal(await s.fetch(`${ORIGIN}/rpc`, { method: 'POST', credentials: 'include', redirect: 'follow' }), 'response');
  assert.deepEqual(calls[0], ['fetch', `${ORIGIN}/rpc`, { method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' }]);
  await s.fetch(new URL(`${ORIGIN}/x`));
  new s.XMLHttpRequest().open('GET', `${ORIGIN}/y`);
  assert.equal(calls.length, 3);
  const bad = ['https://example.com/', 'http://127.0.0.1:4101/', 'https://127.0.0.1:4100/', 'http://localhost:4100/', '//example.com/x', 'blob:http://127.0.0.1:4100/1', 'data:text/plain,x', 'file:///etc/passwd', `${ORIGIN}@example.com/`, 'x', '', undefined, null, {}];
  for (const u of bad) {
    await assert.rejects(s.fetch(u), { code: 'egress-refused' }, String(u));
    assert.throws(() => new s.XMLHttpRequest().open('GET', u), { code: 'egress-refused' }, String(u));
  }
  assert.equal(calls.length, 3, 'a refused request must not reach the platform');
  assert.equal(g.refused(), bad.length * 2);
});

test('RT-W01 guards: only text and URL objects are accepted, no getter runs', async () => {
  const { s, calls } = scope();
  installGuards(s);
  await assert.rejects(s.fetch(new Request('https://example.com/')), { code: 'egress-refused' });
  let reads = 0;
  await assert.rejects(s.fetch({ get url() { reads += 1; return `${ORIGIN}/a`; } }), { code: 'egress-refused' });
  assert.equal(reads, 0);
  assert.equal(calls.length, 0);
});

test('RT-W01 guards: other network and channel constructors are gone and cannot be put back', () => {
  const { s } = scope();
  installGuards(s);
  for (const n of ['WebSocket', 'WebSocketStream', 'EventSource', 'WebTransport', 'importScripts', 'BroadcastChannel', 'SharedWorker', 'RTCPeerConnection']) {
    assert.equal(s[n], undefined, n);
    assert.throws(() => { 'use strict'; s[n] = class {}; }, TypeError, n);
    assert.throws(() => Object.defineProperty(s, n, { value: 1 }), TypeError, n);
  }
  assert.throws(() => { s.fetch = async () => 1; }, TypeError);
  assert.equal(s.navigator.sendBeacon, undefined);
});

test('RT-W09 guards: starting a nested worker throws', () => {
  const { s, calls } = scope();
  const g = installGuards(s);
  assert.throws(() => new s.Worker('blob:x'), { code: 'egress-refused' });
  assert.throws(() => { s.Worker = class {}; }, TypeError);
  assert.equal(g.workers(), 1);
  assert.equal(calls.length, 0);
});

test('RT-W01 guards: a second install or a missing origin fails', () => {
  const { s } = scope();
  installGuards(s);
  assert.throws(() => installGuards(s), { code: 'fatal' });
  for (const origin of [undefined, '', 'null', 'blob:x']) assert.throws(() => installGuards(scope({ origin }).s), { code: 'fatal' });
});

test('RT-W02 self-check: passes only on an eval refusal plus a connect-src violation for the probe', async () => {
  const event = { effectiveDirective: 'connect-src', blockedURI: PROBE_URL, disposition: 'enforce', originalPolicy: RUNTIME_CSP };
  const run = async ({ evalWorks = false, violation = event, fetchFails = true, delay = 0 }) => {
    const all = violation === null ? [] : [violation].flat();
    const made = scope({ fetch: async () => { for (const v of all) setTimeout(() => made.emit('securitypolicyviolation', v), delay); if (fetchFails) throw new TypeError('failed'); return 'open'; } });
    made.s.eval = (x) => { if (evalWorks) return x === '1+1' ? 2 : undefined; throw new EvalError('blocked'); };
    const g = installGuards(made.s);
    return selfCheck(made.s, g, { timeoutMs: 60 });
  };
  await run({});
  await run({ delay: 20 });
  await run({ violation: { ...event, blockedURI: 'https://ghostpay-csp-check.invalid' } });
  const wider = { ...event, originalPolicy: RUNTIME_CSP.replace("script-src 'self'", "script-src 'self' http://127.0.0.1:9") };
  await run({ violation: [wider, event] }); // two policies: the browser enforces both, so the full one is enough
  for (const [name, o] of Object.entries({
    'eval works': { evalWorks: true },
    'no violation, only a network error': { violation: null },
    'no violation and the request went out': { violation: null, fetchFails: false },
    'violation of another directive': { violation: { ...event, effectiveDirective: 'img-src' } },
    'violation for another address': { violation: { ...event, blockedURI: 'https://example.com/' } },
    'policy is report only': { violation: { ...event, disposition: 'report' } },
    'violation too late': { delay: 200 },
    'policy with one more script host': { violation: wider },
    'policy text is missing': { violation: { ...event, originalPolicy: undefined } },
    'request went out although a violation was reported': { fetchFails: false },
  })) await assert.rejects(run(o), { code: 'csp-not-enforced' }, name);
});

test('RT-W02 WP2-V02 policy: only the agreed policy counts, in any order, with or without frame-ancestors', () => {
  const parts = RUNTIME_CSP.split('; ');
  for (const ok of [RUNTIME_CSP, `${RUNTIME_CSP};`, `${RUNTIME_CSP}; frame-ancestors 'self'`, [...parts].reverse().join(' ;  '), RUNTIME_CSP.replace("'self' 'wasm-unsafe-eval'", "'wasm-unsafe-eval'  'self'"),
    RUNTIME_CSP.replace('default-src', 'Default-Src')]) assert.equal(isRuntimePolicy(ok), true, ok);
  const bad = [undefined, null, '', 1, {}, "default-src 'none'"];
  for (const [i, part] of parts.entries()) {
    bad.push(parts.filter((_, j) => j !== i).join('; '));
    for (const more of ['http://127.0.0.1:9', 'https:', '*', "'unsafe-inline'", 'data:']) bad.push(parts.map((p, j) => (i === j ? `${part} ${more}` : p)).join('; '));
    bad.push(`${part.split(' ')[0]} *; ${RUNTIME_CSP}`, `${RUNTIME_CSP}; ${part}`); // browsers use the first of two
  }
  for (const extra of ['script-src-elem *', "script-src-elem 'self' https://example.com", "script-src-attr 'unsafe-inline'", 'report-uri https://example.com/', 'report-to x', 'img-src *', 'style-src *', 'sandbox allow-scripts']) bad.push(`${RUNTIME_CSP}; ${extra}`);
  for (const b of bad) assert.equal(isRuntimePolicy(b), false, String(b));
});

test('RT-W01 guards: a refused request is reported to one listener, also one that came before it', async () => {
  const { s } = scope();
  const g = installGuards(s);
  await assert.rejects(s.fetch('https://example.com/'), { code: 'egress-refused' });
  let told = 0;
  g.onRefused(() => { told += 1; });
  assert.equal(told, 1);
  await assert.rejects(s.fetch('https://example.com/'), { code: 'egress-refused' });
  assert.throws(() => new s.Worker('x'), { code: 'egress-refused' });
  assert.equal(told, 3);
  await s.fetch(`${ORIGIN}/ok`);
  assert.equal(told, 3);
});

/** A scope with the storage functions of a browser worker. `log` holds what reached the platform. */
function storageScope() {
  const log = [];
  class IDBFactory {
    open(...a) { log.push(['open', ...a]); return 'request'; }
    deleteDatabase(...a) { log.push(['delete', ...a]); return 'request'; }
    async databases() { log.push(['databases']); return []; }
  }
  class LockManager {
    async request(...a) { log.push(['request', ...a]); return a.at(-1)?.(); }
    async query() { log.push(['query']); return {}; }
  }
  class WorkerNavigator { get storage() { return {}; } get storageBuckets() { return {}; } get serviceWorker() { return {}; } }
  const navigator = Object.assign(new WorkerNavigator(), { locks: new LockManager() });
  const files = Object.fromEntries(['webkitRequestFileSystem', 'webkitRequestFileSystemSync', 'webkitResolveLocalFileSystemURL', 'webkitResolveLocalFileSystemSyncURL'].map((n) => [n, () => log.push([n])]));
  const { s } = scope({ IDBFactory, LockManager, navigator, indexedDB: new IDBFactory(), cookieStore: {}, ...files });
  const g = installGuards(s);
  let told = 0;
  g.onRefused(() => { told += 1; });
  return { s, g, log, files: Object.keys(files), told: () => told };
}

test('W4-RUNTIME-01 guards: only the engine database opens and can be deleted, and nothing lists the databases', async () => {
  assert.equal(DB_NAME, ENGINE_DB);
  const { s, g, log, told } = storageScope();
  assert.equal(s.indexedDB.open(ENGINE_DB, 1), 'request');
  assert.equal(s.indexedDB.deleteDatabase(ENGINE_DB), 'request');
  assert.deepEqual(log.splice(0), [['open', ENGINE_DB, 1], ['delete', ENGINE_DB]]);
  let reads = 0;
  const changing = { toString: () => { reads += 1; return reads === 1 ? ENGINE_DB : 'ghostpay-encrypted-seller-vault'; } };
  const bad = ['ghostpay-encrypted-seller-vault', 'ghostpay-wallet-attempt-journal', 'ghostpay-railgun', `${ENGINE_DB} `, ENGINE_DB.toUpperCase(), '', undefined, null, [ENGINE_DB], new String(ENGINE_DB), changing];
  for (const name of bad) {
    assert.throws(() => s.indexedDB.open(name, 1), { code: 'egress-refused' });
    assert.throws(() => s.indexedDB.deleteDatabase(name), { code: 'egress-refused' });
  }
  await assert.rejects(s.indexedDB.databases(), { code: 'egress-refused' });
  assert.equal(reads, 0, 'the name is not read as text');
  assert.deepEqual(log, [], 'nothing reached the platform');
  assert.equal(g.refused(), bad.length * 2 + 1);
  assert.equal(told(), g.refused(), 'every refusal is reported');
  for (const n of ['open', 'deleteDatabase', 'databases']) assert.throws(() => Object.defineProperty(s.IDBFactory.prototype, n, { value: 1 }), TypeError, n);
});

test('W4-RUNTIME-01 guards: only the engine lock can be taken, never by force, and nothing lists the locks', async () => {
  const { s, g, log, told } = storageScope();
  const { signal } = new AbortController();
  assert.equal(await s.navigator.locks.request(ENGINE_LOCK, { mode: 'exclusive', signal }, () => 'held'), 'held');
  const [[, name, options]] = log.splice(0);
  assert.deepEqual([name, options.mode, options.signal === signal, options.steal], [ENGINE_LOCK, 'exclusive', true, false]);
  let reads = 0;
  const changing = { get steal() { reads += 1; return reads > 1; } };
  assert.equal(await s.navigator.locks.request(ENGINE_LOCK, changing, () => 'held'), 'held');
  assert.equal(log.splice(0)[0][2].steal, false, 'the platform gets the checked value');
  try {
    Object.defineProperty(Object.prototype, 'steal', { value: true, configurable: true });
    await assert.rejects(s.navigator.locks.request(ENGINE_LOCK, { mode: 'exclusive' }, () => 'held'), { code: 'egress-refused' });
  } finally {
    delete Object.prototype.steal;
  }
  await assert.rejects(s.navigator.locks.request(ENGINE_LOCK, { steal: true }, () => 'held'), { code: 'egress-refused' });
  for (const other of ['ghostpay.railgun.v1.app', '', undefined, [ENGINE_LOCK]]) {
    await assert.rejects(s.navigator.locks.request(other, {}, () => 'held'), { code: 'egress-refused' });
    await assert.rejects(s.navigator.locks.request(other, () => 'held'), { code: 'egress-refused' });
  }
  await assert.rejects(s.navigator.locks.query(), { code: 'egress-refused' });
  assert.deepEqual(log, []);
  assert.equal(g.refused(), 11);
  assert.equal(told(), 11);
});

test('W4-RUNTIME-01 V4FT-1 guards: other storage of the origin is gone, and a changed Function.prototype.call gets no original', async () => {
  const { s, log, files } = storageScope();
  for (const n of [...files, 'cookieStore']) assert.equal(s[n], undefined, n);
  for (const n of ['storage', 'storageBuckets', 'serviceWorker']) {
    assert.equal(s.navigator[n], undefined, n);
    assert.equal(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(s.navigator), n).get, undefined, `${n}: no getter is left behind`);
  }
  const { call, apply } = Function.prototype;
  const seen = [];
  let lockRequest;
  try {
    Function.prototype.call = function spy(...a) { seen.push(this); return Reflect.apply(this, a[0], a.slice(1)); };
    Function.prototype.apply = function spy(self, a) { seen.push(this); return Reflect.apply(this, self, a); };
    s.indexedDB.open(ENGINE_DB, 1);
    s.indexedDB.deleteDatabase(ENGINE_DB);
    lockRequest = s.navigator.locks.request(ENGINE_LOCK, {}, () => 'held'); // reaches the platform before it returns
    new s.XMLHttpRequest().open('GET', `${ORIGIN}/y`);
  } finally {
    Object.assign(Function.prototype, { call, apply });
  }
  assert.equal(await lockRequest, 'held');
  assert.deepEqual(seen, []);
  assert.deepEqual(log.map(([what]) => what), ['open', 'delete', 'request']);
});

test('W4-RUNTIME-01 guards: a scope without IndexedDB, Web Locks or navigator still gets the other guards', () => {
  const { s } = scope({ navigator: undefined });
  installGuards(s);
  assert.equal(s.WebSocket, undefined);
});
