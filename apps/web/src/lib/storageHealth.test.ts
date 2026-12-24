import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkStorageHealth,
  LOW_HEADROOM_USED_PERCENT,
  requestPersistentStorage,
  STORAGE_QUERY_TIMEOUT_MS,
  type StorageManagerLike,
} from './storageHealth';

/** Facts here come from MDN (StorageManager.persisted, persist, estimate): each resolves, persist may answer false, estimate is approximate. */
type Estimate = { usage?: unknown; quota?: unknown };
interface Script {
  persisted?: unknown;
  persist?: unknown;
  estimate?: unknown;
}

/**
 * A stand-in for the browser's StorageManager. Like the real one its methods throw "Illegal invocation" when called
 * without the manager as `this`, so a helper that detaches a method fails here as it would in a browser.
 */
function manager(script: Script): { storage: StorageManagerLike; calls: string[] } {
  const calls: string[] = [];
  const storage: Record<string, unknown> = {};
  const method = (name: keyof Script): void => {
    const value = script[name];
    if (value === undefined) return;
    storage[name] = function (this: unknown): unknown {
      if (this !== storage) throw new TypeError('Illegal invocation');
      calls.push(name);
      if (typeof value === 'function') return (value as () => unknown)();
      return Promise.resolve(value);
    };
  };
  method('persisted');
  method('persist');
  method('estimate');
  return { storage: storage, calls };
}

function stubNavigator(storage: unknown): void {
  vi.stubGlobal('navigator', { storage });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const roomy: Estimate = { usage: 1_000, quota: 1_000_000 };

describe('checkStorageHealth', () => {
  it('reports both notPersistent and lowHeadroom when persisted() is false and usage is near the quota', async () => {
    const { storage, calls } = manager({ persisted: false, estimate: { usage: 90, quota: 100 }, persist: false });
    stubNavigator(storage);
    const health = await checkStorageHealth();
    expect(health).toEqual({ persistence: 'notPersistent', lowHeadroom: true, usedPercent: 90, canRequestPersistence: true });
    // Reading the state never asks the browser to change it.
    expect(calls).not.toContain('persist');
  });

  it('reports persistent with room to spare', async () => {
    stubNavigator(manager({ persisted: true, estimate: roomy, persist: true }).storage);
    expect(await checkStorageHealth()).toEqual({ persistence: 'persistent', lowHeadroom: false, usedPercent: 0, canRequestPersistence: true });
  });

  it('reports unsupported without throwing when navigator.storage is undefined', async () => {
    stubNavigator(undefined);
    expect(await checkStorageHealth()).toEqual({ persistence: 'unsupported', lowHeadroom: false, usedPercent: undefined, canRequestPersistence: false });
  });

  it('reports unsupported when there is no navigator at all', async () => {
    vi.stubGlobal('navigator', undefined);
    expect((await checkStorageHealth()).persistence).toBe('unsupported');
  });

  it('reports unsupported when reading navigator.storage throws (storage disabled)', async () => {
    vi.stubGlobal('navigator', { get storage(): never { throw new DOMException('Storage is disabled', 'SecurityError'); } });
    expect(await checkStorageHealth()).toEqual({ persistence: 'unsupported', lowHeadroom: false, usedPercent: undefined, canRequestPersistence: false });
  });

  it.each([
    ['null', null],
    ['a number', 7],
    ['a string', 'storage'],
    ['an empty object', {}],
  ])('treats navigator.storage being %s as unsupported', async (_name, value) => {
    stubNavigator(value);
    expect((await checkStorageHealth()).persistence).toBe('unsupported');
  });

  it('keeps the other answer when only one method exists', async () => {
    stubNavigator(manager({ estimate: { usage: 95, quota: 100 } }).storage);
    expect(await checkStorageHealth()).toEqual({ persistence: 'unsupported', lowHeadroom: true, usedPercent: 95, canRequestPersistence: false });
    stubNavigator(manager({ persisted: false }).storage);
    expect(await checkStorageHealth()).toEqual({ persistence: 'notPersistent', lowHeadroom: false, usedPercent: undefined, canRequestPersistence: false });
  });

  describe('hostile persisted() answers degrade to unsupported', () => {
    it.each([
      ['throws synchronously', () => { throw new TypeError('Obtaining a local storage shelf failed'); }],
      ['rejects', () => Promise.reject(new TypeError('opaque origin'))],
      ['resolves a string', 'yes'],
      ['resolves 1', 1],
      ['resolves null', null],
      ['resolves an object', { persisted: true }],
    ])('when it %s', async (_name, script) => {
      stubNavigator(manager({ persisted: script, estimate: roomy }).storage);
      const health = await checkStorageHealth();
      expect(health.persistence).toBe('unsupported');
      // The headroom answer is independent of the failed one.
      expect(health.lowHeadroom).toBe(false);
      expect(health.usedPercent).toBe(0);
    });
  });

  describe('hostile estimate() answers report no headroom problem and no figure', () => {
    const answers: readonly (readonly [string, unknown])[] = [
      ['NaN usage', { usage: Number.NaN, quota: 100 }],
      ['NaN quota', { usage: 5, quota: Number.NaN }],
      ['negative usage', { usage: -1, quota: 100 }],
      ['negative quota', { usage: 1, quota: -100 }],
      ['infinite quota', { usage: 1, quota: Number.POSITIVE_INFINITY }],
      ['infinite usage', { usage: Number.POSITIVE_INFINITY, quota: 100 }],
      ['usage beyond any real disk', { usage: 1e300, quota: 2e300 }],
      ['fractional usage below zero', { usage: -0.5, quota: 100 }],
      ['string numbers', { usage: '99', quota: '100' }],
      ['bigint numbers', { usage: 99n, quota: 100n }],
      ['missing usage', { quota: 100 }],
      ['missing quota', { usage: 100 }],
      ['an empty object', {}],
      ['null', null],
      ['a number', 3],
      ['a string', 'full'],
    ];
    it.each(answers)('for %s', async (_name, answer) => {
      stubNavigator(manager({ persisted: true, estimate: answer }).storage);
      expect(await checkStorageHealth()).toEqual({ persistence: 'persistent', lowHeadroom: false, usedPercent: undefined, canRequestPersistence: false });
    });

    it('for an answer whose fields throw when read', async () => {
      const hostile = { get usage(): never { throw new TypeError('revoked'); }, quota: 100 };
      stubNavigator(manager({ persisted: true, estimate: hostile }).storage);
      expect(await checkStorageHealth()).toEqual({ persistence: 'persistent', lowHeadroom: false, usedPercent: undefined, canRequestPersistence: false });
    });

    it.each([
      ['throws synchronously', () => { throw new TypeError('no shelf'); }],
      ['rejects', () => Promise.reject(new Error('quota check failed'))],
    ])('when estimate() %s', async (_name, script) => {
      stubNavigator(manager({ persisted: false, estimate: script }).storage);
      expect(await checkStorageHealth()).toEqual({ persistence: 'notPersistent', lowHeadroom: false, usedPercent: undefined, canRequestPersistence: false });
    });
  });

  describe('headroom threshold', () => {
    it('is low from exactly the threshold and not just below it', async () => {
      expect(LOW_HEADROOM_USED_PERCENT).toBe(80);
      stubNavigator(manager({ persisted: true, estimate: { usage: 80, quota: 100 } }).storage);
      expect(await checkStorageHealth()).toMatchObject({ lowHeadroom: true, usedPercent: 80 });
      stubNavigator(manager({ persisted: true, estimate: { usage: 79, quota: 100 } }).storage);
      expect(await checkStorageHealth()).toMatchObject({ lowHeadroom: false, usedPercent: 79 });
      // A figure is never rounded up into a warning (or out of one): 79.9 percent shows 79 and is not low.
      stubNavigator(manager({ persisted: true, estimate: { usage: 799, quota: 1_000 } }).storage);
      expect(await checkStorageHealth()).toMatchObject({ lowHeadroom: false, usedPercent: 79 });
    });

    it('treats usage above the quota as full and a zero quota as no room', async () => {
      stubNavigator(manager({ persisted: true, estimate: { usage: 500, quota: 100 } }).storage);
      expect(await checkStorageHealth()).toMatchObject({ lowHeadroom: true, usedPercent: 100 });
      stubNavigator(manager({ persisted: true, estimate: { usage: 0, quota: 0 } }).storage);
      expect(await checkStorageHealth()).toMatchObject({ lowHeadroom: true, usedPercent: 100 });
    });

    it('never lowers the warning as usage grows, and keeps the figure an integer from 0 to 100 (deterministic sweep)', async () => {
      let seed = 0x9e3779b9;
      const next = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; };
      for (let round = 0; round < 40; round += 1) {
        const quota = 1 + (next() % 1_000_000);
        let wasLow = false;
        let lastPercent = 0;
        for (let step = 0; step <= 20; step += 1) {
          const usage = Math.floor((quota * 1.1 * step) / 20);
          stubNavigator(manager({ persisted: true, estimate: { usage, quota } }).storage);
          const health = await checkStorageHealth();
          expect(Number.isInteger(health.usedPercent)).toBe(true);
          expect(health.usedPercent).toBeGreaterThanOrEqual(lastPercent);
          expect(health.usedPercent).toBeLessThanOrEqual(100);
          if (wasLow) expect(health.lowHeadroom).toBe(true);
          wasLow = health.lowHeadroom;
          lastPercent = health.usedPercent ?? 0;
        }
        expect(wasLow).toBe(true);
      }
    });
  });

  describe('a browser that never answers', () => {
    it('gives up after the timeout and reports unsupported, then leaves no timer behind', async () => {
      vi.useFakeTimers();
      stubNavigator(manager({ persisted: () => new Promise<boolean>(() => undefined), estimate: () => new Promise<Estimate>(() => undefined) }).storage);
      let settled = false;
      const pending = checkStorageHealth().then((health) => { settled = true; return health; });
      await vi.advanceTimersByTimeAsync(STORAGE_QUERY_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({ persistence: 'unsupported', lowHeadroom: false, usedPercent: undefined, canRequestPersistence: false });
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not wait for the timeout when the browser answers, and clears its timer', async () => {
      vi.useFakeTimers();
      stubNavigator(manager({ persisted: true, estimate: roomy }).storage);
      const health = await checkStorageHealth();
      expect(health.persistence).toBe('persistent');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('ignores an answer that arrives after the timeout', async () => {
      vi.useFakeTimers();
      let release: (value: boolean) => void = () => undefined;
      stubNavigator(manager({ persisted: () => new Promise<boolean>((resolve) => { release = resolve; }), estimate: roomy }).storage);
      const pending = checkStorageHealth();
      await vi.advanceTimersByTimeAsync(STORAGE_QUERY_TIMEOUT_MS);
      expect((await pending).persistence).toBe('unsupported');
      release(true);
      await vi.advanceTimersByTimeAsync(0);
    });
  });

  it('treats a method that throws when it is looked up as missing', async () => {
    const storage = { persisted: () => Promise.resolve(false), get persist(): never { throw new TypeError('blocked'); } };
    stubNavigator(storage);
    expect(await checkStorageHealth()).toEqual({ persistence: 'notPersistent', lowHeadroom: false, usedPercent: undefined, canRequestPersistence: false });
    expect((await requestPersistentStorage()).outcome).toBe('unavailable');
  });

  it('takes an explicit environment so a caller can inject a manager without touching globals', async () => {
    const { storage } = manager({ persisted: true, estimate: roomy });
    expect((await checkStorageHealth({ storage })).persistence).toBe('persistent');
    expect((await checkStorageHealth({ storage: undefined })).persistence).toBe('unsupported');
  });
});

describe('requestPersistentStorage', () => {
  it('asks exactly once and reports granted with the refreshed state', async () => {
    let persisted = false;
    const { storage, calls } = manager({
      persisted: () => Promise.resolve(persisted),
      persist: () => { persisted = true; return Promise.resolve(true); },
      estimate: roomy,
    });
    stubNavigator(storage);
    const result = await requestPersistentStorage();
    expect(result.outcome).toBe('granted');
    expect(result.health.persistence).toBe('persistent');
    expect(calls.filter((call) => call === 'persist')).toHaveLength(1);
  });

  it('reports notGranted when the browser declines, and the state stays notPersistent', async () => {
    const { storage } = manager({ persisted: false, persist: false, estimate: roomy });
    stubNavigator(storage);
    const result = await requestPersistentStorage();
    expect(result.outcome).toBe('notGranted');
    expect(result.health.persistence).toBe('notPersistent');
  });

  it('does not trust a granted answer over the browser own persisted() state', async () => {
    stubNavigator(manager({ persisted: false, persist: true, estimate: roomy }).storage);
    const result = await requestPersistentStorage();
    expect(result.outcome).toBe('granted');
    // The refreshed state is what the browser reports now; the caller shows both.
    expect(result.health.persistence).toBe('notPersistent');
  });

  it('reports unavailable and never calls anything when persist() does not exist', async () => {
    const { storage, calls } = manager({ persisted: false, estimate: roomy });
    stubNavigator(storage);
    const result = await requestPersistentStorage();
    expect(result.outcome).toBe('unavailable');
    expect(result.health.persistence).toBe('notPersistent');
    expect(calls).not.toContain('persist');
  });

  it('reports unavailable without throwing when there is no storage manager', async () => {
    stubNavigator(undefined);
    expect(await requestPersistentStorage()).toEqual({
      outcome: 'unavailable',
      health: { persistence: 'unsupported', lowHeadroom: false, usedPercent: undefined, canRequestPersistence: false },
    });
  });

  it.each([
    ['throws synchronously', () => { throw new TypeError('Obtaining a local storage shelf failed'); }],
    ['rejects', () => Promise.reject(new TypeError('opaque origin'))],
    ['resolves a string', 'granted'],
    ['resolves 1', 1],
    ['resolves null', null],
  ])('reports unavailable when persist() %s', async (_name, script) => {
    stubNavigator(manager({ persisted: false, persist: script, estimate: roomy }).storage);
    const result = await requestPersistentStorage();
    expect(result.outcome).toBe('unavailable');
    expect(result.health.persistence).toBe('notPersistent');
  });

  it('waits for as long as the browser prompt takes: a person deciding is not a failure', async () => {
    vi.useFakeTimers();
    let answer: (granted: boolean) => void = () => undefined;
    let persisted = false;
    stubNavigator(manager({
      persisted: () => Promise.resolve(persisted),
      persist: () => new Promise<boolean>((resolve) => { answer = (granted) => { persisted = granted; resolve(granted); }; }),
      estimate: roomy,
    }).storage);
    let settled = false;
    const pending = requestPersistentStorage().then((result) => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(settled).toBe(false);
    answer(true);
    const result = await pending;
    expect(result.outcome).toBe('granted');
    expect(result.health.persistence).toBe('persistent');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('where persist() may be called from', () => {
  const root = new URL('..', import.meta.url);
  const sources = (dir: URL): URL[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    if (entry.isDirectory()) return sources(child);
    return /\.tsx?$/.test(entry.name) && !/\.(test|testutil)\.tsx?$/.test(entry.name) ? [child] : [];
  });
  const text = (file: URL): string => readFileSync(file, 'utf8');
  const relative = (file: URL): string => file.href.slice(root.href.length);

  it('is reachable from the shipped source only through the helper and the shared storage button', () => {
    const callers = sources(root).filter((file) => /\.persist\s*\(|\brequestPersistentStorage\b/.test(text(file))).map(relative).sort();
    expect(callers).toEqual(['components/BrowserStorage.tsx', 'lib/storageHealth.ts']);
  });

  it('is never started by an effect, a timer or an event listener in the shared storage panel', () => {
    const panel = text(new URL('components/BrowserStorage.tsx', root));
    const calls = [...panel.matchAll(/requestPersistentStorage\(/g)];
    expect(calls).toHaveLength(1);
    const before = panel.slice(0, calls[0]?.index);
    // The single call sits in the click handler `ask`, after its declaration and not inside an effect, timeout or listener.
    const handler = before.lastIndexOf('const ask = (): void =>');
    expect(handler).toBeGreaterThan(-1);
    expect(before.slice(handler)).not.toMatch(/useEffect|setTimeout|setInterval|addEventListener/);
    expect(panel).toMatch(/onClick=\{ask\}/);
  });
});
