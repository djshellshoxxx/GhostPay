import { isMixedScriptToken } from '@ghostpay/address-safety';

/**
 * Display sanitiser for untrusted text (S3-12). Bidirectional controls, zero-width and tag characters can reorder or
 * hide text on a screen. This replaces every such code point, U+2800 (blank Braille) and noncharacters with a visible
 * `⟨U+XXXX⟩` marker and reports lookalike alphabets. invoice-schema rejects many of them in invoice fields at parse
 * time; this stays as defence in depth at the point of display, and covers text that never passes that schema.
 */
// eslint-disable-next-line no-control-regex
const INVISIBLE = /\p{Bidi_Control}|\p{Default_Ignorable_Code_Point}|\p{Cf}|\p{Co}|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Cs}|[\u{E0000}-\u{E007F}]|[\u{2028}\u{2029}\u{180E}\u{2800}]|\p{Noncharacter_Code_Point}/gu;

/**
 * Characters that are dropped before the text is cut into words: default-ignorable and format characters, and the
 * fixed-width and narrow spaces U+2000 to U+200A, U+202F and U+205F. None of them may split a spoofed word into two
 * halves that each look like one alphabet. Other whitespace (ASCII, U+00A0, U+1680, U+2028, U+2029, U+3000) still
 * ends a word.
 */
const UNSEEN_IN_WORD = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2000-\u200A\u202F\u205F]/gu;

export interface SafeText {
  readonly text: string;
  /** Number of replaced code points. */
  readonly replaced: number;
  /** A word mixes Latin with letters of a look-alike script (Cyrillic, Greek, Armenian, Cherokee, Coptic, Lisu or Canadian Syllabics). */
  readonly mixedScript: boolean;
}

export function sanitizeDisplayText(input: string): SafeText {
  let replaced = 0;
  // Convert hostile/invisible code points (including lone surrogates) to markers before NFC normalization,
  // because JS normalize('NFC') replaces lone surrogates with U+FFFD.
  const marked = input.replace(INVISIBLE, (ch) => {
    replaced++;
    return `⟨U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}⟩`;
  });
  const text = marked.normalize('NFC');
  // Inspect the input's words, not the Latin letters introduced by visible markers.
  const words = input.replace(UNSEEN_IN_WORD, '').normalize('NFC').split(/[\s.,;:!?()[\]{}"'/\\|+-]+/u);
  const mixedScript = words.some(isMixedScriptToken);
  return { text, replaced, mixedScript };
}
