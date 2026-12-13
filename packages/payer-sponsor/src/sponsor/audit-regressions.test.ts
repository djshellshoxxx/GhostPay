import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { GuardedBreaker, LossBudget, TrustedProxies } from '@ghostpay/relayer-guard';
import { buildInitCode } from '../erc4337/account.js';
import { buildPayerCalls, buildUserOperation } from '../erc4337/userop.js';
import { buildRelayIntent, NO_PERMIT } from '../relay/intent.js';
import { createHttpHandler, startHttpServer } from './http.js';
import { CHAIN_ID, CTX, DEPLOY, GROSS, ROUTER, TOKEN, addr, harness, nowSec, payArgs, type Harness } from './service.testutil.js';
import type { RelaySubmitRequest, SponsorReceipt, SponsorUserOpRequest } from './types.js';

const payer = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const owner = privateKeyToAccount(`0x${'22'.repeat(32)}`);

async function makeRelay(h: Harness, nonce: bigint, ctx = CTX): Promise<RelaySubmitRequest> {
  const q = await h.svc.quote(ctx, { mode: 'permit-relay', chainId: CHAIN_ID, token: TOKEN, gross: GROSS });
  const b = buildRelayIntent({
    chainId: CHAIN_ID,
    relay: DEPLOY.relay,
    payer: payer.address,
    router: ROUTER,
    pay: payArgs(),
    sponsorFee: q.sponsorFee,
    sponsorFeeTo: q.sponsorFeeTo,
    deadline: nowSec(h) + 600n,
    nonce,
  });
  const sig = await payer.signTypedData(b.typedData);
  return { quoteId: q.quoteId, chainId: CHAIN_ID, router: ROUTER, intent: b.intent, routerCalldata: b.routerCalldata, sig, permit: NO_PERMIT };
}

describe('payer-sponsor audit regressions (AUD-P1-06, AUD-P2-04, AUD-P2-05)', () => {
  it('AUD-P1-06a: half-open breaker passes validated:true and recovers after 5 neutral probes', async () => {
    let now = 1_700_000_000_000;
    const breaker = new GuardedBreaker(
      { windowSize: 4, minSamples: 2, failureRatio: 0.5, cooldownMs: 1000, probeTimeoutMs: 5000, maxNeutralProbes: 5 },
      () => now,
    );
    const h2 = harness({ breaker, now: () => now });
    breaker.trip();
    now += 1001;
    // Consume all 5 neutral probes via unvalidated callers while half-open:
    for (let i = 0; i < 5; i++) {
      breaker.tryAcquire()?.settle('neutral');
    }
    expect(breaker.tryAcquire()).toBeNull();
    const req = await makeRelay(h2, 100n);
    const res = await h2.svc.submitRelay(CTX, req);
    expect(res.txHash).toMatch(/^0x/);
    expect(breaker.state).toBe('closed');
  });

  it('AUD-P1-06b: concurrent sends reserve worst-case gas atomically in LossBudget before broadcast', async () => {
    // 1x worst = (250_000 * 12 / 10) * 1 gwei = 3e14 wei. Cap at 4e14 so at most 1 send may be in flight/unreimbursed.
    let now = 1_700_000_000_000;
    const loss = new LossBudget({ windowMs: 60_000, perKeyLimit: 400_000n * 1_000_000_000n, globalLimit: 10n ** 18n, maxKeys: 100 }, () => now);
    const h = harness({ loss, now: () => now });
    let waitCalls = 0;
    let firstReceiptEntered!: () => void;
    const firstEntered = new Promise<void>((res) => {
      firstReceiptEntered = res;
    });
    let releaseFirstReceipt!: () => void;
    const receiptGate = new Promise<void>((res) => {
      releaseFirstReceipt = res;
    });
    h.chain.waitForReceipt = async (): Promise<SponsorReceipt> => {
      waitCalls += 1;
      if (waitCalls === 1) {
        firstReceiptEntered();
        await receiptGate;
      }
      throw new Error('timeout');
    };
    const req1 = await makeRelay(h, 1n);
    const req2 = await makeRelay(h, 2n);
    const p1 = h.svc.submitRelay(CTX, req1);
    await firstEntered;
    const p2 = h.svc.submitRelay(CTX, req2);
    releaseFirstReceipt();
    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(h.chain.sent).toHaveLength(1);
    expect(r1.status).toBe('rejected');
    expect((r1 as PromiseRejectedResult).reason).toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    expect(r2.status).toBe('rejected');
    expect((r2 as PromiseRejectedResult).reason).toMatchObject({ code: 'BUDGET_EXCEEDED' });
    now += 60_001;
  });

  it('AUD-P1-06c: confirmed, send-fail, and concurrent burst paths never leak reservations or exceed cap', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.boolean(), async (maxSends, feePaid) => {
        // worst per send = 3e14 wei; revert cost = 2e14 wei
        const worst = 300_000n * 1_000_000_000n;
        const cap = worst * BigInt(maxSends) + 1n;
        const loss = new LossBudget({ windowMs: 60_000, perKeyLimit: cap, globalLimit: cap * 2n, maxKeys: 100 });
        const h = harness({ loss });
        if (!feePaid) h.chain.receipt = { success: false, gasUsed: 300_000n, effectiveGasPrice: 1_000_000_000n };
        const burstSize = maxSends + 3;
        const reqs = await Promise.all(Array.from({ length: burstSize }, (_, i) => makeRelay(h, BigInt(i + 1))));
        let releaseReceipts!: () => void;
        const gate = new Promise<void>((res) => {
          releaseReceipts = res;
        });
        h.chain.waitForReceipt = async () => {
          await gate;
          return { ...h.chain.receipt, logs: h.chain.logs };
        };
        const pending = Promise.allSettled(reqs.map((r) => h.svc.submitRelay(CTX, r)));
        // Wait for queued simulations/sends to drain into receipt waits before releasing receipts
        await new Promise((res) => setTimeout(res, 25));
        releaseReceipts();
        const outcomes = await pending;
        expect(h.chain.sent.length).toBeLessThanOrEqual(maxSends);
        if (feePaid) {
          expect(outcomes.filter((x) => x.status === 'fulfilled').length).toBeLessThanOrEqual(maxSends);
          // Confirmed sends release reservations cleanly, so another round still works:
          const followUp = await makeRelay(h, 999n);
          const sentFollowUp = await h.svc.submitRelay(CTX, followUp);
          expect(sentFollowUp.txHash).toMatch(/^0x/);
        } else {
          expect(h.chain.sent.length).toBe(maxSends);
        }
      }),
      { seed: 0x505301, numRuns: 6 },
    );
  });

  it('AUD-P1-06d: send() throw releases LossBudget reservation cleanly', async () => {
    const loss = new LossBudget({ windowMs: 60_000, perKeyLimit: 350_000n * 1_000_000_000n, globalLimit: 10n ** 18n, maxKeys: 100 });
    const h = harness({ loss });
    h.chain.sendThrows = true;
    await expect(h.svc.submitRelay(CTX, await makeRelay(h, 1n))).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    h.chain.sendThrows = false;
    const sent = await h.svc.submitRelay(CTX, await makeRelay(h, 2n));
    expect(sent.txHash).toMatch(/^0x/);
  });

  it('AUD-P2-04: startHttpServer aborts oversized Content-Length and chunked streams with 413 and sets timeouts', async () => {
    const h = harness();
    let handlerCalls = 0;
    const baseHandler = createHttpHandler({ service: h.svc, trusted: new TrustedProxies([]), maxBodyBytes: 512 });
    const server = await startHttpServer(
      async (req) => {
        handlerCalls += 1;
        return baseHandler(req);
      },
      0,
      '127.0.0.1',
      512,
    );
    try {
      expect(server.requestTimeout).toBeGreaterThan(0);
      expect(server.headersTimeout).toBeGreaterThan(0);
      expect(server.keepAliveTimeout).toBeGreaterThan(0);
      const port = (server.address() as AddressInfo).port;
      const runRaw = (payload: string) =>
        new Promise<string>((resolve, reject) => {
          const sock = net.connect(port, '127.0.0.1');
          let buf = '';
          sock.setTimeout(2000, () => {
            sock.destroy();
            reject(new Error('server stalled waiting for oversized body EOF'));
          });
          sock.on('data', (d) => {
            buf += d.toString('utf8');
          });
          sock.on('end', () => resolve(buf));
          sock.on('close', () => {
            if (buf.length > 0) resolve(buf);
          });
          sock.on('error', () => {
            if (buf.length > 0) resolve(buf);
          });
          sock.write(payload);
        });
      // 1) Declared oversized Content-Length without sending full body
      const clRes = await runRaw('POST /v1/quote HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 500000\r\n\r\n{"x":1');
      expect(clRes).toContain('413');
      expect(clRes).toContain('BODY_TOO_LARGE');
      // 2) Chunked streaming body exceeding 512 bytes without final 0\r\n\r\n
      const chunk = 'a'.repeat(1024);
      const chunkRes = await runRaw(
        `POST /v1/quote HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${chunk.length.toString(16)}\r\n${chunk}\r\n`,
      );
      expect(chunkRes).toContain('413');
      expect(chunkRes).toContain('BODY_TOO_LARGE');
      expect(handlerCalls).toBe(0);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it('AUD-P2-05: checkUserOp maps short malformed routerCalldata to PAYLOAD_MISMATCH instead of UNAVAILABLE', async () => {
    const h = harness();
    const q = await h.svc.quote(CTX, { mode: 'erc4337-paymaster', chainId: CHAIN_ID, token: TOKEN, gross: GROSS });
    const sender = getAddress(addr(0xabc));
    h.chain.factoryAnswer = `0x${'00'.repeat(12)}${sender.slice(2).toLowerCase()}`;
    const shortCalldata: Hex = '0x12345678';
    const calls = buildPayerCalls({
      token: TOKEN,
      router: ROUTER.address,
      routerCalldata: shortCalldata,
      gross: GROSS,
      sponsorFee: q.sponsorFee,
      sponsorFeeTo: q.sponsorFeeTo,
    });
    const built = buildUserOperation({
      chainId: CHAIN_ID,
      entryPoint: DEPLOY.entryPoint,
      sender,
      initCode: buildInitCode(DEPLOY.accountFactory, owner.address, 9n),
      nonce: 0n,
      calls,
      gas: { verificationGasLimit: 1_500_000n, callGasLimit: 1_000_000n, preVerificationGas: 100_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n },
    });
    const req: SponsorUserOpRequest = {
      quoteId: q.quoteId,
      chainId: CHAIN_ID,
      router: ROUTER,
      routerCalldata: shortCalldata,
      owner: owner.address,
      saltNonce: 9n,
      sponsorFee: q.sponsorFee,
      userOp: built.userOp,
    };
    await expect(h.svc.sponsorUserOp(CTX, req)).rejects.toMatchObject({ code: 'PAYLOAD_MISMATCH' });
  });
});
