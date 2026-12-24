import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { AddressSafetyError } from './errors.js';

const MAX_META = 4096;

/** Largest pinned-seller collection {@link payeeTrust} will scan; a longer one throws instead of being walked. */
export const MAX_PINNED_SELLERS = 10_000;

/** Trust level of an invoice payee, see {@link payeeTrust}. */
export type PayeeTrust = 'pinned' | 'unpinned_valid_signature' | 'invalid';

/** Minimal structural view of a verified invoice (no dependency on `invoice-schema`). */
export interface InvoiceTrustInput {
  /** Whether the invoice signature verified against the embedded key. */
  readonly signatureValid: boolean;
  /** Signer public key text as embedded in the invoice. */
  readonly signer: string;
}

/** Minimal structural view of the caller's pinned seller keys. */
export type PinnedSellers = ReadonlySet<string> | readonly string[];

/**
 * Short, stable digest of a meta-address for out-of-band comparison.
 * @param meta Meta-address text, hashed as exact UTF-8.
 * @returns Five dash-separated groups of four hex chars (80 bits of SHA-256).
 * @throws {AddressSafetyError} On empty or over-long (above 4096 chars) input.
 * @security Display aid only; 80 bits resists accidental, not nation-state, collisions. Compare
 * the full meta-address when stakes are high.
 */
export function metaAddressFingerprint(meta: string): string {
  if (typeof meta !== 'string' || meta.length === 0 || meta.length > MAX_META) {
    throw new AddressSafetyError('meta-address must be 1..4096 characters');
  }
  for (let i = 0; i < meta.length; i++) {
    const unit = meta.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = meta.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new AddressSafetyError('meta-address contains malformed UTF-16');
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new AddressSafetyError('meta-address contains malformed UTF-16');
    }
  }
  const hex = bytesToHex(sha256(utf8ToBytes(meta))).slice(0, 20);
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}`;
}

const PRINTABLE_ASCII_KEY = /^[\x21-\x7e]{1,4096}$/;

function isPinnedCollection(pinned: unknown): pinned is PinnedSellers {
  if (Array.isArray(pinned)) return true;
  if (typeof pinned !== 'object' || pinned === null) return false;
  try {
    return (
      typeof (pinned as { has?: unknown }).has === 'function' &&
      typeof (pinned as Record<symbol, unknown>)[Symbol.iterator] === 'function'
    );
  } catch {
    return false;
  }
}

/**
 * Decides how far an invoice payee may be trusted.
 * @param inv Verification result of the invoice.
 * @param pinned Caller's pinned seller keys.
 * @returns `pinned`, `unpinned_valid_signature` or `invalid`.
 * @throws {AddressSafetyError} If `pinned` is not a valid array or Set, or holds more than {@link MAX_PINNED_SELLERS} entries.
 * @security A valid signature from an unpinned key proves integrity, not identity (haiku M-1): the
 * UI must block or require explicit confirmation of the meta-address fingerprint. Fails closed on
 * non-own/non-true `signatureValid`, throwing accessors, or empty/whitespace/non-ASCII signer
 * strings; comparison is case-insensitive over printable ASCII key text.
 */
export function payeeTrust(inv: InvoiceTrustInput, pinned: PinnedSellers): PayeeTrust {
  if (!isPinnedCollection(pinned)) {
    throw new AddressSafetyError('pinned sellers must be an array or Set');
  }
  if (inv === null || typeof inv !== 'object') {
    return 'invalid';
  }
  let signatureValid: unknown;
  let signer: unknown;
  try {
    if (!Object.hasOwn(inv, 'signatureValid') || !Object.hasOwn(inv, 'signer')) {
      return 'invalid';
    }
    signatureValid = inv.signatureValid;
    signer = inv.signer;
  } catch {
    return 'invalid';
  }
  if (signatureValid !== true || typeof signer !== 'string' || !PRINTABLE_ASCII_KEY.test(signer)) {
    return 'invalid';
  }
  const key = signer.toLowerCase();
  try {
    let seen = 0;
    for (const p of pinned) {
      if (++seen > MAX_PINNED_SELLERS) throw new AddressSafetyError('pinned sellers collection is too large');
      if (typeof p === 'string' && PRINTABLE_ASCII_KEY.test(p) && p.toLowerCase() === key) {
        return 'pinned';
      }
    }
  } catch (err) {
    if (err instanceof AddressSafetyError) throw err;
    throw new AddressSafetyError('pinned sellers must be a valid array or Set');
  }
  return 'unpinned_valid_signature';
}
