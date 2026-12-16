// @vitest-environment jsdom
// W4 / B4.3: what Settings tells a person whose RPC test fails the way a slow, rate limited or filtered network fails,
// and what it says about the two RPC URL shapes that need a word: wss:// (accepted, never usable) and a URL that may
// carry an access key. Node/jsdom only: NOT Tor Browser evidence.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChainAdapterError, type RpcFailureInfo } from '@ghostpay/chain-adapters';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS_KEY } from '../lib/settings';
import { mockRpc } from '../test/mockRpc';
import { makeServices, renderApp } from '../test/render';

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});
afterEach(() => { vi.useRealTimers(); });

const SECRET_URL = 'https://rpc.example.org/v2/SECRET-ACCESS-KEY-123';

function transportFailure(info: Partial<RpcFailureInfo> & Pick<RpcFailureInfo, 'kind'>): ChainAdapterError {
  return new ChainAdapterError('RPC_FAILURE', `transport failure at ${SECRET_URL}`, { failure: { attempts: 1, outcomeUnknown: false, ...info } });
}

async function open(services = makeServices()): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  renderApp(services);
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Settings' }));
  return user;
}

const describedText = (input: HTMLElement): string => (input.getAttribute('aria-describedby') ?? '').split(' ')
  .map((id) => document.getElementById(id)?.textContent ?? '').join(' ');

describe('Settings RPC test under network trouble', () => {
  it.each([
    ['a timeout', { kind: 'timeout' as const }, /did not answer in time/],
    ['a dropped connection', { kind: 'network' as const }, /cannot tell a DNS failure, a refused connection/],
    ['a rate limit with a wait', { kind: 'rate-limited' as const, httpStatus: 429, retryAfterMs: 90_000 }, /Wait 90 seconds before trying again/],
    ['a rate limit without a wait', { kind: 'rate-limited' as const, httpStatus: 429 }, /limiting requests\. Wait a while/],
    ['a long rate limit', { kind: 'rate-limited' as const, httpStatus: 429, retryAfterMs: 600_000 }, /Wait 10 minutes/],
    ['a server error', { kind: 'http' as const, httpStatus: 502 }, /answered with an error \(HTTP 502\)/],
    ['a block page', { kind: 'invalid-response' as const }, /block page, a captcha or a proxy error page/],
  ])('says what happened after %s, without the URL or any code', async (_name, info, expected) => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': SECRET_URL } }));
    const user = await open(makeServices({ createRpc: () => Promise.reject(transportFailure(info)) }));
    await user.click(screen.getByRole('button', { name: 'Test Base Sepolia' }));
    const status = (await screen.findAllByRole('status')).map((n) => n.textContent ?? '').join(' ');
    await waitFor(() => { expect(document.body.textContent).toMatch(expected); });
    expect(status).not.toMatch(/safety check/);
    expect(document.body.textContent).not.toMatch(/Failed: the endpoint is unreachable/);
    expect(document.body.textContent).not.toContain('RPC_FAILURE');
    expect(within(document.body).queryByText(/SECRET-ACCESS-KEY/)).toBeNull();
  });

  it('keeps the existing wording when the node answered with a JSON-RPC error or the chain is wrong', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.example' } }));
    let next: ChainAdapterError = transportFailure({ kind: 'rpc-error' });
    const user = await open(makeServices({ createRpc: () => Promise.reject(next) }));
    await user.click(screen.getByRole('button', { name: 'Test Base Sepolia' }));
    expect(await screen.findByText(/unreachable or reports a different chain/)).toBeTruthy();
    next = new ChainAdapterError('CHAIN_MISMATCH', 'x');
    await user.click(screen.getByRole('button', { name: 'Test Base Sepolia' }));
    await waitFor(() => { expect(screen.getByText(/unreachable or reports a different chain/)).toBeTruthy(); });
  });

  it('still reports a successful test', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.example' } }));
    const user = await open(makeServices({ createRpc: () => Promise.resolve(mockRpc(84532, () => '0x')) }));
    await user.click(screen.getByRole('button', { name: 'Test Base Sepolia' }));
    expect(await screen.findByText(/Connected\. The endpoint reports the expected chain id/)).toBeTruthy();
  });

  it('adds the slow hint to the status line after a long wait, and removes it with the answer', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.example' } }));
    vi.useFakeTimers();
    let settle: (rpc: ReturnType<typeof mockRpc>) => void = () => undefined;
    renderApp(makeServices({ createRpc: () => new Promise((resolve) => { settle = resolve; }) }));
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Test Base Sepolia' }));
    const line = (): string => screen.getAllByRole('status').map((n) => n.textContent ?? '').join(' | ');
    expect(line()).toMatch(/Checking…/);
    expect(line()).not.toMatch(/Still working/);
    act(() => { vi.advanceTimersByTime(8_000); });
    expect(line()).toMatch(/Checking….*Still working\. Requests can take longer on slow connections, including Tor\./);
    await act(async () => { settle(mockRpc(84532, () => '0x')); await Promise.resolve(); });
    expect(line()).toMatch(/Connected/);
    expect(line()).not.toMatch(/Still working/);
  });
});

describe('Settings wss:// and URL-key disclosures', () => {
  it('explains next to the field that wss:// is accepted but cannot be used, and still lets it be saved', async () => {
    const user = await open();
    const input = screen.getByLabelText('Base Sepolia RPC URL');
    expect(describedText(input)).not.toMatch(/wss:\/\/ is accepted/);
    await user.type(input, 'wss://rpc.example.org/ws');
    expect(describedText(input)).toMatch(/wss:\/\/ is accepted in this field, but this app contacts RPC endpoints over https:\/\/ only/);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(JSON.parse(window.localStorage.getItem(SETTINGS_KEY) ?? '{}')).toMatchObject({ rpcUrls: { '84532': 'wss://rpc.example.org/ws' } });
    await user.clear(input);
    await user.type(input, 'https://rpc.example.org');
    expect(describedText(input)).not.toMatch(/wss:\/\/ is accepted/);
  });

  it('keeps the second endpoint hint and adds the wss notice to it', async () => {
    const user = await open();
    const input = screen.getByLabelText('Base Sepolia second RPC URL (optional)');
    await user.type(input, 'wss://other.example.org');
    const text = describedText(input);
    expect(text).toMatch(/A different provider\./);
    expect(text).toMatch(/wss:\/\/ is accepted in this field/);
  });

  it('answers a test of a wss:// URL with the wss explanation, not "unreachable"', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'wss://rpc.example.org/ws' } }));
    const user = await open(makeServices({ createRpc: () => Promise.reject(new ChainAdapterError('RPC_URL_REJECTED', 'fetch transport needs http(s)')) }));
    await user.click(screen.getByRole('button', { name: 'Test Base Sepolia' }));
    await waitFor(() => { expect(screen.getAllByRole('status').map((n) => n.textContent).join(' ')).toMatch(/wss:\/\/ is accepted in this field/); });
    expect(document.body.textContent).not.toMatch(/Failed: the endpoint is unreachable/);
  });

  it('says that an access key in the URL is stored in plain text and identifies the account even over Tor', async () => {
    await open();
    const hint = screen.getByText(/If your provider puts an access key in the URL/);
    expect(hint.textContent).toMatch(/it is saved here in plain text and sent to the provider with every request/);
    expect(hint.textContent).toMatch(/an access key still identifies your account to it/);
    expect(hint.textContent).not.toMatch(/anonymous|anonymi[sz]e|untraceable|secure/i);
  });
});
