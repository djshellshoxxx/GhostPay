// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../locales/en.json';
import { I18nProvider } from '../i18n/context';
import { SECURITY_KEY_GROUPS } from '../i18n/securityKeys';
import { clearSession } from '../lib/session';
import { DEFAULT_SETTINGS } from '../lib/settings';
import { ServicesContext } from '../lib/services';
import { AppContext, type AppState } from '../state';
import { generateWaivedSession } from '../test/keys';
import { makeServices } from '../test/render';
import { CreateInvoice } from './CreateInvoice';

// REC-P1-04: an expired link, a timeout or an incomplete scan cannot prove that nobody paid. Before a seller issues a
// replacement invoice the create form must say so, next to the submit button, in reviewed (English) wording.
const ADVISORY = (en.messages as Record<string, string>)['ledger.late.beforeCreate']!;

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterEach(() => { vi.restoreAllMocks(); });

function mount(preference: string) {
  const app: AppState = {
    view: 'create', setView: () => undefined, settings: DEFAULT_SETTINGS, updateSettings: () => true,
    session: generateWaivedSession(), fragment: undefined, setFragment: () => undefined,
    matches: [], setMatches: () => undefined, sweepTarget: undefined, selectForSweep: () => undefined,
    getRpc: () => Promise.resolve(undefined), getSecondaryRpc: () => Promise.resolve(undefined), announce: vi.fn(),
  };
  return render(
    <I18nProvider initialPreference={preference} target={null}>
      <ServicesContext.Provider value={makeServices()}><AppContext.Provider value={app}><CreateInvoice /></AppContext.Provider></ServicesContext.Provider>
    </I18nProvider>,
  );
}

describe('create-form late-payment advisory (REC-P1-04)', () => {
  it('is a security key: no machine-drafted catalog may replace it', () => {
    expect(Object.values(SECURITY_KEY_GROUPS).flat()).toContain('ledger.late.beforeCreate');
    expect(ADVISORY).toMatch(/Scan/);
    expect(ADVISORY).toMatch(/reconciliation ledger/);
    expect(ADVISORY).toMatch(/cannot tell you whether someone paid/);
  });

  it('is shown inside the form, as a warning, before the submit button, without any user action', async () => {
    const { container } = mount('en');
    await waitFor(() => { expect(screen.getByText(ADVISORY)).toBeTruthy(); });
    const advisory = screen.getByText(ADVISORY);
    const form = container.querySelector('form');
    expect(form).not.toBeNull();
    expect(form!.contains(advisory)).toBe(true);
    const submit = within(form!).getAllByRole('button').find((b) => b.getAttribute('type') === 'submit');
    expect(submit).toBeDefined();
    // The warning precedes the action it qualifies in document (and reading) order.
    expect(advisory.compareDocumentPosition(submit!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // It is a warning notice, not a hint that can be styled away as help text.
    expect(advisory.closest('.notice.notice-warn[role="note"]')).not.toBeNull();
    // It never claims the earlier invoice is unpaid or safe to replace.
    expect(advisory.textContent).not.toMatch(/\b(unpaid|safe to replace|nobody paid|no one paid)\b/i);
  });

  it.each(['es', 'ja', 'ar'])('stays in reviewed English under the unreviewed %s catalog', async (locale) => {
    mount(locale);
    await waitFor(() => { expect(screen.getByText(ADVISORY)).toBeTruthy(); });
  });
});
