// @vitest-environment jsdom
import { File as BrowserFile } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enablePaymentGuards, readJournalSnapshot, updateJournalSnapshot } from './attemptJournalStorage';
import {
  ATTEMPT_JOURNAL_KEY,
  attemptTxDigest,
  beginAttempt,
  clearAttempt,
  clearAttemptLocked,
  exportAttemptJournal,
  importAttemptJournal,
  preflightAttemptAdmission,
  readAttempts,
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

  it('waits up to OPEN_TIMEOUT_MS on blocked during enablePaymentGuards v1->v2 upgrade and still times out if stuck', async () => {
    vi.useFakeTimers();
    try {
      const closeSpy = vi.fn();
      const db = { version: 2, objectStoreNames: { contains: () => true }, close: closeSpy, onversionchange: null as (() => void) | null };
      const req: Record<string, unknown> = {
        result: db, onsuccess: null, onerror: null, onblocked: null, onupgradeneeded: null,
      };
      vi.stubGlobal('indexedDB', { open: () => req });
      const upgrading = enablePaymentGuards();
      (req['onblocked'] as (() => void) | null)?.();
      await vi.advanceTimersByTimeAsync(1_000);
      (req['onsuccess'] as (() => void) | null)?.();
      await expect(upgrading).resolves.toBeUndefined();
      expect(typeof db.onversionchange).toBe('function');
      expect(closeSpy).toHaveBeenCalledTimes(1);

      const stuckReq: Record<string, unknown> = {
        result: { version: 2, objectStoreNames: { contains: () => true }, close: vi.fn(), onversionchange: null },
        onsuccess: null, onerror: null, onblocked: null, onupgradeneeded: null,
      };
      vi.stubGlobal('indexedDB', { open: () => stuckReq });
      const stuck = expect(enablePaymentGuards()).rejects.toThrow('wallet attempt database unavailable');
      (stuckReq['onblocked'] as (() => void) | null)?.();
      await vi.advanceTimersByTimeAsync(10_005);
      await stuck;
    } finally {
      vi.useRealTimers();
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
    const operation = vi.fn();
    const combinedError = { translation: { key: 'error.duplicateAttemptJournal.combinedOverLimit' } };
    await expect(withAttemptJournal(operation)).rejects.toMatchObject(combinedError);
    expect(operation).not.toHaveBeenCalled();
    expect(await readJournalSnapshot()).toBe(JSON.stringify(batch1));
    expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(JSON.stringify(batch2));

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
    await expect(withAttemptJournal(operation)).rejects.toMatchObject(combinedError);
    expect(operation).not.toHaveBeenCalled();
    expect(await readJournalSnapshot()).toBe(JSON.stringify(largeSnapshot));
    expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(JSON.stringify(largeMirror));

    // The same oversized union in the mirror and legacy tab must also fail in the pre-disclosure check.
    sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(largeSnapshot));
    const lock = vi.spyOn(navigator.locks, 'request');
    const input = { key: keyOf(10000), chainId: CHAIN, account: ACCOUNT, kind: 'payment' } as const;
    expect(() => preflightAttemptAdmission(input, {})).toThrow(/exceed the journal's safety limit when combined/);
    expect(lock).not.toHaveBeenCalled();
    expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(JSON.stringify(largeMirror));
    expect(sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(JSON.stringify(largeSnapshot));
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
      if (method === 'eth_chainId') return '0x14a34';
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
      if (method === 'eth_chainId') return '0x14a34';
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
      if (method === 'eth_chainId') return '0x14a34';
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
      if (method === 'eth_chainId') return '0x14a34';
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
      if (method === 'eth_chainId') return '0x14a34';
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
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_getTransactionByHash') return null;
      if (method === 'eth_getTransactionReceipt') return [];
      throw new Error(`unexpected ${method}`);
    });
    await expect(resolveAttempt(badRpc, sampleRecord(0, { hash: H }))).resolves.toEqual({ state: 'rpc-error' });

    // linkReplacement refuses invalid hash format
    await expect(linkReplacement(rec.id, 'not-a-hash', badRpc)).rejects.toThrow();
  });
});

describe('C07 payment recovery after acknowledgement', () => {
  const input = { key: keyOf(5), account: ACCOUNT, kind: 'payment' as const, chainId: CHAIN, txDigest: DIGEST };
  it.each(['unknown', 'submitted'])('keeps %s evidence across dismissal, mirror loss and restart', async (status) => {
    const attempt = await withAttemptJournal((s) => beginAttempt(input, s));
    if (status === 'submitted') await finishReturnedAttempt(attempt, hexOf(1));
    const before = readAttempts();
    await clearAttemptLocked(status === 'unknown' ? attempt.id : input.key, true);
    expect(readAttempts()).toEqual([]);
    localStorage.clear();
    vi.resetModules();
    const journal = await import('./duplicateAttemptJournal');
    expect(await journal.withAttemptJournal(journal.readAttempts)).toEqual(before);
    const dispatch = vi.fn();
    await expect(journal.withAttemptJournal((s) => journal.beginAttempt(input, s), {}, dispatch)).rejects.toThrow(/previous/i);
    expect(dispatch).not.toHaveBeenCalled();
    await journal.withAttemptJournal((s) => journal.beginAttempt({ ...input, key: keyOf(6) }, s), {}, dispatch);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await journal.migrateBrowserAttempts();
    expect(journal.readAttempts()).toContainEqual(before[0]);
    await journal.clearAttemptLocked(attempt.id, true);
    if (status === 'unknown') await journal.finishReturnedAttempt(attempt, hexOf(1));
    expect(await journal.withAttemptJournal(journal.readAttempts)).toContainEqual({ ...attempt, status: 'submitted', hash: hexOf(1) });
    await expect(journal.withAttemptJournal((s) => journal.finishAttempt(attempt, hexOf(2), s))).rejects.toThrow();
  });

  it('fences version-one writers and records a late hash when all active slots are full', async () => {
    const attempt = await withAttemptJournal((s) => beginAttempt(input, s));
    await clearAttemptLocked(attempt.id, true);
    const oldOpen = indexedDB.open('ghostpay-wallet-attempt-journal', 1);
    const openResult = await new Promise((resolve) => {
      oldOpen.onsuccess = () => { oldOpen.result.close(); resolve('opened'); };
      oldOpen.onerror = () => resolve(oldOpen.error?.name);
    });
    expect(openResult).toBe('VersionError');
    const full = Array.from({ length: 128 }, (_, i) => sampleRecord(100 + i));
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(full));
    await finishReturnedAttempt(attempt, hexOf(1));
    expect(readReturnedAttempts()).toEqual([]);
    expect(readAttempts()).toEqual(full);
    const recovered = await withAttemptJournal(readAttempts);
    expect(recovered).toHaveLength(129);
    expect(recovered).toContainEqual({ ...attempt, status: 'submitted', hash: hexOf(1) });
  });

  it('refuses direct dismissal of a sole legacy payment outside a transaction', () => {
    const row = sampleRecord(11);
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([row]));
    expect(() => clearAttempt(row.id, true, localStorage)).toThrow();
    expect(readAttempts()).toEqual([row]);
  });

  it('does not permit an in-lock clear to release the same payment', async () => {
    const attempt = await withAttemptJournal((s) => beginAttempt(input, s));
    await expect(withAttemptJournal((s) => clearAttempt(attempt.id, true, s))).rejects.toThrow();
    expect(await withAttemptJournal(readAttempts)).toEqual([attempt]);
    await expect(withAttemptJournal((s) => beginAttempt(input, s))).rejects.toThrow(/previous/i);
  });

  it.each(['during commit', 'on notification'])('keeps changed mirror evidence %s and refuses dispatch', async (when) => {
    const evidence = when === 'during commit' ? JSON.stringify([sampleRecord(7)]) : '[';
    const change = (): void => localStorage.setItem(ATTEMPT_JOURNAL_KEY, evidence);
    const dispatch = vi.fn();
    await expect(withAttemptJournal((s) => {
      const attempt = beginAttempt(input, s);
      if (when === 'during commit') change();
      else window.addEventListener('ghostpay:wallet-attempts', change, { once: true });
      return attempt;
    }, {}, dispatch)).rejects.toThrow();
    expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(evidence);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([null, undefined])('distinguishes stored IDB %s from absence', async (invalid) => {
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: invalid as unknown as string }));
    expect(await diagnoseAttemptJournal()).toMatchObject({ snapshot: 'invalid', complete: false });
    await expect(withAttemptJournal((s) => beginAttempt(input, s))).rejects.toThrow();
  });

  it('reports undefined from Web Storage as invalid', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(undefined as unknown as string);
    expect(await diagnoseAttemptJournal()).toMatchObject({ mirror: 'invalid', legacy: 'invalid', complete: false });
  });

  it('reports corrupt dismissed-payments row as invalid rather than unavailable', async () => {
    await enablePaymentGuards();
    const snapshot = JSON.stringify([sampleRecord(1)]);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot, dismissed: '{not json' }));
    expect(await diagnoseAttemptJournal()).toMatchObject({
      snapshot: 'readable', snapshotRecords: 1, dismissedInvalid: true, complete: false,
    });
    // Even a matching active record cannot establish owner, payment or mirror status for an incomplete union.
    expect(await diagnoseAttemptJournal({ account: ACCOUNT, chainId: CHAIN })).toEqual({
      mirror: 'absent', snapshot: 'readable', snapshotRecords: 1, legacy: 'absent', dismissedInvalid: true, complete: false,
    });
    expect(await readJournalSnapshot()).toBe(snapshot);
  });

  it('keeps snapshot status truthful when dismissed-payments is corrupt', async () => {
    await enablePaymentGuards();
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('ghostpay-wallet-attempt-journal', 2);
      req.onerror = () => reject(req.error ?? new Error('open failed'));
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('journal', 'readwrite');
        tx.objectStore('journal').put('{corrupt', 'dismissed-payments');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error ?? new Error('put failed')); };
      };
    });
    expect(await diagnoseAttemptJournal()).toEqual({
      mirror: 'absent',
      snapshot: 'readable',
      snapshotRecords: 0,
      legacy: 'absent',
      dismissedInvalid: true,
      complete: false,
    });
  });
});

describe('portable C07 payment evidence', () => {
  const pass = 'violet comet maple lantern';
  it('authenticates before merging into an unrelated profile and never rolls back a newer outcome', async () => {
    const rows = [sampleRecord(1), sampleRecord(2, { nonce: 7, replacements: [hexOf(55)] })];
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(rows));
    await clearAttemptLocked(rows[1]!.id, true);
    const unknown = await withAttemptJournal((s) => beginAttempt({ account: ACCOUNT, chainId: CHAIN, key: keyOf(3), kind: 'payment' }, s));
    const backup = await exportAttemptJournal(pass);
    expect(backup).not.toContain(ACCOUNT);
    expect(backup).not.toContain(unknown.key);
    expect(backup).not.toContain(hexOf(55));
    expect(await exportAttemptJournal(pass)).not.toBe(backup);
    localStorage.clear();
    vi.stubGlobal('indexedDB', memoryIndexedDb());
    const existing = sampleRecord(4);
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([existing]));
    await expect(importAttemptJournal(backup, 'other passphrase')).rejects.toThrow();
    const tampered = backup.slice(0, -1) + (backup.endsWith('a') ? 'b' : 'a');
    await expect(importAttemptJournal(tampered, pass)).rejects.toThrow();
    // jsdom lacks File.text(). Node's File implements it, including removal of a leading UTF-8 BOM.
    // Only size and text() are consumed. The Node and DOM declarations disagree on the type returned by bytes().
    const download = (contents: string): Blob => new BrowserFile([contents], 'ghostpay-wallet-attempts.txt') as unknown as Blob;
    for (const edited of ['\uFEFF' + backup, ' ' + backup, backup + '\r\n']) {
      await expect(importAttemptJournal(download(edited), pass)).rejects.toThrow();
    }
    expect(await readJournalSnapshot()).toBeUndefined();
    expect(readAttempts()).toEqual([existing]);
    await importAttemptJournal(backup, pass);
    expect(await withAttemptJournal(readAttempts)).toEqual(expect.arrayContaining([...rows, unknown, existing]));
    await importAttemptJournal(download(backup), pass);
    expect(await withAttemptJournal(readAttempts)).toEqual(expect.arrayContaining([...rows, unknown, existing]));
    await finishReturnedAttempt(unknown, hexOf(99));
    await importAttemptJournal(backup, pass);
    const records = await withAttemptJournal(readAttempts);
    expect(records).toHaveLength(4);
    expect(records).toContainEqual({ ...unknown, status: 'submitted', hash: hexOf(99) });
    expect(await diagnoseAttemptJournal()).toMatchObject({ dismissedPayments: 1, complete: true });
    for (const { key } of records) {
      await expect(withAttemptJournal((s) => beginAttempt({ account: ACCOUNT, chainId: CHAIN, key, kind: 'payment' }, s))).rejects.toThrow(/previous/i);
    }
    const conflicting = JSON.stringify([{ ...rows[0], hash: hexOf(100) }]);
    vi.stubGlobal('indexedDB', memoryIndexedDb());
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, conflicting);
    await expect(importAttemptJournal(backup, pass)).rejects.toThrow();
    expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(conflicting);
    expect(await readJournalSnapshot()).toBeUndefined();
  }, 120_000);

  it('recovers a valid legacy snapshot even without space for all hypothetical hashes', async () => {
    const rows = Array.from({ length: 128 }, (_, i) => i < 85
      ? sampleRecord(i, { nonce: i, replacements: Array.from({ length: 8 }, (__, j) => hexOf(1000 + j)) })
      : { ...sampleRecord(i), status: 'unknown', hash: undefined });
    const raw = JSON.stringify(rows);
    expect(raw.length).toBeLessThanOrEqual(100_000);
    expect(raw.length + 43 * 78).toBeGreaterThan(100_000);
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, raw);
    const backup = await exportAttemptJournal(pass);
    vi.stubGlobal('indexedDB', memoryIndexedDb());
    localStorage.clear();
    await importAttemptJournal(backup, pass);
    expect(JSON.stringify(readAttempts())).toBe(raw);
  }, 120_000);

  it('refuses weak export phrases and malformed or oversized files before touching storage', async () => {
    await expect(exportAttemptJournal('short')).rejects.toThrow();
    for (const text of ['[]', '', '0'.repeat(500_000)]) await expect(importAttemptJournal(text, pass)).rejects.toThrow();
    expect(await readJournalSnapshot()).toBeUndefined();
  });
});
