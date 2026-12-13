import { fail } from './errors.js';

/** Fixed UI copy keys (AB-H1, AB-H2). Strings are normative; do not paraphrase into stronger claims. */
export const ABCopy = Object.freeze({
  AB_NOT_ANONYMOUS: 'This does not make you anonymous. See what it does not hide.',
  AB_COST_GAS:
    'Each part is a separate payment with its own gas cost, so splitting costs extra gas and one wallet prompt per part.',
  AB_FEE_DELTA: 'Splitting can change the total fee by a few base units, because the fee is rounded down for each part.',
  AB_ROUND_UP: 'Rounding only goes up. The seller receives the extra amount and it cannot be refunded.',
  AB_FANOUT_LINKABLE:
    'Several payments from the same wallet in a short time can be linked to each other by anyone watching the chain.',
  AB_TAB_OPEN: 'Keep this tab open. Closing it cancels the parts that have not been sent yet.',
} as const);

/** Key of {@link ABCopy}. */
export type ABCopyKey = keyof typeof ABCopy;

/** What blurring does NOT protect (normative list from the spec, section 2). */
export const AB_NOT_PROTECTED: readonly string[] = Object.freeze([
  'No anonymity. Payer address, token, every part amount, fee and block time stay public, and the payer still knows every stealth address it paid.',
  'No crowd, no gain. With a small crowd, blurring changes almost nothing. Delaying one payment is not a crowd.',
  'Fan-out is itself a fingerprint. Several payments from one wallet within a short time can be linked to each other by sender, token, router and time.',
  'Rounding up costs money. Anyone who knows the grid can undo the rounding to a bucket. Rounding down is not offered.',
  'Seller side: sweeping each part through a relayer links the parts again, because the relayer sees owner, destination, amount and timing. Fresh destinations per sweep still matter.',
  'Timing runs in the open tab. It does not hide your IP address from the RPC, the relayer or the host. A closed tab cancels the schedule.',
  'No hidden amounts. Nothing here encrypts or conceals an amount.',
]);

const FORBIDDEN = [
  'anonymous',
  'untraceable',
  'hidden',
  'private',
  // Noun and derived forms: stricter than the four words in spec AB-H2 (DEVIATIONS.md item 12).
  'anonymity',
  'untraceability',
  'privacy',
  'unlinkable',
  'unlinkability',
] as const;
const NEGATION = /\b(?:not|no|never|nothing|cannot|without)\b/gi;
const NEGATION_REACH = 24;
/** Text between a negation and a word that ends the scope of a negation: clause punctuation, a spaced dash or a contrast/addition word. */
const SCOPE_BREAK = /[,;:\u2013\u2014]|\s-+\s|\b(?:only|just|but|and|also|yet|while)\b/i;
const SENTENCE_END = /[.!?\n]/;

/** Longest negation word (`nothing`, `without`): a governing negation starts at most this far plus the reach back. */
const NEGATION_MAX_LEN = 7;
const WORD_CHAR = /[A-Za-z0-9_]/;

/**
 * True when a negation word governs the word that starts at `index` (see {@link findForbiddenWords}).
 * Looks only at the `NEGATION_REACH + NEGATION_MAX_LEN` characters before the word, so each call is
 * constant work and the lint stays linear in the text length.
 */
function isNegated(text: string, index: number): boolean {
  let start = Math.max(0, index - NEGATION_REACH - NEGATION_MAX_LEN);
  for (let i = index - 1; i >= start; i--) {
    if (SENTENCE_END.test(text.charAt(i))) {
      start = i + 1;
      break;
    }
  }
  const window = text.slice(start, index);
  for (const n of window.matchAll(NEGATION)) {
    // The window may cut a longer word (for example `knot`): the negation must start a word in the full text.
    const at = start + n.index;
    if (at > 0 && WORD_CHAR.test(text.charAt(at - 1))) continue;
    const between = window.slice(n.index + n[0].length);
    if (between.length <= NEGATION_REACH && !SCOPE_BREAK.test(between)) return true;
  }
  return false;
}

/**
 * Lint for AB-H2: returns each forbidden word used as a property of blurred payments, one entry per
 * occurrence, lowercase, grouped in checked-set order. The checked set is anonymous, untraceable, hidden,
 * private, plus anonymity, untraceability, privacy, unlinkable and unlinkability.
 * An occurrence is allowed only when a negation (`not`, `no`, `never`, `nothing`, `cannot`, `without`)
 * governs it: the negation is in the same sentence (no `.`, `!`, `?` or newline between), at most 24
 * characters before the word, and the text between them contains none of `,` `;` `:` an en or em dash,
 * a spaced dash, or the words only, just, but, and, also, yet, while (case-insensitive). `or` does not end
 * the scope: `not A or B` negates both words.
 * This is a heuristic copy check, not a guarantee.
 *
 * @param text UI string or doc text.
 * @returns Offending words (empty when clean).
 */
export function findForbiddenWords(text: string): string[] {
  if (typeof text !== 'string') fail('INVALID_INPUT', 'text must be a string');
  const bad: string[] = [];
  for (const w of FORBIDDEN) {
    const re = new RegExp(`\\b${w}\\b`, 'gi');
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (!isNegated(text, m.index)) bad.push(w);
    }
  }
  return bad;
}
