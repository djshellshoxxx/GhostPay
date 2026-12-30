// Host page logic with fake window, fetch and Worker. RT-B01 and RT-B02 (manifest and worker).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startHost } from '../src/host.mjs';
import { serializeManifest } from '../src/manifest.mjs';

const ORIGIN = 'http://127.0.0.1:4100';
const HP = 'ghostpay.railgun-runtime.host';
const EPOCH = '0f'.repeat(16);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const CODE = Buffer.from('/* worker */');
const manifestOf = (over = {}) => ({
  format: 'ghostpay.railgun-runtime-manifest/v1', protocol: 1, runtime: '0.1.0',
  sdk: { wallet: '11.3.5', engine: '9.9.1', sharedModels: '8.2.3', snarkjs: '0.7.6' },
  index: { sha256: 'a'.repeat(64) }, host: { sha256: 'b'.repeat(64) }, worker: { file: `worker.${sha(CODE)}.js`, sha256: sha(CODE) },
  artifacts: { '01x02': { wasm: 'c'.repeat(64), zkey: 'd'.repeat(64), vkey: 'e'.repeat(64) } }, ...over,
});
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** Time for something that must not happen. */
const quiet = () => pause(50);
/** Waits for the answers, however slow the machine is, and then for one too many. */
const settle = async (h, count = 1) => {
  for (const end = Date.now() + 10_000; answers(h).length < count && Date.now() < end;) await pause(2);
  await quiet();
};

function setup({ manifest = serializeManifest(manifestOf()), code = CODE, onWorker = 'ready', topLevel = false } = {}) {
  const sent = [];
  const parent = { postMessage: (m, target) => sent.push({ m, target }) };
  const listeners = new Map();
  const add = (t, f) => listeners.set(t, [...(listeners.get(t) ?? []), f]);
  const window = { location: { origin: ORIGIN, href: `${ORIGIN}/railgun-runtime/index.html` }, addEventListener: add, removeEventListener: () => {}, document: { addEventListener: add } };
  window.parent = topLevel ? window : parent;
  if (topLevel) window.postMessage = parent.postMessage;
  const fetched = [];
  const workers = [];
  const urls = { made: 0, revoked: 0 };
  class FakeWorker {
    terminated = 0; messages = [];
    constructor(url, options) { this.url = url; this.options = options; workers.push(this); if (onWorker === 'throw') throw new Error('SecurityError'); }
    postMessage(m, t) {
      this.messages.push({ m, t });
      if (onWorker === 'ready') setTimeout(() => this.onmessage?.({ data: { t: 'ready' } }), 1);
      if (onWorker === 'error') setTimeout(() => this.onerror?.({ preventDefault() {} }), 1);
      if (onWorker === 'csp') setTimeout(() => { (listeners.get('securitypolicyviolation') ?? []).forEach((f) => f({ effectiveDirective: 'worker-src' })); this.onerror?.({ preventDefault() {} }); }, 1);
    }
    terminate() { this.terminated += 1; }
  }
  startHost({
    window, Worker: FakeWorker, startTimeoutMs: 200,
    URL: Object.assign(function U(...a) { return new URL(...a); }, { createObjectURL: () => { urls.made += 1; return `blob:${ORIGIN}/${urls.made}`; }, revokeObjectURL: () => { urls.revoked += 1; } }),
    fetch: async (url, init) => {
      fetched.push({ url: String(url), init });
      const body = String(url).endsWith('/manifest.json') ? manifest : code;
      if (body === null) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(Buffer.from(body)).buffer };
    },
  });
  const send = (data, over = {}) => (listeners.get('message') ?? []).forEach((f) => f({ source: window.parent, origin: ORIGIN, data, ports: [], ...over }));
  return { sent, send, fetched, workers, urls, port: () => { const p = { closed: 0, close() { this.closed += 1; } }; return p; }, pin: manifest === null ? '0'.repeat(64) : sha(manifest) };
}
const start = (h, over = {}) => ({ p: HP, v: 1, t: 'start', epoch: EPOCH, manifestSha256: h.pin, ...over });
const answers = (h) => h.sent.slice(1).map((x) => x.m);

test('RT-B01 host: announces itself to the parent of the own origin only', () => {
  const h = setup();
  assert.deepEqual(h.sent, [{ m: { p: HP, v: 1, t: 'host-ready' }, target: ORIGIN }]);
});

test('RT-B01 host: opened as a top-level page it does nothing', async () => {
  const h = setup({ topLevel: true });
  h.send(start(h), { ports: [h.port()] });
  await quiet();
  assert.equal(h.sent.length + h.fetched.length + h.workers.length, 0);
});

test('RT-B01 host: one start moves the port to one worker and answers started', async () => {
  const h = setup();
  const port = h.port();
  h.send(start(h), { ports: [port] });
  await settle(h);
  assert.deepEqual(answers(h), [{ p: HP, v: 1, t: 'started', epoch: EPOCH }]);
  assert.ok(h.sent.every((x) => x.target === ORIGIN));
  assert.equal(h.workers.length, 1);
  assert.deepEqual(h.workers[0].options, { type: 'module', name: 'ghostpay-railgun-runtime' });
  const [{ m, t }] = h.workers[0].messages;
  assert.equal(m.port, port);
  assert.deepEqual(t, [port]);
  assert.equal(m.epoch, EPOCH);
  assert.equal(m.base, `${ORIGIN}/railgun-runtime/`);
  assert.deepEqual(m.artifacts, manifestOf().artifacts);
  assert.deepEqual(h.urls, { made: 1, revoked: 1 });
  assert.equal(h.fetched[0].url, `${ORIGIN}/railgun-runtime/manifest.json`);
  assert.equal(h.fetched[0].init.cache, 'no-store');
  assert.equal(h.fetched[1].init.integrity, `sha256-${createHash('sha256').update(CODE).digest('base64')}`);
});

test('RT-B01 host: a second start is refused, also while the first is loading, and its port is closed', async () => {
  const h = setup();
  const [a, b, c] = [h.port(), h.port(), h.port()];
  h.send(start(h), { ports: [a] });
  h.send(start(h, { epoch: 'aa'.repeat(16) }), { ports: [b] });
  await settle(h);
  h.send(start(h), { ports: [c] });
  await settle(h);
  assert.equal(h.workers.length, 1);
  assert.deepEqual([a.closed, b.closed, c.closed], [0, 1, 1]);
  assert.equal(answers(h).length, 1);
});

test('RT-B01 host: another window, another origin or a malformed start is ignored', async () => {
  const h = setup();
  const good = start(h);
  const port = () => ({ ports: [h.port()] });
  h.send(good, { ...port(), source: {} });
  h.send(good, { ...port(), source: null });
  h.send(good, { ...port(), origin: 'https://example.com' });
  h.send(good, { ...port(), origin: 'null' });
  h.send(good, { ports: [] });
  h.send(good, { ports: [h.port(), h.port()] });
  for (const over of [{ p: 'x' }, { v: 2 }, { t: 'begin' }, { epoch: 'x' }, { epoch: EPOCH.toUpperCase() }, { manifestSha256: 'x' }, { extra: 1 }]) h.send({ ...good, ...over }, port());
  for (const junk of [null, 'start', 1, [], undefined]) h.send(junk, port());
  await quiet();
  assert.equal(h.fetched.length + h.workers.length + answers(h).length, 0);
  h.send(good, port()); // a good start still works
  await settle(h);
  assert.equal(answers(h)[0].t, 'started');
});

test('RT-B02 host: a manifest with another hash is refused before the worker is fetched', async () => {
  const h = setup();
  const port = h.port();
  h.send(start(h, { manifestSha256: 'f'.repeat(64) }), { ports: [port] });
  await settle(h);
  assert.deepEqual(answers(h), [{ p: HP, v: 1, t: 'refused', epoch: EPOCH, code: 'manifest' }]);
  assert.equal(h.fetched.length, 1);
  assert.equal(h.workers.length, 0);
  assert.equal(port.closed, 1);
});

test('RT-B02 host: a missing, malformed or non-canonical manifest is refused', async () => {
  const text = serializeManifest(manifestOf());
  const bad = [null, 'x', '[]', text.trimEnd(), text.replace(':1,', ': 1,'), serializeManifest(manifestOf({ protocol: 2 })), serializeManifest(manifestOf({ extra: 1 })),
    serializeManifest(manifestOf({ worker: { file: '../x.js', sha256: sha(CODE) } })), serializeManifest(manifestOf({ worker: { file: `worker.${'0'.repeat(64)}.js`, sha256: sha(CODE) } })),
    serializeManifest(manifestOf({ artifacts: {} })), serializeManifest(manifestOf({ artifacts: { '1x2': manifestOf().artifacts['01x02'] } }))];
  for (const manifest of bad) {
    const h = setup({ manifest });
    h.send(start(h), { ports: [h.port()] });
    await settle(h);
    assert.equal(answers(h)[0]?.code, 'manifest', String(manifest).slice(0, 60));
    assert.equal(h.workers.length, 0);
  }
});

test('RT-B02 host: a worker file with other bytes, or none, is refused even when integrity is ignored', async () => {
  for (const code of ['/* other */', null]) {
    const h = setup({ code });
    h.send(start(h), { ports: [h.port()] });
    await settle(h);
    assert.equal(answers(h)[0].code, 'worker');
    assert.equal(h.workers.length, 0);
  }
});

test('RT-B02 host: a worker that does not start is refused with the reason and ended', async () => {
  for (const [onWorker, code] of [['error', 'worker'], ['csp', 'csp'], ['throw', 'worker'], ['silent', 'worker']]) {
    const h = setup({ onWorker });
    h.send(start(h), { ports: [h.port()] });
    await settle(h);
    assert.equal(answers(h)[0]?.code, code, onWorker);
    assert.equal(h.urls.made, h.urls.revoked);
    if (onWorker !== 'throw') assert.equal(h.workers[0].terminated, 1);
  }
});

test('RT-B01 host: terminate needs the right epoch, ends the worker and is answered', async () => {
  const h = setup();
  h.send(start(h), { ports: [h.port()] });
  await settle(h);
  const end = { p: HP, v: 1, t: 'terminate', epoch: EPOCH };
  h.send({ ...end, epoch: 'aa'.repeat(16) });
  h.send({ ...end, extra: 1 });
  h.send(end, { source: {} });
  h.send(end, { origin: 'https://example.com' });
  assert.equal(h.workers[0].terminated, 0);
  h.send(end);
  assert.equal(h.workers[0].terminated, 1);
  assert.deepEqual(answers(h).at(-1), { p: HP, v: 1, t: 'terminated', epoch: EPOCH });
});

test('RT-B01 host: terminate during the start leaves no worker behind', async () => {
  const h = setup();
  h.send(start(h), { ports: [h.port()] });
  h.send({ p: HP, v: 1, t: 'terminate', epoch: EPOCH });
  await settle(h);
  assert.deepEqual(answers(h), [{ p: HP, v: 1, t: 'terminated', epoch: EPOCH }]);
  assert.equal(h.workers.filter((w) => w.terminated === 0).length, 0);
});
