import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RailgunVaultError } from './errors';
import { APP_DB, STORES, commitRows, deleteDb, openAppDb, readRows } from './idb';
import { FakeIndexedDb } from './storage.testutil';

const code = async (f: () => Promise<unknown>): Promise<string> => {
  try { await f(); } catch (e) { if (e instanceof RailgunVaultError) return e.code; throw e; }
  return 'NO_ERROR';
};
const rec = (n: number): { f: 1; iv: Uint8Array<ArrayBuffer>; ct: Uint8Array<ArrayBuffer> } => ({ f: 1, iv: new Uint8Array(12).fill(n), ct: new Uint8Array(20).fill(n) });
const id = (n: number): Uint8Array<ArrayBuffer> => new Uint8Array(32).fill(n);
let idb: FakeIndexedDb;
const lost = vi.fn();
const open = async (): Promise<IDBDatabase> => {
  const db = await openAppDb(true, lost);
  if (db === null) throw new Error('not opened');
  return db;
};

beforeEach(() => { idb = new FakeIndexedDb().install(); lost.mockReset(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('app database', () => {
  it('a look at a missing database does not create one; creating makes the five stores of version 1', async () => {
    expect(await openAppDb(false, lost)).toBeNull();
    expect(idb.databases.size).toBe(0);
    (await open()).close();
    expect([...idb.raw(APP_DB).stores.keys()]).toEqual([...STORES]);
    expect(idb.raw(APP_DB).version).toBe(1);
    expect(await openAppDb(false, lost)).not.toBeNull();
  });

  it('RT-S12: a database of a higher version is refused and kept', async () => {
    (await open()).close();
    idb.raw(APP_DB).version = 2;
    expect(await code(() => openAppDb(false, lost))).toBe('newer-version');
    expect(await code(() => openAppDb(true, lost))).toBe('newer-version');
    expect(idb.raw(APP_DB).version).toBe(2);
  });

  it('missing stores are corrupt, a missing or refusing IndexedDB is unavailable', async () => {
    (await open()).close();
    idb.raw(APP_DB).stores.delete('docs');
    expect(await code(() => openAppDb(false, lost))).toBe('corrupt');
    vi.stubGlobal('indexedDB', undefined);
    expect(await code(() => openAppDb(false, lost))).toBe('unavailable');
    expect(await code(() => deleteDb(APP_DB))).toBe('unavailable');
    vi.stubGlobal('indexedDB', { open: () => { throw new DOMException('refused', 'SecurityError'); }, deleteDatabase: () => { throw new DOMException('refused', 'SecurityError'); } });
    expect(await code(() => openAppDb(true, lost))).toBe('unavailable');
    expect(await code(() => deleteDb(APP_DB))).toBe('unavailable');
  });

  it('a failed or blocked open is unavailable, and a late success is closed', async () => {
    const close = vi.fn();
    type Req = { result: unknown; error: { name: string } | null; onerror?: () => void; onblocked?: () => void; onsuccess?: () => void };
    const reqs: Req[] = [];
    vi.stubGlobal('indexedDB', { open: () => { const r: Req = { result: { close }, error: { name: 'UnknownError' } }; reqs.push(r); return r; } });
    const failed = code(() => openAppDb(true, lost));
    reqs[0]?.onerror?.();
    expect(await failed).toBe('unavailable');
    const blocked = code(() => openAppDb(true, lost));
    reqs[1]?.onblocked?.();
    reqs[1]?.onsuccess?.();
    expect(await blocked).toBe('unavailable');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('RT-S08: puts are one strict transaction and all of them or none are stored', async () => {
    const db = await open();
    await commitRows(db, [{ store: 'journal', key: id(1), iv: null, value: rec(1) }, { store: 'meta', key: 'manifest', iv: null, value: rec(2) }]);
    expect(idb.transactions.at(-1)).toEqual({ mode: 'readwrite', options: { durability: 'strict' }, scope: ['journal', 'meta'] });
    expect((await readRows(db)).map((r) => [r.store, r.key])).toEqual([['journal', id(1)], ['meta', 'manifest']]);
    const before = idb.snapshot(APP_DB);
    for (const index of [0, 1]) {
      idb.onPut = (op) => { if (op.index === index) throw new DOMException('disk', 'UnknownError'); };
      const step = commitRows(db, [{ store: 'journal', key: id(1), iv: rec(1).iv, value: rec(3) }, { store: 'meta', key: 'manifest', iv: rec(2).iv, value: rec(4) }]);
      expect(await code(() => step)).toBe('write-failed');
      expect(idb.snapshot(APP_DB)).toEqual(before);
    }
  });

  it('T8: a row that is not what the caller last saw stops the whole write', async () => {
    const db = await open();
    await commitRows(db, [{ store: 'journal', key: id(1), iv: null, value: rec(1) }, { store: 'meta', key: 'manifest', iv: null, value: rec(2) }]);
    const before = idb.snapshot(APP_DB);
    const write = (journalIv: Uint8Array<ArrayBuffer> | null, metaIv: Uint8Array<ArrayBuffer> | null): Promise<string> =>
      code(() => commitRows(db, [{ store: 'journal', key: id(1), iv: journalIv, value: rec(5) }, { store: 'meta', key: 'manifest', iv: metaIv, value: rec(6) }]));
    expect(await write(null, rec(2).iv)).toBe('conflict'); // exists already
    expect(await write(rec(9).iv, rec(2).iv)).toBe('conflict'); // another record
    expect(await write(rec(1).iv, rec(9).iv)).toBe('conflict'); // another manifest
    expect(await code(() => commitRows(db, [{ store: 'journal', key: id(7), iv: rec(7).iv, value: rec(5) }]))).toBe('conflict'); // gone
    expect(idb.snapshot(APP_DB)).toEqual(before);
    expect(await write(rec(1).iv, rec(2).iv)).toBe('NO_ERROR');
  });

  it('WP3-V7 T8: one different byte in the iv is a conflict', async () => {
    const db = await open();
    await commitRows(db, [{ store: 'docs', key: id(1), iv: null, value: rec(1) }]);
    for (let i = 0; i < 12; i++) {
      const iv = rec(1).iv;
      iv[i] = 9;
      expect(await code(() => commitRows(db, [{ store: 'docs', key: id(1), iv, value: rec(2) }]))).toBe('conflict');
    }
    expect([...idb.rows(APP_DB, 'docs').values()][0]?.value).toEqual(rec(1));
  });

  it('RT-S09: no room, at a put or at the commit, is quota', async () => {
    const db = await open();
    const put = (): Promise<string> => code(() => commitRows(db, [{ store: 'docs', key: id(1), iv: null, value: rec(1) }]));
    idb.onPut = () => { throw new DOMException('full', 'QuotaExceededError'); };
    expect(await put()).toBe('quota');
    idb.onPut = null;
    idb.onCommit = () => { throw new DOMException('full', 'QuotaExceededError'); };
    expect(await put()).toBe('quota');
    idb.onCommit = null;
    expect(idb.rows(APP_DB, 'docs').size).toBe(0);
    expect(await put()).toBe('NO_ERROR');
  });

  it('a delete or a lost connection closes it once and is reported; later use fails', async () => {
    const db = await open();
    await deleteDb(APP_DB);
    expect(idb.databases.size).toBe(0);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(await code(() => commitRows(db, [{ store: 'docs', key: id(1), iv: null, value: rec(1) }]))).toBe('write-failed');
    expect(await code(() => readRows(db))).toBe('unavailable');
    expect(idb.databases.size).toBe(0);
    await open();
    idb.loseConnections(APP_DB);
    expect(lost).toHaveBeenCalledTimes(2);
  });

  it('WP3-V5: an open that waits for a blocked delete ends as unavailable, and its late success is closed and creates nothing', async () => {
    (await open()).close();
    const release = idb.holdOpen(APP_DB);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const results = [deleteDb(APP_DB), openAppDb(false, lost), openAppDb(true, lost)].map((p) => code(() => p));
    await new Promise((r) => { setImmediate(() => setImmediate(r)); });
    vi.advanceTimersByTime(60_000);
    expect(await Promise.all(results)).toEqual(['unavailable', 'unavailable', 'unavailable']);
    vi.useRealTimers();
    release();
    await deleteDb(APP_DB); // ends only when the late connections are closed
    expect([idb.databases.size, lost.mock.calls.length]).toEqual([0, 0]);
    // An open that is only slow still works.
    (await open()).close();
    const again = idb.holdOpen(APP_DB);
    const [gone, db] = [deleteDb(APP_DB), openAppDb(false, lost)];
    setTimeout(again, 20);
    await gone;
    expect(await db).toBeNull();
  });

  it('a delete that another page blocks fails after a bounded wait instead of hanging', async () => {
    (await open()).close();
    const release = idb.holdOpen(APP_DB);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = code(() => deleteDb(APP_DB));
    await new Promise((r) => { setImmediate(() => setImmediate(r)); });
    vi.advanceTimersByTime(60_000);
    expect(await result).toBe('unavailable');
    release();
    // A short block is waited for.
    vi.useRealTimers();
    await new Promise((r) => { setImmediate(() => setImmediate(r)); });
    (await open()).close();
    const again = idb.holdOpen(APP_DB);
    const ok = deleteDb(APP_DB);
    setTimeout(again, 20);
    await ok;
    expect(idb.databases.size).toBe(0);
  });
});
