import { afterEach, expect, it, vi } from 'vitest';
import { createSweepOrigin, journalRecords, type SweepLock } from '../test/sweepTabs';
import { SWEEP_JOURNAL_KEY } from './sweepAttemptJournal';

const submitted: SweepLock = {
  chainId: 84532, owner: `0x${'5'.repeat(40)}`, nonce: 1, status: 'submitted',
  expectedHash: `0x${'a'.repeat(64)}`, otherHashes: [`0x${'b'.repeat(64)}`],
};
const sibling = JSON.stringify({ ...submitted, owner: `0x${'6'.repeat(40)}`, nonce: 2 });

afterEach(() => { vi.unstubAllGlobals(); });

it.each([
  ['a mismatched final brace', `${sibling.slice(0, -1)}]`],
  ['a damaged object containing a nested lock', `{"nested":${sibling}]`],
])('keeps the submitted lock across recovery and a fresh tab after %s', async (_label, damaged) => {
  const origin = createSweepOrigin();
  vi.stubGlobal('indexedDB', origin.indexedDB);
  // The snapshot is the only copy. Neither tab has seen the intact journal.
  await origin.writeSnapshot(`[${JSON.stringify(submitted)},${damaged}] \n`);
  const { store } = origin.openTab();
  expect(store.get(submitted.chainId, submitted.owner)).toBeUndefined();
  await store.waitForRefresh();
  expect(store.isBroken()).toBe(true);

  await expect(store.discard()).resolves.toEqual({ kept: 1 });
  expect(journalRecords(await origin.readSnapshot())).toEqual([submitted]);
  expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([submitted]);

  const fresh = origin.openTab();
  const retry: SweepLock = {
    chainId: submitted.chainId, owner: submitted.owner, nonce: 1,
    expectedHash: `0x${'c'.repeat(64)}`, status: 'unknown-after-handoff',
  };
  await expect(fresh.store.begin(retry)).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } });
  expect(fresh.store.get(submitted.chainId, submitted.owner)).toEqual(submitted);
  expect(journalRecords(await origin.readSnapshot())).toEqual([submitted]);
});
