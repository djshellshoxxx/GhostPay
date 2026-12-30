// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as common from '../components/Common';
import type { Services } from '../lib/services';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { WalletInfo } from '../lib/wallet';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { makeParsed } from '../test/invoiceFixtures';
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
  clearSession();
});

/** What the payer's RPC says about the payment. */
type Chain = 'block 100' | 'block 100 replaced' | 'gone' | 'nonce used' | 'no answer' | 'block 102';

it('HD-6: a finished payment follows a later status check instead of its first result', async () => {
  const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
  const wallet = new MockWallet();
  let chain: Chain = 'block 100';
  const rpc = mockRpc(84532, (method, params) => {
    const sent = wallet.sent;
    const height = chain === 'block 102' ? '0x66' : '0x64';
    const missing = sent === undefined || chain === 'gone' || chain === 'nonce used';
    switch (method) {
      case 'eth_chainId': return '0x14a34';
      case 'eth_getTransactionByHash':
        if (chain === 'no answer') throw new Error('RPC is down');
        return missing ? null : {
          hash: TX_HASH, from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'],
          chainId: '0x14a34', nonce: '0x1', blockNumber: height, blockHash: checkoutBlock(height).hash,
        };
      case 'eth_getTransactionReceipt': return missing ? null : checkoutReceipt(params[0], sent, '0x1', height);
      case 'eth_getBlockByNumber': {
        const block = checkoutBlock(params[0]);
        return { ...block, parentHash: PARENT_HASH, ...(chain === 'block 100 replaced' && block.number === '0x64' ? { hash: OTHER_BLOCK_HASH } : {}) };
      }
      case 'eth_blockNumber': return height;
      case 'eth_getTransactionCount': return chain === 'nonce used' ? '0x2' : '0x1';
      default: throw new Error(`unexpected ${method}`);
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

  const done = within(await screen.findByRole('region', { name: 'Submitted' }, { timeout: 5000 }));
  const inBlock100 = 'Status: included in block 100 (not necessarily final yet).';
  const included = (): HTMLElement | null => done.queryByText(/^Status: included in block/);
  const verified = (): HTMLElement | null => done.queryByText(/Independently verified on your RPC/);
  const receiptStatus = async (): Promise<unknown> => {
    await user.click(done.getByRole('button', { name: 'Download local receipt' }));
    return (JSON.parse(download.mock.lastCall?.[1] ?? '{}') as { status?: string }).status;
  };
  const check = async (next: Chain): Promise<void> => {
    chain = next;
    const button = await screen.findByRole('button', { name: 'Check status on my RPC' });
    const asked = rpc.calls.length;
    await user.click(button);
    await waitFor(() => {
      expect(rpc.calls.length).toBeGreaterThan(asked);
      expect((button as HTMLButtonElement).disabled).toBe(false);
    });
  };
  expect(done.getByText(inBlock100)).toBeTruthy();
  expect(verified()).not.toBeNull();
  expect(await receiptStatus()).toBe('included');

  // An RPC without an answer is no evidence against the payment.
  await check('no answer');
  expect(done.getByText(inBlock100)).toBeTruthy();
  expect(await receiptStatus()).toBe('included');

  // The block was replaced: neither the page nor a new receipt may still say "included".
  await check('block 100 replaced');
  expect(included()).toBeNull();
  expect(verified()).toBeNull();
  expect(done.getByText(/^Outcome unknown\. Keep tracking this attempt/)).toBeTruthy();
  expect(await receiptStatus()).toBe('unconfirmed');

  // Still no answer: the withdrawn result does not come back by itself.
  await check('no answer');
  expect(included()).toBeNull();

  await check('gone');
  expect(included()).toBeNull();
  expect(done.getByText(/^Outcome unknown\. Keep tracking this attempt/)).toBeTruthy();

  await check('nonce used');
  expect(included()).toBeNull();
  expect(done.getByText(/account has already used its nonce/)).toBeTruthy();

  await check('block 102');
  expect(done.getByText('Status: included in block 102 (not necessarily final yet).')).toBeTruthy();
  expect(verified()).not.toBeNull();
  expect(await receiptStatus()).toBe('included');

  // A status check never sends anything.
  expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
}, 30_000);
