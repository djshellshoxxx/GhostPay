import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdbTagStore } from './idbStore';
import type { EncryptedTagRecord } from './tags';

/* One long-lived IdbTagStore driven through a seeded mix of database faults (from the C03 fuzz suite of #914). */

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextInt(rng: () => number, maxExclusive: number): number {
  return Math.floor(rng() * maxExclusive);
}

function makeRecord(i: number): EncryptedTagRecord {
  const hex = i.toString(16).padStart(64, '0');
  const now = 1_700_000_000_000 + i;
  return {
    schemaVersion: 2,
    recordId: `rec-${i}`,
    chainId: 84532,
    lookupKey: hex,
    iv: '01'.repeat(12),
    ciphertext: 'ab'.repeat(32),
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('IdbTagStore fault rounds', () => {
  it('keeps one store usable and writes nothing on refusal across mixed corruption, reopen, commit and stale-preview rounds', async () => {
    const seed = 2026120834;
    const rng = createRng(seed);
    const badRevs: unknown[] = ['bad', -1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER, null, {}, true];
    const goodRecord = makeRecord(1);

    let mode: 'good' | 'commit' | 'badRev' | 'badRecords' | 'badMeta' | 'onerror' | 'onblocked' | 'casDrift' | 'invalidState' = 'good';
    let revValue: unknown = 0;
    let storedRecords: unknown = [goodRecord];
    let profileValue: unknown = undefined;
    const requests: { result: IDBDatabase; onerror?: () => void; onblocked?: () => void; onsuccess?: () => void }[] = [];
    let closedHandles = 0;
    let putCalled = 0;
    let committedMetaRevs = 0;
    let aborted = 0;
    let injectInvalidState = false;

    const makeDb = (): IDBDatabase =>
      ({
        onversionchange: undefined as (() => void) | undefined,
        onclose: undefined as (() => void) | undefined,
        close: () => {
          closedHandles += 1;
        },
        transaction: () => {
          if (injectInvalidState) {
            injectInvalidState = false;
            const err = new Error('The database connection is closing.');
            err.name = 'InvalidStateError';
            throw err;
          }
          let txAborted = false;
          const metaReq = { result: revValue };
          const profileReq = { result: profileValue };
          const recordsReq = { result: storedRecords, onsuccess: undefined as (() => void) | undefined };
          const lastMetaReq = { onsuccess: undefined as (() => void) | undefined };
          const tx = {
            oncomplete: undefined as (() => void) | undefined,
            onabort: undefined as (() => void) | undefined,
            onerror: undefined as (() => void) | undefined,
            abort: () => {
              txAborted = true;
              aborted += 1;
              queueMicrotask(() => {
                tx.onabort?.();
              });
            },
            objectStore: (name: string) => {
              if (name === 'meta') {
                return {
                  get: (key: string) => (key === 'revision' ? metaReq : profileReq),
                  put: () => {
                    committedMetaRevs += 1;
                    queueMicrotask(() => {
                      lastMetaReq.onsuccess?.();
                      if (!txAborted) tx.oncomplete?.();
                    });
                    return lastMetaReq;
                  },
                  delete: () => undefined,
                };
              }
              return {
                getAll: () => {
                  queueMicrotask(() => {
                    if (recordsReq.onsuccess) recordsReq.onsuccess();
                    else if (!txAborted) tx.oncomplete?.();
                  });
                  return recordsReq;
                },
                put: () => {
                  putCalled += 1;
                },
                delete: () => undefined,
                clear: () => undefined,
              };
            },
          };
          return tx;
        },
      }) as unknown as IDBDatabase;

    const open = vi.fn(() => {
      const db = makeDb();
      const req: { result: IDBDatabase; onerror?: () => void; onblocked?: () => void; onsuccess?: () => void } = { result: db };
      requests.push(req);
      queueMicrotask(() => {
        if (mode === 'onerror') {
          req.onerror?.();
          req.onsuccess?.();
        } else if (mode === 'onblocked') {
          req.onblocked?.();
          req.onsuccess?.();
        } else {
          req.onsuccess?.();
        }
      });
      return req;
    });
    vi.stubGlobal('indexedDB', { open });

    const store = new IdbTagStore();
    const steps = new Set<number>();
    for (let i = 0; i < 2_100; i++) {
      const step = nextInt(rng, 7);
      steps.add(step);
      if (step === 0) {
        mode = 'good';
        revValue = nextInt(rng, 1000);
        storedRecords = [goodRecord];
        profileValue = undefined;
        const snap = await store.getSnapshot();
        expect(snap.revision).toBe(revValue);
      } else if (step === 1) {
        mode = 'commit';
        revValue = nextInt(rng, 1000);
        storedRecords = [goodRecord];
        profileValue = { salt: 'aa'.repeat(16), check: { iv: '01'.repeat(12), ciphertext: 'bb'.repeat(16) } };
        const putsBefore = putCalled;
        const revsBefore = committedMetaRevs;
        await expect(store.applyBatch({ puts: [makeRecord(2)], deleteIds: [] })).resolves.toBeUndefined();
        expect(putCalled).toBe(putsBefore + 1);
        expect(committedMetaRevs).toBe(revsBefore + 1);
      } else if (step === 2) {
        mode = 'badRev';
        revValue = badRevs[nextInt(rng, badRevs.length)];
        storedRecords = [goodRecord];
        profileValue = undefined;
        const putsBefore = putCalled;
        const abortsBefore = aborted;
        await expect(store.applyBatch({ puts: [makeRecord(2)], deleteIds: [] })).rejects.toThrow(/Corrupt IndexedDB revision/);
        expect(aborted).toBe(abortsBefore + 1);
        expect(putCalled).toBe(putsBefore);
      } else if (step === 3) {
        mode = rng() < 0.5 ? 'badRecords' : 'badMeta';
        revValue = 2;
        if (mode === 'badRecords') {
          storedRecords = i % 2 === 0 ? { broken: i } : [{ recordId: 123 }];
          profileValue = undefined;
          await expect(store.getSnapshot()).rejects.toThrow(/Corrupt IndexedDB records/);
        } else {
          storedRecords = [goodRecord];
          profileValue = { salt: 42 };
          await expect(store.getSnapshot()).rejects.toThrow(/Corrupt IndexedDB profile metadata/);
        }
      } else if (step === 4) {
        requests[requests.length - 1]?.result.onclose?.(new Event('close'));
        mode = rng() < 0.5 ? 'onerror' : 'onblocked';
        const closesBefore = closedHandles;
        await expect(store.getSnapshot()).rejects.toThrow();
        expect(closedHandles).toBeGreaterThan(closesBefore);
      } else if (step === 5) {
        mode = 'invalidState';
        revValue = 5;
        storedRecords = [goodRecord];
        profileValue = undefined;
        injectInvalidState = true;
        const closesBefore = closedHandles;
        const snap = await store.getSnapshot();
        expect(snap.revision).toBe(5);
        expect(closedHandles).toBeGreaterThan(closesBefore);
        requests[requests.length - 1]?.result.onversionchange?.(new Event('versionchange') as IDBVersionChangeEvent);
      } else {
        mode = 'casDrift';
        revValue = 10;
        storedRecords = [goodRecord];
        profileValue = undefined;
        const expected = { records: [goodRecord], revision: 9 };
        const putsBefore = putCalled;
        const revsBefore = committedMetaRevs;
        await expect(store.applyBatch({ puts: [makeRecord(3)], deleteIds: [] }, expected)).rejects.toThrow(/preview/i);
        expect(putCalled).toBe(putsBefore);
        expect(committedMetaRevs).toBe(revsBefore);
      }
    }
    expect(steps.size).toBe(7);
  });
});
