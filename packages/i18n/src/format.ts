import { isValidLocale, parseLocale } from './bcp47.js';
import { I18nError } from './errors.js';
import { isRtl } from './rtl.js';
import { MAX_DEPTH, parseMessage, type Node, type PluralCategory } from './parse.js';

export type FormatValue = string | number | bigint;
export type FormatArgs = Readonly<Record<string, FormatValue>>;

export interface FormatOptions {
  /** `html` entity-escapes interpolated values (template text is trusted and left alone). Default `none` (plain text). */
  readonly escape?: 'none' | 'html';
  /** Wrap interpolated string values in FSI/PDI. `auto` = only for RTL locales. Default `auto`. */
  readonly isolate?: 'auto' | 'always' | 'never';
  /** Throw on a missing argument instead of leaving `{name}` in the output. */
  readonly strict?: boolean;
  /** Called for every missing argument name (non-strict mode). */
  readonly onMissingArg?: (name: string) => void;
}

export const MAX_OUTPUT_LENGTH = 20_000;
const MAX_RULE_CACHE = 128;
const FSI = '\u2068';
const PDI = '\u2069';

/* eslint-disable no-control-regex -- stripping control characters is the point */
const STRIP = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/* eslint-enable no-control-regex */

/** Entity-escape for HTML text and attribute contexts. */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"'`]/g, (c) => `&#${String(c.charCodeAt(0))};`);
}

const ruleCache = new Map<string, Intl.PluralRules>();
function rules(locale: string): Intl.PluralRules {
  const key = isValidLocale(locale) ? parseLocale(locale).tag : 'en';
  let r = ruleCache.get(key);
  if (r === undefined) {
    try {
      r = new Intl.PluralRules(key);
    } catch {
      r = new Intl.PluralRules('en');
    }
    if (ruleCache.size >= MAX_RULE_CACHE) {
      const oldest = ruleCache.keys().next().value;
      if (oldest !== undefined) ruleCache.delete(oldest);
    }
    ruleCache.set(key, r);
  }
  return r;
}

/** Plural categories CLDR defines for a locale (via Intl), e.g. `de` -> one, other. */
export function pluralCategoriesFor(locale: string): PluralCategory[] {
  return rules(locale).resolvedOptions().pluralCategories;
}

function toPluralNumber(v: FormatValue | undefined): { n: number; exactKey: number | undefined; text: string } {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new I18nError('bad_argument', 'plural argument must be finite');
    const isNegZero = Object.is(v, -0);
    const exactKey = v === 0 ? 0 : v > 0 ? v : undefined;
    return { n: Math.abs(v), exactKey, text: String(isNegZero ? 0 : v) };
  }
  if (typeof v === 'bigint') {
    const abs = v < 0n ? -v : v;
    const withinSafe = abs <= BigInt(Number.MAX_SAFE_INTEGER);
    // Intl needs a number; the low digits determine every CLDR integer plural category.
    const n = withinSafe ? Number(abs) : Number(abs % 1_000_000_000n) + 1_000_000_000;
    const exactKey = v === 0n ? 0 : v > 0n && withinSafe ? n : undefined;
    return { n, exactKey, text: v.toString() };
  }
  throw new I18nError('bad_argument', 'plural argument must be a number or bigint');
}

interface RenderOpts {
  readonly escape: 'none' | 'html';
  readonly isolate: boolean;
  readonly strict: boolean;
  readonly onMissingArg: ((name: string) => void) | undefined;
}

function render(
  nodes: readonly Node[],
  readArg: (name: string) => unknown,
  locale: string,
  o: RenderOpts,
  hash: string | undefined,
  depth: number,
): string {
  if (depth > MAX_DEPTH) throw new I18nError('too_deep', 'plural nesting too deep');
  let out = '';
  for (const n of nodes) {
    if (n.t === 'text') out += n.v;
    else if (n.t === 'hash') out += hash ?? '#';
    else if (n.t === 'arg') {
      const v = readArg(n.name);
      if (v === undefined) {
        if (o.strict) throw new I18nError('missing_argument', `missing argument "${n.name}"`);
        o.onMissingArg?.(n.name);
        out += `{${n.name}}`;
      } else if (typeof v === 'string') {
        if (v.length > MAX_OUTPUT_LENGTH * 4) throw new I18nError('output_too_long', 'formatted output too long');
        let s = v.replace(STRIP, '');
        if (out.length + s.length + (o.isolate ? 2 : 0) > MAX_OUTPUT_LENGTH) {
          throw new I18nError('output_too_long', 'formatted output too long');
        }
        if (o.escape === 'html') s = escapeHtml(s);
        out += o.isolate ? `${FSI}${s}${PDI}` : s;
      } else if (typeof v === 'number' || typeof v === 'bigint') {
        let s = typeof v === 'number' && !Number.isFinite(v) ? '' : String(v);
        if (o.escape === 'html') s = escapeHtml(s);
        out += s;
      } else {
        throw new I18nError('bad_argument', `argument "${n.name}" must be string, number or bigint`);
      }
    } else {
      const raw = readArg(n.name);
      if (raw === undefined) {
        if (o.strict) throw new I18nError('missing_argument', `missing argument "${n.name}"`);
        o.onMissingArg?.(n.name);
        out += `{${n.name}}`;
      } else {
        const { n: num, exactKey, text } = toPluralNumber(raw as FormatValue);
        const body =
          (exactKey !== undefined ? n.exact.get(exactKey) : undefined) ??
          n.cats.get(rules(locale).select(num)) ??
          n.cats.get('other');
        out += render(body ?? [], readArg, locale, o, text, depth + 1);
      }
    }
    if (out.length > MAX_OUTPUT_LENGTH) throw new I18nError('output_too_long', 'formatted output too long');
  }
  return out;
}

/** Format a pre-parsed message. */
export function formatNodes(nodes: readonly Node[], locale: string, args: FormatArgs = {}, opts: FormatOptions = {}): string {
  if (args === null || typeof args !== 'object') {
    throw new I18nError('bad_argument', 'arguments must be an object');
  }
  const argCache = new Map<string, unknown>();
  const readArg = (name: string): unknown => {
    if (argCache.has(name)) return argCache.get(name);
    const v = Object.hasOwn(args, name) ? args[name] : undefined;
    argCache.set(name, v);
    return v;
  };
  const isolate = opts.isolate ?? 'auto';
  return render(
    nodes,
    readArg,
    locale,
    {
      escape: opts.escape ?? 'none',
      isolate: isolate === 'always' || (isolate === 'auto' && isRtl(locale)),
      strict: opts.strict ?? false,
      onMissingArg: opts.onMissingArg,
    },
    undefined,
    0,
  );
}

/**
 * Parse and format in one call.
 * @security output is PLAIN TEXT: set it with `textContent`, never `innerHTML`. Arguments are untrusted: they are
 * stripped of control/bidi characters, never re-parsed, and optionally HTML-escaped.
 */
export function formatMessage(message: string, locale: string, args: FormatArgs = {}, opts: FormatOptions = {}): string {
  return formatNodes(parseMessage(message), locale, args, opts);
}
