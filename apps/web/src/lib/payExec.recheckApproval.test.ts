import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { FAKE_ROUTER, fakeManifest } from '../test/fakeManifest';
import { NOW, USDC_84532, makeParsed } from '../test/invoiceFixtures';
import { stubJournalWindow } from '../test/locks';
import { MockWallet } from '../test/mockWallet';
import { mockRpc, type MockRpc } from '../test/mockRpc';
import { ATTEMPT_JOURNAL_KEY } from './duplicateAttemptJournal';
import { userMessage } from './errors';
import { createPayContext, reviewInvoice, type PayContext } from './pay';
import { PostBroadcastError, grantApproval, planApproval, recheckApproval, type ApprovalPlan, type Runtime } from './payExec';
import { clearSession } from './session';
import { connectWallet, type WalletSession } from './wallet';

afterEach(() => {
  clearSession();
  vi.unstubAllGlobals();
});

const sleep = (): Promise<void> => Promise.resolve();
const noStatus = (): void => undefined;
const HASH = `0x${'9'.repeat(64)}`;

async function setup(): Promise<{ ctx: PayContext; session: WalletSession; wallet: MockWallet }> {
  const { parsed } = await makeParsed();
  const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
  const wallet = new MockWallet();
  const session = await connectWallet({ id: 'm', name: 'Mock', kind: 'injected', provider: wallet }, 84532);
  return { ctx, session, wallet };
}

/** A chain on which the approval is visible but mined only once `mined` is set; the allowance follows the mined call. */
function slowChain(wallet: MockWallet, state: { mined: '0x1' | '0x0' | undefined; allowance?: bigint; seenData?: string; hidden?: boolean }): MockRpc {
  return mockRpc(84532, (method, params) => {
    const s = wallet.sent;
    if (method === 'eth_chainId') return '0x14a34';
    if (method === 'eth_call') {
      const mined = state.mined === '0x1' && s !== undefined ? BigInt(`0x${String(s['data']).slice(-64)}`) : 0n;
      return `0x${(state.allowance ?? mined).toString(16).padStart(64, '0')}`;
    }
    if (method === 'eth_getTransactionByHash') {
      return s === undefined || state.hidden === true ? null : { hash: params[0], from: s['from'], to: s['to'], input: state.seenData ?? s['data'], value: s['value'], chainId: '0x14a34' };
    }
    if (method === 'eth_getTransactionReceipt') return state.mined === undefined ? null : checkoutReceipt(params[0], s, state.mined);
    if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
    throw new Error(`unexpected ${method}`);
  });
}

const sends = (w: MockWallet): number => w.calls.filter((c) => c.method === 'eth_sendTransaction').length;

/** The approval is broadcast and recorded, but its receipt outlasts the wait in grantApproval (K1). */
async function timedOutApproval(): Promise<{ ctx: PayContext; session: WalletSession; wallet: MockWallet; plan: ApprovalPlan; rt: Runtime; state: Parameters<typeof slowChain>[1]; journal: Map<string, string> }> {
  const journal = stubJournalWindow(vi.stubGlobal);
  const { ctx, session, wallet } = await setup();
  const state: Parameters<typeof slowChain>[1] = { mined: undefined };
  const rt: Runtime = { rpc: slowChain(wallet, state), nowSeconds: () => NOW, sleep };
  const plan = await planApproval(ctx, session, USDC_84532, rt);
  const error: unknown = await grantApproval(session, ctx, plan, rt, noStatus).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(PostBroadcastError);
  expect(error).toMatchObject({ hash: HASH });
  expect(userMessage(error)).toMatch(/approval was not confirmed/);
  expect(sends(wallet)).toBe(1);
  return { ctx, session, wallet, plan, rt, state, journal };
}

const attempts = (journal: Map<string, string>): unknown => JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]');

describe('recheckApproval: the recorded approval hash, checked again without sending (K1)', () => {
  it('stays pending without a receipt, then confirms the same hash with the allowance read back', async () => {
    const { ctx, session, wallet, plan, rt, state, journal } = await timedOutApproval();
    const recorded = attempts(journal);
    expect(recorded).toMatchObject([{ kind: 'approval', status: 'submitted', hash: HASH }]);

    await expect(recheckApproval(session, ctx, plan, HASH, rt, noStatus)).resolves.toEqual({ state: 'pending' });
    state.mined = '0x1';
    const msgs: string[] = [];
    await expect(recheckApproval(session, ctx, plan, HASH, rt, (m) => msgs.push(m))).resolves.toEqual({ state: 'confirmed', allowance: plan.need });
    expect(msgs.join(' ')).not.toMatch(/Approve exactly/);
    // Read-only: no wallet request, no new attempt and the recorded approval is unchanged.
    expect(sends(wallet)).toBe(1);
    expect(wallet.calls.filter((c) => c.method === 'eth_signTypedData_v4')).toHaveLength(0);
    expect(attempts(journal)).toEqual(recorded);
  });

  it('reports a reverted approval as reverted, never as confirmed', async () => {
    const { ctx, session, wallet, plan, rt, state } = await timedOutApproval();
    state.mined = '0x0';
    await expect(recheckApproval(session, ctx, plan, HASH, rt, noStatus)).resolves.toEqual({ state: 'reverted' });
    expect(sends(wallet)).toBe(1);
  });

  it('keeps the broadcast unresolved when the mined allowance is short of the payment', async () => {
    const { ctx, session, plan, rt, state } = await timedOutApproval();
    state.mined = '0x1';
    state.allowance = plan.need - 1n;
    const error: unknown = await recheckApproval(session, ctx, plan, HASH, rt, noStatus).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PostBroadcastError);
    expect(error).toMatchObject({ hash: HASH });
    expect(userMessage(error)).toMatch(/did not take effect.*do not send again/);
  });

  it('C5-PAY-1: retries a lagging post-receipt allowance read until the RPC catches up', async () => {
    const { ctx, session, wallet, plan, state } = await timedOutApproval();
    state.mined = '0x1';
    let reads = 0;
    const sleeps: number[] = [];
    const rpc = mockRpc(84532, (method, params) => {
      const s = wallet.sent;
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_call') {
        reads += 1;
        const value = reads < 3 ? 0n : plan.need;
        return `0x${value.toString(16).padStart(64, '0')}`;
      }
      if (method === 'eth_getTransactionByHash') {
        return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
      }
      if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], s, '0x1');
      if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
      throw new Error(`unexpected ${method}`);
    });
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } };
    await expect(recheckApproval(session, ctx, plan, HASH, rt, noStatus)).resolves.toEqual({ state: 'confirmed', allowance: plan.need });
    expect(reads).toBe(3);
    expect(sleeps).toEqual([1500, 1500]);
  });

  it('C5-PAY-1: stops retrying allowance reads once assertCurrent fails', async () => {
    const { ctx, session, wallet, plan, state } = await timedOutApproval();
    state.mined = '0x1';
    state.allowance = 0n;
    let stale = false;
    const sleeps: number[] = [];
    const rt: Runtime = { rpc: slowChain(wallet, state), nowSeconds: () => NOW, sleep: (ms) => { sleeps.push(ms); stale = true; return Promise.resolve(); } };
    const assertCurrent = (): void => {
      if (stale) throw new Error('checkout changed');
    };
    await expect(recheckApproval(session, ctx, plan, HASH, rt, noStatus, assertCurrent)).rejects.toThrow(/checkout changed/);
    expect(sleeps).toEqual([1500]);
  });

  it('refuses a mined approve whose calldata differs from the reviewed one (a larger grant)', async () => {
    const { ctx, session, plan, rt, state } = await timedOutApproval();
    state.mined = '0x1';
    state.allowance = plan.need * 5n;
    state.seenData = `0x095ea7b3${FAKE_ROUTER.slice(2).toLowerCase().padStart(64, '0')}${(plan.need * 5n).toString(16).padStart(64, '0')}`;
    const error: unknown = await recheckApproval(session, ctx, plan, HASH, rt, noStatus).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PostBroadcastError);
    expect(userMessage(error)).toMatch(/call data/i);
  });

  it('never confirms a receipt for a transaction the RPC will not return, even with enough allowance', async () => {
    const { ctx, session, wallet, plan, rt, state, journal } = await timedOutApproval();
    state.mined = '0x1';
    state.allowance = plan.need;
    state.hidden = true;
    const recorded = attempts(journal);
    const error: unknown = await recheckApproval(session, ctx, plan, HASH, rt, noStatus).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PostBroadcastError);
    expect(error).toMatchObject({ hash: HASH });
    expect(sends(wallet)).toBe(1);
    expect(attempts(journal)).toEqual(recorded);
  });

  it('refuses before any RPC request for a malformed hash, a plan that needed no approval or no RPC', async () => {
    const { ctx, session, wallet } = await setup();
    const rpc = slowChain(wallet, { mined: '0x1' });
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const plan: ApprovalPlan = { token: USDC_84532, spender: FAKE_ROUTER, need: ctx.request.grossAmount, have: 0n, required: true };
    const walletCalls = wallet.calls.length;
    await expect(recheckApproval(session, ctx, plan, '0x1234', rt, noStatus)).rejects.toThrow(/review/i);
    await expect(recheckApproval(session, ctx, { ...plan, required: false, have: plan.need }, HASH, rt, noStatus)).rejects.toThrow(/review/i);
    await expect(recheckApproval(session, ctx, { ...plan, need: plan.need + 1n }, HASH, rt, noStatus)).rejects.toThrow(/review/i);
    await expect(recheckApproval(session, ctx, plan, HASH, { ...rt, rpc: undefined }, noStatus)).rejects.toThrow(/needs an RPC/);
    expect(rpc.calls).toHaveLength(0);
    expect(wallet.calls).toHaveLength(walletCalls);
  });
});
