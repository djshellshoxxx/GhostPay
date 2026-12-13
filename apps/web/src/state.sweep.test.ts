// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import type { SweepLock } from './lib/sweep';
import { MAX_OTHER_HASHES, SWEEP_JOURNAL_KEY } from './lib/sweepAttemptJournal';
import { beginSweepAttempt, discardSweepJournalAfterReview, getSweepAttempt, getSweepJournalProblem, isSweepJournalBroken, recordSweepAttempt, resetSweepAttemptsForTests, resolveSweepAttempt, retrySweepJournalRead } from './state';

const OWNER = '0x5555555555555555555555555555555555555555';
const order = { relayer: '0x2222222222222222222222222222222222222222' as const, nonce: 1n, deadline: 1_800_001_200 };

beforeEach(() => {
  window.localStorage.clear();
  resetSweepAttemptsForTests();
});

describe('beginSweepAttempt', () => {
  it('refuses to overwrite an unresolved lock for the same chain and owner, even after the pre-sign check', () => {
    const first: SweepLock = { chainId: 84532, owner: OWNER, order, status: 'unknown-after-handoff' };
    beginSweepAttempt(first);
    expect(() => { beginSweepAttempt({ ...first, order: { ...order, nonce: 2n } }); }).toThrow(/may still be pending/);
    expect(getSweepAttempt(84532, OWNER)?.order?.nonce).toBe(1n);
    // Another chain or owner is independent.
    beginSweepAttempt({ ...first, chainId: 11155111 });
  });

  it('allows a new lock once the previous one is resolved', () => {
    const first: SweepLock = { chainId: 84532, owner: OWNER, order, status: 'unknown-after-handoff' };
    beginSweepAttempt(first);
    recordSweepAttempt({ ...first, status: 'expired' });
    beginSweepAttempt({ ...first, order: { ...order, nonce: 3n } });
    expect(getSweepAttempt(84532, OWNER)?.order?.nonce).toBe(3n);
  });
});

describe('resolveSweepAttempt (compare-and-swap for status checks)', () => {
  it('a stale status-check result cannot overwrite a newer lock (L1-05)', () => {
    const order1: SweepLock = { chainId: 84532, owner: OWNER, order, status: 'unknown-after-handoff' };
    beginSweepAttempt(order1);
    const startedFrom = getSweepAttempt(84532, OWNER)!;
    // A second, faster check resolves order 1 and the user signs order 2.
    expect(resolveSweepAttempt(startedFrom, { ...order1, status: 'expired' })).toBe(true);
    const order2: SweepLock = { ...order1, order: { ...order, nonce: 2n } };
    beginSweepAttempt(order2);
    // The first, slow check now returns its result for order 1: it must not touch order 2's lock.
    expect(resolveSweepAttempt(startedFrom, { ...order1, status: 'expired' })).toBe(false);
    const current = getSweepAttempt(84532, OWNER)!;
    expect(current.order?.nonce).toBe(2n);
    expect(current.status).toBe('unknown-after-handoff');
  });

  it('applies when the lock is unchanged, including after a reload re-hydrated it', () => {
    const lock: SweepLock = { chainId: 84532, owner: OWNER, nonce: 7, expectedHash: `0x${'ab'.repeat(32)}`, status: 'unknown-after-handoff' };
    beginSweepAttempt(lock);
    resetSweepAttemptsForTests({ keepStorage: true });
    const hydrated = getSweepAttempt(84532, OWNER)!;
    expect(resolveSweepAttempt(hydrated, { ...hydrated, status: 'included' })).toBe(true);
    expect(getSweepAttempt(84532, OWNER)?.status).toBe('included');
  });
});

describe('L2-F2: a same-nonce re-sign takes over the unresolved direct lock by compare-and-swap', () => {
  const H1 = `0x${'a1'.repeat(32)}` as const;
  const H2 = `0x${'b2'.repeat(32)}` as const;
  const locked: SweepLock = { chainId: 84532, owner: OWNER, nonce: 7, expectedHash: H1, status: 'unknown-after-handoff' };
  const resigned: SweepLock = { ...locked, expectedHash: H2 };

  it('records the new expected hash, persisted before handoff, only from the lock it started from and with its nonce', () => {
    beginSweepAttempt(locked);
    const from = getSweepAttempt(84532, OWNER)!;
    // B-R5: the replaced transaction may still be the one that is mined, so the lock keeps its hash too.
    const both: SweepLock = { ...resigned, otherHashes: [H1] };
    expect(beginSweepAttempt(resigned, from)).toEqual(both);
    expect(getSweepAttempt(84532, OWNER)).toEqual(both);
    expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '')).toEqual([{ chainId: 84532, owner: OWNER, nonce: 7, expectedHash: H2, otherHashes: [H1], status: 'unknown-after-handoff' }]);
    // A reload reads the replacement, still unresolved.
    resetSweepAttemptsForTests({ keepStorage: true });
    expect(getSweepAttempt(84532, OWNER)).toEqual(both);
    // A third attempt keeps both earlier hashes; one with byte-identical contents (the same hash) adds none.
    const H3 = `0x${'c3'.repeat(32)}` as const;
    beginSweepAttempt({ ...locked, expectedHash: H3 }, getSweepAttempt(84532, OWNER));
    expect(getSweepAttempt(84532, OWNER)).toEqual({ ...locked, expectedHash: H3, otherHashes: [H1, H2] });
    beginSweepAttempt({ ...locked, expectedHash: H3 }, getSweepAttempt(84532, OWNER));
    expect(getSweepAttempt(84532, OWNER)).toEqual({ ...locked, expectedHash: H3, otherHashes: [H1, H2] });
    // The result is again resolved by CAS, which compares the recorded hashes too.
    const current = getSweepAttempt(84532, OWNER)!;
    expect(resolveSweepAttempt({ ...locked, expectedHash: H3 }, { ...current, status: 'submitted' })).toBe(false);
    expect(resolveSweepAttempt(current, { ...current, status: 'submitted' })).toBe(true);
    expect(getSweepAttempt(84532, OWNER)).toEqual({ ...current, status: 'submitted' });
  });

  it('B-R5: a submitted lock is not replaced: the node accepted it, and a replacement without a fee bump would be refused', () => {
    beginSweepAttempt(locked);
    expect(resolveSweepAttempt(locked, { ...locked, status: 'submitted' })).toBe(true);
    const journal = window.localStorage.getItem(SWEEP_JOURNAL_KEY);
    expect(() => { beginSweepAttempt(resigned, getSweepAttempt(84532, OWNER)); }).toThrow(/cannot be replaced/);
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe(journal);
    expect(getSweepAttempt(84532, OWNER)).toEqual({ ...locked, status: 'submitted' });
  });

  it('B-R5: refuses a replacement beyond the recorded-hash bound without touching the journal', () => {
    const hash = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, '0')}`;
    beginSweepAttempt(locked);
    for (let n = 1; n <= MAX_OTHER_HASHES; n += 1) beginSweepAttempt({ ...locked, expectedHash: hash(n) }, getSweepAttempt(84532, OWNER));
    expect(getSweepAttempt(84532, OWNER)?.otherHashes).toHaveLength(MAX_OTHER_HASHES);
    const journal = window.localStorage.getItem(SWEEP_JOURNAL_KEY);
    expect(() => { beginSweepAttempt({ ...locked, expectedHash: hash(99) }, getSweepAttempt(84532, OWNER)); }).toThrow(/replaced too many times/);
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe(journal);
    expect(isSweepJournalBroken()).toBe(false);
  });

  it('refuses another nonce, a stale or resolved lock, a relayed order and a missing lock, and records nothing', () => {
    beginSweepAttempt(locked);
    const journal = window.localStorage.getItem(SWEEP_JOURNAL_KEY);
    expect(() => { beginSweepAttempt({ ...resigned, nonce: 8 }, locked); }).toThrow(/changed|pending/);
    expect(() => { beginSweepAttempt({ chainId: 84532, owner: OWNER, expectedHash: H2, status: 'unknown-after-handoff' }, locked); }).toThrow(/changed|pending/);
    expect(() => { beginSweepAttempt(resigned, { ...locked, expectedHash: H2 }); }).toThrow(/changed/);
    expect(() => { beginSweepAttempt({ ...resigned, chainId: 11155111 }, locked); }).toThrow(/changed/);
    expect(() => { beginSweepAttempt({ ...resigned, order: { relayer: order.relayer, nonce: 7n, deadline: order.deadline } }, locked); }).toThrow(/changed/);
    // Without `replaces` an unresolved lock still refuses any new signature, same nonce or not.
    expect(() => { beginSweepAttempt(resigned); }).toThrow(/may still be pending/);
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe(journal);
    expect(getSweepAttempt(84532, OWNER)).toEqual(locked);

    // Resolved meanwhile (a status check won the race): the re-sign must not overwrite the result.
    recordSweepAttempt({ ...locked, status: 'included' });
    expect(() => { beginSweepAttempt(resigned, locked); }).toThrow(/changed/);
    expect(getSweepAttempt(84532, OWNER)?.status).toBe('included');

    // A relayed order lock is never replaced by a direct re-sign.
    const relayed: SweepLock = { chainId: 84532, owner: '0x6666666666666666666666666666666666666666', order, status: 'unknown-after-handoff' };
    beginSweepAttempt(relayed);
    expect(() => { beginSweepAttempt({ chainId: 84532, owner: relayed.owner, nonce: 0, expectedHash: H2, status: 'unknown-after-handoff' }, relayed); }).toThrow(/changed/);
    expect(() => { beginSweepAttempt({ ...resigned, owner: '0x7777777777777777777777777777777777777777' }, { ...locked, owner: '0x7777777777777777777777777777777777777777' }); }).toThrow(/changed/);
  });

  it('a failed write leaves the earlier journal untouched (no durable tombstone), keeps the old lock and disarms signing; nothing may be handed off', () => {
    beginSweepAttempt(locked);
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
      expect(() => { beginSweepAttempt(resigned, locked); }).toThrow(/unavailable or invalid/);
    } finally {
      Object.defineProperty(proto, 'setItem', descriptor);
    }
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe(journalBefore);
    expect(getSweepAttempt(84532, OWNER)).toEqual(locked);
    expect(isSweepJournalBroken()).toBe(true);
    expect(() => { beginSweepAttempt(resigned, locked); }).toThrow(/unavailable or invalid/);
  });
});

describe('durable, cross-tab sweep journal (REC-P1-03)', () => {
  const H1 = `0x${'a1'.repeat(32)}` as const;
  const H2 = `0x${'b2'.repeat(32)}` as const;
  const lock: SweepLock = { chainId: 84532, owner: OWNER, nonce: 7, expectedHash: H1, status: 'unknown-after-handoff' };
  const other: SweepLock = { ...lock, nonce: 8, expectedHash: H2 };
  const storageEvent = (key: string | null): void => { window.dispatchEvent(new StorageEvent('storage', { key })); };

  it('persists in localStorage and keeps signing disarmed after a reload, with nothing left in sessionStorage', () => {
    beginSweepAttempt(lock);
    expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
    resetSweepAttemptsForTests({ keepStorage: true });
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
    expect(() => { beginSweepAttempt(other); }).toThrow(/may still be pending/);
  });

  it('a lock another tab wrote is seen before signing, even though this tab never saw it', () => {
    expect(getSweepAttempt(84532, OWNER)).toBeUndefined();
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lock]));
    expect(() => { beginSweepAttempt(other); }).toThrow(/may still be pending/);
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
  });

  it('a storage event updates this tab without a decision being made', () => {
    expect(getSweepAttempt(84532, OWNER)).toBeUndefined();
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lock]));
    storageEvent(SWEEP_JOURNAL_KEY);
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
  });

  it('a status check cannot overwrite a lock another tab replaced meanwhile (cross-tab compare-and-swap)', () => {
    beginSweepAttempt(lock);
    const startedFrom = getSweepAttempt(84532, OWNER)!;
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([{ ...other, status: 'submitted' }]));
    expect(resolveSweepAttempt(startedFrom, { ...lock, status: 'expired' })).toBe(false);
    expect(getSweepAttempt(84532, OWNER)?.expectedHash).toBe(H2);
  });

  it('an unresolved lock that vanishes from storage disarms signing instead of reading as no pending attempt', () => {
    beginSweepAttempt(lock);
    window.localStorage.removeItem(SWEEP_JOURNAL_KEY);
    storageEvent(SWEEP_JOURNAL_KEY);
    expect(isSweepJournalBroken()).toBe(true);
    expect(() => { beginSweepAttempt(other); }).toThrow(/unavailable or invalid/);
  });

  it('a journal that another tab corrupted disarms signing; discarding it after review re-arms signing', () => {
    beginSweepAttempt(lock);
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    storageEvent(null);
    expect(isSweepJournalBroken()).toBe(true);
    expect(discardSweepJournalAfterReview()).toEqual({ kept: 0 });
    expect(isSweepJournalBroken()).toBe(false);
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
    beginSweepAttempt(other);
    expect(getSweepAttempt(84532, OWNER)).toEqual(other);
  });

  it('discard keeps signing disarmed when the record cannot be removed', () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    expect(isSweepJournalBroken()).toBe(true);
    const proto = Object.getPrototypeOf(window.localStorage) as Storage;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'removeItem')!;
    proto.removeItem = function (): void { /* storage refuses the removal */ };
    try {
      expect(discardSweepJournalAfterReview()).toBeUndefined();
    } finally {
      Object.defineProperty(proto, 'removeItem', descriptor);
    }
    expect(isSweepJournalBroken()).toBe(true);
  });

  it('migrates a legacy tab-scoped journal once: unresolved locks stay armed and sessionStorage is emptied', () => {
    window.sessionStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lock]));
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
    expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([lock]);
    expect(() => { beginSweepAttempt(other); }).toThrow(/may still be pending/);
  });
});

describe('journal problems are scoped (REC-P1-07 observation, #928 section D)', () => {
  const H1 = `0x${'a1'.repeat(32)}` as const;
  const H2 = `0x${'b2'.repeat(32)}` as const;
  const OWNER_B = '0x6666666666666666666666666666666666666666';
  const lockA: SweepLock = { chainId: 84532, owner: OWNER, nonce: 7, expectedHash: H1, status: 'unknown-after-handoff' };
  const lockB: SweepLock = { chainId: 84532, owner: OWNER_B, nonce: 2, expectedHash: H2, status: 'submitted' };

  it('discarding an unreadable journal keeps the readable locks of other addresses armed', () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lockA, { chainId: 'bad' }, lockB]));
    expect(isSweepJournalBroken()).toBe(true);
    expect(getSweepJournalProblem()).toBe('unreadable');
    expect(discardSweepJournalAfterReview()).toEqual({ kept: 2 });
    expect(isSweepJournalBroken()).toBe(false);
    expect(getSweepJournalProblem()).toBeUndefined();
    expect(getSweepAttempt(84532, OWNER)).toEqual(lockA);
    expect(() => { beginSweepAttempt({ ...lockA, expectedHash: H2 }); }).toThrow(/may still be pending/);
    expect(() => { beginSweepAttempt({ ...lockB, expectedHash: H1 }); }).toThrow(/may still be pending/);
    expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([lockA, lockB]);
    // A third address is not blocked.
    beginSweepAttempt({ chainId: 84532, owner: '0x7777777777777777777777777777777777777777', nonce: 0, expectedHash: H1, status: 'unknown-after-handoff' });
  });

  it('a journal that is not an array, not JSON or over the size cap has nothing to salvage and is removed whole', () => {
    for (const raw of ['{not json', '{"a":1}', `["${'x'.repeat(40_000)}"]`]) {
      resetSweepAttemptsForTests();
      window.localStorage.setItem(SWEEP_JOURNAL_KEY, raw);
      expect(isSweepJournalBroken()).toBe(true);
      expect(discardSweepJournalAfterReview()).toEqual({ kept: 0 });
      expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
    }
  });

  it('two different locks for one address keep one, never both and never neither', () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lockA, { ...lockA, expectedHash: H2 }]));
    expect(discardSweepJournalAfterReview()).toEqual({ kept: 1 });
    expect(getSweepAttempt(84532, OWNER)?.status).toBe('unknown-after-handoff');
    expect(() => { beginSweepAttempt({ ...lockA, expectedHash: H2 }); }).toThrow(/may still be pending/);
  });

  it('a resolved duplicate never displaces an unresolved lock for the same address', () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([{ ...lockA, status: 'included' }, lockA]));
    expect(discardSweepJournalAfterReview()).toEqual({ kept: 1 });
    expect(getSweepAttempt(84532, OWNER)?.status).toBe('unknown-after-handoff');
  });

  it('a failed write is not an unreadable journal: the saved locks stay, and re-reading re-arms signing without discarding anything', () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([lockA, lockB]));
    expect(getSweepAttempt(84532, OWNER)).toEqual(lockA);
    const proto = Object.getPrototypeOf(window.localStorage) as Storage;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'setItem')!;
    proto.setItem = function (): void { throw new DOMException('quota', 'QuotaExceededError'); };
    try {
      expect(() => { beginSweepAttempt({ chainId: 84532, owner: '0x7777777777777777777777777777777777777777', nonce: 0, expectedHash: H1, status: 'unknown-after-handoff' }); }).toThrow(/unavailable or invalid/);
    } finally {
      Object.defineProperty(proto, 'setItem', descriptor);
    }
    expect(isSweepJournalBroken()).toBe(true);
    expect(getSweepJournalProblem()).toBe('write-failed');
    expect(retrySweepJournalRead()).toBe(true);
    expect(isSweepJournalBroken()).toBe(false);
    expect(getSweepAttempt(84532, OWNER)).toEqual(lockA);
    expect(getSweepAttempt(84532, OWNER_B)).toEqual(lockB);
  });

  it('re-reading while the journal is still unreadable keeps signing disarmed and names the unreadable cause', () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    expect(retrySweepJournalRead()).toBe(false);
    expect(isSweepJournalBroken()).toBe(true);
    expect(getSweepJournalProblem()).toBe('unreadable');
  });
});
