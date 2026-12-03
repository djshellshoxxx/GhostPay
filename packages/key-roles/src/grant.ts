import { isKeyRole, isSecretRole, LIMITS, ROLE_PURPOSES, type KeyPurpose, type KeyRole, type PurposeOf } from './roles.js';
import { ok, refuse, type ModuleResult } from './result.js';

/**
 * P06 spec section 4 KeyGrantV1. `expiresAt` is a canonical unsigned decimal string of UTC milliseconds since the
 * Unix epoch: no sign, exponent, fraction, whitespace or leading zero, and at most Number.MAX_SAFE_INTEGER.
 * With a specific `R`, the type also limits `allowedPurposes` to that role's allowlist at compile time.
 */
export interface KeyGrantV1<R extends KeyRole = KeyRole> {
  readonly version: 1;
  readonly role: R;
  readonly allowedPurposes: readonly PurposeOf<R>[];
  readonly expiresAt: string;
  readonly profileScope: string;
}

/** Local, non-secret scope identifier (profile, persona, key id): lowercase, 1-64 chars, no separators at start. */
export const SCOPE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DECIMAL_MS_RE = /^(?:0|[1-9][0-9]{0,15})$/;
const GRANT_KEYS: readonly string[] = ['allowedPurposes', 'expiresAt', 'profileScope', 'role', 'version'];

export function isScopeId(value: unknown): value is string {
  return typeof value === 'string' && SCOPE_ID_RE.test(value);
}

/** Parses canonical decimal UTC milliseconds; `undefined` for anything else (spec section 4: no guessing). */
export function parseDecimalMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || !DECIMAL_MS_RE.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Reads own data properties exactly once. Accessors, proxies that throw, symbol keys, non-plain prototypes and
 * unknown or missing keys all fail, so a hostile object cannot answer differently on a later read.
 */
export function snapshotRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) return undefined;
    const own = Reflect.ownKeys(value);
    if (own.length !== keys.length) return undefined;
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of own) {
      if (typeof key !== 'string' || !keys.includes(key)) return undefined;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc === undefined || !('value' in desc) || desc.enumerable !== true) return undefined;
      out[key] = desc.value;
    }
    return out;
  } catch {
    return undefined;
  }
}

/** Copies a genuine array of strings once; `undefined` for proxies that throw, holes, accessors or non-strings. */
export function snapshotStringArray(value: unknown, max: number): string[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    const length = (Object.getOwnPropertyDescriptor(value, 'length') as PropertyDescriptor).value as number;
    if (length > max) return undefined;
    const out: string[] = [];
    for (let i = 0; i < length; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, String(i));
      if (desc === undefined || !('value' in desc) || typeof desc.value !== 'string') return undefined;
      out.push(desc.value);
    }
    if (Reflect.ownKeys(value).length !== length + 1) return undefined;
    return out;
  } catch {
    return undefined;
  }
}

/**
 * Validates an untrusted grant object and returns a frozen copy. Expiry against a clock is checked by the provider,
 * which owns the clock; this only checks that `expiresAt` is well formed.
 *
 * Refusals: INVALID_GRANT (shape, scope, expiry format, empty/duplicate/oversized purposes), UNSUPPORTED_VERSION,
 * ROLE_UNKNOWN, ROLE_UNAVAILABLE (reserved role), PURPOSE_DENIED (purpose not on that role's allowlist).
 */
export function validateGrant(value: unknown): ModuleResult<KeyGrantV1> {
  const rec = snapshotRecord(value, GRANT_KEYS);
  if (rec === undefined) return refuse('INVALID_GRANT');
  if (rec.version !== 1) return refuse(Number.isInteger(rec.version) ? 'UNSUPPORTED_VERSION' : 'INVALID_GRANT');
  const role = rec.role;
  if (!isKeyRole(role)) return refuse('ROLE_UNKNOWN');
  if (!isSecretRole(role)) return refuse('ROLE_UNAVAILABLE');
  const purposes = snapshotStringArray(rec.allowedPurposes, LIMITS.maxPurposesPerGrant);
  if (purposes === undefined || purposes.length === 0) return refuse('INVALID_GRANT');
  if (new Set(purposes).size !== purposes.length) return refuse('INVALID_GRANT');
  const allowed = ROLE_PURPOSES[role] as readonly string[];
  if (!purposes.every((p) => allowed.includes(p))) return refuse('PURPOSE_DENIED');
  if (parseDecimalMs(rec.expiresAt) === undefined) return refuse('INVALID_GRANT');
  if (!isScopeId(rec.profileScope)) return refuse('INVALID_GRANT');
  return ok(
    Object.freeze({
      version: 1 as const,
      role,
      allowedPurposes: Object.freeze(purposes as KeyPurpose[]),
      expiresAt: rec.expiresAt as string,
      profileScope: rec.profileScope,
    }),
  );
}
