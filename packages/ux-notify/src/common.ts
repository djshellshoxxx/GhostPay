/** Shared tiny helpers (pure). */

/** Result type used by all validators; never throws on untrusted input. */
export type Result<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/** @internal */
export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
/** @internal */
export const fail = (error: string): { readonly ok: false; readonly error: string } => ({ ok: false, error });

/** True for plain non-array, non-null objects (`Object.prototype` or `null` prototype). */
export function isRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null) return false;
  try {
    if (Array.isArray(v)) return false;
    const proto: unknown = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** True when every own string key of `o` is in `allowed` (rejects smuggled members). */
export function onlyKeys(o: Record<string, unknown>, allowed: readonly string[]): boolean {
  try {
    return Object.getOwnPropertyNames(o).every((k) => allowed.includes(k));
  } catch {
    return false;
  }
}

/** True for a safe integer within [min,max]. */
export function intIn(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
}

/**
 * Read an own property once without consulting prototypes.
 * @internal
 */
export function readOwn(o: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(o, key) ? o[key] : undefined;
}

/**
 * Return dense/array length safely inside try/catch (handles revoked Proxies and `.length` traps).
 * @internal
 */
export function safeArrayLength(v: unknown): number | null {
  try {
    if (!Array.isArray(v)) return null;
    const len: unknown = v.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0 ? len : null;
  } catch {
    return null;
  }
}

/**
 * Copy a dense array of strings, rejecting sparse holes, non-arrays, non-strings,
 * or throwing accessors / revoked Proxies.
 * @internal
 */
export function readStringArray(v: unknown): string[] | null {
  const len = safeArrayLength(v);
  if (len === null) return null;
  try {
    const arr = v as readonly unknown[];
    const out: string[] = [];
    for (let i = 0; i < len; i++) {
      if (!Object.hasOwn(arr, i)) return null;
      const item: unknown = arr[i];
      if (typeof item !== 'string') return null;
      out.push(item);
    }
    return out;
  } catch {
    return null;
  }
}

/** Normalize `-0` to `+0`. @internal */
export function normZero(n: number): number {
  return n === 0 ? 0 : n;
}
