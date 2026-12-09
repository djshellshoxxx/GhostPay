/**
 * Own-key strict record decoding for settlement inputs.
 * `../strict.ts` `exactRecord` (P13 core, read-only for GP-P13-CV) tests required keys with `key in out`, which a key
 * inherited from a polluted `Object.prototype` satisfies, and its plain-object result lets an absent optional key read
 * an inherited value. This wrapper keeps every `exactRecord` rule, then requires each required key as an own property
 * and returns a frozen null-prototype copy, so nothing inherited is ever read. Reported to the strict.ts owner.
 */
import { check, type P13Code } from '../errors.js';
import { exactRecord, type DataRecord } from '../strict.js';

/** {@link exactRecord} with own-key checks and a frozen null-prototype result. */
export function ownRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
  code: P13Code,
): DataRecord {
  const r = exactRecord(value, required, optional, code);
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(r)) out[key] = r[key];
  for (const key of required) check(Object.hasOwn(out, key), code, 'missing key');
  return Object.freeze(out);
}
