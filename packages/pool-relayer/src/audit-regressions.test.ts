import { describe, expect, it, vi } from 'vitest';
import { GuardedBreaker, LossBudget, TokenBucketLimiter } from '@ghostpay/relayer-guard';
import { RelayerError } from './errors.js';
import { PoolRelayerService } from './service.js';
import { config, fakeChain, goodRequest } from './harness.testutil.js';

const ctx = { clientKey: 'audit-k1', requestId: '11111111-2222-3333-4444-555555555555' };

const errCode = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof RelayerError ? `${String(e.status)}:${e.code}` : `RAW:${e instanceof Error ? e.name : typeof e}`;
  }
};

describe('pool-relayer audit regressions (AUD-P1-07, AUD-P2-06)', () => {
  it('AUD-P1-07a: relay passes validated:true to breaker.run and recovers after 5 neutral probes', async () => {
    let now = 10_000;
    const breaker = new GuardedBreaker(
      { windowSize: 4, minSamples: 2, failureRatio: 0.5, cooldownMs: 1000, probeTimeoutMs: 5000, maxNeutralProbes: 5 },
      () => now,
    );
    breaker.trip();
    now += 1001;
    for (let i = 0; i < 5; i++) {
      breaker.tryAcquire()?.settle('neutral');
    }
    expect(breaker.tryAcquire()).toBeNull();
    const chain = fakeChain();
    const svc = new PoolRelayerService({
      config: config(),
      chains: new Map([[31337, chain]]),
      verifyProof: () => Promise.resolve(true),
      breaker,
      limiter: new TokenBucketLimiter({ ratePerSecond: 1000, burst: 1000, maxKeys: 100 }),
      lossBudget: new LossBudget({ windowMs: 1e9, perKeyLimit: 10n ** 15n, globalLimit: 10n ** 16n, maxKeys: 10 }),
      receiptTimeoutMs: 10,
    });
    const res = await svc.relay(goodRequest(), ctx);
    expect(res.status).toBe('confirmed');
    expect(breaker.state).toBe('closed');
  });

  it('AUD-P1-07b: receipt_timeout settles worst-case gas in LossBudget so repeated timeouts exhaust budget', async () => {
    // 1x worst = gasLimit (120_000) * gasPrice (1_000) = 120_000_000n. Cap at 150_000_000n => 1 timeout fits, 2nd blocked.
    const loss = new LossBudget({ windowMs: 1e9, perKeyLimit: 150_000_000n, globalLimit: 1_000_000_000n, maxKeys: 10 });
    const chain = fakeChain();
    chain.state.receipt = 'timeout';
    const svc = new PoolRelayerService({
      config: config(),
      chains: new Map([[31337, chain]]),
      verifyProof: () => Promise.resolve(true),
      limiter: new TokenBucketLimiter({ ratePerSecond: 1000, burst: 1000, maxKeys: 100 }),
      lossBudget: loss,
      receiptTimeoutMs: 10,
    });
    expect(await svc.relay(goodRequest(), ctx)).toMatchObject({ status: 'pending' });
    expect(await errCode(svc.relay(goodRequest(), ctx))).toBe('429:loss_budget_exhausted');
    expect(chain.sent).toBe(1);
  });

  it('AUD-P1-07c: concurrent relays across two chains sharing LossBudget cannot overspend cap', async () => {
    const chainA = fakeChain(31337);
    const chainB = fakeChain(84532);
    // 1x worst = 120_000_000n each; cap allows only 1 in flight at a time.
    const loss = new LossBudget({ windowMs: 1e9, perKeyLimit: 150_000_000n, globalLimit: 1_000_000_000n, maxKeys: 10 });
    let releaseA!: () => void;
    const aWaiting = new Promise<void>((res) => {
      const origWait = chainA.waitForReceipt.bind(chainA);
      chainA.waitForReceipt = async (h, t) => {
        res();
        await new Promise<void>((done) => {
          releaseA = done;
        });
        return { ...(await origWait(h, t)), status: 'timeout' };
      };
    });
    const cfg = config({
      pools: [
        { chainId: 31337, pool: config().pools[0]!.pool, rate: { num: 1n, den: 1n } },
        { chainId: 84532, pool: config().pools[0]!.pool, rate: { num: 1n, den: 1n } },
      ],
    });
    const svc = new PoolRelayerService({
      config: cfg,
      chains: new Map([
        [31337, chainA],
        [84532, chainB],
      ]),
      verifyProof: () => Promise.resolve(true),
      limiter: new TokenBucketLimiter({ ratePerSecond: 1000, burst: 1000, maxKeys: 100 }),
      lossBudget: loss,
      receiptTimeoutMs: 10,
    });
    const p1 = svc.relay(goodRequest(), ctx);
    await aWaiting;
    const p2 = svc.relay({ ...goodRequest(), chainId: 84532 }, ctx);
    releaseA();
    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(r1.status).toBe('fulfilled');
    expect(r2.status).toBe('rejected');
    expect((r2 as PromiseRejectedResult).reason).toMatchObject({ status: 429, code: 'loss_budget_exhausted' });
    expect(chainA.sent + chainB.sent).toBe(1);
  });

  it('AUD-P2-06a: default breaker probeTimeoutMs outlasts configured receiptTimeoutMs', async () => {
    vi.useFakeTimers();
    try {
      const chain = fakeChain();
      const svc = new PoolRelayerService({
        config: config(),
        chains: new Map([[31337, chain]]),
        verifyProof: () => Promise.resolve(true),
        limiter: new TokenBucketLimiter({ ratePerSecond: 1000, burst: 1000, maxKeys: 100 }),
        receiptTimeoutMs: 120_000,
      });
      // Trip breaker via 5 send failures (minSamples=5)
      chain.state.send = 'fail';
      for (let i = 0; i < 5; i++) {
        await errCode(svc.relay(goodRequest(), ctx));
      }
      expect(svc.health().status).toBe('unhealthy');
      vi.advanceTimersByTime(31_000); // cooldown (30s) elapsed -> half_open ready
      chain.state.send = 'ok';
      chain.waitForReceipt = async () => {
        await new Promise((res) => setTimeout(res, 90_000));
        return { status: 'success', costWei: 1000n };
      };
      const pending = svc.relay(goodRequest(), ctx);
      await vi.advanceTimersByTimeAsync(90_000);
      await pending;
      expect(svc.health().status).toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('AUD-P2-06b: re-reads gasPrice and blockTimestamp inside lane to refuse stale queued requests', async () => {
    const chain = fakeChain();
    let releaseFirst!: () => void;
    let firstInWait!: () => void;
    let calls = 0;
    let firstWaiting = new Promise<void>((res) => {
      firstInWait = res;
    });
    let receiptGate = new Promise<void>((done) => {
      releaseFirst = done;
    });
    chain.waitForReceipt = async () => {
      calls += 1;
      if (calls === 1) {
        firstInWait();
        await receiptGate;
      }
      return { status: 'success', costWei: 50n };
    };
    const svc = new PoolRelayerService({
      config: config(),
      chains: new Map([[31337, chain]]),
      verifyProof: () => Promise.resolve(true),
      limiter: new TokenBucketLimiter({ ratePerSecond: 1000, burst: 1000, maxKeys: 100 }),
      lossBudget: new LossBudget({ windowMs: 1e9, perKeyLimit: 10n ** 15n, globalLimit: 10n ** 16n, maxKeys: 10 }),
    });
    const req1 = goodRequest();
    const p1 = svc.relay(req1, ctx);
    await firstWaiting;
    const req2 = goodRequest();
    const p2 = svc.relay(req2, ctx);
    chain.state.ts = req2.withdrawal.deadline;
    releaseFirst();
    await expect(p1).resolves.toMatchObject({ status: 'confirmed' });
    expect(await errCode(p2)).toBe('400:deadline_too_soon');
    expect(chain.sent).toBe(1);

    // Also cover stale gasPrice checks inside lane: gas_price_too_high (503) and fee_too_low (400)
    chain.state.ts = 1_000_000n;
    calls = 0;
    firstWaiting = new Promise<void>((res) => {
      firstInWait = res;
    });
    receiptGate = new Promise<void>((done) => {
      releaseFirst = done;
    });
    const p3 = svc.relay(goodRequest(), ctx);
    await firstWaiting;
    const p4 = svc.relay(goodRequest(), ctx);
    chain.state.gasPrice = config().maxGasPrice + 1n;
    releaseFirst();
    await expect(p3).resolves.toMatchObject({ status: 'confirmed' });
    expect(await errCode(p4)).toBe('503:gas_price_too_high');

    chain.state.gasPrice = 1_000n;
    calls = 0;
    firstWaiting = new Promise<void>((res) => {
      firstInWait = res;
    });
    receiptGate = new Promise<void>((done) => {
      releaseFirst = done;
    });
    const p5a = svc.relay(goodRequest(), ctx);
    await firstWaiting;
    const p5b = svc.relay(goodRequest(), ctx);
    chain.state.gasPrice = 5_000n; // below maxGasPrice, above quoted fee threshold
    releaseFirst();
    await expect(p5a).resolves.toMatchObject({ status: 'confirmed' });
    expect(await errCode(p5b)).toBe('400:fee_too_low');
    expect(chain.sent).toBe(3);
  });

  it('AUD-P2-06c: throwing verifyProof returns 400 invalid_proof instead of 500', async () => {
    const svc = new PoolRelayerService({
      config: config(),
      chains: new Map([[31337, fakeChain()]]),
      verifyProof: () => Promise.reject(new Error('corrupt vkey or witness')),
      limiter: new TokenBucketLimiter({ ratePerSecond: 1000, burst: 1000, maxKeys: 100 }),
    });
    expect(await errCode(svc.relay(goodRequest(), ctx))).toBe('400:invalid_proof');
  });
});
