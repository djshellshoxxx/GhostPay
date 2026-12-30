import { eip712DomainSeparator, erc20MetadataAbi } from '@ghostpay/chain-adapters';
import { encodeFunctionResult } from 'viem/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { FAKE_ROUTER, fakeManifest } from '../test/fakeManifest';
import { NOW, USDC_84532, makeParsed } from '../test/invoiceFixtures';
import { stubJournalWindow } from '../test/locks';
import { mockRpc, type MockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { readAttempts, withAttemptJournal } from './duplicateAttemptJournal';
import { createPayContext, reviewInvoice, type PayContext } from './pay';
import { FUNDS_ERROR_KEYS } from './payFunds';
import { grantApproval, planApproval, preparePayment, revokeApproval, sendPayment, type Runtime } from './payExec';
import { clearSession } from './session';
import type { TransactionOutcome } from './transactionOutcome';
import { connectWallet, type WalletInfo, type WalletSession } from './wallet';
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

interface Chain { native: bigint; token: bigint; allowance: bigint; gasPrice: unknown; l1: bigint }
const WALLET_REQUESTS = ['eth_sendTransaction', 'eth_signTypedData_v4'];
const walletRequests = (wallet: MockWallet): string[] => wallet.calls.map((c) => c.method).filter((m) => WALLET_REQUESTS.includes(m));

/** Base Sepolia (OP Stack) answers: balances, allowance, permit reads, fee oracle and the broadcast transaction. */
function chainRpc(wallet: MockWallet, chain: Chain, balance?: () => unknown): MockRpc {
  return mockRpc(84532, (method, params) => {
    switch (method) {
      case 'eth_chainId': return '0x14a34';
      case 'eth_getBalance': return balance === undefined ? qty(chain.native) : balance();
      case 'eth_gasPrice': return chain.gasPrice;
      case 'eth_estimateGas': return qty(GAS);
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

async function checkout(patch: Parameters<typeof makeParsed>[0], wallet = new MockWallet()): Promise<{ ctx: PayContext; session: WalletSession; wallet: MockWallet }> {
  stubJournalWindow(vi.stubGlobal);
  const { parsed } = await makeParsed(patch);
  const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
  const session = await connectWallet(winfo(wallet), 84532);
  return { ctx, session, wallet };
}

const plenty = (): Chain => ({ native: ETH, token: 10n ** 12n, allowance: 0n, gasPrice: qty(GAS_PRICE), l1: 10n ** 12n });
const noJournal = async (): Promise<void> => { expect(await withAttemptJournal((s) => readAttempts(s))).toEqual([]); };

describe('native payment affordability', () => {
  it('refuses at prepare when the balance does not cover the amount, before any wallet request', async () => {
    const { ctx, session, wallet } = await checkout({ token: 'native', tokenAmount: '0.5' });
    const rt: Runtime = { rpc: chainRpc(wallet, { ...plenty(), native: ETH / 4n }), nowSeconds: () => NOW, sleep };
    await expect(preparePayment(session, ctx, { usePermit: false }, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.native, values: { have: '0.25', need: '0.5', symbol: 'ETH' } } });
    expect(walletRequests(wallet)).toEqual([]);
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
    await expect(preparePayment(session, ctx, { usePermit: true }, rt, noStatus))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.token } });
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
    await expect(revokeApproval(session, ctx, plan, rt, noStatus)).rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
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
