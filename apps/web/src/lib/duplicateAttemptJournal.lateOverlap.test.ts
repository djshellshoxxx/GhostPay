// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MOCK_ACCOUNT, MockWallet } from '../test/mockWallet';
import { encodeGuards } from './attemptJournalGuards';
import { readJournalCopies } from './attemptJournalStorage';
import {
  ATTEMPT_JOURNAL_KEY, beginAttempt, clearAttemptLocked, DUPLICATE_ATTEMPT_MESSAGE, finishReturnedAttempt,
  readAttempts, readReturnedAttempts, retryReturnedAttempts, withAttemptJournal, type WalletAttempt,
} from './duplicateAttemptJournal';
import { connectWallet, sendViaWallet, type TxRequest } from './wallet';

const hex = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, '0')}`;
const hash = hex(9999);
const payment = (n: number) => ({ kind: 'payment' as const, chainId: 84532, account: MOCK_ACCOUNT, key: hex(n) });
const submitted = (n: number): WalletAttempt => ({
  ...payment(n), id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`,
  createdAt: 1_700_000_000_000 + n, status: 'submitted', hash: hex(n + 2000),
});
const full = Array.from({ length: 128 }, (_, i) => submitted(i + 1));
const mirror = (records: readonly WalletAttempt[]): void => localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(records));

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(async () => {
  // A refusal deliberately leaves this tab holding the returned hash. Let the mirror catch up before retrying.
  localStorage.clear();
  await retryReturnedAttempts();
});

it('records the delayed wallet hash on its dismissed guard after another tab fills the last active slot', async () => {
  const wallet = new MockWallet();
  let release!: (value: string) => void;
  const response = new Promise<string>((resolve) => { release = resolve; });
  const send = vi.fn(() => response);
  const session = await connectWallet({
    id: 'fixture', name: 'Test', kind: 'injected',
    provider: { request: (args) => args.method === 'eth_sendTransaction' ? send() : wallet.request(args) },
  }, wallet.chainId);
  const tx: TxRequest = { to: `0x${'1'.repeat(40)}`, data: '0xabcd', value: 5n };
  const options = { kind: 'payment' as const, scope: hex(1001) };
  mirror(full.slice(0, 127));
  const sending = sendViaWallet(session, tx, undefined, options);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  const lagging = readAttempts();
  const pending = lagging.at(-1)!;
  await clearAttemptLocked(pending.id, true);
  await withAttemptJournal((store) => beginAttempt(payment(900), store));
  const before = await readJournalCopies();
  expect(readAttempts()).toHaveLength(128);
  // The sending tab still sees its pre-dismissal mirror when the wallet responds.
  mirror(lagging);
  release(hash);
  await expect(sending).resolves.toBe(hash);
  expect(await readJournalCopies()).toEqual({
    snapshot: before.snapshot, dismissed: encodeGuards([{ ...pending, status: 'submitted', hash }]),
  });
  expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(before.snapshot);
  expect(readReturnedAttempts()).toEqual([]);
  await expect(sendViaWallet(session, { ...tx, data: '0x1234' }, undefined, options)).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
  await expect(withAttemptJournal((store) => beginAttempt(pending, store))).rejects.toMatchObject({
    translation: { key: DUPLICATE_ATTEMPT_MESSAGE },
  });
});

async function dismiss(): Promise<WalletAttempt> {
  const pending = await withAttemptJournal((store) => beginAttempt({ ...payment(900), txDigest: hex(901) }, store));
  mirror([{ ...pending, status: 'submitted', hash, nonce: 7, replacements: [hex(902)] }]);
  await clearAttemptLocked(pending.id, true);
  return pending;
}

it('unions sibling hashes on the guard and preserves an unrelated mirror-only record without reactivating the payment', async () => {
  const pending = await dismiss();
  mirror([{ ...pending, status: 'submitted', hash, nonce: 7, replacements: [hex(903)] }, submitted(2)]);
  await finishReturnedAttempt(pending, hash);
  expect(readAttempts()).toEqual([submitted(2)]);
  expect((await readJournalCopies()).dismissed).toBe(encodeGuards([
    { ...pending, status: 'submitted', hash, nonce: 7, replacements: [hex(902), hex(903)] },
  ]));
});

it.each([
  { key: hex(904) }, { txDigest: hex(905) }, { hash: hex(906) }, { nonce: 8 },
])('keeps all evidence when the stale mirror conflicts on %j', async (conflict) => {
  const pending = await dismiss();
  const before = await readJournalCopies();
  mirror([{ ...pending, status: 'submitted', hash, nonce: 7, ...conflict }]);
  const stale = localStorage.getItem(ATTEMPT_JOURNAL_KEY);
  await expect(finishReturnedAttempt(pending, hash)).rejects.toThrow();
  expect(await readJournalCopies()).toEqual(before);
  expect(localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(stale);
  expect(readReturnedAttempts()).toEqual([{ ...pending, status: 'submitted', hash }]);
});

it('cannot absorb a different mirror ID into the dismissed payment to fit a full snapshot', async () => {
  const pending = await dismiss();
  mirror(full);
  await withAttemptJournal(() => undefined);
  const before = await readJournalCopies();
  mirror([pending, { ...pending, id: submitted(901).id }]);
  await expect(finishReturnedAttempt(pending, hash)).rejects.toMatchObject({
    translation: { key: 'error.duplicateAttemptJournal.combinedOverLimit' },
  });
  expect(await readJournalCopies()).toEqual(before);
  expect(readReturnedAttempts()).toEqual([{ ...pending, status: 'submitted', hash }]);
});
