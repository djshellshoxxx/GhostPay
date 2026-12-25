import { describe, expect, it } from 'vitest';
import type { DirectSweepAttempt, SweepLock } from './sweep';
import { MAX_OTHER_HASHES, MAX_SWEEP_ATTEMPTS, migrateLegacySweepJournal, readSweepAttempts, SWEEP_JOURNAL_KEY, SweepJournalUnavailableError, writeSweepAttempt, type SweepJournalLegacyStorage, type SweepJournalStorage } from './sweepAttemptJournal';

function storage(): SweepJournalStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } };
}
const owner = (n: number): `0x${string}` => `0x${n.toString(16).padStart(40, '0')}`;
const lock = (n: number, status: SweepLock['status'] = 'unknown-after-handoff'): SweepLock => ({
  chainId: 84532, owner: owner(n), nonce: 3, expectedHash: `0x${'ab'.repeat(32)}`, status,
});
const DEST = '0x6666666666666666666666666666666666666666';
const other = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, 'e')}`;

describe('durable sweep attempt journal', () => {
  it('round-trips a lock exactly, with and without a nonce', () => {
    const s = storage();
    writeSweepAttempt(lock(1), s);
    const relayed: SweepLock = { chainId: 84532, owner: owner(2), expectedHash: `0x${'cd'.repeat(32)}`, status: 'submitted' };
    writeSweepAttempt(relayed, s);
    expect(readSweepAttempts(s)).toEqual([lock(1), relayed]);
  });

  it('B-R5: round-trips a re-signed direct lock with the other hashes signed for its nonce', () => {
    const s = storage();
    const resigned: SweepLock = { ...lock(1), otherHashes: [other(1), other(2)] };
    writeSweepAttempt({ ...resigned, otherHashes: [other(1).toUpperCase().replace('0X', '0x') as `0x${string}`, other(2)] }, s);
    expect(readSweepAttempts(s)).toEqual([resigned]);
    const most: SweepLock = { ...lock(2), otherHashes: Array.from({ length: MAX_OTHER_HASHES }, (_v, n) => other(n + 1)) };
    writeSweepAttempt(most, s);
    expect(readSweepAttempts(s)).toEqual([resigned, most]);
  });

  it('B-R5: a full journal of the largest locks still fits its byte cap, so re-signing cannot break the journal', () => {
    const s = storage();
    const widest = (n: number): SweepLock => ({
      chainId: Number.MAX_SAFE_INTEGER, owner: owner(n), nonce: Number.MAX_SAFE_INTEGER, expectedHash: other(0), status: 'unknown-after-handoff',
      otherHashes: Array.from({ length: MAX_OTHER_HASHES }, (_v, k) => other(k + 1)),
    });
    const all = Array.from({ length: MAX_SWEEP_ATTEMPTS }, (_v, n) => widest(n + 1));
    for (const a of all) writeSweepAttempt(a, s);
    expect(readSweepAttempts(s)).toEqual(all);
  });

  it('persists only the lock fields: never destination, asset or amount', () => {
    const s = storage();
    const full: DirectSweepAttempt = { chainId: 84532, owner: owner(1), nonce: 3, expectedHash: `0x${'ab'.repeat(32)}`, status: 'unknown-after-handoff', destination: DEST, asset: 'native', amount: 123456789n };
    writeSweepAttempt(full, s);
    const raw = s.data.get(SWEEP_JOURNAL_KEY) ?? '';
    expect(raw).not.toContain(DEST.slice(2));
    expect(raw).not.toContain('123456789');
    expect(Object.keys((JSON.parse(raw) as object[])[0] ?? {}).sort()).toEqual(['chainId', 'expectedHash', 'nonce', 'owner', 'status']);
  });

  it('round-trips a relayed order lock (uint256 nonce as decimal) with and without the relayer-reported hash', () => {
    const s = storage();
    const order = { relayer: '0x4444444444444444444444444444444444444444' as `0x${string}`, nonce: 2n ** 255n + 7n, deadline: 1_800_001_200 };
    const pending: SweepLock = { chainId: 84532, owner: owner(3), order, status: 'unknown-after-handoff' };
    writeSweepAttempt(pending, s);
    expect(s.data.get(SWEEP_JOURNAL_KEY)).toContain(`"nonce":"${(2n ** 255n + 7n).toString()}"`);
    expect(readSweepAttempts(s)).toEqual([pending]);
    for (const status of ['submitted', 'expired', 'refused', 'included'] as const) {
      const next: SweepLock = { ...pending, expectedHash: `0x${'cd'.repeat(32)}`, status };
      writeSweepAttempt(next, s);
      expect(readSweepAttempts(s)).toEqual([next]);
    }
  });

  it('keeps one lock per chain and owner, the latest status winning', () => {
    const s = storage();
    writeSweepAttempt(lock(1), s);
    writeSweepAttempt({ ...lock(1), owner: owner(1).toUpperCase().replace('0X', '0x') as `0x${string}`, status: 'included' }, s);
    expect(readSweepAttempts(s)).toHaveLength(1);
    expect(readSweepAttempts(s)[0]?.status).toBe('included');
  });

  it.each([
    ['not JSON', '{'],
    ['not an array', '{}'],
    ['tombstone', '"unavailable"'],
    ['unknown field', JSON.stringify([{ ...lock(1), destination: DEST }])],
    ['bad hash', JSON.stringify([{ ...lock(1), expectedHash: '0x12' }])],
    ['upper-case hash', JSON.stringify([{ ...lock(1), expectedHash: `0x${'AB'.repeat(32)}` }])],
    ['bad status', JSON.stringify([{ ...lock(1), status: 'done' }])],
    ['bad owner', JSON.stringify([{ ...lock(1), owner: '0x1234' }])],
    ['zero chainId', JSON.stringify([{ ...lock(1), chainId: 0 }])],
    ['fractional chainId', JSON.stringify([{ ...lock(1), chainId: 1.5 }])],
    ['string chainId', JSON.stringify([{ ...lock(1), chainId: '84532' }])],
    ['negative nonce', JSON.stringify([{ ...lock(1), nonce: -1 }])],
    ['string nonce', JSON.stringify([{ ...lock(1), nonce: '3' }])],
    ['duplicate owner', JSON.stringify([lock(1), { ...lock(1), status: 'submitted' }])],
    ['neither hash nor order', JSON.stringify([{ chainId: 84532, owner: owner(1), status: 'submitted' }])],
    ['order with extra field', JSON.stringify([{ chainId: 84532, owner: owner(1), status: 'submitted', order: { relayer: owner(4), nonce: '1', deadline: 5, x: 1 } }])],
    ['order nonce not decimal', JSON.stringify([{ chainId: 84532, owner: owner(1), status: 'submitted', order: { relayer: owner(4), nonce: '0x1', deadline: 5 } }])],
    ['order nonce leading zero', JSON.stringify([{ chainId: 84532, owner: owner(1), status: 'submitted', order: { relayer: owner(4), nonce: '01', deadline: 5 } }])],
    ['order nonce >= 2^256', JSON.stringify([{ chainId: 84532, owner: owner(1), status: 'submitted', order: { relayer: owner(4), nonce: (2n ** 256n).toString(), deadline: 5 } }])],
    ['order bad relayer', JSON.stringify([{ chainId: 84532, owner: owner(1), status: 'submitted', order: { relayer: '0x12', nonce: '1', deadline: 5 } }])],
    ['order bad deadline', JSON.stringify([{ chainId: 84532, owner: owner(1), status: 'submitted', order: { relayer: owner(4), nonce: '1', deadline: 0 } }])],
    ['other hashes not an array', JSON.stringify([{ ...lock(1), otherHashes: other(1) }])],
    ['empty other hashes', JSON.stringify([{ ...lock(1), otherHashes: [] }])],
    ['upper-case other hash', JSON.stringify([{ ...lock(1), otherHashes: [other(1).toUpperCase().replace('0X', '0x')] }])],
    ['bad other hash', JSON.stringify([{ ...lock(1), otherHashes: ['0x12'] }])],
    ['duplicate other hash', JSON.stringify([{ ...lock(1), otherHashes: [other(1), other(1)] }])],
    ['other hash equal to the expected hash', JSON.stringify([{ ...lock(1), otherHashes: [lock(1).expectedHash] }])],
    ['too many other hashes', JSON.stringify([{ ...lock(1), otherHashes: Array.from({ length: MAX_OTHER_HASHES + 1 }, (_v, n) => other(n + 1)) }])],
    ['other hashes without an owner nonce', JSON.stringify([{ chainId: 84532, owner: owner(1), expectedHash: `0x${'ab'.repeat(32)}`, otherHashes: [other(1)], status: 'submitted' }])],
    ['other hashes on a relayed order', JSON.stringify([{ chainId: 84532, owner: owner(1), nonce: 3, expectedHash: `0x${'ab'.repeat(32)}`, otherHashes: [other(1)], status: 'submitted', order: { relayer: owner(4), nonce: '1', deadline: 5 } }])],
    ['oversized', 'x'.repeat(40_000)],
  ])('fails closed on a malformed journal (%s)', (_name, raw) => {
    const s = storage();
    s.data.set(SWEEP_JOURNAL_KEY, raw);
    expect(() => readSweepAttempts(s)).toThrow(SweepJournalUnavailableError);
    expect(() => { writeSweepAttempt(lock(9), s); }).toThrow(SweepJournalUnavailableError);
    expect(s.data.get(SWEEP_JOURNAL_KEY)).toBe(raw);
  });

  it('fails closed when storage throws, and leaves the earlier journal (no durable tombstone) when a write does not stick', () => {
    expect(() => readSweepAttempts({ getItem: () => { throw new Error('denied'); }, setItem: () => undefined })).toThrow(SweepJournalUnavailableError);

    // setItem silently drops the journal: the read-back fails and the earlier journal stays.
    const lossy = storage();
    writeSweepAttempt(lock(1), lossy);
    const before = lossy.data.get(SWEEP_JOURNAL_KEY);
    let calls = 0;
    const dropping: SweepJournalStorage = { getItem: (k) => lossy.getItem(k), setItem: (k, v) => { calls += 1; if (calls > 1) lossy.setItem(k, v); } };
    expect(() => { writeSweepAttempt(lock(2), dropping); }).toThrow(SweepJournalUnavailableError);
    expect(lossy.data.get(SWEEP_JOURNAL_KEY)).toBe(before);
    expect(readSweepAttempts(lossy)).toEqual([lock(1)]);

    // Quota: every setItem throws; the old journal stays and the caller is told.
    const full = storage();
    writeSweepAttempt(lock(1), full);
    const quota: SweepJournalStorage = { getItem: (k) => full.getItem(k), setItem: () => { throw new Error('quota'); } };
    expect(() => { writeSweepAttempt(lock(2), quota); }).toThrow(SweepJournalUnavailableError);
  });

  it('round-trips a direct lock resolved as replaced (its nonce is final under another transaction)', () => {
    const s = storage();
    writeSweepAttempt(lock(1, 'replaced'), s);
    expect(readSweepAttempts(s)).toEqual([lock(1, 'replaced')]);
  });

  it.each(['expired', 'refused', 'included', 'reverted', 'replaced'] as const)('evicts a %s lock when full', (status) => {
    const s = storage();
    for (let i = 1; i <= MAX_SWEEP_ATTEMPTS; i += 1) writeSweepAttempt(lock(i, i === 7 ? status : 'submitted'), s);
    writeSweepAttempt(lock(1000), s);
    expect(readSweepAttempts(s).map((a) => a.owner)).not.toContain(owner(7));
  });

  it('evicts only resolved locks when full and refuses when every lock is unresolved', () => {
    const s = storage();
    for (let i = 1; i <= MAX_SWEEP_ATTEMPTS; i += 1) writeSweepAttempt(lock(i, i === 5 ? 'reverted' : 'submitted'), s);
    writeSweepAttempt(lock(1000), s);
    const owners = readSweepAttempts(s).map((a) => a.owner);
    expect(owners).not.toContain(owner(5));
    expect(owners).toContain(owner(1000));
    expect(() => { writeSweepAttempt(lock(2000), s); }).toThrow(/still pending/);
    expect(readSweepAttempts(s).map((a) => a.owner)).not.toContain(owner(2000));
  });
});

describe('migrating the legacy tab-scoped journal', () => {
  const legacyStore = (): SweepJournalLegacyStorage & { data: Map<string, string> } => {
    const base = storage();
    return { ...base, removeItem: (k) => { base.data.delete(k); } };
  };

  it('copies every legacy lock into the durable journal, keeps durable locks, and removes the legacy entry', () => {
    const durable = storage();
    const legacy = legacyStore();
    writeSweepAttempt(lock(1), durable);
    writeSweepAttempt(lock(2), legacy);
    migrateLegacySweepJournal(durable, legacy);
    expect(readSweepAttempts(durable)).toEqual([lock(1), lock(2)]);
    expect(legacy.data.has(SWEEP_JOURNAL_KEY)).toBe(false);
  });

  it('does nothing without a legacy journal, and is idempotent', () => {
    const durable = storage();
    const legacy = legacyStore();
    migrateLegacySweepJournal(durable, legacy);
    expect(durable.data.has(SWEEP_JOURNAL_KEY)).toBe(false);
    writeSweepAttempt(lock(1), legacy);
    migrateLegacySweepJournal(durable, legacy);
    migrateLegacySweepJournal(durable, legacy);
    expect(readSweepAttempts(durable)).toEqual([lock(1)]);
  });

  it('refuses (fail closed, legacy kept) when the two journals disagree about an unresolved lock', () => {
    const durable = storage();
    const legacy = legacyStore();
    writeSweepAttempt(lock(1, 'unknown-after-handoff'), durable);
    writeSweepAttempt({ ...lock(1), expectedHash: `0x${'cd'.repeat(32)}` }, legacy);
    const before = durable.data.get(SWEEP_JOURNAL_KEY);
    expect(() => { migrateLegacySweepJournal(durable, legacy); }).toThrow(SweepJournalUnavailableError);
    expect(durable.data.get(SWEEP_JOURNAL_KEY)).toBe(before);
    expect(legacy.data.has(SWEEP_JOURNAL_KEY)).toBe(true);
  });

  it('keeps the durable lock when both are resolved and different, and an identical pair merges quietly', () => {
    const durable = storage();
    const legacy = legacyStore();
    writeSweepAttempt(lock(1, 'included'), durable);
    writeSweepAttempt({ ...lock(1, 'expired') }, legacy);
    migrateLegacySweepJournal(durable, legacy);
    expect(readSweepAttempts(durable)).toEqual([lock(1, 'included')]);
    writeSweepAttempt(lock(1, 'included'), legacy);
    migrateLegacySweepJournal(durable, legacy);
    expect(readSweepAttempts(durable)).toEqual([lock(1, 'included')]);
  });

  it('refuses when the legacy journal is unreadable, or the durable one cannot take the merge, or the legacy entry sticks', () => {
    const durable = storage();
    const garbled = legacyStore();
    garbled.data.set(SWEEP_JOURNAL_KEY, '{not json');
    expect(() => { migrateLegacySweepJournal(durable, garbled); }).toThrow(SweepJournalUnavailableError);
    expect(garbled.data.get(SWEEP_JOURNAL_KEY)).toBe('{not json');

    const legacy = legacyStore();
    writeSweepAttempt(lock(1), legacy);
    const quota: SweepJournalStorage = { getItem: (k) => durable.getItem(k), setItem: () => { throw new Error('quota'); } };
    expect(() => { migrateLegacySweepJournal(quota, legacy); }).toThrow(SweepJournalUnavailableError);
    expect(legacy.data.has(SWEEP_JOURNAL_KEY)).toBe(true);

    const sticky: SweepJournalLegacyStorage = { getItem: (k) => legacy.getItem(k), setItem: () => undefined, removeItem: () => undefined };
    expect(() => { migrateLegacySweepJournal(durable, sticky); }).toThrow(SweepJournalUnavailableError);
    expect(() => { migrateLegacySweepJournal({ getItem: () => { throw new Error('denied'); }, setItem: () => undefined }, legacy); }).toThrow(SweepJournalUnavailableError);
  });

  it('preserves persisted owner/relayer casing while merging legacy mixed-case/reordered locks without false corruption', () => {
    const upperOwner = '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' as `0x${string}`;
    const lowerOwner = upperOwner.toLowerCase() as `0x${string}`;
    const upperRelayer = '0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' as `0x${string}`;
    const durable = storage();
    const legacy = legacyStore();

    writeSweepAttempt({ chainId: 84532, owner: lowerOwner, nonce: 3, expectedHash: `0x${'ab'.repeat(32)}`, otherHashes: [other(1), other(2)], status: 'unknown-after-handoff' }, durable);
    expect(readSweepAttempts(durable)[0]?.owner).toBe(lowerOwner);

    legacy.data.set(SWEEP_JOURNAL_KEY, JSON.stringify([{
      chainId: 84532, owner: upperOwner, nonce: 3, expectedHash: `0x${'ab'.repeat(32)}`, otherHashes: [other(2), other(1)], status: 'unknown-after-handoff',
    }]));
    migrateLegacySweepJournal(durable, legacy);
    expect(legacy.data.has(SWEEP_JOURNAL_KEY)).toBe(false);

    const relayerLock: SweepLock = { chainId: 84532, owner: upperOwner, order: { relayer: upperRelayer, nonce: 1n, deadline: 1_800_000_000 }, status: 'submitted' };
    writeSweepAttempt(relayerLock, durable);
    expect(readSweepAttempts(durable)[0]?.owner).toBe(upperOwner);
    expect(readSweepAttempts(durable)[0]?.order?.relayer).toBe(upperRelayer);

    expect(() => {
      writeSweepAttempt({ chainId: 84532, owner: owner(4), nonce: 1, expectedHash: `0x${'ab'.repeat(32)}`, order: { relayer: upperRelayer, nonce: 1n, deadline: 1_800_000_000 }, status: 'submitted' }, durable);
    }).toThrow(SweepJournalUnavailableError);
    expect(() => {
      writeSweepAttempt({ chainId: 84532, owner: owner(5), expectedHash: `0x${'ab'.repeat(32)}`, otherHashes: [other(1)], order: { relayer: upperRelayer, nonce: 1n, deadline: 1_800_000_000 }, status: 'submitted' }, durable);
    }).toThrow(SweepJournalUnavailableError);
  });
});
