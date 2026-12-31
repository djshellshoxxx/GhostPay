import { fail } from './errors.js';

const UNSAFE =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Bidi_Control}\p{Default_Ignorable_Code_Point}\u{E0000}-\u{E007F}\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u2800\u3000\uFFFD]/u;
const LATIN = /\p{Script=Latin}/u;
/** Scripts with letters that pass for Latin ones (aligned with `@ghostpay/address-safety`). */
const LOOKALIKE = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Coptic}\p{Script=Lisu}\p{Script=Canadian_Aboriginal}]/u;

/** Maximum UTF-8 bytes accepted for a `label`. */
export const MAX_LABEL_BYTES = 128;
/** Maximum UTF-8 bytes accepted for a `message`. */
export const MAX_MESSAGE_BYTES = 512;
/** Maximum UTF-8 bytes accepted for a Solana `memo`. */
export const MAX_MEMO_BYTES = 256;

const enc = new TextEncoder();

/**
 * Validates untrusted display text. Rejects (never repairs): control, format (`Cf`), unassigned, private-use,
 * surrogate, bidi-control, default-ignorable (incl. zero-width), non-ASCII space separators, U+2800 (blank Braille),
 * tag characters, non-NFC text, empty text and text over `maxBytes`.
 *
 * @security The result is PLAIN TEXT. Render it with `textContent`, never as HTML.
 */
export function checkText(s: unknown, maxBytes: number): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return fail('INVALID_INPUT');
  if (typeof s !== 'string' || s.length === 0) return fail('UNSAFE_TEXT');
  if (s.length > maxBytes || enc.encode(s).length > maxBytes) return fail('TOO_LONG');
  if (UNSAFE.test(s) || s !== s.normalize('NFC')) return fail('UNSAFE_TEXT');
  return s;
}

/** True when any ASCII-whitespace-separated token mixes Latin with a lookalike script (lookalike hook for the UI). */
export function hasMixedScript(s: string): boolean {
  if (typeof s !== 'string' || s.length === 0) return false;
  return s.split(/[ \t\n\r\f\v]+/).some((t) => LATIN.test(t) && LOOKALIKE.test(t));
}
