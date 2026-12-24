/**
 * Display sanitiser for text that comes from an invoice (S3-12). The invoice schema accepts bidirectional controls,
 * zero-width and tag characters, which can reorder or hide text in the review screen. This replaces every such code
 * point with a visible `⟨U+XXXX⟩` marker and reports lookalike alphabets. invoice-schema now rejects them at parse time (S3-12);
 * this stays as defence in depth at the point of display.
 */
// eslint-disable-next-line no-control-regex
const INVISIBLE = /\p{Bidi_Control}|\p{Default_Ignorable_Code_Point}|\p{Cf}|\p{Co}|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Cs}|[\u{E0000}-\u{E007F}]|[\u{2028}\u{2029}\u{180E}]/gu;

export interface SafeText {
  readonly text: string;
  /** Number of replaced code points. */
  readonly replaced: number;
  /** A word mixes Latin with Cyrillic or Greek letters. */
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
  // Inspect the original normalized words, not the Latin letters introduced by visible markers.
  const mixedScript = input.normalize('NFC').split(/[\s.,;:!?()[\]{}"'/\\|+-]+/u).some((w) => /\p{Script=Latin}/u.test(w) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(w));
  return { text, replaced, mixedScript };
}
