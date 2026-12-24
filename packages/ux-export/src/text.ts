import { ExportError } from './errors.js';

/** First characters that spreadsheet apps may interpret as a formula/command. */
const DANGEROUS = new Set(['=', '+', '-', '@', '\t', '\r', '\n', '\u2028', '\u2029']);

/**
 * C0 controls (other than TAB, LF, CR), DEL, C1 controls (U+0080..U+009F, incl. NEL/CSI),
 * and bidi override/isolate controls (U+061C, U+200E..U+200F, U+202A..U+202E, U+2066..U+2069).
 */
// eslint-disable-next-line no-control-regex
const BAD_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const BAD_CONTROL_G = new RegExp(BAD_CONTROL.source, 'g');
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_G = new RegExp(LONE_SURROGATE.source, 'g');

function assertString(s: unknown): asserts s is string {
  if (typeof s !== 'string') {
    throw new ExportError('INVALID_TEXT', 'expected string text');
  }
}

/** True when `s` contains a control/bidi character or unpaired surrogate. */
export function hasInvalidText(s: string): boolean {
  assertString(s);
  return BAD_CONTROL.test(s) || LONE_SURROGATE.test(s);
}

/** Index of the first invalid character in `s`, or -1. */
export function indexOfInvalidText(s: string): number {
  assertString(s);
  const a = s.search(BAD_CONTROL);
  const b = s.search(LONE_SURROGATE);
  if (a === -1) return b;
  if (b === -1) return a;
  return Math.min(a, b);
}

/** Replaces invalid characters with U+FFFD. */
export function replaceInvalidText(s: string): string {
  assertString(s);
  return s.replace(BAD_CONTROL_G, '\uFFFD').replace(LONE_SURROGATE_G, '\uFFFD');
}

function isPrefixSkipped(c: string): boolean {
  if (
    c === "'" ||
    c === '\uFEFF' ||
    c === '\u00AD' ||
    c === '\u061C' ||
    c === '\u00A0' ||
    c === '\u1680' ||
    c === '\u202F' ||
    c === '\u205F' ||
    c === '\u3000'
  ) {
    return true;
  }
  const code = c.charCodeAt(0);
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  if (code >= 0x2000 && code <= 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2060 && code <= 0x2069) return true;
  return false;
}

/**
 * Whether stripping any run of leading apostrophes, BOM, invisible format/bidi,
 * control, or non-ASCII space characters exposes a formula-trigger character.
 * Because `'` is included in the skipped prefix set, `needsGuard("'" + s) === needsGuard(s)`,
 * keeping neutralisation strictly bijective.
 */
function needsGuard(s: string): boolean {
  let i = 0;
  while (i < s.length) {
    const c = s.charAt(i);
    if (DANGEROUS.has(c)) return true;
    if (!isPrefixSkipped(c)) return false;
    i++;
  }
  return false;
}

/**
 * Neutralises CSV/formula injection by prefixing a single apostrophe when the
 * value starts with `=`, `+`, `-`, `@`, TAB, CR, LF, or Unicode line separators
 * (optionally behind existing apostrophes, BOM, invisible/bidi, or control prefixes,
 * which keeps the transform bijective; see {@link unneutralizeFormula}).
 *
 * @security Spreadsheet apps treat a leading apostrophe as a text marker, so
 * the cell is never evaluated. Apply to every free-text cell; numeric cells
 * generated from bigint (which may start with `-`) must not pass through here.
 */
export function neutralizeFormula(value: string): string {
  assertString(value);
  return needsGuard(value) ? `'${value}` : value;
}

/**
 * Exact inverse of {@link neutralizeFormula}: removes one leading apostrophe
 * only if what follows would have required a guard.
 */
export function unneutralizeFormula(value: string): string {
  assertString(value);
  return value.startsWith("'") && needsGuard(value.slice(1)) ? value.slice(1) : value;
}

/**
 * RFC 4180 quoting: wraps in double quotes (doubling embedded quotes) when the
 * field contains a comma, quote, CR, LF, or Unicode line/paragraph separator,
 * starts with a literal BOM (which could otherwise be stripped at the start of a
 * CSV file), or when `force` is set.
 */
export function quoteField(value: string, force = false): string {
  assertString(value);
  if (force || value.startsWith('\uFEFF') || /[",\r\n\u2028\u2029]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** UTF-8 byte length of a JS string (lone surrogates count as U+FFFD, 3 bytes). */
export function utf8Length(s: string): number {
  assertString(s);
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/** Policy for invalid text (controls / lone surrogates) when exporting. */
export type InvalidTextPolicy = 'throw' | 'replace';

/**
 * Validates free text for export.
 * @security Control characters can smuggle terminal/log escapes or break
 * downstream parsers; by default they are rejected.
 */
export function cleanText(value: string, policy: InvalidTextPolicy, row: number, column: number): string {
  if (policy !== 'throw' && policy !== 'replace') {
    throw new ExportError('INVALID_OPTION', 'invalidText must be throw or replace');
  }
  if (!hasInvalidText(value)) return value;
  if (policy === 'replace') return replaceInvalidText(value);
  throw new ExportError(
    'INVALID_TEXT',
    'text contains control characters or unpaired surrogates',
    row,
    column,
  );
}
