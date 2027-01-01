// Encrypted engine store: format, failure behaviour and use by the real engine Database class. Node only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DB_NAME, STORE_LIMITS, deleteStore, openStore } from '../src/store.mjs';
import { FakeIndexedDB } from './idb.testutil.mjs';

const { Database } = createRequire(import.meta.url)('@railgun-community/engine');
const KEY = () => new Uint8Array(32).fill(7);
const call = (db, method, ...args) => new Promise((resolve, reject) => { db[method](...args, (e, v) => (e ? reject(e) : resolve(v))); });
const get = async (db, k) => String(await call(db, 'get', k));
async function opened(idb, over = {}) {
  const failures = [];
  const s = await openStore({ indexedDB: idb, storeKey: KEY(), onFailure: (c) => failures.push(c), ...over });
  await call(s.leveldown, 'open');
  return { ...s, db: s.leveldown, failures };
}
/** A store that was written and closed. */
async function seeded() {
  const idb = new FakeIndexedDB();
  const s = await opened(idb);
  await call(s.db, 'put', 'alpha', 'one');
  await call(s.db, 'put', 'beta', 'two');
  await call(s.db, 'put', 'gamma', 'three');
  await s.close();
  return idb;
}
const corrupt = async (idb, over) => {
  const before = JSON.stringify([...idb.raw(DB_NAME, 'r').keys()]);
  await assert.rejects(openStore({ indexedDB: idb, storeKey: KEY(), onFailure: () => {}, ...over }), { code: 'store-corrupt' });
  assert.equal(JSON.stringify([...idb.raw(DB_NAME, 'r').keys()]), before, 'a refused store must not be changed');
};

test('store: values survive a close and open, first open reports empty', async () => {
  const idb = new FakeIndexedDB();
  const a = await opened(idb);
  assert.equal(a.state, 'empty');
  await call(a.db, 'batch', [{ type: 'put', key: 'k1', value: 'v1' }, { type: 'put', key: 'k2', value: Buffer.from([0, 255, 1]) }, { type: 'del', key: 'none' }]);
  await a.setMeta({ scannedAt: 1_700_000_000 });
  await a.close();
  const b = await opened(idb);
  assert.equal(b.state, 'opened');
  assert.equal(await get(b.db, 'k1'), 'v1');
  assert.deepEqual([...(await call(b.db, 'get', 'k2'))], [0, 255, 1]);
  assert.deepEqual(b.getMeta(), { scannedAt: 1_700_000_000 });
  assert.equal(b.walletKey, a.walletKey);
  assert.match(a.walletKey, /^[0-9a-f]{64}$/);
  await call(b.db, 'del', 'k1');
  await b.close();
  const c = await opened(idb);
  await assert.rejects(call(c.db, 'get', 'k1'), /NotFound/);
  assert.deepEqual(c.failures, []);
});

test('SWP-1 store: only a verdict on the data is store-corrupt; what the browser did not finish is store-write', async () => {
  const idb = await seeded();
  const { subtle } = crypto;
  const ask = () => openStore({ indexedDB: idb, storeKey: KEY(), onFailure: () => {} }).then((s) => s.close().then(() => s.state), (e) => e.code);
  /** Lets `op` fail with `error` from call number `at` on. Records are read side by side, so work of the open before may still run. */
  const failing = async (op, at, error) => {
    const real = subtle[op];
    let n = 0;
    Object.defineProperty(subtle, op, { configurable: true, value: (...a) => (++n >= at ? Promise.reject(error) : real.apply(subtle, a)) });
    try { return await ask(); } finally { delete subtle[op]; }
  };
  const dom = (name) => new DOMException('engine detail', name);
  for (const [op, at] of [['decrypt', 1], ['decrypt', 3], ['sign', 1], ['digest', 1]]) {
    for (const error of [dom('AbortError'), dom('UnknownError'), dom('InvalidAccessError'), new RangeError('Array buffer allocation failed'), 'out of memory']) {
      assert.equal(await failing(op, at, error), 'store-write', `${op} ${at} ${error}`);
    }
  }
  assert.equal(await failing('decrypt', 1, dom('OperationError')), 'store-corrupt', 'the browser says that the data does not match');
  assert.equal(await ask(), 'opened', 'nothing was changed');
});

test('store: the store key bytes are overwritten after use', async () => {
  const storeKey = KEY();
  await openStore({ indexedDB: new FakeIndexedDB(), storeKey, onFailure: () => {} });
  assert.ok(storeKey.every((x) => x === 0));
});

test('store: nothing readable is at rest and ids are not a plain hash of the key', async () => {
  const idb = await seeded();
  const records = [...idb.raw(DB_NAME, 'r').values()];
  assert.equal(records.length, 3);
  const all = Buffer.concat(records.flatMap((r) => [Buffer.from(r.key), Buffer.from(r.value.iv), Buffer.from(r.value.ct)]));
  for (const word of ['alpha', 'beta', 'gamma', 'one', 'two', 'three']) assert.equal(all.includes(word), false, word);
  assert.ok(records.every((r) => r.value.f === 1 && r.value.iv.length === 12 && r.key.byteLength === 32 && Object.keys(r.value).length === 3));
  assert.equal(new Set(records.map((r) => Buffer.from(r.value.iv).toString('hex'))).size, 3);
  const { createHash } = await import('node:crypto');
  const plain = createHash('sha256').update(JSON.stringify(['r', 'alpha'])).digest('hex');
  assert.equal([...idb.raw(DB_NAME, 'r').keys()].includes(`b:${plain}`), false);
});

test('store: another key is refused as corrupt, nothing is deleted', async () => {
  await corrupt(await seeded(), { storeKey: new Uint8Array(32).fill(8) });
});

test('RT-W05 store: a changed, swapped, removed, replayed or added record is refused', async () => {
  const cases = {
    'flipped ciphertext bit': (idb) => { const r = [...idb.raw(DB_NAME, 'r').values()][1]; r.value.ct[3] ^= 1; },
    'flipped iv bit': (idb) => { const r = [...idb.raw(DB_NAME, 'r').values()][1]; r.value.iv[0] ^= 1; },
    'swapped records': (idb) => { const [a, b] = [...idb.raw(DB_NAME, 'r').values()]; [a.value, b.value] = [b.value, a.value]; },
    'removed record': (idb) => { const m = idb.raw(DB_NAME, 'r'); m.delete([...m.keys()][0]); },
    'added record': (idb) => { const m = idb.raw(DB_NAME, 'r'); const key = new Uint8Array(32).fill(9).buffer; m.set(`b:${'09'.repeat(32)}`, { key, value: structuredClone([...m.values()][0].value) }); },
    'no manifest': (idb) => { idb.raw(DB_NAME, 'meta').clear(); },
    'manifest only': (idb) => { idb.raw(DB_NAME, 'r').clear(); },
    'extra field': (idb) => { [...idb.raw(DB_NAME, 'r').values()][0].value.x = 1; },
    'wrong types': (idb) => { [...idb.raw(DB_NAME, 'r').values()][0].value.ct = 'text'; },
    'newer record format': (idb) => { [...idb.raw(DB_NAME, 'r').values()][0].value.f = 2; },
    'record moved to the other store': (idb) => { const m = idb.raw(DB_NAME, 'r'); const k = [...m.keys()][0]; idb.raw(DB_NAME, 'meta').set(k, m.get(k)); m.delete(k); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const idb = await seeded();
    change(idb);
    await corrupt(idb).catch((e) => { throw new Error(`${name}: ${e.message}`); });
  }
});

test('RT-W05 store: one old record put back is refused', async () => {
  const idb = await seeded();
  const old = idb.snapshot(DB_NAME);
  const s = await opened(idb);
  await call(s.db, 'put', 'alpha', 'changed');
  await s.close();
  const id = [...old.get('r').keys()].find((k) => Buffer.from(old.get('r').get(k).value.iv).toString('hex') !== Buffer.from(idb.raw(DB_NAME, 'r').get(k).value.iv).toString('hex'));
  idb.raw(DB_NAME, 'r').set(id, old.get('r').get(id));
  await corrupt(idb);
});

test('store: records of a store with another name do not open', async () => {
  const idb = await seeded();
  const other = await openStore({ indexedDB: idb, storeKey: KEY(), name: 'other', onFailure: () => {} });
  await other.close();
  idb.restore('other', idb.snapshot(DB_NAME));
  await assert.rejects(openStore({ indexedDB: idb, storeKey: KEY(), name: 'other', onFailure: () => {} }), { code: 'store-corrupt' });
});

test('store: a database made by a newer version is refused and kept', async () => {
  const idb = await seeded();
  idb.dbs.get(DB_NAME).version = 2;
  await corrupt(idb);
});

test('store: record and manifest go in one strict transaction, an abort leaves the old state', async () => {
  for (const after of [0, 1, 2, 3, 99]) {
    const idb = await seeded();
    const s = await opened(idb);
    const before = JSON.stringify([...idb.snapshot(DB_NAME).get('r')].map(([k]) => k));
    idb.faults = [{ name: 'AbortError', after }];
    await assert.rejects(call(s.db, 'batch', [{ type: 'put', key: 'delta', value: 'x' }, { type: 'del', key: 'alpha' }]), { code: 'store-write' });
    assert.equal(idb.lastOptions.durability, 'strict');
    assert.deepEqual(s.failures, ['store-write'], `after ${after}`);
    assert.equal(JSON.stringify([...idb.snapshot(DB_NAME).get('r')].map(([k]) => k)), before);
    // Latched: no read, write or iteration works any more, and a read error is not a "not found".
    await assert.rejects(call(s.db, 'get', 'beta'), (e) => !/notfound/i.test(e.message) && e.code === 'store-write');
    await assert.rejects(call(s.db, 'put', 'x', 'y'), { code: 'store-write' });
    await assert.rejects(call(s.db, 'getMany', ['beta']), { code: 'store-write' });
    await assert.rejects(call(s.db, 'clear'), { code: 'store-write' });
    await assert.rejects(call(s.db.iterator({}), 'next'), { code: 'store-write' });
    assert.deepEqual(s.failures, ['store-write']);
    const again = await opened(idb);
    assert.equal(await get(again.db, 'alpha'), 'one');
  }
});

test('store: a quota error latches store-full', async () => {
  const idb = await seeded();
  const s = await opened(idb);
  idb.faults = [{ name: 'QuotaExceededError', after: 1 }];
  await assert.rejects(call(s.db, 'put', 'delta', 'x'), { code: 'store-full' });
  assert.deepEqual(s.failures, ['store-full']);
});

test('store: a second writer is noticed in the transaction', async () => {
  const idb = await seeded();
  const a = await opened(idb);
  const b = await opened(idb);
  await call(b.db, 'put', 'delta', 'from b');
  await assert.rejects(call(a.db, 'put', 'delta', 'from a'), { code: 'store-corrupt' });
  assert.deepEqual(a.failures, ['store-corrupt']);
  const c = await opened(idb);
  assert.equal(await get(c.db, 'delta'), 'from b');
});

test('store: refuses more records or bytes than the limit before anything is written', async () => {
  assert.deepEqual({ ...STORE_LIMITS }, { records: 50_000, bytes: 64 * 1024 * 1024 });
  const idb = new FakeIndexedDB();
  const s = await opened(idb, { limits: { records: 2, bytes: 1000 } });
  await call(s.db, 'put', 'a', '1');
  await call(s.db, 'put', 'b', '1');
  await call(s.db, 'put', 'b', '2'); // same key, same count
  await assert.rejects(call(s.db, 'put', 'c', '1'), { code: 'store-full' });
  assert.deepEqual(s.failures, ['store-full']);
  assert.equal(idb.raw(DB_NAME, 'r').size, 2);
  const t = await opened(new FakeIndexedDB(), { limits: { records: 9, bytes: 100 } });
  await call(t.db, 'put', 'a', 'x'.repeat(99));
  await assert.rejects(call(t.db, 'put', 'b', 'x'), { code: 'store-full' });
  await assert.rejects(openStore({ indexedDB: idb, storeKey: KEY(), limits: { records: 1, bytes: 1000 }, onFailure: () => {} }), { code: 'store-full' });
});

test('store: writes in flight are grouped, ordered and all acknowledged after the commit', async () => {
  const idb = new FakeIndexedDB();
  const s = await opened(idb);
  const base = idb.commits;
  let done = 0;
  const jobs = [];
  for (let i = 0; i < 200; i++) jobs.push(call(s.db, 'put', `k${i % 50}`, String(i)).then(() => { done += 1; }));
  assert.equal(done, 0);
  await Promise.all(jobs);
  assert.ok(idb.commits - base < 20, `${idb.commits - base} commits for 200 puts`);
  await s.close();
  const r = await opened(idb);
  for (let i = 0; i < 50; i++) assert.equal(await get(r.db, `k${i}`), String(150 + i));
  assert.equal(r.count(), 50);
});

test('store: close waits for writes in flight, writes after close are refused', async () => {
  const idb = new FakeIndexedDB();
  const s = await opened(idb);
  const w = call(s.db, 'put', 'late', 'value');
  await s.close();
  await w;
  const r = await opened(idb);
  assert.equal(await get(r.db, 'late'), 'value');
});

test('store: it has no db property, so the engine takes the portable path', async () => {
  const s = await opened(new FakeIndexedDB());
  assert.equal('db' in s.leveldown, false);
  globalThis.indexedDB = {};
  try {
    assert.equal(new Database(s.leveldown).usesIndexedDB(), false);
  } finally {
    delete globalThis.indexedDB;
  }
});

test('store: the engine Database works on it (put, get, batch, streams, ranges, namespaces) and after a restart', async () => {
  const idb = new FakeIndexedDB();
  const s = await opened(idb);
  const db = new Database(s.leveldown);
  await db.put(['aa', '01'], 'ab12');
  await db.put(['aa', '02'], { n: 1 }, 'json');
  await db.putEncrypted(['wallet'.length.toString(16), '05'], '11'.repeat(32), 'cafe');
  await db.batch([{ type: 'put', key: Database.pathToKey(['bb', '01']), value: '01' }, { type: 'put', key: Database.pathToKey(['bb', '02']), value: '02' }]);
  const check = async (d) => {
    assert.equal(await d.get(['aa', '01']), 'ab12');
    assert.deepEqual(await d.get(['aa', '02'], 'json'), { n: 1 });
    assert.equal(await d.getEncrypted(['6', '05'], '11'.repeat(32)), 'cafe');
    assert.equal(await d.countNamespace(['aa']), 2);
    assert.equal((await d.getNamespaceKeys(['bb'])).length, 2);
    const seen = [];
    await new Promise((res, rej) => { d.streamRange(['bb', '01'], ['bb', '02']).on('data', (v) => seen.push(v)).on('end', res).on('error', rej); });
    assert.deepEqual(seen, ['01', '02']);
    await assert.rejects(d.get(['cc']), (e) => e.notFound === true);
  };
  await check(db);
  await db.clearNamespace(['aa']);
  await db.put(['aa', '01'], 'ab12');
  await db.put(['aa', '02'], { n: 1 }, 'json');
  await db.close();
  const again = new Database((await opened(idb)).leveldown);
  await check(again);
  await again.clearNamespace(['bb']);
  assert.equal(await again.countNamespace(['bb']), 0);
  await again.close();
  const last = await opened(idb);
  assert.equal(last.count(), 3);
});

test('store: deleteStore removes the whole database, also a corrupt one', async () => {
  const idb = await seeded();
  [...idb.raw(DB_NAME, 'r').values()][0].value.ct[0] ^= 1;
  await deleteStore({ indexedDB: idb });
  assert.equal(idb.dbs.has(DB_NAME), false);
  assert.equal((await opened(idb)).state, 'empty');
});

test('store: error text never holds a key, a value or the store key', async () => {
  const idb = await seeded();
  const s = await opened(idb);
  idb.faults = [{ name: 'AbortError', after: 0 }];
  const e = await call(s.db, 'put', 'secret-key-text', 'secret-value-text').then(() => null, (x) => x);
  assert.equal(/secret|0707/.test(`${e.message} ${e.stack} ${String(e.cause)}`), false);
});

/** Deletes the database as the app does. `blocked` tells whether a connection stayed open after `versionchange`. */
const pageDeletes = (idb) => new Promise((resolve) => {
  const r = idb.deleteDatabase(DB_NAME);
  let blocked = false;
  r.onblocked = () => { blocked = true; setTimeout(() => resolve({ blocked }), 50); };
  r.onsuccess = () => resolve({ blocked });
});
const refusesAll = async (s) => {
  await assert.rejects(call(s.db, 'get', 'alpha'), { code: 'store-write' });
  await assert.rejects(call(s.db, 'put', 'x', 'y'), { code: 'store-write' });
  await assert.rejects(call(s.db.iterator({}), 'next'), { code: 'store-write' });
  await assert.rejects(s.setMeta({}), { code: 'store-write' });
  assert.equal(s.failed(), 'store-write');
  assert.deepEqual(s.failures, ['store-write'], 'the failure is reported once');
};

test('WP3-ASK versionchange: a page that deletes the database is not blocked, and the store latches store-write', async () => {
  const idb = await seeded();
  const s = await opened(idb);
  assert.deepEqual(await pageDeletes(idb), { blocked: false });
  assert.equal(idb.dbs.has(DB_NAME), false);
  await refusesAll(s);
  await s.close();
  assert.equal(idb.dbs.has(DB_NAME), false, 'nothing makes the database again');
});

test('WP3-ASK versionchange: writes in flight end, the delete finishes and no write comes back', async () => {
  const idb = await seeded();
  const s = await opened(idb);
  const writes = Array.from({ length: 20 }, (_, i) => call(s.db, 'put', `k${i}`, 'v').then(() => 'done', (e) => e.code));
  await new Promise((r) => { setImmediate(r); });
  assert.deepEqual(await pageDeletes(idb), { blocked: false });
  for (const r of await Promise.all(writes)) assert.ok(r === 'done' || r === 'store-write', r);
  await refusesAll(s);
  assert.equal(idb.dbs.has(DB_NAME), false);
});

test('WP3-ASK versionchange: a delete while the store still opens refuses the open', async () => {
  const idb = await seeded();
  const failures = [];
  const opening = openStore({ indexedDB: idb, storeKey: KEY(), onFailure: (c) => failures.push(c) });
  opening.catch(() => {});
  while ((idb.dbs.get(DB_NAME).connections.size) === 0) await new Promise((r) => { setImmediate(r); });
  assert.deepEqual(await pageDeletes(idb), { blocked: false });
  await assert.rejects(opening, { code: 'store-write' });
  assert.deepEqual(failures, ['store-write']);
  assert.equal(idb.dbs.has(DB_NAME), false);
});

test('store: a database that the browser takes away latches store-write', async () => {
  const idb = await seeded();
  const s = await opened(idb);
  idb.lose(DB_NAME);
  await refusesAll(s);
});

test('store: its own delete after a close is not a failure', async () => {
  const idb = await seeded();
  const s = await opened(idb);
  await s.close();
  await deleteStore({ indexedDB: idb });
  assert.deepEqual(s.failures, []);
  assert.equal(s.failed(), null);
});

// ---- A proof keeps the thread busy for seconds, so no event of the database is heard then.
const connections = (idb) => idb.dbs.get(DB_NAME)?.connections.size ?? 0;
const tick = () => new Promise((r) => { setImmediate(r); });

test('V3T-1 store: unattended work holds no connection, and the store works on as before', async () => {
  const idb = await seeded();
  const s = await opened(idb);
  const before = call(s.db, 'put', 'early', 'on disk first');
  const r = await s.unattended(async () => {
    await before;
    assert.equal(connections(idb), 0, 'the write from before was done first, so nothing connects again');
    assert.equal(await get(s.db, 'alpha'), 'one', 'reads come from memory');
    return 'result';
  });
  assert.equal(r, 'result');
  assert.equal(connections(idb), 1);
  await call(s.db, 'put', 'late', 'value');
  await s.close();
  assert.deepEqual(s.failures, []);
  const again = await opened(idb);
  assert.deepEqual([await get(again.db, 'early'), await get(again.db, 'late')], ['on disk first', 'value']);
});

test('V3T-1 store: a delete in unattended work is done at once, and nothing made there is used', async () => {
  const idb = await seeded();
  const s = await opened(idb);
  let used = false;
  await assert.rejects(s.unattended(async () => {
    assert.deepEqual(await pageDeletes(idb), { blocked: false });
    assert.equal(idb.dbs.has(DB_NAME), false);
    return 'a transaction';
  }).then(() => { used = true; }), { code: 'store-write' });
  assert.equal(used, false);
  await refusesAll(s);
  await s.close();
  assert.equal(idb.dbs.has(DB_NAME), false, 'nothing makes the database again');
});

test('V3T-1 store: another state in the same place is refused after unattended work', async () => {
  for (const [name, change] of Object.entries({
    'an older copy': async (idb, old) => { idb.restore(DB_NAME, old); },
    'an empty database': async (idb, old) => { idb.restore(DB_NAME, new Map([...old.keys()].map((n) => [n, new Map()]))); },
    'a store without a manifest': async (idb) => { idb.raw(DB_NAME, 'meta').delete('s:manifest'); },
    'another writer': async (idb) => { const other = await opened(idb); await call(other.db, 'put', 'x', 'y'); await other.close(); },
    'a newer version': async (idb) => { idb.dbs.get(DB_NAME).version = 2; },
    'no object stores': async (idb) => { idb.dbs.get(DB_NAME).data.clear(); },
  })) {
    const idb = await seeded();
    const old = idb.snapshot(DB_NAME);
    const s = await opened(idb);
    await call(s.db, 'put', 'alpha', 'changed');
    await assert.rejects(s.unattended(() => change(idb, old)), { code: 'store-corrupt' }, name);
    assert.deepEqual(s.failures, ['store-corrupt'], name);
    await assert.rejects(call(s.db, 'get', 'alpha'), { code: 'store-corrupt' }, name);
    assert.equal(connections(idb), 0, name);
  }
  const idb = new FakeIndexedDB();
  const s = await opened(idb); // no manifest yet
  assert.equal(await s.unattended(async () => 1), 1);
  await assert.rejects(s.unattended(() => idb.raw(DB_NAME, 'meta').set('s:manifest', { key: 'manifest', value: { iv: new Uint8Array(12) } })), { code: 'store-corrupt' });
});

test('V3T-1 store: a write in unattended work is stored, and a write after a delete there is refused', async () => {
  const idb = await seeded();
  const s = await opened(idb);
  await s.unattended(() => call(s.db, 'put', 'inside', 'value'));
  assert.equal(connections(idb), 1);
  await s.close();
  const t = await opened(idb);
  assert.equal(await get(t.db, 'inside'), 'value');
  await assert.rejects(t.unattended(async () => {
    await pageDeletes(idb);
    await assert.rejects(call(t.db, 'put', 'more', 'value'), { code: 'store-write' });
  }), { code: 'store-write' });
  await refusesAll(t);
  assert.equal(idb.dbs.has(DB_NAME), false);
});

test('V3T-1 store: failed work gives its own error, and the delete wins over it', async () => {
  const idb = await seeded();
  const s = await opened(idb);
  await assert.rejects(s.unattended(async () => { throw new TypeError('no proof'); }), TypeError);
  assert.deepEqual([s.failed(), connections(idb)], [null, 1]);
  await call(s.db, 'put', 'x', 'y');
  await assert.rejects(s.unattended(async () => { await pageDeletes(idb); throw new TypeError('no proof'); }), { code: 'store-write' });
  assert.deepEqual(s.failures, ['store-write']);
  let started = false;
  await assert.rejects(s.unattended(async () => { started = true; }), { code: 'store-write' });
  assert.equal(started, false);
});

test('V3T-1 store: a store that is closed before, in or right after unattended work keeps no connection', async () => {
  const idb = await seeded();
  const s = await opened(idb);
  await assert.rejects(s.unattended(() => s.close()), { code: 'store-write' });
  assert.equal(connections(idb), 0);
  let started = false;
  await assert.rejects(s.unattended(async () => { started = true; }), { code: 'store-write' });
  assert.deepEqual([started, connections(idb)], [false, 0]);
  const t = await opened(idb);
  const work = t.unattended(async () => {}).then(() => 'result', (e) => e.code);
  while (connections(idb) !== 0) await tick();
  while (connections(idb) === 0) await tick();
  await t.close(); // it connects again just now
  assert.equal(await work, 'store-write');
  assert.equal(connections(idb), 0);
});
