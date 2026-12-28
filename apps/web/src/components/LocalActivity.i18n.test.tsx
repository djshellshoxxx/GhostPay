// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import ar from '../../locales/ar.json';
import en from '../../locales/en.json';
import es from '../../locales/es.json';
import ja from '../../locales/ja.json';
import { I18nProvider } from '../i18n/context';
import { ACCOUNT, SELLER, SEPOLIA, TX, validAttempt, validRecord } from '../lib/activity/testkit.testutil';
import { LocalActivity } from './LocalActivity';

afterEach(cleanup);

const drafts = { es, ja, ar };

it.each(['es', 'ja', 'ar'] as const)('localizes %s history controls while keeping disclosures and snapshots separate', async locale => {
  const messages = drafts[locale].messages;
  const walletHash = `0x${'aa'.repeat(32)}`;
  const target = document.body.appendChild(document.createElement('div'));
  render(
    <I18nProvider initialPreference={locale} target={target}>
      <LocalActivity chainId={SEPOLIA} sellerKeyId={SELLER} records={[{ ...validRecord(), provenance: 'live-scan' }]} />
      <LocalActivity chainId={SEPOLIA} account={ACCOUNT} attempts={[validAttempt({ hash: walletHash })]} />
    </I18nProvider>,
    { container: target },
  );

  await waitFor(() => { expect(target.lang).toBe(locale); }, { timeout: 5_000 });
  expect(target.dir).toBe(locale === 'ar' ? 'rtl' : 'ltr');
  const seller = screen.getByText(messages['activityHistory.sellerSummary'], { selector: 'summary' });
  const wallet = screen.getByText(messages['activityHistory.walletSummary'], { selector: 'summary' });
  for (const summary of [seller, wallet]) {
    expect(summary.closest('[lang]')).toBe(target);
    expect(summary.closest('[dir]')).toBe(target);
  }
  expect(target.textContent).not.toContain(TX);
  expect(target.textContent).not.toContain(walletHash);

  fireEvent.click(seller);
  const observations = within(await screen.findByRole('region', { name: messages['activityHistory.sellerHeading'] }));
  expect(observations.getByRole('heading', { name: messages['activityHistory.sellerHeading'] })).toBeTruthy();
  expect(observations.getByText(TX)).toBeTruthy();
  expect(target.textContent).not.toContain(walletHash);
  expect(screen.queryByText(en.messages['activityHistory.walletHint'])).toBeNull();

  fireEvent.click(wallet);
  const requests = within(await screen.findByRole('region', { name: messages['activityHistory.walletHeading'] }));
  expect(requests.getByRole('heading', { name: messages['activityHistory.walletHeading'] })).toBeTruthy();
  expect(requests.getByText(walletHash)).toBeTruthy();
  expect(requests.queryByText(TX)).toBeNull();
  expect(observations.queryByText(walletHash)).toBeNull();
  for (const key of ['activityHistory.sellerHint', 'activityHistory.walletHint'] as const) {
    const hint = screen.getByText(en.messages[key]);
    expect(hint.lang).toBe('en');
    expect(hint.dir).toBe('ltr');
    expect(screen.queryByText(messages[key])).toBeNull();
  }

  fireEvent.click(seller);
  await waitFor(() => { expect(target.textContent).not.toContain(TX); });
  expect(requests.getByText(walletHash)).toBeTruthy();
});
