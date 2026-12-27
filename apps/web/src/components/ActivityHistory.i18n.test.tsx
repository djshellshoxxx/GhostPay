// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import ar from '../../locales/ar.json';
import es from '../../locales/es.json';
import { I18nProvider, useI18n } from '../i18n/context';
import type { ActivityStatus } from '../lib/activity';
import { SECURITY_KEYS } from '../i18n/securityKeys';
import { ACCOUNT, DIGEST, SELLER, SEPOLIA, TX, validAttempt, validRecord } from '../lib/activity/testkit.testutil';
import { PrivacyProvider, resetPrivacyModeForTests } from '../lib/privacyMode';
import { ActivityHistory } from './ActivityHistory';

const attempt = validAttempt({ hash: `0x${'aa'.repeat(32)}`, status: 'submitted' });
const record = validRecord({ asset: 'native', amountMinorUnits: '1000000123456789012', invoiceDigest: DIGEST });
const exact = '1.000000123456789012';
const memo = 'فاتورة خاصة 842705';

function SwitchLanguage(): React.ReactNode {
  const { setPreference } = useI18n();
  return <>
    <button onClick={() => { setPreference('ar'); }}>Arabic fixture</button>
    <button onClick={() => { setPreference('es'); }}>Spanish fixture</button>
  </>;
}

function showHistory(masked: boolean): void {
  render(
    <I18nProvider initialPreference="en">
      <SwitchLanguage />
      <PrivacyProvider enabled={masked} scope="history">
        <ActivityHistory
          scope={{ sellerKeyId: SELLER, chainId: SEPOLIA, account: ACCOUNT }}
          incomingRecords={[record]}
          outgoingAttempts={[attempt]}
          memos={new Map([[record.id, memo]])}
        />
      </PrivacyProvider>
    </I18nProvider>,
  );
}

function filters(messages: typeof ar.messages | typeof es.messages) {
  const group = screen.getByRole('group', { name: messages['activityHistory.filters'] });
  expect(group.closest('[lang="en"]')).toBeNull();
  const controls = within(group);
  controls.getByRole('combobox', { name: messages['activityHistory.status'] });
  controls.getByRole('combobox', { name: messages['activityHistory.sort'] });
  return controls.getByRole<HTMLSelectElement>('combobox', { name: messages['activityHistory.direction'] });
}

function expectRedacted(element: Element): void {
  for (const value of [TX, DIGEST, SELLER, ACCOUNT, exact, memo, '842705']) {
    expect(element.outerHTML).not.toContain(value);
  }
  expect(element.outerHTML).not.toMatch(/0x[0-9a-f]{16,}/i);
}

afterEach(() => {
  cleanup();
  resetPrivacyModeForTests();
  localStorage.clear();
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
});

it('localizes history controls without changing a wallet outcome, exact amount or active filter', async () => {
  const user = userEvent.setup();
  showHistory(false);
  await user.click(screen.getByRole('button', { name: /^Exact amount/ }));
  await user.click(screen.getByRole('button', { name: 'Arabic fixture' }));
  await waitFor(() => { expect(document.documentElement.lang).toBe('ar'); });
  expect(document.documentElement.dir).toBe('rtl');
  const direction = filters(ar.messages);
  const entries = within(screen.getByRole('list', { name: ar.messages['activityHistory.entries'] }));
  for (const value of [exact, TX, DIGEST]) expect(entries.getByText(value).getAttribute('dir')).toBe('ltr');
  expect(entries.getByText(memo).closest('bdi[dir="auto"]')).not.toBeNull();
  expectRedacted(screen.getByRole('status'));

  await user.selectOptions(direction, 'outgoing');
  const row = entries.getByRole('listitem');
  for (const phrase of ['Submitted (unobserved)', 'Amount not recorded']) {
    expect(within(row).getByText(phrase).closest('[lang="en"][dir="ltr"]')).not.toBeNull();
  }
  for (const label of ['Amount', 'Fee']) {
    expect(within(row).getByText(label).closest('[lang="en"][dir="ltr"]')).not.toBeNull();
  }
  expect(SECURITY_KEYS.has('activityHistory.chain')).toBe(true);
  const status = screen.getByRole<HTMLSelectElement>('combobox', { name: ar.messages['activityHistory.status'] });
  await user.selectOptions(status, 'submitted');
  expect(status.lang).toBe('en');
  expect(status.dir).toBe('ltr');
  const all = within(status).getByRole('option', { name: ar.messages['activityHistory.allStatuses'] });
  expect(all.lang).toBe('ar');
  expect(all.dir).toBe('rtl');
  await user.selectOptions(status, 'all');
  expect(status.closest('[lang]')?.getAttribute('lang')).toBe('ar');
  expect(row.textContent).not.toMatch(/\b(?:paid|confirmed|finalized)\b/i);
  screen.getByRole('button', { name: ar.messages['activityHistory.reset'] });

  await user.click(screen.getByRole('button', { name: 'Spanish fixture' }));
  await waitFor(() => { expect(document.documentElement.lang).toBe('es'); });
  expect(filters(es.messages).value).toBe('outgoing');
  const list = screen.getByRole('list', { name: es.messages['activityHistory.entries'] });
  expect(within(list).getByRole('listitem').textContent).toContain('Submitted (unobserved)');
  await user.click(screen.getByRole('button', { name: es.messages['activityHistory.reset'] }));
  expect(within(list).getAllByRole('listitem')).toHaveLength(2);
  for (const region of document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')) expectRedacted(region);
});

it('keeps private values out of masked markup when the document language and direction change', async () => {
  const user = userEvent.setup();
  showHistory(true);
  for (const [label, locale] of [['Arabic fixture', 'ar'], ['Spanish fixture', 'es']] as const) {
    await user.click(screen.getByRole('button', { name: label }));
    await waitFor(() => { expect(document.documentElement.lang).toBe(locale); });
    expect(screen.queryByRole('list')).toBeNull();
    expectRedacted(document.body);
  }
});

it('refuses an invalid initial status in a translated select and lets the user reset it', async () => {
  const user = userEvent.setup();
  render(
    <I18nProvider initialPreference="ar">
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, chainId: SEPOLIA }}
        incomingRecords={[record]}
        initialQuery={{ status: 'paid' as ActivityStatus }}
      />
    </I18nProvider>,
  );
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Reset filters to view history.');
  expectRedacted(alert);
  expect(screen.queryByText(TX)).toBeNull();
  await user.click(await screen.findByRole('button', { name: ar.messages['activityHistory.reset'] }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText(TX)).toBeTruthy();
});
