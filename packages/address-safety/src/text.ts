import { reject, type Reason } from './errors.js';

const MAX_TEXT = 4096;
/** Most consecutive nonspacing or enclosing marks accepted (the limit browsers apply to domain labels). */
const MAX_STACKED_MARKS = 4;
/** U+2800 BRAILLE PATTERN BLANK: not default-ignorable, but it renders as nothing. */
const BRAILLE_BLANK = '\u2800';
/** Non-ASCII narrow or ambiguous space separators that can visually glue mixed-script characters inside one word. */
const NARROW_OR_SPECIAL_SPACE = /[\u1680\u2000-\u200A\u202F\u205F]/u;

const BIDI = /\p{Bidi_Control}/u;
const TAG = /[\u{E0000}-\u{E007F}]/u;
const IGNORABLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/u;
const PRIVATE = /\p{Co}/u;
const NONCHARACTER = /\p{Noncharacter_Code_Point}/u;
const MARK = /[\p{Mn}\p{Me}]/u;
const CONTROL = /[\p{Cc}\u2028\u2029]/u;
const SURROGATE = /\p{Cs}/u;
const LATIN = /\p{Script=Latin}/u;
/** Scripts with letters that pass for Latin ones: Cyrillic and Greek, Armenian o/u/n, Cherokee A/S, Coptic, Lisu A/C, Canadian Syllabics C. */
const LOOKALIKE_SCRIPT = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Coptic}\p{Script=Lisu}\p{Script=Canadian_Aboriginal}]/u;
// Split only on ASCII whitespace so non-ASCII spaces (such as U+00A0 or narrow spaces) cannot split a spoofed token.
const TOKEN = /[^ \t\n\r\f\v]+/gu;

/** Policy for {@link sanitizeDisplayText}. */
export interface SanitizePolicy {
  /** Permit U+200D (between visible characters) and U+FE0F (following a visible character) for emoji sequences. */
  readonly allowZwjEmoji?: boolean;
}

/** Successful sanitisation. */
export interface SanitizedText {
  readonly ok: true;
  /** NFC text, mixed-script tokens prefixed with a visible marker. */
  readonly text: string;
  /** Number of marker insertions. */
  readonly replaced: number;
  /** Whether any token mixed Latin with a look-alike script (Cyrillic, Greek, Armenian, Cherokee, Coptic, Lisu or Canadian Syllabics). */
  readonly mixedScript: boolean;
}

/** Marker prefixed to mixed-script tokens. */
export const MIXED_SCRIPT_MARKER = '⚠';

/**
 * Whether one whitespace-free token mixes Latin letters with letters of a script that has Latin look-alikes. Latin beside
 * Han, kana, Hangul, digits or accents is not a mix, and a pure look-alike script is not either. {@link sanitizeDisplayText}
 * and the web app's refused-line path both use it, so the two never disagree.
 */
export function isMixedScriptToken(token: string): boolean {
  return typeof token === 'string' && LATIN.test(token) && LOOKALIKE_SCRIPT.test(token);
}

function badChar(ch: string, prev: string, next: string, allowZwj: boolean): Reason | null {
  if (SURROGATE.test(ch)) return reject('unpaired_surrogate');
  if (BIDI.test(ch)) return reject('bidi_control');
  if (TAG.test(ch)) return reject('tag_character');
  if (PRIVATE.test(ch)) return reject('private_use');
  if (NONCHARACTER.test(ch)) return reject('noncharacter');
  if (ch === BRAILLE_BLANK || NARROW_OR_SPECIAL_SPACE.test(ch)) return reject('default_ignorable');
  if (CONTROL.test(ch)) return reject('control_character');
  if (IGNORABLE.test(ch)) {
    const joiner =
      ch === '\u200D' &&
      prev !== '' &&
      prev !== '\u200D' &&
      !/\s/u.test(prev) &&
      next !== '' &&
      next !== '\u200D' &&
      !/\s/u.test(next);
    const vs16 = ch === '\uFE0F' && prev !== '' && prev !== '\u200D' && prev !== '\uFE0F' && !/\s/u.test(prev);
    if (allowZwj && (joiner || vs16)) return null;
    return reject('default_ignorable');
  }
  return null;
}

/**
 * Validates untrusted display text (invoice memos, EIP-6963 wallet names).
 * @param s Text to check.
 * @param policy Optional {@link SanitizePolicy}.
 * @returns NFC text with visible markers on mixed-script tokens, or a {@link Reason} for bidi
 * controls, default-ignorable or format characters (`Cf`), U+2800 (blank Braille), narrow or ambiguous non-ASCII
 * spaces (`U+1680`, `U+2000`–`U+200A`, `U+202F`, `U+205F`), private-use, tag, control or line/paragraph separator
 * characters, noncharacters, unpaired surrogates, more than four consecutive nonspacing/enclosing marks, or text
 * over 4096 UTF-16 units.
 * @security Property classes come from the JS engine (`\p{..}`), all patterns are linear-time.
 * Same-script homoglyphs (for example within Cyrillic only) are NOT detected; render with
 * `unicode-bidi: isolate` as well.
 */
export function sanitizeDisplayText(s: string, policy: SanitizePolicy = {}): SanitizedText | Reason {
  if (typeof s !== 'string') return reject('not_a_string');
  if (s.length > MAX_TEXT) return reject('too_long');
  let allowZwj = false;
  if (policy !== null && typeof policy === 'object') {
    try {
      allowZwj = Object.hasOwn(policy, 'allowZwjEmoji') && policy.allowZwjEmoji === true;
    } catch {
      allowZwj = false;
    }
  }
  const chars = Array.from(s);
  let markRun = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? '';
    const bad = badChar(ch, chars[i - 1] ?? '', chars[i + 1] ?? '', allowZwj);
    if (bad !== null) return bad;
    if (MARK.test(ch)) {
      if (++markRun > MAX_STACKED_MARKS) return reject('excessive_marks');
    } else if (ch !== '\u200D') {
      // An allowed joiner does not break a run, so it cannot be used to restart the count.
      markRun = 0;
    }
  }
  const normalized = s.normalize('NFC');
  if (normalized.length > MAX_TEXT) return reject('too_long');
  let normMarkRun = 0;
  for (const ch of normalized) {
    if (MARK.test(ch)) {
      if (++normMarkRun > MAX_STACKED_MARKS) return reject('excessive_marks');
    } else if (ch !== '\u200D') {
      normMarkRun = 0;
    }
  }
  let replaced = 0;
  const text = normalized.replace(TOKEN, (tok) => {
    if (isMixedScriptToken(tok)) {
      replaced++;
      return MIXED_SCRIPT_MARKER + tok;
    }
    return tok;
  });
  return { ok: true, text, replaced, mixedScript: replaced > 0 };
}
