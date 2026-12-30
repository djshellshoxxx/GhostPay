// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SOURCE_CATALOG, type Catalog } from './catalog';
import { I18nProvider } from './context';
import { LanguagePicker } from './LanguagePicker';

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const silent = (): void => undefined;

describe('LanguagePicker error notice styling', () => {
  it('renders a styled .notice.notice-error alert containing i18n.loadFailed when catalog loading fails', async () => {
    const loader = (locale: string): Promise<Catalog> => (
      locale === 'es'
        ? Promise.reject(new Error('catalog unavailable'))
        : Promise.resolve(SOURCE_CATALOG)
    );

    render(
      <I18nProvider initialPreference="en" loader={loader} onIssue={silent}>
        <LanguagePicker allowPseudo={false} />
      </I18nProvider>,
    );

    expect(screen.queryByRole('alert')).toBeNull();

    const select = screen.getByRole<HTMLSelectElement>('combobox');
    fireEvent.change(select, { target: { value: 'es' } });

    const alert = await screen.findByRole('alert');
    expect(alert.classList.contains('notice')).toBe(true);
    expect(alert.classList.contains('notice-error')).toBe(true);
    expect(alert.textContent).toContain(SOURCE_CATALOG.messages['i18n.loadFailed']);

    await waitFor(() => {
      expect(select.getAttribute('aria-busy')).toBe('false');
    });
  });
});
