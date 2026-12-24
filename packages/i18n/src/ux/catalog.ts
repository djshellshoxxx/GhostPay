import { I18nError } from './errors.js';
import { type IntlLike, defaultIntl } from './intl.js';
import { fallbackChain, parseLocale } from './locale.js';
import {
  type EscapeMode,
  type MessageNode,
  type MessageParams,
  messageParamNames,
  parseMessage,
  renderMessage,
} from './message.js';

/** Flat message catalog: dotted key -> ICU-lite template. */
export type MessageCatalog = Readonly<Record<string, string>>;
/** Catalogs by canonical locale tag. */
export type CatalogSet = Readonly<Record<string, MessageCatalog>>;

/** Allowed catalog key shape, e.g. `send.confirm.title`. */
export const CATALOG_KEY_RE = /^[a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9_]+)*$/;

/** Why a lookup/format did not produce the requested translation. */
export type I18nIssue =
  | { readonly kind: 'missing-key'; readonly key: string; readonly locale: string }
  | { readonly kind: 'format-error'; readonly key: string; readonly locale: string; readonly code: string }
  | { readonly kind: 'invalid-key'; readonly key: string };

/** Translator options. */
export interface TranslatorOptions {
  readonly locale: string;
  readonly catalogs: CatalogSet;
  /** Extra fallback locales after the language chain. Default `['en']`. */
  readonly fallbacks?: readonly string[];
  readonly intl?: IntlLike;
  /** Default `html` (values escaped). Use `text` for text-node sinks. */
  readonly escape?: EscapeMode;
  /** Called for every missing key / format failure (missing-key detection hook). */
  readonly onIssue?: (issue: I18nIssue) => void;
}

/** Translator returned by {@link createTranslator}. */
export interface Translator {
  readonly locale: string;
  /** Never throws. On failure returns the key itself and reports an issue. */
  t(key: string, params?: MessageParams): string;
  /** True if the key exists in any locale of the chain. */
  has(key: string): boolean;
}

const MAX_CACHE = 2000;

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Create a translator with locale-chain fallback and parse caching.
 * @security Keys are allow-listed and looked up with hasOwn (no prototype keys).
 * Values are escaped per `escape`; templates are trusted developer content.
 */
export function createTranslator(opts: TranslatorOptions): Translator {
  const locale = parseLocale(opts.locale)?.tag ?? 'en';
  const chain = fallbackChain(locale, opts.fallbacks ?? ['en']);
  const cache = new Map<string, MessageNode[]>();
  const report = opts.onIssue ?? ((): void => undefined);
  const catalogs = opts.catalogs;
  const intl = opts.intl;
  const escape = opts.escape;

  const readOwn = (obj: unknown, key: string): unknown => {
    if (!isRecord(obj)) return undefined;
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc === undefined) return undefined;
    if (Object.hasOwn(desc, 'value')) return desc.value;
    return Object.hasOwn(desc, 'get') ? desc.get?.call(obj) : undefined;
  };

  const find = (key: string): { src: string; loc: string } | undefined => {
    if (!isRecord(catalogs)) return undefined;
    for (const loc of chain) {
      const cat = readOwn(catalogs, loc);
      const src = readOwn(cat, key);
      if (typeof src === 'string') return { src, loc };
    }
    return undefined;
  };

  return {
    locale,
    has(key: string): boolean {
      if (typeof key !== 'string' || !CATALOG_KEY_RE.test(key)) return false;
      try {
        return find(key) !== undefined;
      } catch {
        return false;
      }
    },
    t(key: string, params: MessageParams = {}): string {
      if (typeof key !== 'string') {
        report({ kind: 'invalid-key', key: '' });
        return '';
      }
      if (!CATALOG_KEY_RE.test(key)) {
        report({ kind: 'invalid-key', key: key.slice(0, 80) });
        return key.slice(0, 80);
      }
      try {
        const hit = find(key);
        if (hit === undefined) {
          report({ kind: 'missing-key', key, locale });
          return key;
        }
        const id = `${hit.loc}\u0000${key}`;
        let nodes = cache.get(id);
        if (nodes === undefined) {
          nodes = parseMessage(hit.src);
          if (cache.size >= MAX_CACHE) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
          }
          cache.set(id, nodes);
        }
        return renderMessage(nodes, params, {
          locale: hit.loc,
          ...(intl === undefined ? {} : { intl }),
          ...(escape === undefined ? {} : { escape }),
        });
      } catch (e) {
        report({
          kind: 'format-error',
          key,
          locale,
          code: e instanceof I18nError ? e.code : 'unknown',
        });
        return key;
      }
    },
  };
}

/** Result of {@link checkCatalogCompleteness}. */
export interface CompletenessReport {
  readonly locale: string;
  /** Keys in the base catalog absent from the target. */
  readonly missing: readonly string[];
  /** Keys in the target absent from the base (likely stale). */
  readonly extra: readonly string[];
  /** Keys whose parameter sets differ from the base. */
  readonly paramMismatch: readonly { key: string; expected: readonly string[]; actual: readonly string[] }[];
  /** Keys with invalid names or templates that fail to parse. */
  readonly invalid: readonly { key: string; reason: string }[];
  /** Completed share of base keys, 0..1 (1 when base is empty). */
  readonly coverage: number;
  /** No missing, extra, mismatched or invalid entries. */
  readonly ok: boolean;
}

function compareCatalogMaps(
  base: ReadonlyMap<string, unknown>,
  target: ReadonlyMap<string, unknown>,
  locale: string,
): CompletenessReport {
  const baseKeys = [...base.keys()].sort();
  const targetKeys = [...target.keys()].sort();
  const missing = baseKeys.filter((k) => !target.has(k));
  const extra = targetKeys.filter((k) => !base.has(k));
  const invalid: { key: string; reason: string }[] = [];
  const paramMismatch: { key: string; expected: readonly string[]; actual: readonly string[] }[] = [];
  const params = (src: unknown): string[] | undefined => {
    if (typeof src !== 'string') return undefined;
    try {
      return messageParamNames(parseMessage(src));
    } catch {
      return undefined;
    }
  };
  for (const k of targetKeys) {
    if (!CATALOG_KEY_RE.test(k)) {
      invalid.push({ key: k, reason: 'bad key' });
      continue;
    }
    const tSrc = target.get(k);
    const hasBase = base.has(k);
    const bSrc = hasBase ? base.get(k) : undefined;
    const tp = params(tSrc);
    if (tp === undefined) {
      invalid.push({ key: k, reason: 'template does not parse' });
      continue;
    }
    if (hasBase && bSrc !== undefined) {
      const bp = params(bSrc) ?? [];
      if (bp.join(',') !== tp.join(',')) paramMismatch.push({ key: k, expected: bp, actual: tp });
    }
  }
  const present = baseKeys.length - missing.length;
  return {
    locale,
    missing,
    extra,
    paramMismatch,
    invalid,
    coverage: baseKeys.length === 0 ? 1 : present / baseKeys.length,
    ok: missing.length + extra.length + paramMismatch.length + invalid.length === 0,
  };
}

/** Compare a catalog to the base (reference) catalog. Pure; suitable for a unit test gate. */
export function checkCatalogCompleteness(
  base: MessageCatalog,
  target: MessageCatalog,
  locale = 'und',
): CompletenessReport {
  if (!isRecord(base) || !isRecord(target)) throw new I18nError('bad-input', 'catalog must be an object');
  return compareCatalogMaps(new Map(Object.entries(base)), new Map(Object.entries(target)), locale);
}

/** Check every non-base locale in a set against the base locale. */
export function checkCatalogSet(set: CatalogSet, baseLocale: string): CompletenessReport[] {
  if (!isRecord(set)) throw new I18nError('bad-input', 'catalog set must be an object');
  const entries = new Map(Object.entries(set));
  const baseRaw = entries.get(baseLocale);
  if (!isRecord(baseRaw)) throw new I18nError('bad-input', 'base locale catalog not found');
  const baseSnap = new Map(Object.entries(baseRaw));
  return [...entries.keys()]
    .sort()
    .filter((l) => l !== baseLocale)
    .map((l) => {
      const cat = entries.get(l);
      if (!isRecord(cat)) throw new I18nError('bad-input', 'catalog must be an object');
      return compareCatalogMaps(baseSnap, new Map(Object.entries(cat)), l);
    });
}

/** Re-export default for convenience. */
export { defaultIntl };
