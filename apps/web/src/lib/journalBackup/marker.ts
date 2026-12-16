import type { VerifiedInfo } from './types';

/**
 * Local, non-secret bookkeeping for the backup layer: the last verified backup (a fingerprint and counts, no record
 * identifiers) and a session-scoped acknowledgement. Both live in browser storage that Tor Browser discards on restart,
 * so after a restart the state is "unknown", never "verified". Every access can fail and every failure is reported,
 * never swallowed into a default that implies safety.
 *
 * NOT AUTHENTICATED (F-W2-04). The marker (localStorage) and the acknowledgement (sessionStorage) are plain interface
 * state with no signature or key behind them. Any script that runs in this origin can write a "backup checked" marker
 * or an acknowledgement, and so can any other page served from the same origin (on a *.github.io host that includes the
 * account's other sites). Such a script can already read and rewrite the payment journal itself, so this adds little,
 * but it means the payment gate is a guard against honest mistakes and a lapsed backup, not a hard control against a
 * hostile script on the origin. Do not treat a marker or acknowledgement as evidence of anything outside this browser
 * session, and do not use the gate as a security boundary without authenticating these two inputs first.
 */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
/** Read lazily so a throwing `window.localStorage` getter (SecurityError) is caught here. */
export type StorageGetter = () => KeyValueStorage | undefined;

export const MARKER_KEY = 'ghostpay.journal-backup.v1';
export const ACK_KEY = 'ghostpay.journal-backup.ack.v1';

export type MarkerRead =
  | { readonly status: 'absent' }
  | { readonly status: 'present'; readonly verified: VerifiedInfo }
  | { readonly status: 'corrupt' }
  | { readonly status: 'unavailable' };
export type WriteResult = 'saved' | 'quota' | 'unavailable';

function open(get: StorageGetter): KeyValueStorage | undefined {
  try { return get(); } catch { return undefined; }
}

function parseObject(raw: string, keys: readonly string[]): Record<string, unknown> | undefined {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const own = Object.keys(value);
  if (own.length !== keys.length || !keys.every((key) => own.includes(key))) return undefined;
  return value as Record<string, unknown>;
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function parseVerified(value: unknown): VerifiedInfo | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (keys.length !== 5 || !['at', 'fingerprint', 'count', 'submitted', 'via'].every((key) => keys.includes(key))) return undefined;
  if (!isCount(v['at']) || v['at'] <= 0 || typeof v['fingerprint'] !== 'string' || !/^[0-9a-f]{64}$/.test(v['fingerprint'])) return undefined;
  if (!isCount(v['count']) || v['count'] > 128 || !isCount(v['submitted']) || v['submitted'] > v['count']) return undefined;
  if (v['via'] !== 'export' && v['via'] !== 'file') return undefined;
  return { at: v['at'], fingerprint: v['fingerprint'], count: v['count'], submitted: v['submitted'], via: v['via'] };
}

export function readMarker(get: StorageGetter): MarkerRead {
  const storage = open(get);
  if (storage === undefined) return { status: 'unavailable' };
  let raw: string | null;
  try { raw = storage.getItem(MARKER_KEY); } catch { return { status: 'unavailable' }; }
  if (raw === null) return { status: 'absent' };
  const parsed = parseObject(raw, ['v', 'verified']);
  const verified = parsed === undefined || parsed['v'] !== 1 ? undefined : parseVerified(parsed['verified']);
  return verified === undefined ? { status: 'corrupt' } : { status: 'present', verified };
}

function classifyWriteError(error: unknown): WriteResult {
  const name = typeof error === 'object' && error !== null ? (error as { readonly name?: unknown }).name : undefined;
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' ? 'quota' : 'unavailable';
}

function write(get: StorageGetter, key: string, text: string): WriteResult {
  const storage = open(get);
  if (storage === undefined) return 'unavailable';
  try {
    storage.setItem(key, text);
    // A store that accepts the call but keeps nothing is not a saved marker.
    return storage.getItem(key) === text ? 'saved' : 'unavailable';
  } catch (error) {
    return classifyWriteError(error);
  }
}

export function writeMarker(get: StorageGetter, verified: VerifiedInfo): WriteResult {
  return write(get, MARKER_KEY, JSON.stringify({ v: 1, verified: { at: verified.at, fingerprint: verified.fingerprint, count: verified.count, submitted: verified.submitted, via: verified.via } }));
}

export type AckRead = { readonly status: 'absent' } | { readonly status: 'present'; readonly at: number } | { readonly status: 'unavailable' };

export function readAck(get: StorageGetter): AckRead {
  const storage = open(get);
  if (storage === undefined) return { status: 'unavailable' };
  let raw: string | null;
  try { raw = storage.getItem(ACK_KEY); } catch { return { status: 'unavailable' }; }
  if (raw === null) return { status: 'absent' };
  const parsed = parseObject(raw, ['v', 'at']);
  // Anything unreadable is no consent.
  if (parsed === undefined || parsed['v'] !== 1 || !isCount(parsed['at']) || parsed['at'] <= 0) return { status: 'absent' };
  return { status: 'present', at: parsed['at'] };
}

export function writeAck(get: StorageGetter, at: number): WriteResult {
  return write(get, ACK_KEY, JSON.stringify({ v: 1, at }));
}
