// @vitest-environment jsdom
import { ERC6538_ENTRY_TYPEHASH, metaAddressToRegistryBytes } from '@ghostpay/chain-adapters';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { encodeAbiParameters, keccak256, toBytes } from 'viem/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyAppLock } from '../../lib/appLock';
import { clearSession, generateSession } from '../../lib/session';
import { SETTINGS_KEY } from '../../lib/settings';
import type { WalletInfo } from '../../lib/wallet';
import { generateWaivedSession } from '../../test/keys';
import { mockRpc } from '../../test/mockRpc';
import { MockWallet } from '../../test/mockWallet';
import { makeServices, renderApp } from '../../test/render';
import { useAutoApprovedWalletDisclosures } from '../../test/walletDisclosure';

useAutoApprovedWalletDisclosures();

const SEPOLIA = 11155111;
const TYPEHASH_CALL = keccak256(toBytes('ERC6538REGISTRY_ENTRY_TYPE_HASH()')).slice(0, 10);
const PAYEE_ADDRESS = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const walletInfo = (wallet: MockWallet): WalletInfo => ({ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: wallet });

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  clearSession();
  vi.restoreAllMocks();
});

async function openRegistry(services = makeServices(), withRpc = true): Promise<ReturnType<typeof userEvent.setup>> {
  if (withRpc) window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { [String(SEPOLIA)]: 'https://rpc.test' } }));
  const user = userEvent.setup();
  renderApp(services);
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Public registry' }));
  return user;
}

function registryRpc(wallet: MockWallet, stored = '0x') {
  return mockRpc(SEPOLIA, (method, params) => {
    if (method === 'eth_getCode') return '0x6001';
    if (method === 'eth_call') {
      const call = params[0] as { data: string };
      return call.data === TYPEHASH_CALL ? ERC6538_ENTRY_TYPEHASH : stored === '0x' ? encodeAbiParameters([{ type: 'bytes' }], ['0x']) : stored;
    }
    if (method === 'eth_getTransactionByHash') {
      const sent = wallet.sent;
      return sent === undefined ? null : { hash: params[0], from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'], chainId: `0x${SEPOLIA.toString(16)}` };
    }
    throw new Error(`unexpected ${method}`);
  });
}

describe('RegistryView UX and accessibility regressions', () => {
  it('submits payee lookup on Enter inside a .stack form and wraps lookup and copy buttons in .actions', async () => {
    const meta = generateSession().metaAddress;
    clearSession();
    const stored = encodeAbiParameters([{ type: 'bytes' }], [metaAddressToRegistryBytes(meta)]);
    const createRpc = vi.fn(() => Promise.resolve(registryRpc(new MockWallet(), stored)));
    const user = await openRegistry(makeServices({ createRpc }));

    const input = screen.getByLabelText(/Wallet address/);
    const lookupButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Look up' });
    const form = input.closest('form');
    expect(form).not.toBeNull();
    expect(form?.classList.contains('stack')).toBe(true);
    expect(form?.getAttribute('autocomplete')).toBe('off');
    expect(lookupButton.type).toBe('submit');
    expect(lookupButton.closest('form')).toBe(form);
    expect(lookupButton.closest('.actions')).not.toBeNull();

    // Pressing Enter while blank does not trigger RPC lookup.
    await user.click(input);
    await user.keyboard('{Enter}');
    expect(createRpc).not.toHaveBeenCalled();

    // Pressing Enter with an address submits the lookup form.
    await user.type(input, `${PAYEE_ADDRESS}{Enter}`);
    expect(await screen.findByRole('heading', { level: 4, name: 'Read-only call (nothing is sent from your wallet)' })).toBeTruthy();
    expect(screen.getAllByText(meta).length).toBeGreaterThan(0);
    expect(createRpc).toHaveBeenCalledTimes(1);

    const copyButton = screen.getByRole('button', { name: 'Copy scanned public meta-address' });
    expect(copyButton.closest('.actions')).not.toBeNull();
  });

  it('offers a Set up payment keys CTA in the empty no-keys state that opens Seller keys', async () => {
    const user = await openRegistry();
    expect(screen.getByText(/Load or generate keys under Seller keys first/)).toBeTruthy();

    const setupButton = screen.getByRole('button', { name: 'Set up payment keys' });
    expect(setupButton.closest('.actions')).not.toBeNull();

    await user.click(setupButton);
    expect(await screen.findByRole('heading', { level: 2, name: 'Seller keys' })).toBeTruthy();
  });

  it('disables Clear scanned preview when empty and enables/resets across input, error, preview, chain, session, and app lock', async () => {
    const validMeta = generateSession().metaAddress;
    clearSession();
    const user = await openRegistry();

    const getClearButton = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name: 'Clear scanned preview' });
    expect(getClearButton().closest('.actions')).not.toBeNull();
    expect(getClearButton().disabled).toBe(true);

    // Typing input enables Clear; clicking Clear resets input and disables Clear again.
    await user.type(screen.getByLabelText('Or paste QR text'), 'draft');
    expect(getClearButton().disabled).toBe(false);
    await user.click(getClearButton());
    expect(screen.getByLabelText<HTMLTextAreaElement>('Or paste QR text').value).toBe('');
    expect(getClearButton().disabled).toBe(true);

    // Invalid pasted QR produces an error and keeps Clear enabled until cleared.
    await user.type(screen.getByLabelText('Or paste QR text'), 'not-a-meta-address');
    await user.click(screen.getByRole('button', { name: 'Use pasted text' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(getClearButton().disabled).toBe(false);
    await user.click(getClearButton());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(getClearButton().disabled).toBe(true);

    // Valid scanned preview wraps CopyButton in .actions and resets Clear on network change.
    await user.type(screen.getByLabelText('Or paste QR text'), validMeta);
    await user.click(screen.getByRole('button', { name: 'Use pasted text' }));
    expect(await screen.findByText('Scanned public meta-address (untrusted)')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy scanned public meta-address' }).closest('.actions')).not.toBeNull();
    expect(getClearButton().disabled).toBe(false);
    await user.selectOptions(screen.getByLabelText('Network'), '84532');
    expect(screen.queryByText('Scanned public meta-address (untrusted)')).toBeNull();
    expect(getClearButton().disabled).toBe(true);

    // Session change resets Clear back to disabled.
    await user.type(screen.getByLabelText('Or paste QR text'), 'draft-before-session');
    expect(getClearButton().disabled).toBe(false);
    act(() => { generateWaivedSession(); });
    await waitFor(() => { expect(getClearButton().disabled).toBe(true); });

    // App lock (walletPrivacy reset) resets Clear back to disabled even when CameraImporter also observes lock.
    await user.type(screen.getByLabelText('Or paste QR text'), 'draft-before-lock');
    expect(getClearButton().disabled).toBe(false);
    act(() => { notifyAppLock('manual'); });
    await waitFor(() => { expect(getClearButton().disabled).toBe(true); });
  });

  it('sets aria-busy on Look up, Review publish, Review clear, and Publish buttons while work is in flight', async () => {
    generateWaivedSession();
    let releaseLookup: (() => void) | undefined;
    let holdCode = true;
    let releaseSend: (() => void) | undefined;
    let holdSend = false;

    const wallet = new MockWallet({ chainId: SEPOLIA });
    const baseRequest = wallet.request.bind(wallet);
    vi.spyOn(wallet, 'request').mockImplementation(async (args) => {
      if (holdSend && args.method === 'eth_sendTransaction') {
        holdSend = false;
        await new Promise<void>((resolve) => { releaseSend = resolve; });
      }
      return baseRequest(args);
    });

    const rpc = mockRpc(SEPOLIA, async (method, params) => {
      if (method === 'eth_getCode') {
        if (holdCode) {
          holdCode = false;
          await new Promise<void>((resolve) => { releaseLookup = resolve; });
        }
        return '0x6001';
      }
      if (method === 'eth_call') {
        const call = params[0] as { data: string };
        return call.data === TYPEHASH_CALL ? ERC6538_ENTRY_TYPEHASH : encodeAbiParameters([{ type: 'bytes' }], ['0x']);
      }
      if (method === 'eth_getTransactionByHash') {
        const sent = wallet.sent;
        return sent === undefined ? null : { hash: params[0], from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'], chainId: `0x${SEPOLIA.toString(16)}` };
      }
      throw new Error(`unexpected ${method}`);
    });

    const user = await openRegistry(makeServices({
      createRpc: () => Promise.resolve(rpc),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));

    // Lookup button aria-busy during pending RPC lookup.
    const lookupButton = screen.getByRole('button', { name: 'Look up' });
    expect(lookupButton.getAttribute('aria-busy')).toBe('false');
    await user.type(screen.getByLabelText(/Wallet address/), `${PAYEE_ADDRESS}{Enter}`);
    await waitFor(() => { expect(releaseLookup).toBeTypeOf('function'); });
    expect(lookupButton.getAttribute('aria-busy')).toBe('true');
    await act(async () => { releaseLookup?.(); await Promise.resolve(); });
    await waitFor(() => { expect(lookupButton.getAttribute('aria-busy')).toBe('false'); });

    // Connect wallet and check Find wallets .actions wrapper.
    await user.click(screen.getByRole('checkbox'));
    const findWalletsButton = screen.getByRole('button', { name: 'Find wallets' });
    expect(findWalletsButton.closest('.actions')).not.toBeNull();
    await user.click(findWalletsButton);
    await user.click(await screen.findByRole('button', { name: 'Connect Mock Wallet' }));

    // Review publish and Review clear aria-busy during RPC verification.
    const reviewPublishButton = await screen.findByRole('button', { name: 'Review publish transaction' });
    const reviewClearButton = screen.getByRole('button', { name: 'Review clear transaction' });
    expect(reviewPublishButton.getAttribute('aria-busy')).toBe('false');
    expect(reviewClearButton.getAttribute('aria-busy')).toBe('false');

    holdCode = true;
    releaseLookup = undefined;
    await user.click(reviewPublishButton);
    await waitFor(() => { expect(releaseLookup).toBeTypeOf('function'); });
    expect(reviewPublishButton.getAttribute('aria-busy')).toBe('true');
    expect(reviewClearButton.getAttribute('aria-busy')).toBe('true');
    await act(async () => { releaseLookup?.(); await Promise.resolve(); });

    // Publish submit button aria-busy and .actions wrapper during wallet send.
    const publishButton = await screen.findByRole('button', { name: 'Publish to registry' });
    expect(publishButton.closest('.actions')).not.toBeNull();
    expect(publishButton.getAttribute('aria-busy')).toBe('false');

    holdSend = true;
    await user.click(publishButton);
    await waitFor(() => { expect(releaseSend).toBeTypeOf('function'); });
    expect(publishButton.getAttribute('aria-busy')).toBe('true');
    await act(async () => { releaseSend?.(); await Promise.resolve(); });
    expect(await screen.findByText(/same transaction you reviewed/)).toBeTruthy();
  });

  it('moves keyboard focus to the Transaction review heading when a publish or clear review opens', async () => {
    generateWaivedSession();
    const wallet = new MockWallet({ chainId: SEPOLIA });
    const user = await openRegistry(makeServices({
      createRpc: () => Promise.resolve(registryRpc(wallet)),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));

    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Find wallets' }));
    await user.click(await screen.findByRole('button', { name: 'Connect Mock Wallet' }));

    await user.click(await screen.findByRole('button', { name: 'Review publish transaction' }));
    const publishHeading = await screen.findByRole('heading', { level: 4, name: 'Transaction review' });
    expect(publishHeading.getAttribute('tabindex')).toBe('-1');
    await waitFor(() => { expect(document.activeElement).toBe(publishHeading); });

    // Re-open with Review clear transaction and verify focus lands on Transaction review again.
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Find wallets' }));
    await user.click(await screen.findByRole('button', { name: 'Connect Mock Wallet' }));
    await user.click(await screen.findByRole('button', { name: 'Review clear transaction' }));
    const clearHeading = await screen.findByRole('heading', { level: 4, name: 'Transaction review' });
    expect(clearHeading.getAttribute('tabindex')).toBe('-1');
    await waitFor(() => { expect(document.activeElement).toBe(clearHeading); });
  });
});
