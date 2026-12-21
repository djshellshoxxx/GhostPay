// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://pay.example/" }
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SCAN_PRIVACY_KEY } from '../lib/scanPrivacy';
import { SETTINGS_KEY, isOnionPageOrigin } from '../lib/settings';
import { makeServices, renderApp } from '../test/render';

const V3_ONION = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  document.documentElement.removeAttribute('data-theme');
});

async function open(services = makeServices()): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  renderApp(services);
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Settings' }));
  return user;
}

describe('Settings UI on a clearnet HTTPS origin rejects http://*.onion (M10)', () => {
  it('refuses http://*.onion RPC, secondary RPC, relayer, RPC test, and indexer URLs with zero network calls', async () => {
    expect(window.location.origin).toBe('https://pay.example');
    expect(isOnionPageOrigin()).toBe(false);

    const fetchSpy = vi.fn(() => Promise.reject(new Error('unexpected fetch')));
    const createRpcSpy = vi.fn(() => Promise.reject(new Error('unexpected createRpc')));
    const user = await open(makeServices({ fetchFn: fetchSpy, createRpc: createRpcSpy }));

    // Primary RPC http://*.onion rejected on clearnet origin
    await user.type(screen.getByLabelText('Base Sepolia RPC URL'), `http://${V3_ONION}/rpc`);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/RPC URL rejected/);
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBeNull();

    // Test button refuses before invoking createRpc
    await user.click(screen.getByRole('button', { name: 'Test Base Sepolia' }));
    await waitFor(() => { expect(screen.getAllByText(/RPC URL rejected/).length).toBeGreaterThanOrEqual(2); });

    // Relayer http://*.onion rejected on clearnet origin
    await user.clear(screen.getByLabelText('Base Sepolia RPC URL'));
    await user.type(screen.getByLabelText('Relayer URL (optional)'), `http://${V3_ONION}`);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/must be https/); });
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBeNull();

    // Scan privacy Tor Browser + http://*.onion indexer rejected on clearnet origin
    const section = screen.getByRole('group', { name: 'Scan privacy' });
    await user.selectOptions(within(section).getByLabelText('Scan transport'), 'tor-browser');
    await user.selectOptions(within(section).getByLabelText('Announcement source'), 'indexer');
    await user.type(within(section).getByLabelText('Base Sepolia indexer URL'), `http://${V3_ONION}/idx`);
    await user.click(within(section).getByRole('button', { name: 'Save scan privacy' }));
    expect(await within(section).findByRole('alert')).toBeTruthy();
    expect(window.localStorage.getItem(SCAN_PRIVACY_KEY)).toBeNull();

    expect(createRpcSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
