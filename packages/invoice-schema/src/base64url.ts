import { Base64UrlError } from './errors.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const ALPHABET_BYTES = Uint8Array.from(ALPHABET, (char) => char.charCodeAt(0));
// Each 12 KiB of input produces 16 KiB of ASCII, on a complete three-byte boundary.
const INPUT_CHUNK_BYTES = 12 * 1024;
const asciiDecoder = new TextDecoder();
const LOOKUP: Int16Array = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < ALPHABET.length; i++) t[ALPHABET.charCodeAt(i)] = i;
  return t;
})();

/**
 * Encodes bytes as unpadded base64url (RFC 4648 section 5).
 *
 * @remarks Pure JavaScript, no `btoa`/`Buffer`, deterministic.
 *
 * @param bytes Input bytes.
 * @returns Unpadded base64url string.
 * @security Output is not encrypted; do not log it when it carries an invoice fragment.
 * @testVector base64url-roundtrip
 */
export function encodeBase64Url(bytes: Uint8Array): string {
  const rest = bytes.length % 3;
  const end = bytes.length - rest;
  const chunk = new Uint8Array((Math.min(end, INPUT_CHUNK_BYTES) / 3) * 4);
  const parts: string[] = [];
  for (let start = 0; start < end; start += INPUT_CHUNK_BYTES) {
    const stop = Math.min(start + INPUT_CHUNK_BYTES, end);
    let written = 0;
    for (let i = start; i < stop; i += 3) {
      const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
      chunk[written++] = ALPHABET_BYTES[n >> 18]!;
      chunk[written++] = ALPHABET_BYTES[(n >> 12) & 63]!;
      chunk[written++] = ALPHABET_BYTES[(n >> 6) & 63]!;
      chunk[written++] = ALPHABET_BYTES[n & 63]!;
    }
    parts.push(asciiDecoder.decode(chunk.subarray(0, written)));
  }
  if (rest === 1) {
    const n = bytes[end]! << 16;
    parts.push(ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]!);
  } else if (rest === 2) {
    const n = (bytes[end]! << 16) | (bytes[end + 1]! << 8);
    parts.push(ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]! + ALPHABET[(n >> 6) & 63]!);
  }
  return parts.join('');
}

/**
 * Strictly decodes unpadded, canonical base64url.
 *
 * @remarks Rejects `=` padding, `+` and `/`, whitespace, any other character,
 * length mod 4 == 1, and non-canonical encodings (non-zero trailing bits), so
 * each byte string has exactly one accepted encoding.
 *
 * @param text Candidate base64url text.
 * @returns Decoded bytes.
 * @throws {Base64UrlError} On any violation.
 * @security Never include `text` in error output; it may be a bearer secret.
 * @testVector base64url-roundtrip
 */
export function decodeBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (typeof text !== 'string') throw new Base64UrlError();
  const len = text.length;
  if (len % 4 === 1) throw new Base64UrlError();
  const out = new Uint8Array(Math.floor((len * 3) / 4));
  let o = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    const v = c < 128 ? (LOOKUP[c] as number) : -1;
    if (v < 0) throw new Base64UrlError();
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
      acc &= (1 << bits) - 1;
    }
  }
  if (acc !== 0) throw new Base64UrlError(); // non-zero padding bits: non-canonical
  return out;
}
