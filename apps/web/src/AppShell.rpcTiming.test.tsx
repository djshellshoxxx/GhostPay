// @vitest-environment jsdom
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, fetchTransport, RpcHttpError } from '@ghostpay/chain-adapters';
import { AppShell, CORE_ORDER } from './AppShell';
import { SCAN_PRIVACY_KEY } from './lib/scanPrivacy';
import { clearSession } from './lib/session';
import type { Services } from './lib/services';
import { DEFAULT_SETTINGS, SETTINGS_KEY } from './lib/settings';
import { useApp, type AppState } from './state';
import { mockRpc } from './test/mockRpc';
import { makeServices, renderWith, setHash } from './test/render';

const CHAIN = 84532;
const FIRST = 'https://first.example/';
const SECOND = 'https://second.example/';
const TOR = { timeoutMs: 30_000, retries: 3, baseDelayMs: 500 };

function pendingRead() {
  let reject!: (err: Error) => void;
  const promise = new Promise<never>((_, fail) => { reject = fail; });
  return { promise, reject };
}

function preference(transport: string): void {
  localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport, endpoints: { 84532: 'https://scan-only.example/' } }));
}
function timing(options: Parameters<Services['createRpc']>[2]) {
  expect(options?.openSignal).toBeInstanceOf(AbortSignal);
  expect(typeof options?.transport?.send).toBe('function');
  const values = { ...options };
  delete values.openSignal;
  delete values.transport;
  return values;
}
function shell(open: Services['createRpc'] = (chain) => Promise.resolve(mockRpc(chain.chainId, () => '0x'))) {
  let app!: AppState;
  function Observe(): null { app = useApp(); return null; }
  const createRpc = vi.fn(open);
  renderWith(<AppShell order={CORE_ORDER} profile="lean" mainPrelude={<Observe />} />, makeServices({ createRpc }));
  return { app, createRpc };
}

beforeEach(() => {
  clearSession();
  localStorage.clear();
  sessionStorage.clear();
  setHash('');
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({
    ...DEFAULT_SETTINGS, rpcUrls: { 84532: FIRST }, rpcUrlsSecondary: { 84532: SECOND },
  }));
});
afterEach(() => { vi.restoreAllMocks(); });

describe('saved Tor Browser timing outside Scan', () => {
  it.each(['endpoint', 'private path'])('checks the saved %s before retrying a failed handshake, even before a storage event', async (change) => {
    preference('tor-browser');
    const send = vi.spyOn(fetchTransport, 'send').mockRejectedValue(new RpcHttpError(503));
    const { app } = shell((chain, url, options) => createClient(chain, url, {
      ...options, sleep: () => {
        if (change === 'endpoint') localStorage.removeItem(SETTINGS_KEY);
        else localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ requireProxy: true }));
        return Promise.resolve();
      },
    }));
    await expect(app.getRpc(CHAIN)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps an already dispatched transaction response and refuses further sends after a route change', async () => {
    preference('tor-browser');
    const hash = '0x' + 'ab'.repeat(32);
    const send = vi.spyOn(fetchTransport, 'send').mockImplementation((_url, body) => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      if (method === 'eth_sendRawTransaction') localStorage.removeItem(SETTINGS_KEY);
      return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0x14a34' : hash }));
    });
    const { app } = shell(createClient);
    const client = (await app.getRpc(CHAIN))!;
    await expect(client.request('eth_sendRawTransaction', ['0x01'])).resolves.toBe(hash);
    await expect(client.request('eth_blockNumber', [])).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('retires late read results after a privacy change but keeps a client across theme-only saves', async () => {
    preference('tor-browser');
    let changeRoute = false;
    const send = vi.spyOn(fetchTransport, 'send').mockImplementation((_url, body) => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      if (changeRoute) preference('direct');
      return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0x14a34' : '0x3' }));
    });
    const { app, createRpc } = shell(createClient);
    const client = (await app.getRpc(CHAIN))!;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...app.settings, theme: 'light' }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
    expect(await app.getRpc(CHAIN)).toBe(client);
    expect(createRpc).toHaveBeenCalledTimes(1);
    await expect(client.blockNumber()).resolves.toBe(3n);
    changeRoute = true;
    await expect(client.blockNumber()).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('refuses a duplicate secondary even after caching the primary', async () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      ...DEFAULT_SETTINGS, rpcUrls: { 84532: FIRST }, rpcUrlsSecondary: { 84532: 'https://FIRST.example:443' },
    }));
    const { app, createRpc } = shell();
    await expect(app.getRpc(CHAIN)).resolves.toBeDefined();
    await expect(app.getSecondaryRpc(CHAIN)).rejects.toMatchObject({ translation: { key: 'manifest.readback.secondRpc' } });
    expect(createRpc).toHaveBeenCalledTimes(1);
  });

  it('refreshes the primary and secondary clients used by Pay and Sweep without changing destinations', async () => {
    const { app, createRpc } = shell();
    expect(createRpc).not.toHaveBeenCalled();
    const first = await app.getRpc(CHAIN);
    const second = await app.getSecondaryRpc(CHAIN);
    preference('tor-browser'); // No storage event in the tab that made the selection.
    const tor = await app.getRpc(CHAIN);
    expect(tor).not.toBe(first);
    expect(await app.getSecondaryRpc(CHAIN)).not.toBe(second);
    expect(await app.getRpc(CHAIN)).toBe(tor);
    preference('direct');
    expect(await app.getRpc(CHAIN)).not.toBe(first);
    expect(createRpc.mock.calls.map(([, url, options]) => [url, timing(options)])).toEqual([
      [FIRST, {}], [SECOND, {}], [FIRST, TOR], [SECOND, TOR], [FIRST, {}],
    ]);
  });

  it('keeps a late rejection from evicting the client for the new timing', async () => {
    const { app, createRpc } = shell();
    const old = pendingRead();
    createRpc.mockReturnValueOnce(old.promise);
    const pending = app.getRpc(CHAIN);
    preference('tor-browser');
    const current = app.getRpc(CHAIN);
    expect(createRpc.mock.calls[0]?.[2]?.openSignal?.aborted).toBe(true);
    old.reject(new Error('obsolete request'));
    await expect(pending).rejects.toThrow('obsolete request');
    expect(await app.getRpc(CHAIN)).toBe(await current);
    expect(createRpc).toHaveBeenCalledTimes(2);
  });

  it('revokes a retained opener and stops a pending handshake when another tab removes the endpoint', async () => {
    preference('tor-browser');
    const { app, createRpc } = shell();
    const old = pendingRead();
    createRpc.mockReturnValueOnce(old.promise);
    const pending = app.getSecondaryRpc(CHAIN);
    localStorage.removeItem(SETTINGS_KEY);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
    expect(createRpc.mock.calls[0]?.[2]?.openSignal?.aborted).toBe(true);
    old.reject(new Error('stale'));
    await expect(pending).rejects.toThrow('stale');
    await expect(app.getRpc(CHAIN)).rejects.toThrow();
    expect(createRpc).toHaveBeenCalledTimes(1);
  });

  it('does not carry a single-provider review over from an unrelated view', async () => {
    localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ requireProxy: true }));
    const { app } = shell();
    const first = await app.getRpc(CHAIN);
    preference('tor-browser');
    await expect(app.getRpc(CHAIN)).resolves.not.toBe(first);
  });

  it('never transfers a scan proxy or an ambiguous preference to a Settings client', async () => {
    const { app, createRpc } = shell();
    localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({
      transport: 'local-proxy', endpoints: { 84532: 'http://127.0.0.1:9876/' }, requireProxy: true,
    }));
    await app.getRpc(CHAIN);
    localStorage.setItem(SCAN_PRIVACY_KEY, '{"transport":"direct","transport":"tor-browser"}');
    await app.getSecondaryRpc(CHAIN);
    expect(createRpc.mock.calls.map(([, url, options]) => [url, timing(options)])).toEqual([
      [FIRST, {}], [SECOND, {}],
    ]);
  });

  it('applies the saved timing to explicit endpoint tests and retains their abort signals', async () => {
    preference('tor-browser');
    const { createRpc } = shell();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByText(/Tor Browser also changes the timing/)).toBeTruthy();
    expect(createRpc).not.toHaveBeenCalled();
    const pending = pendingRead();
    createRpc.mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Test primary RPC for Base Sepolia' }));
    const [, url, options] = createRpc.mock.calls[0]!;
    expect(url).toBe(FIRST);
    expect(timing(options)).toEqual(TOR);
    fireEvent.change(screen.getByLabelText('Base Sepolia RPC URL'), { target: { value: 'https://changed.example/' } });
    expect(options?.openSignal?.aborted).toBe(true);
    await act(async () => { pending.reject(new Error('private endpoint details')); await Promise.resolve(); });
    expect(document.body.textContent).not.toContain('private endpoint details');
    expect(createRpc).toHaveBeenCalledTimes(1);
  });
});
