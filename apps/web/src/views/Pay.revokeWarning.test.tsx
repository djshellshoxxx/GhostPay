// @vitest-environment jsdom
// C5R2-PAY-1: a revoke must not take away the warning that a payment may already have been sent.
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearAllApprovalGenerations } from '../lib/approvalGeneration';
import { readAttempts } from '../lib/duplicateAttemptJournal';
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

beforeEach(() => {
  clearAllApprovalGenerations();
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

const APPROVE = 'Approve exactly, then send payment in my wallet';
const REVOKE = 'Revoke approval';
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const NEED = 100_000_000n;
const UNKNOWN = /payment was not confirmed/i;
// Names the payment: beside the result of a revoke, a warning about "the request" reads as if the revoke failed.
const SUBMITTED = /payment for this invoice may already have been submitted/i;
const NO_RESEND = /do not send again/i;
const NOTHING_SENT = /nothing was sent|no payment was sent/i;
const REJECTED = 'You rejected the request in your wallet.';
const word = (v: bigint): string => `0x${v.toString(16).padStart(64, '0')}`;

type Answer = 'send' | 'reject' | 'lost';

/** Answers each transaction request in turn. `lost`: the wallet may have sent it, but its answer never arrives. */
class ScriptedWallet extends MockWallet {
  public hold: Promise<void> | undefined;
  public constructor(private readonly answers: Answer[]) { super(); }
  public override async request(args: Parameters<MockWallet['request']>[0]): Promise<unknown> {
    if (args.method !== 'eth_sendTransaction') return super.request(args);
    const answer = this.answers.shift();
    if (answer === 'send') return super.request(args);
    this.calls.push({ method: args.method, params: args.params });
    await this.hold;
    throw answer === 'reject'
      ? Object.assign(new Error('user rejected'), { code: 4001 })
      : Object.assign(new Error('connection lost'), { code: -32603 });
  }
  public get requests(): number { return this.calls.filter((c) => c.method === 'eth_sendTransaction').length; }
}

const alerts = (): string => screen.queryAllByRole('alert').map((node) => node.textContent).join('\n');
const revokeReady = (): Promise<void> => waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: REVOKE }).disabled).toBe(false); }, { timeout: 5000 });

/** Opens the checkout of a 100 USDC invoice and prepares the payment. `before` is the allowance that is already there. */
async function prepared(wallet: ScriptedWallet, before = 0n): Promise<ReturnType<typeof userEvent.setup>> {
  const { fragment } = await makeParsed();
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
  const rpc = mockRpc(84532, (method, params) => {
    const s = wallet.sent;
    if (method === 'eth_chainId') return '0x14a34';
    // The allowance follows the last approve or revoke that was really sent.
    if (method === 'eth_call') return word(s === undefined ? before : BigInt(`0x${String(s['data']).slice(-64)}`));
    if (method === 'eth_getTransactionByHash') return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
    if (method === 'eth_getTransactionReceipt') return s === undefined ? null : checkoutReceipt(params[0], s);
    if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_estimateGas') return '0xfde8';
    throw new Error(`unexpected ${method}`);
  });
  setHash(fragment);
  const info: WalletInfo = { id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: wallet };
  renderApp(makeServices({
    loadManifest: () => Promise.resolve({ status: 'loaded', manifest: backedManifest(84532) }),
    createRpc: () => Promise.resolve(withManifestChain(rpc)),
    discoverWallets: () => Promise.resolve([info]),
  }));
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
  await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
  await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
  await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
  return user;
}

/** Approves, then asks for the payment, which ends as the second answer of `wallet` says. */
async function afterPaymentRequest(wallet: ScriptedWallet): Promise<ReturnType<typeof userEvent.setup>> {
  const user = await prepared(wallet);
  await user.click(screen.getByRole('button', { name: APPROVE }));
  await waitFor(() => { expect(wallet.requests).toBe(2); }, { timeout: 5000 });
  await revokeReady();
  expect(String(wallet.sent?.['to']).toLowerCase()).toBe(USDC);
  expect(BigInt(`0x${String(wallet.sent?.['data']).slice(-64)}`)).toBe(NEED);
  return user;
}

describe('Pay: a revoke after a payment with an unknown outcome', () => {
  useAutoApprovedWalletDisclosures();

  it('keeps the warning while the wallet is asked, and beside the refusal when the payer rejects the revoke', async () => {
    const wallet = new ScriptedWallet(['send', 'lost', 'reject']);
    const user = await afterPaymentRequest(wallet);
    expect(alerts()).toMatch(UNKNOWN);

    let release!: () => void;
    wallet.hold = new Promise((resolve) => { release = resolve; });
    await user.click(screen.getByRole('button', { name: REVOKE }));
    await waitFor(() => { expect(wallet.requests).toBe(3); }, { timeout: 5000 });
    expect(alerts()).toMatch(SUBMITTED);
    expect(alerts()).toMatch(NO_RESEND);

    act(() => { release(); });
    await revokeReady();
    expect(alerts()).toMatch(SUBMITTED);
    expect(alerts()).toMatch(NO_RESEND);
    expect(alerts()).toContain(REJECTED);
    expect(document.body.textContent).not.toMatch(NOTHING_SENT);
    expect(readAttempts().some((a) => a.kind === 'payment')).toBe(true);
  }, 30_000);

  it('keeps the warning after a revoke that worked', async () => {
    const wallet = new ScriptedWallet(['send', 'lost', 'send']);
    const user = await afterPaymentRequest(wallet);
    await user.click(screen.getByRole('button', { name: REVOKE }));
    await waitFor(() => { expect(screen.queryByRole('button', { name: REVOKE })).toBeNull(); }, { timeout: 5000 });
    expect(wallet.requests).toBe(3);
    await waitFor(() => { expect(alerts()).toMatch(SUBMITTED); });
    expect(alerts()).toMatch(NO_RESEND);
    expect(document.body.textContent).not.toMatch(NOTHING_SENT);
  }, 30_000);

  it('does not say that the approval is still there once a rejected payment is followed by a revoke', async () => {
    const wallet = new ScriptedWallet(['send', 'reject', 'send']);
    const user = await afterPaymentRequest(wallet);
    expect(alerts()).toMatch(/approval was not cancelled/i);
    await user.click(screen.getByRole('button', { name: REVOKE }));
    await waitFor(() => { expect(screen.queryByRole('button', { name: REVOKE })).toBeNull(); }, { timeout: 5000 });
    // The attempt record keeps a rejected payment too: only the wallet says that it was rejected.
    expect(readAttempts().some((a) => a.kind === 'payment')).toBe(true);
    expect(alerts()).toMatch(SUBMITTED);
    expect(alerts()).toMatch(NO_RESEND);
    expect(alerts()).not.toMatch(/approval was not cancelled/i);
  }, 30_000);

  it('shows only the refusal when no payment was asked for', async () => {
    const wallet = new ScriptedWallet(['reject']);
    const user = await prepared(wallet, 1n);
    await user.click(screen.getByRole('button', { name: REVOKE }));
    await waitFor(() => { expect(alerts()).toContain(REJECTED); }, { timeout: 5000 });
    expect(document.body.textContent).not.toMatch(UNKNOWN);
    expect(document.body.textContent).not.toMatch(SUBMITTED);
  }, 30_000);
});
