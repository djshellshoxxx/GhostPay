import { CtError } from '../errors.js';

/**
 * P13-07 session authority (qualification composition only).
 *
 * One unlocked session holds at most ONE lease at a time. A lease is the right to run one SDK instance (its WASM worker,
 * key material and relayer requests) from `open` to `close`. Further requests wait in a bounded FIFO queue or are
 * refused (`QUEUE_FULL`); nothing ever runs a second lease in parallel. Locking the session bumps the epoch, aborts the
 * active lease and rejects every queued request (`SESSION_LOCKED`). Every await in a lease is followed by
 * `checkpoint()`, which throws once the lease is cancelled, timed out or belongs to an older epoch, so a late SDK
 * result is never returned (`STALE_RESULT`).
 */

/** Operation kinds, recorded in stats only (no handles, addresses or amounts). */
export type LeaseKind = 'artifact' | 'encrypt' | 'user-decrypt' | 'public-decrypt';

/** Limits of one {@link SessionAuthority}. */
export interface AuthorityLimits {
  /** Requests allowed to wait behind the active lease. `0` refuses everything while a lease is active. */
  readonly maxQueued: number;
  /** Deadline of one request, from enqueue to release, in ms. */
  readonly deadlineMs: number;
}

/** Clock and timer hooks; injectable for deterministic tests. */
export interface AuthorityClock {
  readonly now: () => number;
  readonly setTimer: (fn: () => void, ms: number) => unknown;
  readonly clearTimer: (t: unknown) => void;
}

const SYSTEM_CLOCK: AuthorityClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

/** The active right to run one SDK instance. Release it exactly once (idempotent). */
export interface Lease {
  readonly kind: LeaseKind;
  readonly epoch: number;
  /** Aborted on cancel, deadline, lock or release. Pass it to every SDK request. */
  readonly signal: AbortSignal;
  /** Throws `CANCELLED`, `TIMEOUT`, `SESSION_LOCKED` or `STALE_RESULT` when the lease is no longer valid (an elapsed deadline counts even before its timer runs). */
  checkpoint(): void;
  /** Milliseconds left before the deadline (>= 0). */
  remainingMs(): number;
  release(): void;
}

/** Counters for the stress and resource qualification. */
export interface AuthorityStats {
  readonly active: number;
  readonly queued: number;
  readonly peakActive: number;
  readonly peakQueued: number;
  readonly granted: number;
  readonly refusedQueueFull: number;
  readonly refusedLocked: number;
  readonly cancelled: number;
  readonly timedOut: number;
}

type Reason = 'CANCELLED' | 'TIMEOUT' | 'SESSION_LOCKED' | 'STALE_RESULT';

const MESSAGES: Record<Reason, string> = {
  CANCELLED: 'operation cancelled',
  TIMEOUT: 'operation deadline exceeded',
  SESSION_LOCKED: 'session is locked',
  STALE_RESULT: 'result belongs to an older session',
};

interface Waiter {
  readonly kind: LeaseKind;
  readonly epoch: number;
  readonly deadlineAt: number;
  readonly ctl: AbortController;
  readonly resolve: (l: Lease) => void;
  readonly reject: (e: CtError) => void;
  timer: unknown;
  unlink: () => void;
  reason: Reason | undefined;
}

/** Maximum queue length accepted by the constructor; a larger queue is an authority expansion in disguise. */
export const MAX_QUEUED_LIMIT = 64;
/** Maximum per-request deadline (10 minutes). The SDK's own default is one hour. */
export const MAX_DEADLINE_MS = 600_000;

/** See the module comment. Starts locked: call {@link SessionAuthority.unlock} after the vault is unlocked. */
export class SessionAuthority {
  readonly #limits: AuthorityLimits;
  readonly #clock: AuthorityClock;
  #epoch = 0;
  #unlocked = false;
  #active: Waiter | undefined;
  readonly #queue: Waiter[] = [];
  #peakActive = 0;
  #peakQueued = 0;
  #granted = 0;
  #refusedQueueFull = 0;
  #refusedLocked = 0;
  #cancelled = 0;
  #timedOut = 0;

  public constructor(limits: AuthorityLimits, clock: AuthorityClock = SYSTEM_CLOCK) {
    if (!Number.isInteger(limits.maxQueued) || limits.maxQueued < 0 || limits.maxQueued > MAX_QUEUED_LIMIT) {
      throw new CtError('INVALID_INPUT', 'maxQueued is out of range');
    }
    if (!Number.isInteger(limits.deadlineMs) || limits.deadlineMs <= 0 || limits.deadlineMs > MAX_DEADLINE_MS) {
      throw new CtError('INVALID_INPUT', 'deadlineMs is out of range');
    }
    this.#limits = Object.freeze({ maxQueued: limits.maxQueued, deadlineMs: limits.deadlineMs });
    this.#clock = clock;
  }

  /** Current session epoch (changes on every lock and unlock). */
  public get epoch(): number {
    return this.#epoch;
  }

  /** Whether requests are accepted. */
  public get unlocked(): boolean {
    return this.#unlocked;
  }

  /** Starts a new epoch, revokes prior work (even on re-unlock), and accepts requests. Returns the epoch. */
  public unlock(): number {
    this.#epoch += 1;
    this.#unlocked = true;
    // A second unlock is also a new identity/session epoch. In-flight relayer work observes the abort signal,
    // not just RPC/signing checkpoints, so changing the epoch must revoke both active and queued authority.
    for (const w of this.#queue.splice(0)) this.#fail(w, 'STALE_RESULT');
    if (this.#active !== undefined) this.#abort(this.#active, 'STALE_RESULT');
    return this.#epoch;
  }

  /** Starts a new epoch, aborts the active lease and rejects every queued request. */
  public lock(): void {
    this.#epoch += 1;
    this.#unlocked = false;
    for (const w of this.#queue.splice(0)) this.#fail(w, 'SESSION_LOCKED');
    if (this.#active !== undefined) this.#abort(this.#active, 'SESSION_LOCKED');
  }

  /**
   * Requests the lease. Resolves when it is granted; rejects with `SESSION_LOCKED`, `QUEUE_FULL`, `CANCELLED` (caller
   * signal) or `TIMEOUT` (deadline passed while queued).
   */
  public acquire(kind: LeaseKind, signal?: AbortSignal): Promise<Lease> {
    if (!this.#unlocked) {
      this.#refusedLocked += 1;
      return Promise.reject(new CtError('SESSION_LOCKED', MESSAGES.SESSION_LOCKED));
    }
    if (signal?.aborted === true) {
      this.#cancelled += 1;
      return Promise.reject(new CtError('CANCELLED', MESSAGES.CANCELLED));
    }
    if (this.#active !== undefined && this.#queue.length >= this.#limits.maxQueued) {
      this.#refusedQueueFull += 1;
      return Promise.reject(new CtError('QUEUE_FULL', 'session work queue is full'));
    }
    return new Promise<Lease>((resolve, reject) => {
      const w: Waiter = {
        kind,
        epoch: this.#epoch,
        deadlineAt: this.#clock.now() + this.#limits.deadlineMs,
        ctl: new AbortController(),
        resolve,
        reject,
        timer: undefined,
        unlink: () => undefined,
        reason: undefined,
      };
      w.timer = this.#clock.setTimer(() => this.#onDeadline(w), this.#limits.deadlineMs);
      if (signal !== undefined) {
        const onAbort = (): void => this.#onCallerAbort(w);
        signal.addEventListener('abort', onAbort, { once: true });
        w.unlink = () => signal.removeEventListener('abort', onAbort);
      }
      if (this.#active === undefined) this.#grant(w);
      else {
        this.#queue.push(w);
        this.#peakQueued = Math.max(this.#peakQueued, this.#queue.length);
      }
    });
  }

  /** Acquires a lease, runs `fn`, checks the lease again and always releases it. */
  public async run<T>(kind: LeaseKind, fn: (lease: Lease) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const lease = await this.acquire(kind, signal);
    try {
      lease.checkpoint();
      const out = await fn(lease);
      lease.checkpoint();
      return out;
    } finally {
      lease.release();
    }
  }

  /** Counters (no operation data). */
  public stats(): AuthorityStats {
    return {
      active: this.#active === undefined ? 0 : 1,
      queued: this.#queue.length,
      peakActive: this.#peakActive,
      peakQueued: this.#peakQueued,
      granted: this.#granted,
      refusedQueueFull: this.#refusedQueueFull,
      refusedLocked: this.#refusedLocked,
      cancelled: this.#cancelled,
      timedOut: this.#timedOut,
    };
  }

  #grant(w: Waiter): void {
    this.#active = w;
    this.#granted += 1;
    this.#peakActive = Math.max(this.#peakActive, 1);
    let released = false;
    const lease: Lease = {
      kind: w.kind,
      epoch: w.epoch,
      signal: w.ctl.signal,
      checkpoint: () => {
        // The deadline timer may not have run yet (busy event loop): an elapsed deadline ends the lease here too.
        if (w.reason === undefined && !released && this.#clock.now() >= w.deadlineAt) this.#onDeadline(w);
        if (w.reason !== undefined) throw new CtError(w.reason, MESSAGES[w.reason]);
        if (w.epoch !== this.#epoch) throw new CtError('STALE_RESULT', MESSAGES.STALE_RESULT);
        if (released) throw new CtError('STALE_RESULT', MESSAGES.STALE_RESULT);
      },
      remainingMs: () => Math.max(0, w.deadlineAt - this.#clock.now()),
      release: () => {
        if (released) return;
        released = true;
        this.#clock.clearTimer(w.timer);
        w.unlink();
        if (!w.ctl.signal.aborted) w.ctl.abort();
        if (this.#active === w) this.#active = undefined;
        this.#next();
      },
    };
    w.resolve(lease);
  }

  #next(): void {
    while (this.#active === undefined) {
      const w = this.#queue.shift();
      if (w === undefined) return;
      // The deadline timer may not have run yet: never grant a lease whose deadline has already passed.
      if (this.#clock.now() >= w.deadlineAt) {
        this.#timedOut += 1;
        this.#fail(w, 'TIMEOUT');
        continue;
      }
      this.#grant(w);
    }
  }

  #onDeadline(w: Waiter): void {
    if (w.reason !== undefined) return; // already ended (cancelled, locked or timed out at a checkpoint)
    this.#timedOut += 1;
    if (this.#active === w) this.#abort(w, 'TIMEOUT');
    else this.#dequeue(w, 'TIMEOUT');
  }

  #onCallerAbort(w: Waiter): void {
    this.#cancelled += 1;
    if (this.#active === w) this.#abort(w, 'CANCELLED');
    else this.#dequeue(w, 'CANCELLED');
  }

  /** Aborts the active lease. It stays active (no second lease) until its holder releases it. */
  #abort(w: Waiter, reason: Reason): void {
    if (w.reason === undefined) w.reason = reason;
    if (!w.ctl.signal.aborted) w.ctl.abort();
  }

  #dequeue(w: Waiter, reason: Reason): void {
    const i = this.#queue.indexOf(w);
    if (i < 0) return;
    this.#queue.splice(i, 1);
    this.#fail(w, reason);
  }

  #fail(w: Waiter, reason: Reason): void {
    this.#clock.clearTimer(w.timer);
    w.unlink();
    w.reason = reason;
    w.reject(new CtError(reason, MESSAGES[reason]));
  }
}
