import { parseLocale, isValidLocale } from './bcp47.js';
import { I18nError } from './errors.js';

/** Progressively less specific forms of a valid tag: `zh-Hant-TW` -> `[zh-Hant-TW, zh-Hant, zh]` (extensions dropped). */
export function truncations(tag: string): string[] {
  const out: string[] = [];
  const push = (t: string): void => {
    if (!out.includes(t)) out.push(t);
  };
  const p = parseLocale(tag);
  const base = [p.language, p.script, p.region].filter((s): s is string => s !== undefined);
  push([...base, ...p.variants].join('-'));
  push(base.join('-'));
  if (p.script !== undefined) push([p.language, p.script].join('-'));
  push(p.language);
  return out;
}

/**
 * Fallback chain for a locale, most specific first, ending with the default locale's chain.
 * `zh-Hant-TW` with default `en` -> `[zh-Hant-TW, zh-Hant, zh, en]`. Invalid input yields just the default chain.
 */
export function fallbackChain(locale: string, defaultLocale: string): string[] {
  const out = isValidLocale(locale) ? truncations(locale) : [];
  for (const t of truncations(defaultLocale)) if (!out.includes(t)) out.push(t);
  return out;
}

export interface Negotiated {
  readonly locale: string;
  /** exact tag, truncated tag, same language other region, or default. */
  readonly how: 'exact' | 'truncated' | 'language' | 'default';
}

/**
 * Pick the best supported locale for an ordered preference list. Invalid requested tags are ignored.
 * @throws I18nError bad_locale if `defaultLocale` is invalid or not in `supported`.
 */
export function negotiateLocale(
  requested: readonly string[],
  supported: readonly string[],
  defaultLocale: string,
): Negotiated {
  const sup: { tag: string; language: string }[] = [];
  const supTags = new Set<string>();
  for (let i = 0; i < supported.length; i++) {
    const p = parseLocale(supported[i] as string);
    sup.push({ tag: p.tag, language: p.language });
    supTags.add(p.tag);
  }
  const def = parseLocale(defaultLocale).tag;
  if (!supTags.has(def)) throw new I18nError('bad_locale', 'default locale is not in the supported list');
  const limit = Math.min(requested.length, MAX_ENTRIES);
  for (let i = 0; i < limit; i++) {
    let want;
    try {
      want = parseLocale(requested[i] as string);
    } catch {
      continue;
    }
    if (supTags.has(want.tag)) return { locale: want.tag, how: 'exact' };
    for (const cand of truncations(want.tag)) {
      if (supTags.has(cand)) return { locale: cand, how: 'truncated' };
    }
    const sameLang = sup.find((s) => s.language === want.language);
    if (sameLang !== undefined) return { locale: sameLang.tag, how: 'language' };
  }
  return { locale: def, how: 'default' };
}

const MAX_HEADER = 1000;
const MAX_ENTRIES = 32;
const Q = /^(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/;

/**
 * Parse an Accept-Language header into tags ordered by q (stable). Wildcards, q=0 and invalid entries are dropped.
 * @security untrusted header: length capped at 1000, 32 entries.
 */
export function parseAcceptLanguage(header: string): string[] {
  if (typeof header !== 'string' || header.length > MAX_HEADER) return [];
  const items: { tag: string; q: number; i: number }[] = [];
  for (const [i, raw] of header.split(',').slice(0, MAX_ENTRIES).entries()) {
    const [tagPart, ...params] = raw.trim().split(';');
    const tag = (tagPart ?? '').trim();
    if (!isValidLocale(tag)) continue;
    if (params.length > 1) continue; // only one qweight is allowed per language range
    let q = 1;
    let okParams = true;
    for (const prm of params) {
      const m = /^\s*q\s*=\s*(\S+)\s*$/i.exec(prm);
      if (m === null || m[1] === undefined || !Q.test(m[1])) {
        okParams = false;
        break;
      }
      q = Number(m[1]);
    }
    if (!okParams || q === 0) continue;
    items.push({ tag: parseLocale(tag).tag, q, i });
  }
  items.sort((a, b) => b.q - a.q || a.i - b.i);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of items) {
    if (seen.has(x.tag)) continue;
    seen.add(x.tag);
    out.push(x.tag);
  }
  return out;
}
