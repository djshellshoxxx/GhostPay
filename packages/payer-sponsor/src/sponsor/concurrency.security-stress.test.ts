import { describe, expect, it } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { buildDelegatePayIntent } from '../eip7702/intent.js';
import { parseManifest } from '../manifest.js';
import { CHAIN_ID, CTX, DEPLOY, GROSS, ROUTER, TOKEN, harness, nowSec, payArgs, type Harness } from './service.testutil.js';
import type { Eip7702SubmitRequest, QuoteRequest } from './types.js';

// Local fake chain only. Actual viem test-key authorization signatures exercise the PH-3 async gap.
const SEEDS = [0x535001, 0x535002, 0x535003] as const;
const request: QuoteRequest = { mode: 'permit-relay', chainId: CHAIN_ID, token: TOKEN, gross: GROSS };
function barrier(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  return { promise: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
}

async function signedRequest(h: Harness, nonce: bigint) {
  const payer = privateKeyToAccount(`0x${'11'.repeat(32)}`);
  const q = await h.svc.quote(CTX, { ...request, mode: 'eip7702-sponsored' });
  const built = buildDelegatePayIntent({ chainId: CHAIN_ID, manifest: parseManifest({ deployments: [{ chainId: CHAIN_ID, delegate: DEPLOY.delegate }] }),
    delegate: DEPLOY.delegate, payer: payer.address, payerAccountNonce: 0, router: ROUTER, pay: payArgs(),
    sponsorFee: q.sponsorFee, sponsorFeeTo: q.sponsorFeeTo, deadline: nowSec(h) + 600n, nonce });
  const auth = await payer.signAuthorization({ chainId: CHAIN_ID, address: DEPLOY.delegate, nonce: 0 });
  const req: Eip7702SubmitRequest = {
    quoteId: q.quoteId, chainId: CHAIN_ID, payer: payer.address, router: ROUTER, intent: built.intent, routerCalldata: built.routerCalldata,
    sig: await payer.signTypedData(built.typedData), authorization: { chainId: auth.chainId, address: auth.address, nonce: auth.nonce, r: auth.r, s: auth.s, yParity: auth.yParity ?? 0 },
  };
  return { payer, q, req };
}

describe('sponsor bounded concurrency stress', () => {
  it('sequential quota/expiry cycles stay isolated across four clients for twelve rounds', async () => {
    const h = harness({ maxQuotes: 8, maxQuotesPerBucket: 2 });
    const ids = new Set<string>();
    for (let round = 0; round < 12; round++) {
      for (let client = 0; client < 4; client++) {
        const ctx = { bucket: `client-${client}` };
        for (let n = 0; n < 2; n++) {
          const q = await h.svc.quote(ctx, request);
          expect(ids.has(q.quoteId)).toBe(false);
          ids.add(q.quoteId);
          expect(q.expiresAt).toBe(h.clock.now + 60_000);
        }
        await expect(h.svc.quote(ctx, request)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      }
      h.clock.now += 60_001;
    }
    expect(ids.size).toBe(96);
    expect(h.chain.sent).toEqual([]);
  });

  it.each(SEEDS)('seed %i: a simultaneous quote burst cannot exceed per-client capacity', async (seed) => {
    const max = 1 + seed % 3;
    const gate = barrier();
    const h = harness({ maxQuotes: 20, maxQuotesPerBucket: max });
    h.chain.gasPrice = async () => { await gate.promise; return h.chain.gas; };
    const burst = Array.from({ length: max + 5 }, () => h.svc.quote(CTX, request));
    const settled = Promise.allSettled(burst);
    gate.release();
    const results = await settled;
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(max);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'RATE_LIMITED' });
    await expect(h.svc.quote({ bucket: 'independent-client' }, request)).resolves.toBeDefined();
    h.clock.now += 60_001;
    await expect(h.svc.quote(CTX, request)).resolves.toBeDefined();
    expect(h.chain.sent).toEqual([]);
  });

  it('a global quote cap survives a burst spread over eight independent clients', async () => {
    const gate = barrier();
    const h = harness({ maxQuotes: 3, maxQuotesPerBucket: 2 });
    h.chain.gasPrice = async () => { await gate.promise; return h.chain.gas; };
    const settled = Promise.allSettled(Array.from({ length: 8 }, (_, i) => h.svc.quote({ bucket: `client-${i}` }, request)));
    gate.release();
    const results = await settled;
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(5);
    expect(h.chain.sent).toEqual([]);
  });

  it.each(SEEDS)('seed %i: one PH-3 quote can produce at most one simulation/send across concurrent retries', async (seed) => {
    const h = harness();
    const { payer, q, req } = await signedRequest(h, BigInt(seed));
    const results = await Promise.allSettled(Array.from({ length: 4 + seed % 5 }, () => h.svc.submitEip7702(CTX, req)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'QUOTE_UNKNOWN' });
    expect(h.chain.simulated).toHaveLength(1);
    expect(h.chain.sent).toHaveLength(1);
    await expect(h.svc.submitEip7702(CTX, req)).rejects.toMatchObject({ code: 'QUOTE_UNKNOWN' });
    for (const log of h.logs) {
      expect(Object.keys(JSON.parse(log) as object).sort()).toEqual(expect.arrayContaining(['chainId', 'latencyBucket', 'mode', 'outcome']));
      expect(log).not.toContain(payer.address);
      expect(log).not.toContain(req.sig);
      expect(log).not.toContain(q.quoteId);
    }
  });

  it('refuses a quote that expires during the asynchronous PH-3 signature recovery, before simulation or send', async () => {
    const h = harness();
    const { q, req } = await signedRequest(h, 99n);
    const pending = h.svc.submitEip7702(CTX, req);
    h.clock.now = q.expiresAt;
    await expect(pending).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(h.chain.simulated).toEqual([]);
    expect(h.chain.sent).toEqual([]);
    // Expiration must not consume a circuit-breaker permit or poison the next independent request.
    const next = await signedRequest(h, 100n);
    await expect(h.svc.submitEip7702(CTX, next.req)).resolves.toBeDefined();
  });
});
