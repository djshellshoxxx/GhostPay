// @vitest-environment jsdom
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearAllApprovalGenerations } from '../lib/approvalGeneration';
import { readAttempts } from '../lib/duplicateAttemptJournal';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { Services } from '../lib/services';
import type { WalletInfo } from '../lib/wallet';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { FAKE_ROUTER } from '../test/fakeManifest';
import { makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { makeServices, renderApp, setHash } from '../test/render';
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';

beforeEach(() => {
  clearAllApprovalGenerations();
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

const APPROVE = 'Approve exactly, then send payment in my wallet';
const SEND = 'Send payment in my wallet';
const RECHECK = 'Check approval again';
const SLOW = 'Approval sent, verifying';
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const GROSS_AMOUNT = 100_000_000n;
const HASH = `0x${'9'.repeat(64)}`;
const loaded = (id: number): Services['loadManifest'] => () => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const word = (v: bigint): string => `0x${v.toString(16).padStart(64, '0')}`;

/** The approval is visible at once, but its receipt appears only when the test sets `approval` (K1). */
async function slowApproval(wallet: MockWallet, chain: { approval: '0x1' | '0x0' | undefined; allowance: bigint; hold?: Promise<void>; receipts?: number; seen?: 'other' | 'none' }) {
  const { fragment } = await makeParsed();
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
  const rpc = mockRpc(84532, (method, params) => {
    const s = wallet.sent;
    if (method === 'eth_chainId') return '0x14a34';
    if (method === 'eth_call') return word(chain.allowance);
    if (method === 'eth_getTransactionByHash') {
      if (s === undefined || chain.seen === 'none') return null;
      const input = chain.seen === 'other' && String(s['to']).toLowerCase() === USDC ? `${String(s['data']).slice(0, -1)}f` : s['data'];
      return { hash: params[0], from: s['from'], to: s['to'], input, value: s['value'], chainId: '0x14a34' };
    }
    if (method === 'eth_getTransactionReceipt') {
      if (s === undefined) return null;
      if (String(s['to']).toLowerCase() !== USDC) return checkoutReceipt(params[0], s);
      if (chain.receipts !== undefined) chain.receipts += 1;
      const answer = chain.approval === undefined ? null : checkoutReceipt(params[0], s, chain.approval);
      return chain.hold === undefined ? answer : chain.hold.then(() => answer);
    }
    if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_estimateGas') return '0xfde8';
    throw new Error(`unexpected ${method}`);
  });
  setHash(fragment);
  const info: WalletInfo = { id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: wallet };
  // One manifest object for every load: a new object per load restarts the context refresh and races the clicks.
  const manifest = await loaded(84532)(84532);
  renderApp(makeServices({
    loadManifest: () => Promise.resolve(manifest),
    createRpc: () => Promise.resolve(withManifestChain(rpc)),
    discoverWallets: () => Promise.resolve([info]),
  }));
  const user = userEvent.setup();
  await sendApproval(user);
  return user;
}

async function sendApproval(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
  await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
  await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
  await user.click(await screen.findByRole('button', { name: APPROVE }, { timeout: 5000 }));
  await screen.findByRole('heading', { name: SLOW }, { timeout: 5000 });
}

const sends = (w: MockWallet) => w.calls.filter((c) => c.method === 'eth_sendTransaction').map((c) => (c.params as [{ to: string }])[0]);

describe('Pay: checking a slow approval again (K1)', () => {
  const disclosures = useAutoApprovedWalletDisclosures();

  it('stays submitted while pending, and a confirmed approval leads to the payment only after Send', async () => {
    const wallet = new MockWallet();
    const chain: { approval: '0x1' | '0x0' | undefined; allowance: bigint } = { approval: undefined, allowance: 0n };
    const user = await slowApproval(wallet, chain);
    expect(screen.getByText(/approval was not confirmed/i)).toBeTruthy();
    for (const name of [APPROVE, SEND, 'Forget this invoice', 'Prepare payment']) expect(screen.queryByRole('button', { name })).toBeNull();
    const recorded = readAttempts();
    expect(recorded).toMatchObject([{ kind: 'approval', status: 'submitted', hash: HASH }]);

    await user.click(screen.getByRole('button', { name: RECHECK }));
    await screen.findAllByText(/no receipt for this approval yet/i, undefined, { timeout: 5000 });
    expect(screen.getByRole('heading', { name: SLOW })).toBeTruthy();
    expect(screen.getByText(/approval was not confirmed/i)).toBeTruthy();
    for (const name of [APPROVE, SEND, 'Forget this invoice']) expect(screen.queryByRole('button', { name })).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: RECHECK }).getAttribute('aria-disabled')).toBeNull());
    // The payer can press the same button again without finding it again.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: RECHECK }));

    chain.approval = '0x1';
    chain.allowance = GROSS_AMOUNT;
    await user.click(screen.getByRole('button', { name: RECHECK }));
    const send = await screen.findByRole<HTMLButtonElement>('button', { name: SEND }, { timeout: 5000 });
    expect(screen.queryByRole('heading', { name: SLOW })).toBeNull();
    expect(screen.queryByRole('button', { name: RECHECK })).toBeNull();
    expect(screen.queryByRole('button', { name: APPROVE })).toBeNull();
    // Focus moves to the heading of the payment step, never to the button that asks the wallet.
    expect(document.activeElement?.tagName).toBe('H3');
    expect(send.closest('.panel')?.contains(document.activeElement)).toBe(true);
    expect(send.closest('.panel')?.textContent).toMatch(/Token approval confirmed/);
    expect(send.closest('.panel')?.textContent).toContain(HASH);
    // The check itself asked the wallet for nothing and changed no attempt.
    expect(sends(wallet)).toHaveLength(1);
    expect(disclosures.methods).toEqual(['eth_requestAccounts', 'eth_sendTransaction']);
    expect(readAttempts()).toEqual(recorded);

    await waitFor(() => expect(send.disabled).toBe(false));
    await user.click(send);
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    const txs = sends(wallet);
    expect(txs).toHaveLength(2);
    expect(txs[0]?.to.toLowerCase()).toBe(USDC);
    expect(txs[1]?.to.toLowerCase()).toBe(FAKE_ROUTER.toLowerCase());
    expect(readAttempts().map((a) => [a.kind, a.status])).toEqual([['approval', 'submitted'], ['payment', 'submitted']]);
  }, 30_000);

  it('drops the error of a failed check at the next one and keeps the warning about the approval', async () => {
    const wallet = new MockWallet();
    const chain: { approval: '0x1' | '0x0' | undefined; allowance: bigint } = { approval: undefined, allowance: 0n };
    const user = await slowApproval(wallet, chain);
    const failed = /approval did not take effect/i;
    // The receipt is there, but the RPC still reads the old allowance.
    chain.approval = '0x1';
    await user.click(screen.getByRole('button', { name: RECHECK }));
    await screen.findByText(failed, undefined, { timeout: 5000 });
    expect(screen.getByRole('heading', { name: SLOW })).toBeTruthy();

    // The next check finds no receipt at all.
    chain.approval = undefined;
    await waitFor(() => expect(screen.getByRole('button', { name: RECHECK }).getAttribute('aria-disabled')).toBeNull());
    await user.click(screen.getByRole('button', { name: RECHECK }));
    await screen.findAllByText(/no receipt for this approval yet/i, undefined, { timeout: 5000 });
    expect(screen.queryByText(failed)).toBeNull();
    expect(screen.getByText(/approval was not confirmed/i)).toBeTruthy();
    expect(sends(wallet)).toHaveLength(1);
  }, 30_000);

  it('keeps the warning about a transaction that differs from the preview when a later check finds nothing', async () => {
    const wallet = new MockWallet();
    const chain: { approval: '0x1' | '0x0' | undefined; allowance: bigint; seen?: 'other' | 'none' } = { approval: undefined, allowance: 0n };
    const user = await slowApproval(wallet, chain);
    const differs = /differs from the preview/i;
    chain.seen = 'other';
    await user.click(screen.getByRole('button', { name: RECHECK }));
    await screen.findByText(differs, undefined, { timeout: 5000 });

    chain.seen = 'none';
    await waitFor(() => expect(screen.getByRole('button', { name: RECHECK }).getAttribute('aria-disabled')).toBeNull());
    await user.click(screen.getByRole('button', { name: RECHECK }));
    await screen.findAllByText(/no receipt for this approval yet/i, undefined, { timeout: 5000 });
    expect(screen.getByText(differs)).toBeTruthy();
    expect(sends(wallet)).toHaveLength(1);
  }, 30_000);

  it('keeps that warning beside the reason when a later check fails', async () => {
    const wallet = new MockWallet();
    const chain: { approval: '0x1' | '0x0' | undefined; allowance: bigint; seen?: 'other' | 'none' } = { approval: undefined, allowance: 0n, seen: 'other' };
    const user = await slowApproval(wallet, chain);
    const differs = /differs from the preview/i;
    await user.click(screen.getByRole('button', { name: RECHECK }));
    await screen.findByText(differs, undefined, { timeout: 5000 });

    // The receipt is there, but the RPC still reads the old allowance.
    delete chain.seen;
    chain.approval = '0x1';
    await waitFor(() => expect(screen.getByRole('button', { name: RECHECK }).getAttribute('aria-disabled')).toBeNull());
    await user.click(screen.getByRole('button', { name: RECHECK }));
    await screen.findAllByText(/approval did not take effect/i, undefined, { timeout: 5000 });
    expect(screen.getByText(differs)).toBeTruthy();
    expect(screen.getByRole('heading', { name: SLOW })).toBeTruthy();
    expect(sends(wallet)).toHaveLength(1);
  }, 30_000);

  it('keeps the warning that Approve-and-send itself raised when a later check fails', async () => {
    const wallet = new MockWallet();
    const chain: { approval: '0x1' | '0x0' | undefined; allowance: bigint; seen?: 'other' | 'none' } = { approval: undefined, allowance: 0n, seen: 'other' };
    const user = await slowApproval(wallet, chain);
    const differs = /differs from the preview/i;
    expect(screen.getByText(differs)).toBeTruthy();

    // The receipt is there and the transaction reads as expected, but the RPC still reads the old allowance.
    delete chain.seen;
    chain.approval = '0x1';
    await user.click(screen.getByRole('button', { name: RECHECK }));
    await screen.findAllByText(/approval did not take effect/i, undefined, { timeout: 5000 });
    expect(screen.getByText(differs)).toBeTruthy();
    expect(screen.getByRole('heading', { name: SLOW })).toBeTruthy();
    expect(sends(wallet)).toHaveLength(1);
  }, 30_000);

  it.each(['Approve-and-send', 'recheck'] as const)('does not carry the %s mismatch warning to the next invoice', async (source) => {
    const wallet = new MockWallet();
    const chain: { approval: '0x1' | '0x0' | undefined; allowance: bigint; seen?: 'other' | 'none' } = { approval: undefined, allowance: 0n };
    if (source === 'Approve-and-send') chain.seen = 'other';
    const user = await slowApproval(wallet, chain);
    const differs = /differs from the preview/i;
    if (source === 'Approve-and-send') {
      expect(screen.getByText(differs)).toBeTruthy();
      // A pending recheck saves the original warning without raising a new mismatch.
      delete chain.seen;
    } else {
      chain.seen = 'other';
    }
    await user.click(screen.getByRole('button', { name: RECHECK }));
    if (source === 'Approve-and-send') await screen.findAllByText(/no receipt for this approval yet/i, undefined, { timeout: 5000 });
    await screen.findByText(differs, undefined, { timeout: 5000 });
    expect(sends(wallet)).toHaveLength(1);

    const next = await makeParsed({ tokenAmount: '50' });
    delete chain.seen;
    act(() => { setHash(next.fragment); window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await sendApproval(user);
    expect(sends(wallet)).toHaveLength(2);
    expect(screen.queryByText(differs)).toBeNull();
    await user.click(screen.getByRole('button', { name: RECHECK }));
    await screen.findAllByText(/no receipt for this approval yet/i, undefined, { timeout: 5000 });
    expect(screen.queryByText(differs)).toBeNull();
    expect(screen.getByText(/approval was not confirmed/i)).toBeTruthy();
    expect(sends(wallet)).toHaveLength(2);
  }, 30_000);

  it('runs one check at a time and keeps focus on the button meanwhile', async () => {
    const wallet = new MockWallet();
    const chain: { approval: '0x1' | '0x0' | undefined; allowance: bigint; hold?: Promise<void>; receipts?: number } = { approval: undefined, allowance: 0n };
    const user = await slowApproval(wallet, chain);
    let release: () => void = () => undefined;
    chain.hold = new Promise((resolve) => { release = resolve; });
    chain.receipts = 0;
    const button = screen.getByRole('button', { name: RECHECK });
    await user.click(button);
    await waitFor(() => expect(button.getAttribute('aria-disabled')).toBe('true'));
    expect(document.activeElement).toBe(button);
    await user.click(button);
    release();
    await screen.findAllByText(/no receipt for this approval yet/i, undefined, { timeout: 5000 });
    expect(chain.receipts).toBe(5);
    expect(sends(wallet)).toHaveLength(1);
  }, 30_000);

  it('a reverted approval returns to the approval step, where the journal still refuses a repeat', async () => {
    const wallet = new MockWallet();
    const chain: { approval: '0x1' | '0x0' | undefined; allowance: bigint } = { approval: undefined, allowance: 0n };
    const user = await slowApproval(wallet, chain);
    const recorded = readAttempts();
    chain.approval = '0x0';
    await user.click(screen.getByRole('button', { name: RECHECK }));
    await screen.findAllByText(/this approval reverted\. Nothing was paid/i, undefined, { timeout: 5000 });
    expect(screen.queryByRole('heading', { name: SLOW })).toBeNull();
    const approve = await screen.findByRole<HTMLButtonElement>('button', { name: APPROVE });
    expect(document.activeElement?.textContent).toMatch(/this approval reverted/i);
    expect(document.activeElement?.tagName).not.toBe('BODY');
    await waitFor(() => expect(approve.disabled).toBe(false));
    await user.click(approve);
    await screen.findByText(/previous wallet attempt for this action already exists/i, undefined, { timeout: 5000 });
    expect(sends(wallet)).toHaveLength(1);
    expect(disclosures.methods).toEqual(['eth_requestAccounts', 'eth_sendTransaction']);
    expect(readAttempts()).toEqual(recorded);
  }, 30_000);
});
