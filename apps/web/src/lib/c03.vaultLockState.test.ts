import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AppLockReason, notifyAppLock, subscribeAppLock } from './appLock';
import { IdbTagStore } from './idbStore';

interface FakeTxOptions {
  revisionResult?: unknown;
  recordsResult?: unknown;
  profileResult?: unknown;
  transactionErrors?: Error[];
  throwOnAbort?: boolean;
}

function makeFakeIdb({
  revisionResult = 0,
  recordsResult = [],
  profileResult = undefined,
  transactionErrors = [],
  throwOnAbort = false,
}: FakeTxOptions): {
  readonly requests: { result: IDBDatabase; onerror?: () => void; onsuccess?: () => void }[];
  readonly open: ReturnType<typeof vi.fn>;
  readonly putCalls: unknown[];
  readonly metaPutCalls: unknown[];
  readonly abortCalls: number[];
  readonly closeCalls: number[];
} {
  const requests: { result: IDBDatabase; onerror?: () => void; onsuccess?: () => void }[] = [];
  const putCalls: unknown[] = [];
  const metaPutCalls: unknown[] = [];
  const abortCalls: number[] = [];
  const closeCalls: number[] = [];
  let txErrIndex = 0;

  const makeDb = (): IDBDatabase =>
    ({
      onversionchange: undefined as (() => void) | undefined,
      onclose: undefined as (() => void) | undefined,
      close: () => {
        closeCalls.push(1);
      },
      transaction: () => {
        const injected = transactionErrors[txErrIndex];
        txErrIndex += 1;
        if (injected !== undefined) throw injected;
        let aborted = false;
        const metaReq = { result: revisionResult };
        const profileReq = { result: profileResult };
        const recordsReq = { result: recordsResult, onsuccess: undefined as (() => void) | undefined };
        const lastMetaReq = { onsuccess: undefined as (() => void) | undefined };
        const tx = {
          oncomplete: undefined as (() => void) | undefined,
          onabort: undefined as (() => void) | undefined,
          onerror: undefined as (() => void) | undefined,
          abort: () => {
            aborted = true;
            abortCalls.push(1);
            queueMicrotask(() => {
              tx.onabort?.();
            });
            if (throwOnAbort) throw new Error('tx already finished');
          },
          objectStore: (name: string) => {
            if (name === 'meta') {
              return {
                get: (key: string) => (key === 'revision' ? metaReq : profileReq),
                put: (val: unknown, key: string) => {
                  metaPutCalls.push({ key, val });
                  queueMicrotask(() => {
                    lastMetaReq.onsuccess?.();
                    if (!aborted) tx.oncomplete?.();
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
                  else if (!aborted) tx.oncomplete?.();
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
    }) as unknown as IDBDatabase;

  const open = vi.fn(() => {
    const req = { result: makeDb() };
    requests.push(req);
    return req;
  });
  vi.stubGlobal('indexedDB', { open });
  return { requests, open, putCalls, metaPutCalls, abortCalls, closeCalls };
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

  it('retries once when transaction() fails with InvalidStateError on a closed connection', async () => {
    const invalidState = new Error('The database connection is closing.');
    invalidState.name = 'InvalidStateError';
    const { requests, open, closeCalls } = makeFakeIdb({ transactionErrors: [invalidState] });
    const store = new IdbTagStore();

    const snapPromise = store.getSnapshot();
    await Promise.resolve();
    requests[0]!.onsuccess?.();
    // After first attempt throws InvalidStateError, retry reopens asynchronously on microtask.
    for (let i = 0; i < 6 && open.mock.calls.length < 2; i += 1) await Promise.resolve();
    expect(open).toHaveBeenCalledTimes(2);
    expect(closeCalls.length).toBeGreaterThanOrEqual(1);
    requests[1]!.onsuccess?.();
    await expect(snapPromise).resolves.toEqual({ records: [], revision: 0 });
  });

  it('invalidates cached connection on versionchange and absorbs tx.abort() throw inside last.onsuccess guard', async () => {
    const { requests, open, abortCalls } = makeFakeIdb({ throwOnAbort: true });
    const store = new IdbTagStore();

    const first = store.getSnapshot();
    requests[0]!.onsuccess?.();
    await expect(first).resolves.toEqual({ records: [], revision: 0 });

    requests[0]!.result.onversionchange?.(new Event('versionchange') as IDBVersionChangeEvent);

    let guardCalls = 0;
    const guard = (): void => {
      guardCalls += 1;
      // Throw on the 4th check (inside last.onsuccess after put) while earlier checks pass.
      if (guardCalls >= 4) throw new Error('locked during commit');
    };
    const batch = store.applyBatch({ puts: [], deleteIds: [] }, undefined, guard);
    for (let i = 0; i < 6 && open.mock.calls.length < 2; i += 1) await Promise.resolve();
    requests[1]!.onsuccess?.();
    await expect(batch).rejects.toThrow('locked during commit');
    expect(abortCalls).toHaveLength(1);
  });

  it.each([null, 'bad', { salt: 123 }, { salt: 'aa', check: null }, { salt: 'aa', check: { iv: '01', ciphertext: '02' }, keyVersion: 0 }])(
    'getSnapshot and applyBatch reject corrupt ProfileMeta %j',
    async (corruptProfile) => {
      const snapMock = makeFakeIdb({ profileResult: corruptProfile });
      const snapStore = new IdbTagStore();
      const snapPending = snapStore.getSnapshot();
      snapMock.requests[0]!.onsuccess?.();
      await expect(snapPending).rejects.toThrow(/Corrupt IndexedDB profile metadata/);

      const batchMock = makeFakeIdb({ profileResult: corruptProfile });
      const batchStore = new IdbTagStore();
      const batchPending = batchStore.applyBatch({ puts: [], deleteIds: [] });
      batchMock.requests[0]!.onsuccess?.();
      await expect(batchPending).rejects.toThrow(/Corrupt IndexedDB profile metadata/);
      expect(batchMock.abortCalls).toHaveLength(1);
      expect(batchMock.putCalls).toHaveLength(0);
    },
  );

  it.each([[null], [123], [{ recordId: 123 }], [{ recordId: '' }]])(
    'getSnapshot and applyBatch reject corrupt record element %j',
    async (...badElements) => {
      const snapMock = makeFakeIdb({ recordsResult: badElements });
      const snapStore = new IdbTagStore();
      const snapPending = snapStore.getSnapshot();
      snapMock.requests[0]!.onsuccess?.();
      await expect(snapPending).rejects.toThrow(/Corrupt IndexedDB records/);

      const batchMock = makeFakeIdb({ recordsResult: badElements });
      const batchStore = new IdbTagStore();
      const batchPending = batchStore.applyBatch({ puts: [], deleteIds: [] });
      batchMock.requests[0]!.onsuccess?.();
      await expect(batchPending).rejects.toThrow(/Corrupt IndexedDB records/);
      expect(batchMock.abortCalls).toHaveLength(1);
    },
  );
});

describe('C03 appLock broadcast validation and re-entrancy bounds', () => {
  it('rejects non-function listeners with TypeError at subscribe time', () => {
    expect(() => subscribeAppLock(null as unknown as (r: AppLockReason) => void)).toThrow(TypeError);
  });

  // Moved from 'throws TypeError on an invalid reason' (WF-1): the broadcast is the fail-closed lock path, so an unknown
  // reason must still lock every subscriber, with the safest known reason, instead of throwing before any view locks.
  it.each(['timeout', '', undefined, null, 42, {}, 'IDLE'])(
    'locks every subscriber with the fallback reason manual for the invalid reason %j, without throwing',
    (bad) => {
      const first = vi.fn();
      const second = vi.fn();
      const offFirst = subscribeAppLock(first);
      const offSecond = subscribeAppLock(second);
      try {
        expect(() => {
          notifyAppLock(bad as AppLockReason);
        }).not.toThrow();
        expect(first).toHaveBeenCalledTimes(1);
        expect(first).toHaveBeenCalledWith('manual');
        expect(second).toHaveBeenCalledTimes(1);
        expect(second).toHaveBeenCalledWith('manual');
      } finally {
        offFirst();
        offSecond();
      }
    },
  );

  it('keeps the reason of a valid broadcast unchanged', () => {
    const seen = vi.fn();
    const off = subscribeAppLock(seen);
    try {
      notifyAppLock('idle');
      notifyAppLock('manual');
      expect(seen.mock.calls).toEqual([['idle'], ['manual']]);
    } finally {
      off();
    }
  });

  it('locks the replacement of a listener that was swapped during the same broadcast', () => {
    const calls: string[] = [];
    let offOld: () => void = () => undefined;
    let offReplacement: () => void = () => undefined;
    // A synchronous effect re-run: the old subscription is dropped and a new one made while the lock is running.
    const offSwapper = subscribeAppLock(() => {
      calls.push('swapper');
      offOld();
      offReplacement = subscribeAppLock((reason) => {
        calls.push(`replacement:${reason}`);
      });
    });
    offOld = subscribeAppLock(() => {
      calls.push('old');
    });
    try {
      notifyAppLock('manual');
      expect(calls).toEqual(['swapper', 'replacement:manual']);
    } finally {
      offSwapper();
      offOld();
      offReplacement();
    }
  });

  it('calls a listener that re-subscribes itself during a broadcast only once', () => {
    const self = vi.fn();
    let off: () => void = () => undefined;
    const resubscribe = (reason: AppLockReason): void => {
      self(reason);
      off();
      off = subscribeAppLock(resubscribe);
    };
    off = subscribeAppLock(resubscribe);
    try {
      notifyAppLock('idle');
      expect(self).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it('terminates when every listener subscribes a fresh one, still locking all earlier subscribers', () => {
    const early = vi.fn();
    const offs: Array<() => void> = [];
    let created = 0;
    const spawn = (): void => {
      created += 1;
      offs.push(subscribeAppLock(() => { spawn(); }));
    };
    offs.push(subscribeAppLock(early));
    offs.push(subscribeAppLock(spawn));
    try {
      expect(() => {
        notifyAppLock('idle');
      }).not.toThrow();
      expect(early).toHaveBeenCalledTimes(1);
      expect(created).toBeGreaterThanOrEqual(2);
      expect(created).toBeLessThanOrEqual(16);
    } finally {
      for (const off of offs) off();
    }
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
