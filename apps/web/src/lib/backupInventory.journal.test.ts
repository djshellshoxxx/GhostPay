// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import keys from '../../../../test-vectors/seller-keystore-v1.json';
import { sealJournal } from './attemptJournalPortable';
import { compareBackupFiles, createFailureMessage, createSavedInventory, readPaymentJournalState } from './backupInventory';
import { enablePaymentGuards, updateJournalSnapshot } from './attemptJournalStorage';
import { ATTEMPT_JOURNAL_KEY, type WalletAttempt } from './duplicateAttemptJournal';

const account = `0x${'1'.repeat(40)}`;
const record = (n: number, kind: WalletAttempt['kind'] = 'payment'): WalletAttempt => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  key: `0x${n.toString(16).padStart(64, '0')}`, chainId: 84532, account, kind,
  createdAt: 1_700_000_000_000, status: 'submitted', hash: `0x${'b'.repeat(64)}`,
});

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('payment journal state used by the backup inventory', () => {
  it('reads an empty journal as readable with nothing unresolved', async () => {
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: false });
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, '[]');
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: false });
  });

  it('counts an active payment attempt as unresolved but not other transaction kinds', async () => {
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([record(1, 'approval'), record(2, 'registry')]));
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: false });
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([record(1, 'approval'), record(3)]));
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: true });
  });

  it('counts a payment held only in the committed database snapshot, with the mirror absent or empty', async () => {
    // The database snapshot is the authoritative copy: a missing or empty mirror proves nothing.
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([record(4)]) }));
    expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: true });
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, '[]');
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: true });
    // The mirror agreeing with the snapshot changes nothing.
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([record(4)]));
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: true });
  });

  it('does not count snapshot records of other kinds, and counts a payment among them', async () => {
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, '[]');
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([record(5, 'approval'), record(6, 'registry')]) }));
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: false });
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([record(5, 'approval'), record(7)]) }));
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: true });
  });

  it('counts a payment held only in the legacy tab copy', async () => {
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, '[]');
    sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([record(8)]));
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: true });
  });

  it('does not count a dismissed payment, which the journal itself no longer treats as active', async () => {
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, '[]');
    await enablePaymentGuards();
    await updateJournalSnapshot(() => ({
      result: undefined, snapshot: '[]', dismissed: JSON.stringify([record(9)]),
    }));
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: false });
  });

  it('reports the journal unreadable, never clear, when any copy cannot be read', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem');
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, '[{"account":');
    setItem.mockClear();
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: false, unresolved: false });
    // A corrupt database copy hides behind an empty mirror.
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, '[]');
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[{"id":' }));
    setItem.mockClear();
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: false, unresolved: false });
    // The check itself writes nothing.
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
    expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe('[]');
  });

  it('reports the journal unreadable when the database is unavailable', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: false, unresolved: false });
  });

  it('reports the journal unreadable when browser storage is blocked', async () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('blocked'); });
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: false, unresolved: false });
  });
});

describe('the default journal probe reaches the inventory check and the temporary-session sealing refusal', () => {
  const passphrase = 'cobalt lantern cedar harbor';
  const signal = new AbortController().signal;
  const seller = new File([keys.files.valid.text], 'ghostpay-keystore.json');
  const failure = async (action: Promise<unknown>): Promise<unknown> => {
    try { await action; } catch (error) { return createFailureMessage(error); }
    return undefined;
  };

  it('blocks both over a payment held only in the database snapshot, and passes both once nothing is unresolved', async () => {
    const inventory = new File([await createSavedInventory([seller], 'standard', passphrase, signal)], 'ghostpay-backup-inventory.json');
    const journal = new File([await sealJournal(passphrase, () => Promise.resolve('[[],[]]'))], 'ghostpay-wallet-attempts.txt');
    const counts = { matched: 1, missing: 0, tampered: 0, extra: 0 };
    // Nothing unresolved: the check passes and a temporary-session inventory seals without a journal file.
    await expect(compareBackupFiles(inventory, [seller], passphrase, signal)).resolves.toEqual({ ok: true, status: 'complete', blockers: [], counts });
    expect(await failure(createSavedInventory([seller], 'tor-ephemeral', passphrase, signal))).toBeUndefined();
    // The mirror stays absent: only the committed snapshot knows about the payment.
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([record(10)]) }));
    expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
    await expect(compareBackupFiles(inventory, [seller], passphrase, signal)).resolves.toEqual({
      ok: false, status: 'incomplete', blockers: ['missing-payment-journal'], counts,
    });
    expect(await failure(createSavedInventory([seller], 'tor-ephemeral', passphrase, signal))).toEqual({ key: 'backupInventory.journalRequired' });
    // An empty mirror changes nothing, and a saved journal file lifts the sealing refusal.
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, '[]');
    expect(await failure(createSavedInventory([seller], 'tor-ephemeral', passphrase, signal))).toEqual({ key: 'backupInventory.journalRequired' });
    expect(await failure(createSavedInventory([seller, journal], 'tor-ephemeral', passphrase, signal))).toBeUndefined();
  }, 120_000);
});
