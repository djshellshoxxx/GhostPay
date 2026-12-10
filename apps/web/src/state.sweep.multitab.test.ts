import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SweepLock } from './lib/sweep';
import { SWEEP_JOURNAL_KEY } from './lib/sweepAttemptJournal';
import { createSweepOrigin, journalKeys, journalRecords, settle, type SweepOrigin } from './test/sweepTabs';

/*
 * FABLE-P1 / INV-C08 (docs/handoffs/GP-SYSTEM-INVARIANTS/FABLE_RESOLUTION.md): sweep admission across tabs. Each tab is
 * its own store instance (MR-14); a lagging tab's localStorage view ignores the other tabs' writes and events. The first
 * three cases are the negative controls recorded red on the seam-only commit.
 */

const CHAIN = 84532;
const OWNER1 = '0x5555555555555555555555555555555555555555' as const;
const OWNER2 = '0x6666666666666666666666666666666666666666' as const;
const HASH_ORIG = `0x${'a1'.repeat(32)}` as const;
const HASH_REPL = `0x${'b2'.repeat(32)}` as const;
const HASH_3 = `0x${'c3'.repeat(32)}` as const;
const L_A: SweepLock = { chainId: CHAIN, owner: OWNER1, nonce: 0, expectedHash: HASH_ORIG, status: 'unknown-after-handoff' };
const L_B: SweepLock = { chainId: CHAIN, owner: OWNER1, nonce: 0, expectedHash: HASH_REPL, status: 'unknown-after-handoff' };
const L_OWNER2: SweepLock = { chainId: CHAIN, owner: OWNER2, nonce: 3, expectedHash: HASH_3, status: 'unknown-after-handoff' };
const KEY1 = `${String(CHAIN)}:${OWNER1}`;
const KEY2 = `${String(CHAIN)}:${OWNER2}`;

let origin: SweepOrigin;

beforeEach(() => {
  origin = createSweepOrigin();
  vi.stubGlobal('indexedDB', origin.indexedDB);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const keyOf = (r: PromiseSettledResult<unknown>): string | undefined =>
  r.status === 'rejected' ? (r.reason as { translation?: { key?: string } }).translation?.key : undefined;

describe('FABLE-P1: linearizable sweep admission across tabs', () => {
  it('two tabs, lagging mirror, same owner: one admission', async () => {
    const a = origin.openTab();
    const b = origin.openTab({ lagging: true });
    expect(b.store.get(CHAIN, OWNER1)).toBeUndefined(); // tab B has read the empty journal and caches it
    const results = await Promise.allSettled([settle(() => a.store.begin(L_A)), settle(() => b.store.begin(L_B))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.map(keyOf).filter((k) => k !== undefined)).toEqual(['error.sweepState.pending']);
    const snapshot = await origin.readSnapshot();
    expect(journalRecords(snapshot)).toEqual([{ ...L_A }]);
  });

  it('lagging tab begin for owner2 keeps owner1 lock', async () => {
    const a = origin.openTab();
    const b = origin.openTab({ lagging: true });
    expect(b.store.get(CHAIN, OWNER2)).toBeUndefined();
    await settle(() => a.store.begin(L_A));
    await settle(() => b.store.begin(L_OWNER2));
    expect(journalKeys(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([KEY1, KEY2]);
    expect(journalKeys(await origin.readSnapshot())).toEqual([KEY1, KEY2]);
  });

  it('lagging resolve keeps other tab\'s new lock', async () => {
    const a = origin.openTab({ lagging: true });
    const b = origin.openTab();
    const from = await settle(() => a.store.begin(L_A));
    // Tab B resolves A's lock and begins a new one for the same owner; tab A's cached view never sees either write.
    // `true` is the seam commit's synchronous return value; the repaired store answers 'recorded'.
    expect(['recorded', true]).toContain(await settle(() => b.store.resolve(from, { ...from, status: 'included' })));
    const fresh = await settle(() => b.store.begin(L_B));
    const late = await settle(() => a.store.resolve(from, { ...from, status: 'reverted' }));
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([{ ...fresh }]);
    expect(journalRecords(await origin.readSnapshot())).toEqual([{ ...fresh }]);
    expect(late).toBe('changed');
  });
});
