// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readJournalSnapshot, updateJournalSnapshot } from './attemptJournalStorage';
import {
  ATTEMPT_JOURNAL_KEY,
  attemptTxDigest,
  beginAttempt,
  diagnoseAttemptJournal,
  finishAttempt,
  finishReturnedAttempt,
  readReturnedAttempts,
  withAttemptJournal,
  type WalletAttempt,
} from './duplicateAttemptJournal';
import { linkReplacement, resolveAttempt } from './attemptStatus';
import { createTestLocks, installTestLocks } from '../test/locks';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import { mockRpc } from '../test/mockRpc';

const CHAIN = 84532;
const ACCOUNT = '0x5555555555555555555555555555555555555555';
const OTHER_ACCOUNT = '0x6666666666666666666666666666666666666666';
const TO = '0x1111111111111111111111111111111111111111';
const DATA = '0xabcd';
const DIGEST = attemptTxDigest(CHAIN, ACCOUNT, TO, DATA, 5n);
const hexOf = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, '0')}`;
const keyOf = (n: number): `0x${string}` => `0x${(n + 0x1000).toString(16).padStart(64, '0')}`;
const blockHashOf = (n: bigint): string => `0x${n.toString(16).padStart(64, 'b')}`;

function sampleRecord(n: number, over: Partial<WalletAttempt> = {}): WalletAttempt {
  return {
    id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`,
    key: keyOf(n),
    chainId: CHAIN,
    account: ACCOUNT,
    kind: 'payment',
    createdAt: 1_700_000_000_000 + n,
    status: 'submitted',
    hash: hexOf(n + 1),
    txDigest: DIGEST,
    ...over,
  };
}

let restoreLocalStorage: (() => void) | undefined;

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  installTestLocks();
});

afterEach(() => {
  restoreLocalStorage?.();
  restoreLocalStorage = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  installTestLocks();
});

describe('readJournalSnapshot (QA-I1 read-only IDB access)', () => {
  it('returns undefined when the journal database does not exist without creating it', async () => {
    const idb = memoryIndexedDb();
    vi.stubGlobal('indexedDB', idb);
    expect(await readJournalSnapshot()).toBeUndefined();
    const listed = await idb.databases();
    expect(listed.some((entry) => entry.name === 'ghostpay-wallet-attempt-journal')).toBe(false);
    expect(await readJournalSnapshot()).toBeUndefined();
  });

  it('reads valid, non-string, and corrupt snapshots read-only', async () => {
    const rec = sampleRecord(1);
    const encoded = JSON.stringify([rec]);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: encoded }));
    expect(await readJournalSnapshot()).toBe(encoded);

    await updateJournalSnapshot(() => ({ result: undefined, snapshot: 42 as unknown as string }));
    expect(await readJournalSnapshot()).toBe(42);
  });

  it('closes any late handle if indexedDB.open resolves after OPEN_TIMEOUT_MS', async () => {
    vi.useFakeTimers();
    const closeSpy = vi.fn();
    let triggerSuccess: (() => void) | undefined;
    const req: Record<string, unknown> = {
      result: { objectStoreNames: { contains: () => true }, close: closeSpy },
      onsuccess: null,
      onerror: null,
      onblocked: null,
      onupgradeneeded: null,
    };
    vi.stubGlobal('indexedDB', {
      open: () => {
        triggerSuccess = () => {
          const fn = req['onsuccess'];
          if (typeof fn === 'function') (fn as () => void)();
        };
        return req;
      },
    });
    const assertion = expect(readJournalSnapshot()).rejects.toThrow('wallet attempt database unavailable');
    await vi.advanceTimersByTimeAsync(10_005);
    await assertion;
    triggerSuccess?.();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects cleanly when indexedDB.open reports blocked or error', async () => {
    for (const evt of ['onblocked', 'onerror'] as const) {
      vi.stubGlobal('indexedDB', {
        open: () => {
          const req: Record<string, unknown> = {
            onsuccess: null, onerror: null, onblocked: null, onupgradeneeded: null,
          };
          setTimeout(() => {
            const fn = req[evt];
            if (typeof fn === 'function') (fn as () => void)();
          }, 0);
          return req;
        },
      });
      await expect(readJournalSnapshot()).rejects.toThrow('wallet attempt database unavailable');
    }
  });
});

describe('diagnoseAttemptJournal (QA-I1)', () => {
  it('reports absent across all stores without acquiring locks, writing storage, or creating IDB', async () => {
    const idb = memoryIndexedDb();
    vi.stubGlobal('indexedDB', idb);
    const lockSpy = vi.spyOn(navigator.locks, 'request');
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    const diag = await diagnoseAttemptJournal();
    expect(diag).toEqual({ mirror: 'absent', snapshot: 'absent', legacy: 'absent', complete: true });
    expect(lockSpy).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();
    expect((await idb.databases()).some((d) => d.name === 'ghostpay-wallet-attempt-journal')).toBe(false);
  });

  it('classifies invalid, over-limit, and unavailable copies without leaking sensitive record fields', async () => {
    const rec = sampleRecord(7, { account: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef', hash: hexOf(777) });
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([rec]) }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, '{"bad":');
    window.sessionStorage.setItem(
      ATTEMPT_JOURNAL_KEY,
      JSON.stringify(Array.from({ length: 129 }, (_, i) => sampleRecord(i + 1))),
    );

    const diag = await diagnoseAttemptJournal();
    expect(diag).toEqual({
      mirror: 'invalid',
      mirrorChars: 7,
      snapshot: 'readable',
      snapshotRecords: 1,
      legacy: 'over-limit',
      complete: false,
    });
    const serialized = JSON.stringify(diag);
    expect(serialized).not.toContain('deadbeef');
    expect(serialized).not.toContain(rec.id);
    expect(serialized).not.toContain(rec.hash!);

    // Throwing localStorage accessor -> mirror 'unavailable', complete: false, never throws
    const desc = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get: () => { throw new DOMException('blocked', 'SecurityError'); },
    });
    restoreLocalStorage = () => {
      if (desc !== undefined) Object.defineProperty(window, 'localStorage', desc);
      else Reflect.deleteProperty(window, 'localStorage');
    };
    const blockedDiag = await diagnoseAttemptJournal();
    expect(blockedDiag.mirror).toBe('unavailable');
    expect(blockedDiag.complete).toBe(false);
  });

  it('marks complete false when mirror and snapshot are individually readable but conflict or exceed combined bounds', async () => {
    const r1 = sampleRecord(1, { hash: hexOf(10) });
    const r1Conflict = sampleRecord(1, { hash: hexOf(11) });
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([r1]) }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([r1Conflict]));

    expect(await diagnoseAttemptJournal()).toEqual({
      mirror: 'readable',
      mirrorChars: JSON.stringify([r1Conflict]).length,
      mirrorRecords: 1,
      snapshot: 'readable',
      snapshotRecords: 1,
      legacy: 'absent',
      complete: false,
    });

    // 128 valid records in snapshot + 1 distinct valid record in mirror -> 129 union exceeds MAX_ATTEMPTS
    const batch1 = Array.from({ length: 128 }, (_, i) => sampleRecord(i + 1));
    const batch2 = [sampleRecord(200)];
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify(batch1) }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(batch2));
    const overUnion = await diagnoseAttemptJournal();
    expect(overUnion.snapshot).toBe('readable');
    expect(overUnion.mirror).toBe('readable');
    expect(overUnion.complete).toBe(false);

    // Over-100k-byte valid union across mirror + snapshot -> complete: false
    const largeMirror = Array.from({ length: 65 }, (_, i) =>
      sampleRecord(i + 1, {
        replacements: Array.from({ length: 8 }, (__, j) => hexOf(1000 + i * 10 + j)),
        nonce: i,
      }),
    );
    const largeSnapshot = Array.from({ length: 60 }, (_, i) =>
      sampleRecord(i + 300, {
        replacements: Array.from({ length: 8 }, (__, j) => hexOf(5000 + i * 10 + j)),
        nonce: i,
      }),
    );
    expect(JSON.stringify(largeMirror).length).toBeLessThanOrEqual(100_000);
    expect(JSON.stringify(largeSnapshot).length).toBeLessThanOrEqual(100_000);
    expect(JSON.stringify([...largeMirror, ...largeSnapshot]).length).toBeGreaterThan(100_000);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify(largeSnapshot) }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(largeMirror));
    expect((await diagnoseAttemptJournal()).complete).toBe(false);
  });

  it('marks complete false if an in-memory retained outcome conflicts with stored snapshot', async () => {
    const access = { lockManager: createTestLocks(), legacyStorage: null };
    const started = await withAttemptJournal((s) => beginAttempt({
      key: keyOf(5), chainId: CHAIN, account: ACCOUNT, kind: 'payment', txDigest: DIGEST,
    }, s), access);
    // Simulate a conflicting persisted state written while lock fails for returned hash
    await updateJournalSnapshot(() => ({
      result: undefined,
      snapshot: JSON.stringify([{ ...started, status: 'submitted', hash: hexOf(99) }]),
    }));
    const failingLocks = { request: () => Promise.reject(new Error('lock denied')) };
    await expect(finishReturnedAttempt(started, hexOf(88), { lockManager: failingLocks, legacyStorage: null })).rejects.toThrow();
    expect((await diagnoseAttemptJournal()).complete).toBe(false);

    // Cleanup retained outcome so teardown stays isolated
    await updateJournalSnapshot(() => ({
      result: undefined,
      snapshot: JSON.stringify([{ ...started, status: 'submitted', hash: hexOf(88) }]),
    }));
    await withAttemptJournal((s) => finishAttempt(started, hexOf(88), s), access);
    // Force drain using finishReturnedAttempt on matching hash so module-level WeakMap clears cleanly
    await finishReturnedAttempt(started, hexOf(88), access);
    expect(readReturnedAttempts()).toEqual([]);
  });
});

describe('attemptStatus boundary checks', () => {
  it('detects mismatch fields across hash, from, chainId, txDigest, and nonce', async () => {
    const H = hexOf(1);
    const makeRpc = (txOverride: Record<string, unknown>) => mockRpc(CHAIN, (method) => {
      if (method === 'eth_getTransactionByHash') {
        return {
          hash: H, from: ACCOUNT, to: TO, input: DATA, value: '0x5', nonce: '0x7', chainId: '0x14a34',
          blockHash: null, blockNumber: null, ...txOverride,
        };
      }
      throw new Error(`unexpected ${method}`);
    });

    await expect(resolveAttempt(makeRpc({ hash: hexOf(2) }), sampleRecord(0, { hash: H }))).resolves.toEqual({ state: 'mismatch', field: 'hash' });
    await expect(resolveAttempt(makeRpc({ from: OTHER_ACCOUNT }), sampleRecord(0, { hash: H }))).resolves.toEqual({ state: 'mismatch', field: 'from' });
    await expect(resolveAttempt(makeRpc({ chainId: '0x1' }), sampleRecord(0, { hash: H }))).resolves.toEqual({ state: 'mismatch', field: 'chainId' });
    await expect(resolveAttempt(makeRpc({ value: '0x6' }), sampleRecord(0, { hash: H }))).resolves.toEqual({ state: 'mismatch', field: 'txDigest' });
    await expect(resolveAttempt(makeRpc({ nonce: '0x8' }), sampleRecord(0, { hash: H, nonce: 7 }))).resolves.toEqual({ state: 'mismatch', field: 'nonce' });
  });

  it('picks mined replacement when earlier replacement is pending and classifies nonce-consumed and malformed RPC', async () => {
    const H = hexOf(1);
    const R1 = hexOf(2);
    const R2 = hexOf(3);
    const rec = sampleRecord(0, { hash: H, nonce: 7, replacements: [R1, R2] });

    const rpc = mockRpc(CHAIN, (method, params) => {
      if (method === 'eth_getTransactionByHash') {
        const h = params[0] as string;
        if (h === H) return null;
        if (h === R1) return { hash: R1, from: ACCOUNT, to: TO, input: DATA, value: '0x5', nonce: '0x7', chainId: '0x14a34', blockHash: null, blockNumber: null };
        if (h === R2) return { hash: R2, from: ACCOUNT, to: TO, input: '0x', value: '0x0', nonce: '0x7', chainId: '0x14a34', blockHash: blockHashOf(12n), blockNumber: '0xc' };
      }
      if (method === 'eth_getTransactionReceipt') {
        const h = params[0] as string;
        if (h === R2) return { transactionHash: R2, to: TO, status: '0x1', blockNumber: '0xc', blockHash: blockHashOf(12n) };
        return null;
      }
      if (method === 'eth_getBlockByNumber') return { hash: blockHashOf(12n), parentHash: hexOf(0) };
      if (method === 'eth_blockNumber') return '0x14';
      throw new Error(`unexpected ${method}`);
    });

    await expect(resolveAttempt(rpc, rec)).resolves.toEqual({
      state: 'replaced',
      hash: R2,
      kind: 'different-call',
      outcome: { state: 'confirmed', blockNumber: 12n, blockHash: blockHashOf(12n), confirmations: 9n },
    });

    // Nonce consumed without listed replacement -> nonce-consumed
    const consumedRpc = mockRpc(CHAIN, (method) => {
      if (method === 'eth_getTransactionByHash') return null;
      if (method === 'eth_getTransactionReceipt') return null;
      if (method === 'eth_getTransactionCount') return '0x8';
      throw new Error(`unexpected ${method}`);
    });
    await expect(resolveAttempt(consumedRpc, sampleRecord(0, { hash: H, nonce: 7 }))).resolves.toEqual({
      state: 'nonce-consumed', nonce: 7, accountNonce: 8n,
    });

    // Mismatched replacement sender -> mismatch: replacement
    const mismatchRepRpc = mockRpc(CHAIN, (method, params) => {
      if (method === 'eth_getTransactionByHash') {
        const h = params[0] as string;
        if (h === H) return null;
        if (h === R1) return { hash: R1, from: OTHER_ACCOUNT, to: TO, input: '0x', value: '0x0', nonce: '0x7', chainId: '0x14a34', blockHash: null, blockNumber: null };
      }
      if (method === 'eth_getTransactionReceipt') return null;
      throw new Error(`unexpected ${method}`);
    });
    await expect(resolveAttempt(mismatchRepRpc, sampleRecord(0, { hash: H, nonce: 7, replacements: [R1] }))).resolves.toEqual({
      state: 'mismatch', field: 'replacement',
    });

    // Receipt without tx in non-canonical block -> not-found with reorged: true
    const reorgRpc = mockRpc(CHAIN, (method) => {
      if (method === 'eth_getTransactionByHash') return null;
      if (method === 'eth_getTransactionReceipt') return { transactionHash: H, to: TO, status: '0x1', blockNumber: '0xa', blockHash: blockHashOf(10n) };
      if (method === 'eth_getBlockByNumber') return { hash: blockHashOf(99n), parentHash: hexOf(0) };
      throw new Error(`unexpected ${method}`);
    });
    await expect(resolveAttempt(reorgRpc, sampleRecord(0, { hash: H }))).resolves.toEqual({
      state: 'not-found', reorged: true,
    });

    // Malformed receipt object -> rpc-error (never throws raw)
    const badRpc = mockRpc(CHAIN, (method) => {
      if (method === 'eth_getTransactionByHash') return null;
      if (method === 'eth_getTransactionReceipt') return [];
      throw new Error(`unexpected ${method}`);
    });
    await expect(resolveAttempt(badRpc, sampleRecord(0, { hash: H }))).resolves.toEqual({ state: 'rpc-error' });

    // linkReplacement refuses invalid hash format
    await expect(linkReplacement(rec.id, 'not-a-hash', badRpc)).rejects.toThrow();
  });
});
