import { fail } from '@ghostpay/external-pools';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import type { PpNoteData } from './types.js';
import {
  SNARK_SCALAR_FIELD, assertFieldElement, assertNonZeroAddress, assertSafePlainObject, cloneRegularUint8Array,
  parseCanonicalUint, parseSafeJson,
} from './validate.js';

/** Codec for `PoolNote.adapterData`: strict in both directions, since the payload carries the note's secrets. */
const MAX_NOTE_BYTES = 16 * 1024;
const NOTE_FIELDS = [
  'v', 'entrypoint', 'pool', 'scope', 'label', 'value', 'nullifier', 'secret',
  'commitment', 'nullifierHash', 'index', 'newNullifier', 'newSecret',
] as const;
const NOTE_BIGINT_FIELDS = [
  'scope', 'label', 'value', 'nullifier', 'secret',
  'commitment', 'nullifierHash', 'newNullifier', 'newSecret',
] as const;

function validateNoteObject(raw: Record<string, unknown>): PpNoteData {
  for (const k of Object.keys(raw)) {
    if (!(NOTE_FIELDS as readonly string[]).includes(k)) return fail('INVALID_INPUT', `unexpected note field ${k}`);
  }
  if (raw['v'] !== 1) return fail('INVALID_INPUT', 'unsupported note version');
  const entrypoint = assertNonZeroAddress(raw['entrypoint'], 'entrypoint');
  const pool = assertNonZeroAddress(raw['pool'], 'pool');
  const idx = raw['index'];
  if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0) {
    return fail('INVALID_INPUT', 'note index is invalid');
  }
  for (const k of NOTE_BIGINT_FIELDS) {
    assertFieldElement(raw[k], k);
  }
  return {
    v: 1,
    entrypoint,
    pool,
    scope: raw['scope'] as bigint,
    label: raw['label'] as bigint,
    value: raw['value'] as bigint,
    nullifier: raw['nullifier'] as bigint,
    secret: raw['secret'] as bigint,
    commitment: raw['commitment'] as bigint,
    nullifierHash: raw['nullifierHash'] as bigint,
    index: idx,
    newNullifier: raw['newNullifier'] as bigint,
    newSecret: raw['newSecret'] as bigint,
  };
}

/**
 * Serialises note data. Secrets inside: the result is only ever stored in the encrypted vault.
 *
 * @param d Note data.
 */
export function encodeNoteData(d: PpNoteData): Uint8Array {
  const clean = validateNoteObject(assertSafePlainObject(d, 'note data'));
  return utf8ToBytes(JSON.stringify(clean, (_k, v: unknown) => (typeof v === 'bigint' ? { $b: v.toString() } : v)));
}

/**
 * @param bytes `PoolNote.adapterData`.
 * @throws ExternalPoolError INVALID_INPUT on a malformed payload.
 */
export function decodeNoteData(bytes: Uint8Array): PpNoteData {
  try {
    const clean = cloneRegularUint8Array(bytes, 'note data', 'INVALID_INPUT', { maxLength: MAX_NOTE_BYTES });
    const text = new TextDecoder('utf-8', { fatal: true }).decode(clean);
    const parsed = parseSafeJson(text, 'INVALID_INPUT', 'bad Privacy Pools note data', 6);
    const raw = assertSafePlainObject(parsed, 'note data');
    const converted: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(raw)) {
      const val = raw[key];
      if ((NOTE_BIGINT_FIELDS as readonly string[]).includes(key)) {
        const box = assertSafePlainObject(val, key);
        const boxKeys = Object.keys(box);
        if (boxKeys.length !== 1 || boxKeys[0] !== '$b' || typeof box['$b'] !== 'string') {
          throw new Error('shape');
        }
        Object.defineProperty(converted, key, {
          value: parseCanonicalUint(box['$b'], key, 'INVALID_INPUT', SNARK_SCALAR_FIELD - 1n),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        Object.defineProperty(converted, key, {
          value: val,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return validateNoteObject(converted);
  } catch {
    return fail('INVALID_INPUT', 'bad Privacy Pools note data');
  }
}
