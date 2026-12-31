// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider, useI18n } from './context';
import * as registry from './languages';
import { MirrorNoticeLanguage } from './MirrorNoticeLanguage';

function ChangeLocale() {
  const { setPreference } = useI18n();
  return <button onClick={() => { setPreference('en'); }}>English</button>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.getElementById('gp-pages-mirror')?.remove();
});

it('updates the static mirror notice on locale changes, preserves the chain list and labels English fallback text', async () => {
  const note = document.createElement('aside');
  note.id = 'gp-pages-mirror';
  document.body.prepend(note);
  const heading = document.createElement('strong');
  heading.dataset.mirror = 'title';
  const state = document.createElement('span');
  state.dataset.mirror = 'beta';
  state.dataset.chains = 'Base Sepolia (84532)';
  const label = document.createElement('span');
  label.dataset.mirrorLanguage = '';
  note.append(heading, state, label);

  render(<I18nProvider initialPreference="ar"><MirrorNoticeLanguage /><ChangeLocale /></I18nProvider>);
  await waitFor(() => { expect(heading.lang).toBe('ar'); });
  // The warnings stay English until Arabic is reviewed, so the paragraph is laid out as English. Only the translated
  // title and language label are Arabic, each isolated in its own direction.
  expect(note.lang).toBe('en');
  expect(note.dir).toBe('ltr');
  expect(heading.dir).toBe('rtl');
  expect(label.lang).toBe('ar');
  expect(label.dir).toBe('rtl');
  expect(state.lang).toBe('en');
  expect(state.dir).toBe('ltr');
  expect(state.textContent).toContain('Base Sepolia (84532)');
  expect(state.textContent).toContain('Never send real funds');
  expect(state.querySelector('strong')?.textContent).toBe('Testnet beta.');
  expect(state.textContent).not.toContain('{');
  expect(label.hidden).toBe(false);
  expect(label.textContent).toContain('الإنجليزية');

  fireEvent.click(screen.getByRole('button', { name: 'English' }));
  await waitFor(() => { expect(heading.lang).toBe('en'); });
  expect(note.dir).toBe('ltr');
  expect(label.hidden).toBe(true);
  expect(heading.textContent).toBe('GitHub Pages mirror.');
});

it('lays the notice out in the warning language once that language is reviewed', async () => {
  // Test-only simulation of a future reviewed registry entry.
  vi.spyOn(registry, 'isReviewed').mockImplementation((locale) => locale === 'ar');
  const note = document.createElement('aside');
  note.id = 'gp-pages-mirror';
  document.body.prepend(note);
  const warning = document.createElement('span');
  warning.dataset.mirror = 'integrity';
  const label = document.createElement('span');
  label.dataset.mirrorLanguage = '';
  note.append(warning, label);

  render(<I18nProvider initialPreference="ar"><MirrorNoticeLanguage /></I18nProvider>);
  await waitFor(() => { expect(warning.lang).toBe('ar'); });
  expect(warning.textContent).toContain('SHA256SUMS');
  expect(warning.textContent).not.toContain('This host cannot send security headers');
  expect(note.lang).toBe('ar');
  expect(note.dir).toBe('rtl');
  expect(label.hidden).toBe(false);
  expect(label.lang).toBe('ar');
  expect(label.dir).toBe('rtl');
  expect(label.textContent).toBe('(الإنجليزية)');
});
