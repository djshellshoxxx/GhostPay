// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import keys from '../../../../test-vectors/seller-keystore-v1.json';
import en from '../../locales/en.json';
import * as journalStorage from './attemptJournalStorage';
import { updateSweepSnapshot } from './attemptJournalStorage';
import { compareBackupFiles, createFailureMessage, createSavedInventory, readSweepJournalState, type PaymentJournalProbe } from './backupInventory';
import type { SweepLock } from './sweep';
import { SWEEP_JOURNAL_KEY } from './sweepAttemptJournal';
import { exportSweepBackup, SWEEP_BACKUP_FILENAME } from './sweepJournalBackup';
import { memoryIndexedDb } from '../test/memoryIndexedDb';

// Synthetic fixtures only: the TEST-ONLY keystore vector, no real addresses or funds.
const passphrase = 'cobalt lantern cedar harbor';
const signal = new AbortController().signal;
const seller = new File([keys.files.valid.text], 'ghostpay-keystore.json');
const pending: SweepLock = { chainId: 84532, owner: `0x${'1'.repeat(40)}`, nonce: 3, expectedHash: `0x${'a'.repeat(64)}`, status: 'submitted' };
const clear: PaymentJournalProbe = () => Promise.resolve({ readable: true, unresolved: false });
const unresolved: PaymentJournalProbe = () => Promise.resolve({ readable: true, unresolved: true });
const unreadable: PaymentJournalProbe = () => Promise.resolve({ readable: false, unresolved: false });
const counts = { matched: 1, missing: 0, tampered: 0, extra: 0 };
const sweepFile = async (): Promise<File> => new File(
  [await exportSweepBackup(passphrase, { seller: 'ab'.repeat(32), chainId: 84532 }, () => Promise.resolve([pending]))], SWEEP_BACKUP_FILENAME);
const failure = async (action: Promise<unknown>): Promise<unknown> => {
  try { await action; } catch (error) { return createFailureMessage(error); }
  return undefined;
};

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); vi.stubGlobal('indexedDB', memoryIndexedDb()); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('pending sweep records and the backup inventory', () => {
  it('reads pending sweeps from the database snapshot, the mirror and the legacy copy without repairing any', async () => {
    await expect(readSweepJournalState()).resolves.toEqual({ readable: true, unresolved: false });
    await updateSweepSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([pending]) }));
    expect(localStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
    await expect(readSweepJournalState()).resolves.toEqual({ readable: true, unresolved: true });
    await updateSweepSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([{ ...pending, status: 'included' }]) }));
    await expect(readSweepJournalState()).resolves.toEqual({ readable: true, unresolved: false });
    sessionStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([pending]));
    await expect(readSweepJournalState()).resolves.toEqual({ readable: true, unresolved: true });
    localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    await expect(readSweepJournalState()).resolves.toEqual({ readable: false, unresolved: false });
    expect(localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe('{not json');
    expect(sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toBe(JSON.stringify([pending]));
  });

  it('catches a sweep lock committed between the mirror read and the second IndexedDB read', async () => {
    const readSpy = vi.spyOn(journalStorage, 'readJournalCopies')
      .mockResolvedValueOnce({ snapshot: undefined, dismissed: undefined })
      .mockResolvedValueOnce({ snapshot: JSON.stringify([pending]), dismissed: undefined });
    await expect(readSweepJournalState()).resolves.toEqual({ readable: true, unresolved: true });
    expect(readSpy).toHaveBeenCalledTimes(2);
  });

  it('names missing-sweep-journal or an unreadable sweep journal in the check, and passes with the sweep file', async () => {
    const sweep = await sweepFile();
    const keyOnly = new File([await createSavedInventory([seller], 'standard', passphrase, signal, clear, clear)], 'ghostpay-backup-inventory.json');
    const withSweep = new File([await createSavedInventory([seller, sweep], 'standard', passphrase, signal, clear, clear)], 'ghostpay-backup-inventory.json');
    await expect(compareBackupFiles(keyOnly, [seller], passphrase, signal, clear, clear)).resolves.toEqual({ ok: true, status: 'complete', blockers: [], counts });
    await expect(compareBackupFiles(keyOnly, [seller], passphrase, signal, clear, unresolved)).resolves.toEqual({
      ok: false, status: 'incomplete', blockers: ['missing-sweep-journal'], counts,
    });
    await expect(compareBackupFiles(withSweep, [seller, sweep], passphrase, signal, clear, unresolved)).resolves.toEqual({
      ok: true, status: 'complete', blockers: [], counts: { ...counts, matched: 2 },
    });
    await expect(compareBackupFiles(withSweep, [seller, sweep], passphrase, signal, clear, unreadable)).resolves.toEqual({
      ok: false, status: 'incomplete', blockers: ['sweep-journal-unreadable'], counts: { ...counts, matched: 2 },
    });
    // The default probe sees a lock held only in the database snapshot.
    await updateSweepSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([pending]) }));
    await expect(compareBackupFiles(keyOnly, [seller], passphrase, signal, clear)).resolves.toMatchObject({ blockers: ['missing-sweep-journal'] });
  }, 120_000);

  it('refuses a temporary-session inventory while sweeps are pending or unreadable, unless a sweep file is selected', async () => {
    expect(await failure(createSavedInventory([seller], 'tor-ephemeral', passphrase, signal, clear, clear))).toBeUndefined();
    for (const probe of [unresolved, unreadable]) {
      expect(await failure(createSavedInventory([seller], 'tor-ephemeral', passphrase, signal, clear, probe))).toEqual({ key: 'backupInventory.sweepJournalRequired' });
    }
    expect(await failure(createSavedInventory([seller, await sweepFile()], 'tor-ephemeral', passphrase, signal, clear, unresolved))).toBeUndefined();
    expect(await failure(createSavedInventory([seller], 'standard', passphrase, signal, clear, unresolved))).toBeUndefined();
    await updateSweepSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([pending]) }));
    expect(await failure(createSavedInventory([seller], 'tor-ephemeral', passphrase, signal, clear))).toEqual({ key: 'backupInventory.sweepJournalRequired' });
  }, 120_000);

  it('lists sweep records among the supported inventory files', () => {
    expect(en.messages['backupInventory.formats']).toContain('sweep records');
  });
});
