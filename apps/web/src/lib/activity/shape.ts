/**
 * Runtime shape guard for {@link ActivityRow}. A snapshot arrives from asynchronous code, so its rows are checked as
 * data, never trusted as typed: a row that passes can be queried, sorted and shown without throwing. Pure; no I/O.
 */
import { ACTIVITY_DIRECTIONS, ACTIVITY_PRIVACY_MODES, ACTIVITY_STATUSES, type ActivityRow } from './types';

const KINDS: ReadonlySet<unknown> = new Set(['payment', 'approval', 'registry', 'transaction']);
const VERIFICATION: ReadonlySet<unknown> = new Set(['verified-at-scan', 'pending-at-scan', 'unverified-at-scan', 'invalidated-after-reorg', 'none']);
const PROVENANCE: ReadonlySet<unknown> = new Set(['live-scan', 'imported-history']);
const STATUS_SOURCES: ReadonlySet<unknown> = new Set(['reconciliation-evidence', 'wallet-attempt']);
const HASH32 = /^0x[0-9a-f]{64}$/;
const ASSET = /^(native|0x[0-9a-f]{40})$/;
const MAX_TEXT = 600;

type Record_ = Readonly<Record<string, unknown>>;
const isRecord = (v: unknown): v is Record_ => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): boolean => typeof v === 'string' && v.length <= MAX_TEXT;
const safeInt = (v: unknown, min: number): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const optionalText = (v: unknown, re: RegExp): boolean => v === undefined || (typeof v === 'string' && re.test(v));

function exactFields(m: Record_): boolean {
  return typeof m['minorUnits'] === 'bigint' && m['minorUnits'] >= 0n && safeInt(m['decimals'], 0) && (m['decimals'] as number) <= 36 &&
    text(m['symbol']) && typeof m['symbolFlagged'] === 'boolean' && text(m['exact']) && text(m['compact']) && typeof m['compactIsLossy'] === 'boolean';
}

function amountOk(a: unknown): boolean {
  if (!isRecord(a)) return false;
  if (a['kind'] === 'exact') return exactFields(a);
  if (a['kind'] === 'unknown-asset') return typeof a['minorUnits'] === 'bigint' && a['minorUnits'] >= 0n && text(a['raw']);
  return a['kind'] === 'unknown';
}

function feeOk(f: unknown): boolean {
  if (!isRecord(f)) return false;
  return f['kind'] === 'exact' ? exactFields(f) : f['kind'] === 'not-recorded' || f['kind'] === 'not-applicable';
}

function timeOk(t: unknown): boolean {
  if (!isRecord(t)) return false;
  if (t['kind'] === 'block') return typeof t['seconds'] === 'number' && Number.isFinite(t['seconds']);
  if (t['kind'] === 'recorded') return typeof t['ms'] === 'number' && Number.isFinite(t['ms']);
  return t['kind'] === 'unknown';
}

/** True when `value` has every field of an {@link ActivityRow} with a usable type and value. Never throws. */
export function isActivityRow(value: unknown): value is ActivityRow {
  try {
    return hasRowShape(value);
  } catch {
    // An accessor or Proxy that throws is not data.
    return false;
  }
}

function hasRowShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const v = value;
  return text(v['id']) && text(v['sourceId']) && ACTIVITY_DIRECTIONS.includes(v['direction'] as 'incoming') && KINDS.has(v['kind']) &&
    safeInt(v['chainId'], 1) && optionalText(v['assetKey'], ASSET) && amountOk(v['amount']) && feeOk(v['fee']) &&
    ACTIVITY_STATUSES.includes(v['status'] as 'unknown') && isRecord(v['statusSource']) && STATUS_SOURCES.has(v['statusSource']['kind']) &&
    timeOk(v['time']) && optionalText(v['txRef'], HASH32) && optionalText(v['invoiceRef'], HASH32) &&
    (v['ordinal'] === undefined || safeInt(v['ordinal'], 0)) && ACTIVITY_PRIVACY_MODES.includes(v['privacyMode'] as 'unknown') &&
    VERIFICATION.has(v['verification']) && (v['provenance'] === undefined || PROVENANCE.has(v['provenance'])) && text(v['scopeKey']);
}
