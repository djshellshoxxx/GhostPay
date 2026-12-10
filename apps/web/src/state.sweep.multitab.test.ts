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
    // Tab A's mirror still shows its own unresolved lock while the authority holds B's: FABLE-P1 conflict scope (b).
    // Nothing is written; A refuses every journal operation until it reloads or the user discards after review.
    expect(late).toBe('unavailable');
    expect(a.store.isBroken()).toBe(true);
  });

  it('a late resolve keeps the other tab\'s new lock and returns changed (O4)', async () => {
    const a = origin.openTab();
    const b = origin.openTab();
    const from = await a.store.begin(L_A);
    await a.store.begin(L_OWNER2);
    expect(await b.store.resolve(from, { ...from, status: 'included' })).toBe('recorded');
    const fresh = await b.store.begin(L_B);
    expect(await a.store.resolve(from, { ...from, status: 'reverted' })).toBe('changed');
    const snapshot = journalRecords(await origin.readSnapshot());
    expect(snapshot).toContainEqual({ ...fresh });
    expect(snapshot).toContainEqual({ ...L_OWNER2 });
    expect(snapshot).toHaveLength(2);
    expect(a.store.isBroken()).toBe(false);
  });
});

const PENDING = 'error.sweepState.pending';
const UNREACHABLE = 'error.sweepAttemptJournal.storeUnreachable';
const INVALID = 'error.sweepAttemptJournal.theSweepAttemptRecordInThisTabIsUnavailableOr';
const LOCK_NAME = 'ghostpay:durable-sweep-attempts:v1';

describe('FABLE-P1: ordering, release and memory', () => {
  it('refused lagging tab then shows the blocking lock', async () => {
    const a = origin.openTab();
    const b = origin.openTab({ lagging: true });
    expect(b.store.get(CHAIN, OWNER1)).toBeUndefined();
    await a.store.begin(L_A);
    await expect(b.store.begin(L_B)).rejects.toMatchObject({ translation: { key: PENDING } });
    expect(b.store.get(CHAIN, OWNER1)).toEqual(L_A);
    expect(b.store.isBroken()).toBe(false);
  });

  it('begins take the sweep lock, and begin resolves only after the transaction completed with the lock released (O3)', async () => {
    const a = origin.openTab();
    expect(a.store.get(CHAIN, OWNER1)).toBeUndefined();
    await a.store.refresh(); // the hydrating refresh takes the lock once
    const before = origin.locks.granted(LOCK_NAME);
    await a.store.begin(L_A);
    expect(origin.locks.isHeld(LOCK_NAME)).toBe(false);
    expect(journalRecords(await origin.readSnapshot())).toEqual([{ ...L_A }]);
    await a.store.begin(L_OWNER2);
    expect(origin.locks.granted(LOCK_NAME) - before).toBe(2);
  });

  it('concurrent begins for different keys both succeed and both records persist (O2)', async () => {
    const a = origin.openTab();
    const b = origin.openTab();
    const results = await Promise.allSettled([a.store.begin(L_A), b.store.begin(L_OWNER2)]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(journalKeys(await origin.readSnapshot()).slice().sort()).toEqual([KEY1, KEY2].sort());
  });

  it('a mirror rewritten without a key keeps the authoritative lock (SI-P1-b)', async () => {
    const a = origin.openTab();
    await a.store.begin(L_A);
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([{ ...L_OWNER2, status: 'included' }]));
    await a.store.begin(L_OWNER2);
    expect(journalKeys(await origin.readSnapshot())).toEqual([KEY1, KEY2]);
    await expect(a.store.begin(L_B)).rejects.toMatchObject({ translation: { key: PENDING } });
  });

  it('lock body requests no other lock and makes no RPC or fetch call (O8)', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const a = origin.openTab();
    await a.store.begin(L_A);
    await a.store.resolve(L_A, { ...L_A, status: 'included' });
    await a.store.abandon(L_A);
    expect(origin.locks.granted('ghostpay:durable-wallet-attempts:v1')).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sweep transaction opens (journal, readwrite, { durability: strict }) on ghostpay-sweep-attempt-journal', async () => {
    const calls: unknown[][] = [];
    const opened: string[] = [];
    const real = origin.indexedDB;
    const spy = {
      open(name: string, version?: number) {
        opened.push(name);
        const request = real.open(name, version);
        return new Proxy(request, {
          get(target, prop) {
            if (prop !== 'result') return Reflect.get(target, prop) as unknown;
            const db = target.result;
            return new Proxy(db, {
              get(d, p) {
                if (p === 'transaction') return (...args: unknown[]) => { calls.push(args); return (d.transaction as (...x: unknown[]) => unknown)(...args); };
                const v = Reflect.get(d, p) as unknown;
                return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(d) : v;
              },
            });
          },
          set(target, prop, value) { return Reflect.set(target, prop, value); },
        });
      },
    };
    vi.stubGlobal('indexedDB', spy);
    const a = origin.openTab();
    await a.store.begin(L_A);
    expect(opened).toContain('ghostpay-sweep-attempt-journal');
    expect(opened).not.toContain('ghostpay-wallet-attempt-journal');
    expect(calls).toContainEqual(['journal', 'readwrite', { durability: 'strict' }]);
  });

  it('abandon by CAS deletes the key; with `previous` it restores the replaced lock', async () => {
    const a = origin.openTab();
    const lock = await a.store.begin(L_A);
    await a.store.abandon(lock);
    expect(journalRecords(await origin.readSnapshot())).toEqual([]);
    expect(a.store.get(CHAIN, OWNER1)).toBeUndefined();
    const first = await a.store.begin(L_A);
    const resigned = await a.store.begin(L_B, first);
    expect(resigned.otherHashes).toEqual([HASH_ORIG]);
    await a.store.abandon(resigned, first);
    expect(journalRecords(await origin.readSnapshot())).toEqual([{ ...first }]);
    expect(a.store.get(CHAIN, OWNER1)).toEqual(first);
  });

  it('abandon leaves a foreign lock', async () => {
    const a = origin.openTab();
    const b = origin.openTab();
    const lock = await a.store.begin(L_A);
    await b.store.resolve(lock, { ...lock, status: 'included' });
    const foreign = await b.store.begin(L_B);
    const before = await origin.readSnapshot();
    await a.store.abandon(lock);
    expect(await origin.readSnapshot()).toBe(before);
    expect(journalRecords(before)).toEqual([{ ...foreign }]);
  });

  it('abandon in tab B does not break tab A', async () => {
    const a = origin.openTab();
    const b = origin.openTab();
    expect(a.store.get(CHAIN, OWNER1)).toBeUndefined();
    const lock = await b.store.begin(L_B);
    expect(a.store.get(CHAIN, OWNER1)).toEqual(lock); // A loaded it from the mirror event
    await b.store.abandon(lock);
    await a.store.refresh();
    expect(a.store.get(CHAIN, OWNER1)).toBeUndefined();
    expect(a.store.isBroken()).toBe(false);
    await expect(a.store.begin(L_A)).resolves.toEqual(L_A);
  });

  it('B resolves then re-begins while A missed the intermediate storage event: A not broken, shows L_B', async () => {
    const a = origin.openTab({ dropEvents: true });
    const b = origin.openTab();
    const first = await a.store.begin(L_A);
    expect(await b.store.resolve(first, { ...first, status: 'included' })).toBe('recorded');
    const next = await b.store.begin(L_B);
    a.deliver(SWEEP_JOURNAL_KEY); // only the last event reaches A
    expect(a.store.get(CHAIN, OWNER1)).toEqual(first); // memory keeps its unresolved lock until the authority decides
    await a.store.refresh();
    expect(a.store.isBroken()).toBe(false);
    expect(a.store.get(CHAIN, OWNER1)).toEqual(next);
  });

  it('tab crash after the IndexedDB commit, before the mirror write: after reload every tab shows the lock (O6)', async () => {
    const a = origin.openTab();
    a.storage.setItem = () => { throw new Error('tab killed'); };
    await expect(a.store.begin(L_A)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(origin.shared.get(SWEEP_JOURNAL_KEY)).toBeUndefined();
    const reloaded = origin.openTab();
    const other = origin.openTab();
    expect(reloaded.store.get(CHAIN, OWNER1)).toBeUndefined();
    await reloaded.store.refresh();
    await other.store.refresh();
    expect(reloaded.store.get(CHAIN, OWNER1)).toEqual(L_A);
    expect(other.store.get(CHAIN, OWNER1)).toEqual(L_A);
    await expect(other.store.begin(L_B)).rejects.toMatchObject({ translation: { key: PENDING } });
  });

  it('a lock removed from the mirror while the snapshot is missing latches broken (vanished-lock rule against the authority)', async () => {
    const a = origin.openTab();
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([L_A]));
    expect(a.store.get(CHAIN, OWNER1)).toEqual(L_A); // hydrated from the mirror; refresh in flight
    origin.shared.delete(SWEEP_JOURNAL_KEY);
    await a.store.refresh();
    expect(a.store.isBroken()).toBe(true);
  });

  it('no navigator.locks: hydrate causes no unhandled rejection and does not latch', async () => {
    const a = origin.openTab({ locks: () => { throw new Error('no Web Locks'); } });
    expect(a.store.get(CHAIN, OWNER1)).toBeUndefined();
    await a.store.refresh();
    expect(a.store.isBroken()).toBe(false);
  });
});

describe('FABLE-P1: fail closed (SI-P1-e)', () => {
  async function seeded(opts?: Parameters<SweepOrigin['openTab']>[0]) {
    const seed = origin.openTab();
    await seed.store.begin(L_A);
    const tab = origin.openTab(opts);
    expect(tab.store.get(CHAIN, OWNER2)).toBeUndefined();
    await tab.store.refresh();
    return { tab, snapshot: await origin.readSnapshot(), mirror: origin.shared.get(SWEEP_JOURNAL_KEY), memory: tab.store.get(CHAIN, OWNER1) };
  }
  async function unchanged(s: Awaited<ReturnType<typeof seeded>>): Promise<void> {
    vi.stubGlobal('indexedDB', origin.indexedDB);
    expect(await origin.readSnapshot()).toBe(s.snapshot);
    expect(origin.shared.get(SWEEP_JOURNAL_KEY)).toBe(s.mirror);
    expect(s.tab.store.get(CHAIN, OWNER1)).toBe(s.memory);
    expect(s.tab.store.get(CHAIN, OWNER2)).toBeUndefined();
  }

  it('no navigator.locks', async () => {
    let missing = false;
    const s = await seeded({ locks: () => { if (missing) throw new Error('no Web Locks'); return origin.locks; } });
    missing = true;
    await expect(s.tab.store.begin(L_OWNER2)).rejects.toMatchObject({ translation: { key: UNREACHABLE } });
    expect(s.tab.store.isBroken()).toBe(false);
    expect(await s.tab.store.resolve(L_A, { ...L_A, status: 'included' })).toBe('unavailable');
    expect(await s.tab.store.discard()).toBe(false);
    await unchanged(s);
  });

  it('lock wait timeout (real bounded browser lock manager)', async () => {
    const { browserAttemptLocks } = await import('./lib/duplicateAttemptJournal');
    const controller = new AbortController();
    vi.stubGlobal('navigator', { locks: origin.locks });
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const s = await seeded({ locks: () => browserAttemptLocks() });
    let release = (): void => undefined;
    const holding = origin.locks.request(LOCK_NAME, () => new Promise<void>((r) => { release = r; }));
    const attempt = s.tab.store.begin(L_OWNER2);
    controller.abort();
    await expect(attempt).rejects.toMatchObject({ translation: { key: UNREACHABLE } });
    release();
    await holding;
    expect(origin.locks.isHeld(LOCK_NAME)).toBe(false);
    expect(s.tab.store.isBroken()).toBe(false);
    await unchanged(s);
    vi.restoreAllMocks();
  });

  for (const event of ['onerror', 'onblocked'] as const) {
    it(`IndexedDB open ${event}`, async () => {
      const s = await seeded();
      const { installOpenFactory } = await import('./test/fakeIndexedDb');
      const factory = installOpenFactory();
      const attempt = s.tab.store.begin(L_OWNER2);
      await vi.waitFor(() => { expect(factory.requests).toHaveLength(1); });
      factory.requests[0]![event]?.();
      await expect(attempt).rejects.toMatchObject({ translation: { key: UNREACHABLE } });
      expect(s.tab.store.isBroken()).toBe(false);
      await unchanged(s);
    });
  }

  it('transaction abort', async () => {
    const s = await seeded();
    const { installOpenFactory, fakeDb } = await import('./test/fakeIndexedDb');
    const factory = installOpenFactory();
    const attempt = s.tab.store.begin(L_OWNER2);
    await vi.waitFor(() => { expect(factory.requests).toHaveLength(1); });
    factory.requests[0]!.result = fakeDb({ getResult: s.snapshot, putError: { name: 'QuotaExceededError' } });
    factory.requests[0]!.onsuccess?.();
    await expect(attempt).rejects.toMatchObject({ translation: { key: UNREACHABLE } });
    expect(s.tab.store.isBroken()).toBe(false);
    await unchanged(s);
  });

  it('malformed snapshot', async () => {
    const s = await seeded();
    await origin.writeSnapshot('{not json');
    const snapshot = await origin.readSnapshot();
    await expect(s.tab.store.begin(L_OWNER2)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(s.tab.store.isBroken()).toBe(true);
    expect(await origin.readSnapshot()).toBe(snapshot);
    expect(origin.shared.get(SWEEP_JOURNAL_KEY)).toBe(s.mirror);
    // Discard works on a malformed snapshot.
    expect(await s.tab.store.discard()).toBe(true);
    expect(await origin.readSnapshot()).toBe('[]');
    expect(s.tab.store.isBroken()).toBe(false);
  });

  it('malformed mirror', async () => {
    const s = await seeded();
    origin.shared.set(SWEEP_JOURNAL_KEY, '{not json');
    await expect(s.tab.store.begin(L_OWNER2)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(s.tab.store.isBroken()).toBe(true);
    expect(await origin.readSnapshot()).toBe(s.snapshot);
    expect(await s.tab.store.discard()).toBe(true);
    expect(origin.shared.has(SWEEP_JOURNAL_KEY)).toBe(false);
  });

  it('reconcile conflict (two unresolved different attempts) writes nothing, latches, and discard clears it', async () => {
    const s = await seeded();
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([{ ...L_A, nonce: 9, expectedHash: HASH_3 }]));
    await expect(s.tab.store.begin(L_OWNER2)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(await origin.readSnapshot()).toBe(s.snapshot);
    expect(s.tab.store.isBroken()).toBe(true);
    expect(await s.tab.store.discard()).toBe(true);
    await expect(s.tab.store.begin(L_B)).resolves.toEqual(L_B);
  });

  it('resolve lock timeout: record unresolved, tab not broken', async () => {
    let missing = false;
    const s = await seeded({ locks: () => { if (missing) throw new Error('timeout'); return origin.locks; } });
    missing = true;
    expect(await s.tab.store.resolve(L_A, { ...L_A, status: 'included' })).toBe('unavailable');
    expect(s.tab.store.isBroken()).toBe(false);
    expect(journalRecords(await origin.readSnapshot())).toEqual([{ ...L_A }]);
  });
});
