import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { createTestLocks, stubJournalWindow } from '../test/locks';
import type { AttemptLockManager } from './duplicateAttemptJournal';
import { ANNOUNCEMENT_TOPIC, ChainAdapterError, PERMIT_STATES, chainlinkAggregatorAbi, erc2612PermitAbi, erc20MetadataAbi, eip712DomainSeparator, type FeedConfig } from '@ghostpay/chain-adapters';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeAbiParameters, encodeFunctionResult } from 'viem/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ATTEMPT_JOURNAL_KEY, ATTEMPT_JOURNAL_LOCK, clearAttemptLocked, readAttempts } from './duplicateAttemptJournal';
import { FAKE_ROUTER, fakeManifest } from '../test/fakeManifest';
import { NOW, USDC_84532, makeParsed } from '../test/invoiceFixtures';
import { MOCK_ACCOUNT, MockWallet } from '../test/mockWallet';
import { mockRpc, type MockRpc } from '../test/mockRpc';
import { DEADLINE_SECONDS, buildFinal, createPayContext, permitPreflightReader, permitStateMessage, reviewInvoice, type BufferQuote, type PayContext } from './pay';
import { PermitRejectedError, PostBroadcastError, approvalScope, buildReceipt, classifyAllowance, classifyPayerPermit, grantApproval, planApproval, preparePayment, previousCheckoutApproval, revalidateAllowance, revokeApproval, sendPayment, submitTx, type ApprovalPlan, type Runtime } from './payExec';
import { clearSession } from './session';
import { PreparedPaymentStaleError, userMessage } from './errors';
import { SubmissionMismatchError, connectWallet, type WalletInfo, type WalletSession } from './wallet';

afterEach(() => {
  clearSession();
  vi.unstubAllGlobals();
});

/** In-memory attempt journal so a test can prove that no wallet attempt was reserved. */
function stubAttemptJournal(): Map<string, string> {
  return stubJournalWindow(vi.stubGlobal);
}

/** A session whose provider runs `hook` after each wallet answer (models time passing during a wallet await). */
function delayedSession(session: WalletSession, wallet: MockWallet, hook: (method: string) => void): WalletSession {
  return { ...session, wallet: { ...session.wallet, provider: {
    request: async (args: Parameters<MockWallet['request']>[0]) => {
      const answer = await wallet.request(args);
      hook(args.method);
      return answer;
    },
  } } };
}

const sleep = (): Promise<void> => Promise.resolve();
const noStatus = (): void => undefined;
const winfo = (w: { request: WalletInfo['provider']['request'] }): WalletInfo => ({ id: 'm', name: 'Mock', kind: 'injected', provider: w });

async function setup(patch: Parameters<typeof makeParsed>[0] = {}, wallet = new MockWallet()): Promise<{ ctx: PayContext; session: WalletSession; wallet: MockWallet }> {
  const { parsed } = await makeParsed(patch);
  const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
  const session = await connectWallet(winfo(wallet), 84532);
  return { ctx, session, wallet };
}

/** An RPC that reports exactly what the wallet "broadcast" (so a mutating wallet is visible to the verifier). */
function chainSeeing(wallet: MockWallet, extra: (m: string, p: readonly unknown[]) => unknown = () => undefined): MockRpc {
  return mockRpc(84532, (method, params) => {
    if (method === 'eth_chainId') return '0x14a34';
    const x = extra(method, params);
    if (x !== undefined) return x;
    if (method === 'eth_getTransactionByHash') {
      const s = wallet.sent;
      return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
    }
    if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
    if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], wallet.sent);
    throw new Error(`unexpected ${method}`);
  });
}

describe('gas buffer re-check before the wallet is asked (spec 13)', () => {
  const quote = (gasLimit: bigint, gweiPrice: bigint): BufferQuote => ({
    bufferWei: gasLimit * gweiPrice * 2_000_000_000n * 12n / 10n, maxFeePerGas: gweiPrice * 2_000_000_000n, gasLimit, safetyBps: 2000n,
    quotedAt: NOW, expiresAt: NOW + 60, gasSource: 'simulated',
  });
  it('blocks the send without contacting the wallet when gas rose above the prepared buffer', async () => {
    const { ctx, session, wallet } = await setup();
    const rpc = chainSeeing(wallet, (m) => (m === 'eth_gasPrice' ? `0x${(3n * 10n ** 9n).toString(16)}` : undefined));
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false, buffer: quote(100_000n, 1n) }, rt, noStatus);
    const prepared = rpc.calls.length; // prepare reads allowance and balances; the send must not reach its dry run
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/Gas prices rose/);
    expect(wallet.sent).toBeUndefined();
    expect(rpc.calls.slice(prepared).some((c) => c.method === 'eth_call')).toBe(false);
  });
  it('refuses a buffered payment with no RPC to re-check gas', async () => {
    const { ctx, session, wallet } = await setup();
    const rt: Runtime = { rpc: undefined, nowSeconds: () => NOW };
    const built = await preparePayment(session, ctx, { usePermit: false, buffer: quote(100_000n, 1n) }, rt, noStatus);
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/needs an RPC/);
    expect(wallet.sent).toBeUndefined();
  });
});

describe('invoice and quote expiry at the final send (A3-2)', () => {
  it('refuses with nothing sent when the invoice expired after prepare', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const exp = ctx.review.invoice.expiresAt;
    let now = exp - 60;
    const rt: Runtime = { rpc: undefined, nowSeconds: () => now };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    expect(built.preview.deadline).toBe(BigInt(exp - 1)); // integration: last payable second
    now = exp + 30;
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/invoice has expired.*Nothing was sent/);
    expect(wallet.sent).toBeUndefined();
  });
  it('refuses with nothing sent when the buffer quote expired after prepare', async () => {
    const { ctx, session, wallet } = await setup();
    let now = NOW;
    const rt: Runtime = { rpc: undefined, nowSeconds: () => now };
    const q: BufferQuote = { bufferWei: 1n, maxFeePerGas: 1n, gasLimit: 1n, safetyBps: 0n, quotedAt: NOW, expiresAt: NOW + 60, gasSource: 'default' };
    const built = await preparePayment(session, ctx, { usePermit: false, buffer: q }, rt, noStatus);
    now = NOW + 61;
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/gas buffer quote expired/);
    expect(wallet.sent).toBeUndefined();
  });
});

describe('native payment end to end (mock wallet, mock RPC)', () => {
  it('prepares, passes the gate, sends and verifies on the user RPC', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rpc = chainSeeing(wallet);
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const res = await sendPayment(session, ctx, built, rt, noStatus);
    expect(res.verification).toBe('verified');
    expect(res.receipt).toEqual({ status: 'success', blockNumber: 100n });
    expect(wallet.sent?.['data']).toBe(built.tx.data);
    expect(wallet.sent?.['to']).toBe(FAKE_ROUTER);
    const receipt = buildReceipt(ctx, built, res, new Date('2026-01-01T00:00:00Z'));
    expect(receipt).toMatchObject({ kind: 'ghostpay-local-receipt', status: 'included', chainId: 84532, gross: '500000000000000000', createdAt: '2026-01-01T00:00:00.000Z' });
    expect(JSON.stringify(receipt)).not.toMatch(/secret|private/i);
  });

  it('rejects another transaction receipt after broadcast while preserving the submitted hash and preventing resend', async () => {
    const journal = stubAttemptJournal();
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rpc = chainSeeing(wallet, (m) => (m === 'eth_getTransactionReceipt'
      ? { transactionHash: `0x${'8'.repeat(64)}`, status: '0x1', blockNumber: '0x64', to: FAKE_ROUTER }
      : undefined));
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const hash = `0x${'9'.repeat(64)}`;
    const p = sendPayment(session, ctx, built, rt, noStatus);
    await expect(p).rejects.toThrow(PostBroadcastError);
    await expect(p).rejects.toMatchObject({ hash, outcome: { phase: 'verification-incomplete', hash }, cause: { field: 'hash' } });
    expect(JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]')).toMatchObject([{ kind: 'payment', status: 'submitted', hash }]);
    expect(rpc.calls.filter((call) => call.method === 'eth_getTransactionByHash')).toHaveLength(1);
    expect(rpc.calls.filter((call) => call.method === 'eth_getTransactionReceipt')).toHaveLength(1);
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/previous wallet attempt/);
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it.each(['0x2', '0xf', '0xffffffffffffffff'])(
    'keeps an unsupported receipt status %s unconfirmed and prevents another wallet send', async (status) => {
      const journal = stubAttemptJournal();
      const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
      const rpc = chainSeeing(wallet, (method, params) => (method === 'eth_getTransactionReceipt'
        ? { transactionHash: params[0], status, blockNumber: '0x64', to: FAKE_ROUTER }
        : undefined));
      const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
      const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
      const hash = `0x${'9'.repeat(64)}`;
      const payment = sendPayment(session, ctx, built, rt, noStatus);
      await expect(payment).rejects.toThrow(PostBroadcastError);
      await expect(payment).rejects.toMatchObject({
        hash,
        outcome: { phase: 'verification-incomplete', hash },
        cause: { translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' } },
      });
      expect(JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]')).toMatchObject([{ kind: 'payment', status: 'submitted', hash }]);
      expect(rpc.calls.filter((call) => call.method === 'eth_getTransactionByHash')).toHaveLength(1);
      expect(rpc.calls.filter((call) => call.method === 'eth_getTransactionReceipt')).toHaveLength(1);
      expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
      await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/previous wallet attempt/);
      expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
    },
  );

  it.each(['hash', 'input', 'fallback data'] as const)(
    'keeps JSON-array transaction %s unconfirmed after broadcast and prevents another send', async (field) => {
      const journal = stubAttemptJournal();
      const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
      const rpc = chainSeeing(wallet, (method, params) => {
        if (method !== 'eth_getTransactionByHash') return undefined;
        const sent = wallet.sent;
        if (sent === undefined) return null;
        const transaction = { hash: params[0], from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'], chainId: '0x14a34' };
        const malformed = field === 'hash' ? { hash: [params[0]] }
          : field === 'input' ? { input: [sent['data']] } : { input: undefined, data: [sent['data']] };
        return { ...transaction, ...malformed };
      });
      const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
      const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
      const hash = `0x${'9'.repeat(64)}`;
      const payment = sendPayment(session, ctx, built, rt, noStatus);
      await expect(payment).rejects.toThrow(PostBroadcastError);
      await expect(payment).rejects.toMatchObject({
        hash,
        outcome: { phase: 'verification-incomplete', hash },
        cause: { translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedTransactionShape' } },
      });
      expect(JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]')).toMatchObject([{ kind: 'payment', status: 'submitted', hash }]);
      expect(rpc.calls.filter((call) => call.method === 'eth_getTransactionByHash')).toHaveLength(1);
      expect(rpc.calls.filter((call) => call.method === 'eth_getTransactionReceipt')).toHaveLength(0);
      expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
      await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/previous wallet attempt/);
      expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
    },
  );

  it('refuses when the invoice authority changes during the final wallet recheck', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    let current = true;
    const guardedSession = { ...session, wallet: { ...session.wallet, provider: {
      request: async (args: Parameters<MockWallet['request']>[0]) => {
        const value = await wallet.request(args);
        if (args.method === 'net_version') current = false;
        return value;
      },
    } } };
    const rt: Runtime = { rpc: undefined, nowSeconds: () => NOW };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    await expect(sendPayment(guardedSession, ctx, built, rt, noStatus, () => {
      if (!current) throw new Error('invoice changed during wallet check');
    })).rejects.toThrow('invoice changed during wallet check');
    expect(wallet.sent).toBeUndefined();
  });
  it('rechecks the payment deadline after final wallet network awaits', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    let now = NOW;
    const rt: Runtime = { rpc: undefined, nowSeconds: () => now };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const guardedSession = { ...session, wallet: { ...session.wallet, provider: {
      request: async (args: Parameters<MockWallet['request']>[0]) => {
        const answer = await wallet.request(args);
        if (args.method === 'net_version') now = Number(built.preview.deadline);
        return answer;
      },
    } } };
    await expect(sendPayment(guardedSession, ctx, built, rt, noStatus)).rejects.toThrow(/expired/);
    expect(wallet.sent).toBeUndefined();
  });
  it('works without an RPC but says it could not verify', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rt: Runtime = { rpc: undefined, nowSeconds: () => NOW };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const msgs: string[] = [];
    const res = await sendPayment(session, ctx, built, rt, (m) => msgs.push(m));
    expect(res.verification).toBe('no-rpc');
    expect(res.receipt).toBeUndefined();
    expect(msgs.join(' ')).toMatch(/could not independently verify/);
    expect(wallet.sent).toBeDefined();
    expect(buildReceipt(ctx, built, res, new Date()).status).toBe('unconfirmed');
  });

  it('REFUSES (reports) a wallet that mutates the transaction before broadcasting', async () => {
    const mutate = (tx: Record<string, unknown>): Record<string, unknown> => ({ ...tx, data: `${String(tx['data']).slice(0, -2)}ff` });
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' }, new MockWallet({ mutateTx: mutate }));
    const rt: Runtime = { rpc: chainSeeing(wallet), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const p = sendPayment(session, ctx, built, rt, noStatus);
    await expect(p).rejects.toThrow(PostBroadcastError);
    await expect(p).rejects.toMatchObject({ cause: expect.any(SubmissionMismatchError) as unknown, hash: `0x${'9'.repeat(64)}` });
    await expect(p).rejects.toThrow(/differs from the preview \(call data\)/);
  });

  it('catches a wallet that redirects value or the destination', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' }, new MockWallet({ mutateTx: (tx) => ({ ...tx, value: '0x1' }) }));
    const rt: Runtime = { rpc: chainSeeing(wallet), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toMatchObject({ cause: { field: 'value' } });
    const w2 = new MockWallet({ mutateTx: (tx) => ({ ...tx, to: '0x9999999999999999999999999999999999999999' }) });
    const s2 = await setup({ token: 'native', tokenAmount: '0.5' }, w2);
    const rt2: Runtime = { rpc: chainSeeing(w2), nowSeconds: () => NOW, sleep };
    const b2 = await preparePayment(s2.session, s2.ctx, { usePermit: false }, rt2, noStatus);
    await expect(sendPayment(s2.session, s2.ctx, b2, rt2, noStatus)).rejects.toMatchObject({ cause: { field: 'destination contract' } });
  });

  it('catches a wallet that lies about the chain (the independent RPC sees another chain id)', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_getTransactionByHash') return { hash: params[0], from: wallet.sent?.['from'], to: wallet.sent?.['to'], input: wallet.sent?.['data'], value: wallet.sent?.['value'], chainId: '0x1' };
      throw new Error('x');
    });
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toMatchObject({ cause: { field: 'chain' } });
  });

  it('never reaches the wallet when the final gate fails', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rt: Runtime = { rpc: undefined, nowSeconds: () => NOW };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const last = built.tx.data.slice(-1);
    const tampered = { ...built, tx: { ...built.tx, data: `${built.tx.data.slice(0, -1)}${last === '0' ? '1' : '0'}` as `0x${string}` } };
    await expect(sendPayment(session, ctx, tampered, rt, noStatus)).rejects.toThrow();
    expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  });

  it('refuses to send an expired prepared payment', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const built = await preparePayment(session, ctx, { usePermit: false }, { rpc: undefined, nowSeconds: () => NOW }, noStatus);
    await expect(sendPayment(session, ctx, built, { rpc: undefined, nowSeconds: () => NOW + 3600 }, noStatus)).rejects.toThrow(/expired/);
    expect(wallet.sent).toBeUndefined();
  });

  it('surfaces a user rejection and sends nothing', async () => {
    const { ctx, session } = await setup({ token: 'native', tokenAmount: '0.5' }, new MockWallet({ rejectSend: true }));
    const rt: Runtime = { rpc: undefined, nowSeconds: () => NOW };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/rejected the request/);
  });

  it('records a reverted receipt', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rpc = chainSeeing(wallet, (m, params) => (m === 'eth_getTransactionReceipt' ? checkoutReceipt(params[0], wallet.sent, '0x0', '0x1') : undefined));
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const res = await sendPayment(session, ctx, built, rt, noStatus);
    expect(res.receipt?.status).toBe('reverted');
    expect(buildReceipt(ctx, built, res, new Date()).status).toBe('reverted');
  });
});

describe('L2-F1: the pre-send dry run on the user RPC', () => {
  it('refuses a revert that the verified RPC client reports only as a flag, and never asks the wallet', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rpc = chainSeeing(wallet, (m) => {
      if (m === 'eth_call') throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error 3', { reverted: true });
      return undefined;
    });
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/would revert/);
    expect(wallet.sent).toBeUndefined();
  });

  it('shows a dry run the node cannot run as a warning while the wallet is asked, without blocking the payment', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rpc = chainSeeing(wallet, (m) => {
      if (m === 'eth_call') throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32601');
      return undefined;
    });
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const msgs: string[] = [];
    const res = await sendPayment(session, ctx, built, rt, (m) => msgs.push(m));
    expect(res.verification).toBe('verified');
    expect(wallet.sent?.['to']).toBe(FAKE_ROUTER);
    expect(msgs[0]).toMatch(/^Waiting for wallet confirmation/);
    expect(msgs.length).toBeGreaterThan(1);
    for (const m of msgs) expect(m).toMatch(/could not dry-run this payment/);
  });

  it('a dry run that passes adds no warning', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rpc = chainSeeing(wallet, (m) => (m === 'eth_call' ? '0x' : undefined));
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const msgs: string[] = [];
    await sendPayment(session, ctx, built, rt, (m) => msgs.push(m));
    expect(msgs.length).toBeGreaterThan(0);
    for (const m of msgs) expect(m).not.toMatch(/dry-run/);
  });
});

describe('ERC-20 flows', () => {
  const OWNER = MOCK_ACCOUNT as `0x${string}`;
  it('plans the exact approval without sending, then grants exactly that amount and verifies it', async () => {
    const { ctx, session, wallet } = await setup();
    let allowance = 0n;
    const rpc = chainSeeing(wallet, (m) => {
      if (m === 'eth_call') {
        return `0x${allowance.toString(16).padStart(64, '0')}`;
      }
      if (m === 'eth_getTransactionByHash') allowance = ctx.request.grossAmount; // the approval "mined"
      return undefined;
    });
    const msgs: string[] = [];
    const rt = { rpc, nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    expect(plan).toMatchObject({ need: ctx.request.grossAmount, have: 0n, required: true, spender: FAKE_ROUTER });
    expect(wallet.sent).toBeUndefined();
    const hashes: string[] = [];
    const out = await grantApproval(session, ctx, plan, rt, (m) => msgs.push(m), undefined, (hash) => { hashes.push(hash); });
    expect(out).toBe(ctx.request.grossAmount);
    expect(wallet.sent?.['to']).toBe(USDC_84532);
    expect(msgs.join(' ')).toMatch(/Approve exactly 100 USDC/);
    expect(hashes).toEqual([`0x${'9'.repeat(64)}`]);
  });
  it('only carries the reviewed approval and its generation for the same checkout scope', async () => {
    const { ctx, session, wallet } = await setup();
    const other = await setup();
    const rpc = chainSeeing(wallet, () => `0x${'00'.repeat(32)}`);
    const plan = await planApproval(ctx, session, USDC_84532, { rpc, nowSeconds: () => NOW, sleep });
    const previous = { ...plan, invoice: ctx.review.invoice, wallet: session, generation: `0x${'9'.repeat(64)}` as const };
    expect(previousCheckoutApproval(previous, session, ctx, plan.token)).toBe(previous);
    expect(previousCheckoutApproval(previous, other.session, ctx, plan.token)).toBeUndefined();
    expect(previousCheckoutApproval(previous, session, other.ctx, plan.token)).toBeUndefined();
    expect(previousCheckoutApproval(previous, session, ctx, FAKE_ROUTER)).toBeUndefined();
    const changedRouter: PayContext = { ...ctx, manifest: { ...ctx.manifest, router: USDC_84532 } };
    expect(previousCheckoutApproval(previous, session, changedRouter, plan.token)).toBeUndefined();
    const wrongChainSession = { ...session, chainId: 1 };
    expect(previousCheckoutApproval(previous, wrongChainSession, ctx, plan.token)).toBeUndefined();
  });
  it.each([1n, 100_000_000n, 500_000_000n])('refuses an allowance of %s appearing during disclosure before reserving the approval', async (changed) => {
    const journal = stubAttemptJournal();
    const locks = createTestLocks();
    vi.stubGlobal('navigator', { locks });
    const { ctx, session, wallet } = await setup();
    let allowance = 0n;
    const order: string[] = [];
    const rpc = chainSeeing(wallet, (method) => {
      if (method !== 'eth_call') return undefined;
      if (allowance !== 0n) order.push(locks.isHeld(ATTEMPT_JOURNAL_LOCK) ? 'locked' : 'allowance');
      return `0x${allowance.toString(16).padStart(64, '0')}`;
    });
    const rt = { rpc, nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const reviewed: WalletSession = {
      ...delayedSession(session, wallet, (method) => { if (method === 'net_version') order.push('wallet'); }),
      disclosure: () => {
        order.push('disclosure');
        allowance = changed;
        return Promise.resolve({ assertCurrent: () => undefined });
      },
    };
    await expect(grantApproval(reviewed, ctx, plan, rt, noStatus)).rejects.toMatchObject({ have: changed });
    expect(order).toEqual(['disclosure', 'wallet', 'allowance']);
    expect(wallet.sent).toBeUndefined();
    expect(locks.granted(ATTEMPT_JOURNAL_LOCK)).toBe(0);
    expect(JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]')).toEqual([]);
  });
  it('skips approval when the allowance already covers the payment', async () => {
    const { ctx, session, wallet } = await setup();
    const rpc = chainSeeing(wallet, () => `0x${(10n ** 12n).toString(16).padStart(64, '0')}`);
    const plan = await planApproval(ctx, session, USDC_84532, { rpc, nowSeconds: () => NOW, sleep });
    expect(plan.required).toBe(false);
    expect(plan.have).toBeGreaterThanOrEqual(plan.need);
    expect(wallet.sent).toBeUndefined();
  });
  it('fails if the approval does not take effect and requires an RPC before planning', async () => {
    const { ctx, session, wallet } = await setup();
    const rpc = chainSeeing(wallet, (m) => (m === 'eth_call' ? `0x${'0'.repeat(64)}` : undefined));
    const rt = { rpc, nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    await expect(grantApproval(session, ctx, plan, rt, noStatus)).rejects.toThrow(/did not take effect/);
    await expect(planApproval(ctx, session, USDC_84532, { rpc: undefined, nowSeconds: () => NOW })).rejects.toThrow(/needs an RPC/);
    const w3 = await setup();
    const rpc3 = chainSeeing(w3.wallet, (m) => (m === 'eth_call' ? `0x${'0'.repeat(64)}` : m === 'eth_getTransactionReceipt' ? null : undefined));
    const plan3 = await planApproval(w3.ctx, w3.session, USDC_84532, { rpc: rpc3, nowSeconds: () => NOW, sleep });
    await expect(grantApproval(w3.session, w3.ctx, plan3, { rpc: rpc3, nowSeconds: () => NOW, sleep }, noStatus)).rejects.toThrow(/not confirmed/);
  });
  it('revokes an allowance with approve(0) and verifies the allowance is cleared', async () => {
    const { ctx, session, wallet } = await setup();
    let allowance = ctx.request.grossAmount;
    const rpc = chainSeeing(wallet, (m) => {
      if (m === 'eth_call') return `0x${allowance.toString(16).padStart(64, '0')}`;
      if (m === 'eth_getTransactionByHash') allowance = 0n;
      return undefined;
    });
    const plan = await planApproval(ctx, session, USDC_84532, { rpc, nowSeconds: () => NOW, sleep });
    await revokeApproval(session, ctx, plan, { rpc, nowSeconds: () => NOW, sleep }, noStatus);
    expect(allowance).toBe(0n);
    expect(wallet.sent?.['data']).toContain('0000000000000000000000000000000000000000000000000000000000000000');
  });

  it.each([
    ['grant', 'transport'], ['grant', 'wrong-allowance'],
    ['revoke', 'transport'], ['revoke', 'wrong-allowance'],
  ] as const)('%s retains its submitted hash after %s readback failure', async (action, failure) => {
    const { ctx, session, wallet } = await setup();
    const rpc = chainSeeing(wallet, (method) => {
      if (method !== 'eth_call') return undefined;
      if (wallet.sent === undefined) return `0x${'0'.repeat(64)}`;
      if (failure === 'transport') throw new Error('secret RPC URL https://credential.invalid');
      const after = action === 'grant' ? 0n : ctx.request.grossAmount;
      return `0x${after.toString(16).padStart(64, '0')}`;
    });
    const plan: Parameters<typeof grantApproval>[2] = { token: USDC_84532, spender: FAKE_ROUTER, need: ctx.request.grossAmount, have: 0n, required: true };
    const hashes: string[] = [];
    const operation = action === 'grant' ? grantApproval : revokeApproval;
    const error: unknown = await operation(session, ctx, plan, { rpc, nowSeconds: () => NOW, sleep }, noStatus, undefined, (hash) => { hashes.push(hash); }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PostBroadcastError);
    expect(error).toMatchObject({ hash: `0x${'9'.repeat(64)}` });
    expect(hashes).toEqual([`0x${'9'.repeat(64)}`]);
    expect(userMessage(error)).toMatch(/already sent/);
    expect(userMessage(error)).not.toMatch(/Nothing was sent|secret|credential/);
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it.each(['grant', 'revoke'] as const)('C5-PAY-1: %s retries a lagging post-receipt allowance read until the RPC catches up', async (action) => {
    const { ctx, session, wallet } = await setup();
    let postReads = 0;
    const sleeps: number[] = [];
    const rpc = chainSeeing(wallet, (method) => {
      if (method !== 'eth_call') return undefined;
      if (wallet.sent === undefined) {
        return `0x${(action === 'grant' ? 0n : ctx.request.grossAmount).toString(16).padStart(64, '0')}`;
      }
      postReads += 1;
      const stale = action === 'grant' ? 0n : ctx.request.grossAmount;
      const fresh = action === 'grant' ? ctx.request.grossAmount : 0n;
      const value = postReads < 3 ? stale : fresh;
      return `0x${value.toString(16).padStart(64, '0')}`;
    });
    const rt = { rpc, nowSeconds: () => NOW, sleep: (ms: number) => { sleeps.push(ms); return Promise.resolve(); } };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    if (action === 'grant') {
      expect(await grantApproval(session, ctx, plan, rt, noStatus)).toBe(ctx.request.grossAmount);
    } else {
      await revokeApproval(session, ctx, plan, rt, noStatus);
    }
    expect(postReads).toBe(3);
    expect(sleeps).toHaveLength(2);
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it('permit path: asks the wallet to sign, verifies the signer, builds a permit payment', async () => {
    const account = privateKeyToAccount(`0x${'cd'.repeat(32)}`);
    const wallet = new MockWallet({ account: account.address });
    const signing = winfo({
      request: async (a) => {
        if (a.method === 'eth_signTypedData_v4') {
          const td = JSON.parse((a.params as [string, string])[1]) as { domain: never; types: { Permit: never }; message: Record<string, string> };
          return account.signTypedData({
            domain: td.domain,
            types: { Permit: td.types.Permit },
            primaryType: 'Permit',
            message: { owner: td.message['owner'], spender: td.message['spender'], value: BigInt(td.message['value'] as string), nonce: BigInt(td.message['nonce'] as string), deadline: BigInt(td.message['deadline'] as string) },
          });
        }
        return wallet.request(a);
      },
    });
    const { parsed } = await makeParsed();
    const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
    const session = await connectWallet(signing, 84532);
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      const data = (params[0] as { data: string }).data;
      if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
      if (data.startsWith('0x7ecebe00')) return encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: 0n });
      if (data.startsWith('0xdd62ed3e')) return `0x${'0'.repeat(64)}`; // allowance(owner, router) = 0
      if (data.startsWith('0xd505accf')) return '0x'; // static permit(...) succeeds
      return eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' });
    });
    const built = await preparePayment(session, ctx, { usePermit: true }, { rpc, nowSeconds: () => NOW }, noStatus);
    expect(built.preview.method).toBe('payERC20WithPermit');
    expect(built.preview.permit).toBeDefined();
    void OWNER;
  });

  it('times a payment rebuilt after a front-run permit from when the wallet answered, not from before the prompt', async () => {
    const account = privateKeyToAccount(`0x${'cd'.repeat(32)}`);
    const wallet = new MockWallet({ account: account.address });
    const { parsed } = await makeParsed();
    const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
    let now = NOW;
    let allowance = 0n;
    // Longer than the whole router deadline window: a clock read taken before the prompt yields an expired payment.
    const promptSeconds = 25 * 60;
    const signing = winfo({
      request: async (a) => {
        if (a.method === 'eth_signTypedData_v4') {
          const td = JSON.parse((a.params as [string, string])[1]) as { domain: never; types: { Permit: never }; message: Record<string, string> };
          now += promptSeconds;
          allowance = ctx.request.grossAmount; // someone else submitted the permit meanwhile
          return account.signTypedData({
            domain: td.domain,
            types: { Permit: td.types.Permit },
            primaryType: 'Permit',
            message: { owner: td.message['owner'], spender: td.message['spender'], value: BigInt(td.message['value'] as string), nonce: BigInt(td.message['nonce'] as string), deadline: BigInt(td.message['deadline'] as string) },
          });
        }
        return wallet.request(a);
      },
    });
    const session = await connectWallet(signing, 84532);
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      const data = (params[0] as { data: string }).data;
      if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
      if (data.startsWith('0x7ecebe00')) return encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: 0n });
      if (data.startsWith('0xdd62ed3e')) return `0x${allowance.toString(16).padStart(64, '0')}`;
      if (data.startsWith('0xd505accf')) return '0x';
      return eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' });
    });
    const built = await preparePayment(session, ctx, { usePermit: true }, { rpc, nowSeconds: () => now }, noStatus);
    expect(built.preview.method).toBe('payERC20');
    expect(built.preview.deadline).toBe(BigInt(NOW + promptSeconds + DEADLINE_SECONDS));
  });

  describe('classifyPayerPermit (spec 04 pre-flight)', () => {
    const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
    const permitRpc = (o: { allowance?: bigint; separator?: () => string } = {}) => mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      const data = (params[0] as { data: string }).data;
      if (data.startsWith('0xdd62ed3e')) return `0x${(o.allowance ?? 0n).toString(16).padStart(64, '0')}`;
      if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
      if (data.startsWith('0x7ecebe00')) return encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: 0n });
      return o.separator?.() ?? eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC });
    });
    it('classifies ok / already allowed / unsupported without any wallet prompt', async () => {
      const { ctx, session, wallet } = await setup();
      const rt = (rpc: MockRpc): Runtime => ({ rpc, nowSeconds: () => NOW });
      expect(await classifyPayerPermit(ctx, session, rt(permitRpc()))).toBe('ok_to_permit');
      expect(await classifyPayerPermit(ctx, session, rt(permitRpc({ allowance: ctx.request.grossAmount })))).toBe('already_allowed');
      expect(await classifyPayerPermit(ctx, session, rt(permitRpc({ allowance: ctx.request.grossAmount - 1n })))).toBe('partial_allowance');
      // DAI-style / non-standard domain: neither version 2 nor 1 matches the on-chain separator.
      expect(await classifyPayerPermit(ctx, session, rt(permitRpc({ separator: () => `0x${'ab'.repeat(32)}` })))).toBe('unsupported_token');
      expect(await classifyPayerPermit(ctx, session, rt(permitRpc({ separator: () => { throw new Error('execution reverted'); } })))).toBe('unsupported_token');
      expect(wallet.calls.some((c) => c.method === 'eth_signTypedData_v4' || c.method === 'eth_sendTransaction')).toBe(false);
    });
    it('needs an RPC, and propagates a malformed allowance read instead of guessing', async () => {
      const { ctx, session } = await setup();
      await expect(classifyPayerPermit(ctx, session, { rpc: undefined, nowSeconds: () => NOW })).rejects.toThrow(/needs an RPC/);
      const bad = mockRpc(84532, (method) => method === 'eth_chainId' ? '0x14a34' : '0x01');
      await expect(classifyPayerPermit(ctx, session, { rpc: bad, nowSeconds: () => NOW })).rejects.toThrow(/unexpected allowance/);
    });
    it('refuses tokens with permit disabled before RPC permit reads or wallet signing prompts', async () => {
      const { ctx, session, wallet } = await setup();
      const nonPermitToken = { ...ctx.review.token!, config: { ...ctx.review.token!.config!, permit: false } };
      const nonPermitCtx: PayContext = { ...ctx, review: { ...ctx.review, token: nonPermitToken } };
      const rpc = permitRpc();
      expect(await classifyPayerPermit(nonPermitCtx, session, { rpc, nowSeconds: () => NOW })).toBe('unsupported_token');
      expect(rpc.calls).toHaveLength(0);
      await expect(preparePayment(session, nonPermitCtx, { usePermit: true }, { rpc, nowSeconds: () => NOW }, noStatus))
        .rejects.toBeInstanceOf(PermitRejectedError);
      expect(wallet.calls.some((c) => c.method === 'eth_signTypedData_v4' || c.method === 'eth_sendTransaction')).toBe(false);
      expect(rpc.calls).toHaveLength(0);
    });
  });

  it('permit path refuses a wallet signature from a different account', async () => {
    const other = privateKeyToAccount(`0x${'ee'.repeat(32)}`);
    const wallet = new MockWallet({ account: '0x5555555555555555555555555555555555555555' });
    const lying = winfo({
      request: async (a) => {
        if (a.method === 'eth_signTypedData_v4') {
          const td = JSON.parse((a.params as [string, string])[1]) as { domain: never; types: { Permit: never }; message: Record<string, string> };
          return other.signTypedData({
            domain: td.domain,
            types: { Permit: td.types.Permit },
            primaryType: 'Permit',
            message: { owner: td.message['owner'], spender: td.message['spender'], value: BigInt(td.message['value'] as string), nonce: BigInt(td.message['nonce'] as string), deadline: BigInt(td.message['deadline'] as string) },
          });
        }
        return wallet.request(a);
      },
    });
    const { parsed } = await makeParsed();
    const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
    const session = await connectWallet(lying, 84532);
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      const data = (params[0] as { data: string }).data;
      if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
      if (data.startsWith('0x7ecebe00')) return encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: 0n });
      if (data.startsWith('0xdd62ed3e')) return `0x${'0'.repeat(64)}`; // allowance(owner, router) = 0
      if (data.startsWith('0xd505accf')) return '0x'; // static permit(...) succeeds
      return eip712DomainSeparator({ name: 'USDC', version: '1', chainId: 84532, verifyingContract: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' });
    });
    await expect(preparePayment(session, ctx, { usePermit: true }, { rpc, nowSeconds: () => NOW }, noStatus)).rejects.toThrow(/does not match your account/);
  });

  it('permit needs an RPC and cannot be combined with a buffer; native ignores permit', async () => {
    const { ctx, session } = await setup();
    await expect(preparePayment(session, ctx, { usePermit: true }, { rpc: undefined, nowSeconds: () => NOW }, noStatus)).rejects.toThrow(/needs an RPC/);
    const q: BufferQuote = { bufferWei: 1n, maxFeePerGas: 1n, gasLimit: 1n, safetyBps: 1n, quotedAt: NOW, expiresAt: NOW + 100, gasSource: 'default' };
    await expect(preparePayment(session, ctx, { usePermit: true, buffer: q }, { rpc: undefined, nowSeconds: () => NOW }, noStatus)).rejects.toThrow(/cannot be combined/);
    const b = await preparePayment(session, ctx, { usePermit: false, buffer: q }, { rpc: undefined, nowSeconds: () => NOW }, noStatus);
    expect(b.preview.method).toBe('payERC20WithBuffer');
    const n = await setup({ token: 'native', tokenAmount: '0.5' });
    const nb = await preparePayment(n.session, n.ctx, { usePermit: true }, { rpc: undefined, nowSeconds: () => NOW }, noStatus);
    expect(nb.preview.method).toBe('payNative');
  });
});

describe('approval and revoke attempts are scoped to their invoice (L2-I3)', () => {
  /** The allowance follows the last mined approve(spender, amount); the amount is the calldata's last word. */
  const allowanceChain = (wallet: MockWallet): MockRpc => {
    let allowance = 0n;
    return chainSeeing(wallet, (m) => {
      if (m === 'eth_getTransactionByHash' && wallet.sent?.['to'] === USDC_84532) allowance = BigInt(`0x${String(wallet.sent['data']).slice(-64)}`);
      return m === 'eth_call' ? `0x${allowance.toString(16).padStart(64, '0')}` : undefined;
    });
  };
  const sends = (w: MockWallet): number => w.calls.filter((c) => c.method === 'eth_sendTransaction').length;

  it('an identical approval and revoke for a later invoice are new attempts; repeating one for the same invoice is still refused', async () => {
    const journal = stubAttemptJournal();
    const wallet = new MockWallet();
    const first = await setup({}, wallet);
    // Another signed invoice for the same token, amount, router and payer: its approve and revoke calldata are identical.
    const later = await setup({}, wallet);
    const rt: Runtime = { rpc: allowanceChain(wallet), nowSeconds: () => NOW, sleep };
    const planFirst = await planApproval(first.ctx, first.session, USDC_84532, rt);
    await expect(grantApproval(first.session, first.ctx, planFirst, rt, noStatus)).resolves.toBe(planFirst.need);
    await revokeApproval(first.session, first.ctx, planFirst, rt, noStatus);
    const planLater = await planApproval(later.ctx, later.session, USDC_84532, rt);
    expect(planLater).toEqual(planFirst);
    await expect(grantApproval(later.session, later.ctx, planLater, rt, noStatus)).resolves.toBe(planLater.need);
    await revokeApproval(later.session, later.ctx, planLater, rt, noStatus);
    expect(sends(wallet)).toBe(4);
    // The duplicate-attempt guard still holds within one invoice.
    await expect(grantApproval(first.session, first.ctx, planFirst, rt, noStatus)).rejects.toThrow(/previous wallet attempt/);
    await expect(revokeApproval(later.session, later.ctx, planLater, rt, noStatus)).rejects.toThrow(/previous wallet attempt/);
    expect(sends(wallet)).toBe(4);
    const attempts = JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]') as { key: string; kind: string; status: string }[];
    expect(attempts.map((a) => [a.kind, a.status])).toEqual(Array.from({ length: 4 }, () => ['approval', 'submitted']));
    expect(new Set(attempts.map((a) => a.key)).size).toBe(4);
  });

  it('a verified revoke starts a new approval generation; repeats within a generation are still refused (bug hunt #5)', async () => {
    const journal = stubAttemptJournal();
    const wallet = new MockWallet();
    const { ctx, session } = await setup({}, wallet);
    const rt: Runtime = { rpc: allowanceChain(wallet), nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    await expect(grantApproval(session, ctx, plan, rt, noStatus)).resolves.toBe(plan.need);
    const revoked = await revokeApproval(session, ctx, plan, rt, noStatus);
    expect(revoked).toMatch(/^0x[0-9a-f]{64}$/);
    const again = { ...plan, have: 0n, required: true };
    await expect(grantApproval(session, ctx, again, rt, noStatus)).rejects.toThrow(/previous wallet attempt/);
    expect(sends(wallet)).toBe(2);
    const next = { ...again, generation: revoked };
    await expect(grantApproval(session, ctx, next, rt, noStatus)).resolves.toBe(plan.need);
    expect(sends(wallet)).toBe(3);
    // Even if the allowance has since been spent, a repeat in the same generation must not reserve another grant.
    await expect(grantApproval(session, ctx, next, { ...rt, rpc: allowanceChain(wallet) }, noStatus)).rejects.toThrow(/previous wallet attempt/);
    await revokeApproval(session, ctx, next, rt, noStatus);
    await expect(revokeApproval(session, ctx, next, rt, noStatus)).rejects.toThrow(/previous wallet attempt/);
    expect(sends(wallet)).toBe(4);
    const attempts = JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]') as { key: string }[];
    expect(new Set(attempts.map((a) => a.key)).size).toBe(4);
  });

  it('rejects session chain mismatches across all 6 payExec entry points with zero RPC or wallet calls', async () => {
    const wallet = new MockWallet();
    const { ctx, session } = await setup({}, wallet);
    const rpcCalls: string[] = [];
    const spyingRpc = mockRpc(84532, (m) => {
      rpcCalls.push(m);
      if (m === 'eth_chainId') return '0x14a34';
      return `0x${'0'.repeat(64)}`;
    });
    const rt: Runtime = { rpc: spyingRpc, nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    rpcCalls.length = 0;
    wallet.calls.length = 0;

    const wrongChain: WalletSession = { ...session, chainId: 1 };
    await expect(classifyPayerPermit(ctx, wrongChain, rt)).rejects.toThrow(/requires chain 84532/);
    await expect(planApproval(ctx, wrongChain, USDC_84532, rt)).rejects.toThrow(/requires chain 84532/);
    await expect(grantApproval(wrongChain, ctx, plan, rt, noStatus)).rejects.toThrow(/requires chain 84532/);
    await expect(revokeApproval(wrongChain, ctx, plan, rt, noStatus)).rejects.toThrow(/requires chain 84532/);
    await expect(preparePayment(wrongChain, ctx, { usePermit: false }, rt, noStatus)).rejects.toThrow(/requires chain 84532/);
    await expect(sendPayment(wrongChain, ctx, built, rt, noStatus)).rejects.toThrow(/requires chain 84532/);
    const wrongRpc = { ...rt, rpc: mockRpc(11155111, () => { throw new Error('unexpected call'); }) };
    await expect(grantApproval(session, ctx, plan, wrongRpc, noStatus)).rejects.toThrow(/chain/i);
    await expect(sendPayment(session, ctx, built, wrongRpc, noStatus)).rejects.toThrow(/chain/i);
    expect(rpcCalls).toEqual([]);
    expect(wallet.calls).toEqual([]);
  });

  it('rejects malformed generation values in approvalScope and normalizes uppercase 32-byte hashes', async () => {
    const { ctx, session, wallet } = await setup();
    const rt: Runtime = { rpc: allowanceChain(wallet), nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    expect(() => approvalScope(ctx, { generation: '0x1234' })).toThrow(/Invalid approval generation/);
    expect(() => approvalScope(ctx, { generation: 'not-hex' as `0x${string}` })).toThrow(/Invalid approval generation/);
    const upper = approvalScope(ctx, { generation: `0x${'AB'.repeat(32)}` });
    const lower = approvalScope(ctx, { generation: `0x${'ab'.repeat(32)}` });
    expect(upper).toBe(lower);
    await expect(grantApproval(session, ctx, { ...plan, generation: '0x1234' }, rt, noStatus)).rejects.toThrow(/Invalid approval generation/);
    await expect(revokeApproval(session, ctx, { ...plan, generation: '0x1234' }, rt, noStatus)).rejects.toThrow(/Invalid approval generation/);
  });

  it('refuses fresh approval when an earlier payment survives only in the authoritative journal', async () => {
    const journal = stubAttemptJournal();
    const { ctx, session, wallet } = await setup();
    const rt: Runtime = { rpc: allowanceChain(wallet), nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    await sendPayment(session, ctx, built, rt, noStatus);
    const payment = readAttempts()[0]!;
    expect(payment.kind).toBe('payment');
    await clearAttemptLocked(payment.key, true);
    journal.delete(ATTEMPT_JOURNAL_KEY);
    await expect(grantApproval(session, ctx, plan, rt, noStatus)).rejects.toThrow(/previous wallet attempt/);
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it('binds approval and revoke to the reviewed token, router and gross amount before wallet handoff', async () => {
    const { ctx, session, wallet } = await setup();
    const rt: Runtime = { rpc: allowanceChain(wallet), nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    for (const changed of [{ ...plan, token: MOCK_ACCOUNT }, { ...plan, spender: MOCK_ACCOUNT }, { ...plan, need: plan.need + 1n }] as const) {
      await expect(grantApproval(session, ctx, changed, rt, noStatus)).rejects.toThrow(/review/i);
      await expect(revokeApproval(session, ctx, changed, rt, noStatus)).rejects.toThrow(/review/i);
    }
    expect(wallet.calls.some((call) => call.method === 'eth_sendTransaction')).toBe(false);
  });

  it('a rejected approval still leaves its attempt unknown and blocks repeating it for that invoice', async () => {
    const journal = stubAttemptJournal();
    const wallet = new MockWallet({ rejectSend: true });
    const { ctx, session } = await setup({}, wallet);
    const rt: Runtime = { rpc: allowanceChain(wallet), nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    await expect(grantApproval(session, ctx, plan, rt, noStatus)).rejects.toThrow(/rejected the request/);
    expect(JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]')).toMatchObject([{ kind: 'approval', status: 'unknown' }]);
    await expect(grantApproval(session, ctx, plan, rt, noStatus)).rejects.toThrow(/previous wallet attempt/);
    expect(sends(wallet)).toBe(1);
  });
});

describe('permit post-sign pre-flight and fallback ladder (spec 04)', () => {
  const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
  const account = privateKeyToAccount(`0x${'cd'.repeat(32)}`);
  const word = (v: bigint): string => `0x${v.toString(16).padStart(64, '0')}`;

  interface TokenState { allowance: bigint; nonce: bigint; permitReverts?: boolean; permitTransportFails?: boolean; onSign?: () => void; beforePermitSimulation?: () => Promise<void> }

  async function permitSetup(state: TokenState): Promise<{ ctx: PayContext; session: WalletSession; rpc: MockRpc; signs: () => number; wallet: MockWallet }> {
    const wallet = new MockWallet({ account: account.address });
    let signs = 0;
    const signing = winfo({
      request: async (a) => {
        if (a.method === 'eth_signTypedData_v4') {
          signs += 1;
          const td = JSON.parse((a.params as [string, string])[1]) as { domain: never; types: { Permit: never }; message: Record<string, string> };
          const sig = await account.signTypedData({
            domain: td.domain,
            types: { Permit: td.types.Permit },
            primaryType: 'Permit',
            message: { owner: td.message['owner'], spender: td.message['spender'], value: BigInt(td.message['value'] as string), nonce: BigInt(td.message['nonce'] as string), deadline: BigInt(td.message['deadline'] as string) },
          });
          state.onSign?.();
          return sig;
        }
        return wallet.request(a);
      },
    });
    const { parsed } = await makeParsed();
    const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
    const session = await connectWallet(signing, 84532);
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
      const data = (params[0] as { data: string }).data;
      if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
      if (data.startsWith('0x7ecebe00')) return encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: state.nonce });
      if (data.startsWith('0xdd62ed3e')) return word(state.allowance);
      if (data.startsWith('0x3644e515')) return eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC });
      if (data.startsWith('0xd505accf')) {
        if (state.permitReverts === true) throw new Error('execution reverted');
        if (state.permitTransportFails === true) throw new ChainAdapterError('RPC_FAILURE', 'http 429');
        if (state.beforePermitSimulation !== undefined) return state.beforePermitSimulation().then(() => '0x');
        return '0x';
      }
      throw new Error('unexpected call');
    });
    return { ctx, session, rpc, signs: () => signs, wallet };
  }

  it('gives every PermitState its own user-facing message', () => {
    const texts = PERMIT_STATES.map((s) => permitStateMessage(s));
    expect(texts.every((t) => t.length > 20)).toBe(true);
    expect(new Set(texts).size).toBe(PERMIT_STATES.length);
  });

  it('front-run permit after signing (nonce spent, allowance set) falls back to the allowance path', async () => {
    const state: TokenState = { allowance: 0n, nonce: 0n };
    state.onSign = () => { state.nonce = 1n; state.allowance = 10n ** 12n; };
    const t = await permitSetup(state);
    const msgs: string[] = [];
    const built = await preparePayment(t.session, t.ctx, { usePermit: true }, { rpc: t.rpc, nowSeconds: () => NOW }, (m) => msgs.push(m));
    expect(built.preview.method).toBe('payERC20');
    expect(built.preview.permit).toBeUndefined();
    expect(t.signs()).toBe(1);
    expect(msgs.join(' ')).toMatch(/allowance already covers/);
  });

  it('a valid permit is simulated with a static permit call before it is used', async () => {
    const t = await permitSetup({ allowance: 0n, nonce: 0n });
    const built = await preparePayment(t.session, t.ctx, { usePermit: true }, { rpc: t.rpc, nowSeconds: () => NOW }, noStatus);
    expect(built.preview.method).toBe('payERC20WithPermit');
    expect(t.rpc.calls.some((c) => c.method === 'eth_call' && ((c.params[0] as { data?: string }).data ?? '').startsWith('0xd505accf'))).toBe(true);
  });

  it('blocks preparation immediately when invoice expiry passes during the post-sign permit preflight', async () => {
    const journal = stubAttemptJournal();
    let releaseSimulation!: () => void;
    let simulationEntered!: () => void;
    const heldSimulation = new Promise<void>((resolve) => { releaseSimulation = resolve; });
    const enteredSimulation = new Promise<void>((resolve) => { simulationEntered = resolve; });
    const t = await permitSetup({
      allowance: 0n,
      nonce: 0n,
      beforePermitSimulation: () => {
        simulationEntered();
        return heldSimulation;
      },
    });
    const expiresAt = t.ctx.review.invoice.expiresAt;
    let now = expiresAt - 60;
    const rt: Runtime = { rpc: t.rpc, nowSeconds: () => now };
    const preparing = preparePayment(t.session, t.ctx, { usePermit: true }, rt, noStatus);
    try {
      await Promise.race([
        enteredSimulation,
        preparing.then(() => { throw new Error('Expected a held post-sign permit simulation'); }),
      ]);
      expect(t.signs()).toBe(1);

      // The static permit call is in flight after signing; completing it at expiry must fail before building a tx.
      now = expiresAt;
      releaseSimulation();
      await expect(preparing).rejects.toThrow(/invoice has expired/);
      expect(t.wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(0);
      expect(t.wallet.sent).toBeUndefined();
      expect(JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]')).toEqual([]);
    } finally {
      releaseSimulation();
      await preparing.catch(() => undefined);
    }
  });

  it('refreshes nowSeconds on ok_to_permit before buildFinal and still blocks at sendPayment if expiry passes later', async () => {
    const journal = stubAttemptJournal();
    let releaseSimulation!: () => void;
    let simulationEntered!: () => void;
    const heldSimulation = new Promise<void>((resolve) => { releaseSimulation = resolve; });
    const enteredSimulation = new Promise<void>((resolve) => { simulationEntered = resolve; });
    const t = await permitSetup({
      allowance: 0n,
      nonce: 0n,
      beforePermitSimulation: () => {
        simulationEntered();
        return heldSimulation;
      },
    });
    const expiresAt = t.ctx.review.invoice.expiresAt;
    let now = expiresAt - 60;
    const rt: Runtime = { rpc: t.rpc, nowSeconds: () => now };
    const preparing = preparePayment(t.session, t.ctx, { usePermit: true }, rt, noStatus);
    try {
      await Promise.race([
        enteredSimulation,
        preparing.then(() => { throw new Error('Expected a held post-sign permit simulation'); }),
      ]);
      expect(t.signs()).toBe(1);

      // Clock advances within the valid window during preflight; buildFinal accepts and caps deadline below expiresAt.
      now = expiresAt - 10;
      releaseSimulation();
      const built = await preparing;
      expect(built.preview.method).toBe('payERC20WithPermit');
      expect(built.preview.deadline).toBeLessThan(BigInt(expiresAt));
      const readsAfterPreparation = t.rpc.calls.length;

      now = expiresAt;
      await expect(sendPayment(t.session, t.ctx, built, rt, noStatus)).rejects.toThrow(/invoice has expired/);
      expect(t.rpc.calls).toHaveLength(readsAfterPreparation);
      expect(t.wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(0);
      expect(t.wallet.sent).toBeUndefined();
      expect(JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]')).toEqual([]);
    } finally {
      releaseSimulation();
      await preparing.catch(() => undefined);
    }
  });

  it.each([
    ['sig_invalid', { permitReverts: true, bump: false }],
    ['nonce_consumed', { permitReverts: false, bump: true }],
  ] as const)('%s after signing: PermitRejectedError, nothing sent, no re-prompt', async (stateName, s) => {
    const state: TokenState = { allowance: 0n, nonce: 0n, permitReverts: s.permitReverts };
    if (s.bump) state.onSign = () => { state.nonce = 1n; };
    const t = await permitSetup(state);
    const err: unknown = await preparePayment(t.session, t.ctx, { usePermit: true }, { rpc: t.rpc, nowSeconds: () => NOW }, noStatus).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermitRejectedError);
    expect((err as PermitRejectedError).state).toBe(stateName);
    expect(userMessage(err)).toBe(permitStateMessage(stateName));
    expect(t.signs()).toBe(1);
    expect(t.wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  });

  it('R04-3: an RPC transport failure of the static permit call is not a permit state: no sig_invalid, no fallback', async () => {
    const t = await permitSetup({ allowance: 0n, nonce: 0n, permitTransportFails: true });
    const err: unknown = await preparePayment(t.session, t.ctx, { usePermit: true }, { rpc: t.rpc, nowSeconds: () => NOW }, noStatus).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(PermitRejectedError);
    expect(err).toBeInstanceOf(ChainAdapterError);
    expect((err as ChainAdapterError).code).toBe('RPC_FAILURE');
    expect(userMessage(err)).not.toBe(permitStateMessage('sig_invalid'));
    expect(userMessage(err)).not.toBe(permitStateMessage('unsupported_token'));
    expect(t.wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  });

  it('R04-3: the pre-flight reader resolves false only for a node-reported revert and rejects on anything else', async () => {
    const args = { owner: account.address, spender: FAKE_ROUTER, value: 1n, deadline: 9_999_999_999n, v: 27, r: `0x${'1'.repeat(64)}`, s: `0x${'2'.repeat(64)}` } as const;
    const reader = (fail: () => unknown): ReturnType<typeof permitPreflightReader> => permitPreflightReader(mockRpc(84532, fail));
    const simulate = (r: ReturnType<typeof permitPreflightReader>): Promise<boolean> => r.simulatePermit?.(USDC, args) ?? Promise.reject(new Error('no simulatePermit'));
    await expect(simulate(reader(() => { throw new ChainAdapterError('RPC_FAILURE', 'http 429'); }))).rejects.toMatchObject({ code: 'RPC_FAILURE' });
    await expect(simulate(reader(() => { throw new ChainAdapterError('RPC_FAILURE', 'timeout'); }))).rejects.toBeInstanceOf(ChainAdapterError);
    await expect(simulate(reader(() => { throw new Error('socket hang up'); }))).rejects.toThrow('socket hang up');
    await expect(simulate(reader(() => { throw new ChainAdapterError('RPC_FAILURE', 'execution failed', { reverted: true, executionReverted: true }); }))).resolves.toBe(false);
    await expect(simulate(reader(() => { throw new Error('execution reverted'); }))).resolves.toBe(false);
    await expect(simulate(reader(() => '0x'))).resolves.toBe(true);
    await expect(simulate(reader(() => 42))).resolves.toBe(false);
  });

  it('refuses a permit whose deadline passed before disclosure without requesting a signature', async () => {
    const t = await permitSetup({ allowance: 0n, nonce: 0n });
    let now = NOW;
    const err: unknown = await preparePayment(t.session, t.ctx, { usePermit: true }, { rpc: t.rpc, nowSeconds: () => { const n = now; now += 20 * 60; return n; } }, noStatus).catch((e: unknown) => e);
    expect((err as PermitRejectedError).state).toBe('expired');
    expect(t.signs()).toBe(0);
  });

  it('refuses a permit whose deadline passed while the wallet was open', async () => {
    let now = NOW;
    const t = await permitSetup({ allowance: 0n, nonce: 0n, onSign: () => { now += DEADLINE_SECONDS; } });
    await expect(preparePayment(t.session, t.ctx, { usePermit: true }, { rpc: t.rpc, nowSeconds: () => now }, noStatus))
      .rejects.toMatchObject({ state: 'expired' });
    expect(t.signs()).toBe(1);
    expect(t.wallet.sent).toBeUndefined();
  });
  it.each(['invoice', 'router'] as const)('refuses at the %s permit deadline reached during disclosure, before requesting a signature', async (limit) => {
    const t = await permitSetup({ allowance: 0n, nonce: 0n });
    const expiresAt = t.ctx.review.invoice.expiresAt;
    let now = limit === 'invoice' ? expiresAt - 60 : NOW;
    const reviewed: WalletSession = {
      ...t.session,
      disclosure: () => {
        now = limit === 'invoice' ? expiresAt - 1 : NOW + DEADLINE_SECONDS;
        return Promise.resolve({ assertCurrent: () => undefined });
      },
    };
    await expect(preparePayment(reviewed, t.ctx, { usePermit: true }, { rpc: t.rpc, nowSeconds: () => now }, noStatus))
      .rejects.toMatchObject({ state: 'expired' });
    expect(t.signs()).toBe(0);
    expect(t.wallet.sent).toBeUndefined();
  });
});

describe('submitTx', () => {
  it('preserves the broadcast hash and public adapter code when post-submit verification fails', async () => {
    const { session, wallet } = await setup();
    const rpc = mockRpc(84532, () => { throw new ChainAdapterError('RPC_FAILURE', 'private endpoint credential'); });
    const error: unknown = await submitTx(session, { to: FAKE_ROUTER, data: '0x', value: 0n }, { rpc, nowSeconds: () => NOW, sleep }, noStatus).catch((e: unknown) => e);
    const hash = `0x${'9'.repeat(64)}`;
    expect(error).toBeInstanceOf(PostBroadcastError);
    expect(error).toMatchObject({ hash, outcome: { phase: 'verification-incomplete', hash, code: 'RPC_FAILURE' } });
    expect(userMessage(error)).not.toContain(hash);
    expect(userMessage(error)).toContain('RPC_FAILURE');
    expect(userMessage(error)).not.toMatch(/private endpoint|nothing was sent/i);
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it('does not copy arbitrary error code or message properties into post-submit diagnostics', async () => {
    const { session } = await setup();
    const rpc = mockRpc(84532, () => { throw Object.assign(new Error('private endpoint credential'), { code: 'private diagnostic input' }); });
    const error: unknown = await submitTx(session, { to: FAKE_ROUTER, data: '0x', value: 0n }, { rpc, nowSeconds: () => NOW, sleep }, noStatus).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PostBroadcastError);
    expect((error as PostBroadcastError).outcome.code).toBeUndefined();
    expect(userMessage(error)).not.toMatch(/private|credential|diagnostic input/i);
  });

  it('records the nonce of the verified transaction in the attempt journal, once', async () => {
    const journal = stubAttemptJournal();
    const { session, wallet } = await setup();
    const withNonce = (nonce: unknown) => chainSeeing(wallet, (m, p) => m === 'eth_getTransactionByHash' && wallet.sent !== undefined
      ? { hash: p[0], from: wallet.sent['from'], to: wallet.sent['to'], input: wallet.sent['data'], value: wallet.sent['value'], chainId: '0x14a34', nonce }
      : undefined);
    const res = await submitTx(session, { to: FAKE_ROUTER, data: '0x', value: 0n }, { rpc: withNonce('0x2a'), nowSeconds: () => NOW, sleep }, noStatus, undefined, undefined, { kind: 'transaction' });
    expect(res.verification).toBe('verified');
    expect(JSON.parse(journal.get('ghostpay.wallet-attempts.v1') ?? '[]')).toMatchObject([{ status: 'submitted', hash: res.hash, nonce: 42 }]);
  });

  it('keeps a verified result when the RPC gives no usable nonce or the nonce cannot be saved', async () => {
    const journal = stubAttemptJournal();
    const { session, wallet } = await setup();
    const rpc = chainSeeing(wallet, (m, p) => m === 'eth_getTransactionByHash' && wallet.sent !== undefined
      ? { hash: p[0], from: wallet.sent['from'], to: wallet.sent['to'], input: wallet.sent['data'], value: wallet.sent['value'], chainId: '0x14a34', nonce: `0x${(2n ** 60n).toString(16)}` }
      : undefined);
    const res = await submitTx(session, { to: FAKE_ROUTER, data: '0x', value: 0n }, { rpc, nowSeconds: () => NOW, sleep }, noStatus, undefined, undefined, { kind: 'transaction', scope: 'a' });
    expect(res.verification).toBe('verified');
    expect((JSON.parse(journal.get('ghostpay.wallet-attempts.v1') ?? '[]') as unknown[])[0]).not.toHaveProperty('nonce');
    // Begin and finish get the lock; the later nonce save does not. The verified result must stand.
    const locks = createTestLocks();
    let grants = 0;
    const flaky: AttemptLockManager = { request: (name, cb) => (++grants > 2 ? Promise.reject(new Error('lock lost')) : locks.request(name, cb)) };
    const second = await submitTx(session, { to: FAKE_ROUTER, data: '0x', value: 0n }, { rpc: chainSeeing(wallet, (m, p) => m === 'eth_getTransactionByHash' && wallet.sent !== undefined
      ? { hash: p[0], from: wallet.sent['from'], to: wallet.sent['to'], input: wallet.sent['data'], value: wallet.sent['value'], chainId: '0x14a34', nonce: '0x1' }
      : undefined), nowSeconds: () => NOW, sleep }, noStatus, undefined, undefined, { kind: 'transaction', scope: 'b', lockManager: flaky });
    expect(grants).toBe(3);
    expect(second.verification).toBe('verified');
  });

  it('reports unverifiable transactions as not-visible-yet', async () => {
    const { session } = await setup();
    const rpc = mockRpc(84532, (m) => (m === 'eth_getTransactionByHash' ? null : m === 'eth_getTransactionReceipt' ? null : undefined));
    const res = await submitTx(session, { to: FAKE_ROUTER, data: '0x', value: 0n }, { rpc, nowSeconds: () => NOW, sleep }, noStatus);
    expect(res.verification).toBe('not-visible-yet');
    expect(res.receipt).toBeUndefined();
  });
});

describe('submitTx compares a transaction that only became visible after it was mined (L2-F3)', () => {
  /** The wallet controls broadcast timing: the RPC returns no transaction for its first `hidden` lookups. */
  const lateChain = (wallet: MockWallet, hidden: number): MockRpc => {
    let lookups = 0;
    return chainSeeing(wallet, (m) => (m === 'eth_getTransactionByHash' && ++lookups <= hidden ? null : undefined));
  };
  const lookups = (rpc: MockRpc): number => rpc.calls.filter((c) => c.method === 'eth_getTransactionByHash').length;

  it('delayed visibility, then the previewed transaction: verified and recorded as included', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rpc = lateChain(wallet, 6);
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const res = await sendPayment(session, ctx, built, rt, noStatus);
    expect(res).toMatchObject({ verification: 'verified', receipt: { status: 'success', blockNumber: 100n } });
    expect(lookups(rpc)).toBe(7);
    expect(buildReceipt(ctx, built, res, new Date()).status).toBe('included');
  });

  it.each(['pending', 'reverted'] as const)('uses the current receipt when a late payment is now %s', async (outcome) => {
    const journal = stubAttemptJournal();
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    let reads = 0;
    const rpc = chainSeeing(wallet, (method, params) => {
      if (method === 'eth_getTransactionByHash') {
        if (++reads <= 6) return null;
        const sent = wallet.sent!;
        const block = outcome === 'pending' ? undefined : checkoutBlock('0x66');
        return { hash: params[0], from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'],
          chainId: '0x14a34', blockNumber: block?.number ?? null, blockHash: block?.hash ?? null };
      }
      if (method === 'eth_getTransactionReceipt' && reads > 6) {
        return outcome === 'pending' ? null : checkoutReceipt(params[0], wallet.sent, '0x0', '0x66');
      }
      return undefined;
    });
    const rt = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const res = await sendPayment(session, ctx, built, rt, noStatus);
    expect(buildReceipt(ctx, built, res, new Date()).status).toBe(outcome === 'pending' ? 'unconfirmed' : 'reverted');
    expect(res.receipt).toEqual(outcome === 'pending' ? undefined : { status: 'reverted', blockNumber: 102n });
    expect(lookups(rpc)).toBe(7);
    expect(rpc.calls.filter(({ method }) => method === 'eth_getTransactionReceipt')).toHaveLength(2);
    expect(JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]')).toMatchObject([{ kind: 'payment', status: 'submitted', hash: res.hash }]);
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/previous wallet attempt/);
    expect(wallet.calls.filter(({ method }) => method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it('withholds a late approval when its receipt is no longer canonical, even with a sufficient allowance', async () => {
    const { ctx, session, wallet } = await setup();
    let reads = 0;
    const rpc = chainSeeing(wallet, (method) => {
      if (method === 'eth_getTransactionByHash' && ++reads <= 6) return null;
      if (method === 'eth_getBlockByNumber' && reads > 6) return { ...checkoutBlock('0x64'), hash: `0x${'f'.repeat(64)}` };
      if (method === 'eth_call') return `0x${wallet.sent === undefined ? '0'.repeat(64) : String(wallet.sent['data']).slice(-64)}`;
      return undefined;
    });
    const rt = { rpc, nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    await expect(grantApproval(session, ctx, plan, rt, noStatus)).rejects.toMatchObject({
      hash: `0x${'9'.repeat(64)}`, outcome: { phase: 'verification-incomplete' },
      cause: { translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' } },
    });
    expect(lookups(rpc)).toBe(7);
    expect(wallet.calls.filter(({ method }) => method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it('keeps the original RPC sequence for a late generic wallet transaction', async () => {
    const { session, wallet } = await setup();
    const rpc = lateChain(wallet, 6);
    const res = await submitTx(session, { to: FAKE_ROUTER, data: '0x', value: 0n }, { rpc, nowSeconds: () => NOW, sleep }, noStatus);
    expect(res.verification).toBe('verified');
    expect(rpc.calls.map(({ method }) => method)).toEqual([
      ...Array<string>(6).fill('eth_getTransactionByHash'), 'eth_getTransactionReceipt', 'eth_getBlockByNumber', 'eth_getTransactionByHash',
    ]);
  });

  it('delayed visibility, then a different transaction: refused after the broadcast, never reported as included', async () => {
    const mutate = (tx: Record<string, unknown>): Record<string, unknown> => ({ ...tx, data: `${String(tx['data']).slice(0, -2)}ff` });
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' }, new MockWallet({ mutateTx: mutate }));
    const built = await preparePayment(session, ctx, { usePermit: false }, { rpc: undefined, nowSeconds: () => NOW }, noStatus);
    // A plausible receipt for the reviewed payment does not excuse a later mismatch in the actual transaction.
    let reads = 0;
    const rpc = chainSeeing(wallet, (method, params) => {
      if (method === 'eth_getTransactionByHash' && ++reads <= 6) return null;
      if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], { ...built.tx, from: session.account });
      return undefined;
    });
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const p = sendPayment(session, ctx, built, rt, noStatus);
    await expect(p).rejects.toThrow(PostBroadcastError);
    await expect(p).rejects.toMatchObject({ cause: expect.any(SubmissionMismatchError) as unknown, hash: `0x${'9'.repeat(64)}` });
    await expect(p).rejects.toThrow(/differs from the preview \(call data\)/);
  });

  it('a receipt for a transaction the RPC never returns: unverified, recorded as unconfirmed', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rt: Runtime = { rpc: lateChain(wallet, Number.POSITIVE_INFINITY), nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const res = await sendPayment(session, ctx, built, rt, noStatus);
    expect(res).toMatchObject({ verification: 'unverified', receipt: { status: 'success' } });
    expect(buildReceipt(ctx, built, res, new Date()).status).toBe('unconfirmed');
  });

  it('an approval whose transaction appears only after mining is compared too', async () => {
    const { ctx, session, wallet } = await setup({}, new MockWallet({
      mutateTx: (tx) => ({ ...tx, data: `${String(tx['data']).slice(0, -64)}${'f'.repeat(64)}` }),
    }));
    let lookupsSoFar = 0;
    const rpc = chainSeeing(wallet, (m) => {
      if (m === 'eth_call') return `0x${'0'.repeat(64)}`;
      if (m === 'eth_getTransactionByHash' && ++lookupsSoFar <= 6) return null;
      return undefined;
    });
    const rt = { rpc, nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const error: unknown = await grantApproval(session, ctx, plan, rt, noStatus).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PostBroadcastError);
    expect(error).toMatchObject({ cause: { field: 'call data' } });
    expect(lookupsSoFar).toBe(7);
  });

  it('a receipt missing destination (to: null) fails closed even when the RPC reports status 0x1', async () => {
    const { ctx, session, wallet } = await setup();
    const rpc = chainSeeing(wallet, (m, params) => {
      if (m === 'eth_call') return `0x${'0'.repeat(64)}`;
      if (m === 'eth_getTransactionReceipt') return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: null };
      return undefined;
    });
    const rt = { rpc, nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const error: unknown = await grantApproval(session, ctx, plan, rt, noStatus).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PostBroadcastError);
    expect(error).toMatchObject({ cause: { field: 'receipt destination' } });
  });
});

describe('approval and revoke require both a matching transaction and a canonical receipt (B2-R2)', () => {
  /** Receipts appear, the transaction never does; the allowance is the amount of the approve the wallet really sent. */
  const receiptOnlyChain = (wallet: MockWallet): MockRpc =>
    chainSeeing(wallet, (m) => {
      if (m === 'eth_getTransactionByHash') return null;
      return m === 'eth_call' ? `0x${wallet.sent === undefined ? '0'.repeat(64) : String(wallet.sent['data']).slice(-64)}` : undefined;
    });
  const sends = (w: MockWallet): number => w.calls.filter((c) => c.method === 'eth_sendTransaction').length;

  it.each(['grant', 'revoke'] as const)('keeps a submitted %s unresolved if the receipt lacks sender or canonical block evidence', async (action) => {
    for (const omitted of ['from', 'blockHash', 'number'] as const) {
      const journal = stubAttemptJournal();
      const { ctx, session, wallet } = await setup();
      const rpc = chainSeeing(wallet, (method, params) => {
        if (method === 'eth_call') {
          const value = action === 'grant' && wallet.sent !== undefined ? ctx.request.grossAmount : 0n;
          return `0x${value.toString(16).padStart(64, '0')}`;
        }
        if (method === 'eth_getTransactionReceipt' && omitted !== 'number') {
          return { ...checkoutReceipt(params[0], wallet.sent), [omitted]: undefined };
        }
        if (method === 'eth_getBlockByNumber' && omitted === 'number') return { hash: checkoutBlock(params[0]).hash };
        return undefined;
      });
      const have = action === 'grant' ? 0n : ctx.request.grossAmount;
      const plan: ApprovalPlan = { token: USDC_84532, spender: FAKE_ROUTER, need: ctx.request.grossAmount, have, required: have === 0n };
      const operation = action === 'grant' ? grantApproval : revokeApproval;
      const hash = `0x${'9'.repeat(64)}`;
      const result = operation(session, ctx, plan, { rpc, nowSeconds: () => NOW, sleep }, noStatus);
      await expect(result, omitted).rejects.toMatchObject({
        hash, cause: { translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' } },
      });
      expect(JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]')).toMatchObject([{ kind: 'approval', status: 'submitted', hash }]);
      expect(sends(wallet)).toBe(1);
    }
  });

  it('a larger approve swapped in for the same spender passes the readback but stops before the payment', async () => {
    const journal = stubAttemptJournal();
    const larger = (tx: Record<string, unknown>): Record<string, unknown> => ({ ...tx, data: `${String(tx['data']).slice(0, -64)}${'f'.repeat(64)}` });
    const { ctx, session, wallet } = await setup({}, new MockWallet({ mutateTx: larger }));
    const rt: Runtime = { rpc: receiptOnlyChain(wallet), nowSeconds: () => NOW, sleep };
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const hashes: string[] = [];
    const error: unknown = await grantApproval(session, ctx, plan, rt, noStatus, undefined, (h) => { hashes.push(h); }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PostBroadcastError);
    expect(error).toMatchObject({ hash: `0x${'9'.repeat(64)}` });
    expect(userMessage(error)).toMatch(/did not return the transaction itself, so it could not be compared with the preview\. Nothing was paid\./);
    expect(hashes).toEqual([`0x${'9'.repeat(64)}`]);
    // The attempt journal is unchanged: the broadcast approval stays recorded, so repeating it for this invoice is refused.
    expect(JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]')).toMatchObject([{ kind: 'approval', status: 'submitted', hash: `0x${'9'.repeat(64)}` }]);
    const afterSpend = chainSeeing(wallet, (m) => m === 'eth_call' ? `0x${'0'.repeat(64)}` : undefined);
    await expect(grantApproval(session, ctx, plan, { ...rt, rpc: afterSpend }, noStatus)).rejects.toThrow(/previous wallet attempt/);
    expect(sends(wallet)).toBe(1);
  });

  it('a revoke whose transaction the RPC never returns is not reported as revoked', async () => {
    const { ctx, session, wallet } = await setup();
    const rt: Runtime = { rpc: receiptOnlyChain(wallet), nowSeconds: () => NOW, sleep };
    const plan: ApprovalPlan = { token: USDC_84532, spender: FAKE_ROUTER, need: ctx.request.grossAmount, have: ctx.request.grossAmount, required: false };
    const error: unknown = await revokeApproval(session, ctx, plan, rt, noStatus).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PostBroadcastError);
    expect(userMessage(error)).toMatch(/could not be compared with the preview\. Check your allowances in your wallet\./);
    expect(sends(wallet)).toBe(1);
  });
});

describe('final payment guard rechecks invoice and fiat quote validity (P1)', () => {
  const FEED: FeedConfig = { chainId: 84532, address: '0x7777777777777777777777777777777777777777', base: 'USDC', quote: 'USD', sourceRef: 'test fixture' };
  const feedRpc = (): MockRpc => mockRpc(84532, (_m, params) => {
    const data = (params[0] as { data: string }).data;
    if (data.startsWith('0x313ce567')) return encodeFunctionResult({ abi: chainlinkAggregatorAbi, functionName: 'decimals', result: 8 });
    return encodeFunctionResult({ abi: chainlinkAggregatorAbi, functionName: 'latestRoundData', result: [1n, 100_000_000n, BigInt(NOW), BigInt(NOW), 1n] });
  });
  async function fiatSetup(): Promise<{ ctx: PayContext; session: WalletSession; wallet: MockWallet }> {
    const { parsed } = await makeParsed({ amountMode: 'fiat_quote' });
    const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), feedRpc(), { nowSeconds: NOW, findFeedFn: () => FEED });
    const wallet = new MockWallet();
    const session = await connectWallet(winfo(wallet), 84532);
    return { ctx, session, wallet };
  }
  const sends = (w: MockWallet): number => w.calls.filter((c) => c.method === 'eth_sendTransaction').length;

  it('rejects an invoice that expired after prepare, before eth_sendTransaction and without reserving an attempt', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const expiresAt = ctx.review.invoice.expiresAt;
    let now = expiresAt - 60;
    const rt: Runtime = { rpc: undefined, nowSeconds: () => now };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    now = expiresAt;
    const journal = stubAttemptJournal();
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/invoice has expired/);
    expect(sends(wallet)).toBe(0);
    expect(wallet.sent).toBeUndefined();
    expect(journal.get(ATTEMPT_JOURNAL_KEY)).toBeUndefined();
  });

  it('rejects when the invoice expires during the final wallet net_version await', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const expiresAt = ctx.review.invoice.expiresAt;
    let now = expiresAt - 60;
    const rt: Runtime = { rpc: undefined, nowSeconds: () => now };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const journal = stubAttemptJournal();
    const s = delayedSession(session, wallet, (m) => { if (m === 'net_version') now = expiresAt; });
    await expect(sendPayment(s, ctx, built, rt, noStatus)).rejects.toThrow(/invoice has expired/);
    expect(wallet.sent).toBeUndefined();
    expect(journal.get(ATTEMPT_JOURNAL_KEY)).toBeUndefined();
  });

  it('fiat mode: rejects once the seller quote expired, also when it expires during net_version', async () => {
    const { ctx, session, wallet } = await fiatSetup();
    const quoteExpiry = ctx.review.invoice.quote.expiresAt;
    let now = NOW;
    const rt: Runtime = { rpc: undefined, nowSeconds: () => now };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    now = quoteExpiry;
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/quote has expired/);
    // quoteExpiry - 1 is the deadline second itself (rejected one second early by the app), so probe one second before.
    now = quoteExpiry - 2;
    const s = delayedSession(session, wallet, (m) => { if (m === 'net_version') now = quoteExpiry; });
    await expect(sendPayment(s, ctx, built, rt, noStatus)).rejects.toThrow(/quote has expired/);
    expect(sends(wallet)).toBe(0);
    // The router and ERC-2612 accept a tx mined AT the deadline second, while the app treats expiresAt as expired.
    expect(built.preview.deadline).toBeLessThan(BigInt(quoteExpiry));
  });

  it('fixed-token invoice with an old quote stays payable', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    let now = NOW;
    const rt: Runtime = { rpc: undefined, nowSeconds: () => now };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    now = ctx.review.invoice.quote.expiresAt + 1;
    expect(BigInt(now)).toBeLessThan(built.preview.deadline);
    await expect(sendPayment(session, ctx, built, rt, noStatus)).resolves.toMatchObject({ hash: `0x${'9'.repeat(64)}` });
    expect(sends(wallet)).toBe(1);
  });

  it('expiry after the irreversible wallet request keeps the returned hash', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const expiresAt = ctx.review.invoice.expiresAt;
    let now = expiresAt - 60;
    const rt: Runtime = { rpc: undefined, nowSeconds: () => now };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const s = delayedSession(session, wallet, (m) => { if (m === 'eth_sendTransaction') now = expiresAt + 3600; });
    await expect(sendPayment(s, ctx, built, rt, noStatus)).resolves.toMatchObject({ hash: `0x${'9'.repeat(64)}` });
  });

  it('permit: one deadline bounded by invoice validity in typed data and calldata; a late signature is refused', async () => {
    const account = privateKeyToAccount(`0x${'cd'.repeat(32)}`);
    const wallet = new MockWallet({ account: account.address });
    const signed: bigint[] = [];
    let onSign = (): void => undefined;
    const signing = winfo({
      request: async (a) => {
        if (a.method !== 'eth_signTypedData_v4') return wallet.request(a);
        const td = JSON.parse((a.params as [string, string])[1]) as { domain: never; types: { Permit: never }; message: Record<string, string> };
        const message = { owner: td.message['owner'], spender: td.message['spender'], value: BigInt(td.message['value'] as string), nonce: BigInt(td.message['nonce'] as string), deadline: BigInt(td.message['deadline'] as string) };
        signed.push(message.deadline);
        const sig = await account.signTypedData({ domain: td.domain, types: { Permit: td.types.Permit }, primaryType: 'Permit', message });
        onSign();
        return sig;
      },
    });
    const { parsed } = await makeParsed();
    const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
    const session = await connectWallet(signing, 84532);
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      const data = (params[0] as { data: string }).data;
      if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
      if (data.startsWith('0x7ecebe00')) return encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: 0n });
      if (data.startsWith('0xdd62ed3e')) return `0x${'0'.repeat(64)}`;
      if (data.startsWith('0xd505accf')) return '0x';
      return eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' });
    });
    const expiresAt = parsed.invoice.expiresAt;
    let now = expiresAt - 60;
    const rt: Runtime = { rpc, nowSeconds: () => now };
    const built = await preparePayment(session, ctx, { usePermit: true }, rt, noStatus);
    expect(built.preview.method).toBe('payERC20WithPermit');
    expect(signed[0]).toBe(built.preview.deadline);
    expect(built.preview.deadline).toBeLessThanOrEqual(BigInt(expiresAt));
    onSign = () => { now = expiresAt; };
    now = expiresAt - 60;
    await expect(preparePayment(session, ctx, { usePermit: true }, rt, noStatus)).rejects.toThrow(/invoice has expired/);
    expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  });
});

describe('prepared gas buffer quote freshness at send (P2)', () => {
  const quote: BufferQuote = {
    bufferWei: 100_000n * 2_000_000_000n * 12n / 10n, maxFeePerGas: 2_000_000_000n, gasLimit: 100_000n, safetyBps: 2000n,
    quotedAt: NOW, expiresAt: NOW + 60, gasSource: 'simulated',
  };
  let allowance = 0n;
  const rpcFor = (wallet: MockWallet, onGas: () => void = () => undefined): MockRpc => chainSeeing(wallet, (m) => {
    if (m === 'eth_gasPrice') { onGas(); return '0x3b9aca00'; }
    if (m === 'eth_call') return `0x${allowance.toString(16).padStart(64, '0')}`;
    return undefined;
  });
  const sends = (w: MockWallet): number => w.calls.filter((c) => c.method === 'eth_sendTransaction').length;

  it.each([[NOW + 60, true], [NOW + 61, true], [NOW + 59, false]] as const)('send at %i with unchanged price: rejected=%s', async (at, rejected) => {
    const { ctx, session, wallet } = await setup();
    let now = NOW;
    const rt: Runtime = { rpc: rpcFor(wallet), nowSeconds: () => now, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false, buffer: quote }, rt, noStatus);
    now = at;
    expect(BigInt(now)).toBeLessThan(built.preview.deadline);
    const p = sendPayment(session, ctx, built, rt, noStatus);
    if (rejected) {
      await expect(p).rejects.toThrow(/gas buffer quote expired/);
      expect(sends(wallet)).toBe(0);
    } else {
      await expect(p).resolves.toMatchObject({ hash: `0x${'9'.repeat(64)}` });
      expect(sends(wallet)).toBe(1);
    }
  });

  it('rejects when the TTL passes during the gas RPC or the final wallet net_version await', async () => {
    const { ctx, session, wallet } = await setup();
    let now = NOW;
    const rt: Runtime = { rpc: rpcFor(wallet, () => { now = NOW + 60; }), nowSeconds: () => now, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false, buffer: quote }, rt, noStatus);
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/gas buffer quote expired/);
    now = NOW + 30;
    const rt2: Runtime = { rpc: rpcFor(wallet), nowSeconds: () => now, sleep };
    const s = delayedSession(session, wallet, (m) => { if (m === 'net_version') now = NOW + 60; });
    await expect(sendPayment(s, ctx, built, rt2, noStatus)).rejects.toThrow(/gas buffer quote expired/);
    expect(sends(wallet)).toBe(0);
  });

  it('an approval that completed after the TTL keeps its hash but never continues into the payment', async () => {
    const { ctx, session, wallet } = await setup();
    allowance = 0n;
    let now = NOW;
    const rt: Runtime = { rpc: rpcFor(wallet), nowSeconds: () => now, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false, buffer: quote }, rt, noStatus);
    const plan = await planApproval(ctx, session, USDC_84532, rt);
    const hashes: string[] = [];
    const s = delayedSession(session, wallet, (m) => { if (m === 'eth_sendTransaction') { now = NOW + 61; allowance = plan.need; } });
    await expect(grantApproval(s, ctx, plan, rt, noStatus, undefined, (h) => hashes.push(h))).resolves.toBe(plan.need);
    expect(hashes).toEqual([`0x${'9'.repeat(64)}`]);
    await expect(sendPayment(s, ctx, built, rt, noStatus)).rejects.toThrow(/gas buffer quote expired/);
    expect(sends(wallet)).toBe(1);
    allowance = 0n;
  });
});

describe('M02 allowance classification and live revalidation', () => {
  it('classifies zero, partial, exact, excessive, and rejects negative inputs fail-closed', () => {
    expect(classifyAllowance(0n, 100n)).toBe('zero');
    expect(classifyAllowance(1n, 100n)).toBe('partial');
    expect(classifyAllowance(99n, 100n)).toBe('partial');
    expect(classifyAllowance(100n, 100n)).toBe('exact');
    expect(classifyAllowance(101n, 100n)).toBe('excessive');
    expect(classifyAllowance(0n, 0n)).toBe('exact');
    expect(classifyAllowance(1n, 0n)).toBe('excessive');
    expect(() => classifyAllowance(-1n, 100n)).toThrow(/unexpected allowance/);
    expect(() => classifyAllowance(0n, -1n)).toThrow(/unexpected allowance/);
  });

  it('revalidates live allowance and fails closed on missing RPC, chain mismatch, malformed word, or RPC error', async () => {
    const { ctx, session, wallet } = await setup();
    const zeroRpc = chainSeeing(wallet, () => `0x${'0'.repeat(64)}`);
    const basePlan = await planApproval(ctx, session, USDC_84532, { rpc: zeroRpc, nowSeconds: () => NOW, sleep });

    await expect(revalidateAllowance(ctx, { ...session, chainId: 1 }, basePlan, { rpc: zeroRpc, nowSeconds: () => NOW, sleep })).rejects.toThrow(/requires chain/);
    await expect(revalidateAllowance(ctx, session, basePlan, { rpc: undefined, nowSeconds: () => NOW, sleep })).rejects.toThrow(/needs an RPC/);
    await expect(revalidateAllowance(ctx, session, basePlan, { rpc: chainSeeing(wallet, () => '0x01'), nowSeconds: () => NOW, sleep })).rejects.toThrow(/unexpected allowance/);
    await expect(revalidateAllowance(ctx, session, basePlan, {
      rpc: chainSeeing(wallet, (m) => {
        if (m === 'eth_call') throw new Error('rpc down');
        return undefined;
      }),
      nowSeconds: () => NOW,
      sleep,
    })).rejects.toThrow(/rpc down/);

    let current = 0n;
    const rt: Runtime = {
      rpc: chainSeeing(wallet, (m) => (m === 'eth_call' ? `0x${current.toString(16).padStart(64, '0')}` : undefined)),
      nowSeconds: () => NOW,
      sleep,
    };
    await expect(revalidateAllowance(ctx, session, basePlan, rt)).resolves.toEqual({ have: 0n, state: 'zero' });
    current = 1n;
    await expect(revalidateAllowance(ctx, session, basePlan, rt)).resolves.toEqual({ have: 1n, state: 'partial' });
    current = basePlan.need;
    await expect(revalidateAllowance(ctx, session, basePlan, rt)).resolves.toEqual({ have: basePlan.need, state: 'exact' });
    current = basePlan.need + 5n;
    await expect(revalidateAllowance(ctx, session, basePlan, rt)).resolves.toEqual({ have: basePlan.need + 5n, state: 'excessive' });
  });
});

describe('send-time canonical permit revalidation (M03)', () => {
  const account = privateKeyToAccount(`0x${'cd'.repeat(32)}`);

  async function preparedPermitHarness() {
    let allowance = 0n;
    let nonce = 0n;
    let nonceReply: string | undefined;
    const baseWallet = new MockWallet({ account: account.address });
    const signing = winfo({
      request: async (a) => {
        if (a.method === 'eth_signTypedData_v4') {
          const td = JSON.parse((a.params as [string, string])[1]) as { domain: never; types: { Permit: never }; message: Record<string, string> };
          return account.signTypedData({
            domain: td.domain,
            types: { Permit: td.types.Permit },
            primaryType: 'Permit',
            message: {
              owner: td.message['owner'],
              spender: td.message['spender'],
              value: BigInt(td.message['value'] as string),
              nonce: BigInt(td.message['nonce'] as string),
              deadline: BigInt(td.message['deadline'] as string),
            },
          });
        }
        return baseWallet.request(a);
      },
    });
    const { parsed } = await makeParsed();
    const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
    const session = await connectWallet(signing, 84532);
    const baseRpc = chainSeeing(baseWallet);
    const rpc = mockRpc(84532, (method, params) => {
      if (method !== 'eth_call') return baseRpc.request(method, params);
      const data = (params[0] as { data?: string }).data ?? '';
      if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
      if (data.startsWith('0x7ecebe00')) return nonceReply ?? encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: nonce });
      if (data.startsWith('0xdd62ed3e')) return `0x${allowance.toString(16).padStart(64, '0')}`;
      if (data.startsWith('0x3644e515')) return eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_84532 });
      if (data.startsWith('0xd505accf')) return '0x';
      return '0x';
    });
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: true }, rt, noStatus);
    return {
      ctx,
      session,
      rt,
      built,
      baseWallet,
      setNonce: (n: bigint) => { nonce = n; },
      setAllowance: (a: bigint) => { allowance = a; },
      setNonceReply: (raw: string | undefined) => { nonceReply = raw; },
    };
  }

  it('rejects nonce consumption between prepare and send with PermitRejectedError(nonce_consumed)', async () => {
    const h = await preparedPermitHarness();
    h.setNonce(1n);
    const err = await sendPayment(h.session, h.ctx, h.built, h.rt, noStatus).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermitRejectedError);
    expect((err as PermitRejectedError).state).toBe('nonce_consumed');
    expect(h.baseWallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  });

  it('requires a fresh review if a partial allowance appears after the permit was signed', async () => {
    const h = await preparedPermitHarness();
    h.setAllowance(1n);
    await expect(sendPayment(h.session, h.ctx, h.built, h.rt, noStatus)).rejects.toBeInstanceOf(PermitRejectedError);
    expect(h.baseWallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  });

  it('never silently downgrades when allowance appears between prepare and send', async () => {
    const h = await preparedPermitHarness();
    h.setAllowance(h.ctx.request.grossAmount);
    const err = await sendPayment(h.session, h.ctx, h.built, h.rt, noStatus).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermitRejectedError);
    expect((err as PermitRejectedError).state).toBe('already_allowed');
    expect(h.baseWallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  });

  it('refuses send when the wallet account changed or the live nonce read is malformed', async () => {
    const h = await preparedPermitHarness();
    const otherSession: WalletSession = { ...h.session, account: MOCK_ACCOUNT };
    await expect(sendPayment(otherSession, h.ctx, h.built, h.rt, noStatus)).rejects.toThrow(/different reviewed invoice/i);
    h.setNonceReply('0x00');
    await expect(sendPayment(h.session, h.ctx, h.built, h.rt, noStatus)).rejects.toThrow(/unexpected result/i);
    expect(h.baseWallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  });

  it('refuses a forged buildFinal permit that bypassed preparePayment', async () => {
    const { ctx, session, wallet } = await setup();
    const sig = await account.signTypedData({
      domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_84532 },
      types: {
        Permit: [
          { name: 'owner', type: 'address' },
          { name: 'spender', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      primaryType: 'Permit',
      message: { owner: account.address, spender: FAKE_ROUTER, value: ctx.request.grossAmount, nonce: 0n, deadline: BigInt(NOW + DEADLINE_SECONDS) },
    });
    const forged = buildFinal(ctx, { nowSeconds: NOW, permitSignature: sig });
    const rt: Runtime = { rpc: chainSeeing(wallet), nowSeconds: () => NOW, sleep };
    await expect(sendPayment(session, ctx, forged, rt, noStatus)).rejects.toThrow(/different reviewed invoice/i);
    expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  });

  it('refuses send-time permit when rt.rpc is missing or deadline expires before submission', async () => {
    const h = await preparedPermitHarness();
    await expect(sendPayment(h.session, h.ctx, h.built, { rpc: undefined, nowSeconds: () => NOW, sleep }, noStatus)).rejects.toThrow(/needs an RPC/i);
    let now = NOW;
    const err = await sendPayment(h.session, h.ctx, h.built, {
      rpc: h.rt.rpc,
      nowSeconds: () => {
        const cur = now;
        now = NOW + DEADLINE_SECONDS;
        return cur;
      },
      sleep,
    }, noStatus).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PreparedPaymentStaleError);
    expect((err as PreparedPaymentStaleError).kind).toBe('deadline');
    expect(h.baseWallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  });
});

describe('sendPayment receipt hardening (M03)', () => {
  const BLOCK_HASH = `0x${'12'.repeat(32)}` as const;
  const OTHER_HASH = `0x${'34'.repeat(32)}` as const;
  const OTHER_ACCOUNT = '0x9999999999999999999999999999999999999999' as const;
  const topicAddr = (a: string): string => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
  const validLog = (announcer: string, stealth: string, router: string, txHash: string): Record<string, unknown> => ({
    address: announcer,
    topics: [ANNOUNCEMENT_TOPIC, `0x${'0'.repeat(63)}1`, topicAddr(stealth), topicAddr(router)],
    transactionHash: txHash,
    blockHash: BLOCK_HASH,
    blockNumber: '0x64',
    removed: false,
  });

  it.each(['0x1', '0x0'])('keeps a sparse mined router receipt (%s) unverified and blocks another payment', async (status) => {
    const journal = stubAttemptJournal();
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rpc = chainSeeing(wallet, (method, params) => method === 'eth_getTransactionReceipt'
      ? { transactionHash: params[0], status, blockNumber: '0x64', to: ctx.manifest.router }
      : undefined);
    const rt = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const hash = `0x${'9'.repeat(64)}`;
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toMatchObject({
      hash, outcome: { phase: 'verification-incomplete', hash },
      cause: { translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' } },
    });
    expect(JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]')).toMatchObject([{ kind: 'payment', status: 'submitted', hash }]);
    expect(rpc.calls.some(({ method }) => method === 'eth_getBlockByNumber' || method === 'eth_getLogs')).toBe(false);
    await expect(sendPayment(session, ctx, built, rt, noStatus)).rejects.toThrow(/previous wallet attempt/);
    expect(wallet.calls.filter(({ method }) => method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it('accepts a realistic receipt with matching sender, canonical blockHash, and ERC-5564 Announcement log', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    let builtStealth = '';
    let announcementData = '';
    const rpc = chainSeeing(wallet, (method, params) => {
      if (method === 'eth_getTransactionReceipt') {
        return {
          transactionHash: params[0],
          status: '0x1',
          blockNumber: '0x64',
          blockHash: BLOCK_HASH,
          from: session.account,
          to: ctx.manifest.router,
          logs: [{ ...validLog(ctx.manifest.announcer, builtStealth, ctx.manifest.router, String(params[0])), data: announcementData }],
        };
      }
      if (method === 'eth_getBlockByNumber') {
        return params[0] === '0x64' ? { number: '0x64', hash: BLOCK_HASH } : null;
      }
      return undefined;
    });
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    builtStealth = built.preview.stealth;
    announcementData = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [built.preview.ephemeralPublicKey, built.preview.metadata]);
    const res = await sendPayment(session, ctx, built, rt, noStatus);
    expect(res).toMatchObject({ verification: 'verified', receipt: { status: 'success', blockNumber: 100n } });
  });

  it('rejects a payment receipt whose sender mismatches session.account', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rpc = chainSeeing(wallet, (method, params) => {
      if (method === 'eth_getTransactionReceipt') {
        return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: ctx.manifest.router, from: OTHER_ACCOUNT };
      }
      return undefined;
    });
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const err = await sendPayment(session, ctx, built, rt, noStatus).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PostBroadcastError);
    expect(err).toMatchObject({ cause: { field: 'sender' } });
  });

  it('rejects a payment receipt whose blockHash contradicts eth_getBlockByNumber', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rpc = chainSeeing(wallet, (method, params) => {
      if (method === 'eth_getTransactionReceipt') {
        return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', blockHash: BLOCK_HASH, from: session.account, to: ctx.manifest.router };
      }
      if (method === 'eth_getBlockByNumber') return { number: '0x64', hash: OTHER_HASH };
      return undefined;
    });
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const err = await sendPayment(session, ctx, built, rt, noStatus).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PostBroadcastError);
    expect(err).toMatchObject({ cause: { translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' } } });
  });

  it('rejects a successful payment receipt that carries logs without the expected ERC-5564 Announcement event', async () => {
    const { ctx, session, wallet } = await setup({ token: 'native', tokenAmount: '0.5' });
    const rpc = chainSeeing(wallet, (method, params) => {
      if (method === 'eth_getTransactionReceipt') {
        return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', blockHash: BLOCK_HASH, from: session.account, to: ctx.manifest.router, logs: [] };
      }
      if (method === 'eth_getBlockByNumber') return { number: '0x64', hash: BLOCK_HASH };
      return undefined;
    });
    const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
    const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
    const err = await sendPayment(session, ctx, built, rt, noStatus).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PostBroadcastError);
    expect(err).toMatchObject({ cause: { translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' } } });
  });
});
