import { fail, intIn, isRecord, normZero, ok, onlyKeys, readOwn, safeArrayLength, type Result } from './common.js';
import type { NotificationInput, Priority } from './notification.js';
import { PRIORITIES, validateParams } from './notification.js';

/**
 * Plain-data bridge consumed by ux-schedule: a scheduled reminder that the
 * notification queue can turn into an in-app notification. Contains no
 * functions or Dates so it serialises losslessly.
 */
export interface ScheduledReminder {
  v: 1;
  /** Stable id supplied by the scheduler. */
  id: string;
  /** Due instant, ms since epoch (UTC). */
  dueAtMs: number;
  label?: string;
  amount?: string;
  asset?: string;
  address?: string;
  priority?: Priority;
  /** How long after dueAtMs the reminder still surfaces. Default 24h. */
  graceMs?: number;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DAY = 86_400_000;
const MAX_TS = 8.64e15;

function isValidNowMs(nowMs: unknown): nowMs is number {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs >= 0 && nowMs <= MAX_TS;
}

/** Strictly validate an untrusted reminder (e.g. imported schedule). */
export function validateScheduledReminder(x: unknown): Result<ScheduledReminder> {
  try {
    if (
      !isRecord(x) ||
      !onlyKeys(x, ['v', 'id', 'dueAtMs', 'label', 'amount', 'asset', 'address', 'priority', 'graceMs']) ||
      readOwn(x, 'v') !== 1
    )
      return fail('reminder_shape');
    const id = readOwn(x, 'id');
    if (typeof id !== 'string' || !ID_RE.test(id)) return fail('reminder_id');
    const dueAtMs = readOwn(x, 'dueAtMs');
    if (!intIn(dueAtMs, 0, MAX_TS)) return fail('reminder_due');

    const rawParams: Record<string, unknown> = {};
    for (const k of ['label', 'amount', 'asset', 'address'] as const) {
      const val = readOwn(x, k);
      if (val !== undefined) rawParams[k] = val;
    }
    const params = validateParams(rawParams);
    if (!params.ok) return params;

    const out: ScheduledReminder = { v: 1, id, dueAtMs: normZero(dueAtMs), ...params.value };
    const priority = readOwn(x, 'priority');
    if (priority !== undefined) {
      if (typeof priority !== 'string' || !(PRIORITIES as readonly string[]).includes(priority))
        return fail('reminder_priority');
      out.priority = priority as Priority;
    }
    const graceMs = readOwn(x, 'graceMs');
    if (graceMs !== undefined) {
      if (!intIn(graceMs, 0, 365 * DAY)) return fail('reminder_grace');
      out.graceMs = normZero(graceMs);
    }
    return ok(out);
  } catch {
    return fail('reminder_shape');
  }
}

/** True when `now` is within [dueAtMs, dueAtMs+grace]. */
export function isReminderDue(r: ScheduledReminder, nowMs: number): boolean {
  if (!isValidNowMs(nowMs)) return false;
  const v = validateScheduledReminder(r);
  if (!v.ok) return false;
  const rem = v.value;
  return nowMs >= rem.dueAtMs && nowMs <= rem.dueAtMs + (rem.graceMs ?? DAY);
}

function toNotificationInput(rem: ScheduledReminder, nowMs: number): NotificationInput | null {
  const grace = rem.graceMs ?? DAY;
  if (nowMs < rem.dueAtMs || nowMs > rem.dueAtMs + grace) return null;
  const params: NotificationInput['params'] = {};
  if (rem.label !== undefined) params.label = rem.label;
  if (rem.amount !== undefined) params.amount = rem.amount;
  if (rem.asset !== undefined) params.asset = rem.asset;
  if (rem.address !== undefined) params.address = rem.address;
  return {
    kind: 'reminder_due',
    dedupeKey: `reminder:${rem.id}:${rem.dueAtMs}`,
    coalesceKey: 'reminder_due',
    priority: rem.priority ?? 'normal',
    params,
    ttlMs: Math.min(365 * DAY, Math.max(1, Math.ceil(rem.dueAtMs + grace - nowMs))),
  };
}

/**
 * Convert a due reminder to queue input; null if not due / expired.
 * The dedupe key includes the due time so a recurring reminder re-fires per
 * occurrence but a repeated poll of the same occurrence does not.
 */
export function reminderToNotificationInput(r: ScheduledReminder, nowMs: number): NotificationInput | null {
  if (!isValidNowMs(nowMs)) return null;
  const v = validateScheduledReminder(r);
  if (!v.ok) return null;
  return toNotificationInput(v.value, nowMs);
}

/** Inputs for all currently due reminders, ordered by due time then id. */
export function dueNotificationInputs(
  list: readonly ScheduledReminder[],
  nowMs: number,
): NotificationInput[] {
  try {
    const len = safeArrayLength(list);
    if (len === null || !isValidNowMs(nowMs)) return [];
    const items: Array<{ dueAtMs: number; id: string; input: NotificationInput }> = [];
    for (let idx = 0; idx < len; idx++) {
      let raw: unknown;
      try {
        if (!Object.hasOwn(list, idx)) continue;
        raw = list[idx];
      } catch {
        continue;
      }
      const v = validateScheduledReminder(raw);
      if (!v.ok) continue;
      const input = toNotificationInput(v.value, nowMs);
      if (input) items.push({ dueAtMs: v.value.dueAtMs, id: v.value.id, input });
    }
    return items
      .sort((a, b) => a.dueAtMs - b.dueAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((x) => x.input);
  } catch {
    return [];
  }
}
