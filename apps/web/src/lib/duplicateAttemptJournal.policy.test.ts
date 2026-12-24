// @vitest-environment jsdom
/**
 * D3b and D3g retain the journal limits and require a non-destructive diagnosis for QA-I1 and REV-I6.
 * Never interpret an invalid journal as empty or evict an attempt to make room for another.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ATTEMPT_JOURNAL_KEY, assertAttemptAdmission, attemptTxDigest, beginAttempt, clearAttempt, clearAttemptLocked, finishAttempt, finishReturnedAttempt,
  addReplacement, diagnoseAttemptJournal, inspectAttemptJournalMirror, preflightAttemptAdmission, readAttempts, readReturnedAttempts, recordAttemptNonce, retryReturnedAttempts, withAttemptJournal,
  type AttemptStorage, type WalletAttempt,
} from './duplicateAttemptJournal';

import { enablePaymentGuards, updateJournalSnapshot } from './attemptJournalStorage';
import { encodeGuards } from './attemptJournalGuards';
import { createTestLocks } from '../test/locks';
import { MockWallet } from '../test/mockWallet';
import { connectWallet, sendViaWallet } from './wallet';

const keyOf = (n: number): `0x${string}` => `0x${(n + 1).toString(16).padStart(64, '0')}`;
const account: `0x${string}` = `0x${'1'.repeat(40)}`;
const input = (n: number) => ({
  key: keyOf(n), chainId: 84532, account, kind: 'payment' as const,
});
function memory(raw: string | null = null): AttemptStorage & { raw: () => string | null } {
  let current = raw;
  return {
    getItem: (key) => key === ATTEMPT_JOURNAL_KEY ? current : null,
    setItem: (key, value) => { if (key === ATTEMPT_JOURNAL_KEY) current = value; },
    raw: () => current,
  };
}

describe('journal policy safety baselines (QA-I1 / REV-I6)', () => {
  it.each([['truncated array', '['], ['truncated object', '{'], ['invalid record', '[{}]'], ['oversized bytes', 'x'.repeat(100_001)]])(
    'QA-I1: an unreadable mirror remains byte-for-byte unchanged after refused new admission (%s)',
    (_case, corrupt) => {
      const store = memory(corrupt);
      expect(() => readAttempts(store)).toThrow();
      expect(() => beginAttempt(input(0), store)).toThrow();
      expect(store.raw()).toBe(corrupt);
    },
  );

  it('REV-I6: current admission refuses attempt 129 without evicting any of 128 records', () => {
    const store = memory();
    for (let n = 0; n < 128; n++) beginAttempt(input(n), store);
    const before = store.raw();
    expect(readAttempts(store)).toHaveLength(128);
    expect(() => beginAttempt(input(128), store)).toThrow();
    expect(store.raw()).toBe(before);
    expect(readAttempts(store).map((attempt) => attempt.key)).toEqual(
      Array.from({ length: 128 }, (_, n) => keyOf(n)),
    );
  });

  it('REV-I6: a legacy reader refuses 129 stored records, without rewriting or truncating them', () => {
    const store = memory();
    for (let n = 0; n < 128; n++) beginAttempt(input(n), store);
    const records = JSON.parse(store.raw()!) as unknown[];
    const syntheticExtra = { ...(records[0] as Record<string, unknown>), id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', key: keyOf(128) };
    const oversized = JSON.stringify([...records, syntheticExtra]);
    store.setItem(ATTEMPT_JOURNAL_KEY, oversized);
    expect(() => readAttempts(store)).toThrow();
    expect(() => beginAttempt(input(129), store)).toThrow();
    expect(store.raw()).toBe(oversized);
  });

  it('QA-I1: a valid older-build-only submitted attempt remains a duplicate blocker', () => {
    const store = memory();
    const prior = beginAttempt(input(10), store);
    const submitted = { ...prior, status: 'submitted', hash: `0x${'b'.repeat(64)}` };
    store.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([submitted]));
    expect(readAttempts(store)).toMatchObject([{ key: input(10).key, status: 'submitted', hash: submitted.hash }]);
    const before = store.raw();
    expect(() => beginAttempt(input(10), store)).toThrow();
    expect(store.raw()).toBe(before);
  });
});

describe('QA-I1: non-destructive mirror diagnostics', () => {
  it.each([
    ['truncated', '[{"account":"synthetic-private-marker"'],
    ['wrong schema', '[{"account":"synthetic-private-marker"}]'],
    ['duplicate JSON field', '[{"id":"one","id":"two"}]'],
    ['byte limit', 'x'.repeat(100_001)],
  ])('classifies %s without returning raw evidence or changing admission', (_case, raw) => {
    const store = memory(raw);
    const write = vi.spyOn(store, 'setItem');
    expect(inspectAttemptJournalMirror(store)).toBe('invalid');
    expect(() => beginAttempt(input(0), store)).toThrow();
    expect(store.raw()).toBe(raw);
    expect(write).not.toHaveBeenCalled();
  });

  it('rejects a duplicated JSON key even when ordinary JSON parsing would yield a valid record', () => {
    const valid = memory();
    beginAttempt(input(0), valid);
    const raw = valid.raw()!;
    expect(readAttempts(valid)).toHaveLength(1);
    expect(inspectAttemptJournalMirror(valid)).toBe('readable');
    const duplicate = raw.replace('[{', '[{"id":"ffffffff-ffff-4fff-8fff-ffffffffffff",');
    expect(duplicate).not.toBe(raw);
    expect(JSON.parse(duplicate)).toEqual(JSON.parse(raw));
    const store = memory(duplicate);
    const write = vi.spyOn(store, 'setItem');
    expect(inspectAttemptJournalMirror(store)).toBe('invalid');
    expect(() => beginAttempt(input(1), store)).toThrow();
    expect(store.raw()).toBe(duplicate);
    expect(write).not.toHaveBeenCalled();
  });

  it('distinguishes an absent mirror from a readable one without implying journal completeness', () => {
    const store = memory();
    const write = vi.spyOn(store, 'setItem');
    expect(inspectAttemptJournalMirror(store)).toBe('absent');
    expect(write).not.toHaveBeenCalled();
    const attempt = beginAttempt(input(0), store);
    const raw = JSON.stringify([{ ...attempt, status: 'submitted', hash: keyOf(20) }]);
    store.setItem(ATTEMPT_JOURNAL_KEY, raw);
    write.mockClear();
    expect(inspectAttemptJournalMirror(store)).toBe('readable');
    expect(() => beginAttempt(input(0), store)).toThrow();
    expect(store.raw()).toBe(raw);
    expect(write).not.toHaveBeenCalled();
  });

  it('reports inaccessible storage without leaking exception detail or attempting repair', () => {
    const write = vi.fn();
    const store: AttemptStorage = {
      getItem: () => { throw new Error('synthetic-private-marker'); },
      setItem: write,
    };
    expect(inspectAttemptJournalMirror(store)).toBe('unavailable');
    expect(() => beginAttempt(input(0), store)).toThrow();
    expect(write).not.toHaveBeenCalled();
  });

  it('rejects a non-conforming storage value without coercion or writes', () => {
    const write = vi.fn();
    const store: AttemptStorage = {
      getItem: () => 42 as unknown as string,
      setItem: write,
    };
    expect(inspectAttemptJournalMirror(store)).toBe('invalid');
    expect(() => beginAttempt(input(0), store)).toThrow();
    expect(write).not.toHaveBeenCalled();
  });
});

describe('QA-I1: default browser mirror diagnostics', () => {
  const submitted = {
    ...input(0), id: '00000000-0000-4000-8000-000000000001',
    createdAt: 1, status: 'submitted', hash: keyOf(20),
  };
  const validRaw = JSON.stringify([submitted]);

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  // Spies are installed after the fixture is saved. A diagnostic must not even
  // read the legacy store, much less migrate it or open the durable database.
  function observe() {
    const legacyAccess = vi.spyOn(window, 'sessionStorage', 'get');
    const read = vi.spyOn(Storage.prototype, 'getItem');
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    const clear = vi.spyOn(Storage.prototype, 'clear');
    const open = vi.spyOn(indexedDB, 'open');
    const request = vi.fn();
    vi.stubGlobal('ethereum', { request });
    return { legacyAccess, read, write, remove, clear, open, request };
  }

  function expectNoSideEffects(spies: ReturnType<typeof observe>): void {
    expect(spies.legacyAccess).not.toHaveBeenCalled();
    expect(spies.write).not.toHaveBeenCalled();
    expect(spies.remove).not.toHaveBeenCalled();
    expect(spies.clear).not.toHaveBeenCalled();
    expect(spies.open).not.toHaveBeenCalled();
    expect(spies.request).not.toHaveBeenCalled();
  }

  it.each([
    { raw: null, health: 'absent' },
    { raw: validRaw, health: 'readable' },
    { raw: '[{"id":"synthetic-private-marker"', health: 'invalid' },
  ])('classifies the actual localStorage mirror as $health without mutation', ({ raw, health }) => {
    const local = window.localStorage;
    if (raw !== null) local.setItem(ATTEMPT_JOURNAL_KEY, raw);
    const spies = observe();
    expect(inspectAttemptJournalMirror()).toBe(health);
    expect(spies.read).toHaveBeenCalledTimes(1);
    expect(spies.read).toHaveBeenCalledWith(ATTEMPT_JOURNAL_KEY);
    expectNoSideEffects(spies);
    expect(local.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw);
  });

  it('classifies an absent localStorage accessor value as unavailable', () => {
    const local = window.localStorage;
    local.setItem(ATTEMPT_JOURNAL_KEY, validRaw);
    const spies = observe();
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue(undefined as unknown as Storage);
    expect(inspectAttemptJournalMirror()).toBe('unavailable');
    expect(spies.read).not.toHaveBeenCalled();
    expectNoSideEffects(spies);
    expect(local.getItem(ATTEMPT_JOURNAL_KEY)).toBe(validRaw);
  });

  it('classifies a throwing localStorage accessor as unavailable', () => {
    const local = window.localStorage;
    local.setItem(ATTEMPT_JOURNAL_KEY, validRaw);
    const spies = observe();
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('synthetic-private-marker', 'SecurityError');
    });
    expect(inspectAttemptJournalMirror()).toBe('unavailable');
    expect(spies.read).not.toHaveBeenCalled();
    expectNoSideEffects(spies);
    expect(local.getItem(ATTEMPT_JOURNAL_KEY)).toBe(validRaw);
  });

  it('classifies a throwing browser getItem as unavailable', () => {
    const local = window.localStorage;
    local.setItem(ATTEMPT_JOURNAL_KEY, validRaw);
    const spies = observe();
    spies.read.mockImplementation(() => {
      throw new DOMException('synthetic-private-marker', 'SecurityError');
    });
    expect(inspectAttemptJournalMirror()).toBe('unavailable');
    expect(spies.read).toHaveBeenCalledTimes(1);
    expectNoSideEffects(spies);
    spies.read.mockRestore();
    expect(local.getItem(ATTEMPT_JOURNAL_KEY)).toBe(validRaw);
  });

  it.each([null, '[]'])('does not migrate legacy-only evidence when local mirror is %s', (raw) => {
    const local = window.localStorage;
    const legacy = window.sessionStorage;
    if (raw !== null) local.setItem(ATTEMPT_JOURNAL_KEY, raw);
    legacy.setItem(ATTEMPT_JOURNAL_KEY, validRaw);
    const spies = observe();
    expect(inspectAttemptJournalMirror()).toBe(raw === null ? 'absent' : 'readable');
    expect(spies.read).toHaveBeenCalledTimes(1);
    expectNoSideEffects(spies);
    expect(local.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw);
    expect(legacy.getItem(ATTEMPT_JOURNAL_KEY)).toBe(validRaw);
    // A healthy or absent mirror is not a complete journal. The normal
    // read-only path still exposes the prior submitted record for admission.
    expect(readAttempts()).toEqual([submitted]);
    expect(() => beginAttempt(input(0))).toThrow();
    expect(spies.write).not.toHaveBeenCalled();
    expect(spies.remove).not.toHaveBeenCalled();
    expect(spies.open).not.toHaveBeenCalled();
    expect(spies.request).not.toHaveBeenCalled();
    expect(legacy.getItem(ATTEMPT_JOURNAL_KEY)).toBe(validRaw);
  });
});

describe('QA-I1: lossless call-digest reconciliation', () => {
  const digest = keyOf(8100);
  const base: WalletAttempt = {
    ...input(80), id: '00000000-0000-4000-8000-000000000080',
    createdAt: 1, status: 'unknown',
  };
  function row(status: WalletAttempt['status'], withDigest: boolean): WalletAttempt {
    return {
      ...base, status,
      ...(status === 'submitted' ? { hash: keyOf(8101) } : {}),
      ...(withDigest ? { txDigest: digest } : {}),
    };
  }

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });
  afterEach(async () => {
    // Disposable synthetic fixtures only; this is not a user recovery operation.
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it.each([
    { saved: 'unknown', mirror: 'unknown', savedHasDigest: false },
    { saved: 'submitted', mirror: 'submitted', savedHasDigest: false },
    { saved: 'submitted', mirror: 'unknown', savedHasDigest: false },
    { saved: 'unknown', mirror: 'submitted', savedHasDigest: true },
    { saved: 'submitted', mirror: 'submitted', savedHasDigest: true },
    { saved: 'unknown', mirror: 'unknown', savedHasDigest: true },
    { saved: 'submitted', mirror: 'unknown', savedHasDigest: true },
    { saved: 'unknown', mirror: 'submitted', savedHasDigest: false },
  ] as const)('preserves the sole call digest in a $saved snapshot / $mirror mirror (snapshot has digest: $savedHasDigest)', async ({ saved, mirror, savedHasDigest }) => {
    const original = row(saved, savedHasDigest);
    const local = row(mirror, !savedHasDigest);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([original]) }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([local]));
    // Reconcile real journal modules using synthetic browser storage; do not
    // invent a digest for old records or discard a known digest during union.
    await withAttemptJournal(() => undefined, { lockManager: createTestLocks(), legacyStorage: null });
    const expected = row(saved === 'submitted' || mirror === 'submitted' ? 'submitted' : 'unknown', true);
    const persisted = await updateJournalSnapshot((snapshot) => {
      if (typeof snapshot !== 'string') throw new Error('synthetic snapshot missing');
      return { result: snapshot, snapshot };
    });
    expect(JSON.parse(persisted.result)).toEqual([expected]);
    expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(persisted.result);
    expect(readAttempts()).toEqual([expected]);
  });

  it('refuses conflicting known call digests without rewriting either source', async () => {
    const original = JSON.stringify([row('submitted', true)]);
    const local = JSON.stringify([{ ...row('submitted', true), txDigest: keyOf(8102) }]);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: original }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, local);
    await expect(withAttemptJournal(() => undefined, { lockManager: createTestLocks(), legacyStorage: null })).rejects.toThrow();
    const persisted = await updateJournalSnapshot((snapshot) => {
      if (typeof snapshot !== 'string') throw new Error('synthetic snapshot missing');
      return { result: snapshot, snapshot };
    });
    expect(persisted.result).toBe(original);
    expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(local);
  });
});

describe('QA-I1: explicit-store completion retains known call evidence', () => {
  const digest = keyOf(8200);
  const hash = keyOf(8201);
  const base: WalletAttempt = {
    ...input(81), id: '00000000-0000-4000-8000-000000000081',
    createdAt: 1, status: 'unknown',
  };
  const unrelated: WalletAttempt = {
    ...input(82), id: '00000000-0000-4000-8000-000000000082',
    createdAt: 2, status: 'unknown',
  };
  const submitted: WalletAttempt = {
    ...base, status: 'submitted', hash, nonce: 7, replacements: [keyOf(8202)],
  };

  it.each([true, false])('retains the sole digest on first completion (stored has digest: %s)', (storedHasDigest) => {
    const saved = storedHasDigest ? { ...base, txDigest: digest } : base;
    const caller = storedHasDigest ? base : { ...base, txDigest: digest };
    const store = memory(JSON.stringify([saved, unrelated]));
    finishAttempt(caller, hash, store);
    expect(readAttempts(store)).toEqual([unrelated, { ...base, status: 'submitted', hash, txDigest: digest }]);
  });

  it('enriches an already submitted same-hash record without moving it or dropping observed metadata', () => {
    const store = memory(JSON.stringify([submitted, unrelated]));
    finishAttempt({ ...base, txDigest: digest }, hash, store);
    expect(readAttempts(store)).toEqual([{ ...submitted, txDigest: digest }, unrelated]);
  });

  it.each(['unknown', 'submitted'] as const)('refuses conflicting known digests on %s records without a write', (status) => {
    const saved = { ...(status === 'submitted' ? submitted : base), txDigest: digest };
    const raw = JSON.stringify([saved, unrelated]);
    const store = memory(raw);
    const write = vi.spyOn(store, 'setItem');
    expect(() => finishAttempt({ ...base, txDigest: keyOf(8203) }, hash, store)).toThrow();
    expect(store.raw()).toBe(raw);
    expect(write).not.toHaveBeenCalled();
  });

  it('preserves stored call evidence through a staged completion and committed mirror', async () => {
    const saved = { ...base, txDigest: digest };
    const raw = JSON.stringify([saved, unrelated]);
    const access = { lockManager: createTestLocks(), legacyStorage: null };
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: raw }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, raw);
    try {
      await withAttemptJournal((store) => finishAttempt(base, hash, store), access);
      const expected = [unrelated, { ...saved, status: 'submitted', hash }];
      const snapshot = await updateJournalSnapshot((value) => ({ result: value, snapshot: value as string }));
      expect(JSON.parse(snapshot.result as string)).toEqual(expected);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(snapshot.result);
    } finally {
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
    }
  });

  it('retains a returned outcome when conflicting call evidence prevents staged persistence', async () => {
    const raw = JSON.stringify([{ ...base, txDigest: digest }]);
    const caller = { ...base, txDigest: keyOf(8203) };
    const access = { lockManager: createTestLocks(), legacyStorage: null };
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: raw }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, raw);
    try {
      await expect(finishReturnedAttempt(caller, hash, access)).rejects.toThrow();
      expect(readReturnedAttempts()).toEqual([{ ...caller, status: 'submitted', hash }]);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw);
      const snapshot = await updateJournalSnapshot((value) => ({ result: value, snapshot: value as string }));
      expect(snapshot.result).toBe(raw);
    } finally {
      // Disposable fixture cleanup, not a supported user recovery operation.
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      if (readReturnedAttempts().length > 0) await finishReturnedAttempt(caller, hash, access);
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
    }
  });

  it.each([true, false])('keeps a repeated same-hash completion byte-identical (caller has digest: %s)', (callerHasDigest) => {
    const raw = JSON.stringify([{ ...submitted, txDigest: digest }, unrelated]);
    const store = memory(raw);
    const write = vi.spyOn(store, 'setItem');
    finishAttempt(callerHasDigest ? { ...base, txDigest: digest } : base, hash, store);
    expect(store.raw()).toBe(raw);
    expect(write).not.toHaveBeenCalled();
  });
});

describe('REV-I6: serialized capacity and late completion boundaries', () => {
  const cap = 100_000;
  const now = 1_700_000_000_000;
  const unknown = (n: number): WalletAttempt => ({
    ...input(n), id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`,
    createdAt: now, status: 'unknown',
  });
  const completed = (record: WalletAttempt, hash: string): WalletAttempt => ({
    ...record, status: 'submitted', hash,
  });
  const length = (records: readonly WalletAttempt[]): number => JSON.stringify(records).length;
  const growth = length([completed(unknown(200), keyOf(9000))]) - length([unknown(200)]);
  const admissionSize = length([unknown(200)]) - 1;

  // Use only schema-valid ASCII fields. Whitespace padding would disappear when
  // the real journal serializes again and would not exercise the write boundary.
  function sizedRecords(target: number): WalletAttempt[] {
    const rows: WalletAttempt[] = Array.from({ length: 110 }, (_, n) => ({
      ...completed({ ...unknown(n), createdAt: 1 }, keyOf(1000 + n)),
      txDigest: keyOf(4000 + n), nonce: 0,
      replacements: Array.from({ length: 8 }, (_unused, i) => keyOf(2000 + n * 8 + i)),
    }));
    for (let i = 0; i < rows.length && length(rows) > target; i++) {
      const row = rows[i]!;
      // Retain the replacements field and at least one valid replacement.
      for (let count = 7; count >= 1 && length(rows) > target; count--) {
        rows[i] = { ...row, replacements: row.replacements!.slice(0, count) };
      }
    }
    // Fill the remaining small gap with safe-integer timestamp digits.
    for (let i = 0; i < rows.length && length(rows) < target; i++) {
      rows[i] = { ...rows[i]!, createdAt: 10 ** Math.min(12, target - length(rows)) };
    }
    expect(length(rows)).toBe(target);
    expect(readAttempts(memory(JSON.stringify(rows)))).toEqual(rows);
    return rows;
  }

  // Observe the real adapter's writes without replacing its transaction behavior.
  // memoryIndexedDb returns plain object stores, so native prototype spies cannot see them.
  function observeJournalPuts(): unknown[][] {
    const puts: unknown[][] = [];
    const open = indexedDB.open.bind(indexedDB);
    vi.spyOn(indexedDB, 'open').mockImplementation((...args) => {
      const request = open(...args);
      let success: IDBOpenDBRequest['onsuccess'] = null;
      Object.defineProperty(request, 'onsuccess', {
        configurable: true,
        get: () => (event: Event = new Event('success')) => {
          const database = request.result;
          const transaction = database.transaction.bind(database);
          vi.spyOn(database, 'transaction').mockImplementation((...transactionArgs) => {
            const tx = transaction(...transactionArgs);
            const objectStore = tx.objectStore.bind(tx);
            vi.spyOn(tx, 'objectStore').mockImplementation((name) => {
              const store = objectStore(name);
              const put = store.put.bind(store);
              vi.spyOn(store, 'put').mockImplementation((...putArgs) => {
                puts.push(putArgs);
                return put(...putArgs);
              });
              return store;
            });
            return tx;
          });
          success?.call(request, event);
        },
        set: (handler: IDBOpenDBRequest['onsuccess']) => { success = handler; },
      });
      return request;
    });
    return puts;
  }

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.spyOn(Date, 'now').mockReturnValue(now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('retains a late digest in memory instead of committing an oversized dismissed row', async () => {
    const guardCap = 5_000_000; // Dismissed guards have their own byte bound, in their compact stored form.
    const pending = unknown(200);
    const late = { ...pending, txDigest: keyOf(9999) };
    const hash = keyOf(9000);
    const guard = (n: number): WalletAttempt => ({
      ...completed({ ...unknown(n), createdAt: 1, key: pending.key }, keyOf(100_000 + n)),
      txDigest: keyOf(200_000 + n), nonce: 0,
      replacements: Array.from({ length: 8 }, (_unused, i) => keyOf(300_000 + n * 8 + i)),
    });
    const size = (guards: readonly WalletAttempt[]): number => encodeGuards(guards).length;
    const rowSize = size([guard(1000), guard(1001)]) - size([guard(1000)]);
    const fixed = size([completed(pending, hash)]);
    const rows = Array.from({ length: Math.floor((guardCap - fixed) / rowSize) }, (_unused, n) => guard(1000 + n));
    // Fill the remaining gap with timestamp digits so that the hash fits exactly and the late digest cannot.
    let gap = guardCap - size([...rows, completed(pending, hash)]);
    for (let i = 0; gap > 0; i++) {
      const extra = Math.min(12, gap);
      rows[i] = { ...rows[i]!, createdAt: 10 ** extra };
      gap -= extra;
    }
    expect(size([...rows, completed(pending, hash)])).toBe(guardCap);
    expect(size([...rows, completed(late, hash)])).toBeGreaterThan(guardCap);
    const raw = encodeGuards([...rows, pending]);
    await enablePaymentGuards();
    await updateJournalSnapshot(() => ({ snapshot: '[]', dismissed: raw, result: undefined }));
    const readGuard = async () => (await updateJournalSnapshot((snapshot, dismissed) => ({
      snapshot: snapshot as string, result: dismissed,
    }))).result;
    await expect(finishReturnedAttempt(late, hash)).rejects.toThrow();
    expect(readReturnedAttempts()).toEqual([completed(late, hash)]);
    expect((await diagnoseAttemptJournal()).complete).toBe(false);
    expect(await readGuard()).toBe(raw);
    // Free space in the synthetic fixture, then prove retry drains exactly this retained hash.
    await updateJournalSnapshot(() => ({ snapshot: '[]', dismissed: encodeGuards([...rows.slice(1), pending]), result: undefined }));
    await retryReturnedAttempts();
    expect(readReturnedAttempts()).toEqual([]);
    expect(await readGuard()).toBe(encodeGuards([...rows.slice(1), completed(late, hash)]));
  }, 60_000);

  it('preflights exact-fit admission without changing bytes or allocating an attempt ID', () => {
    const rows = sizedRecords(cap - admissionSize - growth);
    const raw = JSON.stringify(rows);
    const store = memory(raw);
    const write = vi.spyOn(store, 'setItem');
    const randomId = vi.spyOn(crypto, 'randomUUID');
    expect(() => assertAttemptAdmission(input(200), store)).not.toThrow();
    expect(store.raw()).toBe(raw);
    expect(write).not.toHaveBeenCalled();
    expect(randomId).not.toHaveBeenCalled();
    const attempt = beginAttempt(input(200), store);
    finishAttempt(attempt, keyOf(9000), store);
    expect(store.raw()).toHaveLength(cap);
  });

  it('preflights an unsafe byte boundary and preserves the original evidence', () => {
    const rows = sizedRecords(cap - admissionSize);
    const raw = JSON.stringify(rows);
    const store = memory(raw);
    const write = vi.spyOn(store, 'setItem');
    expect(() => assertAttemptAdmission(input(200), store)).toThrow();
    expect(() => beginAttempt(input(200), store)).toThrow();
    expect(write).not.toHaveBeenCalled();
    expect(store.raw()).toBe(raw);
  });

  it('preflights duplicate, malformed and full explicit stores without mutation', () => {
    const full = Array.from({ length: 128 }, (_, n) => unknown(n));
    const cases = [
      { raw: JSON.stringify([unknown(200)]), candidate: input(200) },
      { raw: '[', candidate: input(200) },
      { raw: JSON.stringify(full), candidate: input(200) },
    ];
    for (const { raw, candidate } of cases) {
      const store = memory(raw);
      const write = vi.spyOn(store, 'setItem');
      expect(() => assertAttemptAdmission(candidate, store)).toThrow();
      expect(write).not.toHaveBeenCalled();
      expect(store.raw()).toBe(raw);
    }
  });

  it('preflights visible browser and legacy capacity without migration or opening IndexedDB', () => {
    const rows = sizedRecords(cap - admissionSize);
    const mirror = JSON.stringify(rows.slice(0, 55));
    const legacy = JSON.stringify(rows.slice(55));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, mirror);
    window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, legacy);
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    const open = vi.spyOn(indexedDB, 'open');
    expect(() => assertAttemptAdmission(input(200))).toThrow();
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(mirror);
    expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(legacy);
  });

  it('admits a record when its returned hash fits exactly at the unchanged byte cap', () => {
    const rows = sizedRecords(cap - admissionSize - growth);
    const store = memory(JSON.stringify(rows));
    const attempt = beginAttempt(input(200), store);
    finishAttempt(attempt, keyOf(9000), store);
    expect(store.raw()).toHaveLength(cap);
    expect(readAttempts(store)).toEqual([...rows, completed(attempt, keyOf(9000))]);
  });

  it('refuses a new admission when its unknown fits but its returned hash cannot fit', () => {
    const rows = sizedRecords(cap - admissionSize);
    const raw = JSON.stringify(rows);
    const store = memory(raw);
    expect(length([...rows, unknown(200)])).toBe(cap);
    expect(length([...rows, completed(unknown(200), keyOf(9000))])).toBe(cap + growth);
    expect(() => beginAttempt(input(200), store)).toThrow();
    expect(store.raw()).toBe(raw);
  });

  it('reserves completion capacity for an already outstanding unknown, not just the new admission', () => {
    const prior = unknown(200);
    const rows = sizedRecords(cap - 2 * admissionSize - growth);
    const raw = JSON.stringify([...rows, prior]);
    const store = memory(raw);
    expect(length([...rows, completed(prior, keyOf(9000)), unknown(201)])).toBe(cap);
    expect(() => beginAttempt(input(201), store)).toThrow();
    expect(store.raw()).toBe(raw);
    finishAttempt(prior, keyOf(9000), store);
    expect(readAttempts(store)).toEqual([...rows, completed(prior, keyOf(9000))]);
  });

  it.each([false, true])('admits both outstanding requests when both completions fit exactly (reverse=%s)', (reverse) => {
    const rows = sizedRecords(cap - 2 * admissionSize - 2 * growth);
    const store = memory(JSON.stringify(rows));
    const first = beginAttempt(input(200), store);
    const second = beginAttempt(input(201), store);
    const order = reverse ? [second, first] : [first, second];
    const one = order[0]!;
    const two = order[1]!;
    finishAttempt(one, keyOf(9000), store);
    finishAttempt(two, keyOf(9001), store);
    expect(store.raw()).toHaveLength(cap);
    expect(readAttempts(store)).toEqual([...rows, completed(one, keyOf(9000)), completed(two, keyOf(9001))]);
  });

  it.each([false, true])('retains both outcomes from an older admission snapshot in either completion order (reverse=%s)', async (reverse) => {
    const first = unknown(200);
    const second = unknown(201);
    const rows = sizedRecords(cap - 2 * admissionSize - growth);
    const store = memory(JSON.stringify([...rows, first, second]));
    const access = { storage: store, lockManager: createTestLocks() };
    const order = reverse ? [second, first] : [first, second];
    const one = order[0]!;
    const two = order[1]!;
    // This snapshot models records admitted under the original v1 policy.
    // A new admission guard alone cannot fix a previously admitted outcome.
    await finishReturnedAttempt(one, keyOf(9000), access);
    const committed = store.raw();
    expect(committed).toHaveLength(cap);
    await expect(finishReturnedAttempt(two, keyOf(9001), access)).rejects.toThrow();
    expect(store.raw()).toBe(committed);
    expect(readReturnedAttempts(store)).toEqual([completed(two, keyOf(9001))]);
    expect(JSON.parse(committed!)).toEqual([...rows, two, completed(one, keyOf(9000))]);
  });

  it('preserves a late returned hash in the fallback when a confirmed clear was followed by a full old-writer admission', async () => {
    const rows = Array.from({ length: 128 }, (_, n) => unknown(n));
    const prior = rows[0]!;
    const store = memory(JSON.stringify(rows));
    clearAttempt(prior.id, true, store);
    // Model an older writer that can fill the freed record slot without a
    // reservation for the cleared but still outstanding request.
    const replacement = unknown(200);
    const oldWriterRaw = JSON.stringify([...rows.slice(1), replacement]);
    store.setItem(ATTEMPT_JOURNAL_KEY, oldWriterRaw);
    expect(readAttempts(store)).toHaveLength(128);
    await expect(finishReturnedAttempt(prior, keyOf(9000), { storage: store, lockManager: createTestLocks() })).rejects.toThrow();
    expect(store.raw()).toBe(oldWriterRaw);
    expect(readReturnedAttempts(store)).toEqual([completed(prior, keyOf(9000))]);
    expect(() => readAttempts(store)).toThrow();
  });


  it('refuses already-known unsafe explicit-store admission via preflightAttemptAdmission and blocks send/sign in sendViaWallet', async () => {
    const digestSize = length([{ ...unknown(200), txDigest: keyOf(9002) }]) - length([unknown(200)]);
    const rows = sizedRecords(cap - admissionSize - digestSize);
    const raw = JSON.stringify(rows);
    const store = memory(raw);
    const lockManager = createTestLocks();
    const requestLock = vi.spyOn(lockManager, 'request');
    const wallet = new MockWallet({ account, chainId: 84532 });
    const session = await connectWallet({ id: 'mock', name: 'Mock', kind: 'injected', provider: wallet }, 84532);
    const txDigest = attemptTxDigest(84532, session.account, account, '0x', 1n);
    // Preflight is a read-only check. The authoritative locked admission still protects callers without a disclosure gate.
    expect(() => preflightAttemptAdmission({
      key: keyOf(10000), chainId: 84532, account: session.account.toLowerCase(), kind: 'payment', txDigest,
    }, { storage: store, lockManager })).toThrow();
    expect(requestLock).not.toHaveBeenCalled();
    expect(store.raw()).toBe(raw);
    wallet.calls.length = 0;
    await expect(sendViaWallet(session, { to: account, data: '0x', value: 1n }, undefined, {
      kind: 'payment', scope: keyOf(10000), storage: store, lockManager,
    })).rejects.toThrow();
    expect(store.raw()).toBe(raw);
    expect(wallet.sent).toBeUndefined();
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction' || call.method.startsWith('eth_sign'))).toEqual([]);
  });

  it.each(['nonce', 'replacement'] as const)('preserves outstanding completion capacity against %s growth', async (mode) => {
    const submitted = completed(unknown(199), keyOf(9003));
    const record = mode === 'nonce' ? submitted : { ...submitted, nonce: 0, replacements: [keyOf(9004)] };
    const extra = mode === 'nonce'
      ? { ...record, nonce: 0 }
      : { ...record, nonce: 0, replacements: [keyOf(9004), keyOf(9005)] };
    const delta = length([extra]) - length([record]);
    expect(delta).toBeGreaterThan(0);
    expect(delta).toBeLessThan(growth);
    const mutate = async (store: AttemptStorage): Promise<void> => {
      if (mode === 'nonce') {
        await recordAttemptNonce(keyOf(9003), 0, record, { storage: store, lockManager: createTestLocks() });
      } else {
        addReplacement(record.id, keyOf(9003), 0, keyOf(9005), store);
      }
    };
    // Positive control: optional metadata still fits when the reserved space is not consumed.
    const fittingRows = sizedRecords(cap - (length([record]) - 1) - admissionSize - growth - delta);
    const fitting = memory(JSON.stringify([...fittingRows, record]));
    const fittingAttempt = beginAttempt(input(200), fitting);
    await mutate(fitting);
    finishAttempt(fittingAttempt, keyOf(9000), fitting);
    expect(fitting.raw()).toHaveLength(cap);
    expect(readAttempts(fitting)).toEqual([...fittingRows, extra, completed(fittingAttempt, keyOf(9000))]);

    // The same mutation would fit the current bytes, but would consume a pending hash's reservation.
    const rows = sizedRecords(cap - (length([record]) - 1) - admissionSize - growth);
    const store = memory(JSON.stringify([...rows, record]));
    const pending = beginAttempt(input(200), store);
    const before = store.raw();
    expect(length([...rows, extra, pending])).toBeLessThan(cap);
    expect(length([...rows, extra, completed(pending, keyOf(9000))])).toBe(cap + delta);
    await expect(mutate(store)).rejects.toThrow();
    expect(store.raw()).toBe(before);
    finishAttempt(pending, keyOf(9000), store);
    expect(store.raw()).toHaveLength(cap);
    expect(readAttempts(store)).toEqual([...rows, record, completed(pending, keyOf(9000))]);
  });

  it.each([0, 1])('guards same-hash digest enrichment at reserved completion capacity (overflow=%i)', (overflow) => {
    const record = completed(unknown(199), keyOf(9003));
    const pending = unknown(200);
    const enriched = { ...record, txDigest: keyOf(9002) };
    const rows = sizedRecords(cap - (length([enriched]) - 1) - admissionSize - growth + overflow);
    const raw = JSON.stringify([...rows, record, pending]);
    const store = memory(raw);
    const write = vi.spyOn(store, 'setItem');
    expect(length([...rows, enriched, completed(pending, keyOf(9000))])).toBe(cap + overflow);
    if (overflow === 0) {
      finishAttempt({ ...record, txDigest: keyOf(9002) }, keyOf(9003), store);
      expect(readAttempts(store)).toEqual([...rows, enriched, pending]);
    } else {
      expect(() => finishAttempt({ ...record, txDigest: keyOf(9002) }, keyOf(9003), store)).toThrow();
      expect(store.raw()).toBe(raw);
      expect(write).not.toHaveBeenCalled();
    }
    finishAttempt(pending, keyOf(9000), store);
    expect(readAttempts(store)).toEqual([...rows, overflow === 0 ? enriched : record, completed(pending, keyOf(9000))]);
  });

  it.each([0, 1])('guards retained same-hash digest at the browser reservation boundary (overflow=%i)', async (overflow) => {
    const record = completed(unknown(199), keyOf(9003));
    const pending = unknown(200);
    const enriched = { ...record, txDigest: keyOf(9002) };
    const pendingHash = keyOf(9000);
    const rows = sizedRecords(cap - (length([enriched]) - 1) - admissionSize - growth + overflow);
    const raw = JSON.stringify([...rows, record, pending]);
    const access = { lockManager: createTestLocks(), legacyStorage: null };
    expect(length([...rows, enriched, completed(pending, pendingHash)])).toBe(cap + overflow);
    expect(length([...rows, enriched, pending])).toBeLessThan(cap);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: raw }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, raw);
    try {
      if (overflow === 0) {
        await finishReturnedAttempt(enriched, record.hash!, access);
        expect(readReturnedAttempts()).toEqual([]);
        await finishReturnedAttempt(pending, pendingHash, access);
        expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(
          JSON.stringify([...rows, enriched, completed(pending, pendingHash)]),
        );
        expect(readReturnedAttempts()).toEqual([]);
      } else {
        // The first hash is already durable. Optional new call evidence must not
        // consume another outstanding hash's reservation through the pre-union.
        await expect(finishReturnedAttempt(enriched, record.hash!, access)).rejects.toThrow();
        expect(readReturnedAttempts()).toEqual([enriched]);
        expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw);
      }
      const saved = await updateJournalSnapshot((snapshot) => ({ result: snapshot, snapshot: snapshot as string }));
      expect(saved.result).toBe(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY));
    } finally {
      // Dispose only synthetic fixtures; never suggest this reset as user recovery.
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      for (const outcome of readReturnedAttempts()) {
        await finishReturnedAttempt(outcome, outcome.hash!, access);
      }
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
    }
  });

  it.each([0, 1])('reserves pending hashes during legacy migration with retained enrichment (overflow=%i)', async (overflow) => {
    const record = completed(unknown(199), keyOf(9003));
    const pending = unknown(200);
    const enriched = { ...record, txDigest: keyOf(9002) };
    const pendingHash = keyOf(9000);
    const rows = sizedRecords(cap - (length([enriched]) - 1) - admissionSize - growth + overflow);
    const legacy = rows[rows.length - 1]!;
    const original = rows.slice(0, -1);
    const initial = JSON.stringify([...original, record, pending]);
    const migrated = JSON.stringify([...original, record, pending, legacy]);
    const access = { lockManager: createTestLocks() };
    expect(length([...original, enriched, completed(pending, pendingHash), legacy])).toBe(cap + overflow);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: initial }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, initial);
    window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([legacy]));
    try {
      if (overflow === 0) {
        await finishReturnedAttempt(enriched, record.hash!, access);
        expect(readReturnedAttempts()).toEqual([]);
        expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(JSON.stringify([...original, enriched, pending, legacy]));
      } else {
        await expect(finishReturnedAttempt(enriched, record.hash!, access)).rejects.toThrow();
        expect(readReturnedAttempts()).toEqual([enriched]);
        // Migration may commit the independent legacy evidence, not the
        // optional enrichment that would consume the pending reservation.
        expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(migrated);
      }
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
      const saved = await updateJournalSnapshot((snapshot) => ({ result: snapshot, snapshot: snapshot as string }));
      expect(saved.result).toBe(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY));
      // An unsaved optional digest must not prevent a different actual returned
      // hash from being committed. It remains retained for an explicit retry.
      await finishReturnedAttempt(pending, pendingHash, access);
      const expected = JSON.stringify([...original, overflow === 0 ? enriched : record, completed(pending, pendingHash), legacy]);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(expected);
      const final = await updateJournalSnapshot((snapshot) => ({ result: snapshot, snapshot: snapshot as string }));
      expect(final.result).toBe(expected);
      expect(readReturnedAttempts()).toEqual(overflow === 0 ? [] : [enriched]);
    } finally {
      // Synthetic fixture teardown only, never a real journal recovery method.
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      window.sessionStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      for (const outcome of readReturnedAttempts()) {
        await finishReturnedAttempt(outcome, outcome.hash!, access);
      }
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
    }
  });

  it.each([0, 1])('preserves first returned hash and newly known digest at the physical byte boundary (overflow=%i)', async (overflow) => {
    const pending = unknown(200);
    const caller = { ...pending, txDigest: keyOf(9002) };
    const hash = keyOf(9000);
    const outcome = completed(caller, hash);
    const rows = sizedRecords(cap - (length([outcome]) - 1) + overflow);
    const raw = JSON.stringify([...rows, pending]);
    const access = { lockManager: createTestLocks(), legacyStorage: null };
    expect(length([...rows, completed(pending, hash)])).toBeLessThan(cap);
    expect(length([...rows, outcome])).toBe(cap + overflow);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: raw }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, raw);
    try {
      if (overflow === 0) {
        await finishReturnedAttempt(caller, hash, access);
        expect(readReturnedAttempts()).toEqual([]);
        expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(JSON.stringify([...rows, outcome]));
      } else {
        // A failed durable write cannot be reported as saved or discard either
        // the existing journal or the complete returned outcome.
        await expect(finishReturnedAttempt(caller, hash, access)).rejects.toThrow();
        expect(readReturnedAttempts()).toEqual([outcome]);
        expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw);
      }
      const saved = await updateJournalSnapshot((snapshot) => ({ result: snapshot, snapshot: snapshot as string }));
      expect(saved.result).toBe(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY));
    } finally {
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      for (const retained of readReturnedAttempts()) {
        await finishReturnedAttempt(retained, retained.hash!, access);
      }
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
    }
  });

  it.each([[false, false, false], [true, false, false], [false, true, false], [true, true, false], [true, false, true]])('recovers first returned evidence by confirmed unrelated clear (legacy=%s, interrupted mirror=%s, interrupted legacy cleanup=%s)', async (legacyPresent, interruptMirror, interruptLegacyCleanup) => {
    const pending = unknown(200);
    const caller = { ...pending, txDigest: keyOf(9002) };
    const hash = keyOf(9000);
    const outcome = completed(caller, hash);
    const rows = sizedRecords(cap - (length([outcome]) - 1) + 1);
    // In the cleanup-interruption case the cleared record exists only in the legacy store.
    const unrelated = interruptLegacyCleanup ? rows[rows.length - 1]! : rows[0]!;
    const survivors = rows.filter((row) => row.id !== unrelated.id);
    const original = legacyPresent ? rows.slice(0, -1) : rows;
    const legacyRaw = legacyPresent ? JSON.stringify([rows[rows.length - 1]!]) : null;
    const raw = JSON.stringify([...original, pending]);
    const access = { lockManager: createTestLocks() };
    const unloadBlocked = (): boolean => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(unrelated.status).toBe('submitted');
    expect(length([...rows, outcome])).toBe(cap + 1);
    expect(length([...survivors, outcome])).toBeLessThan(cap);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: raw }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, raw);
    if (legacyRaw !== null) window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, legacyRaw);
    try {
      await expect(finishReturnedAttempt(caller, hash, access)).rejects.toThrow();
      expect(readReturnedAttempts()).toEqual([outcome]);
      expect(unloadBlocked()).toBe(true);
      await expect(clearAttemptLocked(unrelated.id, false, access)).rejects.toThrow();
      await expect(clearAttemptLocked(pending.id, true, access)).rejects.toThrow();
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(legacyRaw);
      const before = await updateJournalSnapshot((snapshot) => ({ result: snapshot, snapshot: snapshot as string }));
      expect(before.result).toBe(raw);
      expect(readReturnedAttempts()).toEqual([outcome]);
      expect(unloadBlocked()).toBe(true);

      if (interruptMirror) {
        // Deny only the first mirror write after the authoritative clear commits.
        const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
          throw new DOMException('synthetic mirror interruption', 'QuotaExceededError');
        });
        try {
          await expect(clearAttemptLocked(unrelated.id, true, access)).rejects.toThrow();
        } finally {
          write.mockRestore();
        }
        expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw);
        expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(legacyRaw);
        const interrupted = await updateJournalSnapshot((snapshot) => ({ result: snapshot, snapshot: snapshot as string }));
        const committed = readAttempts(memory(interrupted.result as string));
        expect(committed).toHaveLength(rows.length);
        expect(committed).toEqual(expect.arrayContaining([...survivors, outcome]));
        expect(readReturnedAttempts()).toEqual([outcome]);
        expect(unloadBlocked()).toBe(true);
      }
      if (interruptLegacyCleanup) {
        // The authoritative snapshot and mirror have landed, but deletion of the
        // legacy-only cleared record fails. It must be reconfirmable, not silently lost.
        const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementationOnce(() => {
          throw new DOMException('synthetic legacy cleanup interruption', 'QuotaExceededError');
        });
        try {
          await expect(clearAttemptLocked(unrelated.id, true, access)).rejects.toThrow();
        } finally {
          remove.mockRestore();
        }
        expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(legacyRaw);
        const interrupted = await updateJournalSnapshot((snapshot) => ({ result: snapshot, snapshot: snapshot as string }));
        expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(interrupted.result);
        const committed = readAttempts(memory(interrupted.result as string));
        expect(committed).toHaveLength(survivors.length + 1);
        expect(committed).toEqual(expect.arrayContaining([...survivors, outcome]));
        expect(readReturnedAttempts()).toEqual([outcome]);
        expect(unloadBlocked()).toBe(true);
      }
      // Reconfirm the same exact ID after an interrupted mirror or legacy cleanup; stale copies may resurrect it.
      await clearAttemptLocked(unrelated.id, true, access);
      await retryReturnedAttempts();
      const recovered = window.localStorage.getItem(ATTEMPT_JOURNAL_KEY);
      const durable = await updateJournalSnapshot((snapshot) => ({ result: snapshot, snapshot: snapshot as string }));
      expect(durable.result).toBe(recovered);
      const actual = readAttempts(memory(recovered));
      const expected = [...survivors, outcome];
      expect(actual).toHaveLength(expected.length);
      expect(actual).toEqual(expect.arrayContaining(expected));
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
      expect(readReturnedAttempts()).toEqual([]);
      expect(unloadBlocked()).toBe(false);
    } finally {
      // Dispose synthetic fixtures only; never use these resets for user recovery.
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      window.sessionStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      for (const retained of readReturnedAttempts()) {
        await finishReturnedAttempt(retained, retained.hash!, access);
      }
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
    }
  });

  // H104: a cold retained map must not prevent an explicitly confirmed, exact-ID
  // recovery. Only the transient union may reach 129; every persisted store stays bounded.
  it.each([
    { name: '128 control', commonCount: 126, extra: false, conflict: false, selector: 'id', allowed: true },
    { name: '129 two stores', commonCount: 127, extra: false, conflict: false, selector: 'id', allowed: true },
    { name: '129 three stores', commonCount: 126, extra: true, conflict: false, selector: 'id', allowed: true },
    { name: '130 three stores', commonCount: 127, extra: true, conflict: false, selector: 'id', allowed: false },
    { name: '129 conflicting digest', commonCount: 126, extra: true, conflict: true, selector: 'id', allowed: false },
    { name: '129 action key', commonCount: 127, extra: false, conflict: false, selector: 'key', allowed: false },
    { name: '129 absent ID', commonCount: 127, extra: false, conflict: false, selector: 'absent', allowed: false },
  ])('cold retained-map recovery: $name', async ({ commonCount, extra, conflict, selector, allowed }) => {
    const common = Array.from({ length: commonCount }, (_, n) => completed(unknown(n), keyOf(1000 + n)));
    const returned = { ...completed(unknown(200), keyOf(9000)), txDigest: keyOf(9002) };
    const stale = { ...completed(unknown(201), keyOf(9001)), key: returned.key, txDigest: keyOf(9003) };
    const tail = extra ? [completed(unknown(202), keyOf(9005))] : [];
    const legacy = [...tail, ...(conflict ? [{ ...stale, txDigest: keyOf(9004) }] : [])];
    const savedRaw = JSON.stringify([...common, returned]);
    const mirrorRaw = JSON.stringify([...common, stale]);
    const legacyRaw = legacy.length === 0 ? null : JSON.stringify(legacy);
    const expected = [...common, returned, ...tail];
    const access = { lockManager: createTestLocks() };
    const selected = selector === 'id' ? stale.id : selector === 'key' ? stale.key : unknown(203).id;
    const readCommitted = async () => (await updateJournalSnapshot((snapshot) => ({
      result: snapshot, snapshot: snapshot as string,
    }))).result;
    const unchanged = async (): Promise<void> => {
      expect(await readCommitted()).toBe(savedRaw);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(mirrorRaw);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(legacyRaw);
      expect(readReturnedAttempts()).toEqual([]);
    };
    expect(readAttempts(memory(savedRaw))).toHaveLength(commonCount + 1);
    expect(readAttempts(memory(mirrorRaw))).toHaveLength(commonCount + 1);
    expect(readAttempts(memory(legacyRaw))).toHaveLength(legacy.length);
    expect(savedRaw.length).toBeLessThan(cap);
    expect(mirrorRaw.length).toBeLessThan(cap);
    expect(readReturnedAttempts()).toEqual([]);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: savedRaw }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, mirrorRaw);
    if (legacyRaw !== null) window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, legacyRaw);
    try {
      await expect(clearAttemptLocked(selected, false, access)).rejects.toThrow();
      await unchanged();
      if (!allowed) {
        await expect(clearAttemptLocked(selected, true, access)).rejects.toThrow();
        await unchanged();
        return;
      }
      await clearAttemptLocked(selected, true, access);
      const recovered = window.localStorage.getItem(ATTEMPT_JOURNAL_KEY);
      expect(await readCommitted()).toBe(recovered);
      const actual = readAttempts(memory(recovered));
      expect(actual).toHaveLength(expected.length);
      expect(actual).toEqual(expect.arrayContaining(expected));
      expect(actual.find((row) => row.id === returned.id)).toEqual(returned);
      expect(actual.some((row) => row.id === stale.id)).toBe(false);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
      expect(readReturnedAttempts()).toEqual([]);
    } finally {
      // Dispose synthetic fixtures only; this is not a supported recovery reset.
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      window.sessionStorage.removeItem(ATTEMPT_JOURNAL_KEY);
    }
  });

  it('cold retained-map recovery: reconfirms the exact ID after a mirror quota failure and module restart', async () => {
    const common = Array.from({ length: 126 }, (_, n) => completed(unknown(n), keyOf(1000 + n)));
    const returned = { ...completed(unknown(200), keyOf(9000)), txDigest: keyOf(9002) };
    const stale = { ...completed(unknown(201), keyOf(9001)), key: returned.key, txDigest: keyOf(9003) };
    const tail = completed(unknown(202), keyOf(9005));
    const savedRaw = JSON.stringify([...common, returned]);
    const mirrorRaw = JSON.stringify([...common, stale]);
    const legacyRaw = JSON.stringify([tail]);
    const expected = [...common, returned, tail];
    const expectedRaw = JSON.stringify(expected);
    const access = { lockManager: createTestLocks() };
    const readCommitted = async () => (await updateJournalSnapshot((snapshot) => ({
      result: snapshot, snapshot: snapshot as string,
    }))).result;
    const provider = new MockWallet({ account, chainId: 84532 });
    vi.stubGlobal('ethereum', provider);
    const allocateAttempt = vi.spyOn(crypto, 'randomUUID');
    expect(readReturnedAttempts()).toEqual([]);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: savedRaw }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, mirrorRaw);
    window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, legacyRaw);
    try {
      await expect(clearAttemptLocked(stale.id, false, access)).rejects.toThrow();
      expect(await readCommitted()).toBe(savedRaw);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(mirrorRaw);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(legacyRaw);
      const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new DOMException('synthetic mirror interruption', 'QuotaExceededError');
      });
      try {
        await expect(clearAttemptLocked(stale.id, true, access)).rejects.toThrow();
        expect(write).toHaveBeenCalledTimes(1);
        expect(write).toHaveBeenCalledWith(ATTEMPT_JOURNAL_KEY, expectedRaw);
      } finally {
        write.mockRestore();
      }
      expect(await readCommitted()).toBe(expectedRaw);
      expect(readAttempts(memory(expectedRaw))).toHaveLength(128);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(mirrorRaw);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(legacyRaw);
      expect(readReturnedAttempts()).toEqual([]);

      // This restarts the module, not a native browser: preserve the same three
      // synthetic stores while discarding module-scoped recovery state.
      const persistentDatabase = indexedDB;
      const persistentMirror = window.localStorage;
      const persistentLegacy = window.sessionStorage;
      vi.resetModules();
      const reopened = await import('./duplicateAttemptJournal');
      expect(indexedDB).toBe(persistentDatabase);
      expect(window.localStorage).toBe(persistentMirror);
      expect(window.sessionStorage).toBe(persistentLegacy);
      expect(reopened.readReturnedAttempts()).toEqual([]);
      await expect(reopened.clearAttemptLocked(stale.id, false, access)).rejects.toThrow();
      expect(await readCommitted()).toBe(expectedRaw);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(mirrorRaw);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(legacyRaw);
      await reopened.clearAttemptLocked(stale.id, true, access);
      expect(await readCommitted()).toBe(expectedRaw);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(expectedRaw);
      expect(reopened.readAttempts()).toEqual(expected);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
      expect(reopened.readReturnedAttempts()).toEqual([]);
      expect(allocateAttempt).not.toHaveBeenCalled();
      expect(provider.calls).toEqual([]);
      expect(provider.sent).toBeUndefined();
    } finally {
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      window.sessionStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      vi.unstubAllGlobals();
    }
  });

  it('cold retained-map recovery: retries legacy-only cleanup after a guard-only commit and module restart', async () => {
    const common = Array.from({ length: 127 }, (_, n) => completed(unknown(n), keyOf(1000 + n)));
    const returned = { ...completed(unknown(200), keyOf(9000)), txDigest: keyOf(9002) };
    const stale = { ...completed(unknown(201), keyOf(9001)), key: returned.key, txDigest: keyOf(9003) };
    const expected = [...common, returned];
    const savedRaw = JSON.stringify(expected);
    const legacyRaw = JSON.stringify([stale]);
    const access = { lockManager: createTestLocks() };
    const readCommitted = async () => (await updateJournalSnapshot((snapshot) => ({
      result: snapshot, snapshot: snapshot as string,
    }))).result;
    const provider = new MockWallet({ account, chainId: 84532 });
    vi.stubGlobal('ethereum', provider);
    const allocateAttempt = vi.spyOn(crypto, 'randomUUID');
    const puts = observeJournalPuts();
    expect(readReturnedAttempts()).toEqual([]);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: savedRaw }));
    // Positive instrumentation control: the seed really writes through the adapter.
    expect(puts).toEqual([[savedRaw, 'snapshot']]);
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, savedRaw);
    window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, legacyRaw);
    const write = vi.spyOn(Storage.prototype, 'setItem');
    try {
      await expect(clearAttemptLocked(stale.id, false, access)).rejects.toThrow();
      expect(await readCommitted()).toBe(savedRaw);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(savedRaw);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(legacyRaw);
      const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementationOnce(() => {
        throw new DOMException('synthetic legacy cleanup interruption', 'QuotaExceededError');
      });
      try {
        await expect(clearAttemptLocked(stale.id, true, access)).rejects.toThrow();
        expect(remove).toHaveBeenCalledTimes(1);
        expect(remove).toHaveBeenCalledWith(ATTEMPT_JOURNAL_KEY);
      } finally {
        remove.mockRestore();
      }
      expect(puts).toEqual([[savedRaw, 'snapshot'], [encodeGuards([stale]), 'dismissed-payments']]);
      expect(write).not.toHaveBeenCalled();
      expect(await readCommitted()).toBe(savedRaw);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(savedRaw);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(legacyRaw);
      expect(readReturnedAttempts()).toEqual([]);

      const persistentDatabase = indexedDB;
      const persistentMirror = window.localStorage;
      const persistentLegacy = window.sessionStorage;
      vi.resetModules();
      const reopened = await import('./duplicateAttemptJournal');
      expect(indexedDB).toBe(persistentDatabase);
      expect(window.localStorage).toBe(persistentMirror);
      expect(window.sessionStorage).toBe(persistentLegacy);
      expect(reopened.readReturnedAttempts()).toEqual([]);
      await expect(reopened.clearAttemptLocked(stale.id, false, access)).rejects.toThrow();
      expect(await readCommitted()).toBe(savedRaw);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(savedRaw);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(legacyRaw);
      await reopened.clearAttemptLocked(stale.id, true, access);
      expect(await readCommitted()).toBe(savedRaw);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(savedRaw);
      expect(reopened.readAttempts()).toEqual(expected);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
      expect(reopened.readReturnedAttempts()).toEqual([]);
      expect(puts).toEqual([[savedRaw, 'snapshot'], [encodeGuards([stale]), 'dismissed-payments']]);
      expect(write).not.toHaveBeenCalled();
      expect(allocateAttempt).not.toHaveBeenCalled();
      expect(provider.calls).toEqual([]);
      expect(provider.sent).toBeUndefined();
    } finally {
      write.mockRestore();
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      window.sessionStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      vi.unstubAllGlobals();
    }
  });

  it('cold byte-bound recovery refuses an action key but reconfirms the exact ID without losing returned evidence', async () => {
    const pending = unknown(200);
    const returned = completed({ ...pending, txDigest: keyOf(9002) }, keyOf(9000));
    const rows = sizedRecords(cap - (length([returned]) - 1) + 1);
    const stale = rows[0]!;
    const expected = [...rows.filter((row) => row.id !== stale.id), returned];
    // Model H82 after the clear committed but its mirror write failed: the hash
    // survives in IndexedDB while the older mirror still holds the cleared row.
    const savedRaw = JSON.stringify(expected);
    const mirrorRaw = JSON.stringify([...rows, pending]);
    const access = { lockManager: createTestLocks(), legacyStorage: null };
    const readCommitted = async () => (await updateJournalSnapshot((snapshot) => ({
      result: snapshot, snapshot: snapshot as string,
    }))).result;
    const unchanged = async (): Promise<void> => {
      expect(await readCommitted()).toBe(savedRaw);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(mirrorRaw);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
      expect(readReturnedAttempts()).toEqual([]);
    };
    expect(length([...rows, returned])).toBe(cap + 1);
    expect(savedRaw.length).toBeLessThan(cap);
    expect(mirrorRaw.length).toBeLessThan(cap);
    expect(readAttempts(memory(savedRaw))).toEqual(expected);
    expect(readAttempts(memory(mirrorRaw))).toEqual([...rows, pending]);
    expect(readReturnedAttempts()).toEqual([]);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: savedRaw }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, mirrorRaw);
    try {
      await expect(clearAttemptLocked(stale.id, false, access)).rejects.toThrow();
      await unchanged();
      // The exceptional recovery authority is one exact ID, never an action-key clear.
      await expect(clearAttemptLocked(stale.key, true, access)).rejects.toThrow();
      await unchanged();
      await clearAttemptLocked(stale.id, true, access);
      expect(await readCommitted()).toBe(savedRaw);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(savedRaw);
      expect(readAttempts()).toEqual(expected);
      expect(readAttempts().find((row) => row.id === returned.id)).toEqual(returned);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
      expect(readReturnedAttempts()).toEqual([]);
    } finally {
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
    }
  });

  it('keeps repeated metadata observations as no-ops on a legacy snapshot without completion headroom', async () => {
    const record: WalletAttempt = {
      ...completed(unknown(199), keyOf(9003)), nonce: 0, replacements: [keyOf(9004)],
    };
    const pending = unknown(200);
    const rows = sizedRecords(cap - (length([record]) - 1) - admissionSize);
    const raw = JSON.stringify([...rows, record, pending]);
    expect(raw).toHaveLength(cap);
    expect(length([...rows, record, completed(pending, keyOf(9000))])).toBe(cap + growth);
    const store = memory(raw);
    const write = vi.spyOn(store, 'setItem');
    await recordAttemptNonce(keyOf(9003), 0, record, { storage: store, lockManager: createTestLocks() });
    expect(addReplacement(record.id, keyOf(9003), 0, keyOf(9004), store)).toEqual(record);
    expect(addReplacement(record.id, keyOf(9003), 0, keyOf(9003), store)).toEqual(record);
    expect(write).not.toHaveBeenCalled();
    expect(store.raw()).toBe(raw);
  });

  it.each([0, 1])('retains migrated legacy evidence and returned hashes at the browser capacity boundary (overflow=%i)', async (overflow) => {
    const rows = sizedRecords(cap - admissionSize - growth + overflow);
    const legacy = rows[rows.length - 1]!;
    const original = rows.slice(0, -1);
    const access = { lockManager: createTestLocks() };
    const hash = keyOf(9000);
    // Simulated browser stores only. Start with the current writer's reservation,
    // then introduce previously unseen legacy evidence from another tab.
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify(original) }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(original));
    const pending = await withAttemptJournal((store) => beginAttempt(input(200), store), access);
    try {
      expect(length([...original, completed(pending, hash)])).toBeLessThan(cap);
      window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([legacy]));
      await withAttemptJournal(() => undefined, access);
      const migrated = JSON.stringify([...original, pending, legacy]);
      expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(migrated);
      expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
      expect(length([...original, completed(pending, hash), legacy])).toBe(cap + overflow);

      if (overflow === 0) {
        await finishReturnedAttempt(pending, hash, access);
        expect(readReturnedAttempts()).toEqual([]);
        expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(
          JSON.stringify([...original, completed(pending, hash), legacy]),
        );
      } else {
        await expect(finishReturnedAttempt(pending, hash, access)).rejects.toThrow();
        expect(readReturnedAttempts()).toEqual([completed(pending, hash)]);
        expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(migrated);
      }
      // The durable snapshot must agree with the actual mirror. In the overflow
      // case this is the old evidence, not a claim the retained hash was saved.
      const saved = await updateJournalSnapshot((snapshot) => ({ result: snapshot, snapshot: snapshot as string }));
      expect(saved.result).toBe(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY));
    } finally {
      // Fixture teardown only: discard synthetic records, settle any retained
      // outcome in the empty fixture, then reset it. This is NOT a user recovery
      // operation or evidence that a real over-capacity journal can be cleared.
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      window.sessionStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      if (readReturnedAttempts().length > 0) await finishReturnedAttempt(pending, hash, access);
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
    }
  });

  it('checks the authoritative union before any synthetic wallet send, including committed, mirror and legacy records', async () => {
    // A real wallet admission includes txDigest, unlike the simple helper input.
    const digestSize = length([{ ...unknown(200), txDigest: keyOf(9002) }]) - length([unknown(200)]);
    const rows = sizedRecords(cap - admissionSize - digestSize);
    const committed = JSON.stringify(rows.slice(0, 40));
    const mirror = JSON.stringify(rows.slice(40, 80));
    const legacy = JSON.stringify(rows.slice(80));
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: committed }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, mirror);
    window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, legacy);
    const wallet = new MockWallet({ account, chainId: 84532 });
    const session = await connectWallet({ id: 'mock', name: 'Mock', kind: 'injected', provider: wallet }, 84532);
    const lockManager = createTestLocks();
    const scope = keyOf(10000);
    await expect(sendViaWallet(session, { to: account, data: '0x', value: 1n }, undefined, {
      kind: 'payment', scope, lockManager,
    })).rejects.toThrow();
    // Account/chain validation reads are allowed; sending/signing is not.
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction' || call.method.startsWith('eth_sign'))).toEqual([]);
    expect(wallet.sent).toBeUndefined();
    expect(readAttempts()).toEqual(rows);
    const saved = await updateJournalSnapshot((snapshot) => ({ result: snapshot, snapshot: snapshot as string }));
    expect(saved.result).toBe(JSON.stringify(rows));
    // Verify ordinary journal reads agree with the committed evidence after migration.
    await withAttemptJournal(() => undefined, { lockManager });
    expect(readAttempts()).toEqual(rows);
  });
});

describe('QA-I1: unload protection for retained browser outcomes', () => {
  function unloadBlocked(): boolean {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  }

  it.each([false, true])('protects two unsaved hashes when the browser storage accessor fails (already guarded=%s)', async (alreadyGuarded) => {
    const browserStore = window.localStorage;
    const access = { lockManager: createTestLocks(), legacyStorage: null };
    const interrupted = {
      ...access,
      lockManager: { request: () => Promise.reject(new Error('synthetic lock interruption')) },
    };
    // Disposable jsdom journal, not a production reset or recovery procedure.
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
    browserStore.removeItem(ATTEMPT_JOURNAL_KEY);
    const first = await withAttemptJournal((store) => beginAttempt(input(210), store), access);
    const second = await withAttemptJournal((store) => beginAttempt(input(211), store), access);
    const firstHash = keyOf(9010);
    const secondHash = keyOf(9011);
    const before = browserStore.getItem(ATTEMPT_JOURNAL_KEY);
    const guardStates: boolean[] = [unloadBlocked()];
    let restoreAccessor: (() => void) | undefined;
    try {
      if (alreadyGuarded) {
        await expect(finishReturnedAttempt(first, firstHash, interrupted, browserStore)).rejects.toThrow();
        guardStates.push(unloadBlocked());
      }
      // The real backing store was captured before wallet approval. Subsequent
      // attempts to obtain it may fail even though the returned evidence is retained.
      const accessor = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
        throw new DOMException('synthetic storage interruption', 'SecurityError');
      });
      restoreAccessor = () => accessor.mockRestore();
      if (!alreadyGuarded) {
        await expect(finishReturnedAttempt(first, firstHash, access, browserStore)).rejects.toThrow();
        guardStates.push(unloadBlocked());
      }
      await expect(finishReturnedAttempt(second, secondHash, access, browserStore)).rejects.toThrow();
      guardStates.push(unloadBlocked());
      expect(readReturnedAttempts(browserStore)).toEqual([
        { ...first, status: 'submitted', hash: firstHash },
        { ...second, status: 'submitted', hash: secondHash },
      ]);
      // Retained evidence remains readable; authoritative reads and retry still refuse
      // while the accessor is unavailable. No explicit-store bypass of durable persistence.
      expect(readReturnedAttempts()).toEqual(readReturnedAttempts(browserStore));
      expect(() => readAttempts()).toThrow();
      await expect(retryReturnedAttempts()).rejects.toThrow();
      expect(browserStore.getItem(ATTEMPT_JOURNAL_KEY)).toBe(before);
      restoreAccessor();
      restoreAccessor = undefined;
      await finishReturnedAttempt(first, firstHash, access, browserStore);
      guardStates.push(unloadBlocked());
      expect(readReturnedAttempts(browserStore)).toEqual([{ ...second, status: 'submitted', hash: secondHash }]);
      await retryReturnedAttempts();
      guardStates.push(unloadBlocked());
      expect(readReturnedAttempts(browserStore)).toEqual([]);
      const saved = await updateJournalSnapshot((snapshot) => ({ result: snapshot, snapshot: snapshot as string }));
      expect(saved.result).toBe(browserStore.getItem(ATTEMPT_JOURNAL_KEY));
      expect(readAttempts()).toMatchObject([
        { id: first.id, status: 'submitted', hash: firstHash },
        { id: second.id, status: 'submitted', hash: secondHash },
      ]);
      expect(guardStates).toEqual([false, true, true, true, false]);
    } finally {
      restoreAccessor?.();
      // Settle every synthetic pending entry before removing the fixture.
      for (const outcome of readReturnedAttempts(browserStore)) {
        await finishReturnedAttempt(outcome, outcome.hash!, access, browserStore);
      }
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }));
      browserStore.removeItem(ATTEMPT_JOURNAL_KEY);
    }
  });

  it('does not install the browser unload guard for a retained explicit non-browser store outcome', async () => {
    const store = memory();
    const attempt = beginAttempt(input(212), store);
    const hash = keyOf(9012);
    const access = { storage: store, lockManager: createTestLocks() };
    const interrupted = {
      ...access,
      lockManager: { request: () => Promise.reject(new Error('synthetic lock interruption')) },
    };
    try {
      expect(unloadBlocked()).toBe(false);
      await expect(finishReturnedAttempt(attempt, hash, interrupted)).rejects.toThrow();
      expect(readReturnedAttempts(store)).toEqual([{ ...attempt, status: 'submitted', hash }]);
      expect(readReturnedAttempts()).toEqual([]);
      expect(unloadBlocked()).toBe(false);
      await finishReturnedAttempt(attempt, hash, access);
      expect(readReturnedAttempts(store)).toEqual([]);
      expect(unloadBlocked()).toBe(false);
    } finally {
      await finishReturnedAttempt(attempt, hash, access);
    }
  });
});
