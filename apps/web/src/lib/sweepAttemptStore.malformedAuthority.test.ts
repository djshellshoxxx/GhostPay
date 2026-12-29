// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SweepLock } from './sweep';
import { SWEEP_JOURNAL_KEY } from './sweepAttemptJournal';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import {
  beginSweepAttempt, discardSweepJournalAfterReview, getSweepAttempt, isSweepJournalBroken, recordSweepAttempt,
  refreshSweepAttemptsForTests, resetSweepAttemptsForTests,
} from '../state';

/**
 * WF-2: discard() after review must never turn an unresolved lock this tab still holds into a free slot. The guard that
 * keeps it already covered a missing authority row (`undefined`); every other authority state that is not a valid parsed
 * journal (a non-string row, a stored null, an unparsable or schema-invalid string, the tombstone) is the same unknown.
 */

const OWNER = '0x5555555555555555555555555555555555555555';
const H1 = `0x${'a1'.repeat(32)}` as const;
const H2 = `0x${'b2'.repeat(32)}` as const;
const lock: SweepLock = { chainId: 84532, owner: OWNER, nonce: 7, expectedHash: H1, status: 'unknown-after-handoff' };
const other: SweepLock = { ...lock, nonce: 8, expectedHash: H2 };
const storageEvent = (key: string | null): void => { window.dispatchEvent(new StorageEvent('storage', { key })); };

/** Every authority value that is not a valid parsed journal, keyed by what it models. */
const MALFORMED: ReadonlyArray<readonly [string, unknown]> = [
  ['a number', 42],
  ['a stored null', null],
  ['a boolean', true],
  ['an object', { not: 'a string' }],
  ['unparsable text', '{not json'],
  ['the tombstone', '"unavailable"'],
  ['a JSON object, not an array', '{"a":1}'],
  ['an array with a record the codec refuses', JSON.stringify([{ chainId: 'bad' }])],
];

/** Replaces the IndexedDB authority with a fresh database whose sweep row is exactly `value` (any structured-clone type). */
async function replaceAuthorityRow(value: unknown): Promise<void> {
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('ghostpay-wallet-attempt-journal');
    request.onupgradeneeded = () => { request.result.createObjectStore('journal'); };
    request.onsuccess = () => { resolve(request.result); };
    request.onerror = () => { reject(new Error('seed open failed')); };
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('journal', 'readwrite');
    tx.objectStore('journal').put(value, 'sweep-attempts');
    tx.oncomplete = () => { resolve(); };
    tx.onabort = () => { reject(new Error('seed write failed')); };
  });
  db.close();
}

/** The sweep row exactly as stored (`undefined` when the key is absent). A raw read: the module's readers treat it as data. */
async function readAuthorityRow(): Promise<unknown> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('ghostpay-wallet-attempt-journal');
    request.onsuccess = () => { resolve(request.result); };
    request.onerror = () => { reject(new Error('read open failed')); };
  });
  const row = await new Promise<unknown>((resolve, reject) => {
    const tx = db.transaction('journal', 'readonly');
    const request = tx.objectStore('journal').get('sweep-attempts');
    tx.oncomplete = () => { resolve(request.result); };
    tx.onabort = () => { reject(new Error('read failed')); };
  });
  db.close();
  return row;
}

beforeEach(async () => {
  await refreshSweepAttemptsForTests(true);
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetSweepAttemptsForTests();
  await refreshSweepAttemptsForTests();
});

describe('sweepAttemptStore.discard() with a malformed authority row (WF-2)', () => {
  describe.each(MALFORMED)('authority is %s', (_label, row) => {
    it('keeps the unresolved lock this tab holds when the mirror is corrupt', async () => {
      await beginSweepAttempt(lock);
      await replaceAuthorityRow(row);
      window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
      storageEvent(SWEEP_JOURNAL_KEY);
      expect(isSweepJournalBroken()).toBe(true);
      expect(getSweepAttempt(84532, OWNER)).toEqual(lock);

      expect(await discardSweepJournalAfterReview()).toEqual({ kept: 1 });
      expect(isSweepJournalBroken()).toBe(false);
      expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
      expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([lock]);
      // The repaired authority holds the lock too, so a lost mirror cannot free the slot later.
      expect(JSON.parse(String(await readAuthorityRow()))).toEqual([lock]);
      await expect(beginSweepAttempt(other)).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } });
      expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
    });

    it('keeps the unresolved lock this tab holds when the mirror is gone and the refresh found the authority unreadable', async () => {
      await beginSweepAttempt(lock);
      await replaceAuthorityRow(row);
      window.localStorage.removeItem(SWEEP_JOURNAL_KEY);
      await refreshSweepAttemptsForTests();
      expect(isSweepJournalBroken()).toBe(true);
      expect(getSweepAttempt(84532, OWNER)).toEqual(lock);

      expect(await discardSweepJournalAfterReview()).toEqual({ kept: 1 });
      expect(isSweepJournalBroken()).toBe(false);
      expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
      expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([lock]);
      await expect(beginSweepAttempt(other)).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } });
    });

    it('still clears when this tab only holds resolved locks: nothing is held back', async () => {
      await beginSweepAttempt(lock);
      await recordSweepAttempt({ ...lock, status: 'expired' });
      await replaceAuthorityRow(row);
      window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
      storageEvent(SWEEP_JOURNAL_KEY);
      expect(isSweepJournalBroken()).toBe(true);

      expect(await discardSweepJournalAfterReview()).toEqual({ kept: 0 });
      expect(isSweepJournalBroken()).toBe(false);
      expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
      await beginSweepAttempt(other);
      expect(getSweepAttempt(84532, OWNER)).toEqual(other);
    });

    it('aborts without touching the mirror or the authority when the mirror conflicts with the unresolved lock this tab holds', async () => {
      await beginSweepAttempt(lock);
      await replaceAuthorityRow(row);
      const conflicting = JSON.stringify([other]);
      window.localStorage.setItem(SWEEP_JOURNAL_KEY, conflicting);
      storageEvent(SWEEP_JOURNAL_KEY);
      await refreshSweepAttemptsForTests();
      expect(isSweepJournalBroken()).toBe(true);

      expect(await discardSweepJournalAfterReview()).toBeUndefined();
      expect(isSweepJournalBroken()).toBe(true);
      expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe(conflicting);
      expect(await readAuthorityRow()).toEqual(row);
      expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
      await expect(beginSweepAttempt({ ...lock, nonce: 9, expectedHash: H2 })).rejects.toThrow();
    });
  });

  it('control: a valid authority that another tab resolved is respected, not overridden by this tab\'s older unresolved copy', async () => {
    await beginSweepAttempt(lock);
    await replaceAuthorityRow(JSON.stringify([{ ...lock, status: 'expired' }]));
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    storageEvent(SWEEP_JOURNAL_KEY);
    expect(isSweepJournalBroken()).toBe(true);

    expect(await discardSweepJournalAfterReview()).toEqual({ kept: 1 });
    expect(isSweepJournalBroken()).toBe(false);
    expect(getSweepAttempt(84532, OWNER)?.status).toBe('expired');
    await beginSweepAttempt(other);
    expect(getSweepAttempt(84532, OWNER)).toEqual(other);
  });

  it('control: a missing authority row (the WP-PS-B case) still keeps the unresolved lock', async () => {
    await beginSweepAttempt(lock);
    vi.stubGlobal('indexedDB', memoryIndexedDb());
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    storageEvent(SWEEP_JOURNAL_KEY);
    expect(await discardSweepJournalAfterReview()).toEqual({ kept: 1 });
    expect(getSweepAttempt(84532, OWNER)).toEqual(lock);
    await expect(beginSweepAttempt(other)).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } });
  });
});
