// @vitest-environment jsdom
import { CHAINS } from '@ghostpay/chain-adapters';
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLean } from '../AppLean';
import { ServicesContext } from '../lib/services';
import {
  clearRpcSessionOnly, loadEffectiveSettings, loadSettings, SETTINGS_KEY, setRpcSessionOnly,
} from '../lib/settings';
import { makeServices, renderWith } from '../test/render';

const marker = 'rejected-websocket-second-rpc';
const legacy = 'wss://user:private@second.example/ws';
const second = 'Base Sepolia second RPC URL (optional)';

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  clearRpcSessionOnly();
});
afterEach(clearRpcSessionOnly);

function open(record: object, services = makeServices()) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(record));
  const view = renderWith(<AppLean />, services);
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  fireEvent.change(screen.getByLabelText('Theme'), { target: { value: 'light' } });
  return view;
}

function save(): void {
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
}

describe('Settings saves with stored RPC blockers', () => {
  it('retains the hidden sanitized secondary without storing session endpoints or restoring a shadowed one', () => {
    const services = makeServices();
    const create = vi.spyOn(services, 'createRpc');
    setRpcSessionOnly('secondary', '10', 'https://shadow.example/');
    setRpcSessionOnly('secondary', '84532', 'https://session.example/');
    open({ secondaryRpcUrls: { 10: legacy } }, services);
    expect(screen.queryByLabelText('OP Mainnet second RPC URL (optional)')).toBeNull();
    expect(loadSettings().rpcUrlsSecondary).toEqual({ 10: marker });
    save();
    expect(screen.getByText('Settings saved.')).toBeTruthy();
    expect(loadSettings()).toMatchObject({ theme: 'light', rpcUrlsSecondary: { 10: marker } });
    expect(localStorage.getItem(SETTINGS_KEY)).not.toMatch(/private|shadow\.example|session\.example/);
    expect(loadEffectiveSettings().rpcUrlsSecondary).toEqual({ 10: marker, 84532: 'https://session.example/' });
    expect(loadEffectiveSettings({ getItem: () => null }).rpcUrlsSecondary).toEqual({ 84532: 'https://session.example/' });
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps hidden legacy I2P and WebSocket choices unchanged', () => {
    const routes = {
      rpcUrls: { 10: 'https://primary.i2p/' },
      rpcUrlsSecondary: { 10: 'https://second.i2p/', 1: 'WSS://Two.Example:443/ws' },
    };
    open(routes);
    save();
    expect(loadSettings()).toMatchObject({ ...routes, theme: 'light' });
  });

  it.each([[legacy, marker], ['https://second.i2p/', 'https://second.i2p/']])(
    'requires repair of a visible blocked second RPC (%s)', (raw, expected) => {
      open({ rpcUrlsSecondary: { 84532: raw } });
      const input = screen.getByLabelText<HTMLInputElement>(second);
      expect(input.value).toBe(expected);
      save();
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(loadSettings().theme).toBe('dark');
      fireEvent.change(input, { target: { value: 'https://repaired.example/' } });
      save();
      expect(loadSettings()).toMatchObject({ theme: 'light', rpcUrlsSecondary: { 84532: 'https://repaired.example/' } });
    },
  );

  it('explains a refused second RPC at its field, without its text, and lets the user clear it', () => {
    open({ rpcUrlsSecondary: { 84532: 'https://e2eUser:e2ePass@second.example/' } });
    const input = screen.getByLabelText<HTMLInputElement>(second);
    expect(input.value).toBe(marker);
    save();
    const described = (input.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    expect(described).toContain('RPC URL rejected: use https://, with no username, password or fragment.');
    expect(document.body.innerHTML).not.toMatch(/e2eUser|e2ePass|second\.example/);
    fireEvent.change(input, { target: { value: '' } });
    save();
    expect(screen.getByText('Settings saved.')).toBeTruthy();
    expect(loadSettings()).toMatchObject({ theme: 'light', rpcUrlsSecondary: {} });
    expect(loadSettings().rpcUrlsSecondary).toEqual({});
  });

  it('still rejects an enabled chain when its row is missing', () => {
    open({ rpcUrlsSecondary: { 84532: marker } }, makeServices({ chains: [] }));
    expect(screen.queryByLabelText(second)).toBeNull();
    save();
    expect(screen.getByText(/RPC URL rejected/)).toBeTruthy();
    expect(loadSettings().theme).toBe('dark');
  });

  it('refuses a changed blocker even after its row disappears', () => {
    const view = open({ rpcUrlsSecondary: { 10: marker } }, makeServices({ chains: CHAINS }));
    const input = screen.getByLabelText('OP Mainnet second RPC URL (optional)');
    save();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(input, { target: { value: 'wss://different.example/ws' } });
    view.rerender(<ServicesContext.Provider value={makeServices()}><AppLean /></ServicesContext.Provider>);
    expect(screen.queryByLabelText('OP Mainnet second RPC URL (optional)')).toBeNull();
    save();
    expect(screen.getByText(/RPC URL rejected/)).toBeTruthy();
    expect(loadSettings()).toMatchObject({ theme: 'dark', rpcUrlsSecondary: { 10: marker } });
  });
});
