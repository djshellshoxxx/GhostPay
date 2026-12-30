import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdbTagStore } from './idbStore';

interface PendingOpen {
  result: IDBDatabase;
  onerror?: () => void;
  onblocked?: () => void;
  onsuccess?: () => void;
}

/** Control open outcomes without a new IndexedDB implementation dependency. */
function installFactory(): { readonly requests: PendingOpen[]; readonly open: ReturnType<typeof vi.fn> } {
  const requests: PendingOpen[] = [];
  const open = vi.fn(() => {
    const request = { result: undefined as unknown as IDBDatabase };
    requests.push(request);
    return request;
  });
  vi.stubGlobal('indexedDB', { open });
  return { requests, open };
}

function emptyDatabase(): IDBDatabase {
  return {
    close: vi.fn(),
    transaction: () => {
      const tx = {
        oncomplete: undefined as (() => void) | undefined,
        objectStore: () => ({ get: () => ({ result: undefined }), getAll: () => ({ result: [] }) }),
      };
      queueMicrotask(() => { tx.oncomplete?.(); });
      return tx;
    },
  } as unknown as IDBDatabase;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('IndexedDB connection recovery', () => {
  it('retries a failed open and reads the existing database without a page reload', async () => {
    const { requests, open } = installFactory();
    const store = new IdbTagStore();
    const first = store.getSnapshot();
    requests[0]!.onerror?.();
    await expect(first).rejects.toThrow('IndexedDB unavailable');
    const retry = store.getSnapshot();
    // Observe a rejection even when the original implementation reuses its rejected promise.
    void retry.catch(() => undefined);
    expect(open).toHaveBeenCalledTimes(2);
    requests[1]!.result = emptyDatabase();
    requests[1]!.onsuccess?.();
    await expect(retry).resolves.toEqual({ records: [], revision: 0 });
  });

  it('retries a synchronous browser open failure instead of keeping a rejected connection', async () => {
    const { requests, open } = installFactory();
    open.mockImplementationOnce(() => { throw new Error('temporarily unavailable'); });
    const store = new IdbTagStore();
    await expect(store.getSnapshot()).rejects.toThrow('temporarily unavailable');
    const retry = store.getSnapshot();
    void retry.catch(() => undefined);
    expect(open).toHaveBeenCalledTimes(2);
    requests[0]!.result = emptyDatabase();
    requests[0]!.onsuccess?.();
    await expect(retry).resolves.toEqual({ records: [], revision: 0 });
  });

  it('does not let an old blocked request invalidate a newer in-flight connection', async () => {
    const { requests, open } = installFactory();
    const store = new IdbTagStore();
    const blocked = store.getSnapshot();
    requests[0]!.onblocked?.();
    await expect(blocked).rejects.toThrow(/Close older GhostPay tabs/);
    const retry = store.getSnapshot();
    requests[0]!.onblocked?.();
    const concurrent = store.getSnapshot();
    expect(open).toHaveBeenCalledTimes(2);
    requests[1]!.result = emptyDatabase();
    requests[1]!.onsuccess?.();
    await expect(retry).resolves.toEqual({ records: [], revision: 0 });
    await expect(concurrent).resolves.toEqual({ records: [], revision: 0 });
    const oldDb = emptyDatabase();
    const close = vi.spyOn(oldDb, 'close');
    requests[0]!.result = oldDb;
    requests[0]!.onsuccess?.();
    expect(close).toHaveBeenCalledOnce();
  });

  it('reopens the tag vault when the browser unexpectedly closes an established database', async () => {
    const { requests, open } = installFactory();
    const store = new IdbTagStore();
    const first = store.getSnapshot();
    const closedDb = emptyDatabase();
    requests[0]!.result = closedDb;
    requests[0]!.onsuccess?.();
    await expect(first).resolves.toEqual({ records: [], revision: 0 });

    // Browsers dispatch close when storage is unexpectedly terminated (not a deliberate db.close()).
    // A cached resolved connection must not be returned to subsequent requests after that event.
    closedDb.onclose?.(new Event('close'));

    const retry = store.getSnapshot();
    void retry.catch(() => undefined);
    expect(open).toHaveBeenCalledTimes(2);
    requests[1]!.result = emptyDatabase();
    requests[1]!.onsuccess?.();
    await expect(retry).resolves.toEqual({ records: [], revision: 0 });
  });

  it('requests strict durability on applyBatch and falls back only on TypeError', async () => {
    const { requests } = installFactory();
    const calls: unknown[][] = [];
    const makeTx = () => {
      const tx = {
        oncomplete: undefined as (() => void) | undefined,
        objectStore: () => ({
          get: () => ({ result: undefined }),
          getAll: () => ({ result: [] }),
          put: () => undefined,
          clear: () => undefined,
          delete: () => undefined,
        }),
      };
      queueMicrotask(() => { tx.oncomplete?.(); });
      return tx;
    };
    const db = {
      close: vi.fn(),
      transaction: vi.fn((...args: unknown[]) => {
        calls.push(args);
        if (calls.length === 2 && args.length === 3) throw new TypeError('unsupported options');
        return makeTx();
      }),
    } as unknown as IDBDatabase;
    const store = new IdbTagStore();
    const first = store.clear();
    requests[0]!.result = db;
    requests[0]!.onsuccess?.();
    await first;
    expect(calls[0]).toEqual([['records', 'meta'], 'readwrite', { durability: 'strict' }]);

    await store.clear();
    expect(calls[1]).toEqual([['records', 'meta'], 'readwrite', { durability: 'strict' }]);
    expect(calls[2]).toEqual([['records', 'meta'], 'readwrite']);
  });
});
