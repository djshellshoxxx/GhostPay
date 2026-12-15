import fc from 'fast-check';
import { maxFee } from '@ghostpay/pool-sdk';
import { LossBudget, TokenBucketLimiter } from '@ghostpay/relayer-guard';
import { describe, expect, it } from 'vitest';
import { buildConfig } from './config.js';
import { RelayerError } from './errors.js';
import { FEE_TO, POOL, fakeChain, goodRequest } from './harness.testutil.js';
import { feeCap, minAcceptableFee, quoteFee } from './quote.js';
import { PoolRelayerService } from './service.js';
import { parseQuoteRequest, parseRelayRequest } from './validate.js';

describe('ZK16 deterministic relayer fuzz campaigns', () => {
  it('Property 1 [seed=2026120821]: parseQuoteRequest & parseRelayRequest fail closed with 400 RelayerError on arbitrary payloads', () => {
    fc.assert(
      fc.property(fc.anything(), (payload) => {
        for (const parser of [parseQuoteRequest, parseRelayRequest]) {
          try {
            parser(payload);
          } catch (e) {
            expect(e).toBeInstanceOf(RelayerError);
            expect((e as RelayerError).status).toBe(400);
          }
        }
      }),
      { seed: 2026120821, numRuns: 200 },
    );
  });

  it('Property 2 [seed=2026120822]: quoteFee, minAcceptableFee, feeCap rounding & monotonicity invariants hold', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 5_000_000n }),
        fc.bigInt({ min: 0n, max: 500n * 10n ** 9n }),
        fc.bigInt({ min: 1n, max: 100n * 10n ** 9n }),
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 0, max: 5000 }),
        fc.bigInt({ min: 1n, max: 1000n }),
        fc.bigInt({ min: 1n, max: 1000n }),
        fc.bigInt({ min: 1n, max: (1n << 128n) - 1n }),
        (gasEstimate, gasPrice, maxGasPrice, marginBps, slackBps, num, den, withdrawnValue) => {
          const cfg = buildConfig({
            pools: [{ chainId: 31337, pool: POOL, rate: { num, den } }],
            feeTo: FEE_TO,
            gasEstimate,
            maxGasPrice,
            marginBps,
            slackBps,
            maxFeeBps: 1000,
          });
          const entry = cfg.pools[0]!;
          const q = quoteFee(cfg, entry, gasPrice);
          const min = minAcceptableFee(cfg, q);
          const cap = feeCap(cfg, withdrawnValue);

          const clamped = gasPrice > maxGasPrice ? maxGasPrice : gasPrice;
          const exactFloor = (gasEstimate * clamped * BigInt(10_000 + marginBps) * num) / (10_000n * den);
          expect(q).toBeGreaterThanOrEqual(exactFloor);
          expect(quoteFee(cfg, entry, gasPrice + 1n)).toBeGreaterThanOrEqual(q);
          expect(min).toBeLessThanOrEqual(q);
          expect(cap).toBe(maxFee(withdrawnValue, 1000n));
        },
      ),
      { seed: 2026120822, numRuns: 200 },
    );
  });

  it('Property 3 [seed=2026120823]: concurrent LossBudget relays across random cost & outcome mixes never overspend budget', async () => {
    const receiptArb = fc.record({
      chainIdx: fc.constantFrom(0, 1),
      status: fc.constantFrom<'success' | 'reverted' | 'timeout'>('success', 'reverted', 'timeout'),
      costWei: fc.bigInt({ min: 0n, max: 120_000_000n }),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(receiptArb, { minLength: 2, maxLength: 8 }), async (ops) => {
        const c0 = fakeChain(31337);
        const c1 = fakeChain(11155111);
        const limit = 250_000_000n;
        const loss = new LossBudget({ windowMs: 1e9, perKeyLimit: limit, globalLimit: limit, maxKeys: 10 });
        const cfg = buildConfig({
          pools: [
            { chainId: 31337, pool: POOL, rate: { num: 1n, den: 1n } },
            { chainId: 11155111, pool: POOL, rate: { num: 1n, den: 1n } },
          ],
          feeTo: FEE_TO,
          gasEstimate: 100_000n,
        });
        const fee = minAcceptableFee(cfg, quoteFee(cfg, cfg.pools[0]!, 1_000n));
        let actualUnreimbursed = 0n;

        const q0 = ops.filter((o) => o.chainIdx === 0).map(({ status, costWei }) => ({ status, costWei }));
        const q1 = ops.filter((o) => o.chainIdx === 1).map(({ status, costWei }) => ({ status, costWei }));
        const attachQueue = (chain: ReturnType<typeof fakeChain>, queue: { status: 'success' | 'reverted' | 'timeout'; costWei: bigint }[]): void => {
          chain.waitForReceipt = () => {
            const rc = queue.shift();
            if (!rc) throw new Error('empty queued receipt');
            if (rc.status === 'reverted') actualUnreimbursed += rc.costWei;
            else if (rc.status === 'timeout') actualUnreimbursed += 120_000_000n;
            else if (rc.costWei > fee) actualUnreimbursed += rc.costWei - fee;
            return Promise.resolve(rc);
          };
        };
        attachQueue(c0, q0);
        attachQueue(c1, q1);

        const svc = new PoolRelayerService({
          config: cfg,
          chains: new Map([[31337, c0], [11155111, c1]]),
          verifyProof: () => Promise.resolve(true),
          limiter: new TokenBucketLimiter({ ratePerSecond: 1000, burst: 1000, maxKeys: 100 }),
          lossBudget: loss,
          receiptTimeoutMs: 10,
        });

        await Promise.all(
          ops.map(async (op, idx) => {
            const chainId = op.chainIdx === 0 ? 31337 : 11155111;
            try {
              await svc.relay({ ...goodRequest({ fee }), chainId }, { clientKey: 'fuzz-client', requestId: `req-${String(idx)}` });
            } catch (e) {
              if (e instanceof RelayerError && (e.code === 'mined_revert' || e.code === 'loss_budget_exhausted')) {
                return;
              }
              throw e;
            }
          }),
        );
        expect(actualUnreimbursed).toBeLessThanOrEqual(limit);
      }),
      { seed: 2026120823, numRuns: 40 },
    );
  });
});
