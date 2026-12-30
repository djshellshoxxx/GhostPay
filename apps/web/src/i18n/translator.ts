import type { CatalogLayer } from './catalog';
import { SOURCE_CATALOG, type MessageKey } from './sourceCatalog';
import { directionOf, isPseudoLocale, isReviewed, normalizeTag, SOURCE_LOCALE, type Direction } from './languages';
import { NEUTRAL_KEYS } from './securityKeys';
import {
  dateTimeFormat,
  formatToParts,
  MessageSyntaxError,
  numberFormat,
  parseMessage,
  partsToString,
  type FormatIssue,
  type MessageValues,
  type Node,
  type Part,
} from './message';

export type I18nIssue =
  | { readonly kind: 'missing-key'; readonly key: string; readonly locale: string }
  | { readonly kind: 'fallback'; readonly key: string; readonly locale: string; readonly usedLocale: string }
  | { readonly kind: 'syntax'; readonly key: string; readonly locale: string; readonly message: string }
  | { readonly kind: 'argument'; readonly key: string; readonly locale: string; readonly name: string; readonly problem: FormatIssue['kind'] };

export interface LanguageAttrs {
  readonly lang: string;
  readonly dir: Direction;
}

export interface Translator {
  /** Locale used for number, date, plural and list formatting. */
  readonly locale: string;
  /** Plain-text message. Markup tags are dropped and their text kept. */
  readonly t: (key: MessageKey, values?: MessageValues) => string;
  /** Message split around its markup tags, for <Trans>. */
  readonly parts: (key: MessageKey, values?: MessageValues) => Part[];
  /** Canonical BCP 47 locale of the catalog layer supplying `key` (pseudo-locales normalized to `en`). */
  readonly localeOf: (key: MessageKey) => string;
  readonly number: (value: number | bigint, options?: Intl.NumberFormatOptions) => string;
  readonly date: (value: Date | number, options?: Intl.DateTimeFormatOptions) => string;
  readonly relativeTime: (value: number, unit: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions) => string;
  readonly list: (items: readonly string[], options?: Intl.ListFormatOptions) => string;
}

export interface TranslatorOptions {
  /** Called for missing keys, fallbacks, broken messages and bad arguments. Wire to console in development only. */
  readonly onIssue?: ((issue: I18nIssue) => void) | undefined;
}

const astCache = new Map<string, readonly Node[] | MessageSyntaxError>();

function ast(src: string): readonly Node[] | MessageSyntaxError {
  let v = astCache.get(src);
  if (v === undefined) {
    try {
      v = parseMessage(src);
    } catch (e) {
      if (!(e instanceof MessageSyntaxError)) throw e;
      v = e;
    }
    astCache.set(src, v);
  }
  return v;
}

function usableLocale(locale: string): string {
  try {
    return Intl.getCanonicalLocales(locale)[0] ?? SOURCE_LOCALE;
  } catch {
    return SOURCE_LOCALE;
  }
}

function normalizeLocale(locale: string): string {
  const canonical = normalizeTag(locale) ?? SOURCE_LOCALE;
  return isPseudoLocale(canonical) ? SOURCE_LOCALE : canonical;
}

/**
 * Returns HTML `lang` and `dir` attributes when a message resolved to a different language than the active UI
 * locale (WCAG 3.1.2 Language of Parts), or `undefined` when both match so no extra markup is emitted.
 */
export function languageMismatchAttrs(activeLocale: string, resolvedLocale: string): LanguageAttrs | undefined {
  const activeNorm = normalizeLocale(activeLocale);
  const resolvedNorm = normalizeLocale(resolvedLocale);
  if (resolvedNorm.toLowerCase() === activeNorm.toLowerCase()) return undefined;
  return { lang: resolvedNorm, dir: directionOf(resolvedNorm) };
}

/**
 * Builds a translator from catalog layers (most specific first, English last). A key is looked up layer by layer, so a
 * missing or broken translation falls back to the next layer and finally to the English text, never to a blank.
 * Critical review text uses only registry-reviewed catalog locales, with the bundled English source as its final layer.
 * Catalog metadata or caller options cannot approve a translation; native review remains a registry/change-review gate.
 */
export function createTranslator(locale: string, layers: readonly CatalogLayer[], options: TranslatorOptions = {}): Translator {
  // 'en-XA' / 'en-XB' are valid BCP 47 tags (private-use region codes) so Intl accepts them as 'en'.
  const intl = usableLocale(locale);
  const source = layers.find((layer) => layer.locale === SOURCE_LOCALE && layer.messages === SOURCE_CATALOG.messages)
    ?? { locale: SOURCE_LOCALE, messages: SOURCE_CATALOG.messages };
  const securityLayers = [...layers.filter((layer) => layer.locale !== SOURCE_LOCALE && isReviewed(layer.locale)), source];
  const reported = new Set<string>();
  const report = (issue: I18nIssue, id: string): void => {
    if (options.onIssue === undefined || reported.has(id)) return;
    reported.add(id);
    options.onIssue(issue);
  };

  const parts = (key: MessageKey, values: MessageValues = {}): Part[] => {
    let first = layers[0];
    for (const layer of NEUTRAL_KEYS.has(key) ? layers : securityLayers) {
      first ??= layer;
      const src = layer.messages[key];
      if (src === undefined) continue;
      const parsed = ast(src);
      if (parsed instanceof MessageSyntaxError) {
        report({ kind: 'syntax', key, locale: layer.locale, message: parsed.message }, `s|${layer.locale}|${key}`);
        continue;
      }
      if (layer !== first) report({ kind: 'fallback', key, locale: first?.locale ?? locale, usedLocale: layer.locale }, `f|${key}`);
      return formatToParts(parsed, values, {
        locale: intl,
        onIssue: (i) => {
          report({ kind: 'argument', key, locale: layer.locale, name: i.name, problem: i.kind }, `a|${layer.locale}|${key}|${i.name}`);
        },
      });
    }
    report({ kind: 'missing-key', key, locale }, `m|${key}`);
    return [key];
  };

  const localeOf = (key: MessageKey): string => {
    for (const layer of NEUTRAL_KEYS.has(key) ? layers : securityLayers) {
      const src = layer.messages[key];
      if (src === undefined) continue;
      if (ast(src) instanceof MessageSyntaxError) continue;
      return normalizeLocale(layer.locale);
    }
    return SOURCE_LOCALE;
  };

  return {
    locale: intl,
    t: (key, values) => partsToString(parts(key, values)),
    parts,
    localeOf,
    number: (value, opts) => numberFormat(intl, opts).format(value),
    date: (value, opts) => dateTimeFormat(intl, opts ?? { dateStyle: 'medium' }).format(value),
    relativeTime: (value, unit, opts) => new Intl.RelativeTimeFormat(intl, opts).format(value, unit),
    list: (items, opts) => new Intl.ListFormat(intl, opts).format(items),
  };
}
