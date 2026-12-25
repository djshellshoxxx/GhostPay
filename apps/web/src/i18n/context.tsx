import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { loadLayers, type CatalogLayer, type CatalogLoader, defaultCatalogLoader, SOURCE_CATALOG, type MessageKey } from './catalog';
import { AUTO, isValidPreference, loadPreference, savePreference, type LocalePreference } from './storage';
import { detectLocale, directionOf, fallbackChain, isReviewed, SOURCE_LOCALE, type Direction } from './languages';
import { parseMessage, type MessageValues } from './message';
import { NEUTRAL_KEYS } from './securityKeys';
import { SOURCE_TRANSLATOR } from './source';
import { createTranslator, type I18nIssue, type Translator } from './translator';

export type I18nStatus = 'ready' | 'loading' | 'error';

/** HTML attributes tagging an English fallback phrase inside a non-English / RTL page (WCAG 3.1.2 / A1). */
export type FallbackLangProps =
  | { readonly lang: 'en'; readonly dir: 'ltr' }
  | Readonly<Record<string, never>>;

const ENGLISH_FALLBACK_PROPS: FallbackLangProps = Object.freeze({ lang: 'en', dir: 'ltr' } as const);
const NO_FALLBACK_PROPS: FallbackLangProps = Object.freeze({});

export interface I18nState extends Translator {
  /** What the user chose: 'auto' or a language code. */
  readonly preference: LocalePreference;
  /** The language actually in effect (what the detection or the choice resolved to). */
  readonly requestedLocale: string;
  readonly dir: Direction;
  readonly status: I18nStatus;
  /** False when browser storage refused the choice (it then applies until the page is closed). */
  readonly persisted: boolean;
  readonly setPreference: (value: LocalePreference) => void;
  /** True when `key` renders in English while the active document language is non-English (for example Arabic RTL). */
  readonly isEnglishFallback: (key: MessageKey) => boolean;
  /** Returns `{ lang: 'en', dir: 'ltr' }` when `isEnglishFallback(key)` is true, otherwise `{}`. */
  readonly fallbackLangProps: (key: MessageKey) => FallbackLangProps;
}

export interface I18nProviderProps {
  readonly children: ReactNode;
  /** Overrides navigator.languages (tests, embedding). */
  readonly languages?: readonly string[];
  /** Overrides the stored choice. */
  readonly initialPreference?: LocalePreference;
  readonly loader?: CatalogLoader;
  /** Development only by default: console warnings for missing keys and broken messages. */
  readonly onIssue?: (issue: I18nIssue) => void;
  /** Document whose lang and dir attributes follow the locale. Pass null to leave the document alone. */
  readonly target?: Pick<HTMLElement, 'setAttribute'> | null;
  readonly allowPseudo?: boolean;
}

const I18nContext = createContext<I18nState | undefined>(undefined);

export { SOURCE_TRANSLATOR } from './source';

function looksLikeUntranslatedEnglish(src: string, sourceSrc: string | undefined): boolean {
  return (
    sourceSrc !== undefined &&
    src === sourceSrc &&
    /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(src) &&
    !/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(src)
  );
}

/**
 * Mirrors translator layer resolution to determine whether `key` renders as English inside a non-English document:
 * security keys in unreviewed locales, missing keys, broken-syntax fallbacks, and verbatim multi-word English drafts.
 */
function resolvesToEnglishFallback(
  key: MessageKey,
  effective: string,
  layers: readonly CatalogLayer[],
  securityLayers: readonly CatalogLayer[],
): boolean {
  if (effective === SOURCE_LOCALE || effective === 'en-XA' || effective === 'en-XB') return false;
  const candidates = NEUTRAL_KEYS.has(key) ? layers : securityLayers;
  for (const layer of candidates) {
    const src = layer.messages[key];
    if (src === undefined) continue;
    try {
      parseMessage(src);
    } catch {
      continue;
    }
    if (layer.locale === SOURCE_LOCALE) return true;
    return looksLikeUntranslatedEnglish(src, SOURCE_CATALOG.messages[key]);
  }
  return false;
}

function browserLanguages(): readonly string[] {
  try {
    const languages = globalThis.navigator?.languages;
    if (languages?.length) return languages;
  } catch {
    // The primary language can still be available when the preference list is unreadable.
  }
  try {
    const primary = globalThis.navigator?.language;
    return primary ? [primary] : [];
  } catch {
    return [];
  }
}

function subscribeToLanguageChanges(onChange: () => void): () => void {
  window.addEventListener('languagechange', onChange);
  return () => window.removeEventListener('languagechange', onChange);
}

function devWarn(issue: I18nIssue): void {
  if (!import.meta.env.DEV) return;
  console.warn(`[i18n] ${issue.kind}`);
}

export function I18nProvider(props: I18nProviderProps): ReactNode {
  const allowPseudo = props.allowPseudo ?? import.meta.env.DEV;
  const loader = props.loader ?? defaultCatalogLoader;
  const onIssue = props.onIssue ?? devWarn;
  const onIssueRef = useRef(onIssue);
  onIssueRef.current = onIssue;

  const [preference, setPref] = useState<LocalePreference>(() => {
    const given = props.initialPreference;
    return given !== undefined && isValidPreference(given, allowPseudo) ? given : loadPreference(allowPseudo);
  });
  const [persisted, setPersisted] = useState(true);
  const requestedLocale = (): string =>
    preference === AUTO ? detectLocale(props.languages ?? browserLanguages()) : preference;
  const requested = useSyncExternalStore(subscribeToLanguageChanges, requestedLocale, requestedLocale);
  // English is bundled, so the first render already has text; other catalogs replace it when they arrive.
  const [loaded, setLoaded] = useState<{ readonly locale: string; readonly layers: readonly CatalogLayer[] }>({
    locale: SOURCE_LOCALE,
    layers: [{ locale: SOURCE_LOCALE, messages: SOURCE_CATALOG.messages }],
  });
  const [status, setStatus] = useState<I18nStatus>(requested === SOURCE_LOCALE ? 'ready' : 'loading');

  useEffect(() => {
    if (requested === SOURCE_LOCALE) {
      setLoaded({ locale: SOURCE_LOCALE, layers: [{ locale: SOURCE_LOCALE, messages: SOURCE_CATALOG.messages }] });
      setStatus('ready');
      return;
    }
    let cancelled = false;
    setStatus('loading');
    loadLayers(fallbackChain(requested), loader).then(
      (layers) => {
        if (cancelled) return;
        // Keep document lang/dir aligned with the first catalog that actually supplied text.
        // For a registered language without a catalog, English is the visible fallback.
        const activeLocale = layers.find((layer) => layer.locale !== SOURCE_LOCALE)?.locale ?? SOURCE_LOCALE;
        setLoaded({ locale: activeLocale, layers });
        setStatus('ready');
      },
      () => {
        if (cancelled) return;
        setLoaded({ locale: SOURCE_LOCALE, layers: [{ locale: SOURCE_LOCALE, messages: SOURCE_CATALOG.messages }] });
        setStatus('error');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [requested, loader]);

  const effective = loaded.locale;
  const dir = directionOf(effective);
  const target = props.target === undefined ? (typeof document === 'undefined' ? null : document.documentElement) : props.target;
  useEffect(() => {
    if (target === null) return;
    target.setAttribute('lang', effective === 'en-XA' || effective === 'en-XB' ? 'en' : effective);
    target.setAttribute('dir', dir);
  }, [target, effective, dir]);

  const setPreference = useCallback(
    (value: LocalePreference): void => {
      if (!isValidPreference(value, allowPseudo)) return;
      setPersisted(savePreference(value));
      setPref(value);
    },
    [allowPseudo],
  );

  const value = useMemo<I18nState>(() => {
    const tr = createTranslator(effective, loaded.layers, { onIssue: (i) => { onIssueRef.current(i); } });
    const sourceLayer = loaded.layers.find((layer) => layer.locale === SOURCE_LOCALE && layer.messages === SOURCE_CATALOG.messages)
      ?? { locale: SOURCE_LOCALE, messages: SOURCE_CATALOG.messages };
    const securityLayers = [...loaded.layers.filter((layer) => layer.locale !== SOURCE_LOCALE && isReviewed(layer.locale)), sourceLayer];
    const isEnglishFallback = (key: MessageKey): boolean =>
      resolvesToEnglishFallback(key, effective, loaded.layers, securityLayers);
    const fallbackLangProps = (key: MessageKey): FallbackLangProps =>
      isEnglishFallback(key) ? ENGLISH_FALLBACK_PROPS : NO_FALLBACK_PROPS;
    return { ...tr, preference, requestedLocale: requested, dir, status, persisted, setPreference, isEnglishFallback, fallbackLangProps };
  }, [effective, loaded.layers, preference, requested, dir, status, persisted, setPreference]);

  return <I18nContext.Provider value={value}>{props.children}</I18nContext.Provider>;
}

export interface FallbackSpanProps {
  readonly id: MessageKey;
  readonly values?: MessageValues | undefined;
  readonly className?: string | undefined;
}

/**
 * Renders a localized message, wrapping English fallbacks inside a non-English / RTL document in
 * `<span lang="en" dir="ltr">` so screen readers switch pronunciation and preserve LTR punctuation (WCAG 3.1.2 / A1).
 */
export function FallbackSpan({ id, values, className }: FallbackSpanProps): ReactNode {
  const i18n = useI18nOptional();
  if (i18n === undefined) {
    const fallback = SOURCE_TRANSLATOR.t(id, values);
    return className === undefined ? fallback : <span className={className}>{fallback}</span>;
  }
  const text = i18n.t(id, values);
  if (i18n.isEnglishFallback(id)) {
    return <span lang="en" dir="ltr" className={className}>{text}</span>;
  }
  return className === undefined ? text : <span className={className}>{text}</span>;
}

export function useI18n(): I18nState {
  const s = useContext(I18nContext);
  if (s === undefined) throw new Error('I18nProvider missing');
  return s;
}

/** Optional context access for components that intentionally support isolated English-only rendering in tests. */
export function useI18nOptional(): I18nState | undefined {
  return useContext(I18nContext);
}

/** The translate function: t('settings.title'), t('settings.rpc.test', { chain: 'Base' }). */
export function useT(): Translator['t'] {
  return useI18n().t;
}
