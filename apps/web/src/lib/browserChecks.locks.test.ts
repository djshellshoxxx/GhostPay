import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserCheckEnvironment, runBrowserChecks, type BrowserCheck, type BrowserCheckEnvironment } from './browserChecks';

type ProbeLocks = NonNullable<BrowserCheckEnvironment['locks']>;
const probeKey = '__ghostpay_capability_test';
const lockStatus = (checks: readonly BrowserCheck[]) => checks.find((check) => check.id === 'locks')?.status;
const healthyLocks: ProbeLocks = {
  request: (name, options, callback) => { callback({ name, mode: options.mode ?? 'exclusive' }); return Promise.resolve(); },
};

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('local Web Locks capability check', () => {
  it.each([
    {}, { locks: undefined }, { locks: null }, { locks: { request: 'not callable' } },
    { get locks(): unknown { throw new Error('private browser details'); } },
    { locks: { get request(): unknown { throw new Error('private browser details'); } } },
  ])('reports absent or inaccessible Web Locks without disclosing provider details', async (navigator) => {
    vi.stubGlobal('window', { navigator, crypto });
    const env = browserCheckEnvironment();
    expect(env.locks).toBeUndefined();
    const checks = await runBrowserChecks(env);
    expect(lockStatus(checks)).toBe('unavailable');
    expect(JSON.stringify(checks)).not.toContain('private browser details');
  });

  it('preserves the native manager receiver and uses a fresh diagnostic name for each run', async () => {
    const names: string[] = [];
    const locks: ProbeLocks = {
      request(name, options, callback) {
        expect(this).toBe(locks);
        expect(options.mode).toBe('exclusive');
        expect(options.signal?.aborted).toBe(false);
        expect(options.ifAvailable).toBeUndefined();
        expect(options.steal).toBeUndefined();
        names.push(name);
        callback({ name, mode: 'exclusive' });
        return Promise.resolve();
      },
    };
    vi.stubGlobal('window', { navigator: { locks }, crypto });
    for (let i = 0; i < 2; i++) expect(lockStatus(await runBrowserChecks(browserCheckEnvironment()))).toBe('pass');
    expect(names).toHaveLength(2);
    expect(names[0]).not.toBe(names[1]);
    for (const name of names) expect(name).toMatch(/^__ghostpay_capability_[0-9a-f]{32}:locks$/);
  });

  it('does not request a lock when a random probe name is unavailable', async () => {
    const request = vi.fn(healthyLocks.request.bind(healthyLocks));
    expect(lockStatus(await runBrowserChecks({ locks: { request } }))).toBe('unavailable');
    expect(request).not.toHaveBeenCalled();
  });

  it('waits for request resolution after acquisition before reporting a pass', async () => {
    let release: (() => void) | undefined;
    let granted = false;
    let result: readonly BrowserCheck[] | undefined;
    const locks: ProbeLocks = {
      request(name, _options, callback) {
        callback({ name, mode: 'exclusive' });
        granted = true;
        return new Promise<void>((resolve) => { release = resolve; });
      },
    };
    const pending = runBrowserChecks({ locks, probeKey }).then((checks) => { result = checks; });
    await vi.waitFor(() => { expect(granted).toBe(true); });
    expect(result).toBeUndefined();
    release?.();
    await pending;
    expect(lockStatus(result ?? [])).toBe('pass');
  });

  it.each(['missing-callback', 'null-lock', 'wrong-name', 'shared-lock', 'reject', 'throw'] as const)(
    'fails an invalid lock request (%s) without exposing an exception', async (mode) => {
      const locks: ProbeLocks = {
        request(name, _options, callback) {
          if (mode === 'throw') throw new Error('private lock details');
          if (mode === 'reject') return Promise.reject(new Error('private lock details'));
          if (mode === 'null-lock') callback(null);
          if (mode === 'wrong-name') callback({ name: 'another-lock', mode: 'exclusive' });
          if (mode === 'shared-lock') callback({ name, mode: 'shared' });
          return Promise.resolve();
        },
      };
      const checks = await runBrowserChecks({ locks, probeKey });
      expect(lockStatus(checks)).toBe('fail');
      expect(JSON.stringify(checks)).not.toContain('private lock details');
    },
  );

  it('aborts a queued request at the deadline and keeps the completed storage result', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    let result: readonly BrowserCheck[] | undefined;
    const values = new Map<string, string>();
    const locks: ProbeLocks = {
      request(_name, options) {
        signal = options.signal;
        return new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => { reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
        });
      },
    };
    const pending = runBrowserChecks({
      locks, probeKey,
      storage: {
        setItem: (key, value) => { values.set(key, value); },
        getItem: (key) => values.get(key) ?? null,
        removeItem: (key) => { values.delete(key); },
      },
    }).then((checks) => { result = checks; });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(result).toBeUndefined();
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(lockStatus(result ?? [])).toBe('fail');
    expect(result?.find((check) => check.id === 'storage')?.status).toBe('pass');
    expect(signal?.aborted).toBe(true);
    expect(values.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not relabel a timeout when a provider grants and releases the lock late', async () => {
    vi.useFakeTimers();
    let finish: (() => void) | undefined;
    let signal: AbortSignal | undefined;
    const locks: ProbeLocks = {
      request(name, options, callback) {
        signal = options.signal;
        return new Promise<void>((resolve) => {
          finish = () => { callback({ name, mode: 'exclusive' }); resolve(); };
        });
      },
    };
    const pending = runBrowserChecks({ locks, probeKey });
    await vi.advanceTimersByTimeAsync(5_000);
    const checks = await pending;
    expect(lockStatus(checks)).toBe('fail');
    expect(signal?.aborted).toBe(true);
    finish?.();
    await vi.advanceTimersByTimeAsync(1);
    expect(lockStatus(checks)).toBe('fail');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails when acquisition occurs but release never completes and removes the timer on success', async () => {
    vi.useFakeTimers();
    const locks: ProbeLocks = {
      request(name, _options, callback) { callback({ name, mode: 'exclusive' }); return new Promise<void>(() => {}); },
    };
    const pending = runBrowserChecks({ locks, probeKey });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(lockStatus(await pending)).toBe('fail');
    expect(lockStatus(await runBrowserChecks({ locks: healthyLocks, probeKey }))).toBe('pass');
    expect(vi.getTimerCount()).toBe(0);
  });
});
