/**
 * Seeded model-based fuzz of `SessionAuthority` on a manual clock (no real timers). Complements `authority.test.ts`,
 * whose stress drives `run()` with real timers, and `composition.security-stress.test.ts` (fixed scenarios): here
 * hundreds of random acquire / caller-abort / release (including double and stale release) / checkpoint / lock /
 * re-unlock / clock-advance operations are applied to the real class and to an independent reference model, and
 * after every operation the observable state must agree, together with invariants stated without the model:
 *  - at most one lease is held at any time, and `stats().active` says so;
 *  - grants are FIFO and never after the waiter's deadline;
 *  - a lease signal is aborted exactly when the lease was revoked (cancel, deadline, lock, re-unlock) or released;
 *  - a released, revoked or stale lease never passes `checkpoint()`;
 *  - every live waiter has a timer, and after everything is released no timer, waiter or lease is left.
 * A failing run prints its seed, step and recent operations.
 */
import { describe, expect, it } from 'vitest';
import { CtError } from '../errors.js';
import { SessionAuthority, type AuthorityClock, type Lease } from './authority.js';

const SEEDS = [0x13_07_a1, 0x13_07_a2, 0x13_07_a3, 0x13_07_a4, 0x13_07_a5, 0x13_07_a6];
const STEPS = 700;
const DEADLINE = 100;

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

class ManualClock implements AuthorityClock {
  now_ = 0;
  id = 0;
  readonly timers = new Map<number, { at: number; fn: () => void }>();
  readonly now = (): number => this.now_;
  readonly setTimer = (fn: () => void, ms: number): number => {
    this.id += 1;
    this.timers.set(this.id, { at: this.now_ + ms, fn });
    return this.id;
  };
  readonly clearTimer = (t: unknown): void => {
    this.timers.delete(t as number);
  };
  /** The clock moves but no timer callback runs (a busy event loop): deadlines pass unnoticed until a checkpoint or grant. */
  skip(ms: number): void {
    this.now_ += ms;
  }
  advance(ms: number): void {
    this.now_ += ms;
    for (const [k, t] of [...this.timers].sort((a, b) => a[1].at - b[1].at)) {
      if (t.at <= this.now_ && this.timers.has(k)) {
        this.timers.delete(k);
        t.fn();
      }
    }
  }
}

type Reason = 'CANCELLED' | 'TIMEOUT' | 'SESSION_LOCKED' | 'STALE_RESULT';

interface Job {
  readonly id: number;
  readonly seq: number;
  readonly ctl: AbortController | undefined;
  // observed
  settled: 'pending' | 'granted' | 'rejected';
  rejection?: string;
  lease?: Lease;
  grantedAt?: number;
  // model
  m: {
    state: 'queued' | 'active' | 'released' | 'rejected';
    reason: Reason | undefined;
    rejection: string | undefined;
    deadlineAt: number;
    epoch: number;
    listener: boolean;
    timer: boolean;
  };
}

class Violation extends Error {}

class Harness {
  readonly rnd: () => number;
  readonly clock = new ManualClock();
  readonly auth: SessionAuthority;
  readonly jobs: Job[] = [];
  readonly trace: string[] = [];
  step = 0;
  // model
  unlocked = false;
  epoch = 0;
  active: Job | undefined;
  queue: Job[] = [];
  counters = { granted: 0, queueFull: 0, locked: 0, cancelled: 0, timedOut: 0, peakQueued: 0, peakActive: 0 };
  grantOrder: number[] = [];
  held = 0;
  readonly counts: Record<string, number> = {};

  constructor(
    readonly seed: number,
    readonly maxQueued: number,
  ) {
    this.rnd = prng(seed);
    this.auth = new SessionAuthority({ maxQueued, deadlineMs: DEADLINE }, this.clock);
  }

  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.rnd() * xs.length)] as T;
  }
  log(s: string): void {
    this.trace.push(`#${String(this.step)} t=${String(this.clock.now_)} ${s}`);
  }
  fail(msg: string): never {
    throw new Violation(`${msg}\n  seed=0x${this.seed.toString(16)} step=${String(this.step)} maxQueued=${String(this.maxQueued)}\n  recent:\n    ${this.trace.slice(-16).join('\n    ')}`);
  }
  tick(name: string): void {
    this.counts[name] = (this.counts[name] ?? 0) + 1;
  }

  // ---- model ------------------------------------------------------------------------------------------------
  mGrant(j: Job): void {
    this.active = j;
    j.m.state = 'active';
    this.counters.granted += 1;
    this.counters.peakActive = 1;
    this.grantOrder.push(j.seq);
  }
  mReject(j: Job, code: string): void {
    j.m.state = 'rejected';
    j.m.rejection = code;
    j.m.timer = false;
    j.m.listener = false;
    j.m.reason = code as Reason;
  }
  mNext(): void {
    while (this.active === undefined) {
      const w = this.queue.shift();
      if (w === undefined) return;
      if (this.clock.now_ >= w.m.deadlineAt) {
        this.counters.timedOut += 1;
        this.mReject(w, 'TIMEOUT');
        continue;
      }
      this.mGrant(w);
    }
  }
  mDeadline(j: Job): void {
    if (j.m.reason !== undefined) return;
    this.counters.timedOut += 1;
    if (this.active === j) j.m.reason = 'TIMEOUT';
    else {
      const i = this.queue.indexOf(j);
      if (i >= 0) {
        this.queue.splice(i, 1);
        this.mReject(j, 'TIMEOUT');
      }
    }
  }

  // ---- operations -------------------------------------------------------------------------------------------
  opAcquire(): void {
    const seq = this.jobs.length;
    const mode = this.pick(['plain', 'plain', 'abortable', 'abortable', 'pre-aborted'] as const);
    const ctl = mode === 'plain' ? undefined : new AbortController();
    if (mode === 'pre-aborted') ctl?.abort();
    const job: Job = { id: seq, seq, ctl, settled: 'pending', m: { state: 'queued', reason: undefined, rejection: undefined, deadlineAt: 0, epoch: this.epoch, listener: false, timer: false } };
    this.jobs.push(job);
    this.log(`acquire j${String(seq)} ${mode}`);
    this.auth.acquire('encrypt', ctl?.signal).then(
      (lease) => {
        job.settled = 'granted';
        job.lease = lease;
        job.grantedAt = this.clock.now_;
        this.held += 1;
        if (this.held > 1) this.fail('more than one lease held at once');
      },
      (e: unknown) => {
        job.settled = 'rejected';
        job.rejection = e instanceof CtError ? e.code : `RAW:${String(e)}`;
      },
    );
    // model
    if (!this.unlocked) {
      this.counters.locked += 1;
      this.mReject(job, 'SESSION_LOCKED');
    } else if (ctl?.signal.aborted === true) {
      this.counters.cancelled += 1;
      this.mReject(job, 'CANCELLED');
    } else if (this.active !== undefined && this.queue.length >= this.maxQueued) {
      this.counters.queueFull += 1;
      this.mReject(job, 'QUEUE_FULL');
    } else {
      job.m.deadlineAt = this.clock.now_ + DEADLINE;
      job.m.timer = true;
      job.m.listener = ctl !== undefined;
      if (this.active === undefined) this.mGrant(job);
      else {
        this.queue.push(job);
        this.counters.peakQueued = Math.max(this.counters.peakQueued, this.queue.length);
      }
    }
  }

  opCallerAbort(): void {
    const candidates = this.jobs.filter((j) => j.ctl !== undefined && !j.ctl.signal.aborted);
    if (candidates.length === 0) return;
    const j = this.pick(candidates);
    this.log(`caller-abort j${String(j.seq)} (${j.m.state})`);
    j.ctl?.abort();
    if (!j.m.listener) return; // listener already unlinked: nothing happens
    this.counters.cancelled += 1;
    if (this.active === j) {
      j.m.reason ??= 'CANCELLED';
    } else {
      const i = this.queue.indexOf(j);
      if (i >= 0) {
        this.queue.splice(i, 1);
        this.mReject(j, 'CANCELLED');
      }
    }
  }

  opRelease(): void {
    const candidates = this.jobs.filter((j) => j.lease !== undefined);
    if (candidates.length === 0) return;
    const j = this.pick(candidates);
    const stale = j.m.state === 'released';
    this.log(`release j${String(j.seq)} ${stale ? '(again)' : `(${j.m.state}, reason ${String(j.m.reason)})`}`);
    j.lease?.release();
    if (j.m.state === 'released') return;
    j.m.state = 'released';
    j.m.timer = false;
    j.m.listener = false;
    if (j.settled === 'granted') this.held -= 1;
    if (this.active === j) this.active = undefined;
    this.mNext();
  }

  opCheckpoint(): void {
    const candidates = this.jobs.filter((j) => j.lease !== undefined);
    if (candidates.length === 0) return;
    const j = this.pick(candidates);
    // Expected, from the model and the semantic rules.
    let expected: string | undefined;
    if (j.m.state !== 'released') {
      if (j.m.reason === undefined && this.clock.now_ >= j.m.deadlineAt) {
        this.mDeadline(j);
      }
      if (j.m.reason !== undefined) expected = j.m.reason;
      else if (j.m.epoch !== this.epoch) expected = 'STALE_RESULT';
    } else {
      expected = j.m.reason ?? (j.m.epoch !== this.epoch ? 'STALE_RESULT' : 'STALE_RESULT');
    }
    let actual: string | undefined;
    try {
      j.lease?.checkpoint();
    } catch (e) {
      actual = e instanceof CtError ? e.code : `RAW:${String(e)}`;
    }
    this.log(`checkpoint j${String(j.seq)} -> ${String(actual)}`);
    if (expected === undefined && actual !== undefined) this.fail(`checkpoint of j${String(j.seq)} threw ${actual} on a valid lease`);
    if (expected !== undefined && actual === undefined) this.fail(`checkpoint of j${String(j.seq)} passed but expected ${expected}`);
    // A released lease may report either its revocation reason or STALE_RESULT; both are refusals. Only compare exactly when live.
    if (j.m.state !== 'released' && actual !== expected) this.fail(`checkpoint of live j${String(j.seq)} threw ${String(actual)}, expected ${String(expected)}`);
  }

  opLock(): void {
    this.log('lock');
    this.auth.lock();
    this.epoch += 1;
    this.unlocked = false;
    for (const w of this.queue.splice(0)) this.mReject(w, 'SESSION_LOCKED');
    if (this.active !== undefined) this.active.m.reason ??= 'SESSION_LOCKED';
  }

  opUnlock(): void {
    this.log('unlock');
    this.auth.unlock();
    this.epoch += 1;
    this.unlocked = true;
    for (const w of this.queue.splice(0)) this.mReject(w, 'STALE_RESULT');
    if (this.active !== undefined) this.active.m.reason ??= 'STALE_RESULT';
  }

  opAdvance(): void {
    const ms = this.pick([0, 1, 5, 20, 49, 50, 99, 100, 101, 150, 400]);
    this.log(`advance ${String(ms)}`);
    // model: fire timers in (at, insertion) order, as the manual clock does
    const due = this.jobs.filter((j) => j.m.timer && j.m.deadlineAt <= this.clock.now_ + ms).sort((a, b) => a.m.deadlineAt - b.m.deadlineAt || a.seq - b.seq);
    this.clock.advance(ms);
    for (const j of due) {
      j.m.timer = false;
      this.mDeadline(j);
    }
  }

  opSkip(): void {
    const ms = this.pick([1, 30, 60, 99, 100, 101, 250]);
    this.log(`skip ${String(ms)} (clock moves, timers do not fire)`);
    this.clock.skip(ms);
  }

  // ---- checks -----------------------------------------------------------------------------------------------
  async flush(): Promise<void> {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }

  check(): void {
    const st = this.auth.stats();
    const m = this.counters;
    const live = this.jobs.filter((j) => j.m.state === 'queued' || j.m.state === 'active');
    const expectedStats = { active: this.active === undefined ? 0 : 1, queued: this.queue.length, peakActive: m.peakActive, peakQueued: m.peakQueued, granted: m.granted, refusedQueueFull: m.queueFull, refusedLocked: m.locked, cancelled: m.cancelled, timedOut: m.timedOut };
    for (const [k, v] of Object.entries(expectedStats)) {
      if ((st as unknown as Record<string, number>)[k] !== v) this.fail(`stats.${k} is ${String((st as unknown as Record<string, number>)[k])}, model says ${String(v)}`);
    }
    if (st.active > 1 || st.peakActive > 1) this.fail('more than one active lease');
    if (st.queued > this.maxQueued || st.peakQueued > this.maxQueued) this.fail('queue exceeded its limit');
    // every live waiter has a timer; nothing else does
    const timerJobs = this.jobs.filter((j) => j.m.timer).length;
    if (this.clock.timers.size !== timerJobs) this.fail(`timers ${String(this.clock.timers.size)} but model expects ${String(timerJobs)}`);
    if (this.clock.timers.size > live.length) this.fail('a timer outlived its waiter');
    for (const j of this.jobs) {
      const want = j.m.state === 'queued' ? 'pending' : j.m.state === 'rejected' ? 'rejected' : 'granted';
      if (j.settled !== want) this.fail(`j${String(j.seq)} is ${j.settled}, model says ${want} (${j.m.state})`);
      if (j.m.state === 'rejected' && j.rejection !== j.m.rejection) this.fail(`j${String(j.seq)} rejected with ${String(j.rejection)}, model says ${String(j.m.rejection)}`);
      if (j.lease !== undefined) {
        const aborted = j.lease.signal.aborted;
        const wantAborted = j.m.state === 'released' || j.m.reason !== undefined;
        if (aborted !== wantAborted) this.fail(`j${String(j.seq)} signal.aborted=${String(aborted)}, expected ${String(wantAborted)}`);
        if (j.grantedAt !== undefined && j.grantedAt >= j.m.deadlineAt) this.fail(`j${String(j.seq)} was granted at or after its deadline`);
      }
    }
    // FIFO: grants are in acquisition order
    for (let i = 1; i < this.grantOrder.length; i++) if ((this.grantOrder[i] as number) < (this.grantOrder[i - 1] as number)) this.fail('grants are not FIFO');
    // never grant while the (revoked) active lease is still held
    const heldNow = this.jobs.filter((j) => j.settled === 'granted' && j.m.state !== 'released').length;
    if (heldNow > 1) this.fail('two unreleased leases');
    if (heldNow !== st.active) this.fail('stats.active disagrees with the leases actually held');
  }

  async stepOnce(): Promise<void> {
    this.step += 1;
    const r = this.rnd();
    if (r < 0.28) {
      this.tick('acquire');
      this.opAcquire();
    } else if (r < 0.38) {
      this.tick('caller-abort');
      this.opCallerAbort();
    } else if (r < 0.54) {
      this.tick('release');
      this.opRelease();
    } else if (r < 0.66) {
      this.tick('checkpoint');
      this.opCheckpoint();
    } else if (r < 0.7) {
      this.tick('lock');
      this.opLock();
    } else if (r < 0.8) {
      this.tick('unlock');
      this.opUnlock();
    } else if (r < 0.9) {
      this.tick('advance');
      this.opAdvance();
    } else {
      this.tick('skip');
      this.opSkip();
    }
    await this.flush();
    this.check();
  }

  /** Releases everything, drains the queue and proves nothing leaked. */
  async drain(): Promise<void> {
    this.opUnlock();
    await this.flush();
    this.check();
    for (let guard = 0; guard < 200; guard++) {
      const held = this.jobs.filter((j) => j.lease !== undefined && j.m.state === 'active');
      if (held.length === 0 && this.queue.length === 0) break;
      for (const j of held) {
        j.lease?.release();
        j.m.state = 'released';
        j.m.timer = false;
        j.m.listener = false;
        this.held -= 1;
        this.active = undefined;
        this.mNext();
      }
      await this.flush();
      this.check();
      if (this.queue.length > 0 && this.active === undefined) this.fail('queue not empty with no active lease');
    }
    this.opLock();
    await this.flush();
    this.check();
    const st = this.auth.stats();
    if (st.active !== 0 || st.queued !== 0) this.fail(`lease or waiter leaked: ${JSON.stringify(st)}`);
    if (this.clock.timers.size !== 0) this.fail(`${String(this.clock.timers.size)} timers leaked`);
    if (this.jobs.some((j) => j.settled === 'pending')) this.fail('an acquire promise never settled');
    if (this.jobs.some((j) => j.rejection?.startsWith('RAW:'))) this.fail('a raw (non-CtError) rejection');
    // And the authority is usable again.
    this.opUnlock();
    const lease = await this.auth.acquire('artifact');
    lease.release();
  }
}

describe('model-based fuzz: SessionAuthority on a manual clock', () => {
  it.each(SEEDS.flatMap((s) => [[s, 0], [s, 2], [s, 6]] as const))('matches the reference model and keeps one lease at a time, seed %i maxQueued %i', async (seed, maxQueued) => {
    const h = new Harness(seed, maxQueued);
    h.opUnlock();
    await h.flush();
    for (let i = 0; i < STEPS; i++) await h.stepOnce();
    await h.drain();
    // The generator reached the cases that matter.
    expect(h.counters.granted).toBeGreaterThan(5);
    expect(h.counters.timedOut).toBeGreaterThan(0);
    expect(h.counters.cancelled).toBeGreaterThan(0);
    if (maxQueued > 0) expect(h.counters.peakQueued).toBeGreaterThan(0);
    expect(h.counters.queueFull + h.counters.locked).toBeGreaterThan(0);
  });
});
