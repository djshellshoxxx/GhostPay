import { describe, expect, it } from 'vitest';
import { MAX_LOCALE_LENGTH, canonicalizeLocale, isValidLocale, parseLocale } from './bcp47.js';
import { checkCatalogs } from './completeness.js';
import { I18nError } from './errors.js';
import { MAX_OUTPUT_LENGTH, escapeHtml, formatMessage, pluralCategoriesFor } from './format.js';
import { MissingKeyTracker, createI18n } from './i18n.js';
import { fallbackChain, negotiateLocale, parseAcceptLanguage } from './negotiate.js';
import { MAX_NODES, argumentNames, parseMessage } from './parse.js';
import { isRtl, textDirection } from './rtl.js';
import {
  buildAccessibleName,
  buildLiveRegionMessage,
  contrastRatio,
  parseHexColor,
  validateAriaLabels,
  validateFocusOrder,
} from './ux/a11y.js';
import { checkCatalogCompleteness, checkCatalogSet, createTranslator } from './ux/catalog.js';
import { EN_CATALOG } from './ux/content/en.js';
import { EN_HELP } from './ux/content/glossary-en.js';
import { I18nError as UxI18nError } from './ux/errors.js';
import { formatDate, formatNumber } from './ux/format.js';
import { linkGlossaryTerms, lookupHelp, searchGlossary } from './ux/glossary.js';
import {
  fallbackChain as uxFallbackChain,
  isRtl as uxIsRtl,
  negotiateLocale as uxNegotiateLocale,
  parseAcceptLanguage as uxParseAcceptLanguage,
  parseLocale as uxParseLocale,
} from './ux/locale.js';
import {
  escapeHtml as uxEscapeHtml,
  formatMessage as uxFormatMessage,
  parseMessage as uxParseMessage,
  sanitizeValue,
} from './ux/message.js';
import { countSyllables, estimateReadingLevel } from './ux/readability.js';

const SEED = 0x67686f73;

/** Deterministic Mulberry32 PRNG (zero external dependencies). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rngInt = (rng: () => number, min: number, max: number): number =>
  min + Math.floor(rng() * (max - min + 1));

const pick = <T>(rng: () => number, items: readonly T[]): T =>
  items[Math.floor(rng() * items.length)] as T;

const PROTO_KEYS = ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty'] as const;

const CHARSET = [
  'a', 'b', 'c', 'e', 'n', 'r', 's', 'u', 'x', 'z',
  'A', 'E', 'H', 'I', 'T', 'U', 'W', 'Z',
  '0', '1', '2', '4', '9',
  '-', '_', ';', ',', '=', '.', ' ', '\t', '\n', '\r',
  '{', '}', "'", '#', '<', '>', '&', '"', '`', '/', '!', '?', '*',
  '\u0000', '\u001f', '\u007f', '\u061c', '\u200b', '\u200e', '\u202e', '\u2066', '\u2069', '\ufeff',
  '\u0130', '\u00df', '\ud83d', '\ude00', '😀', 'é',
] as const;

const LOCALE_TOKENS = [
  'en', 'EN', 'es', 'de', 'fr', 'ar', 'he', 'ru', 'zh', 'pt', 'az', 'x', 'u', 't',
  'Latn', 'Hant', 'Arab', 'Hebr', 'US', 'GB', 'TW', 'BR', 'MX', 'EG', '419', '1996',
  'rozaj', 'biske', 'ca', 'gregory', 'nu', 'a', '1', '123456789', '', '-', '_',
  '__proto__', 'constructor', 'toString', 'en-US', 'zh-Hant-TW', 'bad\n', 'İ',
] as const;

const ICU_TOKENS = [
  '{', '}', "'", "''", "'{", "'}", '#', ',', ' ', '\n',
  'a', 'b', 'n', '1a', 'plural', 'select', 'number',
  'zero', 'one', 'two', 'few', 'many', 'other',
  '=0', '=00', '=1', '=01', '=999999999', '=1234567890', '=x',
  '__proto__', 'constructor', 'toString', '<script>', 'x', '😀', '\u0130',
] as const;

const GLOSSARY_TOKENS = [
  'privacy', 'PRIVACY', 'Stealth', 'address', 'stealth address', 'relayer', 'gas',
  'viewing key', 'spending key', 'recovery phrase', 'metadata', 'confirmation',
  ' ', ', ', '. ', 'İ', 'İ ', 'Σ', 'ΟΣ', 'ΟΣΣ', 'ΟΣ.', 'ΟΣ!', '😀', 'x', '-', '<img onerror=1>', '\u0130a',
] as const;

const randString = (rng: () => number, maxLen: number, alphabet: readonly string[] = CHARSET): string => {
  const len = rngInt(rng, 0, maxLen);
  let out = '';
  for (let i = 0; i < len; i++) out += pick(rng, alphabet);
  return out;
};

const randJoin = (rng: () => number, maxParts: number, tokens: readonly string[], sep = ''): string => {
  const n = rngInt(rng, 0, maxParts);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) parts.push(pick(rng, tokens));
  return parts.join(sep);
};

const hasBadControl = (s: string): boolean =>
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(s);

const hasSplitSurrogateAtEnd = (s: string): boolean => {
  if (s.length === 0) return false;
  const last = s.charCodeAt(s.length - 1);
  return last >= 0xd800 && last <= 0xdbff;
};

describe('deterministic Mulberry32 fuzz suite (>= 10,000 cases)', () => {
  it('fuzzes bcp47 (1,500 cases)', () => {
    const rng = mulberry32(SEED ^ 1);
    for (let i = 0; i < 1500; i++) {
      const input = i % 2 === 0 ? randJoin(rng, 7, LOCALE_TOKENS, '-') : randString(rng, 45);
      const valid = isValidLocale(input);
      if (valid) {
        const parsed = parseLocale(input);
        expect(parsed.tag.length).toBeLessThanOrEqual(MAX_LOCALE_LENGTH);
        expect(/^[A-Za-z0-9-]+$/.test(parsed.tag)).toBe(true);
        expect(canonicalizeLocale(parsed.tag)).toBe(parsed.tag);
        expect(isValidLocale(parsed.tag)).toBe(true);
      } else {
        try {
          parseLocale(input);
          expect.unreachable(`expected invalid locale to throw: ${JSON.stringify(input)}`);
        } catch (e) {
          expect(e).toBeInstanceOf(I18nError);
          expect((e as I18nError).code).toBe('bad_locale');
        }
      }
    }
  });

  it('fuzzes rtl (1,000 cases)', () => {
    const rng = mulberry32(SEED ^ 2);
    for (let i = 0; i < 1000; i++) {
      const tag = i % 2 === 0 ? randJoin(rng, 4, LOCALE_TOKENS, '-') : randString(rng, 40);
      const r = isRtl(tag);
      expect(typeof r).toBe('boolean');
      expect(textDirection(tag)).toBe(r ? 'rtl' : 'ltr');
    }
  });

  it('fuzzes negotiate (1,500 cases)', () => {
    const rng = mulberry32(SEED ^ 3);
    const supported = ['en', 'es', 'de', 'pt-BR', 'zh-Hant', 'ar'];
    const qVals = ['0', '0.0', '0.000', '0.25', '0.5', '0.999', '1', '1.000', '1.5', '-0', 'NaN', 'Infinity', 'abc', '0.1234', ''];
    for (let i = 0; i < 1500; i++) {
      const parts: string[] = [];
      const count = rngInt(rng, 0, 12);
      for (let j = 0; j < count; j++) {
        const tag = pick(rng, LOCALE_TOKENS);
        const mode = rngInt(rng, 0, 3);
        if (mode === 0) parts.push(tag);
        else if (mode === 1) parts.push(`${tag};${rng() < 0.5 ? 'q' : 'Q'}=${pick(rng, qVals)}`);
        else if (mode === 2) parts.push(`${tag};q=${pick(rng, qVals)};q=${pick(rng, qVals)}`);
        else parts.push(randString(rng, 20));
      }
      const header = i % 15 === 0 ? `${parts.join(',')},${'en,'.repeat(400)}` : parts.join(', ');
      const parsed = parseAcceptLanguage(header);
      expect(parsed.length).toBeLessThanOrEqual(32);
      expect(new Set(parsed).size).toBe(parsed.length);
      for (const tag of parsed) expect(isValidLocale(tag)).toBe(true);
      if (header.length > 1000) expect(parsed).toEqual([]);

      const want = pick(rng, LOCALE_TOKENS);
      const chain = fallbackChain(want, 'en-GB');
      expect(new Set(chain).size).toBe(chain.length);
      expect(chain).toContain('en-GB');
      expect(chain).toContain('en');
      if (!chain.slice(0, -1).includes('en')) expect(chain.at(-1)).toBe('en');

      const neg = negotiateLocale([...parts, ...PROTO_KEYS], supported, 'en');
      expect(supported).toContain(neg.locale);
    }
  });

  it('fuzzes parse (1,500 cases)', () => {
    const rng = mulberry32(SEED ^ 4);
    for (let i = 0; i < 1500; i++) {
      const src =
        i % 3 === 0
          ? randJoin(rng, 30, ICU_TOKENS)
          : i % 3 === 1
            ? `{n,plural,${Array.from({ length: rngInt(rng, 1, 20) }, (_, k) => `=${String(k)}{a}`).join('')}other{#}}`
            : randString(rng, 200);
      try {
        const nodes = parseMessage(src);
        expect(nodes.length).toBeLessThanOrEqual(MAX_NODES);
        const names = argumentNames(nodes);
        expect([...names].sort()).toEqual(names);
        expect(new Set(names).size).toBe(names.length);
      } catch (e) {
        expect(e).toBeInstanceOf(I18nError);
      }
    }
  });

  it('fuzzes format (1,500 cases)', () => {
    const rng = mulberry32(SEED ^ 5);
    const locales = ['en', 'de', 'es', 'fr', 'ru', 'ar', 'invalid', 'en-US'];
    const numArgs = [0, -0, 1, -1, 1.5, -2.5, 100, Number.NaN, Number.POSITIVE_INFINITY, 0n, 1n, -1n, 10n ** 30n + 1n, -(10n ** 30n)];
    for (let i = 0; i < 1500; i++) {
      const loc = pick(rng, locales);
      const val = randString(rng, 80);
      const escaped = formatMessage('{a}', loc, { a: val }, { escape: 'html', isolate: 'never' });
      expect(escaped.length).toBeLessThanOrEqual(MAX_OUTPUT_LENGTH);
      expect(escaped).not.toMatch(/[<>"'`]/);
      expect(hasBadControl(escaped)).toBe(false);

      const rawOut = formatMessage('{a}', loc, { a: '{b} {n, plural, other{x}}' }, { isolate: 'never' });
      expect(rawOut).toBe('{b} {n, plural, other{x}}');

      const n = pick(rng, numArgs);
      try {
        const out = formatMessage('{n, plural, =0{Z} =1{ONE} one{# o} few{# f} many{# m} other{# x}}', loc, { n });
        expect(out.length).toBeLessThanOrEqual(MAX_OUTPUT_LENGTH);
        if ((typeof n === 'number' && n < 0) || (typeof n === 'bigint' && n < 0n)) {
          expect(out).not.toBe('ONE');
          expect(out).not.toBe('Z');
        }
      } catch (e) {
        expect(e).toBeInstanceOf(I18nError);
      }

      expect(escapeHtml(val)).not.toMatch(/[<>"'`]/);
      expect(pluralCategoriesFor(i % 20 === 0 ? (null as unknown as string) : loc).length).toBeGreaterThan(0);
    }
  });

  it('fuzzes completeness and i18n (500 cases)', () => {
    const rng = mulberry32(SEED ^ 6);
    const badVals: unknown[] = [undefined, null, 123, Symbol('s'), { toString: () => { throw new Error('boom'); } }];
    for (let i = 0; i < 500; i++) {
      const key = i % 5 === 0 ? pick(rng, PROTO_KEYS) : `k${String(i % 10)}`;
      const msg =
        i % 7 === 0
          ? (pick(rng, badVals) as string)
          : i % 3 === 0
            ? `<${' '.repeat(rngInt(rng, 0, 120))}${rng() < 0.5 ? '?' : 'b'}`
            : randJoin(rng, 10, ICU_TOKENS);
      const report = checkCatalogs({ en: { [key]: 'ok {a}' }, es: { [key]: msg } }, 'en');
      expect(report.base).toBe('en');
      expect(report.locales.length).toBe(2);
      const esReport = report.locales.find((l) => l.locale === 'es');
      expect(esReport).toBeDefined();
      if (i % 7 === 0) {
        expect(report.ok).toBe(false);
        expect(esReport?.syntaxErrors).toEqual([{ key, code: 'syntax' }]);
      } else if (i % 3 === 0) {
        const expectedHtml = typeof msg === 'string' && /<\s*(?:\/\s*)?[A-Za-z!]/.test(msg);
        expect(esReport?.htmlLike.includes(key)).toBe(expectedHtml);
      }

      const safeKey = `key_${String(i % 8)}`;
      const i18n = createI18n({ catalogs: { en: { [safeKey]: 'Hi {x}' } }, defaultLocale: 'en' });
      expect(Object.isFrozen(i18n.locales)).toBe(true);
      expect(i18n.t(pick(rng, LOCALE_TOKENS), pick(rng, [...PROTO_KEYS, safeKey]), { x: randString(rng, 20) }).length).toBeLessThanOrEqual(MAX_OUTPUT_LENGTH);
      const tracker = new MissingKeyTracker(i % 3 === 0 ? Number.NaN : 5);
      tracker.record({ kind: 'missing', locale: 'en', key: safeKey });
      expect(tracker.size).toBeLessThanOrEqual(i % 3 === 0 ? 0 : 5);
    }
  });

  it('fuzzes ux/locale (1,500 cases)', () => {
    const rng = mulberry32(SEED ^ 7);
    const supported = ['en', 'pt-BR', 'es', 'ar'];
    const qVals = ['0', '0.000', '0.3', '0.9', '1', '1.000', '2', '-1', 'NaN', 'bad', '0.1234'];
    for (let i = 0; i < 1500; i++) {
      const s = i % 2 === 0 ? randJoin(rng, 5, LOCALE_TOKENS, '-') : randString(rng, 45);
      const p = uxParseLocale(s);
      if (p !== undefined) {
        expect(p.tag.length).toBeLessThanOrEqual(35);
        expect(uxParseLocale(p.tag)?.tag).toBe(p.tag);
      }
      expect(typeof uxIsRtl(s)).toBe('boolean');
      const chain = uxFallbackChain(s, ['en-GB', s]);
      expect(new Set(chain).size).toBe(chain.length);

      const reqs = Array.from({ length: rngInt(rng, 0, 10) }, () =>
        rng() < 0.5 ? pick(rng, LOCALE_TOKENS) : randString(rng, 16),
      );
      const neg = uxNegotiateLocale(reqs, supported, s);
      expect([...supported, uxParseLocale(s)?.tag ?? 'en']).toContain(neg.locale);

      const header = reqs
        .map((r) =>
          rng() < 0.4
            ? `${r};${rng() < 0.5 ? 'q' : 'Q'}=${pick(rng, qVals)}`
            : rng() < 0.6
              ? `${r};q=0;q=1`
              : r,
        )
        .join(', ');
      const accepted = uxParseAcceptLanguage(header);
      expect(accepted.length).toBeLessThanOrEqual(20);
      expect(new Set(accepted).size).toBe(accepted.length);
      for (const a of accepted) expect(uxParseLocale(a)).toBeDefined();
    }
  });

  it('fuzzes ux/message (1,500 cases)', () => {
    const rng = mulberry32(SEED ^ 8);
    const numArgs = [0, -0, 1, -1, 1.5, 0n, 1n, -1n, 10n ** 30n + 1n, 10n ** 400n, -(10n ** 30n)];
    for (let i = 0; i < 1500; i++) {
      const src = i % 2 === 0 ? randJoin(rng, 25, ICU_TOKENS) : randString(rng, 150);
      try {
        uxParseMessage(src);
      } catch (e) {
        expect(e).toBeInstanceOf(UxI18nError);
      }

      const val = i % 10 === 0 ? `${'a'.repeat(999)}${pick(rng, ['😀', '\ud83d', 'x'])}${'z'.repeat(10)}` : randString(rng, 120);
      const cleaned = sanitizeValue(val);
      expect(cleaned.length).toBeLessThanOrEqual(1000);
      expect(hasBadControl(cleaned)).toBe(false);
      if (i % 10 === 0 && val.startsWith(`${'a'.repeat(999)}😀`)) {
        expect(hasSplitSurrogateAtEnd(cleaned)).toBe(false);
      }

      const html = uxFormatMessage('{v}', { v: val }, { locale: 'en', escape: 'html' });
      expect(html).not.toMatch(/[<>"'`]/);
      expect(uxEscapeHtml(val)).not.toMatch(/[<>"'`]/);

      const n = pick(rng, numArgs);
      const pOut = uxFormatMessage('{n, plural, =0 {Z} =1 {O} one {ONE} many {MANY} other {X}}', { n }, { locale: i % 2 === 0 ? 'ru' : 'en' });
      expect(typeof pOut).toBe('string');
      if ((typeof n === 'number' && n < 0) || (typeof n === 'bigint' && n < 0n)) {
        expect(pOut).not.toBe('O');
        expect(pOut).not.toBe('Z');
      }
    }
  });

  it('fuzzes ux/catalog (500 cases)', () => {
    const rng = mulberry32(SEED ^ 9);
    const t = createTranslator({ locale: 'en', catalogs: { en: EN_CATALOG } });
    const badKeys: unknown[] = [...PROTO_KEYS, null, undefined, 123, Symbol('k'), 'bad key', 'a.b.c'];
    for (let i = 0; i < 500; i++) {
      const k = i % 2 === 0 ? (pick(rng, badKeys) as string) : randString(rng, 90);
      expect(typeof t.has(k)).toBe('boolean');
      expect(typeof t.t(k, { amount: '1', recipient: randString(rng, 20), count: rngInt(rng, 0, 5) })).toBe('string');

      const rep = checkCatalogCompleteness(
        { 'a.x': 'Hi {n}' },
        { 'a.x': i % 5 === 0 ? (123 as unknown as string) : randJoin(rng, 8, ICU_TOKENS) },
      );
      expect(rep.coverage).toBeGreaterThanOrEqual(0);
      expect(rep.coverage).toBeLessThanOrEqual(1);
      expect(rep.missing).toEqual([]);
      expect(rep.extra).toEqual([]);
      if (i % 5 === 0) {
        expect(rep.ok).toBe(false);
        expect(rep.invalid.map((e) => e.key)).toEqual(['a.x']);
      } else {
        expect(rep.ok).toBe(rep.invalid.length === 0 && rep.paramMismatch.length === 0);
      }
      if (i % 10 === 0) {
        expect(checkCatalogSet({ en: { 'a.x': 'Hi' }, fr: { 'a.x': 'Salut' } }, 'en')[0]?.ok).toBe(true);
      }
    }
  });

  it('fuzzes ux/format (500 cases)', () => {
    const rng = mulberry32(SEED ^ 10);
    const locales = ['en', 'de', 'fr', 'ar', 'zz', '!!'];
    const currencies = ['USD', 'EUR', 'usd', 'XX', ''];
    const zones = ['UTC', 'Asia/Tokyo', 'Bad/Zone', '<script>'];
    for (let i = 0; i < 500; i++) {
      const loc = pick(rng, locales);
      const val = i % 10 === 0 ? Number.NaN : i % 10 === 1 ? Number.POSITIVE_INFINITY : (rng() - 0.5) * 1e9;
      const cur = pick(rng, currencies);
      const numInvalid = !Number.isFinite(val) || !/^[A-Z]{3}$/.test(cur);
      if (numInvalid) {
        expect(() => formatNumber(val, loc, { style: 'currency', currency: cur })).toThrow(UxI18nError);
      } else {
        const s = formatNumber(val, loc, { style: 'currency', currency: cur });
        expect(s.length).toBeGreaterThan(0);
      }

      const ms = i % 10 === 0 ? 9e15 : i % 10 === 1 ? Number.NaN : Math.floor((rng() - 0.5) * 2e12);
      const tz = pick(rng, zones);
      const dateInvalid = !Number.isFinite(ms) || Math.abs(ms) > 8.64e15 || tz === 'Bad/Zone' || tz === '<script>';
      if (dateInvalid) {
        expect(() => formatDate(ms, loc, { timeZone: tz })).toThrow(UxI18nError);
      } else {
        const d = formatDate(ms, loc, { timeZone: tz });
        expect(d.length).toBeGreaterThan(0);
      }
    }
  });

  it('fuzzes ux/a11y (500 cases)', () => {
    const rng = mulberry32(SEED ^ 11);
    const hexChars = '0123456789abcdefABCDEF';
    const randHex = (): string => {
      const len = rng() < 0.5 ? 3 : 6;
      let h = '#';
      for (let k = 0; k < len; k++) h += hexChars[rngInt(rng, 0, hexChars.length - 1)];
      return h;
    };
    for (let i = 0; i < 500; i++) {
      const a = randHex();
      const b = randHex();
      expect(parseHexColor(a)).toBeDefined();
      const ratio = contrastRatio(a, b);
      expect(ratio).toBeGreaterThanOrEqual(1);
      expect(ratio).toBeLessThanOrEqual(21.000001);
      expect(Math.abs(ratio - contrastRatio(b, a))).toBeLessThan(1e-10);

      const label = randString(rng, 200);
      try {
        const name = buildAccessibleName({ label, context: randString(rng, 50) });
        expect(name.length).toBeLessThanOrEqual(160);
        expect(hasBadControl(name)).toBe(false);
      } catch (e) {
        expect(e).toBeInstanceOf(UxI18nError);
      }
      try {
        const live = buildLiveRegionMessage(label, rng() < 0.5 ? 'polite' : 'assertive', label);
        expect(live.ariaAtomic).toBe('true');
      } catch (e) {
        expect(e).toBeInstanceOf(UxI18nError);
      }

      const focus = validateFocusOrder([
        { id: pick(rng, PROTO_KEYS), tabIndex: rngInt(rng, -1, 2), hidden: rng() < 0.3, disabled: rng() < 0.3, rect: { x: rngInt(rng, 0, 500), y: rngInt(rng, 0, 500) } },
        { id: 'b', rect: { x: rngInt(rng, 0, 500), y: rngInt(rng, 0, 500) } },
      ]);
      expect(Array.isArray(focus)).toBe(true);

      const role = i % 3 === 0 ? `bad\u202e${randString(rng, 10)}` : pick(rng, ['button', 'dialog', 'unknown', ...PROTO_KEYS]);
      const aria = validateAriaLabels([{ id: 'n1', role, name: label, labelledBy: [pick(rng, PROTO_KEYS)] }]);
      for (const f of aria) expect(f.message).not.toContain('\u202e');
    }
  });

  it('fuzzes ux/glossary and ux/readability (1,000 cases)', () => {
    const rng = mulberry32(SEED ^ 12);
    for (let i = 0; i < 1000; i++) {
      const text = i % 2 === 0 ? randJoin(rng, 16, GLOSSARY_TOKENS) : randString(rng, 150);
      const segs = linkGlossaryTerms(EN_HELP, text, { firstOnly: rng() < 0.5 });
      expect(segs.map((s) => s.text).join('')).toBe(text);

      const hits = searchGlossary(EN_HELP, text.slice(0, 120));
      for (let j = 1; j < hits.length; j++) {
        expect((hits[j - 1]?.score ?? 0) >= (hits[j]?.score ?? 0)).toBe(true);
      }

      const topicId = i % 4 === 0 ? 'send-private' : text.slice(0, 30);
      const help = lookupHelp(EN_HELP, topicId);
      if (i % 4 === 0) {
        expect(help?.topic.id).toBe('send-private');
        expect(help?.terms.length).toBeGreaterThan(0);
      } else if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(topicId)) {
        expect(help).toBeUndefined();
      } else {
        expect(help === undefined || help.topic.id === topicId).toBe(true);
      }

      const level = estimateReadingLevel(text);
      expect(Number.isFinite(level.grade)).toBe(true);
      expect(level.grade).toBeGreaterThanOrEqual(0);
      expect(countSyllables(text.slice(0, 20))).toBeGreaterThanOrEqual(0);
    }
  });
});
