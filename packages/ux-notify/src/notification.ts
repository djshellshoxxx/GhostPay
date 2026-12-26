import { intIn, isRecord, normZero, ok, onlyKeys, readOwn, type Result } from './common.js';
import {
  MAX_COUNT, MAX_DEDUPE_KEYS, MAX_SEQ, MAX_TS,
  isNotificationKey, isNotificationKind, isPriority, parseSnapshot, validateParams,
  type NotificationKind, type NotificationParams, type NotificationRecord, type Priority, type QueueSnapshot,
} from './notification-record.js';
import { GENERIC_TITLE, renderRecord, type NotificationView, type Surface } from './notification-view.js';

export { NOTIFICATION_KINDS, PRIORITIES } from './notification-record.js';
export { parseSnapshot, renderRecord, validateParams };
export type {
  NotificationKind, NotificationParams, NotificationRecord, NotificationView, Priority, QueueSnapshot, Surface,
};

const RANK: Record<Priority, number> = { low: 0, normal: 1, high: 2, critical: 3 };

export interface NotificationInput {
  kind: NotificationKind;
  /** Events with the same key are ignored while the original is unexpired. */
  dedupeKey: string;
  /** Unread events sharing this key within the window merge into one entry. */
  coalesceKey?: string;
  priority?: Priority;
  params?: NotificationParams;
  /** Lifetime in ms; defaults to config.defaultTtlMs. */
  ttlMs?: number;
}

export interface QuietHours {
  /** Minutes after local midnight, 0..1439. */
  startMinute: number;
  endMinute: number;
  /** Local offset from UTC in minutes (-840..840). Injected; no Intl/tz lookups. */
  utcOffsetMinutes: number;
}

export interface QueueConfig {
  /** Injected clock (ms since epoch). */
  now: () => number;
  discreet?: boolean;
  quietHours?: QuietHours | null;
  maxSize?: number;
  coalesceWindowMs?: number;
  defaultTtlMs?: number;
  /** Optional 'Inbox' title. All other values use the generic OS title. */
  lockScreenLabel?: string;
}

export type PushOutcome =
  { outcome: 'added' | 'deduped' | 'coalesced'; id: string } | { outcome: 'rejected'; reason: string };

const DAY = 86_400_000;

function raisePriority(record: NotificationRecord, priority: Priority): void {
  if (RANK[priority] > RANK[record.priority]) {
    record.priority = priority;
    record.alerted = false;
  }
}

/**
 * In-app notification queue. Pure state machine; time comes only from the
 * injected clock.
 */
export class NotificationQueue {
  private records: NotificationRecord[] = [];
  private seq = 0;
  private discreetMode: boolean;
  private quiet: QuietHours | null;
  private readonly now: () => number;
  private readonly maxSize: number;
  private readonly windowMs: number;
  private readonly ttl: number;
  private readonly lockLabel: string;

  constructor(cfg: QueueConfig) {
    let nowFn: () => number = () => Number.NaN;
    let discreet = true;
    let quietHours: QuietHours | null = null;
    let maxSize = 50;
    let windowMs = 60_000;
    let ttl = 7 * DAY;
    let lockLabel = GENERIC_TITLE;

    this.quiet = null;
    try {
      if (isRecord(cfg)) {
        const rawNow = readOwn(cfg, 'now');
        const rawDiscreet = readOwn(cfg, 'discreet');
        const rawQuiet = readOwn(cfg, 'quietHours');
        const rawMaxSize = readOwn(cfg, 'maxSize');
        const rawWindow = readOwn(cfg, 'coalesceWindowMs');
        const rawTtl = readOwn(cfg, 'defaultTtlMs');
        const rawLockLabel = readOwn(cfg, 'lockScreenLabel');

        nowFn = typeof rawNow === 'function' ? (rawNow as () => number) : () => Number.NaN;
        discreet = rawDiscreet !== false; // privacy-by-default
        if (rawQuiet !== undefined && rawQuiet !== null) {
          this.setQuietHours(rawQuiet as QuietHours);
          quietHours = this.quiet;
        }
        maxSize = intIn(rawMaxSize, 1, 1000) ? rawMaxSize : 50;
        windowMs = intIn(rawWindow, 0, DAY) ? normZero(rawWindow) : 60_000;
        ttl = intIn(rawTtl, 1, 365 * DAY) ? rawTtl : 7 * DAY;
        lockLabel = typeof rawLockLabel === 'string' ? rawLockLabel : GENERIC_TITLE;
      }
    } catch {
      nowFn = () => Number.NaN;
      discreet = true;
      quietHours = null;
      maxSize = 50;
      windowMs = 60_000;
      ttl = 7 * DAY;
      lockLabel = GENERIC_TITLE;
    }

    this.now = nowFn;
    this.discreetMode = discreet;
    this.quiet = quietHours;
    this.maxSize = maxSize;
    this.windowMs = windowMs;
    this.ttl = ttl;
    this.lockLabel = lockLabel;
  }

  get discreet(): boolean {
    return this.discreetMode;
  }
  setDiscreet(on: boolean): void {
    this.discreetMode = on !== false;
  }

  /** Set quiet hours; returns false (unchanged) on invalid input. null clears. */
  setQuietHours(q: QuietHours | null): boolean {
    if (q === null) {
      this.quiet = null;
      return true;
    }
    try {
      if (!isRecord(q) || !onlyKeys(q, ['startMinute', 'endMinute', 'utcOffsetMinutes'])) return false;
      const startMinute = readOwn(q, 'startMinute');
      const endMinute = readOwn(q, 'endMinute');
      const utcOffsetMinutes = readOwn(q, 'utcOffsetMinutes');
      if (
        !intIn(startMinute, 0, 1439) ||
        !intIn(endMinute, 0, 1439) ||
        !intIn(utcOffsetMinutes, -840, 840)
      )
        return false;
      this.quiet = {
        startMinute: normZero(startMinute),
        endMinute: normZero(endMinute),
        utcOffsetMinutes: normZero(utcOffsetMinutes),
      };
      return true;
    } catch {
      return false;
    }
  }

  private readClock(): number | null {
    try {
      const t = this.now();
      if (typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > MAX_TS) return null;
      return normZero(Math.floor(t));
    } catch {
      return null;
    }
  }

  /** True when the injected clock is inside quiet hours (start==end means none). */
  isQuietNow(): boolean {
    const q = this.quiet;
    if (q === null || q.startMinute === q.endMinute) return false;
    const t = this.readClock();
    if (t === null) return true;
    const m = (((Math.floor(t / 60_000) + q.utcOffsetMinutes) % 1440) + 1440) % 1440;
    return q.startMinute < q.endMinute
      ? m >= q.startMinute && m < q.endMinute
      : m >= q.startMinute || m < q.endMinute;
  }

  private live(): NotificationRecord[] {
    const t = this.readClock();
    if (t === null) return [];
    return this.records.filter((r) => r.expiresAt > t);
  }

  /** Drop expired entries. Returns how many were removed. */
  purgeExpired(): number {
    const t = this.readClock();
    if (t === null) return 0;
    const before = this.records.length;
    this.records = this.records.filter((r) => r.expiresAt > t);
    return before - this.records.length;
  }

  push(input: NotificationInput): PushOutcome {
    this.purgeExpired();
    const t = this.readClock();
    if (t === null) return { outcome: 'rejected', reason: 'clock' };
    let kind: unknown;
    let dedupeKey: unknown;
    let coalesceKey: unknown;
    let priorityRaw: unknown;
    let paramsRaw: unknown;
    let ttlRaw: unknown;
    try {
      if (!isRecord(input)) return { outcome: 'rejected', reason: 'kind' };
      kind = readOwn(input, 'kind');
      dedupeKey = readOwn(input, 'dedupeKey');
      coalesceKey = readOwn(input, 'coalesceKey');
      priorityRaw = readOwn(input, 'priority');
      paramsRaw = readOwn(input, 'params');
      ttlRaw = readOwn(input, 'ttlMs');
    } catch {
      return { outcome: 'rejected', reason: 'kind' };
    }

    if (!isNotificationKind(kind)) return { outcome: 'rejected', reason: 'kind' };
    if (!isNotificationKey(dedupeKey)) return { outcome: 'rejected', reason: 'dedupe_key' };
    if (coalesceKey !== undefined && !isNotificationKey(coalesceKey))
      return { outcome: 'rejected', reason: 'coalesce_key' };
    const priority = priorityRaw === undefined ? 'normal' : priorityRaw;
    if (!isPriority(priority)) return { outcome: 'rejected', reason: 'priority' };
    const params = validateParams(paramsRaw);
    if (!params.ok) return { outcome: 'rejected', reason: params.error };
    const ttl = ttlRaw === undefined ? this.ttl : ttlRaw;
    if (!intIn(ttl, 1, 365 * DAY)) return { outcome: 'rejected', reason: 'ttl' };

    const dup = this.records.find((r) => r.dedupeKeys.includes(dedupeKey));
    if (dup) {
      raisePriority(dup, priority);
      return { outcome: 'deduped', id: dup.id };
    }

    if (typeof coalesceKey === 'string') {
      const target = this.records.find(
        (r) =>
          !r.read &&
          r.kind === kind &&
          r.coalesceKey === coalesceKey &&
          t - r.updatedAt <= this.windowMs,
      );
      if (target) {
        target.count = Math.min(MAX_COUNT, target.count + 1);
        target.updatedAt = t;
        target.expiresAt = Math.min(MAX_TS, Math.max(target.expiresAt, t + ttl));
        target.params = params.value;
        target.dedupeKeys = [...target.dedupeKeys, dedupeKey].slice(-MAX_DEDUPE_KEYS);
        raisePriority(target, priority);
        return { outcome: 'coalesced', id: target.id };
      }
    }

    if (this.seq >= MAX_SEQ) return { outcome: 'rejected', reason: 'queue_full' };
    if (this.records.length >= this.maxSize && !this.evictFor(priority))
      return { outcome: 'rejected', reason: 'queue_full' };
    this.seq += 1;
    const rec: NotificationRecord = {
      id: `n${this.seq}`,
      kind,
      dedupeKeys: [dedupeKey],
      priority,
      params: params.value,
      count: 1,
      createdAt: t,
      updatedAt: t,
      expiresAt: Math.min(MAX_TS, t + ttl),
      read: false,
      alerted: false,
    };
    if (typeof coalesceKey === 'string') rec.coalesceKey = coalesceKey;
    this.records.push(rec);
    return { outcome: 'added', id: rec.id };
  }

  /** Evict one entry to make room. Unread critical entries are protected from lower-priority arrivals. */
  private evictFor(incoming: Priority): boolean {
    const score = (r: NotificationRecord): number => (r.read ? 0 : 100) + RANK[r.priority] * 10;
    const sorted = [...this.records].sort((a, b) => score(a) - score(b) || a.updatedAt - b.updatedAt);
    const victim = sorted[0];
    /* c8 ignore next -- maxSize >= 1 so records is non-empty here */
    if (!victim) return false;
    if (!victim.read && victim.priority === 'critical' && incoming !== 'critical') return false;
    this.records = this.records.filter((r) => r !== victim);
    return true;
  }

  private sorted(): NotificationRecord[] {
    return this.live().sort((a, b) => RANK[b.priority] - RANK[a.priority] || b.updatedAt - a.updatedAt);
  }

  /** Views ordered by priority then recency, expired entries excluded. */
  list(surface: Surface = 'inapp'): NotificationView[] {
    return this.sorted().map((r) => renderRecord(r, surface, this.discreetMode, this.lockLabel));
  }

  get(id: string, surface: Surface = 'inapp'): NotificationView | undefined {
    const r = this.live().find((x) => x.id === id);
    return r ? renderRecord(r, surface, this.discreetMode, this.lockLabel) : undefined;
  }

  unreadCount(): number {
    return this.live().filter((r) => !r.read).length;
  }

  markRead(id: string): boolean {
    const r = this.live().find((x) => x.id === id);
    if (!r) return false;
    r.read = true;
    return true;
  }

  markAllRead(): number {
    let n = 0;
    for (const r of this.live()) {
      if (!r.read) {
        r.read = true;
        n += 1;
      }
    }
    return n;
  }

  dismiss(id: string): boolean {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.id !== id);
    return this.records.length < before;
  }

  clear(): void {
    this.records = [];
  }

  /**
   * Entries that should interrupt the user now (toast / OS notification).
   * Low priority never interrupts. Quiet hours suppress everything except
   * critical; suppressed entries stay pending and are returned after quiet
   * hours end. Returned entries are marked alerted. Use surface `lockscreen`
   * for OS-level delivery.
   */
  takeAlerts(surface: Surface = 'lockscreen'): NotificationView[] {
    const quiet = this.isQuietNow();
    const out: NotificationView[] = [];
    for (const r of this.sorted()) {
      if (r.read || r.alerted || r.priority === 'low') continue;
      if (quiet && r.priority !== 'critical') continue;
      r.alerted = true;
      out.push(renderRecord(r, surface, this.discreetMode, this.lockLabel));
    }
    return out;
  }

  /** Serialisable state (params only, no rendered text). */
  snapshot(): QueueSnapshot {
    return {
      v: 1,
      seq: this.seq,
      records: this.records.map((r) => ({ ...r, dedupeKeys: [...r.dedupeKeys], params: { ...r.params } })),
    };
  }

  /** Restore from untrusted storage. Strictly validated; unchanged on failure. */
  restore(data: unknown): Result<number> {
    const parsed = parseSnapshot(data);
    if (!parsed.ok) return parsed;
    const t = this.readClock();
    const live = t === null ? parsed.value.records : parsed.value.records.filter((r) => r.expiresAt > t);
    this.records = live.slice(-this.maxSize);
    this.seq = parsed.value.seq;
    return ok(this.records.length);
  }
}
