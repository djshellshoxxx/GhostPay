const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export const MAX_MEMO_LENGTH = 140;

export function isIsoInstant(s: unknown): s is string {
  if (typeof s !== 'string' || !ISO_INSTANT.test(s)) return false;
  const t = Date.parse(s);
  return Number.isFinite(t) && new Date(t).toISOString() === s;
}

export function isIsoDay(s: unknown): s is string {
  if (typeof s !== 'string' || !ISO_DAY.test(s)) return false;
  const t = Date.parse(s + 'T00:00:00.000Z');
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(s);
}

/** CAIP-2 chain id. */
export function isChainId(s: unknown): s is string {
  return typeof s === 'string' && /^[a-z0-9-]{3,8}:[A-Za-z0-9_-]{1,32}$/.test(s);
}

export function isAssetSymbol(s: unknown): s is string {
  return typeof s === 'string' && /^[A-Za-z0-9]{1,12}$/.test(s);
}

export function isDecimals(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 36;
}

const MAX_UINT256 = (1n << 256n) - 1n;

/** Positive integer, no leading zeros, at most 78 digits (uint256 range). */
export function isAmountBase(s: unknown): s is string {
  return typeof s === 'string' && /^[1-9][0-9]{0,77}$/.test(s) && BigInt(s) <= MAX_UINT256;
}

/** Lowercase 32-byte hex with optional 0x. */
export function isTxHash(s: unknown): s is string {
  return typeof s === 'string' && /^(0x)?[0-9a-f]{64}$/.test(s);
}

export function isDigestHex(s: unknown): s is string {
  return typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
}

/** Full address: alphanumeric, 20..128 chars (covers hex/bech32/base58). */
export function isAddress(s: unknown): s is string {
  return typeof s === 'string' && /^[A-Za-z0-9]{20,128}$/.test(s);
}

/** Truncated address `head...tail`. */
export function isRedactedAddress(s: unknown): s is string {
  return typeof s === 'string' && /^[A-Za-z0-9]{1,16}\.\.\.[A-Za-z0-9]{1,16}$/.test(s);
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const BIDI_AND_INVISIBLE =
  /[\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\u2800\ufeff\p{Cf}\p{Co}\p{Default_Ignorable_Code_Point}\u{E0000}-\u{E007F}]/u;
const WHITESPACE = /\s/u;
const EXTENDED_PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
const KEYCAP_BASE = /^[0-9#*]$/;
// The only tag characters kept are the three recommended emoji tag sequences: black flag, the tags for gbeng, gbsct or
// gbwls (England, Scotland, Wales), then CANCEL TAG. All other tag characters are rejected, including other well-formed
// subdivision codes, so a memo cannot use them to carry chosen hidden text.
const RECOMMENDED_TAG_FLAG =
  '\\u{1F3F4}\\u{E0067}\\u{E0062}(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073})\\u{E007F}';
const FLAG_OR_FORBIDDEN = new RegExp(
  `(${RECOMMENDED_TAG_FLAG})|(${CONTROL.source}|${BIDI_AND_INVISIBLE.source})`,
  'gu',
);

function previousCodePoint(s: string, index: number): string {
  const unit = s.charCodeAt(index - 1);
  if (unit >= 0xdc00 && unit <= 0xdfff && index >= 2) {
    const high = s.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) return s.slice(index - 2, index);
  }
  return s[index - 1] ?? '';
}

/**
 * Memo text rule for reading and accepting a memo: 1..140 UTF-16 units, well-formed Unicode, no control, bidi-override
 * or zero-width chars. VS15/VS16 may follow any visible character, so that receipts and records accepted before the
 * stricter display rule stay usable. This rule does not stop a memo from carrying hidden bits in those selectors.
 */
export function isSafeMemo(s: unknown): s is string {
  return (
    typeof s === 'string' &&
    s.length >= 1 &&
    s.length <= MAX_MEMO_LENGTH &&
    isWellFormedString(s) &&
    replaceUnsafe(s, false, '\uFFFD') === s
  );
}

/**
 * Strip control/bidi/zero-width characters for display of untrusted text, keeping valid
 * emoji variation selectors (VS15/VS16 after a pictograph, or VS16 inside a keycap) and the three recommended flag tag sequences.
 */
export function sanitizeForDisplay(s: string): string {
  return replaceUnsafe(s, true, '\uFFFD');
}

/**
 * @internal A memo accepted by {@link isSafeMemo} as it goes into a new receipt: the selectors display refuses are
 * left out, not rejected, so a record that could be disclosed before still can be.
 */
export function memoForIssue(memo: string): string {
  return replaceUnsafe(memo, true, '');
}

function replaceUnsafe(s: string, strict: boolean, replacement: string): string {
  let lastFlagEnd = -1;
  let lastVsEnd = -1;
  let lastRejectedEnd = -1;
  return s.replace(
    FLAG_OR_FORBIDDEN,
    (match: string, flag: string | undefined, bad: string | undefined, offset: number) => {
      if (flag !== undefined) {
        lastFlagEnd = offset + match.length;
        return match;
      }
      const ch = bad ?? match;
      const prev = offset > 0 ? previousCodePoint(s, offset) : '';
      const validKeycap = ch === '\uFE0F' && KEYCAP_BASE.test(prev) && s[offset + ch.length] === '\u20E3';
      if (
        (ch === '\uFE0E' || ch === '\uFE0F') &&
        offset > 0 &&
        lastRejectedEnd !== offset &&
        lastVsEnd !== offset &&
        lastFlagEnd !== offset &&
        !WHITESPACE.test(prev) &&
        (!strict || EXTENDED_PICTOGRAPHIC.test(prev) || validKeycap)
      ) {
        lastVsEnd = offset + ch.length;
        return ch;
      }
      lastRejectedEnd = offset + ch.length;
      return replacement;
    },
  );
}

const FORBIDDEN_NAME = /key|seed|mnemonic|secret|viewing|spending|private|stealthmeta|scan/i;

/** True if a property name looks like key material. */
export function isForbiddenFieldName(name: string): boolean {
  return FORBIDDEN_NAME.test(name.replace(/[-_ ]/g, ''));
}

/** True when the string has no lone UTF-16 surrogates. */
export function isWellFormedString(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}
