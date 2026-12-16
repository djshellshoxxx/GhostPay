import { fail, type SettlementErrorCode } from './errors.js';

/** Longest untrusted array any validator accepts (bounds work on hostile input). */
export const MAX_ARRAY = 1024;

/** @returns Whether `v` is an array of at most {@link MAX_ARRAY} items without holes. */
export function isDense(v: unknown): v is unknown[] {
  if (!Array.isArray(v) || v.length > MAX_ARRAY) return false;
  for (let i = 0; i < v.length; i++) if (!Object.hasOwn(v, i)) return false;
  return true;
}

/**
 * Dense copy of an untrusted array. Holes are refused, never skipped (`map`/`some` would skip them).
 * @throws SettlementError `code` (default INVALID_INPUT).
 */
export function denseArray(v: unknown, what: string, code: SettlementErrorCode = 'INVALID_INPUT'): unknown[] {
  if (!isDense(v)) return fail(code, `${what} must be a dense array of at most ${String(MAX_ARRAY)} items`);
  return Array.from(v);
}
