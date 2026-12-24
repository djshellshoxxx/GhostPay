import { fail, intIn, isRecord, normZero, ok, onlyKeys, readOwn, type Result } from './common.js';
import { containsAddress, containsSensitive, maskAddress, sanitizeLabel } from './redact.js';

/** Notification kinds. Each has a fixed template; callers never supply prose. */
export const NOTIFICATION_KINDS = [
  'payment_received',
  'payment_sent',
  'payment_failed',
  'reminder_due',
  'sync_issue',
  'security_alert',
  'update_available',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const PRIORITIES = ['low', 'normal', 'high', 'critical'] as const;
export type Priority = (typeof PRIORITIES)[number];
const RANK: Record<Priority, number> = { low: 0, normal: 1, high: 2, critical: 3 };

/** Structured, validated parameters. Free text is limited to a sanitised label. */
export interface NotificationParams {
  /** Decimal string, e.g. "12.50". */
  amount?: string;
  /** Ticker, e.g. "USDC". */
  asset?: string;
  /** Address; only ever rendered masked, and never in discreet mode. */
  address?: string;
  /** Counterparty label; never rendered in discreet mode. */
  label?: string;
}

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

export interface NotificationRecord {
  id: string;
  kind: NotificationKind;
  dedupeKeys: string[];
  coalesceKey?: string;
  priority: Priority;
  params: NotificationParams;
  count: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  read: boolean;
  alerted: boolean;
}

export type Surface = 'inapp' | 'lockscreen';

export interface NotificationView {
  id: string;
  kind: NotificationKind;
  priority: Priority;
  count: number;
  read: boolean;
  createdAt: number;
  updatedAt: number;
  title: string;
  body: string;
  titleKey: string;
  bodyKey: string;
  /** i18n arguments. Empty whenever the surface is discreet/lock-screen. */
  args: Record<string, string>;
  surface: Surface;
  redacted: boolean;
}

export type PushOutcome =
  { outcome: 'added' | 'deduped' | 'coalesced'; id: string } | { outcome: 'rejected'; reason: string };

export interface QueueSnapshot {
  v: 1;
  seq: number;
  records: NotificationRecord[];
}

const DEDUPE_KEY_RE = /^[\w:.-]{1,128}$/;
const MAX_DEDUPE_KEYS = 20;
const MAX_SEQ = 999_999_999_999_999;
const MAX_COUNT = 1_000_000;
const MAX_TS = 8.64e15;
const AMOUNT_RE = /^\d{1,30}(\.\d{1,18})?$/;
const ASSET_RE = /^[A-Z0-9]{2,10}$/;
const ADDR_RE = /^[A-Za-z0-9]{12,128}$/;
const DAY = 86_400_000;

/** Validate user-facing parameters strictly (they may derive from untrusted links). */
export function validateParams(p: unknown): Result<NotificationParams> {
  if (p === undefined) return ok({});
  try {
    if (!isRecord(p) || !onlyKeys(p, ['amount', 'asset', 'address', 'label'])) return fail('params_shape');
    const out: NotificationParams = {};
    const amount = readOwn(p, 'amount');
    if (amount !== undefined) {
      if (typeof amount !== 'string' || !AMOUNT_RE.test(amount)) return fail('params_amount');
      out.amount = amount;
    }
    const asset = readOwn(p, 'asset');
    if (asset !== undefined) {
      if (typeof asset !== 'string' || !ASSET_RE.test(asset)) return fail('params_asset');
      out.asset = asset;
    }
    const address = readOwn(p, 'address');
    if (address !== undefined) {
      if (typeof address !== 'string' || !ADDR_RE.test(address)) return fail('params_address');
      out.address = address;
    }
    const label = readOwn(p, 'label');
    if (label !== undefined) {
      if (typeof label !== 'string' || label.length > 200) return fail('params_label');
      const l = sanitizeLabel(label);
      // @security a label that is itself an address is dropped, never displayed.
      if (l !== '' && !containsAddress(l)) out.label = l;
    }
    return ok(out);
  } catch {
    return fail('params_shape');
  }
}

interface Template {
  titleKey: string;
  bodyKey: string;
  title: string;
  /** Static, digit-free, address-free body for discreet mode. */
  discreetBody: string;
  multiTitle: string;
}

const TEMPLATES: Record<NotificationKind, Template> = {
  payment_received: {
    titleKey: 'notify.paymentReceived.title',
    bodyKey: 'notify.paymentReceived.body',
    title: 'Payment received',
    discreetBody: 'A payment arrived. Open the app to view it.',
    multiTitle: 'Payments received',
  },
  payment_sent: {
    titleKey: 'notify.paymentSent.title',
    bodyKey: 'notify.paymentSent.body',
    title: 'Payment sent',
    discreetBody: 'A payment was sent.',
    multiTitle: 'Payments sent',
  },
  payment_failed: {
    titleKey: 'notify.paymentFailed.title',
    bodyKey: 'notify.paymentFailed.body',
    title: 'Payment failed',
    discreetBody: 'A payment needs your attention.',
    multiTitle: 'Payments failed',
  },
  reminder_due: {
    titleKey: 'notify.reminderDue.title',
    bodyKey: 'notify.reminderDue.body',
    title: 'Reminder due',
    discreetBody: 'You have a reminder due.',
    multiTitle: 'Reminders due',
  },
  sync_issue: {
    titleKey: 'notify.syncIssue.title',
    bodyKey: 'notify.syncIssue.body',
    title: 'Sync problem',
    discreetBody: 'Some data could not be refreshed.',
    multiTitle: 'Sync problems',
  },
  security_alert: {
    titleKey: 'notify.securityAlert.title',
    bodyKey: 'notify.securityAlert.body',
    title: 'Security alert',
    discreetBody: 'Open the app to review a security notice.',
    multiTitle: 'Security alerts',
  },
  update_available: {
    titleKey: 'notify.updateAvailable.title',
    bodyKey: 'notify.updateAvailable.body',
    title: 'Update available',
    discreetBody: 'A new version is ready.',
    multiTitle: 'Updates available',
  },
};

const LOCK_BODY = 'Open the app to see more.';
const GENERIC_TITLE = 'Notification';

function genericLockView(): NotificationView {
  return {
    id: '',
    kind: 'security_alert',
    priority: 'normal',
    count: 1,
    read: true,
    createdAt: 0,
    updatedAt: 0,
    title: GENERIC_TITLE,
    body: LOCK_BODY,
    titleKey: 'notify.lockscreen.title',
    bodyKey: 'notify.lockscreen.body',
    args: {},
    surface: 'lockscreen',
    redacted: true,
  };
}

/**
 * Render a record for a surface.
 *
 * @security `lockscreen` and discreet `inapp` output come from static
 * templates only: no amounts, addresses, labels or counts. Non-discreet in-app
 * output masks addresses (first6…last4) and never prints a full address. A
 * final {@link containsSensitive} guard falls back to the generic text.
 */
export function renderRecord(
  r: NotificationRecord,
  surface: Surface,
  discreet: boolean,
  lockLabel: string,
): NotificationView {
  try {
    if (!isRecord(r)) return genericLockView();
    const id = readOwn(r, 'id');
    const kind = readOwn(r, 'kind');
    const priority = readOwn(r, 'priority');
    const count = readOwn(r, 'count');
    const read = readOwn(r, 'read');
    const createdAt = readOwn(r, 'createdAt');
    const updatedAt = readOwn(r, 'updatedAt');
    const rawParams = readOwn(r, 'params');

    if (
      typeof id !== 'string' ||
      !DEDUPE_KEY_RE.test(id) ||
      typeof kind !== 'string' ||
      !Object.hasOwn(TEMPLATES, kind) ||
      typeof priority !== 'string' ||
      !(PRIORITIES as readonly string[]).includes(priority) ||
      !intIn(count, 1, MAX_COUNT) ||
      typeof read !== 'boolean' ||
      !intIn(createdAt, 0, MAX_TS) ||
      !intIn(updatedAt, 0, MAX_TS)
    ) {
      return genericLockView();
    }

    const validKind = kind as NotificationKind;
    const t = TEMPLATES[validKind];
    const safeSurface: Surface = surface === 'inapp' ? 'inapp' : 'lockscreen';
    const safeDiscreet = discreet !== false;
    const safeCount = normZero(count);
    const base = {
      id,
      kind: validKind,
      priority: priority as Priority,
      count: safeCount,
      read,
      createdAt: normZero(createdAt),
      updatedAt: normZero(updatedAt),
      surface: safeSurface,
    };
    if (safeSurface === 'lockscreen') {
      return {
        ...base,
        title: typeof lockLabel === 'string' && lockLabel.trim() === 'Inbox' ? 'Inbox' : GENERIC_TITLE,
        body: LOCK_BODY,
        titleKey: 'notify.lockscreen.title',
        bodyKey: 'notify.lockscreen.body',
        args: {},
        redacted: true,
      };
    }
    if (safeDiscreet) {
      const title = safeCount > 1 ? t.multiTitle : t.title;
      const body = t.discreetBody;
      if (containsSensitive(title) || containsSensitive(body)) {
        /* c8 ignore next 2 -- templates are static; guard is defence in depth */
        return {
          ...base,
          title: GENERIC_TITLE,
          body: LOCK_BODY,
          titleKey: 'notify.lockscreen.title',
          bodyKey: 'notify.lockscreen.body',
          args: {},
          redacted: true,
        };
      }
      return {
        ...base,
        title,
        body,
        titleKey: t.titleKey,
        bodyKey: t.bodyKey + 'Discreet',
        args: {},
        redacted: true,
      };
    }
    const args: Record<string, string> = {};
    if (safeCount > 1) {
      args['count'] = String(safeCount);
      return {
        ...base,
        title: `${safeCount} ${t.multiTitle.toLowerCase()}`,
        body: 'Open the app for details.',
        titleKey: t.titleKey + 'Multi',
        bodyKey: 'notify.multi.body',
        args,
        redacted: false,
      };
    }
    const safeParams = validateParams(rawParams);
    const p = safeParams.ok ? safeParams.value : {};
    const parts: string[] = [];
    if (p.amount !== undefined) {
      const a = p.asset !== undefined ? `${p.amount} ${p.asset}` : p.amount;
      args['amount'] = a;
      parts.push(a);
    }
    if (p.label !== undefined) {
      args['label'] = p.label;
      parts.push(p.label);
    }
    if (p.address !== undefined) {
      args['address'] = maskAddress(p.address);
      parts.push(args['address']);
    }
    const body = parts.length > 0 ? parts.join(' · ') : 'Open the app for details.';
    return { ...base, title: t.title, body, titleKey: t.titleKey, bodyKey: t.bodyKey, args, redacted: false };
  } catch {
    return genericLockView();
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

    if (typeof kind !== 'string' || !(NOTIFICATION_KINDS as readonly string[]).includes(kind))
      return { outcome: 'rejected', reason: 'kind' };
    const validKind = kind as NotificationKind;
    if (typeof dedupeKey !== 'string' || !DEDUPE_KEY_RE.test(dedupeKey))
      return { outcome: 'rejected', reason: 'dedupe_key' };
    if (coalesceKey !== undefined && (typeof coalesceKey !== 'string' || !DEDUPE_KEY_RE.test(coalesceKey)))
      return { outcome: 'rejected', reason: 'coalesce_key' };
    const priority = priorityRaw === undefined ? 'normal' : priorityRaw;
    if (typeof priority !== 'string' || !(PRIORITIES as readonly string[]).includes(priority))
      return { outcome: 'rejected', reason: 'priority' };
    const validPriority = priority as Priority;
    const params = validateParams(paramsRaw);
    if (!params.ok) return { outcome: 'rejected', reason: params.error };
    const ttl = ttlRaw === undefined ? this.ttl : ttlRaw;
    if (!intIn(ttl, 1, 365 * DAY)) return { outcome: 'rejected', reason: 'ttl' };

    const dup = this.records.find((r) => r.dedupeKeys.includes(dedupeKey));
    if (dup) {
      if (RANK[validPriority] > RANK[dup.priority]) {
        dup.priority = validPriority;
        dup.alerted = false;
      }
      return { outcome: 'deduped', id: dup.id };
    }

    if (typeof coalesceKey === 'string') {
      const target = this.records.find(
        (r) =>
          !r.read &&
          r.kind === validKind &&
          r.coalesceKey === coalesceKey &&
          t - r.updatedAt <= this.windowMs,
      );
      if (target) {
        target.count = Math.min(MAX_COUNT, target.count + 1);
        target.updatedAt = t;
        target.expiresAt = Math.min(MAX_TS, Math.max(target.expiresAt, t + ttl));
        target.params = params.value;
        target.dedupeKeys = [...target.dedupeKeys, dedupeKey].slice(-MAX_DEDUPE_KEYS);
        if (RANK[validPriority] > RANK[target.priority]) {
          target.priority = validPriority;
          target.alerted = false;
        }
        return { outcome: 'coalesced', id: target.id };
      }
    }

    if (this.seq >= MAX_SEQ) return { outcome: 'rejected', reason: 'queue_full' };
    if (this.records.length >= this.maxSize && !this.evictFor(validPriority))
      return { outcome: 'rejected', reason: 'queue_full' };
    this.seq += 1;
    const rec: NotificationRecord = {
      id: `n${this.seq}`,
      kind: validKind,
      dedupeKeys: [dedupeKey],
      priority: validPriority,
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

/** Validate a stored snapshot. */
export function parseSnapshot(data: unknown): Result<QueueSnapshot> {
  try {
    if (!isRecord(data) || !onlyKeys(data, ['v', 'seq', 'records']) || readOwn(data, 'v') !== 1)
      return fail('snapshot_shape');
    const seq = readOwn(data, 'seq');
    const recs = readOwn(data, 'records');
    if (!intIn(seq, 0, MAX_SEQ) || !Array.isArray(recs) || recs.length > 1000) return fail('snapshot_shape');
    const safeSeq = normZero(seq);
    const out: NotificationRecord[] = [];
    const ids = new Set<string>();
    for (let i = 0; i < recs.length; i++) {
      if (!Object.hasOwn(recs, i)) return fail('record_shape');
      const raw: unknown = recs[i];
      if (
        !isRecord(raw) ||
        !onlyKeys(raw, [
          'id',
          'kind',
          'dedupeKeys',
          'coalesceKey',
          'priority',
          'params',
          'count',
          'createdAt',
          'updatedAt',
          'expiresAt',
          'read',
          'alerted',
        ])
      )
        return fail('record_shape');
      const id = readOwn(raw, 'id');
      const kind = readOwn(raw, 'kind');
      const dedupeKeys = readOwn(raw, 'dedupeKeys');
      const coalesceKey = readOwn(raw, 'coalesceKey');
      const priority = readOwn(raw, 'priority');
      const count = readOwn(raw, 'count');
      const createdAt = readOwn(raw, 'createdAt');
      const updatedAt = readOwn(raw, 'updatedAt');
      const expiresAt = readOwn(raw, 'expiresAt');
      const read = readOwn(raw, 'read');
      const alerted = readOwn(raw, 'alerted');
      const rawParams = readOwn(raw, 'params');

      if (
        typeof id !== 'string' ||
        !/^n[1-9]\d{0,14}$/.test(id) ||
        ids.has(id) ||
        Number(id.slice(1)) > safeSeq
      )
        return fail('record_id');
      ids.add(id);
      if (typeof kind !== 'string' || !(NOTIFICATION_KINDS as readonly string[]).includes(kind))
        return fail('record_kind');
      if (typeof priority !== 'string' || !(PRIORITIES as readonly string[]).includes(priority))
        return fail('record_priority');
      if (!Array.isArray(dedupeKeys) || dedupeKeys.length < 1 || dedupeKeys.length > MAX_DEDUPE_KEYS)
        return fail('record_keys');
      const clonedKeys: string[] = [];
      for (let kIdx = 0; kIdx < dedupeKeys.length; kIdx++) {
        if (!Object.hasOwn(dedupeKeys, kIdx)) return fail('record_keys');
        const k: unknown = dedupeKeys[kIdx];
        if (typeof k !== 'string' || !DEDUPE_KEY_RE.test(k)) return fail('record_keys');
        clonedKeys.push(k);
      }
      if (coalesceKey !== undefined && (typeof coalesceKey !== 'string' || !DEDUPE_KEY_RE.test(coalesceKey)))
        return fail('record_keys');
      if (
        !intIn(count, 1, MAX_COUNT) ||
        !intIn(createdAt, 0, MAX_TS) ||
        !intIn(updatedAt, 0, MAX_TS) ||
        !intIn(expiresAt, 0, MAX_TS)
      )
        return fail('record_numbers');
      if (typeof read !== 'boolean' || typeof alerted !== 'boolean') return fail('record_flags');
      const params = validateParams(rawParams);
      if (!params.ok) return params;
      const rec: NotificationRecord = {
        id,
        kind: kind as NotificationKind,
        dedupeKeys: clonedKeys,
        priority: priority as Priority,
        params: params.value,
        count,
        createdAt: normZero(createdAt),
        updatedAt: normZero(updatedAt),
        expiresAt: normZero(expiresAt),
        read,
        alerted,
      };
      if (typeof coalesceKey === 'string') rec.coalesceKey = coalesceKey;
      out.push(rec);
    }
    return ok({ v: 1, seq: safeSeq, records: out });
  } catch {
    return fail('snapshot_shape');
  }
}
