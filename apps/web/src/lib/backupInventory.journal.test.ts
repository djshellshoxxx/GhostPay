// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPaymentJournalState } from './backupInventory';
import { updateJournalSnapshot } from './attemptJournalStorage';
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
