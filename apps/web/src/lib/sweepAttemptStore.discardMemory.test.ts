import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SweepLock } from './sweep';
import { MAX_OTHER_HASHES, SWEEP_JOURNAL_KEY } from './sweepAttemptJournal';
import { sameLock } from './sweepAttemptStore';
import { createSweepOrigin, journalRecords, type SweepOrigin } from '../test/sweepTabs';

const CHAIN = 84532;
const OWNER1 = '0x5555555555555555555555555555555555555555' as const;
const MIXED_OWNER = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01' as const;
const MIXED_OWNER_LOWER = MIXED_OWNER.toLowerCase() as `0x${string}`;
const HASH_ORIG = `0x${'a1'.repeat(32)}` as const;
const HASH_2 = `0x${'b2'.repeat(32)}` as const;
const HASH_3 = `0x${'c3'.repeat(32)}` as const;
const HASH_4 = `0x${'d4'.repeat(32)}` as const;
const HASH_5 = `0x${'e5'.repeat(32)}` as const;
const INVALID = 'error.sweepAttemptJournal.theSweepAttemptRecordInThisTabIsUnavailableOr';
const PENDING = 'error.sweepState.pending';

const L_A: SweepLock = { chainId: CHAIN, owner: OWNER1, nonce: 0, expectedHash: HASH_ORIG, status: 'unknown-after-handoff' };
const L_B: SweepLock = { chainId: CHAIN, owner: OWNER1, nonce: 0, expectedHash: HASH_2, status: 'unknown-after-handoff' };

let origin: SweepOrigin;

beforeEach(() => {
  origin = createSweepOrigin();
  vi.stubGlobal('indexedDB', origin.indexedDB);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sweepAttemptStore.discard preserves unresolved in-memory locks', () => {
  it('keeps an unresolved in-memory lock when both IndexedDB and mirror are wiped or corrupted', async () => {
    const tab = origin.openTab();
    await tab.store.begin(L_A);

    const fresh = createSweepOrigin();
    vi.stubGlobal('indexedDB', fresh.indexedDB);
    origin.shared.delete(SWEEP_JOURNAL_KEY);

    await expect(tab.store.begin(L_B)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(tab.store.isBroken()).toBe(true);

    expect(await tab.store.discard()).toEqual({ kept: 1 });
    expect(tab.store.isBroken()).toBe(false);
    expect(tab.store.get(CHAIN, OWNER1)).toEqual(L_A);
    expect(journalRecords(await fresh.readSnapshot())).toEqual([L_A]);
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([L_A]);
    await expect(tab.store.begin(L_B)).rejects.toMatchObject({ translation: { key: PENDING } });
  });

  it('preserves a mixed-case unresolved lock held in memory after the mirror and snapshot are corrupted', async () => {
    const mixed: SweepLock = { ...L_A, owner: MIXED_OWNER };
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([mixed]));
    const tab = origin.openTab();
    expect(tab.store.get(CHAIN, MIXED_OWNER_LOWER)).toEqual(mixed);
    await tab.store.waitForRefresh();

    await origin.writeSnapshot('{not json');
    origin.shared.set(SWEEP_JOURNAL_KEY, '{not json');

    await expect(tab.store.begin({ ...mixed, owner: MIXED_OWNER_LOWER, expectedHash: HASH_2 })).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(tab.store.isBroken()).toBe(true);

    expect(await tab.store.discard()).toEqual({ kept: 1 });
    expect(journalRecords(await origin.readSnapshot())).toEqual([mixed]);
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([mixed]);
    await expect(tab.store.begin({ ...mixed, owner: MIXED_OWNER_LOWER, expectedHash: HASH_2 })).rejects.toMatchObject({ translation: { key: PENDING } });
  });

  it('fails closed when an unresolved in-memory lock conflicts on nonce with a surviving copy', async () => {
    const tab = origin.openTab();
    await tab.store.begin(L_A);

    const conflicting = JSON.stringify([{ ...L_A, nonce: 9, expectedHash: HASH_3 }]);
    await origin.writeSnapshot(conflicting);
    origin.shared.set(SWEEP_JOURNAL_KEY, '{not json');

    await expect(tab.store.begin(L_B)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(tab.store.isBroken()).toBe(true);

    expect(await tab.store.discard()).toBeUndefined();
    expect(tab.store.isBroken()).toBe(true);
    expect(await origin.readSnapshot()).toBe(conflicting);
    expect(origin.shared.get(SWEEP_JOURNAL_KEY)).toBe('{not json');
  });

  it('does not resurrect a resolved in-memory lock when both durable copies are wiped', async () => {
    const tab = origin.openTab();
    const held = await tab.store.begin(L_A);
    expect(await tab.store.resolve(held, { ...held, status: 'included' })).toBe('recorded');

    const fresh = createSweepOrigin();
    vi.stubGlobal('indexedDB', fresh.indexedDB);
    origin.shared.set(SWEEP_JOURNAL_KEY, '{not json');

    await expect(tab.store.begin(L_B)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(await tab.store.discard()).toEqual({ kept: 0 });
    expect(await fresh.readSnapshot()).toBe('[]');
    expect(origin.shared.get(SWEEP_JOURNAL_KEY)).toBeUndefined();
  });

  it('combines same-nonce hashes from memory with a surviving copy within MAX_OTHER_HASHES', async () => {
    const tab = origin.openTab();
    await tab.store.begin(L_A);

    await origin.writeSnapshot(JSON.stringify([{ ...L_A, expectedHash: HASH_3 }]));
    origin.shared.set(SWEEP_JOURNAL_KEY, '{not json');

    await expect(tab.store.begin(L_B)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(await tab.store.discard()).toEqual({ kept: 1 });
    expect(journalRecords(await origin.readSnapshot())).toEqual([{ ...L_A, expectedHash: HASH_3, otherHashes: [HASH_ORIG] }]);
    expect(tab.store.isBroken()).toBe(false);
  });

  it('fails closed when combining same-nonce hashes from memory and a surviving copy exceeds MAX_OTHER_HASHES', async () => {
    const tab = origin.openTab();
    const first = await tab.store.begin(L_A);
    await tab.store.begin({ ...first, expectedHash: HASH_2 }, first);

    const fullSnapshot = JSON.stringify([{ ...L_A, expectedHash: HASH_3, otherHashes: [HASH_4, HASH_5] }]);
    expect(MAX_OTHER_HASHES).toBe(3);
    await origin.writeSnapshot(fullSnapshot);
    origin.shared.set(SWEEP_JOURNAL_KEY, '{not json');

    await expect(tab.store.begin(L_B)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(await tab.store.discard()).toBeUndefined();
    expect(tab.store.isBroken()).toBe(true);
    expect(await origin.readSnapshot()).toBe(fullSnapshot);
    expect(origin.shared.get(SWEEP_JOURNAL_KEY)).toBe('{not json');
  });

  it('treats reordered mixed-case otherHashes as the same lock', () => {
    const a: SweepLock = { ...L_A, otherHashes: [HASH_2, `0x${HASH_3.slice(2).toUpperCase()}`] };
    const b: SweepLock = { ...L_A, otherHashes: [HASH_3, `0x${HASH_2.slice(2).toUpperCase()}`] };
    const c: SweepLock = { ...L_A, otherHashes: [HASH_2, HASH_4] };
    expect(sameLock(a, b)).toBe(true);
    expect(sameLock(a, c)).toBe(false);
  });
});
