// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { AppLean } from './AppLean';
import { SETTINGS_KEY } from './lib/settings';
import { renderWith } from './test/render';

it('switches views on Back and Forward without copying an invoice link into history', async () => {
  // Retention on is the hard case: the link is still in the address bar when the user navigates away.
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ autoClearFragment: false }));
  window.history.replaceState(null, '', '/app/?q=1#gpi=v1.placeholder');
  renderWith(<AppLean />);
  const nav = within(screen.getByRole('navigation', { name: 'Main' }));
  const selected = (): string | null => nav.getByRole('button', { current: 'page' }).textContent;
  const address = (): string => window.location.pathname + window.location.search + window.location.hash;

  fireEvent.click(nav.getByRole('button', { name: 'Settings' }));
  fireEvent.click(nav.getByRole('button', { name: 'Settings' }));
  expect(window.history.state).toEqual({ ghostPayView: 'settings' });
  expect(address()).toBe('/app/');

  // One step back, although Settings was pressed twice.
  act(() => { window.history.back(); });
  await waitFor(() => { expect(selected()).toBe('Pay'); });
  expect(window.history.state).toEqual({ ghostPayView: 'pay' });
  expect(address()).toBe('/app/?q=1');
  expect(document.activeElement).toBe(screen.getByRole('main'));

  act(() => { window.history.forward(); });
  await waitFor(() => { expect(selected()).toBe('Settings'); });
});
