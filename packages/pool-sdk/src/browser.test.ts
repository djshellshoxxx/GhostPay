import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress, zeroAddress } from 'viem';
import { createBrowserPoolWallet, openBrowserPoolWallet, type BrowserPoolScope } from './browser.js';
import { A1, A2, A3, POOL, dep, synced } from './fixtures.testutil.js';
import { sealPoolEnvelope } from './poolEnvelope.js';
import { recoverNotes } from './recover.js';
import { createPoolSeed } from './store.js';

/** Minimal ordered IDB request/commit boundary, for fault injection. Native harness separately exercises real transactions and locks. */
function browserStorage() {
  const records = new Map<string, unknown>();
  const hooks = {
    opened: () => undefined as void,
    beforeWrite: () => undefined as void,
    afterCommit: () => undefined as void,
    quota: false,
    strict: true,
    stallTx: false,
    open: 'ok' as 'ok' | 'blocked' | 'error' | 'stalled',
  };
  const db = {
    close: vi.fn(),
    createObjectStore: vi.fn(),
    transaction: (_store: string, mode: string, options?: IDBTransactionOptions) => {
      const tx = {
        durability: hooks.strict ? options?.durability : 'default',
        aborted: false,
        onabort: () => undefined as void,
        oncomplete: () => undefined as void,
        abort: () => {
          tx.aborted = true;
          tx.onabort();
        },
        objectStore: () => ({
          get: (key: string) => {
            const req = { result: undefined as unknown, onsuccess: () => undefined as void };
            queueMicrotask(() => {
              if (hooks.stallTx) return;
              if (mode === 'readwrite') hooks.beforeWrite();
              req.result = records.get(key);
              req.onsuccess();
              if (!tx.aborted) {
                if (mode === 'readwrite') hooks.afterCommit();
                tx.oncomplete();
              }
            });
            return req;
          },
          put: (blob: string, key: string) => {
            if (hooks.quota) tx.abort();
            else records.set(key, blob);
          },
        }),
      };
      return tx;
    },
  };
  let first = true;
  const idb = {
    open: () => {
      const req = {
        result: db,
        onupgradeneeded: () => undefined as void,
        onblocked: () => undefined as void,
        onerror: () => undefined as void,
        onsuccess: () => undefined as void,
      };
      queueMicrotask(() => {
        if (hooks.open === 'stalled') return;
        if (hooks.open === 'error') {
          req.onerror();
          return;
        }
        if (hooks.open === 'blocked') req.onblocked(); // may still succeed later
        if (first) {
          first = false;
          req.onupgradeneeded();
        }
        hooks.opened();
        req.onsuccess();
      });
      return req;
    },
  };
  let last = Promise.resolve();
  const lock = {
    request: <T>(_key: string, opt: LockOptions, fn: () => Promise<T>) => {
      expect(opt.mode).toBe('exclusive');
      const result = last.then(() => {
        opt.signal?.throwIfAborted();
        return fn();
      });
      last = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
  vi.stubGlobal('indexedDB', idb);
  vi.stubGlobal('navigator', { locks: lock });
  return { db, records, hooks };
}

let storage: ReturnType<typeof browserStorage>;
let controller: AbortController;
let scope: BrowserPoolScope;
beforeEach(() => {
  storage = browserStorage();
  controller = new AbortController();
  scope = { wallet: A1, pool: POOL, chainId: 31337, signal: controller.signal };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('browser-only pool index reservations', () => {
  it('serializes 128 plans across four handles and rejects a stale or missing epoch', async () => {
    const { seed, planner } = await createBrowserPoolWallet(scope);
    const tabs = await Promise.all(
      Array.from({ length: 4 }, () => openBrowserPoolWallet(scope, seed, 'resume')),
    );
    const plans = await Promise.all(Array.from({ length: 128 }, (_, i) => tabs[i % 4]!.planDeposit(17n)));
    expect(plans.map((p) => p.index).sort((a, b) => a - b)).toEqual(Array.from({ length: 128 }, (_, i) => i));
    expect(new Set(plans.map((p) => p.precommitment)).size).toBe(128);
    const recovered = await openBrowserPoolWallet(scope, seed, 'after-recovery');
    await expect(planner.planDeposit(1n)).rejects.toThrow('recovery session changed');
    expect(await recovered.recoveryScanLimit()).toBe(128);
    expect((await recovered.planDeposit(2n, 140)).index).toBe(140);
    const raw = JSON.stringify([...storage.records.entries()]);
    for (const s of [A1, POOL, 'nextIndex', 'epoch', plans[0]!.precommitment.toString()])
      expect(raw).not.toContain(s);
    storage.records.clear();
    await expect(recovered.planDeposit(3n)).rejects.toThrow('journal is unavailable');
    await expect(openBrowserPoolWallet(scope, seed, 'after-recovery')).rejects.toThrow(
      'journal is unavailable',
    );
    expect(storage.records.size).toBe(0);
    seed.dispose();
  });

  it('detects an authentic earlier ciphertext below a live handle’s observed counter', async () => {
    const { seed, planner } = await createBrowserPoolWallet(scope);
    const [key, original] = [...storage.records.entries()][0]!;
    expect(await planner.recoveryScanLimit()).toBe(1);
    expect((await planner.planDeposit(1n)).index).toBe(0);
    const seen = await openBrowserPoolWallet(scope, seed, 'resume');
    storage.records.set(key, original);
    for (const handle of [planner, seen])
      await expect(handle.planDeposit(1n)).rejects.toThrow('journal is unavailable');
    expect(storage.records.get(key)).toBe(original);
  });

  it('shares withdrawal and deposit reservations, including zero change, with no user-index overrides', async () => {
    const { seed, planner } = await createBrowserPoolWallet(scope);
    const first = await planner.planDeposit(55n);
    const withSeed = <T>(f: (v: Uint8Array) => T): T => seed.use(f);
    const mirror = synced([dep(withSeed, first.index, 55n, 9n, 1n)], 1n);
    const recovered = recoverNotes(withSeed, mirror, 1);
    const note = recovered.notes[0]!;
    const args = {
      option: 'SP-EXIT' as const,
      synced: mirror,
      note,
      scope: 7n,
      withdrawnValue: 55n,
      recipient: A2,
      submitter: { kind: 'self' as const, submitter: A3 },
      asp: { kind: 'none' as const },
      deadline: 100n,
      crowdConfirmed: true,
    };
    const tab = await openBrowserPoolWallet(scope, seed, 'resume');
    let reads = 0;
    const changing = {
      ...args,
      ...{
        newIndex: 0,
        withSeed: () => {
          throw new Error();
        },
      },
      get synced() {
        reads++;
        if (reads !== 1) throw new Error('scope read twice');
        return mirror;
      },
    };
    const wPending = tab.prepareWithdrawal(changing, recovered.nextIndex);
    changing.recipient = zeroAddress;
    const [w, d] = await Promise.all([wPending, planner.planDeposit(3n)]);
    expect(w.changeNote.value).toBe(0n);
    expect(w.withdrawal.recipient).toBe(A2);
    expect(reads).toBe(1);
    expect([d.index, w.changeNote.index].sort()).toEqual([1, 2]);
    await expect(tab.prepareWithdrawal({ ...args, recipient: zeroAddress })).rejects.toThrow();
    await expect(tab.prepareWithdrawal({ ...args, note: { ...note, index: 6 } })).rejects.toThrow(
      'scope or recovery bound',
    );
    await expect(
      tab.prepareWithdrawal({ ...args, synced: { ...mirror, chainId: 84532 } as typeof mirror }),
    ).rejects.toThrow('scope or recovery bound');
    expect(await tab.recoveryScanLimit()).toBe(3);
  });

  it('refuses a lock or storage failure, scope substitution, invalid floor, or short/absent epoch', async () => {
    const { seed, planner } = await createBrowserPoolWallet(scope);
    for (const changes of [{ wallet: A2 }, { chainId: 84532 }, { pool: A3 }]) {
      await expect(openBrowserPoolWallet({ ...scope, ...changes }, seed, 'resume')).rejects.toThrow(
        'journal is unavailable',
      );
    }
    await expect(openBrowserPoolWallet(scope, createPoolSeed(), 'resume')).rejects.toThrow();
    await expect(openBrowserPoolWallet(scope, seed, 'create' as 'resume')).rejects.toThrow();
    await expect(createBrowserPoolWallet({ ...scope, wallet: zeroAddress })).rejects.toThrow();
    await expect(createBrowserPoolWallet({ ...scope, pool: zeroAddress })).rejects.toThrow();
    await expect(createBrowserPoolWallet({ ...scope, chainId: 1 })).rejects.toThrow();
    for (const floor of [-1, 1.5, Infinity, 2 ** 32 + 1])
      await expect(planner.planDeposit(1n, floor)).rejects.toThrow('invalid recovered');
    expect((await planner.planDeposit(1n, 2 ** 32 - 1)).index).toBe(2 ** 32 - 1);
    await expect(planner.planDeposit(1n)).rejects.toThrow('exhausted');
    const key = [...storage.records.keys()][0]!;
    const enc = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);
    const aad = enc(`ghostpay/pool-index/v1/${getAddress(A1)}/31337/${getAddress(POOL)}/${key}`);
    for (const state of [
      null,
      [],
      { epoch: 'x', nextIndex: 1 },
      { epoch: crypto.randomUUID(), nextIndex: -1 },
    ]) {
      storage.records.set(
        key,
        await sealPoolEnvelope((f) => seed.use(f), enc('ghostpay/pool-index/encryption/v1'), aad, state),
      );
      await expect(openBrowserPoolWallet(scope, seed, 'after-recovery')).rejects.toThrow(
        'journal is unavailable',
      );
    }
    for (const blob of [{}, 'x', '', 'x'.repeat(4097)]) {
      storage.records.set(key, blob);
      await expect(planner.planDeposit(1n)).rejects.toThrow();
      expect(storage.records.get(key)).toBe(blob);
    }
    vi.stubGlobal('indexedDB', undefined);
    await expect(planner.planDeposit(1n)).rejects.toThrow();
    vi.stubGlobal('navigator', undefined);
    await expect(planner.planDeposit(1n)).rejects.toThrow();
    seed.dispose();
  });

  it('returns no plan on a lost write, missing strict durability, compare-and-swap failure, or late cancellation', async () => {
    const { seed, planner } = await createBrowserPoolWallet(scope);
    storage.hooks.quota = true;
    await expect(planner.planDeposit(4n)).rejects.toThrow();
    storage.hooks.quota = false;
    storage.hooks.strict = false;
    await expect(planner.planDeposit(4n)).rejects.toThrow();
    storage.hooks.strict = true;
    expect(await planner.recoveryScanLimit()).toBe(1);
    const [key, original] = [...storage.records.entries()][0]!;
    storage.hooks.beforeWrite = () => {
      storage.records.set(key, 'changed');
    };
    await expect(planner.planDeposit(2n)).rejects.toThrow();
    expect(storage.records.get(key)).toBe('changed');
    storage.records.set(key, original);
    storage.hooks.beforeWrite = () => undefined;
    storage.hooks.afterCommit = () => {
      controller.abort();
    };
    await expect(planner.planDeposit(2n)).rejects.toThrow();
    storage.hooks.afterCommit = () => undefined;
    const next = await openBrowserPoolWallet(
      { ...scope, signal: new AbortController().signal },
      seed,
      'resume',
    );
    expect((await next.planDeposit(3n)).index).toBe(1);
    seed.dispose();
    await expect(next.recoveryScanLimit()).rejects.toThrow('locked');
  });

  it('cancels pending native operations before their timeout and releases the journal for another handle', async () => {
    const { seed } = await createBrowserPoolWallet(scope);
    for (const where of ['open', 'read']) {
      const abort = new AbortController();
      storage.hooks.open = where === 'open' ? 'stalled' : 'ok';
      storage.hooks.stallTx = where === 'read';
      const pending = openBrowserPoolWallet({ ...scope, signal: abort.signal }, seed, 'resume');
      await new Promise((resolve) => setTimeout(resolve, 0));
      abort.abort();
      await expect(pending).rejects.toThrow();
    }
    storage.hooks.stallTx = false;
    const resumed = await openBrowserPoolWallet(scope, seed, 'resume');
    expect((await resumed.planDeposit(1n)).index).toBe(0);
  });

  it('closes late connections and refuses failed or stalled opens', async () => {
    storage.hooks.open = 'blocked';
    await expect(createBrowserPoolWallet(scope)).rejects.toThrow();
    expect(storage.db.close).toHaveBeenCalled();
    storage.hooks.open = 'error';
    await expect(createBrowserPoolWallet(scope)).rejects.toThrow();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    storage.hooks.open = 'stalled';
    const rejected = expect(createBrowserPoolWallet(scope)).rejects.toThrow('database unavailable');
    await vi.advanceTimersByTimeAsync(10_001);
    await rejected;
    storage.hooks.open = 'ok';
    storage.hooks.stallTx = true;
    const aborted = expect(createBrowserPoolWallet(scope)).rejects.toThrow('snapshot could not be committed');
    await vi.advanceTimersByTimeAsync(10_001);
    await aborted;
  });
});
