// Message rules of the worker with fake operations: order, busy, latch, events and reply checks. Node only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDispatcher } from '../src/dispatcher.mjs';
import { P, RuntimeError, V } from '../src/protocol.mjs';

const EPOCH = '0a'.repeat(16);
const ADDR = `0x${'1f'.repeat(20)}`;
const ZK = `0zk1${'q'.repeat(123)}`;
const BOOTED = { runtime: '0.1.0', sdk: { wallet: '1.0.0', engine: '1.0.0', sharedModels: '1.0.0', snarkjs: '1.0.0' }, store: 'empty', wallet: false, shapes: ['01x02'] };
const BOOT_ARGS = () => ({ chainId: 31337, proxy: ADDR, deploymentBlock: 0, rpcPath: '/rpc', storeKey: new ArrayBuffer(32) });
const tick = () => new Promise((r) => setImmediate(r));

function setup(ops = {}) {
  const sent = [];
  let ids = 0;
  const d = createDispatcher({
    epoch: EPOCH, send: (m, t) => sent.push({ m, t }),
    ops: { boot: async () => BOOTED, 'wallet.wipe': async () => ({}), 'engine.status': async () => ({ ready: true, chainId: 31337, proxy: ADDR, poiRequired: false }), 'engine.sync': async () => ({ scannedToBlock: 1 }), ...ops },
  });
  const req = (op, args = {}, over = {}) => { ids += 1; d.receive({ p: P, v: V, epoch: EPOCH, id: ids, t: 'req', op, args, ...over }); return ids; };
  const boot = async () => { req('boot', BOOT_ARGS()); await tick(); sent.length = 0; };
  return { d, sent, req, boot, messages: () => sent.map(({ m }) => { const { p, v, epoch, ...rest } = m; assert.deepEqual([p, v, epoch], [P, V, EPOCH]); return rest; }) };
}

test('dispatcher: nothing but boot and wipe works before boot', async () => {
  const s = setup();
  const a = s.req('engine.status');
  const b = s.req('engine.sync', { chainId: 31337 });
  assert.deepEqual(s.messages(), [{ id: a, t: 'res', ok: false, code: 'not-booted' }, { id: b, t: 'res', ok: false, code: 'not-booted' }]);
  s.sent.length = 0;
  const c = s.req('boot', BOOT_ARGS());
  const e = s.req('boot', BOOT_ARGS());
  const f = s.req('engine.status');
  await tick();
  assert.deepEqual(s.messages(), [{ id: e, t: 'res', ok: false, code: 'already-booted' }, { id: f, t: 'res', ok: false, code: 'not-booted' }, { id: c, t: 'res', ok: true, value: BOOTED }]);
  s.sent.length = 0;
  s.req('boot', BOOT_ARGS());
  assert.equal(s.messages()[0].code, 'already-booted');
});

test('dispatcher: one heavy op at a time, light ops still answer', async () => {
  let finish;
  const s = setup({ 'engine.sync': () => new Promise((r) => { finish = r; }) });
  await s.boot();
  const a = s.req('engine.sync', { chainId: 31337 });
  const b = s.req('engine.sync', { chainId: 31337 });
  const c = s.req('wallet.wipe');
  const l = s.req('engine.status');
  await tick();
  assert.deepEqual(s.messages().map((m) => [m.id, m.ok, m.code]), [[b, false, 'busy'], [c, false, 'busy'], [l, true, undefined]]);
  finish({ scannedToBlock: 5 });
  await tick();
  assert.deepEqual(s.messages().at(-1), { id: a, t: 'res', ok: true, value: { scannedToBlock: 5 } });
  s.req('engine.sync', { chainId: 31337 });
  await tick();
  assert.notEqual(s.messages().at(-1).code, 'busy');
});

test('dispatcher: a failed boot is answered, then latched once', async () => {
  for (const code of ['wrong-chain', 'proxy-mismatch', 'store-locked', 'store-corrupt', 'csp-not-enforced', 'rpc']) {
    const s = setup({ boot: async () => { throw new RuntimeError(code); } });
    const a = s.req('boot', BOOT_ARGS());
    await tick();
    const b = s.req('boot', BOOT_ARGS());
    const c = s.req('wallet.wipe');
    assert.deepEqual(s.messages(), [{ id: a, t: 'res', ok: false, code }, { id: 0, t: 'fatal', code }, { id: b, t: 'res', ok: false, code }, { id: c, t: 'res', ok: false, code }]);
  }
});

test('dispatcher: an op error keeps the runtime alive, an unknown error does not', async () => {
  const s = setup({ 'engine.sync': async () => { throw new RuntimeError('sync-incomplete', 'secret detail'); }, 'engine.status': async () => { throw new Error('secret text'); } });
  await s.boot();
  const a = s.req('engine.sync', { chainId: 31337 });
  await tick();
  const b = s.req('engine.status');
  await tick();
  assert.deepEqual(s.messages(), [{ id: a, t: 'res', ok: false, code: 'sync-incomplete' }, { id: b, t: 'res', ok: false, code: 'fatal' }, { id: 0, t: 'fatal', code: 'fatal' }]);
  assert.equal(JSON.stringify(s.sent).includes('secret'), false, 'error text must not cross the port');
});

test('dispatcher: a latched failure answers every open call at once and later results are dropped', async () => {
  let finish;
  const s = setup({ 'engine.sync': () => new Promise((r) => { finish = r; }) });
  await s.boot();
  const a = s.req('engine.sync', { chainId: 31337 });
  s.d.fail('store-write');
  s.d.fail('fatal');
  finish({ scannedToBlock: 5 });
  await tick();
  const b = s.req('engine.status');
  assert.deepEqual(s.messages(), [{ id: a, t: 'res', ok: false, code: 'store-write' }, { id: 0, t: 'fatal', code: 'store-write' }, { id: b, t: 'res', ok: false, code: 'store-write' }]);
});

test('dispatcher: a broken envelope or a reused open id ends the runtime', async () => {
  for (const over of [{ epoch: 'ff'.repeat(16) }, { v: 2 }, { id: 0 }, { t: 'res' }]) {
    const s = setup();
    await s.boot();
    s.req('engine.status', {}, over);
    assert.deepEqual(s.messages(), [{ id: 0, t: 'fatal', code: 'bad-request' }]);
  }
  const s = setup({ 'engine.sync': () => new Promise(() => {}) });
  await s.boot();
  const a = s.req('engine.sync', { chainId: 31337 });
  s.req('engine.status', {}, { id: a });
  assert.deepEqual(s.messages(), [{ id: a, t: 'res', ok: false, code: 'bad-request' }, { id: 0, t: 'fatal', code: 'bad-request' }]);
});

test('dispatcher: bad args and unknown ops are answered without a latch', async () => {
  const s = setup();
  await s.boot();
  s.req('engine.sync', { chainId: 1 });
  s.req('engine.sign', {});
  s.req('engine.status');
  await tick();
  assert.deepEqual(s.messages().map((m) => m.code ?? 'ok'), ['bad-request', 'unsupported-op', 'ok']);
});

test('dispatcher: a result that breaks the schema is not sent', async () => {
  const s = setup({ 'engine.status': async () => ({ ready: true, chainId: 31337, proxy: ADDR, poiRequired: false, mnemonic: 'x' }) });
  await s.boot();
  const a = s.req('engine.status');
  await tick();
  assert.deepEqual(s.messages(), [{ id: a, t: 'res', ok: false, code: 'fatal' }, { id: 0, t: 'fatal', code: 'fatal' }]);
});

test('dispatcher: events carry the call id, only rise and stop with the call', async () => {
  let emit;
  let finish;
  const s = setup({ 'engine.sync': (_a, e) => { emit = e; return new Promise((r) => { finish = r; }); } });
  await s.boot();
  const a = s.req('engine.sync', { chainId: 31337 });
  for (const n of [0, 0, 500, 400, 10_000, 20_000, -1, 0.5, NaN]) emit(n);
  finish({ scannedToBlock: 1 });
  await tick();
  emit(1);
  assert.deepEqual(s.messages(), [{ id: a, t: 'evt', kind: 'progress', n: 0 }, { id: a, t: 'evt', kind: 'progress', n: 500 }, { id: a, t: 'evt', kind: 'progress', n: 10_000 }, { id: a, t: 'res', ok: true, value: { scannedToBlock: 1 } }]);
});

test('dispatcher: seed bytes are transferred, not copied', async () => {
  const mnemonic = new TextEncoder().encode('synthetic words').buffer;
  const s = setup({ 'wallet.create': async () => ({ address: ZK, mnemonic }) });
  await s.boot();
  s.req('wallet.create', { creationBlock: 0 });
  await tick();
  assert.deepEqual(s.sent[0].t, [mnemonic]);
});

test('dispatcher: after a wipe nothing is accepted any more; a wipe also works without a boot', async () => {
  for (const booted of [true, false]) {
    const s = setup();
    if (booted) await s.boot();
    s.req('wallet.wipe');
    await tick();
    s.req('engine.status');
    s.req('boot', BOOT_ARGS());
    s.req('wallet.wipe');
    await tick();
    assert.deepEqual(s.messages().map((m) => m.code ?? 'ok'), ['ok', 'not-booted', 'not-booted', 'not-booted']);
  }
  const s = setup({ 'wallet.wipe': async () => { throw new RuntimeError('store-write'); } });
  await s.boot();
  s.req('wallet.wipe');
  await tick();
  assert.deepEqual(s.messages().map((m) => m.t), ['res', 'fatal'], 'a failed wipe leaves no usable engine');
});
