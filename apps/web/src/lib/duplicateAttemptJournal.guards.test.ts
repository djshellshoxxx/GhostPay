// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readJournalCopies, updateJournalSnapshot, enablePaymentGuards } from './attemptJournalStorage';
import { sealJournal } from './attemptJournalPortable';
import {
  beginAttempt,
  clearAttemptLocked,
  DUPLICATE_ATTEMPT_MESSAGE,
  exportAttemptJournal,
  finishAttempt,
  finishReturnedAttempt,
  importAttemptJournal,
  MAX_DISMISSED_PAYMENTS,
  readAttempts,
  withAttemptJournal,
  type WalletAttempt,
} from './duplicateAttemptJournal';
import { memoryIndexedDb } from '../test/memoryIndexedDb';

const CHAIN = 84532;
const ACCOUNT = '0x5555555555555555555555555555555555555555';
const PASS = 'violet comet maple lantern';
const hexOf = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, '0')}`;
const keyOf = (n: number): `0x${string}` => hexOf(n + 0x100000);
const record = (n: number, over: Partial<WalletAttempt> = {}): WalletAttempt => ({
  id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`,
  key: keyOf(n), chainId: CHAIN, account: ACCOUNT, kind: 'payment',
  createdAt: 1_700_000_000_000 + n, status: 'submitted', hash: hexOf(n + 1), ...over,
});
const records = (count: number, from = 0): WalletAttempt[] => Array.from({ length: count }, (_, i) => record(from + i));
/** One record of every optional shape the original full-record row could hold. */
const shapes = (): WalletAttempt[] => [
  { id: record(9000).id, key: keyOf(9000), chainId: CHAIN, account: ACCOUNT, kind: 'payment', createdAt: 1, status: 'unknown' },
  record(9001),
  record(9002, { txDigest: hexOf(7) }),
  record(9003, { nonce: 0 }),
  record(9004, { txDigest: hexOf(8), nonce: 7, replacements: [hexOf(55), hexOf(56)] }),
  { id: record(9005).id, key: keyOf(9005), chainId: 11155111, account: ACCOUNT, kind: 'payment', createdAt: 2, status: 'unknown', txDigest: hexOf(9) },
];

const storedGuards = async (): Promise<string> => (await readJournalCopies()).dismissed as string;
/** Writes the dismissed row directly, as an earlier session would have left it. */
async function seedGuards(dismissed: string): Promise<void> {
  await enablePaymentGuards();
  await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]', dismissed }));
}
const begin = (key: string): Promise<WalletAttempt> =>
  withAttemptJournal((store) => beginAttempt({ key, account: ACCOUNT, chainId: CHAIN, kind: 'payment' }, store));
const expectDuplicate = async (key: string): Promise<void> => {
  await expect(begin(key)).rejects.toMatchObject({ translation: { key: DUPLICATE_ATTEMPT_MESSAGE } });
};
const all = (): Promise<readonly WalletAttempt[]> => withAttemptJournal(readAttempts);
const freshProfile = (): void => { localStorage.clear(); vi.stubGlobal('indexedDB', memoryIndexedDb()); };
const LIMIT = { translation: { key: 'error.duplicateAttemptJournal.dismissedPaymentsFull' } };

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

describe('dismissed payment guards', () => {
  it('keeps clearing and admitting past 256 cleared payments, and still refuses every cleared one', async () => {
    const cleared: WalletAttempt[] = [];
    for (let i = 0; i < 258; i++) {
      const attempt = await begin(keyOf(i));
      await clearAttemptLocked(attempt.id, true);
      cleared.push(attempt);
    }
    // Two tabs clearing at once: both guards must land.
    const pair = [await begin(keyOf(500)), await begin(keyOf(501))];
    await Promise.all(pair.map((a) => clearAttemptLocked(a.id, true)));
    for (const { key } of [cleared[0]!, cleared[127]!, cleared[128]!, cleared[257]!, ...pair]) await expectDuplicate(key);
    await expect(begin(keyOf(600))).resolves.toMatchObject({ status: 'unknown' });
    expect(await all()).toHaveLength(261);
    // A response that arrives after its payment was cleared still lands on that guard.
    const late = cleared.at(-1)!;
    await finishReturnedAttempt(late, hexOf(42));
    expect(await all()).toContainEqual({ ...late, status: 'submitted', hash: hexOf(42) });
    await expect(withAttemptJournal((store) => finishAttempt(late, hexOf(43), store))).rejects.toThrow();
  }, 120_000);

  it('migrates the original full-record row without losing a field', async () => {
    const rows = [...shapes(), ...records(122)];
    await seedGuards(JSON.stringify(rows));
    await begin(keyOf(700));
    const migrated = await storedGuards();
    // An older build accepts only an array of full records here, so it refuses this object and sends nothing.
    expect(Array.isArray(JSON.parse(migrated))).toBe(false);
    expect(JSON.parse(migrated)).toMatchObject({ version: 2 });
    expect(migrated.length).toBeLessThan(JSON.stringify(rows).length);
    const restored = await all();
    expect(restored).toHaveLength(rows.length + 1);
    for (const row of rows) expect(restored).toContainEqual(row);
    await expectDuplicate(keyOf(9000));
    await expectDuplicate(keyOf(121));
  });

  it.each([
    ['not JSON', '{'],
    ['an unknown version', '{"version":3,"guards":[]}'],
    ['an extra member', '{"version":2,"guards":[],"more":1}'],
    ['a short row', '{"version":2,"guards":[["x"]]}'],
    ['a trailing null', `{"version":2,"guards":[["${record(1).id}","${keyOf(1)}",1,"${ACCOUNT}",1,null]]}`],
    ['a bad field', `{"version":2,"guards":[["${record(1).id}","0x12",1,"${ACCOUNT}",1]]}`],
    ['a repeated id', `{"version":2,"guards":[["${record(1).id}","${keyOf(1)}",1,"${ACCOUNT}",1],["${record(1).id}","${keyOf(2)}",1,"${ACCOUNT}",1]]}`],
  ])('refuses new requests and leaves the row alone when it holds %s', async (_name, raw) => {
    await seedGuards(raw);
    await expect(begin(keyOf(1))).rejects.toMatchObject({
      translation: { key: 'error.duplicateAttemptJournal.theWalletAttemptJournalIsUnavailableOrInvalidNoNew' },
    });
    expect(await storedGuards()).toBe(raw);
  });

  it('round trips more than 128 guards through an encrypted backup into a fresh profile', async () => {
    const rows = [...shapes(), ...records(200)];
    // Build the large set the way the app does: restore an earlier row, then clear on top of it.
    await seedGuards(JSON.stringify(rows.slice(0, 128)));
    for (const row of rows.slice(128)) {
      await updateJournalSnapshot((snapshot, dismissed) => ({ result: undefined, snapshot: JSON.stringify([row]), dismissed: dismissed as string }));
      localStorage.clear();
      await clearAttemptLocked(row.id, true);
    }
    const backup = await exportAttemptJournal(PASS);
    freshProfile();
    await importAttemptJournal(backup, PASS);
    const restored = await all();
    expect(restored).toHaveLength(rows.length);
    for (const row of rows) expect(restored).toContainEqual(row);
    await expectDuplicate(keyOf(9004));
    await expectDuplicate(keyOf(199));
  }, 120_000);

  it('imports a backup written in the original format', async () => {
    const active = [record(800)];
    const dismissed = shapes();
    const backup = await sealJournal(PASS, () => Promise.resolve(JSON.stringify([active, dismissed])));
    await importAttemptJournal(backup, PASS);
    const restored = await all();
    for (const row of [...active, ...dismissed]) expect(restored).toContainEqual(row);
    for (const { key } of [...active, ...dismissed]) await expectDuplicate(key);
  }, 120_000);

  it('gives a clear error at the cap without evicting a guard or releasing the payment', async () => {
    const rows = records(MAX_DISMISSED_PAYMENTS).map((r) => [r.id, r.key, r.chainId, r.account, r.createdAt, null, r.hash]);
    const raw = JSON.stringify({ version: 2, guards: rows });
    await seedGuards(raw);
    const attempt = await begin(keyOf(20_000));
    await expect(clearAttemptLocked(attempt.id, true)).rejects.toMatchObject(LIMIT);
    expect(await storedGuards()).toBe(raw);
    expect(readAttempts()).toEqual([attempt]);
    await expectDuplicate(keyOf(0));
    await expectDuplicate(attempt.key);
    // A restore that would add one more guard refuses as a whole.
    const extra = await sealJournal(PASS, () => Promise.resolve(JSON.stringify([[record(30_000)], [record(30_001)]])));
    await expect(importAttemptJournal(extra, PASS)).rejects.toMatchObject(LIMIT);
    expect(await storedGuards()).toBe(raw);
    expect(readAttempts()).toEqual([attempt]);
    // The connected-wallet export of a full list still restores.
    const backup = await exportAttemptJournal(PASS);
    freshProfile();
    await importAttemptJournal(backup, PASS);
    await expectDuplicate(keyOf(MAX_DISMISSED_PAYMENTS - 1));
  }, 180_000);
});
