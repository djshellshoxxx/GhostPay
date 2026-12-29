import { eip712DomainSeparator, erc20MetadataAbi } from '@ghostpay/chain-adapters';
import { encodeFunctionResult } from 'viem/utils';
import { afterEach, expect, it, vi } from 'vitest';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { fakeManifest } from '../test/fakeManifest';
import { makeParsed, NOW, USDC_84532 } from '../test/invoiceFixtures';
import { stubJournalWindow } from '../test/locks';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { readAttempts } from './duplicateAttemptJournal';
import { createPayContext, reviewInvoice } from './pay';
import { grantApproval, planApproval, preparePayment, revokeApproval } from './payExec';
import { clearSession } from './session';
import { connectWallet } from './wallet';

const CHAIN = '0x14a34';
const OTHER = '0xaa36a7';
const HASH = `0x${'9'.repeat(64)}`;
const word = (n: bigint): string => `0x${n.toString(16).padStart(64, '0')}`;
const noop = (): void => undefined;

afterEach(() => {
  clearSession();
  vi.unstubAllGlobals();
});

async function checkout() {
  stubJournalWindow(vi.stubGlobal);
  const wallet = new MockWallet();
  const live = { network: CHAIN as unknown, onApprovalRead: noop, onReview: noop };
  const disclosure = vi.fn(() => {
    live.onReview();
    return Promise.resolve({ assertCurrent: noop });
  });
  const session = { ...await connectWallet({ id: 'test', kind: 'injected', name: 'Test wallet', provider: wallet }, 84532), disclosure };
  const { parsed } = await makeParsed();
  const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
  const rpc = mockRpc(84532, (method, params) => {
    const sent = wallet.sent;
    if (method === 'eth_chainId') return live.network;
    if (method === 'eth_getTransactionByHash' && sent !== undefined) {
      return { hash: HASH, from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'], chainId: CHAIN };
    }
    if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
    if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], sent);
    if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
    const { data } = params[0] as { data: string };
    if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
    if (data.startsWith('0x3644e515')) return eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_84532 });
    if (data.startsWith('0x7ecebe00')) return word(0n);
    if (data.startsWith('0xdd62ed3e')) {
      live.onApprovalRead();
      return word(sent === undefined && live.network === CHAIN ? 0n : ctx.request.grossAmount);
    }
    throw new Error('unexpected token request');
  });
  return { ctx, session, wallet, disclosure, live, rpc, rt: { rpc, nowSeconds: () => NOW, sleep: () => Promise.resolve() } };
}

it.each([undefined, null, 84532, '0x014a34', OTHER])('refuses an invalid live chain before allowance lookup (%s)', async (network) => {
  const { ctx, session, wallet, disclosure, live, rpc, rt } = await checkout();
  live.network = network;
  await expect(planApproval(ctx, session, USDC_84532, rt)).rejects.toThrow();
  expect(rpc.calls).toEqual([{ method: 'eth_chainId', params: [] }]);
  expect(disclosure).not.toHaveBeenCalled();
  expect(wallet.sent).toBeUndefined();
});

it.each(['grant', 'revoke'] as const)('checks the RPC before %s disclosure and reservation', async (action) => {
  const { ctx, session, wallet, disclosure, live, rpc, rt } = await checkout();
  const plan = await planApproval(ctx, session, USDC_84532, rt);
  rpc.calls.length = 0;
  live.network = OTHER;
  const submit = action === 'grant' ? grantApproval : revokeApproval;
  await expect(submit(session, ctx, plan, rt, noop)).rejects.toThrow(/chain differs from the invoice/);
  expect(disclosure).not.toHaveBeenCalled();
  expect(rpc.calls).toEqual([{ method: 'eth_chainId', params: [] }]);
  expect(wallet.sent).toBeUndefined();
  expect(readAttempts()).toEqual([]);
});

it('never treats a switched allowance during permit review as proof the router is already allowed', async () => {
  const { ctx, session, wallet, live, rt, rpc } = await checkout();
  live.onReview = () => { live.onApprovalRead = () => { live.network = OTHER; }; };
  await expect(preparePayment(session, ctx, { usePermit: true }, rt, noop)).rejects.toThrow(/chain differs from the invoice/);
  expect(rpc.calls.at(-1)).toEqual({ method: 'eth_chainId', params: [] });
  expect(wallet.calls.some(({ method }) => method === 'eth_signTypedData_v4')).toBe(false);
  expect(readAttempts()).toEqual([]);
});

it('preserves an approval hash if the network changes in the final allowance read', async () => {
  const { ctx, session, wallet, live, rt, rpc } = await checkout();
  const plan = await planApproval(ctx, session, USDC_84532, rt);
  live.onApprovalRead = () => { if (wallet.sent !== undefined) live.network = OTHER; };
  const broadcast = vi.fn();
  await expect(grantApproval(session, ctx, plan, rt, noop, undefined, broadcast)).rejects.toMatchObject({
    hash: HASH, outcome: { phase: 'verification-incomplete' },
  });
  expect(broadcast).toHaveBeenCalledExactlyOnceWith(HASH);
  expect(readAttempts()).toMatchObject([{ kind: 'approval', hash: HASH, status: 'submitted' }]);
  expect(wallet.calls.filter(({ method }) => method === 'eth_sendTransaction')).toHaveLength(1);
  expect(rpc.calls.at(-1)).toEqual({ method: 'eth_chainId', params: [] });
});
