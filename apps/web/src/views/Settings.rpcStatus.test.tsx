// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createClient } from '@ghostpay/chain-adapters';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SETTINGS_KEY } from '../lib/settings';
import { makeServices, renderApp } from '../test/render';

const TEST = 'Test primary RPC for Base Sepolia';
const BODY = 'private provider details';

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.example/v2/provider-key' } }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const http = (status: number, headers: Record<string, string> = {}) => (): Promise<Response> => Promise.resolve(new Response(BODY, { status, headers }));

it.each([
  ['a wait in seconds', http(429, { 'retry-after': '45' }), 'Failed: the RPC provider is limiting requests. Wait 45 seconds before trying again.'],
  ['a wait in minutes', http(429, { 'retry-after': '121' }), 'Failed: the RPC provider is limiting requests. Wait 3 minutes before trying again.'],
  ['a rate limit without a usable wait', http(429, { 'retry-after': 'later' }), 'Failed: the RPC provider is limiting requests. Wait a while before trying again.'],
  ['an HTTP error', http(401), 'Failed: the RPC endpoint answered with an error (HTTP 401). Check the URL or try another provider.'],
  ['a page that is not JSON-RPC', http(200), /^Failed: the RPC endpoint answered, but not with a usable RPC response\./],
  ['a lost connection', () => Promise.reject(new TypeError(BODY)), /^Failed: the RPC endpoint could not be reached\./],
  ['no answer', (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => { reject(new Error(BODY)); });
  }), /^Failed: the RPC endpoint did not answer in time\./],
])('says why an RPC test failed after %s, without the URL, key or response', async (_name, respond, message) => {
  const user = userEvent.setup();
  const { container } = renderApp(makeServices({
    createRpc: (chain, url, options) => createClient(chain, url, { ...options, timeoutMs: 20, baseDelayMs: 0 }),
  }));
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Settings' }));
  vi.stubGlobal('fetch', respond);
  await user.click(screen.getByRole('button', { name: TEST }));
  expect(await screen.findByText(message)).toBe(screen.getByRole('status', { name: TEST }));
  expect(container.textContent).not.toMatch(/provider-key|private provider details/);
});
