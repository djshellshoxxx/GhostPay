// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { FeeDisclosure, LIMITS, OBSERVERS, ObserverTable } from '../components/Disclosure';
import { RichText } from '../components/RichText';
import { fakeManifest } from '../test/fakeManifest';
import { makeServices, renderWith } from '../test/render';
import { About } from '../views/About';
import { SOURCE_CATALOG, type Catalog, type CatalogLayer, type MessageKey } from './catalog';
import { I18nProvider, SOURCE_TRANSLATOR } from './context';
import { Trans } from './Trans';
import { createTranslator, languageMismatchAttrs, type I18nIssue } from './translator';

const sourceText = (key: MessageKey): string => SOURCE_TRANSLATOR.t(key);

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const enLayer: CatalogLayer = { locale: 'en', messages: SOURCE_CATALOG.messages };

const arCatalog: Catalog = {
  _meta: { locale: 'ar', status: 'machine-drafted: needs native review' },
  messages: {
    'i18n.picker.current': 'اللغة الحالية: {#strong}{name}{/strong}.',
    'settings.title': 'الإعدادات',
    'about.title': 'حول GhostPay والخصوصية',
    'about.hides': 'ما يخفيه وما لا يخفيه',
    'about.learns': 'من يعرف ماذا',
    'about.fees': 'الرسوم والعقود',
    'about.verify.title': 'كيفية التحقق من هذا الإصدار',
    'disclosure.table.observer': 'المراقب',
    'disclosure.table.learns': 'ما يعرفه',
    'disclosure.table.not': 'ما لا يعرفه',
    // Unreviewed drafts for security keys must remain ignored in favor of English source.
    'about.intro': 'مسودة غير مراجعة',
    'about.noAudit': 'مسودة تدقيق غير مراجعة',
    'disclosure.fee.signed': 'مسودة رسوم غير مراجعة',
    'disclosure.fee.none': 'مسودة لا رسوم غير مراجعة',
    'disclosure.observer.1.who': 'مسودة مراقب غير مراجعة',
    'disclosure.observer.1.learns': 'مسودة تعلم غير مراجعة',
    'disclosure.observer.1.not': 'مسودة لا تعلم غير مراجعة',
    'disclosure.limit.1': 'مسودة حد غير مراجعة',
  },
};

const arLoader = (locale: string): Promise<Catalog | undefined> =>
  Promise.resolve(locale === 'ar' ? arCatalog : undefined);

describe('translator localeOf and languageMismatchAttrs', () => {
  it('resolves English for unreviewed security keys, active locale for translated neutral keys, and English on syntax fallback', () => {
    const arLayer: CatalogLayer = {
      locale: 'ar',
      messages: {
        'settings.title': 'الإعدادات',
        'about.title': '{broken',
        'about.noAudit': 'مسودة غير مراجعة',
        'disclosure.fee.signed': 'مسودة غير مراجعة',
      },
    };
    const issues: I18nIssue[] = [];
    const tr = createTranslator('ar', [arLayer, enLayer], { onIssue: (issue) => issues.push(issue) });

    // localeOf must not emit or alter onIssue diagnostics.
    expect(tr.localeOf('settings.title')).toBe('ar');
    expect(tr.localeOf('about.title')).toBe('en');
    expect(tr.localeOf('about.hides')).toBe('en');
    expect(tr.localeOf('about.noAudit')).toBe('en');
    expect(tr.localeOf('disclosure.fee.signed')).toBe('en');
    expect(tr.localeOf('future.missingKey' as MessageKey)).toBe('en');
    expect(issues).toEqual([]);

    // Subsequent t()/parts() diagnostics remain identical.
    expect(tr.t('about.title')).toBe(SOURCE_CATALOG.messages['about.title']);
    expect(tr.t('about.noAudit')).toBe(SOURCE_CATALOG.messages['about.noAudit']);
    expect(issues.map((i) => `${i.kind}:${i.key}`)).toEqual([
      'syntax:about.title',
      'fallback:about.title',
      'fallback:about.noAudit',
    ]);
  });

  it('normalizes pseudo-locales to en and returns mismatch attributes only when languages differ', () => {
    const pseudo = createTranslator('en-XB', [
      { locale: 'en-XB', messages: { 'settings.title': 'PSEUDO', 'about.noAudit': 'PSEUDO AUDIT' } },
      enLayer,
    ]);
    expect(pseudo.localeOf('settings.title')).toBe('en');
    expect(pseudo.localeOf('about.noAudit')).toBe('en');

    expect(languageMismatchAttrs('en', 'en')).toBeUndefined();
    expect(languageMismatchAttrs('ar', 'ar')).toBeUndefined();
    expect(languageMismatchAttrs('pt-br', 'pt-BR')).toBeUndefined();
    expect(languageMismatchAttrs('en-XA', 'en')).toBeUndefined();
    expect(languageMismatchAttrs('en-XB', 'en')).toBeUndefined();
    expect(languageMismatchAttrs('en', 'en-XA')).toBeUndefined();

    expect(languageMismatchAttrs('ar', 'en')).toEqual({ lang: 'en', dir: 'ltr' });
    expect(languageMismatchAttrs('es', 'en')).toEqual({ lang: 'en', dir: 'ltr' });
    expect(languageMismatchAttrs('ja', 'en')).toEqual({ lang: 'en', dir: 'ltr' });
    expect(languageMismatchAttrs('en', 'ar')).toEqual({ lang: 'ar', dir: 'rtl' });
  });
});

describe('<Trans> and <RichText> WCAG 3.1.2 fallback language wrapping', () => {
  it.each([
    ['Trans', (id: MessageKey) => <Trans id={id} values={{ pct: '0.25', name: 'GhostPay' }} tags={{ strong: (c) => <strong>{c}</strong> }} />],
    ['RichText', (id: MessageKey) => <RichText id={id} values={{ pct: '0.25', name: 'GhostPay' }} tags={{ strong: (c) => <strong>{c}</strong> }} />],
  ])('%s wraps fallback English text in <span lang="en" dir="ltr"> under Arabic and emits no wrapper when matched', async (_name, renderNode) => {
    const brokenAr: Catalog = {
      _meta: { locale: 'ar', status: 'machine-drafted: needs native review' },
      messages: {
        ...arCatalog.messages,
        'about.hides': '{unterminated',
      },
    };
    const loader = (locale: string): Promise<Catalog | undefined> =>
      Promise.resolve(locale === 'ar' ? brokenAr : undefined);

    const { container, unmount } = render(
      <I18nProvider initialPreference="ar" loader={loader} target={null}>
        <div data-testid="translated">{renderNode('i18n.picker.current')}</div>
        <div data-testid="security">{renderNode('disclosure.fee.loading')}</div>
        <div data-testid="syntax-fallback">{renderNode('about.hides')}</div>
      </I18nProvider>,
    );

    await screen.findByText(/اللغة الحالية:/);

    const translated = screen.getByTestId('translated');
    expect(translated.querySelector('span[lang]')).toBeNull();
    expect(translated.querySelector('[lang]')).toBeNull();

    const securitySpan = screen.getByTestId('security').querySelector('span');
    expect(securitySpan?.getAttribute('lang')).toBe('en');
    expect(securitySpan?.getAttribute('dir')).toBe('ltr');
    expect(securitySpan?.textContent).toContain('GhostPay charges 0.25 %');

    const fallbackSpan = screen.getByTestId('syntax-fallback').querySelector('span');
    expect(fallbackSpan?.getAttribute('lang')).toBe('en');
    expect(fallbackSpan?.getAttribute('dir')).toBe('ltr');
    expect(fallbackSpan?.textContent).toBe(SOURCE_CATALOG.messages['about.hides']);

    expect(container.querySelectorAll('span[lang="en"][dir="ltr"]')).toHaveLength(2);
    unmount();

    // Under English, neither translated neutral keys nor security keys emit wrapper spans.
    const enView = render(
      <I18nProvider initialPreference="en" target={null}>
        <div data-testid="en-neutral">{renderNode('i18n.picker.current')}</div>
        <div data-testid="en-security">{renderNode('disclosure.fee.loading')}</div>
      </I18nProvider>,
    );
    expect(enView.container.querySelector('span')).toBeNull();
    expect(enView.container.querySelector('[lang]')).toBeNull();
  });
});

describe('ObserverTable, FeeDisclosure, and About fallback language attributes', () => {
  it('sets lang="en" dir="ltr" on ObserverTable fallback body cells under Arabic and omits them under English', async () => {
    const arView = render(
      <I18nProvider initialPreference="ar" loader={arLoader} target={null}>
        <ObserverTable />
      </I18nProvider>,
    );

    const colHeader = await screen.findByRole('columnheader', { name: 'المراقب' });
    expect(colHeader.getAttribute('lang')).toBeNull();
    expect(colHeader.getAttribute('dir')).toBeNull();

    const table = arView.container.querySelector('table');
    const caption = table?.querySelector('caption');
    expect(caption?.getAttribute('lang')).toBeNull();
    expect(caption?.getAttribute('dir')).toBeNull();

    const bodyRows = Array.from(arView.container.querySelectorAll('tbody tr'));
    expect(bodyRows).toHaveLength(OBSERVERS.length);
    for (const row of bodyRows) {
      const cells = Array.from(row.querySelectorAll('th, td'));
      expect(cells).toHaveLength(3);
      for (const cell of cells) {
        expect(cell.getAttribute('lang')).toBe('en');
        expect(cell.getAttribute('dir')).toBe('ltr');
      }
    }
    arView.unmount();

    const enView = render(
      <I18nProvider initialPreference="en" target={null}>
        <ObserverTable />
      </I18nProvider>,
    );
    expect(enView.container.querySelector('[lang]')).toBeNull();
    expect(enView.container.querySelector('[dir]')).toBeNull();
  });

  it('sets lang="en" dir="ltr" on FeeDisclosure fallback copy under Arabic and omits fallback wrapper under English', async () => {
    const manifest = { status: 'loaded', manifest: fakeManifest(84532), trust: 'signed' } as const;
    const arView = render(
      <I18nProvider initialPreference="ar" loader={arLoader} target={null}>
        <div data-testid="probe">{/* Wait target for Arabic catalog load */}<Trans id="settings.title" /></div>
        <FeeDisclosure manifest={manifest} chainName="Base Sepolia" />
        <FeeDisclosure manifest={{ status: 'absent' }} chainName="Base Sepolia" />
      </I18nProvider>,
    );

    await screen.findByText('الإعدادات');
    const disclosures = Array.from(arView.container.querySelectorAll('p.fee-disclosure'));
    expect(disclosures).toHaveLength(2);
    for (const p of disclosures) {
      const span = p.querySelector(':scope > span');
      expect(span?.getAttribute('lang')).toBe('en');
      expect(span?.getAttribute('dir')).toBe('ltr');
    }
    arView.unmount();

    const enView = render(
      <I18nProvider initialPreference="en" target={null}>
        <FeeDisclosure manifest={manifest} chainName="Base Sepolia" />
        <FeeDisclosure manifest={{ status: 'absent' }} chainName="Base Sepolia" />
      </I18nProvider>,
    );
    expect(enView.container.querySelector('[lang]')).toBeNull();
    expect(enView.container.querySelector('p.fee-disclosure > span')).toBeNull();
  });

  it('sets lang="en" dir="ltr" on About fallback security content under Arabic and omits lang/dir under English', async () => {
    const arView = renderWith(
      <I18nProvider initialPreference="ar" loader={arLoader} target={null}>
        <About />
      </I18nProvider>,
      makeServices(),
    );

    const heading = await screen.findByRole('heading', { level: 2, name: 'حول GhostPay والخصوصية' });
    expect(heading.getAttribute('lang')).toBeNull();
    expect(heading.getAttribute('dir')).toBeNull();

    const intro = screen.getByText(sourceText('about.intro'));
    expect(intro.getAttribute('lang')).toBe('en');
    expect(intro.getAttribute('dir')).toBe('ltr');

    const hidesHeading = screen.getByRole('heading', { level: 3, name: 'ما يخفيه وما لا يخفيه' });
    expect(hidesHeading.getAttribute('lang')).toBeNull();
    const limitsList = hidesHeading.nextElementSibling;
    expect(limitsList?.tagName).toBe('UL');
    if (!(limitsList instanceof HTMLElement)) throw new Error('expected limits list element');
    const limitItems = within(limitsList).getAllByRole('listitem');
    expect(limitItems).toHaveLength(LIMITS.length);
    for (const item of limitItems) {
      expect(item.getAttribute('lang')).toBe('en');
      expect(item.getAttribute('dir')).toBe('ltr');
    }

    const noAudit = screen.getByText(sourceText('about.noAudit'));
    expect(noAudit.tagName).toBe('P');
    expect(noAudit.getAttribute('lang')).toBe('en');
    expect(noAudit.getAttribute('dir')).toBe('ltr');

    const feeNote = screen.getByText(sourceText('about.feeNote'));
    expect(feeNote.getAttribute('lang')).toBe('en');
    expect(feeNote.getAttribute('dir')).toBe('ltr');

    const verifyStep1 = screen.getByText(sourceText('about.verify.step1'));
    expect(verifyStep1.tagName).toBe('LI');
    expect(verifyStep1.getAttribute('lang')).toBe('en');
    expect(verifyStep1.getAttribute('dir')).toBe('ltr');

    const tableCells = Array.from(arView.container.querySelectorAll('tbody th, tbody td'));
    expect(tableCells).toHaveLength(OBSERVERS.length * 3);
    for (const cell of tableCells) {
      expect(cell.getAttribute('lang')).toBe('en');
      expect(cell.getAttribute('dir')).toBe('ltr');
    }

    arView.unmount();

    const enView = renderWith(
      <I18nProvider initialPreference="en" target={null}>
        <About />
      </I18nProvider>,
      makeServices(),
    );
    expect(enView.container.querySelector('[lang]')).toBeNull();
    expect(enView.container.querySelector('[dir]')).toBeNull();
  });
});
