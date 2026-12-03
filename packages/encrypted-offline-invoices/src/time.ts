/**
 * P04 time helpers: exact, never-rounding conversion between canonical epoch-millisecond strings and the legacy
 * whole-second invoice-schema expiry.
 *
 * Purpose: keep every expiry conversion exact so a signed second-granularity expiry never silently moves.
 * Pure functions, no clock access. Licence: UNLICENSED (GhostPay).
 */
import { fail, MAX_EPOCH_MS, ok, type ModuleResult } from './types.js';

const CANONICAL_EPOCH_MS = /^(?:0|[1-9][0-9]{0,14})$/;
const MAX_EPOCH_SECONDS = MAX_EPOCH_MS / 1000;

/**
 * Parses a canonical unsigned decimal epoch-millisecond string.
 *
 * @param value Untrusted input; only strings are accepted.
 * @returns The number, `DRAFT_INVALID` for non-canonical input, `EXPIRY_OUT_OF_RANGE` above MAX_EPOCH_MS.
 * @security Error results carry codes only, never input text.
 */
export function parseEpochMs(value: unknown): ModuleResult<number> {
  if (typeof value !== 'string' || !CANONICAL_EPOCH_MS.test(value)) return fail('DRAFT_INVALID');
  const n = Number(value);
  if (n > MAX_EPOCH_MS) return fail('EXPIRY_OUT_OF_RANGE');
  return ok(n);
}

/**
 * Converts epoch milliseconds to whole legacy seconds without rounding.
 *
 * @param ms Epoch milliseconds.
 * @returns `EXPIRY_OUT_OF_RANGE` unless a safe integer in [0, MAX_EPOCH_MS]; `EXPIRY_NOT_SECOND_ALIGNED` if not a
 * multiple of 1000.
 * @security Never rounds or extends an expiry.
 */
export function epochMsToLegacySeconds(ms: number): ModuleResult<number> {
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0 || ms > MAX_EPOCH_MS) {
    return fail('EXPIRY_OUT_OF_RANGE');
  }
  if (ms % 1000 !== 0) return fail('EXPIRY_NOT_SECOND_ALIGNED');
  return ok(ms / 1000);
}

/**
 * Converts validated legacy seconds to a canonical decimal millisecond string.
 *
 * @param seconds Whole seconds in [0, MAX_EPOCH_MS / 1000].
 * @throws {RangeError} If out of range or not a safe integer (trusted internal use only).
 */
export function legacySecondsToEpochMs(seconds: number): string {
  if (
    typeof seconds !== 'number' ||
    !Number.isSafeInteger(seconds) ||
    seconds < 0 ||
    seconds > MAX_EPOCH_SECONDS
  ) {
    throw new RangeError('seconds out of range');
  }
  return String(seconds * 1000);
}
