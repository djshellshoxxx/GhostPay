import { ExportError, type ExportErrorCode } from './errors.js';

/**
 * Verifies `o` is a non-null, non-array plain object (`Object.prototype` or `null`
 * prototype), catching hostile `Object.getPrototypeOf` traps such as revoked proxies.
 */
export function assertPlainObject(
  o: unknown,
  code: ExportErrorCode,
  message: string,
  row?: number,
): asserts o is Record<string, unknown> {
  if (typeof o !== 'object' || o === null || Array.isArray(o)) {
    throw new ExportError(code, message, row);
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(o);
  } catch {
    throw new ExportError(code, message, row);
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new ExportError(code, message, row);
  }
}

/** Reads an own property of `obj` once inside `try/catch`, ignoring prototype properties. */
export function readOwn(
  obj: Record<string, unknown>,
  key: string,
  code: ExportErrorCode,
  message: string,
  row?: number,
): unknown {
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    throw new ExportError(code, message, row);
  }
}

/** Reads an own array element at `index` once inside `try/catch`, ignoring `Array.prototype` holes. */
export function readOwnSlot(
  arr: readonly unknown[],
  index: number,
  code: ExportErrorCode,
  message: string,
  row?: number,
): unknown {
  try {
    return Object.hasOwn(arr, index) ? arr[index] : undefined;
  } catch {
    throw new ExportError(code, message, row);
  }
}
