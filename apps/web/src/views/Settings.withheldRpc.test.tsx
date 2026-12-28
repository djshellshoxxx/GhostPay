// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppLean } from '../AppLean';
import { clearRpcSessionOnly, SETTINGS_KEY, setRpcSessionOnly, type Settings } from '../lib/settings';
import { renderWith } from '../test/render';

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  clearRpcSessionOnly();
});
afterEach(clearRpcSessionOnly);

function openExport(saved: Partial<Settings>): HTMLElement {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(saved));
  renderWith(<AppLean />);
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  return screen.getByRole('group', { name: 'Export settings to another device' });
}

describe('Settings QR export of RPC endpoints', () => {
  it('explains the HTTPS requirement for a saved WebSocket URL without a key', () => {
    const panel = openExport({ rpcUrlsSecondary: { 84532: 'wss://socket.example/ws' } });
    const box = within(panel).getByRole<HTMLInputElement>('checkbox', { name: 'Second RPC endpoints' });
    expect(box.disabled).toBe(true);
    const hint = within(panel).getByText(/Not included for Base Sepolia/);
    expect(box.getAttribute('aria-describedby')).toBe(hint.id);
    expect(hint.textContent).toMatch(/does not use HTTPS/);
    expect(panel.textContent).not.toContain('socket.example');
  });

  it('explains mixed exclusions and lists only the eligible host after selection', () => {
    setRpcSessionOnly('primary', '11155420', 'https://session.example/');
    const panel = openExport({ rpcUrls: {
      84532: 'https://blocked.i2p/',
      421614: 'https://key.example/v2/AbCdEf0123456789AbCdEf0123456789',
      11155111: 'https://eligible.example/',
    } });
    const hint = within(panel).getByText(/Not included for Base Sepolia, Arbitrum Sepolia, OP Sepolia/);
    expect(hint.textContent).toMatch(/session only.*provider key.*blocked/);
    fireEvent.click(within(panel).getByRole('checkbox', { name: 'RPC endpoints' }));
    expect(within(panel).getByRole('list').textContent).toContain('Ethereum Sepolia (chain 11155111): eligible.example');
    expect(panel.textContent).not.toMatch(/blocked\.i2p|session\.example|key\.example|AbCdEf/);
    expect(within(panel).getByText(/The QR contains the full URLs/)).toBeTruthy();
  });

  it('offers a usable HTTPS endpoint without a withholding warning', () => {
    const panel = openExport({ rpcUrlsSecondary: { 84532: 'https://second.example/' } });
    expect(within(panel).queryByText(/Not included for/)).toBeNull();
    fireEvent.click(within(panel).getByRole('checkbox', { name: 'Second RPC endpoints' }));
    expect(within(panel).getByRole('list').textContent).toContain('Base Sepolia (chain 84532): second.example');
  });
});
