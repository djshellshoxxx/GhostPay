import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RailgunVaultError, createVault, deleteAllRailgunData, vaultExists, withRailgunTabLock } from './index';
import { type FakeStorage, type RawStore, FakeIndexedDb, installLocalStorage, installLocks } from './storage.testutil';

const LOCK = 'ghostpay.railgun.v1.app';
const code = async (f: () => Promise<unknown>): Promise<string> => {
  try { await f(); } catch (e) { if (e instanceof RailgunVaultError) return e.code; throw e; }
  return 'NO_ERROR';
};
let idb: FakeIndexedDb;
let local: FakeStorage;
let locks: ReturnType<typeof installLocks>;
beforeEach(() => { idb = new FakeIndexedDb().install(); local = installLocalStorage(); locks = installLocks(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('one tab at a time', () => {
  it('RT-S07: a second tab gets open-elsewhere without waiting, and the lock once the first is done', async () => {
    let finish: (v: string) => void = () => undefined;
    const first = withRailgunTabLock((signal) => new Promise<string>((resolve) => { finish = resolve; expect(signal.aborted).toBe(false); }));
    const second = vi.fn(() => Promise.resolve('ran'));
    expect(locks.held.has(LOCK)).toBe(true);
    expect(await withRailgunTabLock(second)).toBe('open-elsewhere');
    expect(second).not.toHaveBeenCalled();
    finish('done');
    expect(await first).toBe('done');
    expect(await withRailgunTabLock(second)).toBe('ran');
    expect(locks.held.size).toBe(0);
  });

  it('RT-S07: an error of the holder passes through and frees the lock', async () => {
    const boom = new Error('from run');
    await expect(withRailgunTabLock(() => Promise.reject(boom))).rejects.toBe(boom);
    expect(locks.held.size).toBe(0);
  });

  it('RT-S07: a lock taken away aborts the signal, so the holder can lock its session', async () => {
    let seen: AbortSignal | undefined;
    const held = code(() => withRailgunTabLock((signal) => { seen = signal; return new Promise(() => undefined); }));
    expect(seen?.aborted).toBe(false);
    locks.steal(LOCK);
    expect(await held).toBe('unavailable');
    expect(seen?.aborted).toBe(true);
  });

  it('RT-S07: a browser without Web Locks is refused', async () => {
    const run = vi.fn(() => Promise.resolve(1));
    for (const nav of [undefined, {}, { locks: null }, { locks: { request: () => Promise.reject(new DOMException('refused', 'SecurityError')) } }]) {
      vi.stubGlobal('navigator', nav);
      expect(await code(() => withRailgunTabLock(run))).toBe('unavailable');
    }
    expect(run).not.toHaveBeenCalled();
  });
});

describe('deleteAllRailgunData', () => {
  const ENGINE = 'ghostpay-railgun-engine';
  const seedEngine = (): void => { idb.databases.set(ENGINE, { version: 1, stores: new Map<string, RawStore>([['r', new Map()], ['meta', new Map()]]) }); };

  it('removes the app database, the worker database and the anchor, and nothing else', async () => {
    const v = await createVault('correct horse battery');
    await v.docs.put('profile', new Uint8Array([1]));
    seedEngine();
    idb.databases.set('ghostpay-tags', { version: 2, stores: new Map() });
    local.map.set('ghostpay.settings', 'keep');
    await deleteAllRailgunData();
    expect([...idb.databases.keys()]).toEqual(['ghostpay-tags']);
    expect([...local.map]).toEqual([['ghostpay.settings', 'keep']]);
    expect(v.failed()).toBe('unavailable'); // the open vault lost its connection
    expect(await vaultExists()).toBe(false);
    await deleteAllRailgunData(); // nothing left is fine
  });

  it('a wipe that starts while a write runs leaves no anchor behind, and the write is reported as failed', async () => {
    const v = await createVault('correct horse battery');
    const wipe: Promise<void>[] = [];
    idb.onPut = () => { if (wipe.length === 0) wipe.push(deleteAllRailgunData()); };
    expect(await code(() => v.docs.put('profile', new Uint8Array([1])))).toBe('unavailable');
    await Promise.all(wipe);
    expect([idb.databases.size, local.map.size, v.failed()]).toEqual([0, 0, 'unavailable']);
  });

  it('tries every part and says so when one is not confirmed', async () => {
    (await createVault('correct horse battery')).lock();
    seedEngine();
    const release = idb.holdOpen(ENGINE); // a worker that does not let go
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = code(() => deleteAllRailgunData());
    for (let i = 0; i < 6; i++) await new Promise((r) => { setImmediate(r); });
    vi.advanceTimersByTime(60_000);
    expect(await result).toBe('unavailable');
    expect([...idb.databases.keys()]).toEqual([ENGINE]);
    expect(local.map.size).toBe(0);
    release();
    vi.useRealTimers();
    for (let i = 0; i < 4; i++) await new Promise((r) => { setImmediate(r); });
    expect(idb.databases.size).toBe(0); // the browser finishes the delete once the connection is gone
    (await createVault('correct horse battery')).lock();
    local.failWrite = new DOMException('refused', 'SecurityError');
    expect(await code(() => deleteAllRailgunData())).toBe('unavailable');
    expect(idb.databases.size).toBe(0);
  });
});
