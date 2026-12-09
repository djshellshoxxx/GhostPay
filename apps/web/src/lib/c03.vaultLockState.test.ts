import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AppLockReason, notifyAppLock, subscribeAppLock } from './appLock';
import { IdbTagStore } from './idbStore';

interface FakeTxOptions {
  revisionResult?: unknown;
  recordsResult?: unknown;
}

function makeFakeIdb({ revisionResult = 0, recordsResult = [] }: FakeTxOptions): {
  readonly requests: { result: IDBDatabase; onerror?: () => void; onsuccess?: () => void }[];
  readonly open: ReturnType<typeof vi.fn>;
  readonly putCalls: unknown[];
  readonly metaPutCalls: unknown[];
  readonly abortCalls: number[];
} {
  const requests: { result: IDBDatabase; onerror?: () => void; onsuccess?: () => void }[] = [];
  const putCalls: unknown[] = [];
  const metaPutCalls: unknown[] = [];
  const abortCalls: number[] = [];

  const db = {
    close: vi.fn(),
    transaction: () => {
      const metaReq = { result: revisionResult };
      const profileReq = { result: undefined };
      const recordsReq = { result: recordsResult, onsuccess: undefined as (() => void) | undefined };
      const lastMetaReq = { onsuccess: undefined as (() => void) | undefined };
      const tx = {
        oncomplete: undefined as (() => void) | undefined,
        onabort: undefined as (() => void) | undefined,
        onerror: undefined as (() => void) | undefined,
        abort: () => {
          abortCalls.push(1);
          queueMicrotask(() => {
            tx.onabort?.();
          });
        },
        objectStore: (name: string) => {
          if (name === 'meta') {
            return {
              get: (key: string) => (key === 'revision' ? metaReq : profileReq),
              put: (val: unknown, key: string) => {
                metaPutCalls.push({ key, val });
                queueMicrotask(() => {
                  lastMetaReq.onsuccess?.();
                  tx.oncomplete?.();
                });
                return lastMetaReq;
              },
              delete: vi.fn(),
            };
          }
          return {
            getAll: () => {
              queueMicrotask(() => {
                if (recordsReq.onsuccess) recordsReq.onsuccess();
                else tx.oncomplete?.();
              });
              return recordsReq;
            },
            put: (val: unknown) => {
              putCalls.push(val);
            },
            delete: vi.fn(),
            clear: vi.fn(),
          };
        },
      };
      return tx;
    },
  } as unknown as IDBDatabase;

  const open = vi.fn(() => {
    const req = { result: db };
    requests.push(req);
    return req;
  });
  vi.stubGlobal('indexedDB', { open });
  return { requests, open, putCalls, metaPutCalls, abortCalls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('C03 IdbTagStore revision, record shape, and handle-close hardening', () => {
  it.each(['bad', -1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER, null, {}])(
    'getSnapshot rejects corrupt META revision %j',
    async (corruptRevision) => {
      const { requests } = makeFakeIdb({ revisionResult: corruptRevision });
      const store = new IdbTagStore();
      const pending = store.getSnapshot();
      requests[0]!.onsuccess?.();
      await expect(pending).rejects.toThrow(/Corrupt IndexedDB revision/);
    },
  );

  it('getSnapshot rejects non-array records result', async () => {
    const { requests } = makeFakeIdb({ revisionResult: 1, recordsResult: { broken: true } });
    const store = new IdbTagStore();
    const pending = store.getSnapshot();
    requests[0]!.onsuccess?.();
    await expect(pending).rejects.toThrow(/Corrupt IndexedDB records/);
  });

  it.each(['bad', -1, Number.NaN, Number.MAX_SAFE_INTEGER])(
    'applyBatch aborts transaction without writing when revision is corrupt (%j)',
    async (corruptRevision) => {
      const { requests, putCalls, metaPutCalls, abortCalls } = makeFakeIdb({ revisionResult: corruptRevision });
      const store = new IdbTagStore();
      const pending = store.applyBatch({ puts: [], deleteIds: [] });
      requests[0]!.onsuccess?.();
      await expect(pending).rejects.toThrow(/Corrupt IndexedDB revision/);
      expect(abortCalls).toHaveLength(1);
      expect(putCalls).toHaveLength(0);
      expect(metaPutCalls).toHaveLength(0);
    },
  );

  it('applyBatch aborts transaction without writing when records result is non-array', async () => {
    const { requests, putCalls, metaPutCalls, abortCalls } = makeFakeIdb({ revisionResult: 1, recordsResult: 'not-array' });
    const store = new IdbTagStore();
    const pending = store.applyBatch({ puts: [], deleteIds: [] });
    requests[0]!.onsuccess?.();
    await expect(pending).rejects.toThrow(/Corrupt IndexedDB records/);
    expect(abortCalls).toHaveLength(1);
    expect(putCalls).toHaveLength(0);
    expect(metaPutCalls).toHaveLength(0);
  });

  it('closes a late onsuccess database handle arriving after onerror without clobbering a retry connection', async () => {
    const { requests, open } = makeFakeIdb({});
    const store = new IdbTagStore();

    const first = store.getSnapshot();
    requests[0]!.onerror?.();
    await expect(first).rejects.toThrow('IndexedDB unavailable');

    const retry = store.getSnapshot();
    expect(open).toHaveBeenCalledTimes(2);
    const lateClose = vi.spyOn(requests[0]!.result, 'close');
    requests[0]!.onsuccess?.();
    expect(lateClose).toHaveBeenCalledOnce();

    requests[1]!.onsuccess?.();
    await expect(retry).resolves.toEqual({ records: [], revision: 0 });
  });

  it('fails closed cleanly when indexedDB is unavailable or open is missing', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const store = new IdbTagStore();
    await expect(store.getSnapshot()).rejects.toThrow('IndexedDB unavailable');
  });
});

describe('C03 appLock broadcast validation and re-entrancy bounds', () => {
  it('rejects non-function listeners and invalid lock reasons with TypeError', () => {
    expect(() => subscribeAppLock(null as unknown as (r: AppLockReason) => void)).toThrow(TypeError);
    expect(() => notifyAppLock('timeout' as unknown as AppLockReason)).toThrow(TypeError);
  });

  it('skips a listener unsubscribed earlier during the same notifyAppLock broadcast', () => {
    const called: string[] = [];
    let offB: () => void = () => undefined;
    const offA = subscribeAppLock(() => {
      called.push('a');
      offB();
    });
    offB = subscribeAppLock(() => {
      called.push('b');
    });
    try {
      notifyAppLock('manual');
      expect(called).toEqual(['a']);
    } finally {
      offA();
      offB();
    }
  });

  it('bounds re-entrant notifyAppLock calls without throwing RangeError while still locking subscribers', () => {
    let calls = 0;
    const secondary = vi.fn();
    const offRecursive = subscribeAppLock(() => {
      calls += 1;
      notifyAppLock('idle');
    });
    const offSecondary = subscribeAppLock(secondary);
    try {
      expect(() => {
        notifyAppLock('idle');
      }).not.toThrow();
      expect(calls).toBeGreaterThanOrEqual(1);
      expect(calls).toBeLessThanOrEqual(8);
      expect(secondary).toHaveBeenCalledTimes(calls);
    } finally {
      offRecursive();
      offSecondary();
    }
  });
});
