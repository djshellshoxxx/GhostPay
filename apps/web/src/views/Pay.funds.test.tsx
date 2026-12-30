// @vitest-environment jsdom
// GP-1230-S7-FUNDS: the Pay view refuses a checkout step the payer's account cannot afford before any wallet request,
// shows the localized refusal inside the privacy-masked view, and only notes (never refuses) a balance it cannot read.
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { erc20Abi, type Hex } from '@ghostpay/chain-adapters';
import { decodeFunctionData, formatEther, parseAbi, parseTransaction } from 'viem/utils';
import { ATTEMPT_JOURNAL_KEY, readAttempts } from '../lib/duplicateAttemptJournal';
import { intrinsicGas } from '../lib/payFunds';
import { clearAllApprovalGenerations } from '../lib/approvalGeneration';
import { resetPrivacyModeForTests } from '../lib/privacyMode';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { Services } from '../lib/services';
import type { WalletInfo } from '../lib/wallet';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { USDC_84532, makeParsed } from '../test/invoiceFixtures';
import { FAKE_ROUTER } from '../test/fakeManifest';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { MockWallet, type RecordedCall } from '../test/mockWallet';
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
const ALLOWANCE = '0xdd62ed3e';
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
const routerEstimates = (rpc: { readonly calls: readonly { method: string; params: readonly unknown[] }[] }): unknown[] =>
  rpc.calls.filter((c) => c.method === 'eth_estimateGas' && (c.params[0] as { to?: string }).to?.toLowerCase() === FAKE_ROUTER.toLowerCase());
const FEES_UNVERIFIED = 'Your RPC did not report every network fee';
const ORACLE_ABI = parseAbi(['function getL1Fee(bytes _data) view returns (uint256)', 'function getOperatorFee(uint256 _gasUsed) view returns (uint256)']);
/**
 * The intrinsic gas of the checkout's router payment calldata, read from the transaction the funds check priced with the
 * L1-fee oracle: the floor its fee is counted at before the approval is mined. The invoice nonce is random, so the
 * calldata's zero-byte count (and this floor) varies by run.
 */
function payIntrinsicGas(rpc: { readonly calls: readonly { method: string; params: readonly unknown[] }[] }): bigint {
  const priced = rpc.calls.flatMap((c) => {
    const call = c.params[0] as { to?: string; data?: Hex } | undefined;
    if (c.method !== 'eth_call' || call?.to?.toLowerCase() !== OP_ORACLE || call.data === undefined) return [];
    const decoded = decodeFunctionData({ abi: ORACLE_ABI, data: call.data });
    if (decoded.functionName !== 'getL1Fee') return [];
    const tx = parseTransaction(decoded.args[0]);
    return tx.to?.toLowerCase() === FAKE_ROUTER.toLowerCase() && tx.data !== undefined ? [tx.data] : [];
  });
  expect(priced.length).toBeGreaterThan(0);
  return intrinsicGas(priced[0] ?? '0x');
}

interface ChainState {
  /** eth_getBalance answer, as the node returns it. */
  nativeBalance: string;
  /** balanceOf answer for the invoice token. */
  tokenBalance?: bigint;
  /** Router allowance of the invoice token (default zero); a mined approve sets it. */
  allowance?: bigint;
  /** A real node: an estimate of the router payment reverts while the router holds no allowance. */
  paymentEstimateRevertsUnapproved?: boolean;
}

/** The user's RPC: answers the checkout's funds, fee, dry-run and confirmation reads; anything else is a test failure. */
function fundsChain(wallet: MockWallet, state: ChainState) {
  return mockRpc(84532, (method, params) => {
    if (method === 'eth_chainId') return '0x14a34';
    if (method === 'eth_getBalance') return state.nativeBalance;
    if (method === 'eth_gasPrice') return hex(GAS_PRICE);
    if (method === 'eth_estimateGas') {
      const call = params[0] as { to?: string };
      const toRouter = call.to?.toLowerCase() === FAKE_ROUTER.toLowerCase();
      if (state.paymentEstimateRevertsUnapproved === true && toRouter && (state.allowance ?? 0n) === 0n) throw new Error('execution reverted');
      return hex(GAS);
    }
    if (method === 'eth_call') {
      const call = params[0] as { to?: string; data?: string };
      if (call.to?.toLowerCase() === OP_ORACLE) return word(0n);
      if (call.to?.toLowerCase() === USDC_84532 && call.data?.startsWith(BALANCE_OF) === true) {
        if (state.tokenBalance === undefined) throw new Error('unexpected token balance read');
        return word(state.tokenBalance);
      }
      if (call.to?.toLowerCase() === USDC_84532 && call.data?.startsWith(ALLOWANCE) === true) return word(state.allowance ?? 0n);
      // Allowance, permit domain and nonce reads are zero; a payment dry run returns no data (success).
      return call.to?.toLowerCase() === USDC_84532 ? word(0n) : '0x';
    }
    if (method === 'eth_getTransactionByHash') {
      const s = wallet.sent;
      return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
    }
    if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
    if (method === 'eth_getTransactionReceipt') {
      const s = wallet.sent;
      if (s !== undefined && String(s['to']).toLowerCase() === USDC_84532) {
        const tx = decodeFunctionData({ abi: erc20Abi, data: s['data'] as Hex });
        if (tx.functionName === 'approve' && tx.args[0].toLowerCase() === FAKE_ROUTER.toLowerCase()) state.allowance = tx.args[1];
      }
      return checkoutReceipt(params[0], s);
    }
    throw new Error(`unexpected ${method}`);
  });
}

async function openAndPrepare(wallet: MockWallet, state: ChainState, invoice: Parameters<typeof makeParsed>[0] | string) {
  const fragment = typeof invoice === 'string' ? invoice : (await makeParsed(invoice)).fragment;
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': RPC_URL } }));
  const rpc = fundsChain(wallet, state);
  setHash(fragment);
  const view = renderApp(makeServices({
    loadManifest: loaded(84532),
    createRpc: () => Promise.resolve(withManifestChain(rpc)),
    discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
  }));
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
  await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
  await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
  return { user, rpc, view };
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
    const { rpc } = await openAndPrepare(wallet, { nativeBalance: hex(ETH / 10n) }, NATIVE);
    const text = await refusal(/Your account holds 0\.1 ETH/);
    // N1 changed this: once the balance is below the amount alone, no fee is read, so short = 0.5 - 0.1 exactly
    // (formerly 0.400065, the amount plus the estimated fee). The fee and its calldata estimate are never requested.
    expect(text).toContain('Your account holds 0.1 ETH, but this payment sends 0.5 ETH before its network fee. At least 0.4 ETH is missing, plus the network fee.');
    expect(text).toContain('Your wallet was not asked to sign or send anything for this step.');
    expect(rpc.calls.filter((c) => c.method === 'eth_gasPrice' || c.method === 'eth_estimateGas')).toEqual([]);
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
    // R1 lowered the bound: the approve costs 0.000065 ETH (estimated) and the payment, priced at its intrinsic gas until
    // the approval is mined, about 0.000024 ETH (formerly 0.000065 estimated, total 0.00013). The account holds 0.00008 ETH.
    const balance = 8n * 10n ** 13n;
    const { rpc } = await openAndPrepare(wallet, { nativeBalance: hex(balance), tokenBalance: 100n * USDC, paymentEstimateRevertsUnapproved: true }, {});
    const text = await refusal(/network fees for the remaining steps/);
    const floor = payIntrinsicGas(rpc);
    expect(floor).toBeGreaterThan(21_000n);
    expect(floor).toBeLessThan(GAS);
    const fees = FEE + floor * GAS_PRICE;
    expect(text).toContain(
      `Your account holds 0.00008 ETH, but the network fees for the remaining steps are estimated at ${formatEther(fees)} ETH or more. Add at least ${formatEther(fees - balance)} ETH for fees. Your wallet was not asked to sign or send anything for this step.`,
    );
    expect(text).not.toContain('USDC');
    expect(text).not.toContain(FEES_UNVERIFIED);
    // The payERC20 calldata is never sent for an estimate that can only revert before the approval is mined.
    expect(routerEstimates(rpc)).toEqual([]);
    expectNoWalletRequest(wallet);
  });

  it('ERC-20 invoice: enough token and gas for approve plus pay offers the approval', async () => {
    const wallet = new MockWallet();
    await openAndPrepare(wallet, { nativeBalance: hex(2n * FEE), tokenBalance: 100n * USDC }, {});
    await screen.findByRole('button', { name: APPROVE }, { timeout: 5000 });
    expect(document.body.textContent).not.toMatch(/Your account holds/);
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('ERC-20 invoice: a funded approval carries no fee note and never estimates the unapproved payment (R1)', async () => {
    const wallet = new MockWallet();
    const statusAtWallet: string[] = [];
    const estimatesAtApprove: number[] = [];
    const sentTo: string[] = [];
    const request = wallet.request.bind(wallet);
    const opened: { rpc?: { readonly calls: readonly { method: string; params: readonly unknown[] }[] } } = {};
    wallet.request = (args) => {
      if (args.method === 'eth_sendTransaction') {
        statusAtWallet.push([...document.querySelectorAll('p.status')].map((p) => p.textContent ?? '').join(' | '));
        estimatesAtApprove.push(opened.rpc === undefined ? -1 : routerEstimates(opened.rpc).length);
        sentTo.push(String((args.params as { to?: string }[] | undefined)?.[0]?.to).toLowerCase());
      }
      return request(args);
    };
    // One wei below two estimated fees: affordable only with the payment priced at its floor (below GAS).
    const state: ChainState = { nativeBalance: hex(2n * FEE - 1n), tokenBalance: 100n * USDC, paymentEstimateRevertsUnapproved: true };
    const { user, rpc } = await openAndPrepare(wallet, state, {});
    opened.rpc = rpc;
    await user.click(await screen.findByRole('button', { name: APPROVE }, { timeout: 5000 }));
    await waitFor(() => { expect(statusAtWallet.length).toBeGreaterThanOrEqual(1); }, { timeout: 5000 });
    expect(sentTo[0]).toBe(USDC_84532);
    expect(statusAtWallet[0]).not.toBe('');
    expect(statusAtWallet[0]).not.toContain(FEES_UNVERIFIED);
    expect(statusAtWallet[0]).not.toMatch(/Your account holds|could not be read/);
    expect(estimatesAtApprove[0]).toBe(0);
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

const REVOKE = 'Revoke approval';
const DUPLICATE = 'A previous wallet attempt for this action already exists in this browser profile.';
const NEW_INVOICE = 'If you still need to pay, ask the seller for a new invoice.';
const UNKNOWN_OUTCOME = /unknown outcome and may already have been submitted/i;
const FUNDS_DETAIL = 'Your balance did not cover the next step, so your wallet was not asked for it.';
const JOURNAL_UNAVAILABLE = 'The wallet attempt journal is unavailable or invalid. No new wallet request was started.';

const sends = (w: MockWallet): RecordedCall[] => w.calls.filter((c) => c.method === 'eth_sendTransaction');
const alerts = (): string => screen.getAllByRole('alert').map((a) => a.textContent ?? '').join(' | ');

describe('Pay: an existing allowance stays revocable when the funds would refuse the payment (GP-1230-S7-FUNDS B1)', () => {
  it('partial allowance (10 of 100 USDC), 40 USDC held, gas for one transaction: Prepare offers Revoke and Revoke reaches the wallet', async () => {
    const wallet = new MockWallet();
    const state: ChainState = { nativeBalance: hex(FEE), tokenBalance: 40n * USDC, allowance: 10n * USDC };
    const { user } = await openAndPrepare(wallet, state, {});
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.getByText(/The remaining allowance is 10 USDC/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Your account holds/);
    expect(walletRequests(wallet)).toEqual([]);
    await user.click(screen.getByRole('button', { name: REVOKE }));
    await waitFor(() => { expect(state.allowance).toBe(0n); }, { timeout: 5000 });
    await waitFor(() => { expect(screen.queryByRole('button', { name: REVOKE })).toBeNull(); }, { timeout: 5000 });
    expect(document.body.textContent).not.toMatch(/Your account holds/);
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    const sent = wallet.sent ?? {};
    expect(String(sent['to']).toLowerCase()).toBe(USDC_84532);
    const revoke = decodeFunctionData({ abi: erc20Abi, data: sent['data'] as Hex });
    expect(revoke.functionName).toBe('approve');
    expect(revoke.args).toEqual([FAKE_ROUTER, 0n]);
  });

  it('excessive allowance with too few tokens: Prepare offers Revoke; Send is refused for the token before the wallet', async () => {
    const wallet = new MockWallet();
    const { user } = await openAndPrepare(wallet, { nativeBalance: hex(ETH), tokenBalance: 40n * USDC, allowance: 1000n * USDC }, {});
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.getByText(/Allowance now: 1000 USDC/)).toBeTruthy();
    expect(screen.getByRole('button', { name: REVOKE })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Your account holds/);
    // The payment step checks itself: the token shortfall refuses it before any wallet request.
    await user.click(screen.getByRole('button', { name: SEND }));
    const text = await refusal(/Your account holds 40 USDC/);
    expect(text).toContain('Your account holds 40 USDC, but this payment needs 100 USDC.');
    expect(walletRequests(wallet)).toEqual([]);
    expect(screen.getByRole('button', { name: REVOKE })).toBeTruthy();
  });
});

describe('Pay: a recorded payment attempt is refused as a duplicate, not as missing funds (GP-1230-S7-FUNDS B2)', () => {
  /** The attempt is journaled, then the wallet fails the payment request with a JSON-RPC internal error: outcome unknown. */
  class InternalErrorWallet extends MockWallet {
    public override request(args: Parameters<MockWallet['request']>[0]): Promise<unknown> {
      if (args.method !== 'eth_sendTransaction') return super.request(args);
      this.calls.push({ method: args.method, params: args.params });
      return Promise.reject(Object.assign(new Error('internal error'), { code: -32603 }));
    }
  }

  async function sendWithUnknownOutcome() {
    const wallet = new InternalErrorWallet();
    const { fragment } = await makeParsed(NATIVE);
    const state: ChainState = { nativeBalance: hex(ETH) };
    const opened = await openAndPrepare(wallet, state, fragment);
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    await opened.user.click(screen.getByRole('button', { name: SEND }));
    await screen.findByText(UNKNOWN_OUTCOME, undefined, { timeout: 5000 });
    expect(sends(wallet)).toHaveLength(1);
    expect(readAttempts()).toMatchObject([{ kind: 'payment' }]);
    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: SEND }).disabled).toBe(false); });
    // The balance drains after the request: a later check would now be short of the amount itself.
    state.nativeBalance = hex(ETH / 10n);
    return { ...opened, wallet, fragment, state };
  }

  it('the retry shows the duplicate-attempt refusal with new-invoice guidance, not the funds text', async () => {
    const { user, wallet } = await sendWithUnknownOutcome();
    await user.click(screen.getByRole('button', { name: SEND }));
    await waitFor(() => { expect(alerts()).toContain(DUPLICATE); }, { timeout: 5000 });
    expect(alerts()).toMatch(UNKNOWN_OUTCOME);
    expect(document.body.textContent).toContain(NEW_INVOICE);
    expect(document.body.textContent).not.toMatch(/Your account holds/);
    expect(document.body.textContent).not.toContain(FUNDS_DETAIL);
    expect(sends(wallet)).toHaveLength(1);
  });

  it('after a remount, Prepare for that invoice shows the duplicate refusal, not an add-funds message', async () => {
    const { view, wallet, fragment, state } = await sendWithUnknownOutcome();
    view.unmount();
    clearSession();
    const again = new MockWallet();
    await openAndPrepare(again, state, fragment);
    await screen.findByText(new RegExp(DUPLICATE.replace(/\./g, '\\.')), undefined, { timeout: 5000 });
    expect(document.body.textContent).toContain(NEW_INVOICE);
    expect(document.body.textContent).not.toMatch(/Your account holds|Add .* or use another account/);
    expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull();
    expect(sends(wallet)).toHaveLength(1);
    expect(walletRequests(again)).toEqual([]);
  });

  it('an unreadable journal on the retry shows the unknown-outcome warning, not the insufficient-funds detail (R4)', async () => {
    const { user, wallet } = await sendWithUnknownOutcome();
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, '{corrupt');
    await user.click(screen.getByRole('button', { name: SEND }));
    // R4: the journal refusal now propagates instead of the funds refusal; after an earlier request the view shows it
    // as the unknown-outcome warning (formerly the warning plus FUNDS_DETAIL).
    await waitFor(() => { expect(alerts()).toMatch(UNKNOWN_OUTCOME); }, { timeout: 5000 });
    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: SEND }).disabled).toBe(false); }, { timeout: 5000 });
    expect(alerts()).toContain('do not send again blindly');
    expect(alerts()).not.toContain(FUNDS_DETAIL);
    expect(document.body.textContent).not.toMatch(/Your account holds/);
    expect(document.body.textContent).not.toContain(DUPLICATE);
    expect(sends(wallet)).toHaveLength(1);
  });

  it('an unreadable journal at the first Send fails closed with the journal-unavailable message (R4)', async () => {
    const wallet = new MockWallet();
    const state: ChainState = { nativeBalance: hex(ETH) };
    const { user } = await openAndPrepare(wallet, state, NATIVE);
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    // Another tab's payment could hide behind an unreadable journal (Pay.tsx journalUnreadable path).
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, '{corrupt');
    state.nativeBalance = hex(ETH / 10n);
    await user.click(screen.getByRole('button', { name: SEND }));
    // R4: the journal's own refusal now propagates (formerly the unknown-outcome warning with FUNDS_DETAIL).
    await waitFor(() => { expect(alerts()).toContain(JOURNAL_UNAVAILABLE); }, { timeout: 5000 });
    expect(alerts()).not.toMatch(UNKNOWN_OUTCOME);
    expect(alerts()).not.toContain(FUNDS_DETAIL);
    expect(document.body.textContent).not.toMatch(/Your account holds/);
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('Prepare with an unreadable journal and short funds shows the journal-unavailable message, not an add-funds message (R4)', async () => {
    const wallet = new MockWallet();
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, '{corrupt');
    await openAndPrepare(wallet, { nativeBalance: hex(ETH / 10n) }, NATIVE);
    expect((await screen.findAllByText(JOURNAL_UNAVAILABLE, { exact: false }, { timeout: 5000 })).length).toBeGreaterThan(0);
    // The journal panel's own text says an earlier transaction "may be missing here"; the funds texts say "ETH is missing".
    expect(document.body.textContent).not.toMatch(/Your account holds|Add .* or use another account|ETH is missing/);
    expect(document.body.textContent).not.toContain(FUNDS_DETAIL);
    expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull();
    expectNoWalletRequest(wallet);
  });
});
