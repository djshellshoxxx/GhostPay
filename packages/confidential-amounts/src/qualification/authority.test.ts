import { describe, expect, it } from 'vitest';
import { CtError } from '../errors.js';
import { MAX_DEADLINE_MS, MAX_QUEUED_LIMIT, SessionAuthority, type AuthorityClock, type Lease } from './authority.js';

/** Manual clock: timers fire only on `advance`. */
function manualClock(): AuthorityClock & { advance: (ms: number) => void; pending: () => number } {
  let now = 0;
  let id = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      id += 1;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (t) => {
      timers.delete(t as number);
    },
    advance: (ms) => {
      now += ms;
      for (const [k, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now && timers.has(k)) {
          timers.delete(k);
          t.fn();
        }
      }
    },
    pending: () => timers.size,
  };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof CtError ? e.code : 'raw';
  }
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('SessionAuthority limits and lifecycle', () => {
  it('validates limits', () => {
    expect(() => new SessionAuthority({ maxQueued: -1, deadlineMs: 1 })).toThrow(CtError);
    expect(() => new SessionAuthority({ maxQueued: MAX_QUEUED_LIMIT + 1, deadlineMs: 1 })).toThrow(CtError);
    expect(() => new SessionAuthority({ maxQueued: 1.5, deadlineMs: 1 })).toThrow(CtError);
    expect(() => new SessionAuthority({ maxQueued: 0, deadlineMs: 0 })).toThrow(CtError);
    expect(() => new SessionAuthority({ maxQueued: 0, deadlineMs: MAX_DEADLINE_MS + 1 })).toThrow(CtError);
    expect(new SessionAuthority({ maxQueued: MAX_QUEUED_LIMIT, deadlineMs: MAX_DEADLINE_MS }).unlocked).toBe(false);
  });

  it('starts locked and refuses until unlocked; epochs advance on lock and unlock', async () => {
    const a = new SessionAuthority({ maxQueued: 1, deadlineMs: 1000 }, manualClock());
    expect(await code(a.acquire('encrypt'))).toBe('SESSION_LOCKED');
    expect(a.unlock()).toBe(1);
    a.lock();
    expect(a.epoch).toBe(2);
    expect(a.unlock()).toBe(3);
    expect(a.stats().refusedLocked).toBe(1);
  });

  it('queue at, below and above the limit', async () => {
    const clock = manualClock();
    const a = new SessionAuthority({ maxQueued: 2, deadlineMs: 1000 }, clock);
    a.unlock();
    const l1 = await a.acquire('encrypt');
    const order: number[] = [];
    const q1 = a.acquire('encrypt').then((l) => (order.push(1), l));
    const q2 = a.acquire('user-decrypt').then((l) => (order.push(2), l));
    expect(a.stats().queued).toBe(2);
    expect(await code(a.acquire('encrypt'))).toBe('QUEUE_FULL');
    l1.release();
    const l2 = await q1;
    expect(a.stats().active).toBe(1);
    l2.release();
    (await q2).release();
    expect(order).toEqual([1, 2]);
    expect(a.stats()).toMatchObject({ active: 0, queued: 0, peakActive: 1, peakQueued: 2, granted: 3, refusedQueueFull: 1 });
    expect(clock.pending()).toBe(0);
  });

  it('maxQueued 0 refuses everything while a lease is active', async () => {
    const a = new SessionAuthority({ maxQueued: 0, deadlineMs: 1000 }, manualClock());
    a.unlock();
    const l = await a.acquire('encrypt');
    expect(await code(a.acquire('encrypt'))).toBe('QUEUE_FULL');
    l.release();
    l.release(); // idempotent
    (await a.acquire('encrypt')).release();
  });

  it('caller cancellation: before enqueue, while queued, while active', async () => {
    const a = new SessionAuthority({ maxQueued: 2, deadlineMs: 1000 }, manualClock());
    a.unlock();
    const pre = new AbortController();
    pre.abort();
    expect(await code(a.acquire('encrypt', pre.signal))).toBe('CANCELLED');
    const c1 = new AbortController();
    const l1 = await a.acquire('encrypt', c1.signal);
    const c2 = new AbortController();
    const q = a.acquire('encrypt', c2.signal);
    c2.abort();
    expect(await code(q)).toBe('CANCELLED');
    expect(a.stats().queued).toBe(0);
    c1.abort();
    expect(l1.signal.aborted).toBe(true);
    expect(() => l1.checkpoint()).toThrow(expect.objectContaining({ code: 'CANCELLED' }));
    // An aborted lease is still held until released: no second lease runs beside it.
    expect(a.stats().active).toBe(1);
    const next = a.acquire('encrypt');
    await flush();
    expect(a.stats().queued).toBe(1);
    l1.release();
    (await next).release();
  });

  it('deadline: while queued (TIMEOUT rejection) and while active (lease aborted)', async () => {
    const clock = manualClock();
    const a = new SessionAuthority({ maxQueued: 1, deadlineMs: 100 }, clock);
    a.unlock();
    const l1 = await a.acquire('encrypt');
    clock.advance(50);
    expect(l1.remainingMs()).toBe(50);
    const q = a.acquire('encrypt');
    clock.advance(60); // l1 deadline passes
    expect(() => l1.checkpoint()).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    clock.advance(50); // q deadline passes while still queued behind the aborted l1
    expect(await code(q)).toBe('TIMEOUT');
    expect(l1.remainingMs()).toBe(0);
    l1.release();
    expect(a.stats()).toMatchObject({ timedOut: 2, active: 0 });
  });

  it('lock aborts the active lease, rejects the queue, and an old lease is stale after unlock', async () => {
    const a = new SessionAuthority({ maxQueued: 3, deadlineMs: 1000 }, manualClock());
    a.unlock();
    const l1 = await a.acquire('encrypt');
    const qs = [a.acquire('encrypt'), a.acquire('user-decrypt')];
    a.lock();
    expect(await Promise.all(qs.map(code))).toEqual(['SESSION_LOCKED', 'SESSION_LOCKED']);
    expect(() => l1.checkpoint()).toThrow(expect.objectContaining({ code: 'SESSION_LOCKED' }));
    a.unlock();
    expect(() => l1.checkpoint()).toThrow(CtError);
    l1.release();
    const l2 = await a.acquire('encrypt');
    l2.release();
    expect(() => l2.checkpoint()).toThrow(expect.objectContaining({ code: 'STALE_RESULT' }));
  });

  it('never grants a queued lease whose deadline passed before its timer ran', async () => {
    let now = 0;
    const silent: AuthorityClock = { now: () => now, setTimer: () => 0, clearTimer: () => undefined };
    const a = new SessionAuthority({ maxQueued: 2, deadlineMs: 100 }, silent);
    a.unlock();
    const l1 = await a.acquire('encrypt');
    const late = a.acquire('encrypt');
    const fresh = (() => {
      now = 50;
      return a.acquire('encrypt');
    })();
    now = 120; // first queued request expired (deadline 100), the second (150) has not
    l1.release();
    expect(await code(late)).toBe('TIMEOUT');
    const l3 = await fresh;
    expect(l3.remainingMs()).toBe(30);
    l3.release();
    expect(a.stats()).toMatchObject({ timedOut: 1, active: 0, queued: 0 });
  });

  it('an active lease past its deadline fails its next checkpoint even before the timer runs (counted once)', async () => {
    const clock = manualClock();
    let now = 0;
    const lagging: AuthorityClock = { ...clock, now: () => now };
    const a = new SessionAuthority({ maxQueued: 1, deadlineMs: 100 }, lagging);
    a.unlock();
    const l = await a.acquire('user-decrypt');
    now = 99;
    expect(() => l.checkpoint()).not.toThrow();
    now = 100; // timer not run (busy event loop)
    expect(() => l.checkpoint()).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    expect(l.signal.aborted).toBe(true);
    clock.advance(100); // the timer fires late: no second count
    expect(a.stats()).toMatchObject({ timedOut: 1, active: 1 });
    l.release();
    expect(() => l.checkpoint()).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    expect(a.stats()).toMatchObject({ timedOut: 1, active: 0 });
  });

  it('re-unlock revokes the active signal as well as making its lease stale', async () => {
    const a = new SessionAuthority({ maxQueued: 0, deadlineMs: 1000 }, manualClock());
    a.unlock();
    const l = await a.acquire('encrypt');
    a.unlock(); // re-unlock (new epoch) without lock
    expect(l.signal.aborted).toBe(true);
    expect(() => l.checkpoint()).toThrow(expect.objectContaining({ code: 'STALE_RESULT' }));
    l.release();
  });

  it('re-unlock clears old queued requests but keeps the revoked active lease held until release', async () => {
    const clock = manualClock();
    const a = new SessionAuthority({ maxQueued: 2, deadlineMs: 1000 }, clock);
    a.unlock();
    const first = await a.acquire('encrypt');
    const oldQueued = code(a.acquire('user-decrypt'));
    a.unlock();
    expect(a.stats()).toMatchObject({ active: 1, queued: 0 });
    expect(await oldQueued).toBe('STALE_RESULT');
    const current = a.acquire('encrypt');
    expect(a.stats()).toMatchObject({ active: 1, queued: 1, granted: 1 });
    first.release();
    const next = await current;
    expect(next.epoch).toBe(a.epoch);
    expect(() => next.checkpoint()).not.toThrow();
    next.release();
    expect(clock.pending()).toBe(0);
  });

  it('run never invokes an effect after lock between acquisition and its continuation', async () => {
    const a = new SessionAuthority({ maxQueued: 1, deadlineMs: 1000 }, manualClock());
    a.unlock();
    let effects = 0;
    const pending = a.run('artifact', () => {
      effects += 1;
      return Promise.resolve('unexpected effect');
    });
    a.lock();
    expect(await code(pending)).toBe('SESSION_LOCKED');
    expect(effects).toBe(0);
    expect(a.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  it('run() returns the value, releases on error, and discards a late result', async () => {
    const a = new SessionAuthority({ maxQueued: 1, deadlineMs: 1000 }, manualClock());
    a.unlock();
    expect(await a.run('encrypt', () => Promise.resolve(7))).toBe(7);
    expect(await code(a.run('encrypt', () => Promise.reject(new CtError('ACL_DENIED', 'x'))))).toBe('ACL_DENIED');
    expect(a.stats().active).toBe(0);
    const ctl = new AbortController();
    const late = a.run(
      'encrypt',
      async () => {
        ctl.abort();
        await flush();
        return 'late-secret';
      },
      ctl.signal,
    );
    expect(await code(late)).toBe('CANCELLED');
    expect(a.stats().active).toBe(0);
  });
});

/** Deterministic PRNG (mulberry32) for the seeded synthetic workload. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('SessionAuthority seeded synthetic stress (local, no provider)', () => {
  it('20,000 requests with cancellations, deadlines, locks: never more than one active lease', async () => {
    const SEED = 0x13_07;
    const N = 20_000;
    const rnd = prng(SEED);
    const a = new SessionAuthority({ maxQueued: 8, deadlineMs: 50 });
    a.unlock();
    let inside = 0;
    let maxInside = 0;
    const outcomes: Record<string, number> = {};
    const t0 = performance.now();
    const heap0 = process.memoryUsage().heapUsed;
    const batch: Promise<void>[] = [];
    for (let i = 0; i < N; i++) {
      const r = rnd();
      if (r < 0.002) a.lock();
      if (!a.unlocked && rnd() < 0.5) a.unlock();
      const ctl = new AbortController();
      const p = a
        .run(
          rnd() < 0.5 ? 'encrypt' : 'user-decrypt',
          async (lease: Lease) => {
            inside += 1;
            maxInside = Math.max(maxInside, inside);
            try {
              const steps = 1 + Math.floor(rnd() * 3);
              for (let s = 0; s < steps; s++) {
                if (rnd() < 0.05) ctl.abort();
                await new Promise((res) => setTimeout(res, rnd() < 0.01 ? 60 : 0));
                lease.checkpoint();
              }
              return i;
            } finally {
              inside -= 1;
            }
          },
          ctl.signal,
        )
        .then(
          () => {
            outcomes['ok'] = (outcomes['ok'] ?? 0) + 1;
          },
          (e: unknown) => {
            const c = e instanceof CtError ? e.code : 'raw';
            outcomes[c] = (outcomes[c] ?? 0) + 1;
          },
        );
      batch.push(p);
      if (batch.length >= 64) await Promise.all(batch.splice(0));
    }
    await Promise.all(batch);
    const ms = performance.now() - t0;
    const st = a.stats();
    expect(maxInside).toBe(1);
    expect(st.peakActive).toBe(1);
    expect(st.peakQueued).toBeLessThanOrEqual(8);
    expect(st.active).toBe(0);
    expect(st.queued).toBe(0);
    expect(outcomes['raw']).toBeUndefined();
    expect(Object.values(outcomes).reduce((x, y) => x + y, 0)).toBe(N);
    expect(outcomes['ok']).toBeGreaterThan(0);
    expect(outcomes['QUEUE_FULL']).toBeGreaterThan(0);
    // Recorded, not asserted beyond sanity (environment dependent).
    console.info(
      `[P13-07 stress] seed=${SEED} n=${N} ms=${ms.toFixed(0)} heapDeltaMB=${((process.memoryUsage().heapUsed - heap0) / 1e6).toFixed(1)} ` +
        `outcomes=${JSON.stringify(outcomes)} stats=${JSON.stringify(st)}`,
    );
  }, 120_000);

  it('repeated unlock/lock cycles leave no timers, waiters or leases behind', async () => {
    const clock = manualClock();
    const a = new SessionAuthority({ maxQueued: 4, deadlineMs: 1000 }, clock);
    for (let i = 0; i < 500; i++) {
      a.unlock();
      const l = await a.acquire('encrypt');
      const qs = [a.acquire('encrypt'), a.acquire('encrypt')];
      a.lock();
      await Promise.all(qs.map(code));
      l.release();
    }
    expect(clock.pending()).toBe(0);
    expect(a.stats()).toMatchObject({ active: 0, queued: 0, peakActive: 1 });
  });
});
