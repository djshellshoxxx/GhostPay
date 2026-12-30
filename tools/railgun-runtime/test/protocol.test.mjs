// RT-P02 and the closed-schema rules of protocol v1, on the validator that the worker uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ERROR_CODES, HEAVY_OPS, LIMITS, OPS, P, V, checkReply, checkValue, decodeRequest, measure } from '../src/protocol.mjs';
import { expand, invalidMessages } from './vectors.testutil.mjs';

const EPOCH = 'ab'.repeat(16);
const ADDR = `0x${'1f'.repeat(20)}`;
const ZK = `0zk1${'q'.repeat(123)}`;
const base = (op, args) => ({ p: P, v: V, epoch: EPOCH, id: 7, t: 'req', op, args });
const GAS = { maxFeePerGas: '3', maxPriorityFeePerGas: '1' };
const buf = (n) => new Uint8Array(n).buffer;

/** One valid argument object per op. */
const GOOD = {
  boot: { chainId: 31337, proxy: ADDR, deploymentBlock: 0, rpcPath: '/rpc', storeKey: buf(32) },
  'wallet.create': { creationBlock: 3 },
  'wallet.import': { mnemonic: buf(80), creationBlock: 3, expectedAddress: null },
  'wallet.load': { expectedAddress: ZK },
  'wallet.derive': { mnemonic: buf(80) },
  'wallet.wipe': {},
  'engine.status': {},
  'engine.walletAddress': {},
  'engine.sync': { chainId: 31337 },
  'engine.balances': { chainId: 31337, token: ADDR },
  'engine.estimateGas': { operation: 'transfer', chainId: 31337, token: ADDR, amount: '12', recipient: ZK, sendWithPublicWallet: true },
  'engine.populateShield': { chainId: 31337, token: ADDR, amount: '12', recipient: ZK, from: ADDR },
  'engine.proveTransfer': { chainId: 31337, token: ADDR, amount: '12', recipient: ZK, sendWithPublicWallet: true, gas: GAS },
  'engine.proveUnshield': { chainId: 31337, token: ADDR, amount: '12', recipient: ADDR, sendWithPublicWallet: true, gas: GAS },
  'engine.artifacts': { nullifiers: 1, commitments: 2 },
  'engine.poiNodeStatus': { chainId: 31337 },
  'engine.activity': { chainId: 31337 },
  'restore.localState': { chainId: 31337 },
  'restore.scan': { chainId: 31337, fromBlock: 0 },
  'prover.verify': { vkey: '{}', publicSignals: ['1', '0'], proof: '{}' },
};
const TX = { chainId: 31337, to: ADDR, data: '0x00', value: '0', gasLimit: '1', maxFeePerGas: '1', maxPriorityFeePerGas: '1' };
const R16 = `0x${'0a'.repeat(16)}`;
const H32 = `0x${'0b'.repeat(32)}`;
const PROVED = { transaction: TX, nullifiers: [H32], outputs: [{ role: 'recipient', commitmentIndex: 0, random: R16, value: '1' }, { role: 'change', commitmentIndex: 1, random: R16, value: '0' }] };
/** One valid result value per op. */
const VALUES = {
  boot: { runtime: '0.1.0', sdk: { wallet: '11.3.5', engine: '9.9.1', sharedModels: '8.2.3', snarkjs: '0.7.6' }, store: 'empty', wallet: false, shapes: ['01x02', '02x02', '03x02'] },
  'wallet.create': { address: ZK, mnemonic: buf(80) },
  'wallet.import': { address: ZK },
  'wallet.load': { address: ZK },
  'wallet.derive': { address: ZK },
  'wallet.wipe': {},
  'engine.status': { ready: true, chainId: 31337, proxy: ADDR, poiRequired: false },
  'engine.walletAddress': { address: ZK },
  'engine.sync': { scannedToBlock: 9 },
  'engine.balances': { Spendable: '1', ShieldPending: '0', ProofSubmitted: '0', MissingInternalPOI: '0', MissingExternalPOI: '0', ShieldBlocked: '0', Spent: '0' },
  'engine.estimateGas': { gasLimit: '1', maxFeePerGas: '1', maxPriorityFeePerGas: '1' },
  'engine.populateShield': { approval: null, shield: TX, random: R16 },
  'engine.proveTransfer': PROVED,
  'engine.proveUnshield': PROVED,
  'engine.artifacts': { vkey: '{}', zkeySha256: 'a'.repeat(64), wasmSha256: 'b'.repeat(64) },
  'engine.poiNodeStatus': { status: 'not-configured' },
  'engine.activity': { firstBlock: 1, lastBlock: 2, scannedFromBlock: 0 },
  'restore.localState': { walletLoaded: true, scannedToBlock: 4, scannedAt: 1_700_000_000, address: ZK, scannedFromBlock: 0 },
  'restore.scan': { scannedToBlock: 4 },
  'prover.verify': { valid: true },
};

const refused = (msg, code) => {
  const r = decodeRequest(msg, EPOCH);
  assert.equal(r.ok, false);
  if (code !== undefined) assert.equal(r.code, code);
  return r;
};

const without = (o, key) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

test('RT-P02 worker validator: every op of the table round-trips', () => {
  assert.deepEqual([...OPS].sort(), Object.keys(GOOD).sort());
  assert.equal(OPS.length, 20);
  for (const op of OPS) {
    const r = decodeRequest(structuredClone(base(op, GOOD[op])), EPOCH);
    assert.equal(r.ok, true, `${op}: ${r.code}`);
    assert.equal(r.id, 7);
    assert.equal(r.op, op);
    assert.deepEqual(r.args, GOOD[op], op);
    assert.deepEqual(checkValue(op, VALUES[op]), VALUES[op], op);
  }
  assert.equal(checkValue('engine.activity', null), null);
});

test('RT-P02 worker validator: accepts and refuses exactly what the shared vectors of settlement-railgun say', () => {
  const file = process.env.RG_PROTOCOL_VECTORS ?? resolve(import.meta.dirname, '../../../packages/settlement-railgun/src/runtime/protocol.vectors.json');
  assert.ok(existsSync(file), `shared protocol vectors are missing: ${file}`);
  const v = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(v.format, 'ghostpay.railgun-runtime-vectors/v1');
  assert.deepEqual([...OPS].sort(), [...v.ops].sort());
  assert.deepEqual([...ERROR_CODES], v.codes);
  assert.deepEqual([...new Set(v.requests.map((r) => r.op))].sort(), [...v.ops].sort());
  let cases = 0;
  for (const r of v.requests) {
    const ok = decodeRequest(expand(r.message), v.epoch);
    assert.equal(ok.ok, true, `${r.name}: ${ok.code}`);
    assert.equal(ok.op, r.op);
    for (const bad of invalidMessages(r)) {
      const got = decodeRequest(bad.message, v.epoch);
      assert.equal(got.ok, false, `${r.name} / ${bad.name} was accepted`);
      assert.equal(got.code, bad.code ?? 'bad-request', `${r.name} / ${bad.name}`);
      cases += 1;
    }
  }
  for (const r of v.replies) {
    const ctx = { epoch: v.epoch, id: 7, op: r.op };
    assert.doesNotThrow(() => checkReply(expand(r.message), ctx), r.name);
    for (const bad of invalidMessages(r)) {
      assert.throws(() => checkReply(bad.message, ctx), { message: 'reply breaks the protocol' }, `${r.name} / ${bad.name} was accepted`);
      cases += 1;
    }
  }
  assert.ok(cases >= 200, `only ${cases} invalid cases ran`);
});

test('RT-P02 worker validator: unknown, missing and extra keys are refused for every op', () => {
  for (const op of OPS) {
    refused(base(op, { ...GOOD[op], extra: 1 }), 'bad-request');
    for (const k of Object.keys(GOOD[op])) {
      const rest = without(GOOD[op], k);
      refused(base(op, rest), 'bad-request');
    }
    const symbol = { ...GOOD[op] };
    symbol[Symbol('s')] = 1;
    refused(base(op, symbol), 'bad-request');
  }
});

test('RT-P02 worker validator: a broken envelope is not answerable (id 0)', () => {
  const good = base('engine.status', {});
  for (const patch of [{ p: 'x' }, { v: 2 }, { v: '1' }, { epoch: 'cd'.repeat(16) }, { epoch: EPOCH.toUpperCase() }, { id: 0 }, { id: 1.5 }, { id: 2 ** 31 }, { id: '7' }, { t: 'res' }, { more: true }]) {
    const r = refused({ ...good, ...patch }, 'bad-request');
    assert.equal(r.id, 0, JSON.stringify(patch));
  }
  for (const junk of [null, undefined, 1, 'x', [], [good], new Map(), new Date()]) assert.equal(refused(junk, 'bad-request').id, 0);
});

test('RT-P02 worker validator: a bad op or bad args keep the request id', () => {
  assert.deepEqual(refused(base('engine.sign', {})), { ok: false, id: 7, code: 'unsupported-op' });
  for (const op of ['__proto__', 'constructor', 'toString', 'engine.broadcast']) assert.deepEqual(refused(base(op, {})), { ok: false, id: 7, code: 'unsupported-op' });
  for (const op of [5, null, ['engine.status']]) assert.equal(refused(base(op, {}), 'bad-request').id, 7);
  for (const args of [null, [], 'x', 1]) assert.deepEqual(refused(base('engine.status', args)), { ok: false, id: 7, code: 'bad-request' });
});

test('RT-P02 worker validator: scalars are canonical', () => {
  const t = (over) => base('engine.proveTransfer', { ...GOOD['engine.proveTransfer'], ...over });
  for (const amount of ['01', '+1', '-1', '1.0', '1e3', '0x1', '', ' 1', '1'.repeat(79), 1, 1n]) refused(t({ amount }), 'bad-request');
  for (const token of [ADDR.toUpperCase(), ADDR.replace('1f', '1F'), `${ADDR}00`, ADDR.slice(2), 5]) refused(t({ token }), 'bad-request');
  for (const recipient of [ADDR, ZK.toUpperCase(), ZK.slice(0, -1), `${ZK}q`, `1zk1${'q'.repeat(123)}`]) refused(t({ recipient }), 'bad-request');
  refused(base('engine.proveUnshield', { ...GOOD['engine.proveUnshield'], recipient: ZK }), 'bad-request');
  for (const fromBlock of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '1', -0]) refused(base('restore.scan', { chainId: 31337, fromBlock }), 'bad-request');
  for (const n of [0, 14, 1.5]) refused(base('engine.artifacts', { nullifiers: n, commitments: 2 }), 'bad-request');
  refused(base('engine.estimateGas', { ...GOOD['engine.estimateGas'], operation: 'swap' }), 'bad-request');
  refused(base('engine.estimateGas', { ...GOOD['engine.estimateGas'], operation: 'unshield' }), 'bad-request'); // 0zk recipient
  refused(base('prover.verify', { ...GOOD['prover.verify'], publicSignals: [] }), 'bad-request');
  refused(base('prover.verify', { ...GOOD['prover.verify'], publicSignals: Array(65).fill('1') }), 'bad-request');
  const hole = ['1', '2'];
  delete hole[0];
  refused(base('prover.verify', { ...GOOD['prover.verify'], publicSignals: hole }), 'bad-request');
});

test('RT-P02 worker validator: relayed submission does not exist on the wire', () => {
  for (const op of ['engine.estimateGas', 'engine.proveTransfer', 'engine.proveUnshield']) {
    refused(base(op, { ...GOOD[op], sendWithPublicWallet: false }), 'bad-request');
    refused(base(op, { ...GOOD[op], broadcasterFee: { token: ADDR, amount: '1', recipient: ZK } }), 'bad-request');
    refused(base(op, { ...GOOD[op], minGasPrice: '1' }), 'bad-request');
  }
});

test('RT-P02 worker validator: only chain 31337 exists in v1', () => {
  for (const op of OPS.filter((o) => 'chainId' in GOOD[o])) {
    for (const chainId of [1, 11155111, 0, -1, '31337', 31338]) refused(base(op, { ...GOOD[op], chainId }), 'bad-request');
  }
  refused(base('boot', { ...GOOD.boot, rpcPath: 'https://example.com/' }), 'bad-request');
  refused(base('boot', { ...GOOD.boot, rpcPath: '//example.com' }), 'bad-request');
});

test('RT-P02 worker validator: buffers have the right type and size', () => {
  for (const storeKey of [buf(31), buf(33), new Uint8Array(32), '0'.repeat(32), null]) refused(base('boot', { ...GOOD.boot, storeKey }), 'bad-request');
  for (const mnemonic of [buf(0), buf(257), new Uint8Array(80), 'x']) refused(base('wallet.derive', { mnemonic }), 'bad-request');
});

test('RT-P02 worker validator: accessors, proxies and prototypes never run or pass', () => {
  let ran = 0;
  const args = Object.defineProperty({}, 'chainId', { enumerable: true, get: () => { ran += 1; return 31337; } });
  refused(base('engine.sync', args), 'bad-request');
  const msg = Object.defineProperty({ p: P, v: V, epoch: EPOCH, id: 7, t: 'req', args: {} }, 'op', { enumerable: true, get: () => { ran += 1; return 'engine.status'; } });
  refused(msg, 'bad-request');
  assert.equal(ran, 0);
  refused(base('engine.sync', Object.create({ chainId: 31337 })), 'bad-request');
  class A { chainId = 31337; }
  refused(base('engine.sync', new A()), 'bad-request');
  const hidden = Object.defineProperty({ chainId: 31337 }, 'x', { enumerable: false, value: 1 });
  refused(base('engine.sync', hidden), 'bad-request');
});

test('RT-P02 worker validator: request size is limited to 64 KiB and response size to 1 MiB', () => {
  assert.equal(LIMITS.request, 65_536);
  assert.equal(LIMITS.response, 1_048_576);
  assert.equal(LIMITS.depth, 6);
  const big = (n) => base('prover.verify', { vkey: `{"a":"${'x'.repeat(n)}"}`, publicSignals: ['1'], proof: '{}' });
  assert.equal(decodeRequest(big(60_000), EPOCH).ok, true);
  assert.equal(refused(big(70_000)).code, 'bad-request');
  assert.throws(() => checkValue('engine.artifacts', { ...VALUES['engine.artifacts'], vkey: 'x'.repeat(LIMITS.response + 1) }));
  let deep = {};
  for (let i = 0; i < 100_000; i++) deep = { deep };
  refused(base('engine.status', deep), 'bad-request');
  const cyc = {};
  cyc.self = cyc;
  refused(base('engine.status', cyc), 'bad-request');
});

test('RT-P02 worker validator: N01 and N02, the limits of the copy step count depth, texts and buffers exactly', () => {
  /** The message itself is level 1. */
  const nested = (levels) => { let v = {}; for (let i = 1; i < levels; i++) v = { a: v }; return v; };
  assert.equal(measure(nested(6), 10), 0);
  assert.equal(measure(nested(7), 10), null);
  let list = [];
  for (let i = 1; i < 6; i++) list = [list];
  assert.equal(measure(list, 10), 0);
  assert.equal(measure([list], 10), null);
  for (const limit of [LIMITS.request, LIMITS.response]) {
    assert.equal(measure({ a: buf(limit) }, limit), limit);
    assert.equal(measure({ a: buf(limit + 1) }, limit), null);
    assert.equal(measure({ a: buf(limit - 3), b: ['xyz'], c: 1, d: null, e: true }, limit), limit);
    assert.equal(measure({ a: buf(limit - 3), b: ['xyz'], c: 'z' }, limit), null);
  }
});

test('RT-P02 worker validator: a result that breaks its own schema throws instead of being sent', () => {
  for (const op of OPS) {
    assert.throws(() => checkValue(op, { ...(VALUES[op] ?? {}), extra: 1 }), op);
    for (const k of Object.keys(VALUES[op])) {
      const rest = without(VALUES[op], k);
      assert.throws(() => checkValue(op, rest), `${op}.${k}`);
    }
  }
  assert.throws(() => checkValue('engine.sync', { scannedToBlock: '9' }));
  assert.throws(() => checkValue('engine.proveTransfer', { ...PROVED, outputs: [{ ...PROVED.outputs[0], role: 'broadcaster-fee' }] }));
  assert.throws(() => checkValue('engine.poiNodeStatus', { status: 'reachable' }));
  assert.throws(() => checkValue('engine.populateShield', { approval: undefined, shield: TX, random: R16 }));
});

test('RT-P02 worker validator: only wallet.create has a result field that can hold seed words', () => {
  for (const op of OPS.filter((o) => o !== 'wallet.create')) {
    assert.throws(() => checkValue(op, { ...VALUES[op], mnemonic: buf(80) }), op);
  }
});

test('RT-P02 worker validator: fuzzed messages never throw and never pass by accident', () => {
  let seed = 0x5eed;
  const rnd = (n) => { seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0; return seed % n; };
  const junk = [null, undefined, 0, -1, 1.5, '', 'x', '0x', [], {}, true, buf(3), NaN, new Map(), () => 1, 10n, Symbol('x')];
  let accepted = 0;
  for (let i = 0; i < 20_000; i++) {
    const op = OPS[rnd(OPS.length)];
    const msg = base(op, { ...GOOD[op] });
    const target = rnd(3) === 0 ? msg : msg.args;
    const keys = Object.keys(target);
    if (keys.length === 0) continue;
    const key = keys[rnd(keys.length)];
    const value = junk[rnd(junk.length)];
    if (Object.is(target[key], value)) continue;
    target[key] = value;
    const r = decodeRequest(msg, EPOCH);
    if (r.ok) {
      // The only junk values that are valid somewhere: 0 for a block, null for expectedAddress, {} where args are empty,
      // three bytes for a seed buffer.
      const fine = (key === 'expectedAddress' && value === null) || (/Block$/.test(key) && value === 0) || (key === 'args' && Object.keys(GOOD[op]).length === 0)
        || (key === 'mnemonic' && value instanceof ArrayBuffer);
      assert.ok(fine, `${op}.${key} accepted ${String(value)}`);
      accepted += 1;
    } else assert.ok(ERROR_CODES.includes(r.code));
  }
  assert.ok(accepted < 2_000);
});

test('RT-P02 worker validator: heavy ops are the ones of the design', () => {
  assert.deepEqual([...HEAVY_OPS].sort(), ['boot', 'engine.estimateGas', 'engine.populateShield', 'engine.proveTransfer', 'engine.proveUnshield', 'engine.sync', 'prover.verify', 'restore.scan',
    'wallet.create', 'wallet.derive', 'wallet.import', 'wallet.load', 'wallet.wipe']);
});
