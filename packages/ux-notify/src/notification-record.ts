import { fail, intIn, isRecord, normZero, ok, onlyKeys, readOwn, type Result } from './common.js';
import { containsAddress, sanitizeLabel } from './redact.js';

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

export function isNotificationKind(value: unknown): value is NotificationKind {
  return typeof value === 'string' && (NOTIFICATION_KINDS as readonly string[]).includes(value);
}

export function isPriority(value: unknown): value is Priority {
  return typeof value === 'string' && (PRIORITIES as readonly string[]).includes(value);
}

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

export interface QueueSnapshot {
  v: 1;
  seq: number;
  records: NotificationRecord[];
}

const DEDUPE_KEY_RE = /^[\w:.-]{1,128}$/;
export const MAX_DEDUPE_KEYS = 20;
export const MAX_SEQ = 999_999_999_999_999;
export const MAX_COUNT = 1_000_000;
export const MAX_TS = 8.64e15;
const AMOUNT_RE = /^\d{1,30}(\.\d{1,18})?$/;
const ASSET_RE = /^[A-Z0-9]{2,10}$/;
const ADDR_RE = /^[A-Za-z0-9]{12,128}$/;

export function isNotificationKey(value: unknown): value is string {
  return typeof value === 'string' && DEDUPE_KEY_RE.test(value);
}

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
      if (!isNotificationKind(kind)) return fail('record_kind');
      if (!isPriority(priority)) return fail('record_priority');
      if (!Array.isArray(dedupeKeys) || dedupeKeys.length < 1 || dedupeKeys.length > MAX_DEDUPE_KEYS)
        return fail('record_keys');
      const clonedKeys: string[] = [];
      for (let kIdx = 0; kIdx < dedupeKeys.length; kIdx++) {
        if (!Object.hasOwn(dedupeKeys, kIdx)) return fail('record_keys');
        const k: unknown = dedupeKeys[kIdx];
        if (!isNotificationKey(k)) return fail('record_keys');
        clonedKeys.push(k);
      }
      if (coalesceKey !== undefined && !isNotificationKey(coalesceKey))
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
        kind,
        dedupeKeys: clonedKeys,
        priority,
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
