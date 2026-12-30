// @vitest-environment jsdom
import { createClient } from '@ghostpay/chain-adapters';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as common from '../components/Common';
import { readAttempts } from '../lib/duplicateAttemptJournal';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { makeServices, renderApp, setHash } from '../test/render';
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';

const HASH = `0x${'9'.repeat(64)}`;
const CHAIN = '0x14a34';
const OTHER = '0xaa36a7';

useAutoApprovedWalletDisclosures();
beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});
afterEach(() => {
  cleanup();
  clearSession();
  vi.restoreAllMocks();
});

type Change = 'before-send' | 'simulation' | 'wallet' | 'transaction' | 'header' | 'recheck' | 'final-header' |
  'missing-sender' | 'missing-event' | 'different-data' | 'complete';

// The client handshake, wallet and cached transaction all say Base Sepolia, including after a backend switch.
async function prepare(change: Change) {
  const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
  let network = CHAIN;
  let checking = false;
  let headers = 0;
  const wallet = new MockWallet({ mutateTx(tx) {
    if (change === 'wallet') network = OTHER;
    return tx;
  } });
  const calls: string[] = [];
  const initiallyPending = ['missing-sender', 'missing-event', 'different-data', 'complete'].includes(change);
  const rpc = withManifestChain(mockRpc(84532, (method, params) => {
    const sent = wallet.sent;
    const pending = initiallyPending && !checking;
    switch (method) {
      case 'eth_chainId': return network;
      case 'eth_call':
        if (change === 'simulation') network = OTHER;
        return '0x';
      case 'eth_getTransactionByHash':
        if (sent === undefined) return null;
        if (change === 'transaction') network = OTHER;
        return {
          hash: HASH, from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'],
          chainId: CHAIN, nonce: '0x1', blockNumber: pending ? null : '0x64', blockHash: pending ? null : checkoutBlock(100n).hash,
        };
      case 'eth_getTransactionReceipt': {
        const r = checkoutReceipt(params[0], sent);
        if (pending || r === null) return null;
        if (change === 'missing-sender') return { ...r, from: undefined };
        if (change === 'missing-event') return { ...r, logs: [] };
        if (change === 'different-data') return { ...r, logs: r.logs.map((log) => ({ ...log, data: '0x1234' })) };
        return r;
      }
      case 'eth_getBlockByNumber':
        if (sent !== undefined && (change === 'header' || (change === 'final-header' && checking && ++headers === 2))) network = OTHER;
        return { ...checkoutBlock(params[0]), parentHash: `0x${'0'.repeat(64)}` };
      case 'eth_blockNumber': return '0x65';
      default: throw new Error(`unexpected ${method}`);
    }
  }));
  const download = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
  setHash(fragment);
  renderApp(makeServices({
    loadManifest: () => Promise.resolve({ status: 'loaded', manifest: backedManifest(84532) }),
    discoverWallets: () => Promise.resolve([{ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: wallet }]),
    createRpc: (chain, url) => createClient(chain, url, { retries: 0, transport: {
      async send(_url, body) {
        const { method, params, id } = JSON.parse(body) as { method: string; params: unknown[]; id: number };
        calls.push(method);
        return JSON.stringify({ id, jsonrpc: '2.0', result: await rpc.request(method, params) });
      },
    } }),
  }));
  const user = userEvent.setup();
  for (const name of ['Continue', /Connect Mock Wallet/, 'Prepare payment']) await user.click(await screen.findByRole('button', { name }));
  const send = await screen.findByRole('button', { name: 'Send payment in my wallet' });
  calls.length = 0;
  if (change === 'before-send') network = OTHER;
  await user.click(send);
  const check = async (): Promise<void> => {
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Check status on my RPC' });
    calls.length = 0;
    if (change === 'recheck') network = OTHER;
    checking = true;
    await user.click(button);
    await waitFor(() => expect(button.disabled).toBe(false));
  };
  return { user, check, calls, download, sends: () => wallet.calls.filter((c) => c.method === 'eth_sendTransaction') };
}

// The independent checkout groups the result under a heading inside its own panel.
async function paymentPanel(name: string): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', { name });
  const panel = heading.closest<HTMLElement>('.panel');
  if (panel === null) throw new Error('Missing checkout result panel');
  return panel;
}

it.each(['before-send', 'simulation'] as const)('refuses a switch at %s before reserving or dispatching', async (change) => {
  const { sends, calls } = await prepare(change);
  expect(await screen.findByText(/chain differs from the invoice/i)).toBeTruthy();
  expect(sends()).toHaveLength(0);
  expect(readAttempts()).toHaveLength(0);
  // simulation: send guard pin, then the chain-pinned funds read (no balance answer here), then the dry run.
  expect(calls).toEqual(change === 'before-send' ? ['eth_chainId'] : [
    'eth_chainId', 'eth_chainId', 'eth_chainId', 'eth_getBalance', 'eth_chainId', 'eth_chainId', 'eth_call', 'eth_chainId',
  ]);
});

it.each(['wallet', 'transaction', 'header'] as const)('preserves a returned hash but refuses a switch during %s', async (change) => {
  const { sends, calls } = await prepare(change);
  const submitted = await paymentPanel('Payment sent, verifying');
  expect(submitted.textContent).toContain(HASH);
  expect(screen.queryByText(/Independently verified on your RPC/)).toBeNull();
  expect(screen.queryByRole('button', { name: /Send payment|Download local receipt/ })).toBeNull();
  expect(sends()).toHaveLength(1);
  const records = readAttempts();
  expect(records).toMatchObject([{ hash: HASH, status: 'submitted' }]);
  if (change !== 'header') expect(records[0]?.nonce).toBeUndefined();
  expect(calls.at(-1)).toBe('eth_chainId');
  if (change === 'wallet') expect(calls).not.toContain('eth_getTransactionByHash');
  if (change === 'transaction') expect(calls).not.toContain('eth_getTransactionReceipt');
});

// The checkout's own proof precedes a separate, user-requested check of the journal row.
// Only the original checkout can attest to the reviewed payment in this view.
it.each(['recheck', 'final-header', 'missing-sender', 'missing-event', 'different-data', 'complete'] as const)(
  'exports the initial receipt locally and checks the journal on the selected chain (%s)', async (change) => {
    const { sends, calls, user, check, download } = await prepare(change);
    const submitted = within(await paymentPanel('Submitted'));
    const initiallyIncluded = change === 'recheck' || change === 'final-header';
    expect(Boolean(submitted.queryByText(/Status: included in block 100/))).toBe(initiallyIncluded);
    const beforeDownload = [...calls];
    expect(download).not.toHaveBeenCalled();
    await user.click(submitted.getByRole('button', { name: 'Download local receipt' }));
    expect(download).toHaveBeenCalledTimes(1);
    expect(JSON.parse(download.mock.lastCall?.[1] ?? '{}')).toMatchObject({
      chainId: 84532, txHash: HASH, status: initiallyIncluded ? 'included' : 'unconfirmed',
    });
    expect(calls).toEqual(beforeDownload);
    await check();
    if (change === 'recheck') expect(calls).toEqual(['eth_chainId']);
    if (change === 'final-header') expect(calls.filter((m) => m === 'eth_getBlockByNumber')).toHaveLength(2);
    if (initiallyIncluded) expect(screen.getByText(/Outcome unknown. Keep tracking this attempt/)).toBeTruthy();
    else expect(screen.getByText(/Included in a canonical block/)).toBeTruthy();
    expect(download).toHaveBeenCalledTimes(1);
    expect(readAttempts()).toMatchObject([{ hash: HASH, status: 'submitted' }]);
    expect(sends()).toHaveLength(1);
  },
);
