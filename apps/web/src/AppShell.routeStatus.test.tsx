// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { AppShell } from './AppShell';
import { clearSession } from './lib/session';
import { useApp, type ViewId } from './state';
import { renderWith, setHash } from './test/render';

// The shell's status region announces what happened on the current view. After navigation it must not keep
// reporting the previous view's result (a stale "Settings saved" while Home is shown).

const ORDER: readonly ViewId[] = ['home', 'pay', 'settings', 'about'];
// The shell's own region, not the per-field status lines inside views.
const status = (): string | null | undefined => document.querySelector('.sr-only[role="status"][aria-atomic="true"]')?.textContent;
const nav = () => within(screen.getByRole('navigation', { name: 'Main' }));

/** Stands in for any view's announce() call; rendered before every view in <main>. */
function Announcer(): React.ReactNode {
  const app = useApp();
  return <button type="button" onClick={() => { app.announce(`Synthetic status on ${app.view}`); }}>Announce</button>;
}

function renderShell(): void {
  renderWith(<AppShell order={ORDER} mainPrelude={<Announcer />} />);
}

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  setHash('');
  window.history.replaceState(null, '', '/app/');
});

it('clears the previous view\'s status when another view is selected', () => {
  renderShell();
  fireEvent.click(nav().getByRole('button', { name: 'Settings' }));
  fireEvent.click(screen.getByRole('button', { name: 'Announce' }));
  expect(status()).toBe('Synthetic status on settings');
  fireEvent.click(nav().getByRole('button', { name: 'Home' }));
  expect(nav().getByRole('button', { current: 'page' }).textContent).toBe('Home');
  expect(status()).toBe('');
  // A message announced on the new view is shown as usual.
  fireEvent.click(screen.getByRole('button', { name: 'Announce' }));
  expect(status()).toBe('Synthetic status on home');
});

it('clears the status on Back and Forward', async () => {
  renderShell();
  fireEvent.click(nav().getByRole('button', { name: 'Settings' }));
  fireEvent.click(screen.getByRole('button', { name: 'Announce' }));
  expect(status()).toBe('Synthetic status on settings');
  act(() => { window.history.back(); });
  await waitFor(() => { expect(nav().getByRole('button', { current: 'page' }).textContent).toBe('Home'); });
  expect(status()).toBe('');
  fireEvent.click(screen.getByRole('button', { name: 'Announce' }));
  expect(status()).toBe('Synthetic status on home');
  act(() => { window.history.forward(); });
  await waitFor(() => { expect(nav().getByRole('button', { current: 'page' }).textContent).toBe('Settings'); });
  expect(status()).toBe('');
});

it('clears the status when a new invoice link opens, even on Pay', () => {
  renderShell();
  fireEvent.click(nav().getByRole('button', { name: 'Pay' }));
  fireEvent.click(screen.getByRole('button', { name: 'Announce' }));
  expect(status()).toBe('Synthetic status on pay');
  act(() => {
    window.history.replaceState(window.history.state, '', '/app/#gpi=v1.placeholder');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(nav().getByRole('button', { current: 'page' }).textContent).toBe('Pay');
  expect(status()).toBe('');
});
