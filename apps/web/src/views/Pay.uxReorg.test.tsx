// @vitest-environment jsdom
import { ChainAdapterError } from '@ghostpay/chain-adapters';
import { decodeBase64Url, encodeBase64Url, openFragment } from '@ghostpay/invoice-schema';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as common from '../components/Common';
import { linkReplacement } from '../lib/attemptStatus';
import { readAttempts } from '../lib/duplicateAttemptJournal';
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

const TX_HASH = `0x${'9'.repeat(64)}` as const;
const OTHER_BLOCK_HASH = `0x${'f'.repeat(64)}` as const;
const PARENT_HASH = `0x${'0'.repeat(64)}` as const;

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

describe('Pay: HD-6 reorg resolution propagation, C6 P1/P2/P4/P5/H1 UX, and FinalPreview landmark', () => {
  it.each([false, true])('HD-6: withdraws stale inclusion and only issues a new receipt for the current record (superseded %s)', async (superseded) => {
    let blockReads = 0;
    let releaseBlock!: () => void;
    const held = new Promise<void>((resolve) => { releaseBlock = resolve; });
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const wallet = new MockWallet();
    let mode: 'included-100' | 'reorged-pending' | 'reorged-not-found' | 'nonce-consumed' | 're-included-102' = 'included-100';

    const rpc = mockRpc(84532, (method, params) => {
      const sent = wallet.sent;
      switch (method) {
        case 'eth_chainId':
          return '0x14a34';
        case 'eth_getTransactionByHash':
          if (sent === undefined) return null;
          if (mode === 'reorged-not-found' || mode === 'nonce-consumed') return null;
          if (mode === 're-included-102') {
            return {
              hash: TX_HASH, from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'],
              chainId: '0x14a34', nonce: '0x1', blockNumber: '0x66', blockHash: checkoutBlock('0x66').hash,
            };
          }
          return {
            hash: TX_HASH, from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'],
            chainId: '0x14a34', nonce: '0x1', blockNumber: '0x64', blockHash: checkoutBlock('0x64').hash,
          };
        case 'eth_getTransactionReceipt':
          if (sent === undefined || mode === 'reorged-not-found' || mode === 'nonce-consumed') return null;
          if (mode === 're-included-102') return checkoutReceipt(params[0], sent, '0x1', '0x66');
          return checkoutReceipt(params[0], sent, '0x1', '0x64');
        case 'eth_getBlockByNumber': {
          const height = BigInt(String(params[0]));
          if (mode === 'reorged-pending' && height === 100n) {
            return { number: '0x64', hash: OTHER_BLOCK_HASH, parentHash: PARENT_HASH };
          }
          const block = { ...checkoutBlock(height), parentHash: PARENT_HASH };
          // Hold the final canonicality read while a different tab links a cancellation.
          if (superseded && height === 102n && ++blockReads === 2) return held.then(() => block);
          return block;
        }
        case 'eth_blockNumber':
          return mode === 're-included-102' ? '0x66' : '0x64';
        case 'eth_getTransactionCount':
          return mode === 'nonce-consumed' ? '0x2' : '0x1';
        default:
          throw new Error(`unexpected ${method}`);
      }
    });

    const download = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
    vi.spyOn(window, 'confirm').mockReturnValue(true);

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

    const submitted = await screen.findByRole('region', { name: 'Submitted' }, { timeout: 5000 });
    expect(within(submitted).getByText('Status: included in block 100 (not necessarily final yet).')).toBeTruthy();
    expect(within(submitted).getByText(/Independently verified on your RPC/)).toBeTruthy();

    const checkBtn = await screen.findByRole('button', { name: 'Check status on my RPC' });

    // Reorged out but still reported at non-canonical block -> withdraw included status immediately.
    mode = 'reorged-pending';
    await user.click(checkBtn);
    await waitFor(() => {
      expect(screen.queryByText(/^Status: included in block/)).toBeNull();
      expect(within(submitted).queryByText(/Independently verified on your RPC/)).toBeNull();
      expect(within(submitted).getByText(/^Outcome unknown\. Keep tracking this attempt/)).toBeTruthy();
    });

    // Downloaded proof receipt must report unconfirmed once the inclusion is withdrawn.
    await user.click(within(submitted).getByRole('button', { name: 'Download local receipt' }));
    expect(download).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(download.mock.calls[0]?.[1] ?? '{}') as { status?: string };
    expect(saved.status).toBe('unconfirmed');

    // Reorged out and dropped completely -> remains withdrawn.
    mode = 'reorged-not-found';
    await user.click(checkBtn);
    await waitFor(() => {
      expect(screen.queryByText(/^Status: included in block/)).toBeNull();
      expect(within(submitted).getByText(/^Outcome unknown\. Keep tracking this attempt/)).toBeTruthy();
    });

    // Nonce consumed by another transaction -> shows nonce-consumed warning, never included.
    mode = 'nonce-consumed';
    await user.click(checkBtn);
    await waitFor(() => {
      expect(screen.queryByText(/^Status: included in block/)).toBeNull();
      expect(within(submitted).getByText(/account has already used its nonce/)).toBeTruthy();
    });

    // Re-included in a new canonical block -> updates to the new block number.
    mode = 're-included-102';
    await user.click(checkBtn);
    if (superseded) {
      await waitFor(() => expect(blockReads).toBe(2));
      const row = readAttempts().find((entry) => entry.hash === TX_HASH)!;
      expect(row.nonce).toBe(1);
      const cancel = `0x${'8'.repeat(64)}`;
      const other = mockRpc(84532, (method) => {
        if (method === 'eth_chainId') return '0x14a34';
        if (method === 'eth_getTransactionByHash') return {
          hash: cancel, from: row.account, to: row.account, input: '0x', value: '0x0',
          nonce: '0x1', chainId: '0x14a34', blockNumber: null, blockHash: null,
        };
        throw new Error(`unexpected ${method}`);
      });
      const before = rpc.calls.length;
      try {
        await act(async () => { await linkReplacement(row.id, cancel, other); });
        expect(readAttempts().find((entry) => entry.id === row.id)?.replacements).toEqual([cancel]);
      } finally {
        await act(async () => { releaseBlock(); await held; });
      }
      await waitFor(() => expect((checkBtn as HTMLButtonElement).disabled).toBe(false));
      expect(rpc.calls).toHaveLength(before);
      await user.click(within(submitted).getByRole('button', { name: 'Download local receipt' }));
      expect(download).toHaveBeenCalledTimes(2);
      const after = JSON.parse(download.mock.calls[1]?.[1] ?? '{}') as { status?: string };
      expect(after.status).toBe('unconfirmed');
      expect(within(submitted).queryByText(/^Status: included in block/)).toBeNull();
      expect(within(submitted).queryByText(/Independently verified on your RPC/)).toBeNull();
    } else {
      await waitFor(() => {
        expect(within(submitted).getByText('Status: included in block 102 (not necessarily final yet).')).toBeTruthy();
      });
    }

    // Safety guard: never auto-resubmit.
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it('C6 P1/P2 + FinalPreview landmark: moves focus to step headings (never Send) and scrolls Submitted into view', async () => {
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

  it('C6 P1: scrolls and focuses the rejection notice after wallet rejects (never focusing Send or jumping to header)', async () => {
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

  it('C6 P1/P2: works cleanly when scrollIntoView is absent in jsdom', async () => {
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

  it('C6 P4: hides "Reading invoice…" while waiting for an invoice passphrase', async () => {
    generateSession();
    const created = await buildInvoiceLink({ ...BASE_FORM, memo: 'private note', passphrase: 'cedar orbit velvet lantern meadow' }, 'https://app.test/', NOW);
    expect((await openFragment(created.fragment)).status).toBe('needsPassphrase');
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    setHash(created.fragment);
    renderApp(makeServices({ loadManifest: loaded(84532) }));

    expect(await screen.findByText('Passphrase-protected invoice')).toBeTruthy();
    expect(screen.queryByText('Reading invoice…')).toBeNull();
  });

  it('C6 P5: unreachable RPC error keeps RPC_FAILURE code, names Settings, and never leaks the endpoint URL', async () => {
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

  it('C6 H1: scrolls rejected pasted input and tampered invalid-signature notices into view', async () => {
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
