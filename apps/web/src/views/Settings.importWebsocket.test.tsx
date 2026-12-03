// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearSession, generateSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { Services } from '../lib/services';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { chainWithLogs } from '../test/mockChain';
import { makeServices, renderApp } from '../test/render';

// Regression (bug hunt 2026-12-03 #3): a settings transfer carrying a WebSocket RPC is refused as a whole at import,
// nothing is saved, and the next scan opens no WebSocket RPC.
const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST: test.' });
const nav = (name: string): HTMLElement => within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name });
const panel = (): HTMLElement => screen.getByRole('region', { name: 'Move settings to your other devices' });

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('settings import -> Settings -> Scan with a WebSocket RPC', () => {
  it.each(['rpcUrlsSecondary', 'rpcUrls'] as const)('refuses an imported wss %s, saves nothing, and the scan opens no WebSocket RPC', async (section) => {
    generateSession();
    const before = JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } });
    window.localStorage.setItem(SETTINGS_KEY, before);
    const rpc = chainWithLogs(84532, 2500, []);
    const opened: string[] = [];
    const createRpc: Services['createRpc'] = (_c, url) => { opened.push(url); return Promise.resolve(withManifestChain(rpc)); };
    const user = userEvent.setup();
    renderApp(makeServices({ loadManifest: loaded, createRpc }));

    await user.click(nav('Settings'));
    const text = JSON.stringify({ format: 'ghostpay-settings', v: 2, settings: { [section]: { '84532': 'wss://rpc2.example/ws' } } });
    fireEvent.change(within(panel()).getByLabelText('Or paste QR text'), { target: { value: text } });
    await user.click(within(panel()).getByRole('button', { name: 'Use pasted text' }));
    await within(panel()).findByText(/WebSocket \(wss:\/\/ or ws:\/\/\) RPC address.*Nothing was applied/);
    expect(within(panel()).queryByText('Review imported settings')).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(SETTINGS_KEY) ?? '{}')).toMatchObject(JSON.parse(before) as object);
    expect(window.localStorage.getItem(SETTINGS_KEY)).not.toContain('wss:');

    await user.click(nav('Scan and receive'));
    await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); }, { timeout: 10_000 });
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every((u) => u.startsWith('https://'))).toBe(true);
  }, 30_000);

  it('clears the WebSocket refusal as soon as the import input changes', async () => {
    const user = userEvent.setup();
    renderApp(makeServices());
    await user.click(nav('Settings'));
    const input = within(panel()).getByLabelText('Or paste QR text');
    const wss = JSON.stringify({ format: 'ghostpay-settings', v: 2, settings: { rpcUrls: { '84532': 'wss://rpc2.example/ws' } } });
    fireEvent.change(input, { target: { value: wss } });
    await user.click(within(panel()).getByRole('button', { name: 'Use pasted text' }));
    await within(panel()).findByText(/WebSocket \(wss:\/\/ or ws:\/\/\) RPC address.*Nothing was applied/);
    fireEvent.change(input, { target: { value: 'not a settings code' } });
    expect(within(panel()).queryByText(/WebSocket \(wss:\/\/ or ws:\/\/\) RPC address/)).toBeNull();
  });
});
