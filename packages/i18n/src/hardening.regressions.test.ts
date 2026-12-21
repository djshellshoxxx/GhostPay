import { describe, expect, it, vi } from 'vitest';
import { checkCatalogs } from './completeness.js';
import { formatMessage, formatNodes, pluralCategoriesFor } from './format.js';
import { createI18n, MissingKeyTracker } from './i18n.js';
import { negotiateLocale, parseAcceptLanguage } from './negotiate.js';
import { parseMessage } from './parse.js';
import {
  buildAccessibleName,
  buildLiveRegionMessage,
  parseHexColor,
  validateAriaLabels,
  validateFocusOrder,
} from './ux/a11y.js';
import { checkCatalogCompleteness, checkCatalogSet, createTranslator } from './ux/catalog.js';
import { EN_HELP } from './ux/content/glossary-en.js';
import { I18nError as UxI18nError } from './ux/errors.js';
import { formatDate, formatNumber } from './ux/format.js';
import { linkGlossaryTerms, validateRegistry, type HelpRegistry } from './ux/glossary.js';
import { defaultIntl, type IntlLike } from './ux/intl.js';
import { parseAcceptLanguage as uxParseAcceptLanguage } from './ux/locale.js';
import {
  formatMessage as uxFormatMessage,
  parseMessage as uxParseMessage,
  renderMessage,
  sanitizeValue,
} from './ux/message.js';
import { countSyllables, estimateReadingLevel } from './ux/readability.js';

describe('completeness.ts hardening regressions', () => {
  it('HTML_LIKE check is linear on long space runs after < (no ReDoS)', () => {
    const hostile = `<${' '.repeat(40_000)}?`;
    const t0 = performance.now();
    const report = checkCatalogs({ en: { a: hostile } }, 'en');
    expect(performance.now() - t0).toBeLessThan(200);
    expect(report.locales[0]?.htmlLike).toEqual([]);
  });

  it('does not mask undefined or crash on Symbol / throwing toString catalog values', () => {
    const throwingObj = {
      toString(): string {
        throw new Error('boom');
      },
    };
    const r = checkCatalogs(
      {
        en: {
          a: 'ok',
          u: undefined as unknown as string,
          s: Symbol('x') as unknown as string,
          o: throwingObj as unknown as string,
        },
      },
      'en',
    );
    expect(r.ok).toBe(false);
    expect(r.locales[0]?.syntaxErrors).toEqual([
      { key: 'o', code: 'syntax' },
      { key: 's', code: 'syntax' },
      { key: 'u', code: 'syntax' },
    ]);
  });

  it('snapshots base catalog values once (prevents getter TOCTOU)', () => {
    let reads = 0;
    const base = {};
    Object.defineProperty(base, 'k', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 'Hello {x}' : 'Hello';
      },
    });
    const r = checkCatalogs({ en: base, es: { k: 'Hola {x}' } }, 'en');
    expect(reads).toBe(1);
    expect(r.ok).toBe(true);
    expect(r.locales.every((l) => l.placeholderMismatches.length === 0)).toBe(true);
  });

  it('rejects null, primitive, and array catalogs with I18nError(bad_catalog)', () => {
    expect(() => checkCatalogs(null as unknown as Record<string, Record<string, string>>, 'en')).toThrowError(
      expect.objectContaining({ code: 'bad_catalog' }),
    );
    expect(() => checkCatalogs({ en: null as unknown as Record<string, string> }, 'en')).toThrowError(
      expect.objectContaining({ code: 'bad_catalog' }),
    );
    expect(() => checkCatalogs({ en: ['a'] as unknown as Record<string, string> }, 'en')).toThrowError(
      expect.objectContaining({ code: 'bad_catalog' }),
    );
  });
});

describe('negotiate.ts hardening regressions', () => {
  it('parseAcceptLanguage deduplicates canonical locales keeping highest q in stable order', () => {
    expect(parseAcceptLanguage('en;q=0.5, EN;q=0.9')).toEqual(['en']);
    expect(parseAcceptLanguage('de, en, DE')).toEqual(['de', 'en']);
    expect(parseAcceptLanguage('pt-br;q=0.8, pt-BR;q=0.8, fr;q=0.9')).toEqual(['fr', 'pt-BR']);
  });

  it('negotiateLocale rejects sparse holes in supported consistently regardless of requested tag', () => {
    const sparse: string[] = [];
    sparse[1] = 'en';
    expect(() => negotiateLocale(['en'], sparse, 'en')).toThrowError(
      expect.objectContaining({ code: 'bad_locale' }),
    );
  });
});

describe('parse.ts hardening regressions', () => {
  it('counts empty plural branches toward MAX_NODES', () => {
    const branches = Array.from({ length: 505 }, (_, i) => `=${String(i)}{}`).join('');
    const msg = `{n,plural,${branches}other{}}`;
    expect(msg.length).toBeLessThanOrEqual(4000);
    expect(() => parseMessage(msg)).toThrowError(expect.objectContaining({ code: 'too_complex' }));
  });
});

describe('format.ts hardening regressions', () => {
  it('does not match positive exact plural selectors for negative numbers or bigints', () => {
    const msg = '{n, plural, =1{exact one} other{# items}}';
    expect(formatMessage(msg, 'en', { n: -1 })).toBe('-1 items');
    expect(formatMessage(msg, 'en', { n: -1n })).toBe('-1 items');
    expect(formatMessage(msg, 'en', { n: 1 })).toBe('exact one');
    expect(formatMessage(msg, 'en', { n: 1n })).toBe('exact one');
  });

  it('snapshots getter args once per format call (prevents TOCTOU)', () => {
    let reads = 0;
    const args: Record<string, string> = {};
    Object.defineProperty(args, 'a', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 'safe' : 'mutated';
      },
    });
    expect(formatMessage('{a} {a}', 'en', args)).toBe('safe safe');
    expect(reads).toBe(1);
  });

  it('rejects null args with I18nError(bad_argument) instead of raw TypeError', () => {
    expect(() => formatMessage('{a}', 'en', null as unknown as Record<string, string>)).toThrowError(
      expect.objectContaining({ name: 'I18nError', code: 'bad_argument' }),
    );
  });

  it('rejects oversized string args before regex strip / HTML escaping and handles non-string locale safely', () => {
    const spy = vi.spyOn(Intl, 'PluralRules');
    try {
      expect(() => formatMessage('{a}', 'en', { a: 'x'.repeat(200_000) }, { escape: 'html' })).toThrowError(
        expect.objectContaining({ code: 'output_too_long' }),
      );
      expect(pluralCategoriesFor(null as unknown as string)).toEqual(['one', 'other']);
      expect(spy).not.toHaveBeenCalledWith(null);
    } finally {
      spy.mockRestore();
    }
  });

  it('bounds manual AST recursion depth in formatNodes', () => {
    let node: { t: 'plural'; name: string; exact: Map<number, never[]>; cats: Map<'other', unknown[]> } = {
      t: 'plural',
      name: 'n',
      exact: new Map(),
      cats: new Map([['other', []]]),
    };
    for (let i = 0; i < 10; i++) {
      node = { t: 'plural', name: 'n', exact: new Map(), cats: new Map([['other', [node]]]) };
    }
    expect(() => formatNodes([node as never], 'en', { n: 1 })).toThrowError(
      expect.objectContaining({ code: 'too_deep' }),
    );
  });

  it('bounds ruleCache size when called with many distinct valid locales', () => {
    const spy = vi.spyOn(Intl, 'PluralRules');
    try {
      for (let i = 0; i < 160; i++) {
        pluralCategoriesFor(`en-x-a${String(i)}`);
      }
      spy.mockClear();
      // The earliest entry (en-x-a0) must have been evicted once cache exceeded its cap (128).
      pluralCategoriesFor('en-x-a0');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('i18n.ts hardening regressions', () => {
  it('throws I18nError(bad_key) for non-string keys in t()', () => {
    const i18n = createI18n({ catalogs: { en: { a: 'A' } }, defaultLocale: 'en' });
    expect(() => i18n.t('en', null as unknown as string)).toThrowError(
      expect.objectContaining({ name: 'I18nError', code: 'bad_key' }),
    );
    expect(() => i18n.t('en', 42 as unknown as string)).toThrowError(
      expect.objectContaining({ name: 'I18nError', code: 'bad_key' }),
    );
  });

  it('freezes exposed locales and isolates internal negotiate list from mutation', () => {
    const i18n = createI18n({ catalogs: { en: { a: 'A' }, es: { a: 'Á' } }, defaultLocale: 'en' });
    expect(Object.isFrozen(i18n.locales)).toBe(true);
    expect(() => {
      (i18n.locales as string[]).length = 0;
    }).toThrow();
    expect(i18n.negotiate(['es']).locale).toBe('es');
  });

  it('rejects null/array catalogs with I18nError(bad_catalog) and snapshots opts.format', () => {
    expect(() =>
      createI18n({ catalogs: null as unknown as Record<string, Record<string, string>>, defaultLocale: 'en' }),
    ).toThrowError(expect.objectContaining({ code: 'bad_catalog' }));
    expect(() =>
      createI18n({ catalogs: { en: null as unknown as Record<string, string> }, defaultLocale: 'en' }),
    ).toThrowError(expect.objectContaining({ code: 'bad_catalog' }));
    expect(() =>
      createI18n({ catalogs: { en: ['a'] as unknown as Record<string, string> }, defaultLocale: 'en' }),
    ).toThrowError(expect.objectContaining({ code: 'bad_catalog' }));

    const fmt: { escape: 'none' | 'html' } = { escape: 'html' };
    const i18n = createI18n({ catalogs: { en: { a: '{x}' } }, defaultLocale: 'en', format: fmt });
    fmt.escape = 'none';
    expect(i18n.t('en', 'a', { x: '<b>' })).toBe('&#60;b&#62;');
  });

  it('MissingKeyTracker enforces bounds for NaN/negative limits and avoids delimiter collisions', () => {
    const nanTracker = new MissingKeyTracker(Number.NaN);
    nanTracker.record({ kind: 'missing', locale: 'en', key: 'a' });
    expect(nanTracker.size).toBe(0);

    const tracker = new MissingKeyTracker(10);
    tracker.record({ kind: 'missing-arg', locale: 'en', key: 'a|b', detail: 'c' });
    tracker.record({ kind: 'missing-arg', locale: 'en', key: 'a', detail: 'b|c' });
    expect(tracker.size).toBe(2);
  });
});

describe('ux/locale.ts hardening regressions', () => {
  it('rejects duplicate q parameters (including revival and invalid-then-valid)', () => {
    expect(uxParseAcceptLanguage('en;q=0;q=1, fr;q=0.5')).toEqual(['fr']);
    expect(uxParseAcceptLanguage('en;q=1;q=0, fr;q=0.5')).toEqual(['fr']);
    expect(uxParseAcceptLanguage('en;q=abc;q=1, fr;q=0.5')).toEqual(['fr']);
    expect(uxParseAcceptLanguage('en;q=0.9;q=0.8, de, fr;q=0.5')).toEqual(['de', 'fr']);
  });

  it('handles q parameter name case-insensitively', () => {
    expect(uxParseAcceptLanguage('en;Q=0, fr;q=0.5')).toEqual(['fr']);
    expect(uxParseAcceptLanguage('en;Q=abc, fr;q=0.5')).toEqual(['fr']);
    expect(uxParseAcceptLanguage('en;q=0.2, fr;Q=0.9')).toEqual(['fr', 'en']);
  });
});

describe('ux/message.ts hardening regressions', () => {
  it('does not split a surrogate pair at MAX_VALUE and strips Arabic Letter Mark U+061C', () => {
    const s = sanitizeValue(`${'a'.repeat(999)}😀xyz`);
    expect(s).toBe('a'.repeat(999));
    expect(sanitizeValue('ab\u061ccd')).toBe('abcd');
  });

  it('preserves exact plural categories for huge bigints without Number overflow/precision loss', () => {
    const msg = '{n, plural, one {ONE} many {MANY} other {OTHER}}';
    expect(uxFormatMessage(msg, { n: 10n ** 30n + 1n }, { locale: 'ru' })).toBe('ONE');
    expect(uxFormatMessage(msg, { n: 10n ** 400n }, { locale: 'ru' })).toBe('MANY');
  });

  it('rejects duplicate exact selectors with leading zeros and matches =01 for 1', () => {
    expect(() => uxParseMessage('{n, plural, =0 {a} =00 {b} other {c}}')).toThrow(UxI18nError);
    expect(uxFormatMessage('{n, plural, =01 {one} other {other}}', { n: 1 }, { locale: 'en' })).toBe('one');
    expect(uxFormatMessage('{n, plural, =1 {one} other {other}}', { n: -1 }, { locale: 'en' })).toBe('other');
  });

  it('snapshots params getters once and rejects null params with UxI18nError(bad-param)', () => {
    let reads = 0;
    const params: Record<string, string> = {};
    Object.defineProperty(params, 'a', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 'first' : 'second';
      },
    });
    expect(renderMessage(uxParseMessage('{a} {a}'), params, { locale: 'en' })).toBe('first first');
    expect(reads).toBe(1);
    expect(() => renderMessage(uxParseMessage('{a}'), null as unknown as Record<string, string>, { locale: 'en' })).toThrowError(
      expect.objectContaining({ code: 'bad-param' }),
    );
  });
  it('normalizes -0 to 0 in argument and plural # formatting', () => {
    expect(uxFormatMessage('{n}', { n: -0 }, { locale: 'en' })).toBe('0');
    expect(uxFormatMessage('{n, plural, =0 {# items} other {# items}}', { n: -0 }, { locale: 'en' })).toBe('0 items');
    expect(uxFormatMessage('{n, plural, other {#}}', { n: -0 }, { locale: 'en' })).toBe('0');
  });
});

describe('ux/catalog.ts hardening regressions', () => {
  it('never coerces or crashes on non-string keys or null catalogs in createTranslator', () => {
    const t = createTranslator({ locale: 'en', catalogs: { en: { null: 'bad', undefined: 'bad' } } });
    expect(t.has(null as unknown as string)).toBe(false);
    expect(t.has(undefined as unknown as string)).toBe(false);
    expect(t.has(Symbol('k') as unknown as string)).toBe(false);
    expect(t.t(123 as unknown as string)).toBe('');

    const nullCat = createTranslator({ locale: 'en', catalogs: { en: null as unknown as Record<string, string> } });
    expect(nullCat.has('a.x')).toBe(false);
    expect(nullCat.t('a.x')).toBe('a.x');

    const nullSet = createTranslator({ locale: 'en', catalogs: null as unknown as Record<string, Record<string, string>> });
    expect(nullSet.has('a.x')).toBe(false);
    expect(nullSet.t('a.x')).toBe('a.x');
  });

  it('catches throwing getters and revoked Proxy catalogs in both t() and has(), reading descriptors once', () => {
    let getterCalls = 0;
    const throwingCat: Record<string, string> = {};
    Object.defineProperty(throwingCat, 'a.boom', {
      enumerable: true,
      get(): string {
        getterCalls += 1;
        throw new Error('getter exploded');
      },
    });
    const issues: { kind: string; key: string; code?: string }[] = [];
    const tThrow = createTranslator({
      locale: 'en',
      catalogs: { en: throwingCat },
      onIssue: (i) => issues.push(i),
    });
    expect(tThrow.t('a.boom')).toBe('a.boom');
    expect(getterCalls).toBe(1);
    expect(issues).toEqual([{ kind: 'format-error', key: 'a.boom', locale: 'en', code: 'unknown' }]);
    expect(tThrow.has('a.boom')).toBe(false);
    expect(getterCalls).toBe(2);

    const revCat = Proxy.revocable<Record<string, string>>({ 'a.x': 'Hi' }, {});
    revCat.revoke();
    const revIssues: { kind: string; key: string; code?: string }[] = [];
    const tRevCat = createTranslator({
      locale: 'en',
      catalogs: { en: revCat.proxy },
      onIssue: (i) => revIssues.push(i),
    });
    expect(tRevCat.has('a.x')).toBe(false);
    expect(tRevCat.t('a.x')).toBe('a.x');
    expect(revIssues).toEqual([{ kind: 'format-error', key: 'a.x', locale: 'en', code: 'unknown' }]);

    const revSet = Proxy.revocable<Record<string, Record<string, string>>>({ en: { 'a.x': 'Hi' } }, {});
    revSet.revoke();
    const tRevSet = createTranslator({ locale: 'en', catalogs: revSet.proxy });
    expect(tRevSet.has('a.x')).toBe(false);
    expect(tRevSet.t('a.x')).toBe('a.x');

    const writeOnly: Record<string, string> = {};
    Object.defineProperty(writeOnly, 'a.wo', {
      enumerable: true,
      configurable: true,
      set() {
        /* write-only */
      },
    });
    const origGetOwnPropDesc = Object.getOwnPropertyDescriptor;
    let pollutedCalled = false;
    Object.defineProperty(Object.prototype, 'get', {
      configurable: true,
      value() {
        pollutedCalled = true;
        return 'POLLUTED';
      },
    });
    Object.getOwnPropertyDescriptor = ((o: unknown, k: PropertyKey): PropertyDescriptor | undefined => {
      if (o === writeOnly && k === 'a.wo') {
        return { enumerable: true, configurable: true, set() {} };
      }
      return origGetOwnPropDesc(o, k);
    }) as typeof Object.getOwnPropertyDescriptor;
    let hasRes: boolean;
    let tRes: string;
    try {
      const tWo = createTranslator({ locale: 'en', catalogs: { en: writeOnly } });
      hasRes = tWo.has('a.wo');
      tRes = tWo.t('a.wo');
    } finally {
      Object.getOwnPropertyDescriptor = origGetOwnPropDesc;
      delete (Object.prototype as Record<string, unknown>).get;
    }
    expect(hasRes).toBe(false);
    expect(tRes).toBe('a.wo');
    expect(pollutedCalled).toBe(false);
  });

  it('checkCatalogCompleteness and checkCatalogSet reject non-objects and prevent getter TOCTOU', () => {
    expect(() => checkCatalogCompleteness(null as never, {})).toThrow(UxI18nError);
    expect(() => checkCatalogCompleteness({}, null as never)).toThrow(UxI18nError);
    expect(() => checkCatalogSet(null as never, 'en')).toThrow(UxI18nError);
    expect(() => checkCatalogSet({ en: {}, fr: null as never }, 'en')).toThrow(UxI18nError);

    let reads = 0;
    const base = {};
    Object.defineProperty(base, 'a.x', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 'Hi {n}' : 'Hi {m}';
      },
    });
    const reports = checkCatalogSet({ en: base, fr: { 'a.x': 'Bonjour {n}' }, de: { 'a.x': 'Hallo {n}' } }, 'en');
    expect(reads).toBe(1);
    expect(reports.every((r) => r.ok)).toBe(true);
  });
});

describe('ux/format.ts hardening regressions', () => {
  it('snapshots format spec properties once (prevents getter TOCTOU) and rejects null spec', () => {
    let reads = 0;
    const spec: { style: 'currency'; currency: string } = {
      style: 'currency',
      get currency(): string {
        reads += 1;
        return reads === 1 ? 'USD' : 'INVALID';
      },
    };
    expect(formatNumber(12.5, 'en', spec)).toBe('$12.50');
    expect(reads).toBe(1);

    expect(() => formatNumber(1, 'en', null as never)).toThrow(UxI18nError);
    expect(() => formatDate(0, 'en', null as never)).toThrow(UxI18nError);

    const spyIntl: IntlLike = {
      ...defaultIntl,
      NumberFormat: new Proxy(Intl.NumberFormat, {
        construct(target, [l, o]: [string | string[] | undefined, Intl.NumberFormatOptions | undefined]) {
          expect(o?.currency).toBeUndefined();
          return new target(l, o);
        },
      }),
    };
    expect(formatNumber(5, 'en', { style: 'decimal', currency: 'NOTVALID' }, spyIntl)).toBe('5');
  });
});

describe('ux/a11y.ts hardening regressions', () => {
  it('reads label once in buildAccessibleName and guards non-strings', () => {
    let reads = 0;
    const input = {
      context: 'Wallet',
      get label(): string {
        reads += 1;
        return reads === 1 ? '' : 'Send';
      },
    };
    expect(() => buildAccessibleName(input)).toThrow(UxI18nError);
    expect(reads).toBe(1);
    expect(() => buildAccessibleName({ label: null as unknown as string })).toThrow(UxI18nError);
    expect(() => buildLiveRegionMessage(null as unknown as string)).toThrow(UxI18nError);
    expect(parseHexColor(Symbol('c') as unknown as string)).toBeUndefined();
    expect(parseHexColor(123 as unknown as string)).toBeUndefined();
  });

  it('snapshots items once in validateFocusOrder and validateAriaLabels, and sanitizes role text', () => {
    let hiddenReads = 0;
    const focusItem = {
      id: 'a',
      rect: { x: 200, y: 0 },
      get hidden(): boolean {
        hiddenReads += 1;
        return hiddenReads === 1 ? false : true;
      },
    };
    const focusFindings = validateFocusOrder([focusItem, { id: 'b', rect: { x: 10, y: 0 } }]);
    expect(hiddenReads).toBe(1);
    expect(focusFindings.some((f) => f.code === 'visual-order-mismatch')).toBe(true);

    let nameReads = 0;
    const ariaNode = {
      id: 'b',
      role: 'button',
      get name(): string {
        nameReads += 1;
        return nameReads === 1 ? 'Send' : '';
      },
    };
    const ariaFindings = validateAriaLabels([ariaNode]);
    expect(nameReads).toBe(1);
    expect(ariaFindings.some((f) => f.code === 'missing-name')).toBe(false);

    const roleFindings = validateAriaLabels([{ id: 'r', role: 'bad\u202erole' }]);
    expect(roleFindings[0]?.message).not.toContain('\u202e');
  });
});

describe('ux/glossary.ts and ux/readability.ts hardening regressions', () => {
  it('maps lowercased indices back to original text when toLowerCase expands length (Turkish İ)', () => {
    const segs = linkGlossaryTerms(EN_HELP, 'İ privacy');
    expect(segs).toEqual([
      { type: 'text', text: 'İ ' },
      { type: 'term', text: 'privacy', termId: 'privacy' },
    ]);
    expect(linkGlossaryTerms(EN_HELP, null as unknown as string)).toEqual([]);
  });

  it('preserves Greek final-sigma (ς) context when Turkish İ is present in text', () => {
    const greekReg: HelpRegistry = {
      terms: [
        { id: 'os', term: 'ος', aliases: [], short: 's', plain: 'p', topics: [], related: [] },
        { id: 'oss', term: 'οσς', aliases: [], short: 's', plain: 'p', topics: [], related: [] },
        { id: 'osa', term: 'οσ.α', aliases: [], short: 's', plain: 'p', topics: [], related: [] },
      ],
      topics: [],
    };
    expect(linkGlossaryTerms(greekReg, 'ΟΣ İ')).toEqual([
      { type: 'term', text: 'ΟΣ', termId: 'os' },
      { type: 'text', text: ' İ' },
    ]);
    expect(linkGlossaryTerms(greekReg, 'ΟΣΣ İ')).toEqual([
      { type: 'term', text: 'ΟΣΣ', termId: 'oss' },
      { type: 'text', text: ' İ' },
    ]);
    expect(linkGlossaryTerms(greekReg, 'ΟΣ! İ')).toEqual([
      { type: 'term', text: 'ΟΣ', termId: 'os' },
      { type: 'text', text: '! İ' },
    ]);
    expect(linkGlossaryTerms(greekReg, 'ΟΣ. İ')).toEqual([
      { type: 'term', text: 'ΟΣ', termId: 'os' },
      { type: 'text', text: '. İ' },
    ]);
    expect(linkGlossaryTerms(greekReg, 'ΟΣ.Α İ')).toEqual([
      { type: 'term', text: 'ΟΣ.Α', termId: 'osa' },
      { type: 'text', text: ' İ' },
    ]);
  });

  it('validateRegistry reads plain once per term (prevents getter TOCTOU)', () => {
    let reads = 0;
    const term = {
      id: 'test-term',
      term: 'Test',
      aliases: [],
      short: 'Short.',
      topics: [],
      related: [],
      get plain(): string {
        reads += 1;
        return reads === 1
          ? 'Cryptographic unlinkability necessitates indistinguishable ephemeral derivations notwithstanding observational heterogeneity.'
          : 'Easy words.';
      },
    };
    const reg: HelpRegistry = { terms: [term], topics: [] };
    const issues = validateRegistry(reg, 9);
    expect(reads).toBe(1);
    expect(issues.some((i) => i.code === 'plain-too-hard')).toBe(true);
  });

  it('readability handles non-string input safely', () => {
    expect(countSyllables(null as unknown as string)).toBe(0);
    expect(estimateReadingLevel(null as unknown as string)).toEqual({
      words: 0,
      sentences: 1,
      grade: 0,
      band: 'plain',
    });
  });
});
