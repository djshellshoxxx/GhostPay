import { openBackupInventory } from '@ghostpay/ux-vault/portable';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import keys from '../../../../test-vectors/seller-keystore-v1.json';
import { inspectJournalBackup, sealJournal } from './attemptJournalPortable';
import { createSavedInventory } from './backupInventory';
import { MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES } from './duplicateAttemptJournal';
import type { SweepLock } from './sweep';
import { parseSweepJournal } from './sweepAttemptJournal';
import { exportSweepBackup, MAX_SWEEP_BACKUP_FILE_BYTES, openSweepBackup, SWEEP_BACKUP_FILENAME, type SweepBackupScope } from './sweepJournalBackup';
import { createSweepOrigin, type SweepOrigin } from '../test/sweepTabs';

// Synthetic fixtures only: no keys, real addresses or funds.
const CHAIN = 84532;
const OTHER_CHAIN = 11155111;
const PASS = 'cobalt lantern cedar harbor';
const SCOPE: SweepBackupScope = { seller: 'ab'.repeat(32), chainId: CHAIN };
const owner = (digit: number): `0x${string}` => `0x${String(digit).repeat(40)}`;
const hash = (digit: string): `0x${string}` => `0x${digit.repeat(64)}`;
const PENDING: SweepLock = { chainId: CHAIN, owner: owner(1), nonce: 3, expectedHash: hash('a'), status: 'submitted' };
const RELAYED: SweepLock = { chainId: CHAIN, owner: owner(2), order: { relayer: owner(9), nonce: 7n, deadline: 1_900_000_000 }, status: 'unknown-after-handoff' };
const fileOf = (text: string): File => new File([text], SWEEP_BACKUP_FILENAME);
const refusal = (key: string) => ({ translation: { key } });

let origin: SweepOrigin;

beforeEach(() => {
  origin = createSweepOrigin();
  vi.stubGlobal('indexedDB', origin.indexedDB);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('encrypted sweep record file (GP-1229-S6-SWEEPBACKUP)', () => {
  it('exports only the pending records of one network and restores them into an empty browser', async () => {
    const tab = origin.openTab();
    for (const lock of [PENDING, RELAYED, { ...PENDING, owner: owner(3), status: 'included' } as const, { ...PENDING, chainId: OTHER_CHAIN }]) {
      await tab.store.record(lock);
    }
    const text = await exportSweepBackup(PASS, SCOPE, (chainId) => tab.store.unresolved(chainId));

    const fresh = createSweepOrigin();
    vi.stubGlobal('indexedDB', fresh.indexedDB);
    const restored = fresh.openTab();
    const locks = await openSweepBackup(fileOf(text), PASS, SCOPE);
    expect(locks).toEqual([PENDING, RELAYED]);
    await restored.store.restore(locks);
    expect(parseSweepJournal(await fresh.readSnapshot())).toEqual([PENDING, RELAYED]);
    expect(restored.store.get(CHAIN, owner(1))).toEqual(PENDING);
    // The restored lock blocks a second, conflicting sweep from the same address.
    await expect(restored.store.begin({ ...PENDING, nonce: 4, expectedHash: hash('d'), status: 'unknown-after-handoff' }))
      .rejects.toMatchObject(refusal('error.sweepState.pending'));
  }, 60_000);

  it('never overwrites a newer or more advanced local record', async () => {
    const tab = origin.openTab();
    const submitted = PENDING;
    const included: SweepLock = { chainId: CHAIN, owner: owner(2), nonce: 1, expectedHash: hash('b'), status: 'included' };
    const resigned: SweepLock = { chainId: CHAIN, owner: owner(3), nonce: 5, expectedHash: hash('e'), otherHashes: [hash('c')], status: 'unknown-after-handoff' };
    const later: SweepLock = { chainId: CHAIN, owner: owner(4), nonce: 8, expectedHash: hash('f'), status: 'included' };
    for (const lock of [submitted, included, resigned, later]) await tab.store.record(lock);
    const free: SweepLock = { ...PENDING, owner: owner(5) };
    await tab.store.restore([
      { ...submitted, status: 'unknown-after-handoff' },
      { ...included, status: 'submitted' },
      { ...resigned, expectedHash: hash('c'), otherHashes: [hash('7')] },
      { ...later, nonce: 6, expectedHash: hash('6'), status: 'submitted' },
      free,
    ]);
    expect(parseSweepJournal(await origin.readSnapshot())).toEqual([
      submitted, included, { ...resigned, otherHashes: [hash('c'), hash('7')] }, later, free,
    ]);
    expect(tab.store.isBroken()).toBe(false);
  });

  it('refuses the whole restore over a different pending attempt without latching the journal', async () => {
    const tab = origin.openTab();
    const local: SweepLock = { ...PENDING, nonce: 4, expectedHash: hash('d') };
    await tab.store.record(local);
    await expect(tab.store.restore([RELAYED, PENDING])).rejects.toMatchObject(refusal('sweep.backup.conflict'));
    expect(parseSweepJournal(await origin.readSnapshot())).toEqual([local]);
    expect(tab.store.isBroken()).toBe(false);
  });

  it('refuses a file for another seller or network', async () => {
    const text = await exportSweepBackup(PASS, SCOPE, () => Promise.resolve([PENDING]));
    await expect(openSweepBackup(fileOf(text), PASS, { ...SCOPE, seller: 'cd'.repeat(32) })).rejects.toMatchObject(refusal('sweep.backup.otherSeller'));
    await expect(openSweepBackup(fileOf(text), PASS, { ...SCOPE, chainId: OTHER_CHAIN })).rejects.toMatchObject(refusal('sweep.backup.otherNetwork'));
    const mixed = await exportSweepBackup(PASS, SCOPE, () => Promise.resolve([PENDING, { ...RELAYED, chainId: OTHER_CHAIN }]));
    await expect(openSweepBackup(fileOf(mixed), PASS, SCOPE)).rejects.toMatchObject(refusal('sweep.backup.otherNetwork'));
  }, 60_000);

  it('refuses a tampered, oversized, wrong-passphrase or payment journal file with a user-facing error', async () => {
    const text = await exportSweepBackup(PASS, SCOPE, () => Promise.resolve([PENDING]));
    const tampered = text.slice(0, -1) + (text.endsWith('0') ? '1' : '0');
    const oversized = new File(['0'.repeat(MAX_SWEEP_BACKUP_FILE_BYTES + 1)], SWEEP_BACKUP_FILENAME);
    const paymentJournal = fileOf(await sealJournal(PASS, () => Promise.resolve('[[],[]]')));
    for (const [file, passphrase] of [[fileOf(tampered), PASS], [oversized, PASS], [fileOf(text), `${PASS} x`], [paymentJournal, PASS]] as const) {
      await expect(openSweepBackup(file, passphrase, SCOPE)).rejects.toMatchObject(refusal('sweep.backup.invalid'));
    }
    // Neither does the payment journal reader or inventory accept a sweep file.
    expect(() => { inspectJournalBackup(text, MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES); }).toThrow();
  }, 60_000);

  it('binds an exported file to a backup inventory as sweep-journal-v1, and not under the wallet attempts name', async () => {
    const signal = new AbortController().signal;
    const seller = new File([keys.files.valid.text], 'ghostpay-keystore.json');
    const text = await exportSweepBackup(PASS, SCOPE, () => Promise.resolve([PENDING]));
    const sealed = await createSavedInventory([seller, fileOf(text)], 'standard', PASS, signal);
    const { document } = await openBackupInventory(sealed, PASS);
    expect(document.entries.map((entry) => [entry.kind, entry.filename])).toEqual([
      ['seller-keystore-v1', 'ghostpay-keystore.json'], ['sweep-journal-v1', SWEEP_BACKUP_FILENAME],
    ]);
    await expect(createSavedInventory([seller, new File([text], 'ghostpay-wallet-attempts.txt')], 'standard', PASS, signal)).rejects.toThrow();
  }, 60_000);
});
