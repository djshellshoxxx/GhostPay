// @vitest-environment jsdom
/**
 * LATE-M1: the reconciliation-vault presence marker and the per-scope lock that serializes a scan's "no vault" checkpoint
 * with every first vault write (review 7215494772 on #742). Two "tabs" are modelled as two tracked stores over one shared
 * vault store, one shared localStorage-like slot map and one shared exclusive lock manager.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReconciliationVaultStore } from '@ghostpay/ux-vault/portable';
import { checkpointSlot } from './scanCursorSlot';
import {
  FALLBACK_HOLD_MS,
  MARKER_SETTLE_MS,
  RECONCILIATION_PRESENCE_LOCK_PREFIX,
  RECONCILIATION_PRESENCE_PREFIX,
  authorizeWithoutVault,
  createCheckpointGate,
  gateCheckpoints,
  presenceContext,
  readPresence,
  trackReconciliationPresence,
  type PresenceContext,
  type PresenceStorage,
} from './reconciliationPresence';
import { createTestLocks, type TestLockManager } from '../test/locks';

const KEY = 'scope-key';
const viewingKey = (): Uint8Array => new Uint8Array(32).fill(7);

function memoryStorage(): PresenceStorage & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
  };
}

/** A vault store whose reads can be paused, so a read result can be made stale before its caller continues. */
function vaultStore() {
  let value: string | null = null;
  const pausedReads: (() => void)[] = [];
  let pauseReads = 0;
  const casHooks: (() => void)[] = [];
  const store: ReconciliationVaultStore & {
    value: () => string | null; set: (v: string | null) => void; pauseNextRead: () => void; releaseRead: () => void;
    onCas: (hook: () => void) => void; casCalls: number;
  } = {
    casCalls: 0,
    read: () => {
      const seen = value;
      if (pauseReads > 0) {
        pauseReads -= 1;
        return new Promise((resolve) => { pausedReads.push(() => { resolve(seen); }); });
      }
      return Promise.resolve(seen);
    },
    compareAndSwap: (_key, expected, next, guard) => {
      store.casCalls += 1;
      guard();
      for (const hook of casHooks) hook();
      if (value !== expected) return Promise.resolve(false);
      value = next;
      return Promise.resolve(true);
    },
    value: () => value,
    set: (v) => { value = v; },
    pauseNextRead: () => { pauseReads += 1; },
    releaseRead: () => { pausedReads.shift()?.(); },
    onCas: (hook) => { casHooks.push(hook); },
  };
  return store;
}

interface World {
  readonly storage: ReturnType<typeof memoryStorage>;
  readonly locks: TestLockManager;
  readonly vault: ReturnType<typeof vaultStore>;
  readonly ctx: PresenceContext;
}
function world(over: Partial<Pick<PresenceContext, 'locks' | 'storage'>> = {}): World {
  const storage = memoryStorage();
  const locks = createTestLocks();
  const ctx = presenceContext(viewingKey(), 84532, 'seller', 'storage' in over ? over.storage : storage, 'locks' in over ? over.locks : locks);
  return { storage, locks, vault: vaultStore(), ctx };
}
const ticks = async (n = 20): Promise<void> => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };
const macrotask = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });
const noGuard = (): void => undefined;

afterEach(() => { vi.useRealTimers(); });

describe('presence slot and lock names (LATE-M1)', () => {
  it('derive from the viewing key under their own label, never the checkpoint slot, the key id or the chain in clear', () => {
    const ctx = presenceContext(viewingKey(), 84532, 'seller-key-id', memoryStorage(), createTestLocks());
    expect(ctx.slot.startsWith(RECONCILIATION_PRESENCE_PREFIX)).toBe(true);
    expect(ctx.lockName.startsWith(RECONCILIATION_PRESENCE_LOCK_PREFIX)).toBe(true);
    const hash = ctx.slot.slice(RECONCILIATION_PRESENCE_PREFIX.length);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(ctx.lockName.slice(RECONCILIATION_PRESENCE_LOCK_PREFIX.length)).toBe(hash);
    expect(checkpointSlot(viewingKey(), 84532, 'seller-key-id')).not.toContain(hash);
    for (const name of [ctx.slot, ctx.lockName]) { expect(name).not.toContain('seller-key-id'); expect(name).not.toContain('84532'); }
    expect(presenceContext(viewingKey(), 1, 'seller-key-id', memoryStorage(), undefined).slot).not.toBe(ctx.slot);
    expect(() => presenceContext(new Uint8Array(31), 1, 'x', undefined, undefined)).toThrow();
  });

  it.each([
    [null, 'unknown'], ['absent', 'absent'], ['present', 'present'], ['ABSENT', 'unknown'], ['', 'unknown'],
  ] as const)('reads %j as %s', (stored, expected) => {
    const { ctx, storage } = world();
    if (stored !== null) storage.setItem(ctx.slot, stored);
    expect(readPresence(ctx)).toBe(expected);
  });

  it('reads unknown when the slot cannot be read or there is no storage', () => {
    const { ctx } = world({ storage: { getItem: () => { throw new Error('denied'); }, setItem: noGuard, removeItem: noGuard } });
    expect(readPresence(ctx)).toBe('unknown');
    expect(readPresence(world({ storage: undefined }).ctx)).toBe('unknown');
  });
});

describe('recording what reads find (LATE-M1)', () => {
  it('records absent only from a read repeated under the scope lock, and only once', async () => {
    const { ctx, storage, locks, vault } = world();
    const tracked = trackReconciliationPresence(vault, ctx);
    await expect(tracked.read(KEY)).resolves.toBeNull();
    expect(storage.getItem(ctx.slot)).toBe('absent');
    expect(locks.granted(ctx.lockName)).toBe(1);
    await tracked.read(KEY);
    expect(locks.granted(ctx.lockName)).toBe(1);
  });

  it('records present when a vault is read, including a vault an older build wrote without any marker', async () => {
    const { ctx, storage, vault } = world();
    vault.set('ciphertext');
    await expect(trackReconciliationPresence(vault, ctx).read(KEY)).resolves.toBe('ciphertext');
    expect(storage.getItem(ctx.slot)).toBe('present');
  });

  it('never moves present back to absent, even when the vault reads empty (deleted outside the app)', async () => {
    const { ctx, storage, vault } = world();
    storage.setItem(ctx.slot, 'present');
    await trackReconciliationPresence(vault, ctx).read(KEY);
    expect(storage.getItem(ctx.slot)).toBe('present');
  });

  it('a stale empty read racing another tab\'s first write ends present, never absent', async () => {
    const { ctx, storage, locks, vault } = world();
    const tabA = trackReconciliationPresence(vault, ctx);
    // Tab B is inside its first write: it holds the scope lock and has not committed yet.
    let commit = (): void => undefined;
    const tabB = locks.request(ctx.lockName, () => new Promise<void>((resolve) => {
      commit = () => { storage.setItem(ctx.slot, 'present'); vault.set('created'); resolve(); };
    }));
    await ticks();
    storage.map.delete(ctx.slot); // tab A's view of the slot is still unset (stale)
    const reading = tabA.read(KEY); // sees the empty store and waits for the lock to record absent
    await macrotask();
    expect(storage.getItem(ctx.slot)).toBeNull();
    commit();
    await tabB;
    storage.map.delete(ctx.slot); // even if tab B's marker has not reached tab A, A's locked re-read sees the vault
    await expect(reading).resolves.toBeNull(); // the caller's own view is stale; its next write is a CAS and fails
    expect(storage.getItem(ctx.slot)).toBe('present');
    expect(locks.granted(ctx.lockName)).toBe(2);
  });

  it('leaves the slot unknown when it cannot take the lock in time, and without Web Locks', async () => {
    const timedOut = { request: () => Promise.reject(new DOMException('The lock request was aborted.', 'AbortError')) };
    const busy = world({ locks: timedOut });
    await expect(trackReconciliationPresence(busy.vault, busy.ctx).read(KEY)).resolves.toBeNull();
    expect(busy.storage.getItem(busy.ctx.slot)).toBeNull();

    const none = world({ locks: undefined });
    await trackReconciliationPresence(none.vault, none.ctx).read(KEY);
    expect(none.storage.getItem(none.ctx.slot)).toBeNull();
  });

  it('a read failure records nothing and is reported unchanged', async () => {
    const { ctx, storage, vault } = world();
    const failing: ReconciliationVaultStore = { ...vault, read: () => Promise.reject(new Error('open failed')) };
    await expect(trackReconciliationPresence(failing, ctx).read(KEY)).rejects.toThrow('open failed');
    expect(storage.getItem(ctx.slot)).toBeNull();
  });
});

describe('announcing a vault before it can exist (LATE-M1)', () => {
  it('a first write records present under the scope lock before the vault is committed', async () => {
    const { ctx, storage, locks, vault } = world();
    storage.setItem(ctx.slot, 'absent');
    const seen: unknown[] = [];
    vault.onCas(() => { seen.push(storage.getItem(ctx.slot), locks.isHeld(ctx.lockName)); });
    await expect(trackReconciliationPresence(vault, ctx).compareAndSwap(KEY, null, 'v1', noGuard)).resolves.toBe(true);
    expect(seen).toEqual(['present', true]);
  });

  it('a later write keeps or restores present without the lock', async () => {
    const { ctx, storage, locks, vault } = world();
    vault.set('v1');
    storage.setItem(ctx.slot, 'absent'); // only an older build's write after an earlier empty read could leave this
    await expect(trackReconciliationPresence(vault, ctx).compareAndSwap(KEY, 'v1', 'v2', noGuard)).resolves.toBe(true);
    expect(storage.getItem(ctx.slot)).toBe('present');
    expect(locks.granted(ctx.lockName)).toBe(0);
  });

  it('refuses the write when the slot might still read absent afterwards', async () => {
    const stuck: PresenceStorage = { getItem: () => 'absent', setItem: () => { throw new Error('quota'); }, removeItem: () => { throw new Error('quota'); } };
    const { ctx, vault } = world({ storage: stuck });
    await expect(trackReconciliationPresence(vault, ctx).compareAndSwap(KEY, null, 'v1', noGuard)).rejects.toThrow();
    expect(vault.casCalls).toBe(0);
    expect(vault.value()).toBeNull();
  });

  it('removes an unwritable absent slot so it reads unknown, then writes', async () => {
    const map = new Map<string, string>();
    const storage: PresenceStorage = {
      getItem: (k) => map.get(k) ?? null, setItem: () => { throw new Error('quota'); }, removeItem: (k) => { map.delete(k); },
    };
    const { ctx, vault } = world({ storage });
    map.set(ctx.slot, 'absent');
    await expect(trackReconciliationPresence(vault, ctx).compareAndSwap(KEY, null, 'v1', noGuard)).resolves.toBe(true);
    expect(map.has(ctx.slot)).toBe(false); // stored as unknown; this page also remembers the vault it wrote
    expect(readPresence(ctx)).toBe('present');
  });

  it('a page that saw a vault never grants without one, even if the browser cannot store present', async () => {
    const map = new Map<string, string>();
    const storage: PresenceStorage = {
      getItem: (k) => map.get(k) ?? null, setItem: () => { throw new Error('quota'); }, removeItem: () => { throw new Error('quota'); },
    };
    const { ctx, vault } = world({ storage });
    map.set(ctx.slot, 'absent');
    vault.set('existing');
    await trackReconciliationPresence(vault, ctx).read(KEY);
    expect(map.get(ctx.slot)).toBe('absent');
    expect(readPresence(ctx)).toBe('present');
    await expect(authorizeWithoutVault(ctx, () => Promise.resolve())).resolves.toBeUndefined();
  });

  it('without Web Locks a first write still records present first (conservative) and proceeds', async () => {
    const { ctx, storage, vault } = world({ locks: undefined });
    await expect(trackReconciliationPresence(vault, ctx).compareAndSwap(KEY, null, 'v1', noGuard)).resolves.toBe(true);
    expect(storage.getItem(ctx.slot)).toBe('present');
  });
});

describe('a checkpoint without a readable vault (LATE-M1)', () => {
  it('is granted only for a recorded absent scope, and the save runs once while the lock is still held', async () => {
    const { ctx, storage, locks } = world();
    storage.setItem(ctx.slot, 'absent');
    const check = vi.fn(() => Promise.resolve());
    const grant = await authorizeWithoutVault(ctx, check);
    expect(check).toHaveBeenCalledOnce();
    expect(grant?.active).toBe(true);
    expect(locks.isHeld(ctx.lockName)).toBe(true);
    const save = vi.fn(() => { expect(locks.isHeld(ctx.lockName)).toBe(true); });
    expect(grant?.commit(save)).toBe(true);
    expect(save).toHaveBeenCalledOnce();
    await ticks();
    expect(locks.isHeld(ctx.lockName)).toBe(false);
    expect(grant?.commit(save)).toBe(false);
    expect(save).toHaveBeenCalledOnce();
  });

  it.each([['present'], ['unknown'], ['garbage']] as const)('is refused for a %s scope, and the lock is released', async (state) => {
    const { ctx, storage, locks } = world();
    if (state !== 'unknown') storage.setItem(ctx.slot, state);
    const check = vi.fn(() => Promise.resolve());
    await expect(authorizeWithoutVault(ctx, check)).resolves.toBeUndefined();
    expect(check).not.toHaveBeenCalled();
    await ticks();
    expect(locks.isHeld(ctx.lockName)).toBe(false);
  });

  it('is refused without Web Locks or storage', async () => {
    const noLocks = world({ locks: undefined });
    noLocks.storage.setItem(noLocks.ctx.slot, 'absent');
    await expect(authorizeWithoutVault(noLocks.ctx, () => Promise.resolve())).resolves.toBeUndefined();
    await expect(authorizeWithoutVault(world({ storage: undefined }).ctx, () => Promise.resolve())).resolves.toBeUndefined();
  });

  it('propagates a refused page check (a contradictory page) and releases the lock', async () => {
    const { ctx, storage, locks } = world();
    storage.setItem(ctx.slot, 'absent');
    await expect(authorizeWithoutVault(ctx, () => Promise.reject(new Error('disputed page')))).rejects.toThrow('disputed page');
    await ticks();
    expect(locks.isHeld(ctx.lockName)).toBe(false);
  });

  it('expires after its hold limit: the save is then refused and a waiting first write proceeds', async () => {
    vi.useFakeTimers();
    const { ctx, storage, locks, vault } = world();
    storage.setItem(ctx.slot, 'absent');
    const grant = await authorizeWithoutVault(ctx, () => Promise.resolve());
    const writing = trackReconciliationPresence(vault, ctx).compareAndSwap(KEY, null, 'v1', noGuard);
    await vi.advanceTimersByTimeAsync(FALLBACK_HOLD_MS - 1);
    expect(vault.value()).toBeNull();
    await vi.advanceTimersByTimeAsync(1 + MARKER_SETTLE_MS);
    await expect(writing).resolves.toBe(true);
    const save = vi.fn();
    expect(grant?.commit(save)).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(locks.isHeld(ctx.lockName)).toBe(false);
  });

  it('two tabs: a first invoice registration during a granted page waits, so the checkpoint is saved before the vault exists', async () => {
    const { ctx, storage, vault } = world();
    storage.setItem(ctx.slot, 'absent');
    const events: string[] = [];
    vault.onCas(() => { events.push(`vault-commit:${String(storage.getItem(ctx.slot))}`); });
    const grant = await authorizeWithoutVault(ctx, () => Promise.resolve());
    const tabB = trackReconciliationPresence(vault, ctx).compareAndSwap(KEY, null, 'invoice', noGuard);
    await macrotask();
    expect(events).toEqual([]); // tab B waits for the lock; nothing is recorded or committed yet
    expect(storage.getItem(ctx.slot)).toBe('absent');
    expect(grant?.commit(() => { events.push('checkpoint-save'); })).toBe(true);
    await expect(tabB).resolves.toBe(true);
    expect(events).toEqual(['checkpoint-save', 'vault-commit:present']);
  });

  it('two tabs: a page authorized while another tab is registering its first invoice waits, then is refused', async () => {
    const { ctx, storage, vault, locks } = world();
    storage.setItem(ctx.slot, 'absent');
    let unpause = (): void => undefined;
    vault.onCas(() => undefined);
    // Tab B is inside its first write: present recorded, the IndexedDB commit still pending.
    const paused = new Promise<void>((resolve) => { unpause = resolve; });
    const tabB = locks.request(ctx.lockName, async () => {
      storage.setItem(ctx.slot, 'present');
      await paused;
      vault.set('invoice');
    });
    await ticks();
    const check = vi.fn(() => Promise.resolve());
    const authorizing = authorizeWithoutVault(ctx, check);
    await macrotask();
    unpause();
    await tabB;
    await expect(authorizing).resolves.toBeUndefined();
    expect(check).not.toHaveBeenCalled();
  });

  it('a cancelled scan stops waiting for the lock and is not granted', async () => {
    const { ctx, storage, locks } = world();
    storage.setItem(ctx.slot, 'absent');
    let unblock = (): void => undefined;
    void locks.request(ctx.lockName, () => new Promise<void>((resolve) => { unblock = resolve; }));
    const cancel = new AbortController();
    const check = vi.fn(() => Promise.resolve());
    const authorizing = authorizeWithoutVault(ctx, check, FALLBACK_HOLD_MS, cancel.signal);
    cancel.abort();
    await expect(authorizing).resolves.toBeUndefined();
    unblock();
    await macrotask();
    expect(check).not.toHaveBeenCalled();
    expect(locks.isHeld(ctx.lockName)).toBe(false);
    await expect(authorizeWithoutVault(ctx, check, FALLBACK_HOLD_MS, cancel.signal)).resolves.toBeUndefined();
  });

  it('release is idempotent and frees the lock without saving', async () => {
    const { ctx, storage, locks } = world();
    storage.setItem(ctx.slot, 'absent');
    const grant = await authorizeWithoutVault(ctx, () => Promise.resolve());
    grant?.release();
    grant?.release();
    await ticks();
    expect(locks.isHeld(ctx.lockName)).toBe(false);
    expect(grant?.active).toBe(false);
  });

  it('a scope cleared together with its vault (site data cleared) is recorded absent again after a reload', async () => {
    const { ctx, storage, vault } = world();
    vault.set('old');
    await trackReconciliationPresence(vault, ctx).read(KEY);
    expect(readPresence(ctx)).toBe('present');
    storage.map.clear();
    vault.set(null);
    // The page that saw the vault keeps treating it as present until it reloads.
    expect(readPresence(ctx)).toBe('present');
    const reloaded: PresenceContext = { ...ctx, storage: { ...storage } };
    expect(readPresence(reloaded)).toBe('unknown');
    await expect(authorizeWithoutVault(reloaded, () => Promise.resolve())).resolves.toBeUndefined();
    await trackReconciliationPresence(vault, reloaded).read(KEY);
    expect(readPresence(reloaded)).toBe('absent');
  });
});

describe('gated checkpoint store (LATE-M1)', () => {
  const cursor = { nextBlock: 5n };
  function base() {
    const calls: unknown[][] = [];
    return {
      calls,
      store: {
        load: vi.fn(() => undefined),
        save: (...args: unknown[]) => { calls.push(args); },
        clear: vi.fn(),
      },
    };
  }

  it('passes an ordinary save through with its exact arguments, including an omitted expected cursor', () => {
    const b = base();
    const gated = gateCheckpoints(b.store, () => undefined);
    gated.save(1, 'k', cursor);
    gated.save(1, 'k', cursor, null);
    expect(b.calls).toEqual([[1, 'k', cursor], [1, 'k', cursor, null]]);
    gated.clear(1, 'k');
    expect(b.store.clear).toHaveBeenCalledWith(1, 'k');
  });

  it('commits a granted save through the grant, and drops it when the grant has lapsed', async () => {
    const { ctx, storage } = world();
    storage.setItem(ctx.slot, 'absent');
    const grant = await authorizeWithoutVault(ctx, () => Promise.resolve());
    const b = base();
    let pending = grant;
    const gated = gateCheckpoints(b.store, () => { const g = pending; pending = undefined; return g; });
    gated.save(1, 'k', cursor, null);
    expect(b.calls).toEqual([[1, 'k', cursor, null]]);

    const dropped = vi.fn();
    const reporting = gateCheckpoints(b.store, () => { const g = pending; pending = undefined; return g; }, dropped);
    const lapsed = await authorizeWithoutVault(ctx, () => Promise.resolve());
    lapsed?.release();
    pending = lapsed;
    reporting.save(1, 'k', { nextBlock: 9n }, cursor);
    expect(b.calls).toHaveLength(1);
    expect(dropped).toHaveBeenCalledOnce();
    reporting.save(1, 'k', { nextBlock: 9n }, cursor); // no grant: an ordinary save, nothing dropped
    expect(b.calls).toHaveLength(2);
    expect(dropped).toHaveBeenCalledOnce();
  });
});

describe('checkpoint gate for one scan run (LATE-M1, review 7336568520)', () => {
  const cursor = { nextBlock: 7n };
  function setup() {
    const saves: unknown[][] = [];
    const dropped = vi.fn();
    const base = { load: vi.fn(() => undefined), save: (...args: unknown[]) => { saves.push(args); }, clear: vi.fn() };
    return { saves, dropped, gate: createCheckpointGate(base, dropped) };
  }
  async function granted(): Promise<{ grant: NonNullable<Awaited<ReturnType<typeof authorizeWithoutVault>>>; locks: TestLockManager; ctx: PresenceContext }> {
    const { ctx, storage, locks } = world();
    storage.setItem(ctx.slot, 'absent');
    const grant = await authorizeWithoutVault(ctx, () => Promise.resolve());
    if (grant === undefined) throw new Error('expected a grant');
    return { grant, locks, ctx };
  }

  it('a page granted and then revoked before its save never saves as an ordinary checkpoint', async () => {
    const { saves, dropped, gate } = setup();
    const { grant, locks, ctx } = await granted();
    gate.beginPage();
    gate.grant(grant);
    gate.revoke(); // vault activity, reorg, unresolved evidence or Cancel while runScan awaits the anchor checks
    await ticks();
    expect(locks.isHeld(ctx.lockName)).toBe(false);
    gate.store.save(1, 'k', cursor, null);
    expect(saves).toEqual([]);
    expect(dropped).toHaveBeenCalledOnce();
  });

  it('a granted page saves once through its grant; the next page starts ordinary again', async () => {
    const { saves, dropped, gate } = setup();
    const { grant } = await granted();
    gate.beginPage();
    gate.grant(grant);
    gate.store.save(1, 'k', cursor, null);
    expect(saves).toEqual([[1, 'k', cursor, null]]);
    gate.beginPage();
    gate.store.save(1, 'k', { nextBlock: 8n }, cursor);
    expect(saves).toHaveLength(2);
    expect(dropped).not.toHaveBeenCalled();
  });

  it('a page that was never granted saves normally even after a revoke, and end releases a pending grant', async () => {
    const { saves, gate } = setup();
    gate.beginPage();
    gate.revoke();
    gate.store.save(1, 'k', cursor);
    expect(saves).toEqual([[1, 'k', cursor]]);
    const { grant, locks, ctx } = await granted();
    gate.beginPage();
    gate.grant(grant);
    gate.end();
    await ticks();
    expect(locks.isHeld(ctx.lockName)).toBe(false);
  });
});

describe('checkpoint gate latch (LATE-M1, review 7337662680)', () => {
  const cursor = { nextBlock: 7n };
  function setup() {
    const saves: unknown[][] = [];
    const cleared = vi.fn();
    const dropped = vi.fn();
    const base = { load: vi.fn(() => undefined), save: (...args: unknown[]) => { saves.push(args); }, clear: cleared };
    return { saves, dropped, cleared, gate: createCheckpointGate(base, dropped) };
  }
  async function grantFor(holdMs = FALLBACK_HOLD_MS) {
    const { ctx, storage } = world();
    storage.setItem(ctx.slot, 'absent');
    const grant = await authorizeWithoutVault(ctx, () => Promise.resolve(), holdMs);
    if (grant === undefined) throw new Error('expected a grant');
    return grant;
  }

  it('a revoked granted page refuses every later save of the run, even an ordinary one', async () => {
    const { saves, dropped, cleared, gate } = setup();
    gate.beginPage();
    gate.grant(await grantFor());
    gate.revoke();
    gate.store.save(1, 'k', cursor, null);
    gate.beginPage(); // page 2, observed normally once storage recovered
    gate.store.save(1, 'k', { nextBlock: 9n }, null);
    expect(saves).toEqual([]);
    expect(dropped).toHaveBeenCalledTimes(2);
    gate.store.clear(1, 'k'); // rewinding stays allowed
    expect(cleared).toHaveBeenCalledOnce();
  });

  it('a grant that lapsed before its save also latches the run', async () => {
    const { saves, dropped, gate } = setup();
    const grant = await grantFor(1);
    gate.beginPage();
    gate.grant(grant);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    gate.store.save(1, 'k', cursor, null);
    gate.beginPage();
    gate.store.save(1, 'k', { nextBlock: 9n }, null);
    expect(saves).toEqual([]);
    expect(dropped).toHaveBeenCalledTimes(2);
  });

  it('a revoke with no granted page pending latches nothing (ordinary two-page control)', () => {
    const { saves, dropped, gate } = setup();
    gate.beginPage();
    gate.store.save(1, 'k', cursor, null);
    gate.revoke();
    gate.beginPage();
    gate.store.save(1, 'k', { nextBlock: 9n }, cursor);
    expect(saves).toHaveLength(2);
    expect(dropped).not.toHaveBeenCalled();
  });
});
