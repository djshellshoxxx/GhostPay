// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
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
  expect(window.history.state).toEqual({ ghostPayView: 'settings', ghostPayStep: 1 });
  expect(address()).toBe('/app/');

  // One step back, although Settings was pressed twice.
  act(() => { window.history.back(); });
  await waitFor(() => { expect(selected()).toBe('Pay'); });
  expect(window.history.state).toEqual({ ghostPayView: 'pay', ghostPayStep: 0 });
  expect(address()).toBe('/app/?q=1');
  expect(document.activeElement).toBe(screen.getByRole('main'));

  act(() => { window.history.forward(); });
  await waitFor(() => { expect(selected()).toBe('Settings'); });
});

it('keeps navigation usable without writing a new entry if history mutations are blocked', () => {
  window.history.replaceState(null, '', '/app/');
  const replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {
    throw new DOMException('History is blocked', 'SecurityError');
  });
  const push = vi.spyOn(window.history, 'pushState');
  try {
    renderWith(<AppLean />);
    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    fireEvent.click(nav.getByRole('button', { name: 'Settings' }));
    expect(nav.getByRole('button', { current: 'page' }).textContent).toBe('Settings');
    expect(push).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/app/');
  } finally {
    replace.mockRestore();
    push.mockRestore();
  }
});

it('still changes the view if the browser refuses only the new history entry', () => {
  window.history.replaceState(null, '', '/app/?private');
  const push = vi.spyOn(window.history, 'pushState').mockImplementation(() => {
    throw new DOMException('Too many changes', 'SecurityError');
  });
  try {
    renderWith(<AppLean />);
    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    fireEvent.click(nav.getByRole('button', { name: 'Settings' }));
    expect(nav.getByRole('button', { current: 'page' }).textContent).toBe('Settings');
    expect(push).toHaveBeenCalledWith({ ghostPayView: 'settings', ghostPayStep: 1 }, '', new URL('/app/', window.location.href).href);
  } finally {
    push.mockRestore();
  }
});
