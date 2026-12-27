// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { updateJournalSnapshot } from './attemptJournalStorage';
import { readPaymentJournalState } from './backupInventory';

// The diagnostic reads the database first. These tests change only the second read, the one that looks for payments,
// to prove a snapshot that turns unreadable between the two reads is never reported as clear.
const reads = vi.hoisted(() => ({ calls: 0, second: undefined as (() => Promise<unknown>) | undefined }));
vi.mock('./attemptJournalStorage', async (importOriginal) => {
  const original = await importOriginal<typeof import('./attemptJournalStorage')>();
  return {
    ...original,
    readJournalCopies: async () => {
      reads.calls += 1;
      return reads.calls === 2 && reads.second !== undefined ? reads.second() : original.readJournalCopies();
    },
  };
});

beforeEach(() => { reads.calls = 0; reads.second = undefined; localStorage.clear(); sessionStorage.clear(); });

describe('payment journal state when the snapshot changes between the completeness check and the payment read', () => {
  const unreadable = { readable: false, unresolved: false };
  const payment = {
    id: '00000000-0000-4000-8000-000000000001', key: `0x${'1'.repeat(64)}`, chainId: 84532,
    account: `0x${'2'.repeat(40)}`, kind: 'payment', createdAt: 1_700_000_000_000, status: 'unknown',
  };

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

  it.each([undefined, '[]'])('cannot certify a populated journal that disappears on reread (%s)', async (snapshot) => {
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([payment]) }));
    reads.second = () => Promise.resolve({ snapshot, dismissed: undefined });
    await expect(readPaymentJournalState()).resolves.toEqual(unreadable);
    expect(reads.calls).toBe(2);
  });
});
