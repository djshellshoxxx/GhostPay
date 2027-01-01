// The rules of a complete scan, each one alone, against a fake SDK. With real contracts: runtime.browser.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCAN_ATTEMPTS, createScan } from '../src/scan.mjs';

/** A good SDK and store. Every function can be replaced. `runs` lists what was called, in order. */
function make({ head = 20, sdk = {}, store = {} } = {}) {
  const runs = [];
  const metas = [];
  let handlers = null;
  const good = {
    refresh: async () => {}, rescan: async () => {}, idle: async () => {}, listen: (h) => { handlers = h; },
    lastSyncedBlock: async () => 20, forgetCursor: async () => {}, caughtUp: async () => true, compare: async () => 'equal', ...sdk,
  };
  const logged = Object.fromEntries(Object.entries(good).map(([k, f]) => [k, (...a) => { if (['refresh', 'rescan', 'forgetCursor'].includes(k)) runs.push(k); return f(...a); }]));
  const scan = createScan({
    headBlock: async () => head, sdk: logged, retryMs: 0, checkpointMs: 1,
    store: { flush: async () => {}, failed: () => null, getMeta: () => metas.at(-1) ?? {}, setMeta: async (m) => { metas.push(m); runs.push('meta'); }, ...store },
  });
  return { scan, runs, metas, event: (name, ...a) => handlers[name](...a), listening: () => handlers !== null };
}
const incomplete = { code: 'sync-incomplete' };
const thrice = (x) => Array.from({ length: SCAN_ATTEMPTS }, () => x);

test('RT-W06 scan: success stores the block and the time, and stops listening', async () => {
  const m = make();
  const seen = [];
  const before = Math.floor(Date.now() / 1000);
  assert.equal(await m.scan({ onProgress: (f) => seen.push(f) }), 20);
  assert.deepEqual(m.runs, ['refresh', 'meta']);
  assert.equal(m.metas[0].scannedTo, 20);
  assert.ok(m.metas[0].scannedAt >= before && m.metas[0].scannedAt <= before + 5);
  assert.deepEqual(seen, [1]);
  assert.equal(m.listening(), false);
});

// WP2-V01: every rule on its own. All the others hold in each case.
const alone = {
  'the SDK call throws': () => make({ sdk: { refresh: async () => { throw new Error('secret text'); } } }),
  'the SDK reports an incomplete scan': () => { const m = make({ sdk: { refresh: async () => m.event('onIncomplete') } }); return m; },
  'nothing was synced yet': () => make({ sdk: { lastSyncedBlock: async () => null } }),
  'the SDK stopped one block below the head': () => make({ head: 21 }),
  'the wallet has not read every leaf': () => make({ sdk: { caughtUp: async () => false } }),
  'the store has failed': () => make({ store: { failed: () => 'store-write' } }),
  'the tree differs from the contract': () => make({ sdk: { compare: async () => 'leaves' } }),
  'a note was spent on chain': () => make({ sdk: { compare: async () => 'spent' } }),
  'the contract cannot be read': () => make({ sdk: { compare: async () => { throw new Error('secret text'); } } }),
  'the comparison gives something unknown': () => make({ sdk: { compare: async () => undefined } }),
};
for (const [name, setup] of Object.entries(alone)) {
  test(`RT-W06 WP2-V01 scan: refused when only this fails: ${name}`, async () => {
    const m = setup();
    await assert.rejects(m.scan(), incomplete);
    assert.equal(m.runs.filter((r) => r === 'refresh' || r === 'rescan').length, SCAN_ATTEMPTS);
    assert.equal(m.metas.some((x) => x.scannedTo !== undefined), false, 'no block is recorded as scanned');
    assert.equal(m.listening(), false);
  });
}

test('RT-W06 WP2-V01 scan: one bad attempt is repeated, and its incomplete event does not count for the next one', async () => {
  let n = 0;
  const m = make({ sdk: { refresh: async () => { n += 1; if (n === 1) m.event('onIncomplete'); } } });
  assert.equal(await m.scan(), 20);
  assert.deepEqual(m.runs, ['refresh', 'forgetCursor', 'refresh', 'meta']);
});

test('RT-W06 WP2-V03 scan: missing leaves move the start back, a missing spend reads everything again', async () => {
  const leaves = ['leaves', 'equal'];
  const a = make({ sdk: { compare: async () => leaves.shift() } });
  assert.equal(await a.scan(), 20);
  assert.deepEqual(a.runs, ['refresh', 'forgetCursor', 'refresh', 'meta']);
  assert.equal(a.metas.length, 1, 'what was complete before stays recorded');
  const spent = ['spent', 'equal'];
  const b = make({ sdk: { compare: async () => spent.shift() } });
  assert.equal(await b.scan(), 20);
  assert.deepEqual(b.runs, ['refresh', 'meta', 'rescan', 'meta']);
  assert.deepEqual(b.metas[0], { rescan: true }, 'the record goes first, because the rescan deletes what it stands for');
  assert.deepEqual(Object.keys(b.metas[1]).sort(), ['scannedAt', 'scannedTo']);
  assert.equal(b.metas[1].scannedTo, 20);
});

test('RT-W06 WP2-V03 scan: a rescan that began is finished by a rescan, also in the next worker', async () => {
  const kept = { rescan: true };
  const m = make({ store: { getMeta: () => kept } });
  assert.equal(await m.scan(), 20);
  assert.deepEqual(m.runs, ['meta', 'rescan', 'meta']);
  const verdicts = ['spent', new Error('down'), new Error('down')];
  const bad = make({ sdk: { compare: async () => { const v = verdicts.shift(); if (v instanceof Error) throw v; return v; } } });
  await assert.rejects(bad.scan(), incomplete);
  assert.deepEqual(bad.runs.filter((r) => r !== 'meta'), ['refresh', 'rescan', 'rescan']);
  assert.deepEqual(bad.metas.at(-1), { rescan: true });
});

test('RT-W06 WP2-V03 scan: every failed attempt moves the start back, whatever failed, and an error in that is not fatal', async () => {
  // A worker that ended before the comparison leaves a start block behind the missing log. Then no comparison is reached.
  for (const sdk of [{ lastSyncedBlock: async () => 19 }, { refresh: async () => { throw new Error('down'); } }, { caughtUp: async () => false }]) {
    const m = make({ sdk });
    await assert.rejects(m.scan(), incomplete);
    assert.deepEqual(m.runs, thrice(['refresh', 'forgetCursor']).flat());
  }
  await assert.rejects(make({ sdk: { compare: async () => 'leaves', forgetCursor: async () => { throw new Error('secret text'); } } }).scan(), incomplete);
});

test('RT-W06 WP2-V03 scan: the start also moves back after the last attempt, so the next call can repair it', async () => {
  const m = make({ sdk: { compare: async () => 'leaves' } });
  await assert.rejects(m.scan(), incomplete);
  assert.deepEqual(m.runs, thrice(['refresh', 'forgetCursor']).flat());
});

test('restore.scan: checkpoints are flushed first, only rise, and the end is never below one', async () => {
  const blocks = [5, 9, 25];
  let at = 5;
  const order = [];
  const m = make({
    head: 10,
    sdk: { lastSyncedBlock: async () => at, refresh: async () => { for (const b of blocks) { at = b; await new Promise((r) => { setTimeout(r, 30); }); } at = 12; } },
    store: { flush: async () => { order.push('flush'); } },
  });
  const seen = [];
  await assert.rejects(m.scan({ onBlock: (b) => { assert.equal(order.at(-1), 'flush'); order.push(b); seen.push(b); } }), incomplete, 'the head went from 25 back to 12');
  assert.deepEqual(seen, blocks);
  const ok = make({ head: 10, sdk: { lastSyncedBlock: async () => 12 } });
  const last = [];
  assert.equal(await ok.scan({ onBlock: (b) => last.push(b) }), 12);
  assert.equal(last.at(-1), 12);
});

test('restore.scan: an error in the checkpoints ends the attempt, not the runtime', async (t) => {
  const loose = [];
  const hear = (e) => loose.push(e);
  process.on('unhandledRejection', hear);
  t.after(() => process.off('unhandledRejection', hear));
  const slow = async () => { await new Promise((r) => { setTimeout(r, 20); }); };
  const m = make({ sdk: { refresh: slow, lastSyncedBlock: async () => { throw new Error('secret text'); } } });
  await assert.rejects(m.scan({ onBlock: () => {} }), incomplete);
  await slow();
  assert.deepEqual(loose, [], 'the worker ends for good on an unhandled rejection');
});

test('restore.scan: a failed store stops the checkpoints', async () => {
  let failed = null;
  const m = make({ sdk: { refresh: async () => { failed = 'store-write'; await new Promise((r) => { setTimeout(r, 20); }); } }, store: { failed: () => failed } });
  const seen = [];
  await assert.rejects(m.scan({ onBlock: (b) => seen.push(b) }), incomplete);
  assert.deepEqual(seen, []);
});

test('RT-W06 scan: a failing head request is reported as it is, and nothing is scanned', async () => {
  const m = make();
  const scan = createScan({ headBlock: async () => { throw Object.assign(new Error('x'), { code: 'rpc' }); }, sdk: {}, store: {} });
  await assert.rejects(scan(), { code: 'rpc' });
  assert.deepEqual(m.runs, []);
});
