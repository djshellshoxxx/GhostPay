import { FlowError } from './errors.js';

/** Injected time source in unix milliseconds. Never read globals. */
export type Clock = () => number;

/** Lifecycle of a queued policy change. */
export type ChangeStatus = 'pending' | 'cancelled' | 'activated' | 'executed';

/** A queued policy change. `payload` is opaque to this package. */
export interface PendingChange {
  readonly id: string;
  readonly kind: string;
  /** Human-readable summary for the confirmation UI. */
  readonly summary: string;
  readonly payload: string;
  readonly createdAt: number;
  readonly activatesAt: number;
  readonly status: ChangeStatus;
  readonly cancelledAt?: number;
  readonly activatedAt?: number;
  /** Reference (e.g. tx hash) of the on-chain effect, once executed. */
  readonly executedRef?: string;
}

/** Input to {@link UndoQueue.submit}. */
export interface SubmitInput {
  readonly id: string;
  readonly kind: string;
  readonly summary: string;
  readonly payload: string;
  /** Undo window length in ms. */
  readonly delayMs: number;
}

/** Queue limits. */
export interface UndoOptions {
  readonly minDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxPending?: number;
}

/** Why cancel was refused. */
export type CancelRefusal =
  'NOT_FOUND' | 'WINDOW_CLOSED' | 'ALREADY_CANCELLED' | 'ALREADY_ACTIVATED' | 'EXECUTED_ON_CHAIN';

export type CancelResult =
  | { readonly ok: true; readonly change: PendingChange }
  | { readonly ok: false; readonly reason: CancelRefusal };

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const KIND_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const REF_RE = /^[A-Za-z0-9:_.-]{1,128}$/;
const MAX_PAYLOAD = 4096;
const MAX_SUMMARY = 280;

function isTime(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

/**
 * Local undo window for policy changes before they activate. Only the pending (not yet activated) stage is
 * cancellable; once a change is activated or executed on chain the queue refuses to cancel and says why.
 *
 * - The window is half-open: cancellable while now < activatesAt; exactly at activatesAt it is closed.
 * - The clock is injected and clamped monotonic: a clock that jumps backwards cannot re-open or extend a window.
 *
 * @security This is a client-side safety net, not a protocol guarantee. It never reverses an executed on-chain
 *   effect; use a real on-chain cancel transaction for that where the contract allows it.
 */
function readOwnDataObject(v: unknown): Record<string, unknown> | null {
  try {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
    const proto = Object.getPrototypeOf(v) as unknown;
    if (proto !== Object.prototype && proto !== null) return null;
    if (Object.getOwnPropertySymbols(v).length !== 0) return null;
    const own = Object.keys(v);
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const k of own) {
      const desc = Object.getOwnPropertyDescriptor(v, k);
      if (!desc || !desc.enumerable || !('value' in desc)) return null;
      out[k] = desc.value;
    }
    return out;
  } catch {
    return null;
  }
}

export class UndoQueue {
  private readonly items = new Map<string, PendingChange>();
  private lastNow = 0;
  private readonly minDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxPending: number;

  constructor(
    private readonly clock: Clock,
    opts: UndoOptions = {},
  ) {
    if (typeof clock !== 'function') throw new FlowError('BAD_CLOCK');
    if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) {
      throw new FlowError('BAD_OPTION');
    }
    try {
      const rawMin = opts.minDelayMs;
      const rawMax = opts.maxDelayMs;
      const rawMaxPending = opts.maxPending;
      this.minDelayMs = rawMin === undefined ? 1000 : rawMin;
      this.maxDelayMs = rawMax === undefined ? 30 * 24 * 3600 * 1000 : rawMax;
      this.maxPending = rawMaxPending === undefined ? 256 : rawMaxPending;
    } catch {
      throw new FlowError('BAD_OPTION');
    }
    if (
      !isTime(this.minDelayMs) ||
      !isTime(this.maxDelayMs) ||
      this.minDelayMs > this.maxDelayMs ||
      !Number.isSafeInteger(this.maxPending) ||
      this.maxPending < 1
    ) {
      throw new FlowError('BAD_OPTION');
    }
  }

  private now(): number {
    const n = this.clock();
    if (!isTime(n)) throw new FlowError('BAD_CLOCK');
    if (n > this.lastNow) this.lastNow = n;
    return this.lastNow;
  }

  /** Queue a change. @throws FlowError BAD_CHANGE | DUPLICATE_ID | QUEUE_FULL | BAD_CLOCK */
  submit(input: SubmitInput): PendingChange {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new FlowError('BAD_CHANGE');
    }
    let id: unknown;
    let kind: unknown;
    let summary: unknown;
    let payload: unknown;
    let delayMs: unknown;
    try {
      id = input.id;
      kind = input.kind;
      summary = input.summary;
      payload = input.payload;
      delayMs = input.delayMs;
    } catch {
      throw new FlowError('BAD_CHANGE');
    }
    if (typeof id !== 'string' || !ID_RE.test(id) || typeof kind !== 'string' || !KIND_RE.test(kind)) {
      throw new FlowError('BAD_CHANGE');
    }
    if (typeof summary !== 'string' || summary.length === 0 || summary.length > MAX_SUMMARY)
      throw new FlowError('BAD_CHANGE');
    if (typeof payload !== 'string' || payload.length > MAX_PAYLOAD)
      throw new FlowError('BAD_CHANGE');
    if (!isTime(delayMs) || delayMs < this.minDelayMs || delayMs > this.maxDelayMs)
      throw new FlowError('BAD_CHANGE');
    if (this.items.has(id)) throw new FlowError('DUPLICATE_ID');
    let pending = 0;
    for (const c of this.items.values()) if (c.status === 'pending') pending++;
    if (pending >= this.maxPending) throw new FlowError('QUEUE_FULL');
    const now = this.now();
    const activatesAt = now + delayMs;
    if (!Number.isSafeInteger(activatesAt) || activatesAt < now) throw new FlowError('BAD_CHANGE');
    const c: PendingChange = {
      id,
      kind,
      summary,
      payload,
      createdAt: now,
      activatesAt,
      status: 'pending',
    };
    this.items.set(c.id, c);
    return c;
  }

  /** Cancel a pending change strictly before its activation time. Never throws for refusals. */
  cancel(id: string): CancelResult {
    if (typeof id !== 'string') return { ok: false, reason: 'NOT_FOUND' };
    const c = this.items.get(id);
    if (c === undefined) return { ok: false, reason: 'NOT_FOUND' };
    if (c.status === 'cancelled') return { ok: false, reason: 'ALREADY_CANCELLED' };
    if (c.status === 'executed') return { ok: false, reason: 'EXECUTED_ON_CHAIN' };
    if (c.status === 'activated') return { ok: false, reason: 'ALREADY_ACTIVATED' };
    const now = this.now();
    if (now >= c.activatesAt) return { ok: false, reason: 'WINDOW_CLOSED' };
    const next: PendingChange = { ...c, status: 'cancelled', cancelledAt: now };
    this.items.set(id, next);
    return { ok: true, change: next };
  }

  /** Pending changes whose window has closed and which may now be activated, oldest first. */
  due(): PendingChange[] {
    const now = this.now();
    return this.list().filter((c) => c.status === 'pending' && now >= c.activatesAt);
  }

  /** Mark a due change as activated (the caller then performs the real action). @throws FlowError INVALID_TRANSITION */
  activate(id: string): PendingChange {
    const c = typeof id === 'string' ? this.items.get(id) : undefined;
    const now = this.now();
    if (c === undefined || c.status !== 'pending' || now < c.activatesAt)
      throw new FlowError('INVALID_TRANSITION');
    const next: PendingChange = { ...c, status: 'activated', activatedAt: now };
    this.items.set(id, next);
    return next;
  }

  /** Record that an activated change took effect on chain; from here it can never be cancelled. */
  markExecuted(id: string, ref: string): PendingChange {
    const c = typeof id === 'string' ? this.items.get(id) : undefined;
    if (c === undefined || c.status !== 'activated' || typeof ref !== 'string' || !REF_RE.test(ref))
      throw new FlowError('INVALID_TRANSITION');
    const next: PendingChange = { ...c, status: 'executed', executedRef: ref };
    this.items.set(id, next);
    return next;
  }

  /** Milliseconds left to cancel, or 0 when the window is closed or the change is not pending. */
  remainingMs(id: string): number {
    if (typeof id !== 'string') return 0;
    const c = this.items.get(id);
    if (c === undefined || c.status !== 'pending') return 0;
    return Math.max(0, c.activatesAt - this.now());
  }

  get(id: string): PendingChange | undefined {
    return typeof id === 'string' ? this.items.get(id) : undefined;
  }

  /** All changes ordered by (createdAt, id). */
  list(): PendingChange[] {
    return [...this.items.values()].sort(
      (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  /** Serializable copy for local storage. */
  snapshot(): { readonly lastNow: number; readonly items: readonly PendingChange[] } {
    return { lastNow: this.lastNow, items: this.list() };
  }

  /**
   * Rebuild a queue from untrusted stored data, validating every field and status invariant.
   * @throws FlowError BAD_SNAPSHOT
   */
  static restore(clock: Clock, data: unknown, opts: UndoOptions = {}): UndoQueue {
    const q = new UndoQueue(clock, opts);
    const snap = readOwnDataObject(data);
    if (snap === null) throw new FlowError('BAD_SNAPSHOT');
    const lastNow = snap['lastNow'];
    const rawList = snap['items'];
    if (!isTime(lastNow) || !Array.isArray(rawList) || rawList.length > 100000)
      throw new FlowError('BAD_SNAPSHOT');
    const itemsList: readonly unknown[] = rawList;
    q.lastNow = lastNow;
    for (let i = 0; i < itemsList.length; i += 1) {
      let elem: unknown;
      try {
        if (!Object.hasOwn(itemsList, i)) throw new FlowError('BAD_SNAPSHOT');
        elem = itemsList[i];
      } catch {
        throw new FlowError('BAD_SNAPSHOT');
      }
      const r = readOwnDataObject(elem);
      if (r === null) throw new FlowError('BAD_SNAPSHOT');
      const st = r['status'];
      const id = r['id'];
      const kind = r['kind'];
      const summary = r['summary'];
      const payload = r['payload'];
      const createdAt = r['createdAt'];
      const activatesAt = r['activatesAt'];
      if (
        typeof id !== 'string' ||
        !ID_RE.test(id) ||
        typeof kind !== 'string' ||
        !KIND_RE.test(kind) ||
        typeof summary !== 'string' ||
        summary.length === 0 ||
        summary.length > MAX_SUMMARY ||
        typeof payload !== 'string' ||
        payload.length > MAX_PAYLOAD ||
        !isTime(createdAt) ||
        !isTime(activatesAt) ||
        activatesAt < createdAt ||
        (st !== 'pending' && st !== 'cancelled' && st !== 'activated' && st !== 'executed') ||
        q.items.has(id)
      ) {
        throw new FlowError('BAD_SNAPSHOT');
      }
      const base: PendingChange = {
        id,
        kind,
        summary,
        payload,
        createdAt,
        activatesAt,
        status: st,
      };
      let c: PendingChange = base;
      if (st === 'cancelled') {
        const cancelledAt = r['cancelledAt'];
        if (!isTime(cancelledAt) || cancelledAt < createdAt || cancelledAt >= activatesAt)
          throw new FlowError('BAD_SNAPSHOT');
        c = { ...base, cancelledAt };
      } else if (st === 'activated' || st === 'executed') {
        const activatedAt = r['activatedAt'];
        if (!isTime(activatedAt) || activatedAt < activatesAt)
          throw new FlowError('BAD_SNAPSHOT');
        c = { ...base, activatedAt };
        if (st === 'executed') {
          const executedRef = r['executedRef'];
          if (typeof executedRef !== 'string' || !REF_RE.test(executedRef))
            throw new FlowError('BAD_SNAPSHOT');
          c = { ...c, executedRef };
        }
      }
      q.items.set(c.id, c);
    }
    return q;
  }
}
