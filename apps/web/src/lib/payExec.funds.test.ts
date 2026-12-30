import { eip712DomainSeparator, erc20MetadataAbi } from '@ghostpay/chain-adapters';
import { invoiceDigest } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import { encodeFunctionResult } from 'viem/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { FAKE_ROUTER, fakeManifest } from '../test/fakeManifest';
import { NOW, USDC_84532, makeParsed } from '../test/invoiceFixtures';
import { stubJournalWindow } from '../test/locks';
import { mockRpc, type MockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { approvalGenerationKey, clearAllApprovalGenerations, recordApprovalGeneration } from './approvalGeneration';
import { DUPLICATE_ATTEMPT_MESSAGE, beginAttempt, readAttempts, withAttemptJournal } from './duplicateAttemptJournal';
import { createPayContext, reviewInvoice, type PayContext } from './pay';
import { FUNDS_ERROR_KEYS, intrinsicGas } from './payFunds';
import { grantApproval, planApproval, preparePayment, revokeApproval, sendPayment, type Runtime } from './payExec';
import { clearSession } from './session';
import type { TransactionOutcome } from './transactionOutcome';
import { connectWallet, paymentAttemptKey, type WalletInfo, type WalletSession } from './wallet';
import type { WalletDisclosureGate } from './walletDisclosure';

afterEach(() => { clearSession(); vi.unstubAllGlobals(); });

const sleep = (): Promise<void> => Promise.resolve();
const noStatus = (): void => undefined;
const winfo = (w: MockWallet): WalletInfo => ({ id: 'm', name: 'Mock', kind: 'injected', provider: w });
const word = (n: bigint): string => `0x${n.toString(16).padStart(64, '0')}`;
const qty = (n: bigint): string => `0x${n.toString(16)}`;
const ETH = 10n ** 18n;
const GAS_PRICE = 10n ** 9n;
const GAS = 60_000n;
const ORACLE = '0x420000000000000000000000000000000000000f';
const domain = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_84532 } as const;

interface Chain { native: bigint; token: bigint; allowance: bigint; gasPrice: unknown; l1: bigint; code?: unknown; estimate?: unknown }
const WALLET_REQUESTS = ['eth_sendTransaction', 'eth_signTypedData_v4'];
const walletRequests = (wallet: MockWallet): string[] => wallet.calls.map((c) => c.method).filter((m) => WALLET_REQUESTS.includes(m));

/** Base Sepolia (OP Stack) answers: balances, allowance, permit reads, fee oracle and the broadcast transaction. */
function chainRpc(wallet: MockWallet, chain: Chain, balance?: () => unknown): MockRpc {
  return mockRpc(84532, (method, params) => {
    switch (method) {
      case 'eth_chainId': return '0x14a34';
      case 'eth_getBalance': return balance === undefined ? qty(chain.native) : balance();
      case 'eth_gasPrice': return chain.gasPrice;
      case 'eth_estimateGas': {
        // A function answers per call (by target), so the router and the token can be estimated differently.
        const estimate = typeof chain.estimate === 'function' ? (chain.estimate as (tx: { to: string }) => unknown)(params[0] as { to: string }) : chain.estimate;
        if (estimate instanceof Error) throw estimate;
        return estimate === undefined ? qty(GAS) : estimate;
      }
      // The payer account: plain (no code) unless a test gives it code (a smart or EIP-7702 account).
      case 'eth_getCode': if (chain.code instanceof Error) throw chain.code; return chain.code === undefined ? '0x' : chain.code;
      case 'eth_getTransactionByHash': {
        const s = wallet.sent;
        return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
      }
      case 'eth_getBlockByNumber': return checkoutBlock(params[0]);
      case 'eth_getTransactionReceipt': return checkoutReceipt(params[0], wallet.sent);
      case 'eth_call': {
        const { to, data } = params[0] as { to: string; data: string };
        if (to.toLowerCase() === ORACLE) return data.startsWith('0x49948e0e') ? word(chain.l1) : word(0n);
        if (to.toLowerCase() === FAKE_ROUTER.toLowerCase()) return '0x';
        if (data.startsWith('0x70a08231')) return word(chain.token);
        if (data.startsWith('0xdd62ed3e')) return word(chain.allowance);
        if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
        if (data.startsWith('0x7ecebe00')) return word(0n);
        if (data.startsWith('0x3644e515')) return eip712DomainSeparator(domain);
        if (data.startsWith('0xd505accf')) return '0x';
        throw new Error(`unexpected call ${data.slice(0, 10)}`);
      }
      default: throw new Error(`unexpected ${method}`);
    }
  });
}

/** A checkout context for a fresh invoice, without touching the journal stub. */
async function contextFor(patch: Parameters<typeof makeParsed>[0]): Promise<PayContext> {
  const { parsed } = await makeParsed(patch);
  return createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
}

/** `journal: false` leaves `window` unstubbed: a Node runtime, where no wallet attempt journal exists. */
async function checkout(patch: Parameters<typeof makeParsed>[0], wallet = new MockWallet(), { journal = true } = {}): Promise<{ ctx: PayContext; session: WalletSession; wallet: MockWallet }> {
  if (journal) stubJournalWindow(vi.stubGlobal);
  const ctx = await contextFor(patch);
  const session = await connectWallet(winfo(wallet), 84532);
  return { ctx, session, wallet };
}

const plenty = (): Chain => ({ native: ETH, token: 10n ** 12n, allowance: 0n, gasPrice: qty(GAS_PRICE), l1: 10n ** 12n });
/** Fee reads a funds check makes: the gas price, a gas estimate and the OP Stack fee oracle. */
const feeReads = (rpc: MockRpc): string[] => rpc.calls
  .filter((c) => c.method === 'eth_gasPrice' || c.method === 'eth_estimateGas' || (c.method === 'eth_call' && (c.params[0] as { to: string }).to.toLowerCase() === ORACLE))
  .map((c) => c.method);
const approved = () => Promise.resolve({ assertCurrent: () => undefined });
const noJournal = async (): Promise<void> => { expect(await withAttemptJournal((s) => readAttempts(s))).toEqual([]); };

describe('native payment affordability', () => {
  it('refuses at prepare when the balance does not cover the amount, before any wallet request', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), native: ETH / 4n }), nowSeconds: () => NOW, sleep };
    // N1: the balance alone decides, so no fee is read and the shortfall is the amount alone (0.5 - 0.25).
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.native, values: { have: '0.25', need: '0.5', short: '0.25', symbol: 'ETH' } } });
    expect(walletRequests(wallet)).toEqual([]);
    expect(feeReads(rt.rpc as MockRpc)).toEqual([]);
  });

  it('refuses an amount that is covered when the estimated network fee is not (estimated shortfall)', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), native: ETH / 2n }), nowSeconds: () => NOW, sleep };
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.estimated } });
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('accepts an exact balance: amount plus gas times price plus the OP Stack L1 fee', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const chain = { ...plenty(), native: ETH / 2n + GAS * GAS_PRICE + 10n ** 12n };
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    await sendPayment(session, ctx, built, rt, noStatus);
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    chain.native -= 1n;
    const again = await checkout({ token: 'native', tokenAmount: '0.5' });
    await expect(preparePayment(again.session, again.ctx, { usePermit: false }, { ...rt, rpc: chainRpc(again.wallet, chain) }, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.estimated, values: { short: '0.000000000000000001' } } });
  });

  it('refuses at send, after disclosure, when the balance fell while the wallet prompt was open', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const disclosure: WalletDisclosureGate = ({ method }) => {
      if (method === 'eth_sendTransaction') chain.native = 0n;
      return Promise.resolve({ assertCurrent: () => undefined });
    };
    const onWalletRequest = vi.fn();
    await expect(sendPayment({ ...session, disclosure }, ctx, built, rt, noStatus, undefined, onWalletRequest))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.native } });
    expect(walletRequests(wallet)).toEqual([]);
    expect(onWalletRequest).not.toHaveBeenCalled();
    await noJournal();
  });

  it('refuses at send, before disclosure, when the fee rose after prepare', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const chain = { ...plenty(), native: ETH / 2n + GAS * GAS_PRICE * 2n };
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    chain.gasPrice = qty(GAS_PRICE * 3n);
    const disclosure = vi.fn<WalletDisclosureGate>(() => Promise.resolve({ assertCurrent: () => undefined }));
    await expect(sendPayment({ ...session, disclosure }, ctx, built, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.estimated } });
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('keeps the documented offline checkout: no RPC, nothing read, the wallet is still asked', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const rt: Runtime = { rpc: undefined, nowSeconds: () => NOW };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const seen: TransactionOutcome[] = [];
    await sendPayment(session, ctx, built, rt, (_m, o) => { if (o !== undefined) seen.push(o); });
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    expect(seen.some((o) => o.message.key === 'transaction.status.fundsUnverified')).toBe(true);
  });

  it('says the balance was not verified, and still asks the wallet, when the RPC returns a malformed balance', async () => {
    for (const malformed of ['0x', null, '0x00', { result: '0x1' }]) {
      const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
      const rt: Runtime = { rpc: chainRpc(wallet, plenty(), () => malformed), nowSeconds: () => NOW, sleep };
      const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
      const seen: string[] = [];
      await sendPayment(session, ctx, built, rt, (_m, o) => { if (o !== undefined) seen.push(o.message.key); });
      expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
      expect(seen).toContain('transaction.status.fundsUnverified');
      clearSession();
    }
  });

  it('refuses a balance read that answers for another chain (stale network) without asking the wallet', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    let chainId = '0x14a34';
    const base = chainRpc(wallet, plenty());
    const rpc: MockRpc = { ...base, request: (m, p) => (m === 'eth_chainId' ? Promise.resolve(chainId) : (m === 'eth_getBalance' ? ((chainId = '0x1'), base.request(m, p)) : base.request(m, p))) };
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus)).rejects.toMatchObject({ translation: { key: 'error.pay.blockedChainDiffersFromTheInvoice' } });
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('leaves the check incomplete, not blocked, when the chain pin gets no usable answer', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const base = chainRpc(wallet, { ...plenty(), native: 0n });
    const rpc: MockRpc = { ...base, request: (m, p) => (m === 'eth_chainId' ? Promise.resolve('0x') : base.request(m, p)) };
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    // A zero balance is never read: the pin failed first, so nothing is proven short and prepare is not refused.
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus)).resolves.toBeDefined();
    expect(rpc.calls.map((c) => c.method)).not.toContain('eth_getBalance');
    expect(walletRequests(wallet)).toEqual([]);
  });
});

describe('ERC-20 approval and payment affordability', () => {
  it('refuses at prepare when the token balance is short, before the approval is offered', async () => {
    const { ctx, session, wallet } = await checkout({});
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), token: 99_999_999n }), nowSeconds: () => NOW, sleep };
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.token, values: { have: '99.999999', need: '100', short: '0.000001', symbol: 'USDC' } } });
    expect(walletRequests(wallet)).toEqual([]);
    expect(feeReads(rt.rpc as MockRpc)).toEqual([]);
  });

  it('counts the approval and the payment fees together at prepare', async () => {
    const { ctx, session, wallet } = await checkout({});
    // Covers one transaction (approve or pay), not both.
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), native: GAS * GAS_PRICE + 10n ** 12n }), nowSeconds: () => NOW, sleep };
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('refuses the approval itself after disclosure when gas ran out, so nothing is approved for an unpayable payment', async () => {
    const { ctx, session, wallet } = await checkout({});
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const disclosure: WalletDisclosureGate = ({ method }) => {
      if (method === 'eth_sendTransaction') chain.native = GAS * GAS_PRICE;
      return Promise.resolve({ assertCurrent: () => undefined });
    };
    await expect(grantApproval({ ...session, disclosure }, ctx, plan, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
    expect(walletRequests(wallet)).toEqual([]);
    await noJournal();
  });

  // One transaction's lower bound on this mock chain: estimated gas times price plus the oracle's L1 fee.
  const ONE_TX_FEE = GAS * GAS_PRICE + 10n ** 12n;

  it('refuses an approval the account could pay for when the prepared payment after it could not be paid', async () => {
    const { ctx, session, wallet } = await checkout({});
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    chain.native = ONE_TX_FEE; // the approval alone fits; the approval and the payment do not
    const disclosure = vi.fn<WalletDisclosureGate>(() => Promise.resolve({ assertCurrent: () => undefined }));
    await expect(grantApproval({ ...session, disclosure }, ctx, plan, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('rechecks the approval with its payment after disclosure, before the approval is requested', async () => {
    const { ctx, session, wallet } = await checkout({});
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const disclosure: WalletDisclosureGate = ({ method }) => {
      if (method === 'eth_sendTransaction') chain.native = ONE_TX_FEE;
      return Promise.resolve({ assertCurrent: () => undefined });
    };
    await expect(grantApproval({ ...session, disclosure }, ctx, plan, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
    expect(walletRequests(wallet)).toEqual([]);
    await noJournal();
  });

  it('rethrows a stale-view refusal raised during the funds read instead of reporting the balance as unread', async () => {
    const { ctx, session, wallet } = await checkout({});
    let stale = false;
    const base = chainRpc(wallet, plenty());
    const rpc: MockRpc = { ...base, request: (m, p) => { if (m === 'eth_getBalance') stale = true; return base.request(m, p); } };
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    // The Pay view's currency guards throw a plain Error, which an RPC non-answer must not absorb.
    const assertCurrent = (): void => { if (stale) throw new Error('The wallet or session changed.'); };
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus, assertCurrent)).rejects.toThrow('The wallet or session changed.');
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('refuses the approval before disclosure when the token balance moved away', async () => {
    const { ctx, session, wallet } = await checkout({});
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    chain.token = 0n;
    const disclosure = vi.fn<WalletDisclosureGate>(() => Promise.resolve({ assertCurrent: () => undefined }));
    await expect(grantApproval({ ...session, disclosure }, ctx, plan, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.token } });
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('refuses the ERC-20 payment after its approval when gas is no longer enough', async () => {
    const { ctx, session, wallet } = await checkout({});
    const chain = { ...plenty(), allowance: 10n ** 12n };
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    chain.native = 0n;
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('refuses a permit signature when the token balance is short (no signature request)', async () => {
    const { ctx, session, wallet } = await checkout({});
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), token: 1n }), nowSeconds: () => NOW, sleep };
    const disclosure = vi.fn<WalletDisclosureGate>(approved);
    await expect(preparePayment({ ...session, disclosure }, ctx, { usePermit: true }, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.token } });
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('refuses a permit signature after its disclosure when gas for the payment ran out', async () => {
    const { ctx, session, wallet } = await checkout({});
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const disclosure: WalletDisclosureGate = ({ method }) => {
      if (method === 'eth_signTypedData_v4') chain.native = 0n;
      return Promise.resolve({ assertCurrent: () => undefined });
    };
    await expect(preparePayment({ ...session, disclosure }, ctx, { usePermit: true }, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('refuses an allowance revocation the account cannot pay gas for', async () => {
    const { ctx, session, wallet } = await checkout({});
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), native: 0n, allowance: 5n }), nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const disclosure = vi.fn<WalletDisclosureGate>(approved);
    await expect(revokeApproval({ ...session, disclosure }, ctx, plan, rt, noStatus)).rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('lets an account with no tokens revoke a partial allowance: a revocation needs gas only', async () => {
    const chain = { ...plenty(), token: 0n, allowance: 5n };
    // The sent revocation lands, so the post-broadcast allowance read sees zero.
    const { ctx, session, wallet } = await checkout({}, new MockWallet({ mutateTx(tx) { chain.allowance = 0n; return tx; } }));
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    await revokeApproval(session, ctx, plan, rt, noStatus);
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
  });

  it('rechecks a revocation after disclosure, before it is requested', async () => {
    const { ctx, session, wallet } = await checkout({});
    const chain = { ...plenty(), allowance: 5n };
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const disclosure: WalletDisclosureGate = ({ method }) => {
      if (method === 'eth_sendTransaction') chain.native = 0n;
      return Promise.resolve({ assertCurrent: () => undefined });
    };
    await expect(revokeApproval({ ...session, disclosure }, ctx, plan, rt, noStatus)).rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
    expect(walletRequests(wallet)).toEqual([]);
    await noJournal();
  });

  it('notes an unreadable OP Stack L1 fee and checks the network fee without it', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const base = chainRpc(wallet, { ...plenty(), native: ETH / 2n + GAS * GAS_PRICE });
    const rpc: MockRpc = { ...base, request: (m, p) => (m === 'eth_call' && (p[0] as { to: string }).to.toLowerCase() === ORACLE
      ? Promise.reject(new Error('oracle down')) : base.request(m, p)) };
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const seen: string[] = [];
    await sendPayment(session, ctx, built, rt, (_m, o) => { if (o !== undefined) seen.push(o.message.key); });
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    expect(seen).toContain('transaction.status.feesUnverified');
    // The read network fee still counts: one wei less than amount plus gas times price is refused.
    const again = await checkout({ token: 'native', tokenAmount: '0.5' });
    const short = chainRpc(again.wallet, { ...plenty(), native: ETH / 2n + GAS * GAS_PRICE - 1n });
    const shortRpc: MockRpc = { ...short, request: (m, p) => (m === 'eth_call' && (p[0] as { to: string }).to.toLowerCase() === ORACLE
      ? Promise.reject(new Error('oracle down')) : short.request(m, p)) };
    await expect(preparePayment(again.session, again.ctx, { usePermit: false }, { ...rt, rpc: shortRpc }, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.estimated, values: { short: '0.000000000000000001' } } });
  });

  it('notes an unreadable fee price and checks the amounts only', async () => {
    const { ctx, session, wallet } = await checkout({});
    const chain = { ...plenty(), allowance: 10n ** 12n, gasPrice: '0x', native: 0n };
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const seen: string[] = [];
    await sendPayment(session, ctx, built, rt, (_m, o) => { if (o !== undefined) seen.push(o.message.key); });
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    expect(seen).toContain('transaction.status.feesUnverified');
  });
});

// One transaction's lower bound on this mock chain: estimated gas times price plus the oracle's L1 fee.
const TX_FEE = GAS * GAS_PRICE + 10n ** 12n;
const SMART_CODE = `0xef0100${'00'.repeat(20)}`; // EIP-7702 delegation designator; any deployed code reads the same
const keysOf = (seen: TransactionOutcome[]): string[] => seen.map((o) => o.message.key);

describe('accounts with code: fee-only shortfalls are unproven, not refused (N3)', () => {
  it('asks the wallet, noting the fees may need a sponsor, when only the network fee is short for a smart account', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), native: ETH / 2n, code: SMART_CODE }), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const seen: TransactionOutcome[] = [];
    await sendPayment(session, ctx, built, rt, (_m, o) => { if (o !== undefined) seen.push(o); });
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    expect(keysOf(seen)).toContain('transaction.status.feesShortUnlessSponsored');
  });

  it('asks the wallet for an ERC-20 payment with no native coin for gas from a smart account', async () => {
    const { ctx, session, wallet } = await checkout({});
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), native: 0n, allowance: 10n ** 12n, code: SMART_CODE }), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const seen: TransactionOutcome[] = [];
    await sendPayment(session, ctx, built, rt, (_m, o) => { if (o !== undefined) seen.push(o); });
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    expect(keysOf(seen)).toContain('transaction.status.feesShortUnlessSponsored');
  });

  it('still refuses a token or value shortfall for the same smart account', async () => {
    const token = await checkout({});
    const tokenRt: Runtime = { rpc: chainRpc(token.wallet, { ...plenty(), token: 1n, code: SMART_CODE }), nowSeconds: () => NOW, sleep };
    await expect(preparePayment(token.session, token.ctx, { usePermit: false }, tokenRt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.token } });
    expect(walletRequests(token.wallet)).toEqual([]);
    clearSession();
    const value = await checkout({ token: 'native', tokenAmount: '0.5' });
    const valueRt: Runtime = { rpc: chainRpc(value.wallet, { ...plenty(), native: ETH / 4n, code: SMART_CODE }), nowSeconds: () => NOW, sleep };
    await expect(preparePayment(value.session, value.ctx, { usePermit: false }, valueRt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.native } });
    expect(walletRequests(value.wallet)).toEqual([]);
  });

  it('does not refuse a fee-only shortfall when the account code is unreadable or malformed', async () => {
    for (const code of [new Error('down'), null, '0x0', 'nope']) {
      const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
      const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), native: ETH / 2n, code }), nowSeconds: () => NOW, sleep };
      const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
      const seen: TransactionOutcome[] = [];
      await sendPayment(session, ctx, built, rt, (_m, o) => { if (o !== undefined) seen.push(o); });
      expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
      expect(keysOf(seen)).toContain('transaction.status.feesShortUnlessSponsored');
      clearSession();
    }
  });
});

describe('unanswered gas estimate (N2)', () => {
  it('notes unverified fees, and still asks the wallet, when eth_estimateGas has no usable answer', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), estimate: new Error('estimate failed') }), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const seen: TransactionOutcome[] = [];
    await sendPayment(session, ctx, built, rt, (_m, o) => { if (o !== undefined) seen.push(o); });
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    expect(keysOf(seen)).toContain('transaction.status.feesUnverified');
  });
});

describe('a funds refusal never pre-empts the duplicate-attempt guard (B2)', () => {
  /** A real journal record of an earlier payment attempt for this invoice. */
  const recordPayment = async (ctx: PayContext, session: WalletSession): Promise<void> => {
    const key = paymentAttemptKey(84532, bytesToHex(invoiceDigest(ctx.review.invoice)));
    await withAttemptJournal((s) => beginAttempt({ key, chainId: 84532, account: session.account, kind: 'payment' }, s));
  };
  const duplicate = { translation: { key: DUPLICATE_ATTEMPT_MESSAGE } };
  const journalRefusal = { translation: { key: 'error.duplicateAttemptJournal.theWalletAttemptJournalIsUnavailableOrInvalidNoNew' } };
  /** The journal store still exists but every read of it fails. */
  const breakJournal = (): void => { stubJournalWindow(vi.stubGlobal, { getItem: () => { throw new Error('storage denied'); }, setItem: () => undefined }); };

  it('refuses a prepare that is short of funds as a duplicate when the invoice has a payment attempt', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    await recordPayment(ctx, session);
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), native: 0n }), nowSeconds: () => NOW, sleep };
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus)).rejects.toMatchObject(duplicate);
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('refuses a send that is short of funds as a duplicate', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    await recordPayment(ctx, session);
    chain.native = 0n;
    const disclosure = vi.fn<WalletDisclosureGate>(approved);
    await expect(sendPayment({ ...session, disclosure }, ctx, built, rt, noStatus)).rejects.toMatchObject(duplicate);
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('refuses an approval that is short of funds as a duplicate', async () => {
    const { ctx, session, wallet } = await checkout({});
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    await recordPayment(ctx, session);
    chain.token = 0n;
    const disclosure = vi.fn<WalletDisclosureGate>(approved);
    await expect(grantApproval({ ...session, disclosure }, ctx, plan, rt, noStatus)).rejects.toMatchObject(duplicate);
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('refuses a permit signature that is short of funds as a duplicate', async () => {
    const { ctx, session, wallet } = await checkout({});
    await recordPayment(ctx, session);
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), token: 1n }), nowSeconds: () => NOW, sleep };
    const disclosure = vi.fn<WalletDisclosureGate>(approved);
    await expect(preparePayment({ ...session, disclosure }, ctx, { usePermit: true }, rt, noStatus)).rejects.toMatchObject(duplicate);
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('keeps the funds refusal for a revocation, which is no payment step', async () => {
    const { ctx, session, wallet } = await checkout({});
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), native: 0n, allowance: 5n }), nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    await recordPayment(ctx, session);
    await expect(revokeApproval(session, ctx, plan, rt, noStatus)).rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('refuses with the journal refusal at prepare when the journal exists but cannot be read (R4)', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    breakJournal();
    await expect(withAttemptJournal((s) => readAttempts(s))).rejects.toThrow();
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), native: 0n }), nowSeconds: () => NOW, sleep };
    // R4: an unreadable journal now fails closed with its own refusal instead of hiding behind the funds refusal.
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus)).rejects.toMatchObject(journalRefusal);
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('refuses with the journal refusal at send when the journal became unreadable and the funds drained (R4)', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    breakJournal();
    chain.native = 0n;
    const disclosure = vi.fn<WalletDisclosureGate>(approved);
    await expect(sendPayment({ ...session, disclosure }, ctx, built, rt, noStatus)).rejects.toMatchObject(journalRefusal);
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('refuses with the journal refusal at approval when the journal became unreadable and the funds drained (R4)', async () => {
    const { ctx, session, wallet } = await checkout({});
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    breakJournal();
    chain.native = 0n;
    const disclosure = vi.fn<WalletDisclosureGate>(approved);
    await expect(grantApproval({ ...session, disclosure }, ctx, plan, rt, noStatus)).rejects.toMatchObject(journalRefusal);
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual([]);
  });

  it('keeps the funds refusal where no browser journal exists (Node runtime): nothing can be recorded (R4)', async () => {
    const native = await checkout({ token: 'native', tokenAmount: '0.5' }, new MockWallet(), { journal: false });
    expect(typeof window).toBe('undefined');
    const nativeRt: Runtime = { rpc: chainRpc(native.wallet, { ...plenty(), native: 0n }), nowSeconds: () => NOW, sleep };
    await expect(preparePayment(native.session, native.ctx, { usePermit: false }, nativeRt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.native } });
    expect(walletRequests(native.wallet)).toEqual([]);
    clearSession();
    const erc20 = await checkout({}, new MockWallet(), { journal: false });
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(erc20.wallet, chain), nowSeconds: () => NOW, sleep };
    await preparePayment(erc20.session, erc20.ctx, { usePermit: false }, rt, noStatus);
    const plan = await planApproval(erc20.ctx, erc20.session, USDC_84532, rt);
    chain.native = 0n;
    await expect(grantApproval(erc20.session, erc20.ctx, plan, rt, noStatus)).rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
    expect(walletRequests(erc20.wallet)).toEqual([]);
  });
});

describe('an allowance already in place is never refused at prepare (B1)', () => {
  // Token balance 50 of the 100 USDC invoice; gas for exactly one transaction.
  const short = (allowance: bigint): Chain => ({ ...plenty(), token: 50_000_000n, allowance, native: TX_FEE });

  it('prepares with a partial allowance, refuses the approval after the revoke, and lets the revoke reach the wallet', async () => {
    const chain = short(10_000_000n);
    const { ctx, session, wallet } = await checkout({}, new MockWallet({ mutateTx(tx) { chain.allowance = 0n; return tx; } }));
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    expect(walletRequests(wallet)).toEqual([]);
    const disclosure = vi.fn<WalletDisclosureGate>(approved);
    await expect(sendPayment({ ...session, disclosure }, ctx, built, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.token } });
    expect(disclosure).not.toHaveBeenCalled();
    await revokeApproval(session, ctx, await planApproval(ctx, session, USDC_84532, rt), rt, noStatus);
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    await expect(grantApproval({ ...session, disclosure }, ctx, plan, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.token } });
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
  });

  it('prepares with an excessive allowance, refuses the payment, and lets the revoke reach the wallet', async () => {
    const chain = short(10n ** 12n);
    const { ctx, session, wallet } = await checkout({}, new MockWallet({ mutateTx(tx) { chain.allowance = 0n; return tx; } }));
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    expect(walletRequests(wallet)).toEqual([]);
    const disclosure = vi.fn<WalletDisclosureGate>(approved);
    await expect(sendPayment({ ...session, disclosure }, ctx, built, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.token } });
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual([]);
    await revokeApproval(session, ctx, await planApproval(ctx, session, USDC_84532, rt), rt, noStatus);
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
  });
});

/** Rejects every transaction request with an internal error after the attempt is reserved: an unknown outcome. */
class UnknownOutcomeWallet extends MockWallet {
  public override request(args: { readonly method: string; readonly params?: readonly unknown[] | object }): Promise<unknown> {
    if (args.method !== 'eth_sendTransaction') return super.request(args);
    this.calls.push({ method: args.method, params: args.params });
    return Promise.reject(Object.assign(new Error('internal error'), { code: -32603 }));
  }
}

describe('a retried approval or revocation whose earlier request has an unknown outcome (R3)', () => {
  const duplicate = { translation: { key: DUPLICATE_ATTEMPT_MESSAGE } };
  const unknownAttempts = async (): Promise<string[]> => (await withAttemptJournal((s) => readAttempts(s))).map((a) => `${a.kind}:${a.status}`);

  it('refuses a drained approval retry as a duplicate, with no wallet request', async () => {
    const { ctx, session, wallet } = await checkout({}, new UnknownOutcomeWallet());
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    await expect(grantApproval(session, ctx, plan, rt, noStatus)).rejects.toThrow();
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    expect(await unknownAttempts()).toEqual(['approval:unknown']);
    chain.native = 0n;
    const disclosure = vi.fn<WalletDisclosureGate>(approved);
    await expect(grantApproval({ ...session, disclosure }, ctx, plan, rt, noStatus)).rejects.toMatchObject(duplicate);
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
  });

  it('refuses Prepare as a duplicate after an unknown approval attempt and a drained balance, with no wallet request', async () => {
    const { ctx, session, wallet } = await checkout({}, new UnknownOutcomeWallet());
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    await expect(grantApproval(session, ctx, plan, rt, noStatus)).rejects.toThrow();
    expect(await unknownAttempts()).toEqual(['approval:unknown']);
    chain.native = 0n;
    // Prepare counts the approve while the allowance is 0: the recorded attempt at it wins over the funds refusal.
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus)).rejects.toMatchObject(duplicate);
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
  });

  it('keeps the funds refusal at Prepare when a verified revoke started a new approval generation', async () => {
    const { ctx, session, wallet } = await checkout({}, new UnknownOutcomeWallet());
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    await expect(grantApproval(session, ctx, plan, rt, noStatus)).rejects.toThrow();
    expect(await unknownAttempts()).toEqual(['approval:unknown']);
    // The view records a verified revoke: the next approval is a new logical action, so the old attempt is not it.
    try {
      recordApprovalGeneration(approvalGenerationKey(84532, session.account, bytesToHex(invoiceDigest(ctx.review.invoice)), plan.token, plan.spender), `0x${'ab'.repeat(32)}`);
      chain.native = 0n;
      await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus))
        .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
      expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    } finally { clearAllApprovalGenerations(); }
  });

  it('refuses a drained revocation retry as a duplicate, with no wallet request', async () => {
    const { ctx, session, wallet } = await checkout({}, new UnknownOutcomeWallet());
    const chain = { ...plenty(), allowance: 5n };
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    await expect(revokeApproval(session, ctx, plan, rt, noStatus)).rejects.toThrow();
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    expect(await unknownAttempts()).toEqual(['approval:unknown']);
    chain.native = 0n;
    const disclosure = vi.fn<WalletDisclosureGate>(approved);
    await expect(revokeApproval({ ...session, disclosure }, ctx, plan, rt, noStatus)).rejects.toMatchObject(duplicate);
    expect(disclosure).not.toHaveBeenCalled();
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
  });

  it('keeps the funds refusal for the same approval on another invoice', async () => {
    const { ctx, session, wallet } = await checkout({}, new UnknownOutcomeWallet());
    const chain = plenty();
    const rt: Runtime = { rpc: chainRpc(wallet, chain), nowSeconds: () => NOW, sleep };
    await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    await expect(grantApproval(session, ctx, await planApproval(ctx, session, USDC_84532, rt), rt, noStatus)).rejects.toThrow();
    expect(await unknownAttempts()).toEqual(['approval:unknown']);
    const other = await contextFor({ memo: 'another invoice' });
    await preparePayment(session, other, { usePermit: false }, rt, noStatus);
    const plan = await planApproval(other, session, USDC_84532, rt);
    chain.native = 0n;
    await expect(grantApproval(session, other, plan, rt, noStatus)).rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
  });
});

describe('the payment after an unmined approval is priced at its floor (R1, R2)', () => {
  const isRouter = (tx: { to: string }): boolean => tx.to.toLowerCase() === FAKE_ROUTER.toLowerCase();
  /** Until the approval is mined, the node can only revert an estimate of the router payment. */
  const revertsForRouter = (tx: { to: string }): unknown => (isRouter(tx) ? new Error('execution reverted') : qty(GAS));
  const routerEstimates = (rpc: MockRpc): number => rpc.calls
    .filter((c) => c.method === 'eth_estimateGas' && isRouter(c.params[0] as { to: string })).length;
  const L1 = 10n ** 12n;

  it('prepares and grants a funded approval with no router estimate and no fee note', async () => {
    const chain: Chain = { ...plenty(), estimate: revertsForRouter };
    const { ctx, session, wallet } = await checkout({}, new MockWallet({ mutateTx(tx) { chain.allowance = 10n ** 12n; return tx; } }));
    const rpc = chainRpc(wallet, chain);
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    expect(routerEstimates(rpc)).toBe(0);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const seen: TransactionOutcome[] = [];
    await grantApproval(session, ctx, plan, rt, (_m, o) => { if (o !== undefined) seen.push(o); });
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    expect(keysOf(seen)).not.toContain('transaction.status.feesUnverified');
    expect(keysOf(seen)).toContain('transaction.status.approve');
    expect(routerEstimates(rpc)).toBe(0);
    // The approval itself is still estimated for real.
    expect(rpc.calls.some((c) => c.method === 'eth_estimateGas' && (c.params[0] as { to: string }).to.toLowerCase() === USDC_84532.toLowerCase())).toBe(true);
  });

  it('refuses the approval one wei below approve fee plus payment intrinsic-gas fee, and grants it at exactly that', async () => {
    // A large router estimate: if the payment were estimated, the exact balance below would be refused.
    const chain: Chain = { ...plenty(), estimate: (tx: { to: string }) => qty(isRouter(tx) ? 10_000_000n : GAS) };
    const { ctx, session, wallet } = await checkout({}, new MockWallet({ mutateTx(tx) { chain.allowance = 10n ** 12n; return tx; } }));
    const rpc = chainRpc(wallet, chain);
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const exact = GAS * GAS_PRICE + L1 + intrinsicGas(built.tx.data) * GAS_PRICE + L1 + built.tx.value;
    chain.native = exact - 1n;
    await expect(grantApproval(session, ctx, plan, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas, values: { short: '0.000000000000000001' } } });
    expect(walletRequests(wallet)).toEqual([]);
    await noJournal();
    chain.native = exact;
    const seen: TransactionOutcome[] = [];
    await grantApproval(session, ctx, plan, rt, (_m, o) => { if (o !== undefined) seen.push(o); });
    expect(walletRequests(wallet)).toEqual(['eth_sendTransaction']);
    expect(keysOf(seen)).not.toContain('transaction.status.feesUnverified');
    expect(routerEstimates(rpc)).toBe(0);
  });

  it('checks the payment alone, with its real estimate, at prepare when the allowance is exact (R2)', async () => {
    const PAY_GAS = 200_000n;
    const chain: Chain = { ...plenty(), estimate: (tx: { to: string }) => qty(isRouter(tx) ? PAY_GAS : GAS) };
    const { ctx, session, wallet } = await checkout({});
    chain.allowance = ctx.request.grossAmount;
    const rpc = chainRpc(wallet, chain);
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    chain.native = PAY_GAS * GAS_PRICE + L1 - 1n;
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas, values: { short: '0.000000000000000001' } } });
    expect(routerEstimates(rpc)).toBe(1);
    expect(walletRequests(wallet)).toEqual([]);
    chain.native = PAY_GAS * GAS_PRICE + L1;
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus)).resolves.toBeDefined();
    expect(routerEstimates(rpc)).toBe(2);
  });
});
