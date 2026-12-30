// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestLocks } from '../test/locks';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import { readJournalCopies } from './attemptJournalStorage';
import {
  addReplacement, ATTEMPT_JOURNAL_KEY, beginAttempt, clearAttemptLocked, compareAttemptBackup, finishAttempt, mergeAttemptBackup,
  readAttempts, withAttemptJournal, type WalletAttempt,
} from './duplicateAttemptJournal';

const account = `0x${'1'.repeat(40)}`;
const chainId = 84532;
const hash = (digit: string): string => `0x${digit.repeat(64)}`;
const input = (n: number, extra: object = {}) => ({
  key: `0x${n.toString(16).padStart(64, '0')}`, account, chainId, kind: 'payment' as const, ...extra,
});
const begin = (n: number, extra?: object): Promise<WalletAttempt> => withAttemptJournal((store) => beginAttempt(input(n, extra), store));
const all = (): Promise<readonly WalletAttempt[]> => withAttemptJournal(readAttempts);
const stored = async (): Promise<unknown> => ({
  mirror: localStorage.getItem(ATTEMPT_JOURNAL_KEY), legacy: sessionStorage.getItem(ATTEMPT_JOURNAL_KEY), database: await readJournalCopies(),
});
const file = (active: readonly WalletAttempt[], dismissed: readonly WalletAttempt[] = []) => ({ active, dismissed });

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); installTestLocks(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('comparing a wallet-attempt backup with this browser', () => {
  it('counts new, updated, same and conflicting records without writing to any copy', async () => {
    const same = await begin(1);
    const cleared = await begin(2);
    const waiting = await begin(3);
    const paid = await begin(4);
    await withAttemptJournal((store) => { finishAttempt(paid, hash('a'), store); });
    await clearAttemptLocked(cleared.id, true);
    const before = await stored();

    const result = await compareAttemptBackup(file([
      same,
      { ...waiting, status: 'submitted', hash: hash('b') },
      { ...paid, status: 'submitted', hash: hash('c') },
      { ...same, id: crypto.randomUUID(), key: input(5).key },
    ], [cleared]));

    expect(result).toEqual({ records: 5, added: 1, updated: 1, same: 2, conflicts: 1, notInFile: 0 });
    expect(await stored()).toEqual(before);
  });

  it('counts records the file lacks or holds with less evidence, only for the accounts and networks in the file', async () => {
    const paid = await begin(1);
    await begin(2);
    await begin(3, { account: `0x${'2'.repeat(40)}` });
    await begin(4, { chainId: 11155111 });
    await withAttemptJournal((store) => { finishAttempt(paid, hash('a'), store); });

    expect(await compareAttemptBackup(file([paid]))).toEqual({ records: 1, added: 0, updated: 0, same: 1, conflicts: 0, notInFile: 2 });
  });

  it('refuses the comparison when a copy in this browser cannot be read, and leaves it as it was', async () => {
    const record = await begin(1);
    localStorage.setItem(ATTEMPT_JOURNAL_KEY, '{');
    const before = await stored();
    await expect(compareAttemptBackup(file([record]))).rejects.toMatchObject({
      translation: { key: 'error.duplicateAttemptJournal.theWalletAttemptJournalIsUnavailableOrInvalidNoNew' },
    });
    expect(await stored()).toEqual(before);
  });
});

describe('merging a backup after it was checked', () => {
  it('merges into the records as they are at that moment and keeps what was recorded since the check', async () => {
    const known = await begin(1);
    const restored = { ...known, id: crypto.randomUUID(), key: input(2).key };
    const backup = file([known, restored]);
    expect(await compareAttemptBackup(backup)).toMatchObject({ added: 1, same: 1, conflicts: 0, notInFile: 0 });

    await withAttemptJournal((store) => { finishAttempt(known, hash('a'), store); });
    await withAttemptJournal((store) => addReplacement(known.id, hash('a'), 7, hash('b'), store));
    const later = await begin(3);
    await mergeAttemptBackup(backup);

    const records = new Map((await all()).map((a) => [a.id, a]));
    expect(records.size).toBe(3);
    expect(records.get(known.id)).toMatchObject({ status: 'submitted', hash: hash('a'), nonce: 7, replacements: [hash('b')] });
    expect(records.get(restored.id)).toEqual(restored);
    expect(records.get(later.id)).toEqual(later);
  });

  it('refuses when a conflict appeared after the check, and changes nothing', async () => {
    const paid = await begin(1);
    const backup = file([{ ...paid, status: 'submitted', hash: hash('b') }, { ...paid, id: crypto.randomUUID(), key: input(2).key }]);
    expect(await compareAttemptBackup(backup)).toMatchObject({ added: 1, updated: 1, conflicts: 0 });
    await withAttemptJournal((store) => { finishAttempt(paid, hash('a'), store); });
    const before = await all();
    await expect(mergeAttemptBackup(backup)).rejects.toMatchObject({ name: 'UserFacingError' });
    expect(await all()).toEqual(before);
  });
});

it('compares with a fresh profile without creating a journal in it', async () => {
  const record = await begin(1);
  localStorage.clear();
  const indexed = memoryIndexedDb();
  vi.stubGlobal('indexedDB', indexed);
  expect(await compareAttemptBackup(file([record]))).toEqual({ records: 1, added: 1, updated: 0, same: 0, conflicts: 0, notInFile: 0 });
  expect(await stored()).toEqual({ mirror: null, legacy: null, database: { snapshot: undefined, dismissed: undefined } });
});
