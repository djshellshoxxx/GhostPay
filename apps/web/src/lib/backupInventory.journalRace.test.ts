// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import keys from '../../../../test-vectors/seller-keystore-v1.json';
import { updateJournalSnapshot } from './attemptJournalStorage';
import { createFailureMessage, createSavedInventory, readPaymentJournalState } from './backupInventory';
import { ATTEMPT_JOURNAL_KEY } from './duplicateAttemptJournal';

// Change one copy while an IndexedDB read is pending. No real timing or concurrent tabs are required.
const reads = vi.hoisted(() => ({
  calls: 0, duringFirst: undefined as (() => void) | undefined, second: undefined as (() => Promise<unknown>) | undefined,
}));
vi.mock('./attemptJournalStorage', async (importOriginal) => {
  const original = await importOriginal<typeof import('./attemptJournalStorage')>();
  return {
    ...original,
    readJournalCopies: async () => {
      reads.calls += 1;
      if (reads.calls === 1) reads.duringFirst?.();
      return reads.calls === 2 && reads.second !== undefined ? reads.second() : original.readJournalCopies();
    },
  };
});

beforeEach(() => {
  reads.calls = 0;
  reads.duringFirst = undefined;
  reads.second = undefined;
  localStorage.clear();
  sessionStorage.clear();
});

describe('payment journal state when the snapshot changes between the completeness check and the payment read', () => {
  const unreadable = { readable: false, unresolved: false };
  const payment = {
    id: '00000000-0000-4000-8000-000000000001', key: `0x${'1'.repeat(64)}`, chainId: 84532,
    account: `0x${'2'.repeat(40)}`, kind: 'payment', createdAt: 1_700_000_000_000, status: 'unknown',
  };
  const approval = { ...payment, id: '00000000-0000-4000-8000-000000000002', key: `0x${'3'.repeat(64)}`, kind: 'approval' };

  it('reads the snapshot a second time, and passes when that read agrees', async () => {
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: false });
    expect(reads.calls).toBe(2);
  });

  it('fails closed when the second read fails or returns anything that is not a journal list', async () => {
    const outcomes: Array<() => Promise<unknown>> = [
      () => Promise.reject(new Error('database went away')),
      () => Promise.resolve({ snapshot: null, dismissed: undefined }),
      () => Promise.resolve({ snapshot: 5, dismissed: undefined }),
      () => Promise.resolve({ snapshot: 'not json', dismissed: undefined }),
      () => Promise.resolve({ snapshot: '{"kind":"payment"}', dismissed: undefined }),
      () => Promise.resolve({ snapshot: '[1]', dismissed: undefined }),
      () => Promise.resolve({ snapshot: '[null]', dismissed: undefined }),
      () => Promise.resolve({ snapshot: '[{}]', dismissed: undefined }),
      () => Promise.resolve({ snapshot: '[[]]', dismissed: undefined }),
      () => Promise.resolve({ snapshot: '[{"kind":"approval"}]', dismissed: undefined }),
      () => Promise.resolve({ snapshot: '[{"kind":"payment"}]', dismissed: undefined }),
    ];
    for (const outcome of outcomes) {
      reads.calls = 0;
      reads.second = outcome;
      await expect(readPaymentJournalState()).resolves.toEqual(unreadable);
    }
  });

  it('counts a payment that appears in the second read', async () => {
    reads.second = () => Promise.resolve({ snapshot: JSON.stringify([payment]), dismissed: undefined });
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: true });
  });

  it('refuses to certify a journal whose dismissed copy becomes unreadable', async () => {
    reads.second = () => Promise.resolve({ snapshot: '[]', dismissed: 'invalid' });
    await expect(readPaymentJournalState()).resolves.toEqual(unreadable);
  });

  it('keeps a payment that is visible only between database reads', async () => {
    reads.duringFirst = () => localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([payment]));
    reads.second = () => {
      localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
      return Promise.resolve({ snapshot: '[]', dismissed: undefined });
    };
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: true });
  });

  it.each([undefined, '[]'])('cannot certify a populated journal that disappears on reread (%s)', async (snapshot) => {
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([payment]) }));
    reads.second = () => Promise.resolve({ snapshot, dismissed: undefined });
    await expect(readPaymentJournalState()).resolves.toEqual(unreadable);
    expect(reads.calls).toBe(2);
  });

  it('refuses an incomplete temporary backup when an approval replaces a payment without changing the count', async () => {
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([payment]) }));
    reads.second = () => Promise.resolve({ snapshot: JSON.stringify([approval]), dismissed: undefined });
    const seller = new File([keys.files.valid.text], 'ghostpay-keystore.json');
    const result = await createSavedInventory([seller], 'tor-ephemeral', 'cobalt lantern cedar harbor', new AbortController().signal)
      .then(() => 'sealed', (error: unknown) => createFailureMessage(error).key);
    expect(result).toBe('backupInventory.journalRequired');
    expect(reads.calls).toBe(2);
  });

  it.each(['localStorage', 'sessionStorage'] as const)('refuses to certify a payment that disappears from %s', async (store) => {
    window[store].setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([payment]));
    reads.duringFirst = () => window[store].removeItem(ATTEMPT_JOURNAL_KEY);
    await expect(readPaymentJournalState()).resolves.toEqual(unreadable);
  });

  it.each(['localStorage', 'sessionStorage'] as const)('sees a new payment in %s while the database reread is pending', async (store) => {
    reads.second = () => {
      window[store].setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([payment]));
      return Promise.resolve({ snapshot: '[]', dismissed: undefined });
    };
    await expect(readPaymentJournalState()).resolves.toEqual({ readable: true, unresolved: true });
  });
});
