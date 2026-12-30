import { fail, LinkError, type LinkErrorCode } from './errors.js';

/**
 * Strict object-shape check for untrusted (e.g. JSON-imported) data.
 *
 * @remarks Rejects non-plain objects, arrays, symbol keys, accessor properties
 * (so no attacker getter ever runs), unknown keys (this also rejects
 * `__proto__`/`constructor` injected as own keys) and missing required keys.
 * @security Defence against prototype-pollution-style and mass-assignment input.
 * @returns A detached plain object containing only the verified own data values.
 */
export function exactRecord(
  v: unknown,
  allowed: readonly string[],
  required: readonly string[],
  code: LinkErrorCode,
  path: string,
): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return fail(code, path);
  try {
    const proto = Object.getPrototypeOf(v) as unknown;
    if (proto !== Object.prototype && proto !== null) return fail(code, path);
    if (Object.getOwnPropertySymbols(v).length > 0) return fail(code, path);
    const out: Record<string, unknown> = {};
    const rec = v as Record<string, unknown>;
    for (const k of Object.getOwnPropertyNames(rec)) {
      if (!allowed.includes(k)) return fail(code, path);
      const d = Object.getOwnPropertyDescriptor(rec, k);
      if (d === undefined || !('value' in d)) return fail(code, path);
      Object.defineProperty(out, k, { value: d.value, enumerable: true, writable: true, configurable: true });
    }
    for (const k of required) {
      if (!Object.hasOwn(out, k)) return fail(code, `${path}.${k}`);
    }
    return out;
  } catch (e) {
    if (e instanceof LinkError) throw e;
    return fail(code, path);
  }
}

/**
 * Reads allowed fields from a typed input object at most once into a detached record,
 * converting Proxy/getter throws into typed {@link LinkError} and preventing getter TOCTOU.
 */
export function snapshotFields(
  v: unknown,
  allowed: readonly string[],
  code: LinkErrorCode,
  path: string,
): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return fail(code, path);
  const out: Record<string, unknown> = {};
  const rec = v as Record<string, unknown>;
  try {
    for (const k of allowed) {
      if (Object.hasOwn(rec, k)) {
        const val = rec[k];
        if (val !== undefined) {
          Object.defineProperty(out, k, { value: val, enumerable: true, writable: true, configurable: true });
        }
      }
    }
  } catch (e) {
    if (e instanceof LinkError) throw e;
    return fail(code, path);
  }
  return out;
}

/** True for a non-negative safe integer. */
export function isUint(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** True for a positive safe integer. */
export function isPosInt(v: unknown): v is number {
  return isUint(v) && v > 0;
}
