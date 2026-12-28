// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SOURCE_CATALOG, type Catalog } from './catalog';
import { I18nProvider } from './context';
import { LanguagePicker } from './LanguagePicker';
import { LOCALE_STORAGE_KEY } from './storage';
import { SOURCE_TRANSLATOR } from './source';

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const silent = (): void => undefined;

describe('native language picker', () => {
  it('has a labelled native select with native language names, explicit review state and honest missing-catalog options', () => {
    render(<I18nProvider initialPreference="en" onIssue={silent}><LanguagePicker allowPseudo={false} /></I18nProvider>);
    const select = screen.getByRole('combobox', { name: 'Language' });
    expect(select.tagName).toBe('SELECT');
    expect(select.getAttribute('aria-describedby')).toBeTruthy();
    expect(screen.getByRole('option', { name: /Español/ }).textContent).toMatch(/machine|draft/i);
    expect(screen.getByRole('option', { name: /Français/ }).textContent).toMatch(/English|catalog/i);
    expect(screen.getByRole('option', { name: /العربية/ }).getAttribute('dir')).toBe('rtl');
    expect(screen.getByRole('option', { name: /日本語/ }).getAttribute('lang')).toBe('ja');
    expect(screen.queryByRole('option', { name: /Pseudo/ })).toBeNull();
  });

  it('preserves the selected language after remount and supports the browser-default choice', async () => {
    const user = userEvent.setup();
    const first = render(<I18nProvider initialPreference="en" onIssue={silent}><LanguagePicker allowPseudo={false} /></I18nProvider>);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('combobox'));
    await user.selectOptions(screen.getByRole('combobox'), 'ja');
    await waitFor(() => { expect(document.documentElement.lang).toBe('ja'); });
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('ja');
    first.unmount();
    render(<I18nProvider languages={['en']} onIssue={silent}><LanguagePicker allowPseudo={false} /></I18nProvider>);
    expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('ja');
    await user.selectOptions(screen.getByRole('combobox'), 'auto');
    await waitFor(() => { expect(document.documentElement.lang).toBe('en'); });
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull();
  });

  it('follows browser language changes in Automatic and keeps manual selections', async () => {
    const browserLanguages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en']);
    const user = userEvent.setup();
    render(<I18nProvider onIssue={silent}><LanguagePicker /></I18nProvider>);
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Language' });
    expect(select.value).toBe('auto');

    browserLanguages.mockReturnValue(['ar']);
    fireEvent(window, new Event('languagechange'));
    expect(await screen.findByRole('combobox', { name: 'اللغة' })).toBe(select);
    // <html lang/dir> follow in a passive effect after the commit that shows the new label: wait for it (it raced on a
    // loaded runner, the same way as the explicit-list case below).
    await waitFor(() => { expect(document.documentElement.lang).toBe('ar'); });
    expect(document.documentElement.dir).toBe('rtl');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull();

    await user.selectOptions(select, 'es');
    expect(await screen.findByRole('combobox', { name: 'Idioma' })).toBe(select);
    browserLanguages.mockReturnValue(['ja']);
    fireEvent(window, new Event('languagechange'));
    expect(select.value).toBe('es');
    expect(select.getAttribute('aria-busy')).toBe('false');
    await waitFor(() => { expect(document.documentElement.lang).toBe('es'); });
    expect(document.documentElement.dir).toBe('ltr');

    await user.selectOptions(select, 'auto');
    expect(await screen.findByRole('combobox', { name: '言語' })).toBe(select);
    await waitFor(() => { expect(document.documentElement.lang).toBe('ja'); });
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull();
  });

  it('uses an explicit language list when the browser preference changes', async () => {
    const browserLanguages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en']);
    render(<I18nProvider languages={['es']} onIssue={silent}><LanguagePicker /></I18nProvider>);
    const select = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Idioma' });
    browserLanguages.mockReturnValue(['ar']);
    fireEvent(window, new Event('languagechange'));
    expect(select.value).toBe('auto');
    expect(select.getAttribute('aria-busy')).toBe('false');
    // The provider applies <html lang/dir> in an effect after the change event: wait for it instead of racing it on a
    // loaded CI runner (this assertion flaked in CI while passing locally). A real switch to the browser's 'ar' still fails.
    await waitFor(() => { expect(document.documentElement.lang).toBe('es'); });
    expect(document.documentElement.dir).toBe('ltr');
  });

  it('announces loading and catalog failure while retaining an operable selector', async () => {
    let rejectLoad: ((reason: Error) => void) | undefined;
    const pending = new Promise<Catalog>((_resolve, reject) => { rejectLoad = reject; });
    const loader = (locale: string): Promise<Catalog> => locale === 'es' ? pending : Promise.resolve(SOURCE_CATALOG);
    render(<I18nProvider initialPreference="en" loader={loader} onIssue={silent}><LanguagePicker allowPseudo={false} /></I18nProvider>);
    const select = screen.getByRole<HTMLSelectElement>('combobox');
    fireEvent.change(select, { target: { value: 'es' } });
    expect(select.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe(SOURCE_CATALOG.messages['i18n.picker.loading']);
    await act(async () => { rejectLoad?.(new Error('catalog unavailable')); await pending.catch(() => undefined); });
    expect(select.getAttribute('aria-busy')).toBe('false');
    expect(screen.getByRole('alert').textContent).toBe(SOURCE_CATALOG.messages['i18n.loadFailed']);
    expect(select.hasAttribute('disabled')).toBe(false);
  });

  it('keeps Automatic for this page and warns until a later choice is saved when removal is ignored', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'ja');
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => undefined);
    render(<I18nProvider languages={['en']} onIssue={silent}><LanguagePicker allowPseudo={false} /></I18nProvider>);
    const select = await screen.findByRole<HTMLSelectElement>('combobox', { name: '言語' });
    fireEvent.change(select, { target: { value: 'auto' } });
    expect(select.value).toBe('auto');
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('ja');
    const warning = screen.getByText(SOURCE_TRANSLATOR.t('i18n.picker.notPersisted'));
    expect(select.getAttribute('aria-describedby')?.split(' ')).toContain(warning.id);
    fireEvent.change(select, { target: { value: 'en' } });
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en');
    expect(warning.isConnected).toBe(false);
  });

  it('explains when a storage failure leaves the choice local to the current page', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    render(<I18nProvider initialPreference="en" onIssue={silent}><LanguagePicker allowPseudo={false} /></I18nProvider>);
    const select = screen.getByRole<HTMLSelectElement>('combobox');
    fireEvent.change(select, { target: { value: 'fr' } });
    await waitFor(() => { expect(select.getAttribute('aria-busy')).toBe('false'); });
    expect(select.value).toBe('fr');
    expect(document.documentElement.lang).toBe('en');
    const status = screen.getByText(SOURCE_TRANSLATOR.t('i18n.picker.notPersisted'));
    expect(select.getAttribute('aria-describedby')?.split(' ')).toContain(status.id);
    expect(status.getAttribute('role')).toBe('status');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull();
  });
});
