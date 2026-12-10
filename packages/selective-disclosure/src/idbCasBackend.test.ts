import { SecretBox } from '@ghostpay/secret-box';
import { IDBFactory } from 'fake-indexeddb';
import { IDBDatabase } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { DurableReceiptIssuanceRegistry } from './durableRegistry.js';
import { DurableReplayStore } from './durableReplay.js';
import { IndexedDbCasBackend } from './idbCasBackend.js';
import { SelectiveDisclosureError } from './types.js';
import { EncryptedAtomicRecordStore } from './vaultRecordStore.js';

const b = (...x: number[]): Uint8Array => new Uint8Array(x);
const SK = 'sdr1.' + 'A'.repeat(43);
const SK2 = 'sdr1.' + 'B'.repeat(43);
const rk = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, '0')}`;

describe('IndexedDbCasBackend CAS semantics', () => {
  it('get/CAS: absent, create, mismatch, replace, delete', async () => {
    const be = new IndexedDbCasBackend({ idbFactory: new IDBFactory() });
    expect(await be.get(SK)).toBeNull();
    expect(await be.compareAndSwap(SK, b(1), b(2))).toBe(false); // absent but expected bytes
    expect(await be.compareAndSwap(SK, null, null)).toBe(true); // absent == absent, nothing to write
    expect(await be.compareAndSwap(SK, null, b(1, 2, 3))).toBe(true);
    expect(await be.compareAndSwap(SK, null, b(9))).toBe(false);
    expect(await be.compareAndSwap(SK, b(1, 2), b(9))).toBe(false); // prefix is not equal
    expect(await be.compareAndSwap(SK, b(1, 2, 4), b(9))).toBe(false);
    expect(await be.get(SK)).toEqual(b(1, 2, 3));
    expect(await be.compareAndSwap(SK, b(1, 2, 3), b(7))).toBe(true);
    expect(await be.compareAndSwap(SK, b(7), null)).toBe(true);
    expect(await be.get(SK)).toBeNull();
  });

  it('does not alias caller buffers and returns fresh copies', async () => {
    const be = new IndexedDbCasBackend({ idbFactory: new IDBFactory() });
    const data = b(1, 2, 3);
    await be.compareAndSwap(SK, null, data);
    data[0] = 99;
    const got = (await be.get(SK))!;
    expect(got).toEqual(b(1, 2, 3));
    got[1] = 77;
    expect(await be.get(SK)).toEqual(b(1, 2, 3));
  });

  it('accepts subarray views correctly (only the viewed bytes)', async () => {
    const be = new IndexedDbCasBackend({ idbFactory: new IDBFactory() });
    const big = b(0, 1, 2, 3, 4);
    await be.compareAndSwap(SK, null, big.subarray(1, 4));
    expect(await be.get(SK)).toEqual(b(1, 2, 3));
    expect(await be.compareAndSwap(SK, big.subarray(1, 4), null)).toBe(true);
  });

  it('50 parallel CAS on one key with one expected: exactly one wins', async () => {
    const be = new IndexedDbCasBackend({ idbFactory: new IDBFactory() });
    const res = await Promise.all(Array.from({ length: 50 }, (_, i) => be.compareAndSwap(SK, null, b(i))));
    expect(res.filter(Boolean)).toHaveLength(1);
  });

  it('two backend instances (two tabs) on one factory race: exactly one wins', async () => {
    const f = new IDBFactory();
    const tabs = [new IndexedDbCasBackend({ idbFactory: f }), new IndexedDbCasBackend({ idbFactory: f })];
    const res = await Promise.all(Array.from({ length: 40 }, (_, i) => tabs[i % 2]!.compareAndSwap(SK, null, b(i))));
    expect(res.filter(Boolean)).toHaveLength(1);
  });

  it('persists across new backend instances with the same dbName, isolated by dbName', async () => {
    const f = new IDBFactory();
    await new IndexedDbCasBackend({ idbFactory: f, dbName: 'a' }).compareAndSwap(SK, null, b(5));
    expect(await new IndexedDbCasBackend({ idbFactory: f, dbName: 'a' }).get(SK)).toEqual(b(5));
    expect(await new IndexedDbCasBackend({ idbFactory: f, dbName: 'b' }).get(SK)).toBeNull();
  });

  it('keys lists storage keys and throws above the limit', async () => {
    const be = new IndexedDbCasBackend({ idbFactory: new IDBFactory() });
    expect(await be.keys(5)).toEqual([]);
    await be.compareAndSwap(SK, null, b(1));
    await be.compareAndSwap(SK2, null, b(1));
    expect((await be.keys(2)).sort()).toEqual([SK, SK2]);
    await expect(be.keys(1)).rejects.toThrow();
    await expect(be.keys(0)).rejects.toThrow();
    await expect(be.keys(1.5)).rejects.toThrow();
  });
});

describe('IndexedDbCasBackend validation', () => {
  it('rejects bad storage keys and bad byte arguments before touching the database', async () => {
    const be = new IndexedDbCasBackend({ idbFactory: new IDBFactory() });
    for (const k of ['', 'plain', 'sdr1.' + 'A'.repeat(60), 5 as unknown as string]) {
      await expect(be.get(k)).rejects.toThrow();
      await expect(be.compareAndSwap(k, null, b(1))).rejects.toThrow();
    }
    await expect(be.compareAndSwap(SK, 'x' as unknown as Uint8Array, b(1))).rejects.toThrow();
    await expect(be.compareAndSwap(SK, null, 'x' as unknown as Uint8Array)).rejects.toThrow();
    await expect(be.compareAndSwap(SK, null, undefined as unknown as Uint8Array)).rejects.toThrow();
    await expect(be.compareAndSwap(SK, null, new Uint8Array(2000))).rejects.toThrow();
    await expect(be.compareAndSwap(SK, new Uint8Array(2000), b(1))).rejects.toThrow();
  });

  it('throws when no IndexedDB exists', async () => {
    const be = new IndexedDbCasBackend({ idbFactory: undefined as unknown as IDBFactory });
    // globalThis.indexedDB is undefined in node
    await expect(be.get(SK)).rejects.toThrow();
  });

  it('throws on foreign stored values and oversize stored values', async () => {
    const f = new IDBFactory();
    const be = new IndexedDbCasBackend({ idbFactory: f });
    await be.get(SK); // create db
    const raw = await new Promise<IDBDatabase>((res, rej) => {
      const r = f.open('ghostpay-sd-records-v1');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(new Error('open'));
    });
    const put = (k: string, v: unknown): Promise<void> =>
      new Promise((res, rej) => {
        const tx = raw.transaction('records', 'readwrite');
        tx.objectStore('records').put(v, k);
        tx.oncomplete = () => res();
        tx.onerror = () => rej(new Error('put'));
      });
    await put(SK, 'a string');
    await expect(be.get(SK)).rejects.toThrow();
    await expect(be.compareAndSwap(SK, null, b(1))).rejects.toThrow();
    await put(SK, new ArrayBuffer(5000));
    await expect(be.get(SK)).rejects.toThrow();
    await put(SK, b(1, 2)); // Uint8Array is accepted
    expect(await be.get(SK)).toEqual(b(1, 2));
    await put(SK, new ArrayBuffer(3));
    expect(await be.get(SK)).toEqual(b(0, 0, 0));
    await put(SK2, 7);
    await expect(be.keys(10)).resolves.toHaveLength(2); // keys never reads values
    raw.close();
  });
});

/** A factory wrapper that records connections, to test close handling. */
function spyFactory(real: IDBFactory): { factory: IDBFactory; dbs: IDBDatabase[] } {
  const dbs: IDBDatabase[] = [];
  const factory = {
    open(name: string, version?: number): IDBOpenDBRequest {
      const req = real.open(name, version);
      req.addEventListener('success', () => dbs.push(req.result));
      return req;
    },
  } as unknown as IDBFactory;
  return { factory, dbs };
}

describe('IndexedDbCasBackend connection handling', () => {
  it('reopens after versionchange (deleteDatabase) and after an unexpected close', async () => {
    const real = new IDBFactory();
    const { factory, dbs } = spyFactory(real);
    const be = new IndexedDbCasBackend({ idbFactory: factory });
    await be.compareAndSwap(SK, null, b(1));
    expect(dbs).toHaveLength(1);
    await new Promise<void>((res, rej) => {
      const d = real.deleteDatabase('ghostpay-sd-records-v1');
      d.onsuccess = () => res();
      d.onerror = () => rej(new Error('delete'));
    });
    expect(await be.get(SK)).toBeNull(); // fresh database, reopened
    expect(dbs).toHaveLength(2);
    await be.compareAndSwap(SK, null, b(2));
    dbs[1]!.onclose?.(new Event('close')); // browser closed the connection under us
    expect(await be.get(SK)).toEqual(b(2));
    expect(dbs).toHaveLength(3);
    // a late close event from the stale handle must not drop the live connection
    dbs[1]!.onclose?.(new Event('close'));
    await be.get(SK);
    expect(dbs).toHaveLength(3);
  });

  const lateClosed = { count: 0 };
  function scripted(script: Array<'error' | 'blocked' | 'blocked-then-success' | 'ok'>, real: IDBFactory): IDBFactory {
    let i = 0;
    return {
      open(name: string, version?: number): IDBOpenDBRequest {
        const step = script[i++] ?? 'ok';
        if (step === 'ok') return real.open(name, version);
        const req = { onerror: null, onblocked: null, onsuccess: null, onupgradeneeded: null } as unknown as IDBOpenDBRequest;
        setTimeout(() => {
          if (step === 'error') req.onerror?.(new Event('error'));
          else {
            req.onblocked?.(new Event('blocked') as never);
            if (step === 'blocked-then-success') {
              const inner = real.open(name, version);
              inner.onupgradeneeded = () => inner.result.createObjectStore('records');
              inner.onsuccess = () => {
                const close = inner.result.close.bind(inner.result);
                inner.result.close = () => {
                  lateClosed.count += 1;
                  close();
                };
                Object.defineProperty(req, 'result', { value: inner.result });
                req.onsuccess?.(new Event('success'));
              };
            }
          }
        }, 0);
        return req;
      },
    } as unknown as IDBFactory;
  }

  it('a failed or blocked open rejects, and the next call retries', async () => {
    const be = new IndexedDbCasBackend({ idbFactory: scripted(['error', 'blocked', 'ok'], new IDBFactory()) });
    await expect(be.get(SK)).rejects.toThrow();
    await expect(be.get(SK)).rejects.toThrow();
    expect(await be.get(SK)).toBeNull();
  });

  it('a late success after blocked closes that connection and does not become the live one', async () => {
    const real = new IDBFactory();
    const be = new IndexedDbCasBackend({ idbFactory: scripted(['blocked-then-success', 'ok'], real) });
    await expect(be.get(SK)).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect(lateClosed.count).toBe(1);
    expect(await be.get(SK)).toBeNull(); // second open succeeds normally
  });
});

describe('IndexedDbCasBackend integration with the encrypted store and consumers', () => {
  async function stack(f: IDBFactory, backendFactory: IDBFactory = f) {
    const backend = new IndexedDbCasBackend({ idbFactory: backendFactory });
    const store = await EncryptedAtomicRecordStore.create({
      backend,
      rootKey: SecretBox.copyOf(new Uint8Array(32).fill(3)),
      namespace: 'acct-1',
    });
    return { backend, store };
  }

  it('replay and registry state survives a reload; double consume is already-consumed', async () => {
    const f = new IDBFactory();
    const s1 = await stack(f);
    const replay1 = new DurableReplayStore(s1.store, 'ns', () => 100);
    const reg1 = new DurableReceiptIssuanceRegistry(s1.store, 'ns');
    const addr = `0x${'ab'.repeat(20)}` as const;
    expect(await replay1.consume(rk(1), 200)).toBe('consumed');
    expect(await replay1.consume(rk(1), 200)).toBe('already-consumed');
    expect(await reg1.markIssued(addr)).toBe('recorded');
    const s2 = await stack(f); // "reload"
    const replay2 = new DurableReplayStore(s2.store, 'ns', () => 100);
    const reg2 = new DurableReceiptIssuanceRegistry(s2.store, 'ns');
    expect(await replay2.consume(rk(1), 200)).toBe('already-consumed');
    expect(await reg2.markExported(addr)).toBe('already-issued');
  });

  it('two tabs race the same replay key: exactly one consumed', async () => {
    const f = new IDBFactory();
    const tabs = await Promise.all([stack(f), stack(f)]);
    const replays = tabs.map((t) => new DurableReplayStore(t.store, 'ns', () => 100));
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => replays[i % 2]!.consume(rk(7), 200)));
    expect(out.filter((o) => o === 'consumed')).toHaveLength(1);
    expect(out.filter((o) => o === 'already-consumed')).toHaveLength(19);
  });

  it('raw database holds no plaintext key, value or namespace', async () => {
    const f = new IDBFactory();
    const { store, backend } = await stack(f);
    const replay = new DurableReplayStore(store, 'ns', () => 100);
    await replay.consume(rk(1), 123456);
    const keys = await backend.keys(10);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^sdr1\./);
    const blob = (await backend.get(keys[0]!))!;
    const text = Buffer.from(blob).toString('latin1');
    expect(text).not.toContain('v1:123456');
    expect(text).not.toContain('ghostpay');
  });

  it('wrong root key over the same database fails closed', async () => {
    const f = new IDBFactory();
    const { store } = await stack(f);
    const replay = new DurableReplayStore(store, 'ns', () => 100);
    await replay.consume(rk(1), 200);
    const other = await EncryptedAtomicRecordStore.create({
      backend: new IndexedDbCasBackend({ idbFactory: f }),
      rootKey: SecretBox.copyOf(new Uint8Array(32).fill(4)),
      namespace: 'acct-1',
    });
    const replay2 = new DurableReplayStore(other, 'ns', () => 100);
    // different root key: different storage key, so the record is simply absent (not decryptable, not visible)
    expect(await replay2.consume(rk(1), 200)).toBe('consumed');
  });

  it('sweep over IndexedDB deletes expired replay records only', async () => {
    const f = new IDBFactory();
    const { store, backend } = await stack(f);
    const replay = new DurableReplayStore(store, 'ns', () => 10);
    const reg = new DurableReceiptIssuanceRegistry(store, 'ns');
    await replay.consume(rk(1), 50);
    await replay.consume(rk(2), 99);
    await reg.markIssued(`0x${'cd'.repeat(20)}`);
    expect(await store.sweepExpiredReplayRecords(60, 100)).toEqual({ deleted: 1, kept: 2, skipped: 0 });
    expect(await backend.keys(10)).toHaveLength(2);
  });

  it('fault: a backend that rejects makes consumers fail closed', async () => {
    const f = new IDBFactory();
    const { store, backend } = await stack(f);
    const replay = new DurableReplayStore(store, 'ns', () => 100);
    backend.get = () => Promise.reject(new Error('QuotaExceededError'));
    expect(await replay.consume(rk(1), 200)).toBe('unavailable');
    const reg = new DurableReceiptIssuanceRegistry(store, 'ns');
    await expect(reg.markIssued(`0x${'cd'.repeat(20)}`)).rejects.toBeInstanceOf(SelectiveDisclosureError);
  });
});

describe('IndexedDbCasBackend review regressions (P12 security review)', () => {
  it('writes with strict durability on every readwrite transaction', async () => {
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction');
    try {
      const be = new IndexedDbCasBackend({ idbFactory: new IDBFactory() });
      await be.compareAndSwap(SK, null, b(1));
      const rw = spy.mock.calls.filter((c) => c[1] === 'readwrite');
      expect(rw.length).toBeGreaterThan(0);
      for (const c of rw) expect(c[2]).toEqual({ durability: 'strict' });
    } finally {
      spy.mockRestore();
    }
  });

  it('stores exactly the viewed bytes of a pooled Node Buffer, not the whole pool', async () => {
    const be = new IndexedDbCasBackend({ idbFactory: new IDBFactory() });
    await be.compareAndSwap(SK, null, Buffer.from([1, 2, 3])); // small Buffers share one 8 KiB pool; slice() is a view
    expect(await be.get(SK)).toEqual(b(1, 2, 3));
  });

  it('keys() refuses a non-string key planted in the object store', async () => {
    const f = new IDBFactory();
    const be = new IndexedDbCasBackend({ idbFactory: f });
    await be.compareAndSwap(SK, null, b(1));
    await new Promise<void>((resolve, reject) => {
      const open = f.open('ghostpay-sd-records-v1', 1);
      open.onsuccess = (): void => {
        const db = open.result;
        const tx = db.transaction('records', 'readwrite');
        tx.objectStore('records').put(b(9), 42);
        tx.oncomplete = (): void => {
          db.close();
          resolve();
        };
        tx.onerror = (): void => reject(new Error('plant failed'));
      };
    });
    await expect(be.keys(10)).rejects.toThrow();
  });

  it('F-IDB-VERSION: a newer schema version gives a distinct, retryable error and is never downgraded', async () => {
    const f = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const open = f.open('ghostpay-sd-records-v1', 2);
      open.onupgradeneeded = (): void => {
        open.result.createObjectStore('records');
      };
      open.onsuccess = (): void => {
        open.result.close();
        resolve();
      };
      open.onerror = (): void => reject(new Error('setup failed'));
    });
    const be = new IndexedDbCasBackend({ idbFactory: f });
    const msg = 'IndexedDB record store: upgraded by a newer version; reload';
    await expect(be.get(SK)).rejects.toThrow(msg);
    await expect(be.compareAndSwap(SK, null, b(1))).rejects.toThrow(msg); // retried, still refused, never writes
    await expect(be.keys(10)).rejects.toThrow(msg);
  });
});
