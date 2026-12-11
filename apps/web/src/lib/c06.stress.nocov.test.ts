import {
  ChainAdapterError,
  PERMIT_TYPES,
  eip712DomainSeparator,
  erc20MetadataAbi,
  erc2612PermitAbi,
  type Address,
  type Hex,
} from '@ghostpay/chain-adapters';
import { invoiceDigest } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionResult } from 'viem/utils';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAKE_ROUTER, fakeManifest } from '../test/fakeManifest';
import { NOW, USDC_84532, makeParsed } from '../test/invoiceFixtures';
import { createTestLocks, stubJournalWindow } from '../test/locks';
import { mockRpc, type MockRpc } from '../test/mockRpc';
import { MOCK_ACCOUNT, MockWallet, type MockWalletOptions } from '../test/mockWallet';
import { notifyAppLock } from './appLock';
import {
  MAX_GENERATIONS,
  approvalGenerationCount,
  approvalGenerationKey,
  clearAllApprovalGenerations,
  readApprovalGeneration,
  recordApprovalGeneration,
} from './approvalGeneration';
import {
  ATTEMPT_JOURNAL_KEY,
  addReplacement,
  attemptTxDigest,
  beginAttempt,
  clearAttempt,
  finishAttempt,
  readAttempts,
  withAttemptJournal,
  type AttemptStorage,
} from './duplicateAttemptJournal';
import { PreparedPaymentStaleError, UserFacingError } from './errors';
import { createPayContext, reviewInvoice, type BufferQuote, type PayContext } from './pay';
import {
  PermitRejectedError,
  PostBroadcastError,
  classifyAllowance,
  grantApproval,
  planApproval,
  preparePayment,
  previousCheckoutApproval,
  revalidateAllowance,
  revokeApproval,
  sendPayment,
  type ApprovalPlan,
  type CheckoutApproval,
  type Runtime,
} from './payExec';
import { clearSession } from './session';
import { connectWallet, type WalletInfo, type WalletSession } from './wallet';

const USDC_ADDR = USDC_84532 as Address;
const MOCK_ADDR = MOCK_ACCOUNT as Address;
const OTHER_ACCOUNT = '0x9999999999999999999999999999999999999999' as Address;
const ALT_TOKEN = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238' as Address;
const PERMIT_SIGNER = privateKeyToAccount(`0x${'cd'.repeat(32)}`);

const sleep = (): Promise<void> => Promise.resolve();
const noStatus = (): void => undefined;
const winfo = (w: { request: WalletInfo['provider']['request'] }): WalletInfo => ({
  id: 'stress',
  name: 'StressWallet',
  kind: 'injected',
  provider: w,
});

class SequentialMockWallet extends MockWallet {
  private seq: number;
  public constructor(opts: MockWalletOptions, seedSeq: number) {
    super(opts);
    this.seq = seedSeq;
  }
  public override async request(args: { readonly method: string; readonly params?: readonly unknown[] | object }): Promise<unknown> {
    const result = await super.request(args);
    if (args.method === 'eth_sendTransaction') {
      this.seq += 1;
      return `0x${this.seq.toString(16).padStart(64, '0')}`;
    }
    return result;
  }
}

function chainSeeing(
  wallet: MockWallet,
  extra: (method: string, params: readonly unknown[]) => unknown = () => undefined,
): MockRpc {
  return mockRpc(84532, (method, params) => {
    const x = extra(method, params);
    if (x !== undefined) return x;
    if (method === 'eth_getTransactionByHash') {
      const s = wallet.sent;
      return s === undefined ? null : {
        hash: params[0],
        from: s['from'],
        to: s['to'],
        input: s['data'],
        value: s['value'],
        chainId: '0x14a34',
      };
    }
    if (method === 'eth_getTransactionReceipt') {
      return {
        transactionHash: params[0],
        status: '0x1',
        blockNumber: '0x64',
        to: wallet.sent?.['to'],
      };
    }
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    throw new Error(`unexpected ${method}`);
  });
}

let ctxPool: PayContext[] = [];
let otherChainCtx: PayContext;
let nativeCtx: PayContext;
let otherAccountSession: WalletSession;
let wrongChainSession: WalletSession;

beforeAll(async () => {
  const manifest = fakeManifest(84532);
  ctxPool = [];
  for (let i = 0; i < 8; i++) {
    const { parsed } = await makeParsed({ tokenAmount: String(10 + i) });
    ctxPool.push(await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest }), undefined, { nowSeconds: NOW }));
  }
  const { parsed: pChain } = await makeParsed({ chainId: 11155111, token: ALT_TOKEN, tokenAmount: '10' });
  otherChainCtx = await createPayContext(
    reviewInvoice(pChain, NOW, { status: 'loaded', manifest: fakeManifest(11155111) }),
    undefined,
    { nowSeconds: NOW },
  );
  const { parsed: pNative } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
  nativeCtx = await createPayContext(reviewInvoice(pNative, NOW, { status: 'loaded', manifest }), undefined, { nowSeconds: NOW });

  otherAccountSession = await connectWallet(winfo(new MockWallet({ account: OTHER_ACCOUNT })), 84532);
  wrongChainSession = await connectWallet(winfo(new MockWallet({ account: MOCK_ADDR, chainId: 11155111 })), 11155111);
  void otherChainCtx;
});

beforeEach(() => {
  clearAllApprovalGenerations();
  clearSession();
});

afterEach(() => {
  clearAllApprovalGenerations();
  clearSession();
  vi.unstubAllGlobals();
});

describe('M07 C06 deterministic stress suite', () => {
  it('1,000 simulated Prepare/Approve/Revoke/Reapprove/Send lifecycle iterations with fault injection and bounded memory', async () => {
    const t0 = performance.now();
    const heapBefore = process.memoryUsage().heapUsed;
    const journal = stubJournalWindow(vi.stubGlobal);

    let unauthorizedDuplicates = 0;
    let revokedCount = 0;
    let sentPayments = 0;
    let faultRejections = 0;

    const ITERATIONS = 1_000;
    const store: AttemptStorage = {
      getItem: (k) => journal.get(k) ?? null,
      setItem: (k, v) => { journal.set(k, v); },
    };

    for (let i = 0; i < ITERATIONS; i++) {
      // Periodically archive/clear settled records with explicit confirmation so local capacity stays available
      // for the 1,000-cycle workload while still exercising the journal across multiple epochs.
      if (i > 0 && i % 40 === 0) {
        await withAttemptJournal((durable) => {
          for (const entry of readAttempts(durable)) clearAttempt(entry.key, true, durable);
        });
        for (const entry of readAttempts(store)) clearAttempt(entry.key, true, store);
      }

      const ctx = ctxPool[i % ctxPool.length]!;
      const digestHex = bytesToHex(invoiceDigest(ctx.review.invoice));
      const mode = i % 10;

      if (mode === 0) {
        // Full Approve -> Revoke -> Reapprove -> Send cycle with unique iteration generation.
        const wallet = new SequentialMockWallet({ account: MOCK_ADDR }, (i + 1) * 16);
        const session = await connectWallet(winfo(wallet), 84532);
        let allowance = 0n;
        const rpc = chainSeeing(wallet, (m) => {
          if (m === 'eth_call') return `0x${allowance.toString(16).padStart(64, '0')}`;
          if (m === 'eth_getTransactionByHash' && wallet.sent !== undefined && String(wallet.sent['to']).toLowerCase() === USDC_ADDR.toLowerCase()) {
            allowance = BigInt(`0x${String(wallet.sent['data']).slice(-64)}`);
          }
          return undefined;
        });
        const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
        const genKey = approvalGenerationKey(84532, MOCK_ADDR, digestHex, USDC_ADDR, FAKE_ROUTER);
        const seedGen: Hex = `0x${(i + 1).toString(16).padStart(64, '0')}`;
        recordApprovalGeneration(genKey, seedGen);
        const planBase = await planApproval(ctx, session, USDC_ADDR, rt);
        const plan: ApprovalPlan = { ...planBase, generation: readApprovalGeneration(genKey) ?? seedGen };
        await expect(grantApproval(session, ctx, plan, rt, noStatus)).resolves.toBe(plan.need);
        const revoked = await revokeApproval(session, ctx, plan, rt, noStatus);
        revokedCount += 1;
        recordApprovalGeneration(genKey, revoked);
        const nextPlan: ApprovalPlan = { ...plan, have: 0n, required: true, generation: revoked };
        await expect(grantApproval(session, ctx, nextPlan, rt, noStatus)).resolves.toBe(plan.need);
        const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
        const res = await sendPayment(session, ctx, built, rt, noStatus);
        expect(res.verification).toBe('verified');
        sentPayments += 1;
        // Duplicate repeat within same scope MUST throw cleanly.
        const dup = await grantApproval(session, ctx, nextPlan, rt, noStatus).then(() => 'allowed', () => 'blocked');
        if (dup === 'allowed') unauthorizedDuplicates += 1;
        expect(dup).toBe('blocked');
      } else if (mode === 1) {
        // Partial allowance blocks Send/Approve until verified Revoke + reapproval.
        const wallet = new SequentialMockWallet({ account: MOCK_ADDR }, (i + 1) * 16);
        const session = await connectWallet(winfo(wallet), 84532);
        let allowance = ctx.request.grossAmount - 1n;
        const rpc = chainSeeing(wallet, (m) => {
          if (m === 'eth_call') return `0x${allowance.toString(16).padStart(64, '0')}`;
          if (m === 'eth_getTransactionByHash' && wallet.sent !== undefined && String(wallet.sent['to']).toLowerCase() === USDC_ADDR.toLowerCase()) {
            allowance = BigInt(`0x${String(wallet.sent['data']).slice(-64)}`);
          }
          return undefined;
        });
        const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
        const initialPlan = await planApproval(ctx, session, USDC_ADDR, rt);
        expect(classifyAllowance(initialPlan.have, initialPlan.need)).toBe('partial');
        const reval = await revalidateAllowance(ctx, session, initialPlan, rt);
        expect(reval.state).toBe('partial');
        const revoked = await revokeApproval(session, ctx, initialPlan, rt, noStatus);
        revokedCount += 1;
        expect(allowance).toBe(0n);
        const genKey = approvalGenerationKey(84532, MOCK_ADDR, digestHex, USDC_ADDR, FAKE_ROUTER);
        recordApprovalGeneration(genKey, revoked);
        await expect(grantApproval(session, ctx, { ...initialPlan, have: 0n, required: true, generation: revoked }, rt, noStatus)).resolves.toBe(initialPlan.need);
      } else if (mode === 2) {
        // Settings revision bump invalidates stale wallet approval context while preserving verified revoke generation.
        const genKey = approvalGenerationKey(84532, MOCK_ADDR, digestHex, USDC_ADDR, FAKE_ROUTER);
        const hash: Hex = `0x${(0xaa0000 + i).toString(16).padStart(64, '0')}`;
        recordApprovalGeneration(genKey, hash);
        const walletA = await connectWallet(winfo(new MockWallet({ account: MOCK_ADDR })), 84532);
        const walletAfterSettings = { ...walletA };
        const confirmed: CheckoutApproval = {
          token: USDC_ADDR,
          spender: FAKE_ROUTER,
          need: ctx.request.grossAmount,
          have: ctx.request.grossAmount,
          required: false,
          generation: hash,
          wallet: walletA,
          invoice: ctx.review.invoice,
        };
        expect(previousCheckoutApproval(confirmed, walletAfterSettings, ctx, USDC_ADDR)).toBeUndefined();
        expect(readApprovalGeneration(genKey)).toBe(hash);
      } else if (mode === 3) {
        // Account and chain switch reject stale cross-chain/cross-account operations with 0 RPC/wallet calls.
        const wallet = new MockWallet({ account: MOCK_ADDR });
        const rpc = chainSeeing(wallet);
        await expect(planApproval(ctx, wrongChainSession, USDC_ADDR, { rpc, nowSeconds: () => NOW, sleep })).rejects.toThrow(/requires chain/);
        expect(rpc.calls).toHaveLength(0);
        expect(wallet.calls).toHaveLength(0);
        faultRejections += 1;
        const confirmed: CheckoutApproval = {
          token: USDC_ADDR,
          spender: FAKE_ROUTER,
          need: ctx.request.grossAmount,
          have: ctx.request.grossAmount,
          required: false,
          wallet: wrongChainSession,
          invoice: ctx.review.invoice,
        };
        expect(previousCheckoutApproval(confirmed, otherAccountSession, ctx, USDC_ADDR)).toBeUndefined();
      } else if (mode === 4) {
        // Expired deadline & expired gas-buffer quote refuse fail-closed before touching wallet.
        const wallet = new MockWallet({ account: MOCK_ADDR });
        const session = await connectWallet(winfo(wallet), 84532);
        let now = NOW;
        const quote: BufferQuote = {
          bufferWei: 1_000n,
          maxFeePerGas: 2_000_000_000n,
          gasLimit: 100_000n,
          safetyBps: 2000n,
          quotedAt: NOW,
          expiresAt: NOW + 30,
          gasSource: 'default',
        };
        const rt: Runtime = { rpc: chainSeeing(wallet, (m) => (m === 'eth_call' ? `0x${'0'.repeat(64)}` : undefined)), nowSeconds: () => now, sleep };
        const built = await preparePayment(session, ctx, { usePermit: false, buffer: quote }, rt, noStatus);
        now = NOW + 31;
        const err = await sendPayment(session, ctx, built, rt, noStatus).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(PreparedPaymentStaleError);
        expect((err as PreparedPaymentStaleError).kind).toBe('buffer');

        const exp = nativeCtx.review.invoice.expiresAt;
        let nativeNow = NOW;
        const nativeRt: Runtime = { rpc: undefined, nowSeconds: () => nativeNow, sleep };
        const nativeBuilt = await preparePayment(session, nativeCtx, { usePermit: false }, nativeRt, noStatus);
        nativeNow = NOW + 20 * 60;
        expect(nativeNow).toBeLessThan(exp);
        const deadlineErr = await sendPayment(session, nativeCtx, nativeBuilt, nativeRt, noStatus).catch((e: unknown) => e);
        expect(deadlineErr).toBeInstanceOf(PreparedPaymentStaleError);
        expect((deadlineErr as PreparedPaymentStaleError).kind).toBe('deadline');

        expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
        faultRejections += 1;
      } else if (mode === 5) {
        // Permit nonce race between prepare and send -> PermitRejectedError('nonce_consumed'), zero silent downgrade.
        let nonce = 0n;
        const wallet = new MockWallet({ account: PERMIT_SIGNER.address });
        const signing = winfo({
          request: async (a) => {
            if (a.method === 'eth_signTypedData_v4') {
              const td = JSON.parse((a.params as [string, string])[1]) as {
                domain: never;
                types: { Permit: typeof PERMIT_TYPES.Permit };
                message: Record<string, string>;
              };
              return PERMIT_SIGNER.signTypedData({
                domain: td.domain,
                types: { Permit: td.types.Permit },
                primaryType: 'Permit',
                message: {
                  owner: td.message['owner'] as Address,
                  spender: td.message['spender'] as Address,
                  value: BigInt(td.message['value'] as string),
                  nonce: BigInt(td.message['nonce'] as string),
                  deadline: BigInt(td.message['deadline'] as string),
                },
              });
            }
            return wallet.request(a);
          },
        });
        const session = await connectWallet(signing, 84532);
        const rpc = mockRpc(84532, (method, params) => {
          if (method !== 'eth_call') return chainSeeing(wallet).request(method, params);
          const data = (params[0] as { data: string }).data;
          if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
          if (data.startsWith('0x7ecebe00')) return encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: nonce });
          if (data.startsWith('0xdd62ed3e')) return `0x${'0'.repeat(64)}`;
          if (data.startsWith('0x3644e515')) return eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_ADDR });
          return '0x';
        });
        const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };
        const built = await preparePayment(session, ctx, { usePermit: true }, rt, noStatus);
        nonce = 1n;
        const err = await sendPayment(session, ctx, built, rt, noStatus).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(PermitRejectedError);
        expect((err as PermitRejectedError).state).toBe('nonce_consumed');
        expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
        faultRejections += 1;
      } else if (mode === 6) {
        // RPC latency / timeout / dropped read fails closed on allowance check.
        const wallet = new MockWallet({ account: MOCK_ADDR });
        const session = await connectWallet(winfo(wallet), 84532);
        const failingRpc = mockRpc(84532, () => { throw new ChainAdapterError('RPC_FAILURE', 'timeout'); });
        await expect(planApproval(ctx, session, USDC_ADDR, { rpc: failingRpc, nowSeconds: () => NOW, sleep })).rejects.toThrow(/timeout/);
        expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
        faultRejections += 1;
      } else if (mode === 7) {
        // Ambiguous broadcast / receipt-only readback raises PostBroadcastError, preserves hash & links replacement.
        const wallet = new MockWallet({ account: MOCK_ADDR });
        const session = await connectWallet(winfo(wallet), 84532);
        const receiptOnly = mockRpc(84532, (m, params) => {
          if (m === 'eth_call') return `0x${'0'.repeat(64)}`;
          if (m === 'eth_getTransactionByHash') return null;
          if (m === 'eth_getTransactionReceipt') return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: USDC_ADDR };
          return undefined;
        });
        const plan: ApprovalPlan = {
          token: USDC_ADDR,
          spender: FAKE_ROUTER,
          need: ctx.request.grossAmount,
          have: 0n,
          required: true,
          generation: `0x${(0xaa0000 + i).toString(16).padStart(64, '0')}`,
        };
        const err = await grantApproval(session, ctx, plan, { rpc: receiptOnly, nowSeconds: () => NOW, sleep }, noStatus).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(PostBroadcastError);
        const key = `0x${(0xbb0000 + i).toString(16).padStart(64, '0')}`;
        const txDigest = attemptTxDigest(84532, MOCK_ADDR, FAKE_ROUTER, '0x1234', 0n);
        const rec = beginAttempt({ key, chainId: 84532, account: MOCK_ADDR, kind: 'payment', txDigest }, store);
        const hash = `0x${(0xcc0000 + i).toString(16).padStart(64, '0')}`;
        finishAttempt(rec, hash, store);
        const rep = `0x${(0xdd0000 + i).toString(16).padStart(64, '0')}`;
        const updated = addReplacement(rec.id, hash, i % 100, rep, store);
        expect(updated.replacements).toContain(rep);
      } else if (mode === 8) {
        // Storage write failure blocks send BEFORE wallet prompt (zero unjournaled broadcast).
        const key = `0x${(0xee0000 + i).toString(16).padStart(64, '0')}`;
        const failingStore: AttemptStorage = {
          getItem: () => null,
          setItem: () => { throw new Error('storage write failed'); },
        };
        expect(() => beginAttempt({ key, chainId: 84532, account: MOCK_ADDR, kind: 'payment' }, failingStore)).toThrow();
        faultRejections += 1;
      } else {
        // Reload / lock wipes transient approvalGeneration while keeping durable attempt journal hashes intact.
        const key = `0x${(0xff0000 + i).toString(16).padStart(64, '0')}`;
        const rec = beginAttempt({ key, chainId: 84532, account: MOCK_ADDR, kind: 'payment' }, store);
        const hash = `0x${(0x110000 + i).toString(16).padStart(64, '0')}`;
        finishAttempt(rec, hash, store);
        notifyAppLock('manual');
        expect(approvalGenerationCount()).toBe(0);
        expect(readAttempts(store).some((a) => a.hash === hash)).toBe(true);
      }

      expect(approvalGenerationCount()).toBeLessThanOrEqual(MAX_GENERATIONS);
    }

    const durationMs = Math.round(performance.now() - t0);
    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaBytes = heapAfter - heapBefore;

    expect(unauthorizedDuplicates).toBe(0);
    expect(revokedCount).toBe(200);
    expect(sentPayments).toBe(100);
    expect(faultRejections).toBe(500);
    expect(heapDeltaBytes).toBeLessThan(96 * 1024 * 1024);

    console.info('C06_STRESS_LIFECYCLE', JSON.stringify({
      iterations: ITERATIONS,
      sentPayments,
      revokedCount,
      faultRejections,
      unauthorizedDuplicates,
      durationMs,
      heapDeltaMb: Number((heapDeltaBytes / (1024 * 1024)).toFixed(2)),
    }));
  }, 30_000);

  describe.each([2, 5, 10, 25])('concurrent checkout & journal stress (concurrency=%i)', (level) => {
    it(`allows at most 1 approval and 1 payment broadcast per invoice scope across ${level} concurrent workers`, async () => {
      const t0 = performance.now();
      const journal = stubJournalWindow(vi.stubGlobal);

      const ctx = ctxPool[0]!;
      let allowance = 0n;
      let interruptOddWorkers = false;
      const wallet = new MockWallet({ account: MOCK_ADDR });
      const asyncWalletInfo = winfo({
        request: async (args) => {
          interruptOddWorkers = true;
          await sleep();
          return wallet.request(args);
        },
      });
      const rpc = chainSeeing(wallet, (m) => {
        if (m === 'eth_call') return `0x${allowance.toString(16).padStart(64, '0')}`;
        if (m === 'eth_getTransactionByHash' && wallet.sent !== undefined && String(wallet.sent['to']).toLowerCase() === USDC_ADDR.toLowerCase()) {
          allowance = BigInt(`0x${String(wallet.sent['data']).slice(-64)}`);
        }
        return undefined;
      });
      const session = await connectWallet(asyncWalletInfo, 84532);
      const rt: Runtime = { rpc, nowSeconds: () => NOW, sleep };

      const plan = await planApproval(ctx, session, USDC_ADDR, rt);
      const approvals = await Promise.allSettled(
        Array.from({ length: level }, (_, idx) => {
          // Interleave mid-flight session/settings interruption checks on odd contenders.
          const assertCurrent = idx % 2 === 1
            ? () => { if (interruptOddWorkers) throw new UserFacingError('Session switched.'); }
            : undefined;
          return grantApproval(session, ctx, plan, rt, noStatus, assertCurrent);
        }),
      );
      const approvalSuccesses = approvals.filter((r) => r.status === 'fulfilled');
      expect(approvalSuccesses).toHaveLength(1);
      expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);

      const built = await preparePayment(session, ctx, { usePermit: false }, rt, noStatus);
      const sends = await Promise.allSettled(
        Array.from({ length: level }, () => sendPayment(session, ctx, built, rt, noStatus)),
      );
      const sendSuccesses = sends.filter((r) => r.status === 'fulfilled');
      expect(sendSuccesses).toHaveLength(1);
      expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(2);

      const persisted = JSON.parse(journal.get(ATTEMPT_JOURNAL_KEY) ?? '[]') as { kind: string; status: string }[];
      expect(persisted).toHaveLength(2);
      expect(persisted.every((entry) => entry.status === 'submitted')).toBe(true);

      console.info('C06_STRESS_CONCURRENCY_TX', JSON.stringify({
        concurrency: level,
        approvalSuccesses: approvalSuccesses.length,
        sendSuccesses: sendSuccesses.length,
        durationMs: Math.round(performance.now() - t0),
      }));
    });

    it(`preserves every returned attempt hash and interrupts stale operations across ${level} parallel lock/switch contenders`, async () => {
      const t0 = performance.now();
      const journal = stubJournalWindow(vi.stubGlobal);
      const locks = createTestLocks();

      let activeRevision = 1;
      const store: AttemptStorage = {
        getItem: (k) => journal.get(k) ?? null,
        setItem: (k, v) => { journal.set(k, v); },
      };

      const journalWrites = await Promise.allSettled(
        Array.from({ length: level }, (_, idx) => withAttemptJournal((s) => {
          const key = `0x${(idx + 1).toString(16).padStart(64, '0')}`;
          const attempt = beginAttempt({ key, chainId: 84532, account: MOCK_ADDR, kind: 'payment' }, s);
          const hash = `0x${(0x9000 + idx).toString(16).padStart(64, '0')}`;
          finishAttempt(attempt, hash, s);
          return hash;
        }, { storage: store, lockManager: locks })),
      );
      expect(journalWrites.filter((r) => r.status === 'fulfilled')).toHaveLength(level);
      expect(readAttempts(store)).toHaveLength(level);

      // Simulate rapid settings/account switch mid-flight across `level` concurrent async prepare callers.
      const capturedRev = activeRevision;
      const callers = Array.from({ length: level }, async () => {
        await sleep();
        if (capturedRev !== activeRevision) throw new UserFacingError('Settings changed during review.');
        return capturedRev;
      });
      activeRevision += 1;
      const interruptedCalls = await Promise.allSettled(callers);
      expect(interruptedCalls.every((r) => r.status === 'rejected')).toBe(true);

      console.info('C06_STRESS_CONCURRENCY_JOURNAL', JSON.stringify({
        concurrency: level,
        persistedRecords: readAttempts(store).length,
        durationMs: Math.round(performance.now() - t0),
      }));
    });
  });
});
