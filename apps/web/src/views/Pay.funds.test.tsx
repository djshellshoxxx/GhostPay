// @vitest-environment jsdom
// GP-1230-S7-FUNDS: the Pay view refuses a checkout step the payer's account cannot afford before any wallet request,
// shows the localized refusal inside the privacy-masked view, and only notes (never refuses) a balance it cannot read.
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearAllApprovalGenerations } from '../lib/approvalGeneration';
import { resetPrivacyModeForTests } from '../lib/privacyMode';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { Services } from '../lib/services';
import type { WalletInfo } from '../lib/wallet';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { USDC_84532, makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { makeServices, renderApp, setHash } from '../test/render';
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';

beforeEach(() => {
  clearAllApprovalGenerations();
  clearSession();
  resetPrivacyModeForTests();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

const disclosures = useAutoApprovedWalletDisclosures();

const RPC_URL = 'https://rpc.test';
const APPROVE = 'Approve exactly, then send payment in my wallet';
const SEND = 'Send payment in my wallet';
const OP_ORACLE = '0x420000000000000000000000000000000000000f';
const BALANCE_OF = '0x70a08231';
const GAS_PRICE = 1_000_000_000n; // 1 gwei
const GAS = 65_000n; // eth_estimateGas answer, above every checkout transaction's intrinsic gas
const FEE = GAS * GAS_PRICE; // 0.000065 ETH per transaction (OP Stack oracle prices no L1 or operator fee here)
const ETH = 10n ** 18n;
const USDC = 10n ** 6n;
const ADDRESS = /0x[0-9a-fA-F]{40}/;
const WALLET_REQUESTS = ['eth_sendTransaction', 'eth_signTypedData_v4'];

const loaded = (id: number): Services['loadManifest'] => () => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const walletInfo = (w: MockWallet): WalletInfo => ({ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: w });
const hex = (v: bigint): string => `0x${v.toString(16)}`;
const word = (v: bigint): string => `0x${v.toString(16).padStart(64, '0')}`;
const walletRequests = (w: MockWallet): string[] => w.calls.map((c) => c.method).filter((m) => WALLET_REQUESTS.includes(m));

interface ChainState {
  /** eth_getBalance answer, as the node returns it. */
  nativeBalance: string;
  /** balanceOf answer for the invoice token. */
  tokenBalance?: bigint;
}

/** The user's RPC: answers the checkout's funds, fee, dry-run and confirmation reads; anything else is a test failure. */
function fundsChain(wallet: MockWallet, state: ChainState) {
  return mockRpc(84532, (method, params) => {
    if (method === 'eth_chainId') return '0x14a34';
    if (method === 'eth_getBalance') return state.nativeBalance;
    if (method === 'eth_gasPrice') return hex(GAS_PRICE);
    if (method === 'eth_estimateGas') return hex(GAS);
    if (method === 'eth_call') {
      const call = params[0] as { to?: string; data?: string };
      if (call.to?.toLowerCase() === OP_ORACLE) return word(0n);
      if (call.to?.toLowerCase() === USDC_84532 && call.data?.startsWith(BALANCE_OF) === true) {
        if (state.tokenBalance === undefined) throw new Error('unexpected token balance read');
        return word(state.tokenBalance);
      }
      // Allowance, permit domain and nonce reads are zero; a payment dry run returns no data (success).
      return call.to?.toLowerCase() === USDC_84532 ? word(0n) : '0x';
    }
    if (method === 'eth_getTransactionByHash') {
      const s = wallet.sent;
      return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
    }
    if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
    if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], wallet.sent);
    throw new Error(`unexpected ${method}`);
  });
}

async function openAndPrepare(wallet: MockWallet, state: ChainState, invoice: Parameters<typeof makeParsed>[0]) {
  const { fragment } = await makeParsed(invoice);
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': RPC_URL } }));
  const rpc = fundsChain(wallet, state);
  setHash(fragment);
  renderApp(makeServices({
    loadManifest: loaded(84532),
    createRpc: () => Promise.resolve(withManifestChain(rpc)),
    discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
  }));
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
  await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
  await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
  return { user, rpc };
}

const NATIVE = { token: 'native', tokenAmount: '0.5' } as const;
const NATIVE_AMOUNT = ETH / 2n;

/** The refusal was shown in place of any wallet request: no signature, approval or payment was asked for. */
function expectNoWalletRequest(wallet: MockWallet): void {
  expect(walletRequests(wallet)).toEqual([]);
  expect(disclosures.methods).toEqual(['eth_requestAccounts']);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull();
  expect(screen.queryByRole('button', { name: APPROVE })).toBeNull();
  expect(screen.queryByRole('button', { name: SEND })).toBeNull();
}

/** Public amounts and symbols only: no account, contract or RPC endpoint in the refusal. */
function expectPrivacySafe(text: string): void {
  expect(text).not.toMatch(ADDRESS);
  expect(text).not.toContain(RPC_URL);
  expect(text).not.toContain('rpc.test');
  expect(text.toLowerCase()).not.toContain(new MockWallet().account.slice(2, 12));
}

async function refusal(pattern: RegExp): Promise<string> {
  const text = (await screen.findByText(pattern, undefined, { timeout: 5000 })).textContent ?? '';
  expectPrivacySafe(text);
  return text;
}

describe('Pay: insufficient funds are refused before the wallet is asked (GP-1230-S7-FUNDS)', () => {
  it('native invoice: a balance below the amount is refused at prepare with formatted amounts', async () => {
    const wallet = new MockWallet();
    await openAndPrepare(wallet, { nativeBalance: hex(ETH / 10n) }, NATIVE);
    const text = await refusal(/Your account holds 0\.1 ETH/);
    // short = 0.5 + 0.000065 - 0.1: the amount plus the estimated fee, exact to the wei.
    expect(text).toContain(
      'Your account holds 0.1 ETH, but this payment sends 0.5 ETH before its network fee. At least 0.400065 ETH is missing, including the estimated fee. Your wallet was not asked to sign or send anything for this step.',
    );
    expectNoWalletRequest(wallet);
    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Prepare payment' }).disabled).toBe(false); });
  });

  it('native invoice: one wei below amount plus fee is an estimated shortfall; the wallet still sets the final fee', async () => {
    const wallet = new MockWallet();
    await openAndPrepare(wallet, { nativeBalance: hex(NATIVE_AMOUNT + FEE - 1n) }, NATIVE);
    const text = await refusal(/so at least 0\.000000000000000001 ETH is missing/);
    expect(text).toContain(
      'Your account holds 0.500064999999999999 ETH. This payment sends 0.5 ETH and its network fee is estimated at 0.000065 ETH or more, so at least 0.000000000000000001 ETH is missing. Your wallet sets the final fee.',
    );
    expectNoWalletRequest(wallet);
  });

  it('native invoice: a balance of exactly amount plus fee proceeds to the wallet', async () => {
    const wallet = new MockWallet();
    const { user } = await openAndPrepare(wallet, { nativeBalance: hex(NATIVE_AMOUNT + FEE) }, NATIVE);
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: SEND }));
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    expect(wallet.sent?.['value']).toBe(hex(NATIVE_AMOUNT));
    // The wallet keeps the final fee authority: the check sets no gas or fee field on the request.
    for (const field of ['gas', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas']) expect(wallet.sent).not.toHaveProperty(field);
    expect(document.body.textContent).not.toMatch(/Your account holds/);
  });

  it('ERC-20 invoice: a token balance below the gross amount is refused at prepare; no approval is requested', async () => {
    const wallet = new MockWallet();
    await openAndPrepare(wallet, { nativeBalance: hex(ETH), tokenBalance: 40n * USDC }, {});
    const text = await refusal(/Your account holds 40 USDC/);
    expect(text).toContain('Your account holds 40 USDC, but this payment needs 100 USDC. Add 60 USDC or use another account. Your wallet was not asked to sign or send anything for this step.');
    expectNoWalletRequest(wallet);
  });

  it('ERC-20 invoice: exact token balance but native gas short for approve plus pay is a gas refusal; no approval is requested', async () => {
    const wallet = new MockWallet();
    // Approve and payment each cost at least 0.000065 ETH; the account holds 0.0001 ETH.
    await openAndPrepare(wallet, { nativeBalance: hex(10n ** 14n), tokenBalance: 100n * USDC }, {});
    const text = await refusal(/network fees for the remaining steps/);
    expect(text).toContain(
      'Your account holds 0.0001 ETH, but the network fees for the remaining steps are estimated at 0.00013 ETH or more. Add at least 0.00003 ETH for fees. Your wallet was not asked to sign or send anything for this step.',
    );
    expect(text).not.toContain('USDC');
    expectNoWalletRequest(wallet);
  });

  it('ERC-20 invoice: enough token and gas for approve plus pay offers the approval', async () => {
    const wallet = new MockWallet();
    await openAndPrepare(wallet, { nativeBalance: hex(2n * FEE), tokenBalance: 100n * USDC }, {});
    await screen.findByRole('button', { name: APPROVE }, { timeout: 5000 });
    expect(document.body.textContent).not.toMatch(/Your account holds/);
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('native invoice: a malformed balance (0x) is not a refusal; the payment reaches the wallet with the unverified note', async () => {
    const wallet = new MockWallet();
    const statusAtWallet: string[] = [];
    const request = wallet.request.bind(wallet);
    wallet.request = (args) => {
      if (args.method === 'eth_sendTransaction') {
        statusAtWallet.push([...document.querySelectorAll('p.status')].map((p) => p.textContent ?? '').join(' | '));
      }
      return request(args);
    };
    const { user, rpc } = await openAndPrepare(wallet, { nativeBalance: '0x' }, NATIVE);
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(document.body.textContent).not.toMatch(/Your account holds/);
    await user.click(screen.getByRole('button', { name: SEND }));
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    expect(statusAtWallet).toHaveLength(1);
    expect(statusAtWallet[0]).toContain('Your balance could not be read from an RPC, so this app did not confirm that you can afford this before your wallet was asked.');
    expectPrivacySafe(statusAtWallet[0] ?? '');
    // Only the user's RPC was asked for the balance: at prepare, before disclosure and after it.
    expect(rpc.calls.filter((c) => c.method === 'eth_getBalance').length).toBeGreaterThanOrEqual(3);
  });

  it('the refusal is part of the masked Pay view: privacy mode removes it from the document', async () => {
    const wallet = new MockWallet();
    await openAndPrepare(wallet, { nativeBalance: hex(ETH / 10n) }, NATIVE);
    const text = await refusal(/Your account holds 0\.1 ETH/);
    expect(document.body.textContent).toContain(text);
    await userEvent.setup().click(screen.getByRole('switch', { name: 'Privacy mode' }));
    expect(screen.getByText('Sensitive details are hidden.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('Your account holds');
    expect(document.body.outerHTML).not.toContain('Your account holds');
    expectNoWalletRequest(wallet);
  });
});
