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
    // A same-nonce retry now retains A's hash (HD-4). Use the next nonce for an independent attempt.
    const fresh = await settle(() => b.store.begin({ ...L_B, nonce: 1 }));
    expect(fresh).toEqual({ ...L_B, nonce: 1 });
    const late = await settle(() => a.store.resolve(from, { ...from, status: 'reverted' }));
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([{ ...fresh }]);
    expect(journalRecords(await origin.readSnapshot())).toEqual([{ ...fresh }]);
    // Tab A's mirror still shows its own unresolved lock while the authority holds B's: FABLE-P1 conflict scope (b).
    // Nothing is written; A refuses every journal operation until it reloads or the user discards after review.
    expect(late).toBe('unavailable');
    expect(a.store.isBroken()).toBe(true);
  });

  it('a lagging resolve cannot release a same-nonce successor that retains the old hash', async () => {
    const a = origin.openTab({ lagging: true });
    const b = origin.openTab();
    const from = await a.store.begin(L_A);
    expect(await b.store.resolve(from, { ...from, status: 'included' })).toBe('recorded');
    const successor = await b.store.begin(L_B);
    expect(successor).toEqual({ ...L_B, otherHashes: [HASH_ORIG] });
    expect(await a.store.resolve(from, { ...from, status: 'reverted' })).toBe('changed');
    expect(a.store.isBroken()).toBe(false);
    expect(a.store.get(CHAIN, OWNER1)).toEqual(successor);
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([successor]);
    expect(journalRecords(await origin.readSnapshot())).toEqual([successor]);
    await expect(a.store.begin(L_A)).rejects.toMatchObject({ translation: { key: PENDING } });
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

  it.each(['storage', 'legacy'] as const)('keeps a pending %s lock written by an older build during admission', async (copy) => {
    const a = origin.openTab();
    expect(a.store.get(CHAIN, OWNER1)).toBeUndefined();
    await a.store.waitForRefresh();
    const pending = JSON.stringify([L_OWNER2]);
    a[copy].setItem(SWEEP_JOURNAL_KEY, '[]');
    // The transaction opens after both copies were read. The older build does not use our Web Lock.
    const open = origin.indexedDB.open.bind(origin.indexedDB);
    vi.spyOn(origin.indexedDB, 'open').mockImplementationOnce((name, version) => {
      const request = open(name, version);
      a[copy].setItem(SWEEP_JOURNAL_KEY, pending);
      return request;
    });
    await expect(a.store.begin(L_A)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(a.store.problem()).toBe('write-failed');
    expect(a[copy].getItem(SWEEP_JOURNAL_KEY)).toBe(pending);
    expect(journalRecords(await origin.readSnapshot())).toEqual([L_A]);
    expect(await a.store.retryRead()).toBe(true);
    expect(journalRecords(await origin.readSnapshot())).toEqual([L_A, L_OWNER2]);
    await expect(a.store.begin(L_OWNER2)).rejects.toMatchObject({ translation: { key: PENDING } });
  });

  it('keeps pending evidence written during discard and reconciles it on a fresh review', async () => {
    const a = origin.openTab();
    a.storage.setItem(SWEEP_JOURNAL_KEY, 'corrupt');
    expect(a.store.isBroken()).toBe(true);
    await a.store.waitForRefresh();
    const pending = JSON.stringify([L_OWNER2]);
    const open = origin.indexedDB.open.bind(origin.indexedDB);
    vi.spyOn(origin.indexedDB, 'open').mockImplementationOnce((name, version) => {
      const request = open(name, version);
      a.storage.setItem(SWEEP_JOURNAL_KEY, pending);
      return request;
    });
    expect(await a.store.discard()).toBeUndefined();
    expect(a.store.isBroken()).toBe(true);
    expect(a.storage.getItem(SWEEP_JOURNAL_KEY)).toBe(pending);
    expect(await a.store.discard()).toEqual({ kept: 1 });
    expect(journalRecords(await origin.readSnapshot())).toEqual([L_OWNER2]);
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

  it('sweep transaction opens (journal, readwrite, { durability: strict }) on ghostpay-wallet-attempt-journal', async () => {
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
    expect(opened).toContain('ghostpay-wallet-attempt-journal');
    expect(opened).not.toContain('ghostpay-sweep-attempt-journal');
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

  it('a status check whose session or RPC changed while waiting to commit cannot release the pending lock', async () => {
    const a = origin.openTab();
    const held = await a.store.begin(L_A);
    let current = true;
    const resolving = a.store.resolve(held, { ...held, status: 'included' }, () => current);
    current = false;
    expect(await resolving).toBe('changed');
    expect(journalRecords(await origin.readSnapshot())).toEqual([L_A]);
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

  it('B resolves then begins at the next nonce while A missed the intermediate storage event', async () => {
    const a = origin.openTab({ dropEvents: true });
    const b = origin.openTab();
    const first = await a.store.begin(L_A);
    expect(await b.store.resolve(first, { ...first, status: 'included' })).toBe('recorded');
    const next = await b.store.begin({ ...L_B, nonce: 1 });
    expect(next).toEqual({ ...L_B, nonce: 1 });
    a.deliver(SWEEP_JOURNAL_KEY); // only the last event reaches A
    expect(a.store.get(CHAIN, OWNER1)).toEqual(first); // memory keeps its unresolved lock until the authority decides
    await a.store.refresh();
    expect(a.store.isBroken()).toBe(false);
    expect(a.store.get(CHAIN, OWNER1)).toEqual(next);
  });

  it('a same-nonce successor arriving without the intermediate event must keep every held hash', async () => {
    const a = origin.openTab({ dropEvents: true });
    const b = origin.openTab();
    const first = await a.store.begin(L_A);
    expect(await b.store.resolve(first, { ...first, status: 'included' })).toBe('recorded');
    const next = await b.store.begin(L_B);
    expect(next).toEqual({ ...L_B, otherHashes: [HASH_ORIG] });
    a.deliver(SWEEP_JOURNAL_KEY);
    expect(a.store.get(CHAIN, OWNER1)).toEqual(next);
    // A stale mirror writer kept the latest hash but lost its predecessor. With IndexedDB evicted,
    // the in-memory copy is now the only remaining evidence of the original transaction.
    const empty = createSweepOrigin();
    vi.stubGlobal('indexedDB', empty.indexedDB);
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([L_B]));
    a.deliver(SWEEP_JOURNAL_KEY);
    expect(a.store.get(CHAIN, OWNER1)).toEqual(next);
    await a.store.refresh();
    expect(a.store.isBroken()).toBe(true);
    expect(a.store.get(CHAIN, OWNER1)).toEqual(next);
    expect(await empty.readSnapshot()).toBeUndefined();
    await expect(a.store.begin(L_A)).rejects.toMatchObject({ translation: { key: INVALID } });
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

  it('keeps wallet and sweep rows isolated across an upgrade to guarded payment imports', async () => {
    const { enablePaymentGuards, updateJournalSnapshot, readJournalCopies } = await import('./lib/attemptJournalStorage');
    const a = origin.openTab();
    await a.store.begin(L_A);
    await enablePaymentGuards();
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: 'wallet data', dismissed: 'wallet guard' }));
    await expect(a.store.begin(L_B)).rejects.toMatchObject({ translation: { key: PENDING } });
    await a.store.begin(L_OWNER2);
    expect(await readJournalCopies()).toEqual({ snapshot: 'wallet data', dismissed: 'wallet guard' });
    expect(journalRecords(await origin.readSnapshot())).toEqual([L_A, L_OWNER2]);
  });

  it('refuses to sign after eviction of both durable copies without needing a storage event', async () => {
    const a = origin.openTab();
    await a.store.begin(L_A);
    vi.stubGlobal('indexedDB', createSweepOrigin().indexedDB);
    origin.shared.delete(SWEEP_JOURNAL_KEY);
    await expect(a.store.begin(L_B)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(a.store.isBroken()).toBe(true);
  });

  it.each([
    ['stale status', { ...L_B, otherHashes: [HASH_ORIG] }],
    ['missing replacement hash', { ...L_B, status: 'submitted' }],
    ['stale status and missing replacement hash', L_B],
    ['unconfirmed resolution', { ...L_B, status: 'included', otherHashes: [HASH_ORIG] }],
  ] as const)('keeps submitted evidence through refresh and discard after snapshot eviction with %s', async (_reason, mirror) => {
    const a = origin.openTab();
    const initial = await a.store.begin(L_A);
    const submitted = await a.store.begin({ ...L_B, status: 'submitted' }, initial);
    expect(submitted.otherHashes).toEqual([HASH_ORIG]);

    const fresh = createSweepOrigin();
    vi.stubGlobal('indexedDB', fresh.indexedDB);
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([mirror]));
    a.deliver(SWEEP_JOURNAL_KEY);
    await a.store.waitForRefresh();
    expect(a.store.get(CHAIN, OWNER1)).toEqual(submitted);
    expect(a.store.isBroken()).toBe(true);
    expect(await fresh.readSnapshot()).toBeUndefined();

    expect(await a.store.discard()).toEqual({ kept: 1 });
    expect(journalRecords(await fresh.readSnapshot())).toEqual([submitted]);
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([submitted]);
    await expect(a.store.begin(L_A)).rejects.toMatchObject({ translation: { key: PENDING } });
  });

  it('rebuilds an evicted snapshot from a submitted successor retaining all known hashes', async () => {
    const a = origin.openTab();
    await a.store.begin(L_A);
    const fresh = createSweepOrigin();
    vi.stubGlobal('indexedDB', fresh.indexedDB);
    const successor = { ...L_B, status: 'submitted', otherHashes: [HASH_ORIG] };
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([successor]));
    a.deliver(SWEEP_JOURNAL_KEY);
    await a.store.waitForRefresh();
    expect(a.store.isBroken()).toBe(false);
    expect(a.store.get(CHAIN, OWNER1)).toEqual(successor);
    expect(journalRecords(await fresh.readSnapshot())).toEqual([successor]);
  });

  it('a lock removed from the mirror while the snapshot is missing latches broken (vanished-lock rule against the authority)', async () => {
    const a = origin.openTab();
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([L_A]));
    expect(a.store.get(CHAIN, OWNER1)).toEqual(L_A); // hydrated from the mirror; refresh in flight
    origin.shared.delete(SWEEP_JOURNAL_KEY);
    await a.store.refresh();
    expect(a.store.isBroken()).toBe(true);
    // The refresh aborted: nothing without the lock was committed.
    expect(await origin.readSnapshot()).toBeUndefined();
  });

  it('begin resolves only after the transaction oncomplete fired (O3, deferred commit)', async () => {
    const real = origin.indexedDB;
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    let gated = 0;
    const wrapDb = (db: IDBDatabase): IDBDatabase => new Proxy(db, {
      get(d, p) {
        if (p === 'transaction') {
          return (...args: unknown[]) => {
            const tx = (d.transaction as (...x: unknown[]) => IDBTransaction)(...args);
            let handler: (() => void) | null = null;
            Object.defineProperty(tx, 'oncomplete', {
              configurable: true,
              set(fn: (() => void) | null) { handler = fn; },
              get() { return () => { gated += 1; void gate.then(() => handler?.()); }; },
            });
            return tx;
          };
        }
        const v = Reflect.get(d, p) as unknown;
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(d) : v;
      },
    });
    vi.stubGlobal('indexedDB', {
      open(name: string, version?: number) {
        const request = real.open(name, version);
        return new Proxy(request, { get(t, p) { return p === 'result' ? wrapDb(t.result) : Reflect.get(t, p) as unknown; }, set(t, p, v) { return Reflect.set(t, p, v); } });
      },
    });
    const a = origin.openTab({ locks: () => origin.locks });
    let settled = false;
    const begun = a.store.begin(L_A).then((l) => { settled = true; return l; });
    await vi.waitFor(() => { expect(gated).toBeGreaterThan(0); });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    release();
    await expect(begun).resolves.toEqual(L_A);
  });

  it('abandon without `previous` restores the resolved record the lock replaced', async () => {
    const a = origin.openTab();
    await a.store.begin(L_A);
    expect(await a.store.resolve(L_A, { ...L_A, status: 'included' })).toBe('recorded');
    const lock = await a.store.begin(L_B);
    await a.store.abandon(lock);
    expect(journalRecords(await origin.readSnapshot())).toEqual([{ ...L_A, status: 'included' }]);
  });

  it('caps: 64 unresolved locks refuse a 65th with the too-many key without latching; a resolved record is evicted first', async () => {
    const a = origin.openTab();
    const owner = (i: number): `0x${string}` => `0x${(i + 1).toString(16).padStart(40, '0')}`;
    for (let i = 0; i < 64; i += 1) await a.store.begin({ chainId: CHAIN, owner: owner(i), nonce: i, expectedHash: `0x${(i + 1).toString(16).padStart(64, '0')}`, status: 'unknown-after-handoff' });
    const extra: SweepLock = { chainId: CHAIN, owner: owner(100), nonce: 1, expectedHash: HASH_3, status: 'unknown-after-handoff' };
    await expect(a.store.begin(extra)).rejects.toMatchObject({ translation: { key: 'error.sweepAttemptJournal.tooManySweepsAreStillPendingInThisTabCheck' } });
    expect(a.store.isBroken()).toBe(false);
    const first = a.store.get(CHAIN, owner(0))!;
    expect(await a.store.resolve(first, { ...first, status: 'included' })).toBe('recorded');
    await a.store.begin(extra);
    const keys = journalKeys(await origin.readSnapshot());
    expect(keys).toHaveLength(64);
    expect(keys).not.toContain(`${String(CHAIN)}:${owner(0)}`);
    expect(keys).toContain(`${String(CHAIN)}:${owner(100)}`);
  });

  it('discard returns undefined and deletes nothing when IndexedDB cannot be opened', async () => {
    const a = origin.openTab();
    await a.store.begin(L_A);
    const { installOpenFactory } = await import('./test/fakeIndexedDb');
    const factory = installOpenFactory();
    const discarding = a.store.discard();
    await vi.waitFor(() => { expect(factory.requests).toHaveLength(1); });
    factory.requests[0]!.onerror?.();
    expect(await discarding).toBeUndefined();
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([{ ...L_A }]);
    vi.stubGlobal('indexedDB', origin.indexedDB);
    expect(journalRecords(await origin.readSnapshot())).toEqual([{ ...L_A }]);
  });

  it('an unresolved mirror lock over a resolved snapshot record re-blocks, and a status-check resolve clears it', async () => {
    const a = origin.openTab();
    await a.store.begin(L_A);
    await a.store.resolve(L_A, { ...L_A, status: 'included' });
    const oldBuild: SweepLock = { ...L_A, nonce: 1, expectedHash: HASH_3 };
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([oldBuild]));
    await expect(a.store.begin(L_B)).rejects.toMatchObject({ translation: { key: PENDING } });
    expect(await a.store.resolve(oldBuild, { ...oldBuild, status: 'replaced' })).toBe('recorded');
    await expect(a.store.begin(L_B)).resolves.toEqual(L_B);
  });

  it('no navigator.locks: hydrate causes no unhandled rejection and does not latch', async () => {
    const a = origin.openTab({ locks: () => { throw new Error('no Web Locks'); } });
    expect(a.store.get(CHAIN, OWNER1)).toBeUndefined();
    await a.store.refresh();
    expect(a.store.isBroken()).toBe(false);
  });

  it('record() under an unreachable store never latches broken (R1/B3)', async () => {
    const a = origin.openTab({ locks: () => { throw new Error('no Web Locks'); } });
    await a.store.record(L_A);
    expect(a.store.isBroken()).toBe(false);
    expect(a.store.get(CHAIN, OWNER1)).toBeUndefined();
    expect(await origin.readSnapshot()).toBeUndefined();
  });

  it('hydrate defers subscriber notifications via a microtask (never notifies synchronously during getSnapshot)', async () => {
    const a = origin.openTab();
    await a.store.begin(L_A);
    let syncCalls = 0;
    let inGet = false;
    let totalCalls = 0;
    const unsub = a.store.subscribe(() => {
      totalCalls += 1;
      if (inGet) syncCalls += 1;
    });
    a.store.reset({ keepStorage: true });
    inGet = true;
    expect(a.store.get(CHAIN, OWNER1)).toEqual(L_A);
    inGet = false;
    expect(syncCalls).toBe(0);
    await Promise.resolve();
    expect(totalCalls).toBeGreaterThan(0);
    unsub();
  });

  it('refresh coalesces concurrent calls and reset during an in-flight refresh drops stale apply', async () => {
    const a = origin.openTab();
    const b = origin.openTab();
    await a.store.refresh();
    const holdLock = async (): Promise<{ release: () => void; done: Promise<void> }> => {
      let entered!: () => void;
      const ready = new Promise<void>((r) => { entered = r; });
      let release!: () => void;
      const done = origin.locks.request(LOCK_NAME, () => new Promise<void>((r) => { release = r; entered(); }));
      await ready;
      return { release, done };
    };
    const h1 = await holdLock();
    const before = origin.locks.granted(LOCK_NAME);
    const p1 = a.store.refresh();
    const p2 = a.store.refresh();
    expect(p2).toBe(p1);
    h1.release();
    await h1.done;
    await p1;
    // One in-flight refresh plus one coalesced re-run (not unbounded).
    expect(origin.locks.granted(LOCK_NAME) - before).toBe(2);

    // Reset while a refresh is queued on the lock: the old generation's result must not land in memory.
    await b.store.begin(L_A);
    const h2 = await holdLock();
    const stale = a.store.refresh();
    a.store.reset(); // clears the mirror & increments generation, preserving the shared durable database
    h2.release();
    await h2.done;
    await stale;
    expect(a.store.get(CHAIN, OWNER1)).toBeUndefined();
    await a.store.refresh();
    expect(a.store.get(CHAIN, OWNER1)).toEqual(L_A);
  });

  it('two store instances driving real directSweep for the same owner broadcast exactly once', async () => {
    const { deriveStealthPayment } = await import('@ghostpay/core-crypto');
    const { encodeAbiParameters, keccak256 } = await import('viem/utils');
    const { clearSession, generateSession } = await import('./lib/session');
    const { directSweep, OP_STACK_GAS_PRICE_ORACLE } = await import('./lib/sweep');
    const { fakeManifest } = await import('./test/fakeManifest');
    const { mockRpc } = await import('./test/mockRpc');

    const pub = generateSession();
    try {
      const p = deriveStealthPayment(pub.metaAddress);
      const target = {
        chainId: CHAIN,
        token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const,
        owner: p.stealthAddress,
        announcement: {
          schemeId: 1n,
          stealthAddress: p.stealthAddress,
          ephemeralPublicKey: `0x${Array.from(p.ephemeralPublicKey, (b) => b.toString(16).padStart(2, '0')).join('')}` as const,
          metadata: `0x${Array.from(p.viewTag, (b) => b.toString(16).padStart(2, '0')).join('')}` as const,
        },
      };
      const sendSpy = vi.fn((raw: `0x${string}`) => Promise.resolve(keccak256(raw)));
      const noFee = encodeAbiParameters([{ type: 'uint256' }], [0n]);
      const base = mockRpc(CHAIN, (method, params) => {
        switch (method) {
          case 'eth_gasPrice': return '0x3b9aca00';
          case 'eth_getTransactionCount': return '0x0';
          case 'eth_getBalance': return `0x${(10n ** 17n).toString(16)}`;
          case 'eth_estimateGas': return '0xc350';
          case 'eth_call':
            return (params[0] as { to?: unknown } | undefined)?.to === OP_STACK_GAS_PRICE_ORACLE ? noFee : `0x${'0'.repeat(63)}1`;
          default: throw new Error(method);
        }
      });
      const rpc = {
        ...base,
        request: (m: string, params: readonly unknown[]): Promise<unknown> =>
          (m === 'eth_sendRawTransaction' ? sendSpy(params[0] as `0x${string}`) : base.request(m, params)),
      };
      const manifest = fakeManifest(CHAIN);
      const a = origin.openTab();
      const b = origin.openTab({ lagging: true });
      expect(b.store.get(CHAIN, p.stealthAddress)).toBeUndefined();
      const runOn = (store: typeof a.store) => directSweep({
        target,
        manifest,
        destination: OWNER2,
        amount: 777n,
        rpc,
        nowSeconds: 1_800_000_000,
        onBeforeHandoff: async (attempt) => { await store.begin(attempt); },
      });
      const results = await Promise.allSettled([runOn(a.store), runOn(b.store)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.map(keyOf).filter((k) => k !== undefined)).toEqual([PENDING]);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      const snapshot = journalRecords(await origin.readSnapshot());
      expect(snapshot).toHaveLength(1);
      expect(snapshot[0]).toMatchObject({ chainId: CHAIN, owner: p.stealthAddress, nonce: 0, status: 'unknown-after-handoff' });
    } finally {
      clearSession();
    }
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
    expect(await s.tab.store.discard()).toBeUndefined();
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
    factory.requests[0]!.result = fakeDb({ keys: ['sweep-attempts'], getResult: s.snapshot, putError: { name: 'QuotaExceededError' } });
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
    expect(await s.tab.store.discard()).toEqual({ kept: 1 });
    expect(journalRecords(await origin.readSnapshot())).toEqual([L_A]);
    expect(s.tab.store.isBroken()).toBe(false);
  });

  it('malformed mirror', async () => {
    const s = await seeded();
    origin.shared.set(SWEEP_JOURNAL_KEY, '{not json');
    await expect(s.tab.store.begin(L_OWNER2)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(s.tab.store.isBroken()).toBe(true);
    expect(await origin.readSnapshot()).toBe(s.snapshot);
    expect(await s.tab.store.discard()).toEqual({ kept: 1 });
    expect(journalRecords(origin.shared.get(SWEEP_JOURNAL_KEY))).toEqual([L_A]);
  });

  it.each(['storage', 'legacy'] as const)('keeps all copies and signing disabled when the pending %s nonce cannot fit alongside the authoritative one', async (copy) => {
    const s = await seeded();
    const conflict = JSON.stringify([{ ...L_A, nonce: 9, expectedHash: HASH_3 }]);
    s.tab[copy].setItem(SWEEP_JOURNAL_KEY, conflict);
    const mirror = s.tab.storage.getItem(SWEEP_JOURNAL_KEY);
    const legacy = s.tab.legacy.getItem(SWEEP_JOURNAL_KEY);
    await expect(s.tab.store.begin(L_OWNER2)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(await origin.readSnapshot()).toBe(s.snapshot);
    expect(s.tab.store.isBroken()).toBe(true);
    expect(await s.tab.store.discard()).toBeUndefined();
    expect(s.tab.store.isBroken()).toBe(true);
    expect(await origin.readSnapshot()).toBe(s.snapshot);
    expect(s.tab.storage.getItem(SWEEP_JOURNAL_KEY)).toBe(mirror);
    expect(s.tab.legacy.getItem(SWEEP_JOURNAL_KEY)).toBe(legacy);
    await expect(s.tab.store.begin(L_B)).rejects.toMatchObject({ translation: { key: INVALID } });
  });

  it('a same-nonce reconcile conflict writes nothing, latches, and discard combines the hashes', async () => {
    const s = await seeded();
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([{ ...L_A, expectedHash: HASH_3 }]));
    await expect(s.tab.store.begin(L_OWNER2)).rejects.toMatchObject({ translation: { key: INVALID } });
    expect(await origin.readSnapshot()).toBe(s.snapshot);
    expect(s.tab.store.isBroken()).toBe(true);
    expect(await s.tab.store.discard()).toEqual({ kept: 1 });
    expect(journalRecords(await origin.readSnapshot())).toEqual([{ ...L_A, otherHashes: [HASH_3] }]);
    await expect(s.tab.store.begin(L_B)).rejects.toMatchObject({ translation: { key: PENDING } });
  });

  it('resolve lock timeout: record unresolved, tab not broken', async () => {
    let missing = false;
    const s = await seeded({ locks: () => { if (missing) throw new Error('timeout'); return origin.locks; } });
    missing = true;
    expect(await s.tab.store.resolve(L_A, { ...L_A, status: 'included' })).toBe('unavailable');
    expect(s.tab.store.isBroken()).toBe(false);
    expect(journalRecords(await origin.readSnapshot())).toEqual([{ ...L_A }]);
  });

  it('evicted IDB recovery never downgrades a held submitted lock or releases it to a resolved mirror', async () => {
    const tab = origin.openTab();
    const unknown = await tab.store.begin(L_A);
    const submitted: SweepLock = { ...unknown, status: 'submitted' };
    // Simulate a committed submitted resolution whose mirror write failed, leaving the mirror at unknown-after-handoff.
    const setItem = tab.storage.setItem.bind(tab.storage);
    const failOnce = vi.spyOn(tab.storage, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
    expect(await tab.store.resolve(unknown, submitted)).toBe('unavailable');
    failOnce.mockRestore();
    expect(tab.store.problem()).toBe('write-failed');
    expect(tab.store.get(CHAIN, OWNER1)).toEqual(submitted);
    // Simulate IndexedDB eviction while localStorage still holds the stale unknown-after-handoff record.
    vi.stubGlobal('indexedDB', createSweepOrigin().indexedDB);
    expect(await tab.store.retryRead()).toBe(false);
    expect(tab.store.isBroken()).toBe(true);
    expect(tab.store.get(CHAIN, OWNER1)).toEqual(submitted);
    // A resolved mirror entry for the same attempt also must not unlatch or release the held submitted lock.
    setItem(SWEEP_JOURNAL_KEY, JSON.stringify([{ ...unknown, status: 'included' }]));
    tab.store.handleStorageEvent(SWEEP_JOURNAL_KEY);
    expect(tab.store.get(CHAIN, OWNER1)).toEqual(submitted);
    expect(await tab.store.retryRead()).toBe(false);
    expect(tab.store.isBroken()).toBe(true);
  });

  it('evicted IDB recovery never drops expectedHash on a held relayed submitted lock', async () => {
    const relayedUnknown: SweepLock = {
      chainId: CHAIN,
      owner: OWNER2,
      status: 'unknown-after-handoff',
      order: { relayer: OWNER1, nonce: 1n, deadline: 1_900_000_000 },
    };
    const relayedSubmitted: SweepLock = { ...relayedUnknown, status: 'submitted', expectedHash: HASH_ORIG };
    const tab = origin.openTab();
    const held = await tab.store.begin(relayedUnknown);
    const failOnce = vi.spyOn(tab.storage, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
    expect(await tab.store.resolve(held, relayedSubmitted)).toBe('unavailable');
    failOnce.mockRestore();
    expect(tab.store.get(CHAIN, OWNER2)).toEqual(relayedSubmitted);
    vi.stubGlobal('indexedDB', createSweepOrigin().indexedDB);
    expect(await tab.store.retryRead()).toBe(false);
    expect(tab.store.isBroken()).toBe(true);
    expect(tab.store.get(CHAIN, OWNER2)).toEqual(relayedSubmitted);
  });
});
