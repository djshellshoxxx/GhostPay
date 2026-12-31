// @vitest-environment jsdom
import { ChainAdapterError, RpcHttpError, createClient, findChain } from '@ghostpay/chain-adapters';
import { decodeBase64Url, encodeBase64Url, openFragment } from '@ghostpay/invoice-schema';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildInvoiceLink } from '../lib/invoiceCreate';
import type { Services } from '../lib/services';
import { clearSession, generateSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { WalletInfo } from '../lib/wallet';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { BASE_FORM, NOW, makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { makeServices, renderApp, setHash } from '../test/render';
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';

const loaded = (id: number): Services['loadManifest'] => () => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const walletInfo = (w: MockWallet): WalletInfo => ({ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: w });

useAutoApprovedWalletDisclosures();

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  clearSession();
});

function installScrollSpy(): ReturnType<typeof vi.fn<(options?: boolean | ScrollIntoViewOptions) => void>> {
  const spy = vi.fn<(options?: boolean | ScrollIntoViewOptions) => void>();
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: spy });
  return spy;
}

describe('Pay: focus and scroll follow each checkout step', () => {
  it('moves focus to the heading of each step, never to Send, and scrolls Submitted into view', async () => {
    const scrollSpy = installScrollSpy();
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const wallet = new MockWallet();
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_getTransactionByHash') {
        const s = wallet.sent;
        return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
      }
      if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
      if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], wallet.sent);
      return '0x';
    });

    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    setHash(fragment);
    renderApp(makeServices({
      loadManifest: loaded(84532),
      createRpc: () => Promise.resolve(withManifestChain(rpc)),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    const walletHeading = await screen.findByRole('heading', { level: 3, name: 'Wallet' });
    await waitFor(() => { expect(document.activeElement).toBe(walletHeading); });

    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await screen.findByRole('button', { name: 'Prepare payment' });
    await waitFor(() => { expect(document.activeElement).toBe(walletHeading); });

    await user.click(screen.getByRole('button', { name: 'Prepare payment' }));
    const finalRegion = await screen.findByRole('region', { name: 'Final check before your wallet' });
    const finalHeading = within(finalRegion).getByRole('heading', { level: 3, name: 'Final check before your wallet' });
    await waitFor(() => { expect(document.activeElement).toBe(finalHeading); });
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Send payment in my wallet' }));

    scrollSpy.mockClear();
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    const submittedHeading = await screen.findByRole('heading', { level: 3, name: 'Submitted' }, { timeout: 5000 });
    await waitFor(() => { expect(document.activeElement).toBe(submittedHeading); });
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' });
  });

  it('shows and focuses the refusal after the wallet rejects, not Send and not the page header', async () => {
    const scrollSpy = installScrollSpy();
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const wallet = new MockWallet({ rejectSend: true });
    const rpc = mockRpc(84532, (method) => method === 'eth_chainId' ? '0x14a34' : '0x');

    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    setHash(fragment);
    renderApp(makeServices({
      loadManifest: loaded(84532),
      createRpc: () => Promise.resolve(withManifestChain(rpc)),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('region', { name: 'Final check before your wallet' });

    scrollSpy.mockClear();
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    const rejected = await screen.findByText('You rejected the request in your wallet.');
    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' });
      expect(document.activeElement?.contains(rejected)).toBe(true);
    });
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    expect(document.activeElement).not.toBe(document.querySelector('header h1'));
  });

  it('still moves focus when the browser has no scrollIntoView', async () => {
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const wallet = new MockWallet();
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_getTransactionByHash') {
        const s = wallet.sent;
        return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
      }
      if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
      if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], wallet.sent);
      return '0x';
    });

    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    setHash(fragment);
    renderApp(makeServices({
      loadManifest: loaded(84532),
      createRpc: () => Promise.resolve(withManifestChain(rpc)),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await user.click(await screen.findByRole('button', { name: 'Send payment in my wallet' }));
    const submittedHeading = await screen.findByRole('heading', { level: 3, name: 'Submitted' }, { timeout: 5000 });
    await waitFor(() => { expect(document.activeElement).toBe(submittedHeading); });
  });

  it('does not say "Reading invoice…" while it waits for the invoice passphrase', async () => {
    generateSession();
    const created = await buildInvoiceLink({ ...BASE_FORM, memo: 'private note', passphrase: 'cedar orbit velvet lantern meadow' }, 'https://app.test/', NOW);
    expect((await openFragment(created.fragment)).status).toBe('needsPassphrase');
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    setHash(created.fragment);
    renderApp(makeServices({ loadManifest: loaded(84532) }));

    expect(await screen.findByText('Passphrase-protected invoice')).toBeTruthy();
    expect(screen.queryByText('Reading invoice…')).toBeNull();
  });

  it('names Settings when the RPC cannot be reached, without showing its address', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const secretUrl = 'https://secret-rpc.example/key-12345';
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': secretUrl } }));
    setHash(fragment);
    renderApp(makeServices({
      loadManifest: loaded(84532),
      createRpc: () => Promise.reject(new ChainAdapterError('RPC_FAILURE', `failed reaching ${secretUrl}`)),
    }));

    const alert = await screen.findByRole('alert');
    await waitFor(() => { expect(alert.textContent).toMatch(/RPC_FAILURE/); });
    expect(alert.textContent).toMatch(/Settings/i);
    expect(alert.textContent).not.toContain(secretUrl);
    expect(alert.textContent).not.toContain('key-12345');
  });

  it('adds the manifest sentence once to a transport failure that says what happened', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    setHash(fragment);
    renderApp(makeServices({
      loadManifest: loaded(84532),
      createRpc: () => createClient(findChain(84532)!, 'https://rpc.test', { retries: 0, transport: { send: () => Promise.reject(new RpcHttpError(503)) } }),
    }));

    const alert = await screen.findByRole('alert');
    await waitFor(() => { expect(alert.textContent).toMatch(/HTTP 503.*The contracts could not be read from your RPC/); });
    expect(alert.textContent?.match(/The contracts could not be read/g)).toHaveLength(1);
    expect(alert.textContent).not.toMatch(/safety check/);
  });

  it('scrolls a refused paste and an invalid signature into view', async () => {
    const scrollSpy = installScrollSpy();
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const user = userEvent.setup();
    renderApp(makeServices({ loadManifest: loaded(84532) }));

    await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Pay' }));
    await user.type(screen.getByLabelText(/Paste/), 'not an invoice');
    scrollSpy.mockClear();
    await user.click(screen.getByRole('button', { name: 'Read invoice' }));
    await screen.findByText('Invoice rejected');
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' });

    const prefix = '#gpi=v1.';
    const raw = new TextDecoder().decode(decodeBase64Url(fragment.slice(prefix.length)));
    const tampered = `${prefix}${encodeBase64Url(new TextEncoder().encode(raw.replace('Consulting', 'Forksultng')))}`;
    scrollSpy.mockClear();
    window.history.replaceState(null, '', `/${tampered}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await screen.findByText('The invoice signature is INVALID. Do not pay.');
    await waitFor(() => { expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' }); });
  });
});
