// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SweepLock } from './lib/sweep';
import { MAX_OTHER_HASHES, SWEEP_JOURNAL_KEY, SweepJournalUnavailableError } from './lib/sweepAttemptJournal';
import { memoryIndexedDb } from './test/memoryIndexedDb';
import { beginSweepAttempt, discardSweepJournalAfterReview, getSweepAttempt, getSweepJournalProblem, retrySweepJournalRead, isSweepJournalBroken, recordSweepAttempt, refreshSweepAttemptsForTests, resetSweepAttemptsForTests, resolveSweepAttempt } from './state';

const OWNER = '0x5555555555555555555555555555555555555555';
const order = { relayer: '0x2222222222222222222222222222222222222222' as const, nonce: 1n, deadline: 1_800_001_200 };

beforeEach(async () => {
  // Settle work a previous test left in flight (a hydrating refresh still writes its mirror after it commits).
  await refreshSweepAttemptsForTests(true);
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetSweepAttemptsForTests();
  await refreshSweepAttemptsForTests();
});

/** A page reload: memory gone, durable stores kept; settles the hydrating refresh. */
async function reload(): Promise<void> {
  resetSweepAttemptsForTests({ keepStorage: true });
  getSweepAttempt(84532, OWNER);
  await refreshSweepAttemptsForTests();
}

describe('beginSweepAttempt', () => {
  it('refuses to overwrite an unresolved lock for the same chain and owner, even after the pre-sign check', async () => {
    const first: SweepLock = { chainId: 84532, owner: OWNER, order, status: 'unknown-after-handoff' };
    await beginSweepAttempt(first);
    await expect(beginSweepAttempt({ ...first, order: { ...order, nonce: 2n } })).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } });
    expect(getSweepAttempt(84532, OWNER)?.order?.nonce).toBe(1n);
    // Another chain or owner is independent.
    await beginSweepAttempt({ ...first, chainId: 11155111 });
  });

  it('allows a new lock once the previous one is resolved', async () => {
    const first: SweepLock = { chainId: 84532, owner: OWNER, order, status: 'unknown-after-handoff' };
    await beginSweepAttempt(first);
    await recordSweepAttempt({ ...first, status: 'expired' });
    await beginSweepAttempt({ ...first, order: { ...order, nonce: 3n } });
    expect(getSweepAttempt(84532, OWNER)?.order?.nonce).toBe(3n);
  });
});

describe('resolveSweepAttempt (compare-and-swap for status checks)', () => {
  it('a stale status-check result cannot overwrite a newer lock (L1-05)', async () => {
    const order1: SweepLock = { chainId: 84532, owner: OWNER, order, status: 'unknown-after-handoff' };
    await beginSweepAttempt(order1);
    const startedFrom = getSweepAttempt(84532, OWNER)!;
    // A second, faster check resolves order 1 and the user signs order 2.
    expect(await resolveSweepAttempt(startedFrom, { ...order1, status: 'expired' })).toBe('recorded');
    const order2: SweepLock = { ...order1, order: { ...order, nonce: 2n } };
    await beginSweepAttempt(order2);
    // The first, slow check now returns its result for order 1: it must not touch order 2's lock.
    expect(await resolveSweepAttempt(startedFrom, { ...order1, status: 'expired' })).toBe('changed');
    const current = getSweepAttempt(84532, OWNER)!;
    expect(current.order?.nonce).toBe(2n);
    expect(current.status).toBe('unknown-after-handoff');
  });

  it('applies when the lock is unchanged, including after a reload re-hydrated it', async () => {
    const lock: SweepLock = { chainId: 84532, owner: OWNER, nonce: 7, expectedHash: `0x${'ab'.repeat(32)}`, status: 'unknown-after-handoff' };
    await beginSweepAttempt(lock);
    await reload();
    const hydrated = getSweepAttempt(84532, OWNER)!;
    expect(await resolveSweepAttempt(hydrated, { ...hydrated, status: 'included' })).toBe('recorded');
    expect(getSweepAttempt(84532, OWNER)?.status).toBe('included');
  });
});

describe('L2-F2: a same-nonce re-sign takes over the unresolved direct lock by compare-and-swap', () => {
  const H1 = `0x${'a1'.repeat(32)}` as const;
  const H2 = `0x${'b2'.repeat(32)}` as const;
  const locked: SweepLock = { chainId: 84532, owner: OWNER, nonce: 7, expectedHash: H1, status: 'unknown-after-handoff' };
  const resigned: SweepLock = { ...locked, expectedHash: H2 };

  it('records the new expected hash, persisted before handoff, only from the lock it started from and with its nonce', async () => {
    await beginSweepAttempt(locked);
    const from = getSweepAttempt(84532, OWNER)!;
    // B-R5: the replaced transaction may still be the one that is mined, so the lock keeps its hash too.
    const both: SweepLock = { ...resigned, otherHashes: [H1] };
    expect(await beginSweepAttempt(resigned, from)).toEqual(both);
    expect(getSweepAttempt(84532, OWNER)).toEqual(both);
    expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '')).toEqual([{ chainId: 84532, owner: OWNER, nonce: 7, expectedHash: H2, otherHashes: [H1], status: 'unknown-after-handoff' }]);
    // A reload reads the replacement, still unresolved.
    await reload();
    expect(getSweepAttempt(84532, OWNER)).toEqual(both);
    // A third attempt keeps both earlier hashes; one with byte-identical contents (the same hash) adds none.
    const H3 = `0x${'c3'.repeat(32)}` as const;
    await beginSweepAttempt({ ...locked, expectedHash: H3 }, getSweepAttempt(84532, OWNER));
    expect(getSweepAttempt(84532, OWNER)).toEqual({ ...locked, expectedHash: H3, otherHashes: [H1, H2] });
    await beginSweepAttempt({ ...locked, expectedHash: H3 }, getSweepAttempt(84532, OWNER));
    expect(getSweepAttempt(84532, OWNER)).toEqual({ ...locked, expectedHash: H3, otherHashes: [H1, H2] });
    // The result is again resolved by CAS, which compares the recorded hashes too.
    const current = getSweepAttempt(84532, OWNER)!;
    expect(await resolveSweepAttempt({ ...locked, expectedHash: H3 }, { ...current, status: 'submitted' })).toBe('changed');
    expect(await resolveSweepAttempt(current, { ...current, status: 'submitted' })).toBe('recorded');
    expect(getSweepAttempt(84532, OWNER)).toEqual({ ...current, status: 'submitted' });
  });

  it('B-R5: a submitted lock is not replaced: the node accepted it, and a replacement without a fee bump would be refused', async () => {
    await beginSweepAttempt(locked);
    expect(await resolveSweepAttempt(locked, { ...locked, status: 'submitted' })).toBe('recorded');
    const journal = window.localStorage.getItem(SWEEP_JOURNAL_KEY);
    await expect(beginSweepAttempt(resigned, getSweepAttempt(84532, OWNER))).rejects.toThrow(/cannot be replaced/);
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe(journal);
    expect(getSweepAttempt(84532, OWNER)).toEqual({ ...locked, status: 'submitted' });
  });

  it('B-R5: refuses a replacement beyond the recorded-hash bound without touching the journal', async () => {
    const hash = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, '0')}`;
    await beginSweepAttempt(locked);
    for (let n = 1; n <= MAX_OTHER_HASHES; n += 1) await beginSweepAttempt({ ...locked, expectedHash: hash(n) }, getSweepAttempt(84532, OWNER));
    expect(getSweepAttempt(84532, OWNER)?.otherHashes).toHaveLength(MAX_OTHER_HASHES);
    const journal = window.localStorage.getItem(SWEEP_JOURNAL_KEY);
    await expect(beginSweepAttempt({ ...locked, expectedHash: hash(99) }, getSweepAttempt(84532, OWNER))).rejects.toThrow(/replaced too many times/);
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe(journal);
    expect(isSweepJournalBroken()).toBe(false);
  });

  it('refuses another nonce, a stale or resolved lock, a relayed order and a missing lock, and records nothing', async () => {
    await beginSweepAttempt(locked);
    const journal = window.localStorage.getItem(SWEEP_JOURNAL_KEY);
    await expect(beginSweepAttempt({ ...resigned, nonce: 8 }, locked)).rejects.toThrow(/changed|pending/);
    await expect(beginSweepAttempt({ chainId: 84532, owner: OWNER, expectedHash: H2, status: 'unknown-after-handoff' }, locked)).rejects.toThrow(/changed|pending/);
    await expect(beginSweepAttempt(resigned, { ...locked, expectedHash: H2 })).rejects.toThrow(/changed/);
    await expect(beginSweepAttempt({ ...resigned, chainId: 11155111 }, locked)).rejects.toThrow(/changed/);
    await expect(beginSweepAttempt({ chainId: 84532, owner: OWNER, order: { relayer: order.relayer, nonce: 7n, deadline: order.deadline }, status: 'unknown-after-handoff' }, locked)).rejects.toThrow(/changed/);
    await expect(beginSweepAttempt({ ...resigned, order: { relayer: order.relayer, nonce: 7n, deadline: order.deadline } }, locked)).rejects.toThrow(/unavailable or invalid/);
    // Without `replaces` an unresolved lock still refuses any new signature, same nonce or not.
    await expect(beginSweepAttempt(resigned)).rejects.toThrow(/may still be pending/);
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe(journal);
    expect(getSweepAttempt(84532, OWNER)).toEqual(locked);

    // Resolved meanwhile (a status check won the race): the re-sign must not overwrite the result.
    await recordSweepAttempt({ ...locked, status: 'included' });
    await expect(beginSweepAttempt(resigned, locked)).rejects.toThrow(/changed/);
    expect(getSweepAttempt(84532, OWNER)?.status).toBe('included');

    // A relayed order lock is never replaced by a direct re-sign.
    const relayed: SweepLock = { chainId: 84532, owner: '0x6666666666666666666666666666666666666666', order, status: 'unknown-after-handoff' };
    await beginSweepAttempt(relayed);
    await expect(beginSweepAttempt({ chainId: 84532, owner: relayed.owner, nonce: 0, expectedHash: H2, status: 'unknown-after-handoff' }, relayed)).rejects.toThrow(/changed/);
    await expect(beginSweepAttempt({ ...resigned, owner: '0x7777777777777777777777777777777777777777' }, { ...locked, owner: '0x7777777777777777777777777777777777777777' })).rejects.toThrow(/changed/);
  });

  it('a mirror write that fails after the commit keeps the durable lock, disarms signing and rejects: nothing may be handed off', async () => {
    await beginSweepAttempt(locked);
    const journalBefore = window.localStorage.getItem(SWEEP_JOURNAL_KEY);
    const proto = Object.getPrototypeOf(window.localStorage) as Storage;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'setItem')!;
    const original = descriptor.value as (this: Storage, k: string, v: string) => void;
    let calls = 0;
    proto.setItem = function (this: Storage, k: string, v: string): void {
      calls += 1;
      if (k === SWEEP_JOURNAL_KEY && calls === 1) throw new DOMException('quota', 'QuotaExceededError');
      original.call(this, k, v);
    };
    try {
      await expect(beginSweepAttempt(resigned, locked)).rejects.toThrow(/unavailable or invalid/);
    } finally {
      Object.defineProperty(proto, 'setItem', descriptor);
    }
    // The mirror is untouched (the write threw); the authority holds the replacement lock, which is still unresolved
    // and still records the replaced hash, so every tab stays disarmed for this address.
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe(journalBefore);
    expect(getSweepAttempt(84532, OWNER)).toEqual({ ...resigned, otherHashes: [H1] });
    expect(isSweepJournalBroken()).toBe(true);
    await expect(beginSweepAttempt(resigned, locked)).rejects.toThrow(/unavailable or invalid/);
  });
});

describe('durable, cross-tab sweep journal (REC-P1-03, FABLE-P1)', () => {
  const H1 = `0x${'a1'.repeat(32)}` as const;
  const H2 = `0x${'b2'.repeat(32)}` as const;
  const lock: SweepLock = { chainId: 84532, owner: OWNER, nonce: 7, expectedHash: H1, status: 'unknown-after-handoff' };
  const other: SweepLock = { ...lock, nonce: 8, expectedHash: H2 };
  const storageEvent = (key: string | null): void => { window.dispatchEvent(new StorageEvent('storage', { key })); };

  it('persists in localStorage and keeps signing disarmed after a reload, with nothing left in sessionStorage', async () => {
    await beginSweepAttempt(lock);
    expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
    await reload();
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
    await expect(beginSweepAttempt(other)).rejects.toThrow(/may still be pending/);
  });

  it('upgrade: an unresolved localStorage-only lock (older build) blocks begin and is copied to the authority', async () => {
    expect(getSweepAttempt(84532, OWNER)).toBeUndefined();
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lock]));
    await expect(beginSweepAttempt(other)).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } });
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
    // The mirror can now be lost: the authority keeps blocking.
    window.localStorage.removeItem(SWEEP_JOURNAL_KEY);
    await expect(beginSweepAttempt(other)).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } });
  });

  it('a storage event updates this tab without a decision being made', () => {
    expect(getSweepAttempt(84532, OWNER)).toBeUndefined();
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lock]));
    storageEvent(SWEEP_JOURNAL_KEY);
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
  });

  it('SI-P1-f: mirror emptied or tampered plus a storage event: memory keeps the lock and begin still rejects pending from the authority', async () => {
    await beginSweepAttempt(lock);
    window.localStorage.removeItem(SWEEP_JOURNAL_KEY);
    storageEvent(SWEEP_JOURNAL_KEY);
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
    await refreshSweepAttemptsForTests();
    expect(isSweepJournalBroken()).toBe(false);
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
    // The refresh repaired the mirror.
    expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([lock]);
    // Tampered: the mirror claims the lock resolved; the authority still blocks.
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([{ ...lock, status: 'included' }]));
    storageEvent(SWEEP_JOURNAL_KEY);
    await expect(beginSweepAttempt(other)).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } });
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
  });

  it('a journal that another tab corrupted disarms signing; discarding it after review re-arms signing', async () => {
    await beginSweepAttempt(lock);
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    storageEvent(null);
    expect(isSweepJournalBroken()).toBe(true);
    await expect(beginSweepAttempt(other)).rejects.toThrow(/unavailable or invalid/);
    expect(await discardSweepJournalAfterReview()).toEqual({ kept: 1 });
    expect(isSweepJournalBroken()).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([lock]);
    await expect(beginSweepAttempt(other)).rejects.toThrow(/may still be pending/);
  });

  it('discard keeps signing disarmed when the record cannot be removed', async () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    resetSweepAttemptsForTests({ keepStorage: true });
    expect(isSweepJournalBroken()).toBe(true);
    const proto = Object.getPrototypeOf(window.localStorage) as Storage;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'removeItem')!;
    proto.removeItem = function (): void { /* storage refuses the removal */ };
    try {
      expect(await discardSweepJournalAfterReview()).toBeUndefined();
    } finally {
      Object.defineProperty(proto, 'removeItem', descriptor);
    }
    expect(isSweepJournalBroken()).toBe(true);
  });

  it('discard after a dropped authority and a corrupt mirror keeps the unresolved lock this tab still holds, so signing stays blocked', async () => {
    await beginSweepAttempt(lock);
    // The IndexedDB authority is evicted (fresh database) and another writer corrupts the mirror; no legacy copy exists.
    vi.stubGlobal('indexedDB', memoryIndexedDb());
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    storageEvent(SWEEP_JOURNAL_KEY);
    expect(isSweepJournalBroken()).toBe(true);
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
    expect(await discardSweepJournalAfterReview()).toEqual({ kept: 1 });
    expect(isSweepJournalBroken()).toBe(false);
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
    expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([lock]);
    await expect(beginSweepAttempt(other)).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } });
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
  });

  it('discard after a dropped authority and a corrupt mirror still clears when this tab only holds resolved locks', async () => {
    await beginSweepAttempt(lock);
    await recordSweepAttempt({ ...lock, status: 'expired' });
    vi.stubGlobal('indexedDB', memoryIndexedDb());
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    storageEvent(SWEEP_JOURNAL_KEY);
    expect(isSweepJournalBroken()).toBe(true);
    expect(await discardSweepJournalAfterReview()).toEqual({ kept: 0 });
    expect(isSweepJournalBroken()).toBe(false);
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
    await beginSweepAttempt(other);
    expect(getSweepAttempt(84532, OWNER)).toEqual(other);
  });

  it('discard after a dropped authority aborts without touching storage when the mirror conflicts with the unresolved lock this tab holds', async () => {
    await beginSweepAttempt(lock);
    vi.stubGlobal('indexedDB', memoryIndexedDb());
    const conflicting = JSON.stringify([other]);
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, conflicting);
    storageEvent(SWEEP_JOURNAL_KEY);
    await refreshSweepAttemptsForTests();
    expect(isSweepJournalBroken()).toBe(true);
    expect(await discardSweepJournalAfterReview()).toBeUndefined();
    expect(isSweepJournalBroken()).toBe(true);
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe(conflicting);
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
    // Signing stays disarmed by the invalid class (a latched unreadable journal), not by a pending lock or an unreachable store.
    const refused = beginSweepAttempt({ ...lock, nonce: 9, expectedHash: H2 });
    await expect(refused).rejects.toBeInstanceOf(SweepJournalUnavailableError);
    await expect(refused).rejects.toMatchObject({ translation: { key: 'error.sweepAttemptJournal.theSweepAttemptRecordInThisTabIsUnavailableOr' } });
  });

  it('migrates a legacy tab-scoped journal once: unresolved locks stay armed and sessionStorage is emptied', async () => {
    window.sessionStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lock]));
    resetSweepAttemptsForTests({ keepStorage: true });
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
    await refreshSweepAttemptsForTests();
    expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([lock]);
    await expect(beginSweepAttempt(other)).rejects.toThrow(/may still be pending/);
  });
});

describe('journal problems are scoped (REC-P1-07 observation, #928 section D)', () => {
  const H1 = `0x${'a1'.repeat(32)}` as const;
  const H2 = `0x${'b2'.repeat(32)}` as const;
  const OWNER_B = '0x6666666666666666666666666666666666666666';
  const lockA: SweepLock = { chainId: 84532, owner: OWNER, nonce: 7, expectedHash: H1, status: 'unknown-after-handoff' };
  const lockB: SweepLock = { chainId: 84532, owner: OWNER_B, nonce: 2, expectedHash: H2, status: 'submitted' };

  it('discarding an unreadable journal keeps the readable locks of other addresses armed', async () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lockA, { chainId: 'bad' }, lockB]));
    expect(isSweepJournalBroken()).toBe(true);
    expect(getSweepJournalProblem()).toBe('unreadable');
    expect(await discardSweepJournalAfterReview()).toEqual({ kept: 2 });
    expect(isSweepJournalBroken()).toBe(false);
    expect(getSweepJournalProblem()).toBeUndefined();
    expect(getSweepAttempt(84532, OWNER)).toEqual(lockA);
    await expect(beginSweepAttempt({ ...lockA, expectedHash: H2 })).rejects.toThrow(/may still be pending/);
    await expect(beginSweepAttempt({ ...lockB, expectedHash: H1 })).rejects.toThrow(/may still be pending/);
    expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([lockA, lockB]);
    // A third address is not blocked.
    await beginSweepAttempt({ chainId: 84532, owner: '0x7777777777777777777777777777777777777777', nonce: 0, expectedHash: H1, status: 'unknown-after-handoff' });
  });

  it('preserves readable legacy tab locks before removing a corrupt legacy copy, including pending over resolved', async () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([{ ...lockA, status: 'included' }]));
    window.sessionStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lockA, { nonce: -1 }, lockB]));
    expect(isSweepJournalBroken()).toBe(true);
    expect(await discardSweepJournalAfterReview()).toEqual({ kept: 2 });
    expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
    await reload();
    await expect(beginSweepAttempt(lockA)).rejects.toThrow(/may still be pending/);
    await expect(beginSweepAttempt(lockB)).rejects.toThrow(/may still be pending/);
  });

  it('a journal that is not an array, not JSON or over the size cap has nothing to salvage and is removed whole', async () => {
    for (const raw of ['{not json', '{"a":1}', `["${'x'.repeat(40_000)}"]`]) {
      resetSweepAttemptsForTests();
      window.localStorage.setItem(SWEEP_JOURNAL_KEY, raw);
      expect(isSweepJournalBroken()).toBe(true);
      expect(await discardSweepJournalAfterReview()).toEqual({ kept: 0 });
      expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
    }
  });

  it('two different locks for one address keep one, never both and never neither', async () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lockA, { ...lockA, expectedHash: H2 }]));
    expect(await discardSweepJournalAfterReview()).toEqual({ kept: 1 });
    expect(getSweepAttempt(84532, OWNER)?.status).toBe('unknown-after-handoff');
    await expect(beginSweepAttempt({ ...lockA, expectedHash: H2 })).rejects.toThrow(/may still be pending/);
  });

  it('a resolved duplicate never displaces an unresolved lock for the same address', async () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([{ ...lockA, status: 'included' }, lockA]));
    expect(await discardSweepJournalAfterReview()).toEqual({ kept: 1 });
    expect(getSweepAttempt(84532, OWNER)?.status).toBe('unknown-after-handoff');
  });

  it('a failed write is not an unreadable journal: the saved locks stay, and re-reading re-arms signing without discarding anything', async () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lockA, lockB]));
    expect(getSweepAttempt(84532, OWNER)).toEqual(lockA);
    const proto = Object.getPrototypeOf(window.localStorage) as Storage;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'setItem')!;
    proto.setItem = function (): void { throw new DOMException('quota', 'QuotaExceededError'); };
    try {
      await expect(beginSweepAttempt({ chainId: 84532, owner: '0x7777777777777777777777777777777777777777', nonce: 0, expectedHash: H1, status: 'unknown-after-handoff' })).rejects.toThrow(/unavailable or invalid/);
    } finally {
      Object.defineProperty(proto, 'setItem', descriptor);
    }
    expect(isSweepJournalBroken()).toBe(true);
    expect(getSweepJournalProblem()).toBe('write-failed');
    expect(await retrySweepJournalRead()).toBe(true);
    expect(isSweepJournalBroken()).toBe(false);
    expect(getSweepAttempt(84532, OWNER)).toEqual(lockA);
    expect(getSweepAttempt(84532, OWNER_B)).toEqual(lockB);
  });

  it('re-reading while the journal is still unreadable keeps signing disarmed and names the unreadable cause', async () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    expect(await retrySweepJournalRead()).toBe(false);
    expect(isSweepJournalBroken()).toBe(true);
    expect(getSweepJournalProblem()).toBe('unreadable');
  });
});
