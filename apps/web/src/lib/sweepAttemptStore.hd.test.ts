import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reconcileSweepLock, type SweepLock } from './sweep';
import { MAX_OTHER_HASHES, MAX_SWEEP_ATTEMPTS, SWEEP_JOURNAL_KEY } from './sweepAttemptJournal';
import { mockRpc } from '../test/mockRpc';
import { createSweepOrigin, journalRecords, type SweepOrigin } from '../test/sweepTabs';

const CHAIN = 84532;
const OWNER = '0x5555555555555555555555555555555555555555' as const;
const OWNER_2 = '0x6666666666666666666666666666666666666666' as const;
const H1 = `0x${'a1'.repeat(32)}` as const;
const H2 = `0x${'b2'.repeat(32)}` as const;
const H3 = `0x${'c3'.repeat(32)}` as const;
const H4 = `0x${'d4'.repeat(32)}` as const;
const H5 = `0x${'e5'.repeat(32)}` as const;
const RELAYER = '0x2222222222222222222222222222222222222222' as const;

const PENDING = 'error.sweepState.pending';
const INVALID = 'error.sweepAttemptJournal.theSweepAttemptRecordInThisTabIsUnavailableOr';
const REPLACEMENT_CHANGED = 'error.sweepState.replacementChanged';
const REPLACEMENT_LIMIT = 'error.sweepState.replacementLimit';

let origin: SweepOrigin;

beforeEach(() => {
  origin = createSweepOrigin();
  vi.stubGlobal('indexedDB', origin.indexedDB);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('HD-4: same-nonce hash preservation when a new direct sweep replaces a resolved lock', () => {
  const orphan: SweepLock = { chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: H1, status: 'unknown-after-handoff' };
  const sent: SweepLock = { chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: H2, status: 'unknown-after-handoff' };

  it('preserves the reorged-out included hash in otherHashes through begin, submit, and inclusion', async () => {
    const tab = origin.openTab();
    const first = await tab.store.begin(orphan);
    expect(await tab.store.resolve(first, { ...first, status: 'included' })).toBe('recorded');

    const second = await tab.store.begin(sent);
    const expected = { ...sent, otherHashes: [H1] };
    expect(second).toEqual(expected);
    expect(tab.store.get(CHAIN, OWNER)).toEqual(expected);
    expect(journalRecords(await origin.readSnapshot())).toEqual([expected]);
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([expected]);

    expect(await tab.store.resolve(second, { ...second, status: 'submitted' })).toBe('recorded');
    expect(await tab.store.resolve({ ...second, status: 'submitted' }, { ...second, status: 'included' })).toBe('recorded');
    expect(journalRecords(await origin.readSnapshot())).toEqual([{ ...expected, status: 'included' }]);
  });

  it('preserves existing otherHashes, deduplicates, and omits otherHashes when the hash matches', async () => {
    const tab = origin.openTab();
    const first = await tab.store.begin({ chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: H1, otherHashes: [H3], status: 'unknown-after-handoff' });
    expect(await tab.store.resolve(first, { ...first, status: 'reverted' })).toBe('recorded');

    const second = await tab.store.begin({ chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: H2, otherHashes: [H3], status: 'unknown-after-handoff' });
    expect(second).toEqual({ chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: H2, otherHashes: [H3, H1], status: 'unknown-after-handoff' });
    expect(await tab.store.resolve(second, { ...second, status: 'included' })).toBe('recorded');

    // Re-recording an already known hash keeps the remaining distinct hashes without duplicating or dropping any.
    const third = await tab.store.begin({ chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: H3, status: 'unknown-after-handoff' });
    expect(third).toEqual({ chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: H3, otherHashes: [H1, H2], status: 'unknown-after-handoff' });

    const single = await tab.store.begin({ chainId: CHAIN, owner: OWNER_2, nonce: 0, expectedHash: H1, status: 'unknown-after-handoff' });
    expect(await tab.store.resolve(single, { ...single, status: 'included' })).toBe('recorded');
    const sameHash = await tab.store.begin({ chainId: CHAIN, owner: OWNER_2, nonce: 0, expectedHash: H1, status: 'unknown-after-handoff' });
    expect(sameHash).toEqual({ chainId: CHAIN, owner: OWNER_2, nonce: 0, expectedHash: H1, status: 'unknown-after-handoff' });
    expect('otherHashes' in sameHash).toBe(false);
  });

  it('does not carry hashes across different nonces or relayed orders', async () => {
    const tab = origin.openTab();
    const first = await tab.store.begin(orphan);
    expect(await tab.store.resolve(first, { ...first, status: 'included' })).toBe('recorded');

    const nextNonce = await tab.store.begin({ ...sent, nonce: 1 });
    expect(nextNonce).toEqual({ ...sent, nonce: 1 });
    expect('otherHashes' in nextNonce).toBe(false);

    const relayed: SweepLock = {
      chainId: CHAIN,
      owner: OWNER_2,
      order: { relayer: RELAYER, nonce: 1n, deadline: 1_900_000_000 },
      expectedHash: H1,
      status: 'unknown-after-handoff',
    };
    const r1 = await tab.store.begin(relayed);
    expect(await tab.store.resolve(r1, { ...r1, status: 'expired' })).toBe('recorded');
    const r2 = await tab.store.begin({ chainId: CHAIN, owner: OWNER_2, nonce: 0, expectedHash: H2, status: 'unknown-after-handoff' });
    expect(r2).toEqual({ chainId: CHAIN, owner: OWNER_2, nonce: 0, expectedHash: H2, status: 'unknown-after-handoff' });
    expect('otherHashes' in r2).toBe(false);
  });

  it('enforces MAX_OTHER_HASHES without mutating storage and restores the included lock on abandon', async () => {
    const tab = origin.openTab();
    const full = await tab.store.begin({
      chainId: CHAIN,
      owner: OWNER,
      nonce: 0,
      expectedHash: H4,
      otherHashes: [H1, H2, H3],
      status: 'unknown-after-handoff',
    });
    expect(full.otherHashes).toHaveLength(MAX_OTHER_HASHES);
    expect(await tab.store.resolve(full, { ...full, status: 'included' })).toBe('recorded');
    const before = await origin.readSnapshot();

    await expect(tab.store.begin({ chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: H5, status: 'unknown-after-handoff' }))
      .rejects.toMatchObject({ translation: { key: REPLACEMENT_LIMIT } });
    expect(await origin.readSnapshot()).toBe(before);
    expect(tab.store.isBroken()).toBe(false);

    // Abandoning a valid same-nonce replacement restores the prior included lock intact.
    const other = origin.openTab();
    const first = await other.store.begin({ chainId: CHAIN, owner: OWNER_2, nonce: 0, expectedHash: H1, status: 'unknown-after-handoff' });
    expect(await other.store.resolve(first, { ...first, status: 'included' })).toBe('recorded');
    const replacement = await other.store.begin({ chainId: CHAIN, owner: OWNER_2, nonce: 0, expectedHash: H2, status: 'unknown-after-handoff' });
    expect(replacement.otherHashes).toEqual([H1]);
    await other.store.abandon(replacement);
    expect(other.store.get(CHAIN, OWNER_2)).toEqual({ ...first, status: 'included' });
    expect(journalRecords(await origin.readSnapshot())).toContainEqual({ ...first, status: 'included' });
  });

  it('keeps refusing explicit CAS replaces against an included lock', async () => {
    const tab = origin.openTab();
    const first = await tab.store.begin(orphan);
    expect(await tab.store.resolve(first, { ...first, status: 'included' })).toBe('recorded');
    await expect(tab.store.begin(sent, first)).rejects.toMatchObject({ translation: { key: REPLACEMENT_CHANGED } });
    expect(tab.store.get(CHAIN, OWNER)).toEqual({ ...first, status: 'included' });
  });

  it.each(['incomplete history', 'malformed journal', 'complete history'])('discard honors a resolution only with proof of the full same-nonce history (%s)', async (scenario) => {
    const tab = origin.openTab();
    const held = await tab.store.begin({ ...sent, otherHashes: [H1] });
    const settled: SweepLock = { ...orphan, otherHashes: [H2], status: 'included' };
    const snapshot = scenario === 'malformed journal' ? [settled, { chainId: 'bad' }]
      : scenario === 'incomplete history' ? [{ ...sent, status: 'included' }] : [settled];
    await origin.writeSnapshot(JSON.stringify(snapshot));
    origin.shared.set(SWEEP_JOURNAL_KEY, '{not json');

    expect(await tab.store.discard()).toEqual({ kept: 1 });
    const expected = scenario === 'complete history' ? settled : held;
    expect(tab.store.get(CHAIN, OWNER)).toEqual(expected);
    expect(journalRecords(await origin.readSnapshot())).toEqual([expected]);
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([expected]);
    if (scenario !== 'complete history') {
      await expect(tab.store.begin(orphan)).rejects.toMatchObject({ translation: { key: PENDING } });
    }
  });
});

describe('same-nonce history split between a resolved and a pending copy', () => {
  const included: SweepLock = { chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: H2, otherHashes: [H1], status: 'included' };
  const pending: SweepLock = { ...included, expectedHash: H1, otherHashes: [H3], status: 'submitted' };
  const recovered = { ...pending, otherHashes: [H3, H2] };

  it.each([
    ['included snapshot', included, pending, { ...included, otherHashes: [H1, H3] }, H3],
    ['pending snapshot', pending, included, recovered, H2],
  ] as const)('refresh preserves all hashes and finds the mined sibling after a reorg (%s)', async (_label, snapshot, mirror, expected, mined) => {
    await origin.writeSnapshot(JSON.stringify([snapshot]));
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([mirror]));
    const { store } = origin.openTab();
    store.get(CHAIN, OWNER);
    await store.waitForRefresh();
    expect(store.isBroken()).toBe(false);
    expect(journalRecords(await origin.readSnapshot())).toEqual([expected]);
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([expected]);
    const current = store.get(CHAIN, OWNER)!;
    expect(current).toEqual(expected);
    // A check begun before refresh did not inspect the full history and cannot settle it.
    expect(await store.resolve(snapshot, { ...snapshot, status: 'replaced' })).toBe('changed');
    const rpc = mockRpc(CHAIN, (method, params) => {
      if (method === 'eth_getTransactionReceipt') return params[0] === mined
        ? { transactionHash: mined, blockNumber: '0x10', blockHash: H5, status: '0x1' } : null;
      if (method === 'eth_getBlockByNumber') return { number: '0x10', hash: H5 };
      if (method === 'eth_getTransactionCount') return '0x1';
      throw new Error(`unexpected ${method}`);
    });
    const next = await reconcileSweepLock(rpc, current);
    expect(next).toMatchObject({ status: 'included', expectedHash: mined });
    expect(await store.resolve(current, next)).toBe('recorded');
    const siblings = mined === H3 ? [H2, H1] : [H1, H3];
    expect(journalRecords(await origin.readSnapshot())).toEqual([{ ...expected, status: 'included', expectedHash: mined, otherHashes: siblings }]);
  });

  it.each([
    ['included in memory', included, pending],
    ['pending in memory', pending, included],
  ] as const)('a corrupt mirror cannot cost a surviving same-nonce hash (%s)', async (_label, held, snapshot) => {
    const { store } = origin.openTab();
    await store.record(held);
    await origin.writeSnapshot(JSON.stringify([snapshot]));
    origin.shared.set(SWEEP_JOURNAL_KEY, '{broken');
    await store.refresh();
    expect(store.isBroken()).toBe(true);
    expect(await store.discard()).toEqual({ kept: 1 });
    expect(store.get(CHAIN, OWNER)).toEqual(recovered);
    expect(journalRecords(await origin.readSnapshot())).toEqual([recovered]);
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([recovered]);
  });

  it.each([
    ['included snapshot', included, pending],
    ['pending snapshot', pending, included],
  ] as const)('discard after a malformed legacy copy preserves the pending lock and all hashes (%s)', async (_label, snapshot, mirror) => {
    await origin.writeSnapshot(JSON.stringify([snapshot]));
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([mirror]));
    const tab = origin.openTab();
    tab.legacy.setItem(SWEEP_JOURNAL_KEY, '{broken');
    expect(tab.store.isBroken()).toBe(true);
    await tab.store.waitForRefresh();
    expect(await tab.store.discard()).toEqual({ kept: 1 });
    expect(journalRecords(await origin.readSnapshot())).toEqual([recovered]);
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([recovered]);
    expect(tab.legacy.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
    const fresh = origin.openTab();
    await expect(fresh.store.begin({ ...pending, nonce: 1 })).rejects.toMatchObject({ translation: { key: PENDING } });
    expect(fresh.store.get(CHAIN, OWNER)).toEqual(recovered);
  });

  it('refuses refresh and discard without rewriting either copy if all same-nonce hashes cannot fit', async () => {
    const snapshot = JSON.stringify([included]);
    const mirror = JSON.stringify([{ ...pending, otherHashes: [H3, H4, H5] }]);
    await origin.writeSnapshot(snapshot);
    origin.shared.set(SWEEP_JOURNAL_KEY, mirror);
    const { store } = origin.openTab();
    await store.refresh();
    expect(store.isBroken()).toBe(true);
    expect(await store.discard()).toBeUndefined();
    expect(store.isBroken()).toBe(true);
    expect(await origin.readSnapshot()).toBe(snapshot);
    expect(origin.shared.get(SWEEP_JOURNAL_KEY)).toBe(mirror);
  });
});

describe('HD-5: concurrent sweep with lagged mirror arrival', () => {
  const winnerUnknown: SweepLock = { chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: H1, status: 'unknown-after-handoff' };
  const winnerSubmitted: SweepLock = { ...winnerUnknown, status: 'submitted' };
  const loserLock: SweepLock = { chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: H2, status: 'unknown-after-handoff' };

  function injectDuringOpen(run: () => void): void {
    const open = origin.indexedDB.open.bind(origin.indexedDB);
    vi.spyOn(origin.indexedDB, 'open').mockImplementationOnce((name, version) => {
      const request = open(name, version);
      run();
      return request;
    });
  }

  it('refuses the losing tab as pending (not invalid) when the winner mirror write arrives during IDB open', async () => {
    const winner = origin.openTab();
    const loser = origin.openTab({ lagging: true });
    expect(loser.store.get(CHAIN, OWNER)).toBeUndefined();
    await loser.store.waitForRefresh();

    await winner.store.begin(winnerUnknown);
    const winnerText = origin.shared.get(SWEEP_JOURNAL_KEY)!;
    // Loser read null before opening IDB; winner's committed mirror text arrives while IDB opens.
    injectDuringOpen(() => { loser.storage.setItem(SWEEP_JOURNAL_KEY, winnerText); });

    await expect(loser.store.begin(loserLock)).rejects.toMatchObject({ translation: { key: PENDING } });
    expect(loser.store.isBroken()).toBe(false);
    expect(loser.store.problem()).toBeUndefined();
    expect(loser.store.get(CHAIN, OWNER)).toEqual(winnerUnknown);
    expect(journalRecords(await origin.readSnapshot())).toEqual([winnerUnknown]);
    expect(origin.shared.get(SWEEP_JOURNAL_KEY)).toBe(winnerText);
  });

  it('advances the mirror without latching when an earlier committed state of the winner arrives late', async () => {
    const winner = origin.openTab();
    const loser = origin.openTab({ lagging: true });
    expect(loser.store.get(CHAIN, OWNER)).toBeUndefined();
    await loser.store.waitForRefresh();

    const begun = await winner.store.begin(winnerUnknown);
    expect(await winner.store.resolve(begun, winnerSubmitted)).toBe('recorded');
    const submittedText = origin.shared.get(SWEEP_JOURNAL_KEY)!;
    const staleUnknownText = JSON.stringify([winnerUnknown]);
    injectDuringOpen(() => { loser.storage.setItem(SWEEP_JOURNAL_KEY, staleUnknownText); });

    await expect(loser.store.begin(loserLock)).rejects.toMatchObject({ translation: { key: PENDING } });
    expect(loser.store.isBroken()).toBe(false);
    expect(loser.store.problem()).toBeUndefined();
    expect(loser.store.get(CHAIN, OWNER)).toEqual(winnerSubmitted);
    expect(origin.shared.get(SWEEP_JOURNAL_KEY)).toBe(submittedText);
  });

  it('does not falsely latch during refresh when the committed winner mirror arrives late', async () => {
    const winner = origin.openTab();
    const loser = origin.openTab({ lagging: true });
    expect(loser.store.get(CHAIN, OWNER)).toBeUndefined();
    await loser.store.waitForRefresh();

    await winner.store.begin(winnerUnknown);
    const winnerText = origin.shared.get(SWEEP_JOURNAL_KEY)!;
    injectDuringOpen(() => { loser.storage.setItem(SWEEP_JOURNAL_KEY, winnerText); });

    await loser.store.refresh();
    expect(loser.store.isBroken()).toBe(false);
    expect(loser.store.get(CHAIN, OWNER)).toEqual(winnerUnknown);
  });

  it.each([
    ['corrupt JSON', '{not json'],
    ['empty array', '[]'],
    ['different owner lock', JSON.stringify([{ chainId: CHAIN, owner: OWNER_2, nonce: 0, expectedHash: H3, status: 'unknown-after-handoff' }])],
    ['conflicting hash for same owner', JSON.stringify([loserLock])],
    ['mirror claiming submitted while authority is unknown', JSON.stringify([winnerSubmitted])],
    ['mirror claiming included while authority is unknown', JSON.stringify([{ ...winnerUnknown, status: 'included' }])],
  ] as const)('still fails closed when %s appears during IDB open', async (_label, unexpected) => {
    const winner = origin.openTab();
    const loser = origin.openTab({ lagging: true });
    expect(loser.store.get(CHAIN, OWNER)).toBeUndefined();
    await loser.store.waitForRefresh();

    await winner.store.begin(winnerUnknown);
    injectDuringOpen(() => { loser.storage.setItem(SWEEP_JOURNAL_KEY, unexpected); });

    await expect(loser.store.begin(loserLock)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(loser.store.isBroken()).toBe(true);
    expect(loser.store.problem()).toBe('write-failed');
    expect(loser.storage.getItem(SWEEP_JOURNAL_KEY)).toBe(unexpected);
  });

  it('still fails closed when the mirror is cleared after a non-null read', async () => {
    const tab = origin.openTab();
    await tab.store.begin(winnerUnknown);
    injectDuringOpen(() => { tab.storage.removeItem(SWEEP_JOURNAL_KEY); });

    await expect(tab.store.begin(loserLock)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(tab.store.isBroken()).toBe(true);
    expect(tab.store.problem()).toBe('write-failed');
  });

  it('still fails closed when legacy storage changes during IDB open even if the mirror matches', async () => {
    const winner = origin.openTab();
    const loser = origin.openTab({ lagging: true });
    expect(loser.store.get(CHAIN, OWNER)).toBeUndefined();
    await loser.store.waitForRefresh();

    await winner.store.begin(winnerUnknown);
    const winnerText = origin.shared.get(SWEEP_JOURNAL_KEY)!;
    const legacyPending = JSON.stringify([{ chainId: CHAIN, owner: OWNER_2, nonce: 0, expectedHash: H3, status: 'unknown-after-handoff' }]);
    injectDuringOpen(() => {
      loser.storage.setItem(SWEEP_JOURNAL_KEY, winnerText);
      loser.legacy.setItem(SWEEP_JOURNAL_KEY, legacyPending);
    });

    await expect(loser.store.begin(loserLock)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(loser.store.isBroken()).toBe(true);
    expect(loser.store.problem()).toBe('write-failed');
    expect(loser.legacy.getItem(SWEEP_JOURNAL_KEY)).toBe(legacyPending);
  });
});

describe('HD-3: a verified rollback could not be recorded', () => {
  const included: SweepLock = { chainId: CHAIN, owner: OWNER, nonce: 0, expectedHash: H1, status: 'included' };
  const unknown: SweepLock = { ...included, status: 'unknown-after-handoff' };
  const fresh: SweepLock = { ...unknown, nonce: 1, expectedHash: H2 };

  async function interrupted() {
    let unavailable = false;
    const tab = origin.openTab({ locks: () => {
      if (unavailable) throw new Error('temporary failure');
      return origin.locks;
    } });
    await tab.store.begin(included);
    unavailable = true;
    expect(await tab.store.resolve(included, unknown)).toBe('unavailable');
    expect(tab.store.isBroken()).toBe(false);
    expect(journalRecords(await origin.readSnapshot())).toEqual([included]);
    unavailable = false;
    return tab;
  }

  it('blocks admission after Web Locks recover, including after a refresh, until fresh proof is recorded', async () => {
    const tab = await interrupted();
    tab.deliver(SWEEP_JOURNAL_KEY);
    await tab.store.refresh();
    await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
    await expect(tab.store.begin({ ...fresh, owner: OWNER_2 })).resolves.toMatchObject({ owner: OWNER_2 });
    await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
    expect(await tab.store.resolve(included, included)).toBe('recorded');
    expect(tab.store.get(CHAIN, OWNER)).toEqual(included);
    expect(await tab.store.begin(fresh)).toEqual(fresh);
  });

  describe('journal capacity during an unrecorded rollback', () => {
    const unrelated: SweepLock = { ...fresh, owner: OWNER_2 };
    const veto = { ...included, awaitingRecheck: unknown.status };

    async function seedFullJournal(status: 'included' | 'submitted', first = included, secondIncluded = false) {
      const others = Array.from({ length: MAX_SWEEP_ATTEMPTS - 1 }, (_, i): SweepLock => ({
        ...included, owner: `0x${(i + 1).toString(16).padStart(40, '0')}`, status: secondIncluded && i === 0 ? 'included' : status, expectedHash: H3,
      }));
      const full = JSON.stringify([first, ...others]);
      await origin.writeSnapshot(full);
      origin.shared.set(SWEEP_JOURNAL_KEY, full);
    }

    async function fullJournal(status: 'included' | 'submitted' = 'included') {
      const tab = await interrupted();
      await seedFullJournal(status);
      await tab.store.refresh();
      expect(tab.store.get(CHAIN, OWNER)).toEqual(veto);
      return tab;
    }

    it('keeps the observed veto across unrelated admission and ordinary refresh', async () => {
      const tab = await fullJournal();
      expect(await tab.store.begin(unrelated)).toEqual(unrelated);
      expect(journalRecords(await origin.readSnapshot())).toHaveLength(MAX_SWEEP_ATTEMPTS);
      await tab.store.refresh();
      await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
      expect(tab.store.get(CHAIN, OWNER)).toEqual(veto);
      expect(tab.store.get(CHAIN, OWNER_2)).toEqual(unrelated);
      expect(tab.store.isBroken()).toBe(false);
    });

    it.each(['missing', 'full', 'cancelled', 'superseded'])('handles eviction during the first outstanding check (%s)', async (mode) => {
      await seedFullJournal(mode === 'full' ? 'submitted' : 'included');
      const peer = origin.openTab();
      const tab = origin.openTab({ dropEvents: true });
      const target = tab.store.get(CHAIN, OWNER)!;
      await tab.store.waitForRefresh();
      expect(target).toEqual(included);
      // The check started with no veto. By the time the RPC answers only this tab remembers the row.
      await peer.store.begin(unrelated);
      expect(journalRecords(await origin.readSnapshot())).not.toContainEqual(included);
      expect(journalRecords(tab.storage.getItem(SWEEP_JOURNAL_KEY))).not.toContainEqual(included);
      if (mode === 'superseded') await peer.store.begin(fresh);
      expect(tab.store.get(CHAIN, OWNER)).toBe(target);
      const before = await origin.readSnapshot();
      const result = await tab.store.resolve(target, unknown, () => mode !== 'cancelled');
      if (mode === 'cancelled' || mode === 'superseded') {
        expect(result).toBe('changed');
        expect(await origin.readSnapshot()).toBe(before);
        expect(tab.store.get(CHAIN, OWNER)).toEqual(mode === 'superseded' ? fresh : undefined);
        return;
      }
      expect(result).toBe(mode === 'full' ? 'unavailable' : 'recorded');
      await tab.store.refresh();
      expect(tab.store.get(CHAIN, OWNER)).toEqual(mode === 'full' ? veto : unknown);
      expect(tab.store.get(CHAIN, OWNER_2)).toEqual(unrelated);
      expect(tab.store.isBroken()).toBe(false);
      await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
      if (mode === 'full') expect(await origin.readSnapshot()).toBe(before);
      else expect(journalRecords(await origin.readSnapshot())).toContainEqual(unknown);
    });

    it.each([included, unknown])('accepts a fresh $status check after another tab evicts the old inclusion', async (outcome) => {
      const tab = await fullJournal();
      await origin.openTab().store.begin(unrelated);
      await tab.store.waitForRefresh();
      const evicted = journalRecords(await origin.readSnapshot());
      expect(evicted).toHaveLength(MAX_SWEEP_ATTEMPTS);
      expect(evicted).not.toContainEqual(included);
      expect(evicted).toContainEqual(unrelated);
      tab.deliver(SWEEP_JOURNAL_KEY);
      await tab.store.waitForRefresh();
      const held = tab.store.get(CHAIN, OWNER)!;
      expect(held).toEqual(veto);
      expect(await tab.store.resolve(included, outcome, () => true)).toBe('changed');
      expect(await tab.store.resolve(held, fresh, () => true)).toBe('changed');
      expect(await tab.store.resolve(held, outcome, () => false)).toBe('changed');
      expect(tab.store.get(CHAIN, OWNER)).toEqual(veto);
      await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
      expect(journalRecords(await origin.readSnapshot())).toEqual(evicted);
      expect(await tab.store.resolve(held, outcome, () => true)).toBe('recorded');
      const records = journalRecords(await origin.readSnapshot());
      expect(records).toHaveLength(MAX_SWEEP_ATTEMPTS);
      expect(records).toContainEqual(outcome);
      expect(records).toContainEqual(unrelated);
      expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual(records);
      expect(tab.store.get(CHAIN, OWNER)).toEqual(outcome);
      if (outcome.status === 'included') expect(await tab.store.begin(fresh)).toEqual(fresh);
      else await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
    });

    it('does not overwrite a newer authoritative attempt when a delayed check returns after eviction', async () => {
      const tab = await fullJournal();
      const peer = origin.openTab();
      await peer.store.begin(unrelated);
      await tab.store.waitForRefresh();
      const held = tab.store.get(CHAIN, OWNER)!;
      expect(held).toEqual(veto);
      const newer = { ...fresh, status: 'submitted' } as const;
      await peer.store.begin(newer);
      expect(await tab.store.resolve(held, included, () => true)).toBe('changed');
      expect(tab.store.get(CHAIN, OWNER)).toEqual(newer);
      expect(journalRecords(await origin.readSnapshot())).toContainEqual(newer);
    });

    it.each(['current', 'stale'])('cannot evict the recheck result or another pending lock with a %s mirror', async (mirror) => {
      const tab = await fullJournal('submitted');
      const peer = origin.openTab();
      await peer.store.begin(unrelated);
      await tab.store.waitForRefresh();
      const full = await origin.readSnapshot();
      const held = tab.store.get(CHAIN, OWNER)!;
      expect(held).toEqual(veto);
      for (const outcome of [included, unknown]) {
        if (mirror === 'stale') origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([included]));
        expect(await tab.store.resolve(held, outcome, () => true)).toBe('unavailable');
        expect(await origin.readSnapshot()).toBe(full);
        expect(origin.shared.get(SWEEP_JOURNAL_KEY)).toBe(full);
        expect(tab.store.isBroken()).toBe(false);
        expect(tab.store.get(CHAIN, OWNER)).toEqual(veto);
      }
      await peer.store.abandon(unrelated);
      await tab.store.waitForRefresh();
      expect(await tab.store.resolve(held, unknown, () => true)).toBe('recorded');
      expect(tab.store.get(CHAIN, OWNER)).toEqual(unknown);
    });

    it('keeps a rollback first observed through a lagging mirror when no pending slot remains', async () => {
      await seedFullJournal('submitted');
      const peer = origin.openTab();
      const lagging = origin.openTab({ lagging: true });
      const held = lagging.store.get(CHAIN, OWNER)!;
      await lagging.store.waitForRefresh();
      expect(held).toEqual(included);
      await peer.store.begin(unrelated);
      const full = await origin.readSnapshot();
      expect(journalRecords(full)).not.toContainEqual(included);
      expect(await lagging.store.resolve(held, unknown, () => true)).toBe('unavailable');
      expect(lagging.store.isBroken()).toBe(false);
      expect(lagging.store.get(CHAIN, OWNER)).toEqual(veto);
      expect(await origin.readSnapshot()).toBe(full);
      await peer.store.abandon(unrelated);
      await lagging.store.refresh();
      await expect(lagging.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
    });

    it.each(['available', 'transient failure', 'newer attempt', 'cancelled'])(
      'checks an evicted inclusion across a delivered storage event (%s)', async (mode) => {
        const original = { ...included, otherHashes: [H2] };
        await seedFullJournal('included', original);
        let offline = false;
        const tab = origin.openTab({ locks: () => {
          if (offline) throw new Error('locks unavailable');
          return origin.locks;
        } });
        const peer = origin.openTab();
        const target = tab.store.get(CHAIN, OWNER)!;
        await tab.store.waitForRefresh();
        expect(target).toEqual(original);
        const release = tab.store.holdStatusCheck(target);
        const lookedUp: unknown[] = [];
        const check = reconcileSweepLock(mockRpc(CHAIN, async (method, params) => {
          if (method === 'eth_getTransactionReceipt') {
            lookedUp.push(params[0]);
            if (lookedUp.length === 1) {
              await peer.store.begin(unrelated);
              expect(journalRecords(await origin.readSnapshot())).not.toContainEqual(original);
              expect(journalRecords(tab.storage.getItem(SWEEP_JOURNAL_KEY))).not.toContainEqual(original);
              if (mode === 'newer attempt') await peer.store.begin(fresh);
              else expect(tab.store.get(CHAIN, OWNER)).toBe(target);
            }
            return null;
          }
          if (method === 'eth_getTransactionCount') return '0x0';
          if (method === 'eth_getTransactionByHash') return null;
          throw new Error('unexpected method');
        }), target);
        const next = await check;
        expect(lookedUp).toEqual([H1, H2]);
        expect(next.status).toBe('unknown-after-handoff');
        offline = mode === 'transient failure';
        const result = await tab.store.resolve(target, next, () => mode !== 'cancelled');
        release();
        offline = false;
        await tab.store.refresh();
        if (mode === 'newer attempt' || mode === 'cancelled') {
          expect(result).toBe('changed');
          expect(tab.store.get(CHAIN, OWNER)).toEqual(mode === 'newer attempt' ? fresh : undefined);
          expect(journalRecords(await origin.readSnapshot())).not.toContainEqual(original);
          return;
        }
        expect(result).toBe(mode === 'available' ? 'recorded' : 'unavailable');
        const held = tab.store.get(CHAIN, OWNER)!;
        expect(held).toEqual(mode === 'available' ? next : { ...original, awaitingRecheck: 'unknown-after-handoff' });
        await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
        expect(await tab.store.resolve(held, original, () => true)).toBe('recorded');
        expect(tab.store.get(CHAIN, OWNER)).toEqual(original);
      },
    );

    it.each(['reverted', 'replaced'] as const)('withdraws stale success after an unsaved %s outcome', async (status) => {
      let blocked = false;
      const tab = origin.openTab({ locks: () => {
        if (blocked) throw new Error('temporary lock loss');
        return origin.locks;
      } });
      await tab.store.begin(included);
      const outcome = { ...included, status };
      blocked = true;
      expect(await tab.store.resolve(included, outcome)).toBe('unavailable');
      blocked = false;
      await tab.store.refresh();
      expect(tab.store.get(CHAIN, OWNER)).toEqual(veto);
      await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
      expect(await tab.store.resolve(tab.store.get(CHAIN, OWNER)!, outcome, () => true)).toBe('recorded');
      expect(tab.store.get(CHAIN, OWNER)).toEqual(outcome);
      await expect(tab.store.begin(fresh)).resolves.toEqual(fresh);
    });

    const successor = { ...included, expectedHash: H2, otherHashes: [H1] };
    const restored = { ...included, otherHashes: [H2] };
    const rollback = { ...successor, status: unknown.status };

    /** Lagging tab remembers H1. The active tab checks H2 after the replacement. A peer evicts H2. */
    async function evictSuccessor(options: { checking?: boolean; overflow?: boolean; twoSlots?: boolean } = {}) {
      const predecessor = options.overflow === true ? { ...included, otherHashes: [H3, H4, H5] } : included;
      const lagging = origin.openTab({ lagging: true });
      await lagging.store.begin(predecessor);
      await lagging.store.waitForRefresh();
      expect(lagging.store.get(CHAIN, OWNER)).toEqual(predecessor);

      // With only two resolved rows, restoring H1 makes it the sole remaining eviction candidate.
      await seedFullJournal(options.twoSlots === true ? 'submitted' : 'included', successor, options.twoSlots);
      const locks = { blocked: false };
      const tab = origin.openTab({ locks: () => {
        if (locks.blocked) throw new Error('temporarily unavailable');
        return origin.locks;
      } });
      const target = tab.store.get(CHAIN, OWNER)!;
      await tab.store.waitForRefresh();
      expect(target).toEqual(successor);
      const release = options.checking === true ? tab.store.holdStatusCheck(target) : undefined;
      if (release === undefined) {
        locks.blocked = true;
        expect(await tab.store.resolve(target, rollback)).toBe('unavailable');
        locks.blocked = false;
      }
      const peer = origin.openTab();
      await peer.store.begin(unrelated);
      await tab.store.waitForRefresh();
      expect(journalRecords(await origin.readSnapshot())).not.toContainEqual(successor);
      const held = { ...successor, awaitingRecheck: unknown.status };
      expect(tab.store.get(CHAIN, OWNER)).toEqual(release === undefined ? held : successor);
      return { lagging, tab, peer, locks, target, held, release };
    }

    it.each(['refresh', 'during check', 'during outage'])(
      'protects rollback evidence when a lagging tab restores an older inclusion (%s)', async (mode) => {
        const { tab, lagging, target, release, locks } = await evictSuccessor({ checking: mode !== 'refresh' });
        locks.blocked = mode === 'during outage';
        await lagging.store.refresh();
        await tab.store.waitForRefresh();
        if (release !== undefined) {
          expect(await tab.store.resolve(target, rollback, () => true)).toBe(locks.blocked ? 'unavailable' : 'changed');
          release();
          locks.blocked = false;
        }
        await tab.store.refresh();
        expect(tab.store.isBroken()).toBe(false);
        expect(tab.store.get(CHAIN, OWNER)).toEqual({ ...restored, awaitingRecheck: unknown.status });
        expect(journalRecords(await origin.readSnapshot()).find((item) => item.owner === OWNER)).toEqual(restored);
        await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
        const retry = tab.store.get(CHAIN, OWNER)!;
        expect(await tab.store.resolve(retry, successor, () => true)).toBe('recorded');
        expect(tab.store.get(CHAIN, OWNER)).toEqual(successor);
        await expect(tab.store.begin(fresh)).resolves.toEqual(fresh);
      },
    );

    it.each(['available', 'storage outage', 'cancelled'])(
      'does not certify a restored predecessor from the successor receipt (%s)', async (mode) => {
        const { tab, lagging, target, release, locks } = await evictSuccessor({ checking: true });
        await lagging.store.refresh();
        await tab.store.waitForRefresh();
        expect(tab.store.get(CHAIN, OWNER)).toEqual(restored);
        locks.blocked = mode === 'storage outage';
        // H2 was confirmed. The authority now names H1. No H1 receipt was checked.
        expect(await tab.store.resolve(target, target, () => mode !== 'cancelled'))
          .toBe(locks.blocked ? 'unavailable' : 'changed');
        release!();
        locks.blocked = false;
        await tab.store.refresh();
        expect(journalRecords(await origin.readSnapshot()).find((item) => item.owner === OWNER)).toEqual(restored);
        expect(tab.store.isBroken()).toBe(false);
        if (mode === 'cancelled') {
          expect(tab.store.get(CHAIN, OWNER)).toEqual(restored);
          return;
        }
        const retry = tab.store.get(CHAIN, OWNER)!;
        expect(retry).toEqual({ ...restored, awaitingRecheck: unknown.status });
        await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
        expect(await tab.store.resolve(retry, successor, () => true)).toBe('recorded');
        expect(tab.store.get(CHAIN, OWNER)).toEqual(successor);
        await expect(tab.store.begin(fresh)).resolves.toEqual(fresh);
      },
    );

    it.each(['active', 'cancelled'])(
      'remembers a conflicting mirror through a sustained lock outage for a %s check', async (mode) => {
        const { tab, lagging, target, release, locks } = await evictSuccessor({ checking: true });
        locks.blocked = true;
        await lagging.store.refresh();
        await tab.store.waitForRefresh();
        expect(tab.store.get(CHAIN, OWNER)).toBe(target);
        expect(await tab.store.resolve(target, target, () => mode === 'active')).toBe('unavailable');
        release!();
        locks.blocked = false;
        await tab.store.refresh();
        expect(tab.store.isBroken()).toBe(false);
        if (mode === 'cancelled') {
          expect(tab.store.get(CHAIN, OWNER)).toEqual(included);
          expect(journalRecords(await origin.readSnapshot())).toContainEqual(included);
          return;
        }
        const retry = tab.store.get(CHAIN, OWNER)!;
        expect(retry).toEqual({ ...restored, awaitingRecheck: unknown.status });
        expect(journalRecords(await origin.readSnapshot()).find((item) => item.owner === OWNER)).toEqual(restored);
        await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
        expect(await tab.store.resolve(retry, successor, () => true)).toBe('recorded');
        await expect(tab.store.begin(fresh)).resolves.toEqual(fresh);
      },
    );

    it('retains the recheck when the new primary arrives in a failed mirror write', async () => {
      const { tab, lagging, target, release, locks } = await evictSuccessor({ checking: true });
      locks.blocked = true;
      await lagging.store.refresh();
      await tab.store.waitForRefresh();
      expect(tab.store.get(CHAIN, OWNER)).toBe(target);
      locks.blocked = false;
      const blocked = vi.spyOn(tab.storage, 'setItem').mockImplementation(() => { throw new Error('mirror refused'); });
      expect(await tab.store.resolve(target, target, () => true)).toBe('unavailable');
      release!();
      expect(blocked).toHaveBeenCalled();
      expect(tab.store.problem()).toBe('write-failed');
      expect(tab.store.get(CHAIN, OWNER)).toEqual({ ...restored, awaitingRecheck: unknown.status });
      blocked.mockRestore();
      expect(await tab.store.retryRead()).toBe(true);
      await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
      const retry = tab.store.get(CHAIN, OWNER)!;
      expect(await tab.store.resolve(retry, successor, () => true)).toBe('recorded');
      await expect(tab.store.begin(fresh)).resolves.toEqual(fresh);
    });

    it('keeps the second live check held when the first confirms the same inclusion', async () => {
      const tab = origin.openTab();
      await tab.store.begin(included);
      const target = tab.store.get(CHAIN, OWNER)!;
      const first = tab.store.holdStatusCheck(target);
      const second = tab.store.holdStatusCheck(target);
      expect(await tab.store.resolve(target, target, () => true)).toBe('recorded');
      first();
      first();
      await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
      second();
      await expect(tab.store.begin(fresh)).resolves.toEqual(fresh);
    });

    it('leaves a later nonce alone when a lagging tab restores its older inclusion', async () => {
      const { tab, peer, lagging } = await evictSuccessor();
      await peer.store.begin(fresh);
      await tab.store.waitForRefresh();
      await lagging.store.refresh();
      await tab.store.waitForRefresh();
      await tab.store.refresh();
      expect(tab.store.get(CHAIN, OWNER)).toEqual(fresh);
      expect(journalRecords(await origin.readSnapshot())).toContainEqual(fresh);
    });

    it('keeps both hashes pending on discard before a held tab can refresh the restored predecessor', async () => {
      const { tab, lagging, locks } = await evictSuccessor();
      locks.blocked = true;
      await lagging.store.refresh();
      await tab.store.waitForRefresh();
      locks.blocked = false;
      origin.shared.set(SWEEP_JOURNAL_KEY, 'broken');
      tab.deliver(SWEEP_JOURNAL_KEY);
      expect(tab.store.isBroken()).toBe(true);
      expect(await tab.store.discard()).toEqual({ kept: MAX_SWEEP_ATTEMPTS });
      expect(tab.store.get(CHAIN, OWNER)).toEqual(rollback);
      expect(journalRecords(await origin.readSnapshot())).toContainEqual(rollback);
      await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
    });

    it('refuses an over-cap predecessor without dropping hashes or rewriting storage', async () => {
      const { tab, lagging, held } = await evictSuccessor({ overflow: true });
      await lagging.store.refresh();
      await tab.store.waitForRefresh();
      const before = await origin.readSnapshot();
      await tab.store.refresh();
      expect(tab.store.isBroken()).toBe(true);
      expect(tab.store.get(CHAIN, OWNER)).toEqual(held);
      expect(await tab.store.discard()).toBeUndefined();
      expect(await origin.readSnapshot()).toBe(before);
      await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: INVALID } });
    });

    it.each(['observed', 'cancelled'])('requires fresh proof after a second eviction during a status check (%s)', async (mode) => {
      const { tab, lagging, peer, target, release } = await evictSuccessor({ checking: true, twoSlots: true });
      await lagging.store.refresh();
      await tab.store.waitForRefresh();
      expect(tab.store.get(CHAIN, OWNER)).toEqual(restored);
      const extra = await peer.store.begin({ ...unrelated, owner: RELAYER });
      await tab.store.waitForRefresh();
      expect(journalRecords(await origin.readSnapshot())).not.toContainEqual(restored);
      expect(tab.store.get(CHAIN, OWNER)).toEqual(restored);

      expect(await tab.store.resolve(target, rollback, () => mode === 'observed')).toBe('changed');
      release!();
      await peer.store.abandon(extra);
      await tab.store.waitForRefresh();
      if (mode === 'cancelled') {
        expect(tab.store.get(CHAIN, OWNER)).toBeUndefined();
        return;
      }
      const retry = tab.store.get(CHAIN, OWNER)!;
      expect(retry).toEqual({ ...restored, awaitingRecheck: unknown.status });
      await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
      expect(await tab.store.resolve(retry, successor, () => true)).toBe('recorded');
      await expect(tab.store.begin(fresh)).resolves.toEqual(fresh);
    });

    it('keeps a rollback through a failed lagging mirror write, retry and settlement at capacity', async () => {
      await seedFullJournal('submitted');
      const peer = origin.openTab();
      const lagging = origin.openTab({ lagging: true });
      const held = lagging.store.get(CHAIN, OWNER)!;
      await lagging.store.waitForRefresh();
      expect(held).toEqual(included);
      await peer.store.begin(unrelated);
      const full = await origin.readSnapshot();
      expect(journalRecords(full)).not.toContainEqual(included);
      expect(journalRecords(full)).toHaveLength(MAX_SWEEP_ATTEMPTS);
      const blocked = vi.spyOn(lagging.storage, 'setItem').mockImplementation(() => { throw new Error('mirror unavailable'); });
      expect(await lagging.store.resolve(held, unknown, () => true)).toBe('unavailable');
      expect(blocked).toHaveBeenCalled();
      expect(lagging.store.problem()).toBe('write-failed');
      expect(await origin.readSnapshot()).toBe(full);
      expect.soft(lagging.store.get(CHAIN, OWNER)).toEqual(veto);

      blocked.mockRestore();
      expect(await lagging.store.retryRead()).toBe(true);
      expect(lagging.store.isBroken()).toBe(false);
      expect.soft(lagging.store.get(CHAIN, OWNER)).toEqual(veto);
      const settled = { ...unrelated, status: 'included' as const };
      expect(await peer.store.resolve(unrelated, settled)).toBe('recorded');
      await expect(lagging.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });

      // Freeing a slot or repairing the mirror supplies no chain proof for the original owner.
      const pendingCheck = lagging.store.get(CHAIN, OWNER)!;
      expect(pendingCheck).toEqual(veto);
      expect(await lagging.store.resolve(pendingCheck, included, () => true)).toBe('recorded');
      expect(lagging.store.get(CHAIN, OWNER)).toEqual(included);
      await expect(lagging.store.begin(fresh)).resolves.toEqual(fresh);
    });

    it('salvages an evicted rollback as pending on explicit discard of a damaged mirror', async () => {
      const tab = await fullJournal();
      await origin.openTab().store.begin(unrelated);
      await tab.store.waitForRefresh();
      expect(journalRecords(await origin.readSnapshot())).not.toContainEqual(included);
      origin.shared.set(SWEEP_JOURNAL_KEY, 'damaged');
      tab.deliver(SWEEP_JOURNAL_KEY);
      expect(tab.store.isBroken()).toBe(true);
      expect(await tab.store.discard()).toEqual({ kept: MAX_SWEEP_ATTEMPTS });
      expect(tab.store.isBroken()).toBe(false);
      expect(tab.store.get(CHAIN, OWNER)).toEqual(unknown);
      const records = journalRecords(await origin.readSnapshot());
      expect(records).toContainEqual(unknown);
      expect(records).toContainEqual(unrelated);
      expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual(records);
      await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
      expect(await tab.store.resolve(unknown, included)).toBe('recorded');
      expect(await tab.store.begin(fresh)).toEqual(fresh);
    });
  });

  it('does not keep the refusal on a newer attempt or overwrite it on a delayed recheck', async () => {
    const tab = await interrupted();
    const newer = { ...fresh, status: 'submitted' } as const;
    await origin.writeSnapshot(JSON.stringify([newer]));
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([newer]));
    expect(await tab.store.resolve(included, unknown)).toBe('changed');
    expect(tab.store.get(CHAIN, OWNER)).toEqual(newer);
    expect(journalRecords(await origin.readSnapshot())).toEqual([newer]);
  });

  it('does not release the observed rollback when both storage copies disappear', async () => {
    const tab = await interrupted();
    origin.shared.clear();
    vi.stubGlobal('indexedDB', createSweepOrigin().indexedDB);
    await tab.store.refresh();
    expect(tab.store.isBroken()).toBe(true);
    await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(await tab.store.discard()).toEqual({ kept: 1 });
    expect(tab.store.get(CHAIN, OWNER)).toEqual(unknown);
  });

  it('keeps an unrecorded rollback when a damaged mirror requires explicit salvage', async () => {
    const tab = await interrupted();
    origin.shared.set(SWEEP_JOURNAL_KEY, 'damaged');
    tab.deliver(SWEEP_JOURNAL_KEY);
    expect(tab.store.isBroken()).toBe(true);
    expect(await tab.store.discard()).toEqual({ kept: 1 });
    expect(journalRecords(await origin.readSnapshot())).toEqual([unknown]);
    await expect(tab.store.begin(fresh)).rejects.toMatchObject({ translation: { key: PENDING } });
  });
});
