/**
 * Redaction helpers for notification text.
 *
 * @security Notification text can end up on lock screens, in OS notification
 * centres and in screenshots. These helpers detect and mask addresses and
 * amounts. They are defence in depth: discreet/lock-screen variants are built
 * from static templates and then re-checked with {@link containsSensitive}.
 */

const ADDRESS_PATTERNS: readonly RegExp[] = [
  /0x[0-9a-f]{8,}/i,
  /st:(?:[a-z0-9]{2,8}:){1,3}0x[0-9a-f]{2,}/i,
  /(?<![A-Za-z0-9])(?:bc1|tb1|bcrt1|sp1|tsp1)[0-9a-z]{8,}(?![A-Za-z0-9])/i,
  /(?<![A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{26,}(?![A-Za-z0-9])/,
  /(?<![A-Za-z0-9])[0-9a-f]{16,}(?![A-Za-z0-9])/i,
];

const AMOUNT_PATTERNS: readonly RegExp[] = [
  /[$€£¥₿]\s{0,4}[.,]?\d/,
  /\d\s{0,4}[$€£¥₿]/,
  /\d[.,]\d/,
  /\d\s{0,4}(?:[A-Za-z]{2,6})\b/,
  /\b\d{3,}\b/,
];

const JWT_PATTERN = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*(?![A-Za-z0-9_-])/;

// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u180e\u2028\u2029]|\p{Cf}/gu;

/** @internal Replace unpaired UTF-16 surrogates with spaces while keeping valid pairs intact. */
export function replaceLoneSurrogates(s: string, replacement = ' '): string {
  if (typeof s !== 'string') return '';
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i]! + s[i + 1]!;
        i += 1;
      } else {
        out += replacement;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out += replacement;
    } else {
      out += s[i]!;
    }
  }
  return out;
}

/** @internal True if `s` contains control, bidi/format chars, line separators, or lone surrogates. */
export function hasUnsafeTextChars(s: string): boolean {
  if (typeof s !== 'string') return true;
  UNSAFE_CHARS_RE.lastIndex = 0;
  if (UNSAFE_CHARS_RE.test(s)) return true;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** True if `text` contains an address-like token (0x…, stealth meta-address, bech32, base58, long hex). */
export function containsAddress(text: string): boolean {
  if (typeof text !== 'string') return true;
  return ADDRESS_PATTERNS.some((p) => p.test(text));
}

/** True if `text` looks like it contains an address-like, amount-like, or JWT token. */
export function containsSensitive(text: string): boolean {
  if (typeof text !== 'string') return true;
  return containsAddress(text) || AMOUNT_PATTERNS.some((p) => p.test(text)) || JWT_PATTERN.test(text);
}

/**
 * Mask an address as first6…last4. Short or malformed input yields a fixed
 * placeholder so nothing partial leaks.
 *
 * @security Never returns the full address, even for short input.
 */
export function maskAddress(address: string): string {
  if (typeof address !== 'string' || !/^[A-Za-z0-9]{12,128}$/.test(address)) return '••••';
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** Strip control/bidi/lone-surrogate characters, collapse whitespace, cap length. */
export function sanitizeLabel(label: string, max = 40): string {
  if (typeof label !== 'string' || typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return '';
  const cap = Math.min(Math.floor(max), 10_000);
  const wellFormed = replaceLoneSurrogates(label);
  const cleaned = wellFormed.replace(UNSAFE_CHARS_RE, ' ');
  const clipped = cleaned.replace(/\s+/g, ' ').trim().slice(0, cap);
  // UTF-16 slicing must not leave a lone high surrogate from a truncated emoji, nor trailing space.
  const withoutLoneTail = /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
  return withoutLoneTail.trim();
}
