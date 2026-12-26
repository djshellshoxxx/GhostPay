// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Catalog, MessageKey } from './catalog';
import { FallbackSpan, I18nProvider, useI18n } from './context';

// `settings.title` is a neutral UI key; `privacyUx.modeHint` is a security key that falls back to English
// whenever the active locale is not in REVIEWED_LOCALES.
const NEUTRAL_KEY: MessageKey = 'settings.title';
const SECURITY_KEY: MessageKey = 'privacyUx.modeHint';
const MISSING_IN_AR_KEY: MessageKey = 'home.title';

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

function FallbackProbe(): React.ReactNode {
  const { t, isEnglishFallback, fallbackLangProps } = useI18n();
  const secProps = fallbackLangProps(SECURITY_KEY);
  const neutralProps = fallbackLangProps(NEUTRAL_KEY);
  return (
    <div>
      <p data-testid="t-returns-string">{typeof t(SECURITY_KEY)}</p>
      <p data-testid="neutral-flag">{String(isEnglishFallback(NEUTRAL_KEY))}</p>
      <p data-testid="security-flag">{String(isEnglishFallback(SECURITY_KEY))}</p>
      <p data-testid="missing-flag">{String(isEnglishFallback(MISSING_IN_AR_KEY))}</p>
      <span data-testid="neutral-spread" {...neutralProps}>
        {t(NEUTRAL_KEY)}
      </span>
      <span data-testid="security-spread" {...secProps}>
        {t(SECURITY_KEY)}
      </span>
      <div data-testid="span-neutral">
        <FallbackSpan id={NEUTRAL_KEY} />
      </div>
      <div data-testid="span-security">
        <FallbackSpan id={SECURITY_KEY} />
      </div>
      <div data-testid="span-missing">
        <FallbackSpan id={MISSING_IN_AR_KEY} />
      </div>
    </div>
  );
}

describe('A1 Arabic and non-English fallback language tagging', () => {
  it('tags English security and missing-key fallbacks with lang="en" dir="ltr" in Arabic while leaving translated Arabic unmarked', async () => {
    const ar: Catalog = {
      _meta: { locale: 'ar', status: 'test' },
      messages: {
        [NEUTRAL_KEY]: 'الإعدادات',
        [SECURITY_KEY]: 'يجب ألا تُستخدم هذه الترجمة غير المراجعة',
      },
    };
    render(
      <I18nProvider
        initialPreference="ar"
        loader={(locale) => Promise.resolve(locale === 'ar' ? ar : undefined)}
        target={null}
      >
        <FallbackProbe />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('neutral-spread').textContent).toBe('الإعدادات');
    });

    // t() still returns plain string (no caller breakage)
    expect(screen.getByTestId('t-returns-string').textContent).toBe('string');

    // Translated Arabic neutral key is NOT an English fallback
    expect(screen.getByTestId('neutral-flag').textContent).toBe('false');
    expect(screen.getByTestId('neutral-spread').getAttribute('lang')).toBeNull();
    expect(screen.getByTestId('neutral-spread').getAttribute('dir')).toBeNull();
    expect(screen.getByTestId('span-neutral').querySelector('[lang="en"]')).toBeNull();

    // Security key falls back to English on unreviewed Arabic -> tagged lang="en" dir="ltr"
    expect(screen.getByTestId('security-flag').textContent).toBe('true');
    expect(screen.getByTestId('security-spread').getAttribute('lang')).toBe('en');
    expect(screen.getByTestId('security-spread').getAttribute('dir')).toBe('ltr');
    const secSpan = screen.getByTestId('span-security').querySelector('span');
    expect(secSpan?.getAttribute('lang')).toBe('en');
    expect(secSpan?.getAttribute('dir')).toBe('ltr');
    expect(secSpan?.textContent).not.toContain('غير المراجعة');

    // Missing neutral key in Arabic falls back to English -> tagged lang="en" dir="ltr"
    expect(screen.getByTestId('missing-flag').textContent).toBe('true');
    const missingSpan = screen.getByTestId('span-missing').querySelector('span');
    expect(missingSpan?.getAttribute('lang')).toBe('en');
    expect(missingSpan?.getAttribute('dir')).toBe('ltr');
  });

  it('marks broken-syntax translations and verbatim untranslated English draft phrases in Arabic as English fallbacks', async () => {
    const brokenKey: MessageKey = 'settings.title';
    const copiedEnglishKey: MessageKey = 'requestFile.downloadHint';
    const ar: Catalog = {
      _meta: { locale: 'ar', status: 'test' },
      messages: {
        [brokenKey]: 'Broken {unclosed',
        [copiedEnglishKey]:
          'Download a file you can save or send directly instead of a link.',
      },
    };
    function SyntaxProbe(): React.ReactNode {
      const { isEnglishFallback } = useI18n();
      return (
        <>
          <output data-testid="broken">{String(isEnglishFallback(brokenKey))}</output>
          <output data-testid="copied">{String(isEnglishFallback(copiedEnglishKey))}</output>
          <div data-testid="broken-span">
            <FallbackSpan id={brokenKey} />
          </div>
        </>
      );
    }
    render(
      <I18nProvider
        initialPreference="ar"
        loader={(locale) => Promise.resolve(locale === 'ar' ? ar : undefined)}
        onIssue={() => undefined}
        target={null}
      >
        <SyntaxProbe />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('broken-span').textContent).toBe('Settings');
    });
    expect(screen.getByTestId('broken').textContent).toBe('true');
    expect(screen.getByTestId('copied').textContent).toBe('true');
    const brokenSpan = screen.getByTestId('broken-span').querySelector('span');
    expect(brokenSpan?.getAttribute('lang')).toBe('en');
    expect(brokenSpan?.getAttribute('dir')).toBe('ltr');
  });

  it('adds no redundant lang="en" wrapper when the active locale is already English or pseudo-English', () => {
    const { rerender } = render(
      <I18nProvider initialPreference="en" target={null}>
        <FallbackProbe />
      </I18nProvider>,
    );
    expect(screen.getByTestId('neutral-flag').textContent).toBe('false');
    expect(screen.getByTestId('security-flag').textContent).toBe('false');
    expect(screen.getByTestId('security-spread').getAttribute('lang')).toBeNull();
    expect(screen.getByTestId('span-security').querySelector('[lang]')).toBeNull();

    rerender(
      <I18nProvider initialPreference="en-XB" allowPseudo target={null}>
        <FallbackProbe />
      </I18nProvider>,
    );
    expect(screen.getByTestId('security-flag').textContent).toBe('false');
  });

  it('renders FallbackSpan safely outside I18nProvider using SOURCE_TRANSLATOR', () => {
    const { container } = render(<FallbackSpan id={NEUTRAL_KEY} className="label" />);
    expect(container.textContent).toBe('Settings');
    expect(container.querySelector('span')?.className).toBe('label');
    expect(container.querySelector('[lang]')).toBeNull();
  });
});
