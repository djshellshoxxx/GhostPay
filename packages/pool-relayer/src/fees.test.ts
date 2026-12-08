import { MAX_VALUE, maxFee } from '@ghostpay/pool-sdk';
import { TokenBucketLimiter } from '@ghostpay/relayer-guard';
import { zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { buildConfig } from './config.js';
import { RelayerError } from './errors.js';
import { DEST, FEE_TO, POOL, RELAYER, config, fakeChain, goodRequest } from './harness.testutil.js';
import { feeCap, minAcceptableFee, quoteFee } from './quote.js';
import { PoolRelayerService } from './service.js';

const ctx = { clientKey: 'k1', requestId: 'zk10-fees-1' };

async function relayCode(svc: PoolRelayerService, req: ReturnType<typeof goodRequest>): Promise<string> {
  try {
    await svc.relay(req, ctx);
    return 'ok';
  } catch (e) {
    return e instanceof RelayerError ? `${String(e.status)}:${e.code}` : 'other';
  }
}

describe('ZK10 relayer fee rounding and enforcement', () => {
  it('ceil-rounds quoteFee and minAcceptableFee while floor-rounding feeCap', () => {
    const cfg = buildConfig({
      pools: [{ chainId: 31337, pool: POOL, rate: { num: 3n, den: 7n } }],
      feeTo: FEE_TO,
      gasEstimate: 100_000n,
      maxGasPrice: 500n,
      marginBps: 250,
      slackBps: 123,
      maxFeeBps: 500,
    });
    const entry = cfg.pools[0]!;
    // Non-divisible product triggers ceiling division
    const q = quoteFee(cfg, entry, 1n);
    const num = 100_000n * 1n * 10_250n * 3n;
    const den = 10_000n * 7n;
    expect(num % den).not.toBe(0n);
    expect(q).toBe((num + den - 1n) / den);
    // Clamps to maxGasPrice
    expect(quoteFee(cfg, entry, 10_000n)).toBe(quoteFee(cfg, entry, 500n));
    // Ceiling slack rounding
    expect(minAcceptableFee(cfg, 101n)).toBe((101n * BigInt(10_000 - 123) + 9_999n) / 10_000n);
    // Floor cap parity with pool-sdk maxFee
    for (const v of [0n, 1n, 19n, 20n, 9_999n, 10n ** 18n]) {
      expect(feeCap(cfg, v)).toBe(maxFee(v, 500n));
    }
  });

  it('rejects fee < minAcceptableFee, fee > feeCap, wrong feeTo, and wrong relayer', async () => {
    const cfg = config();
    const chain = fakeChain();
    const svc = new PoolRelayerService({
      config: cfg,
      chains: new Map([[31337, chain]]),
      verifyProof: () => Promise.resolve(true),
      limiter: new TokenBucketLimiter({ ratePerSecond: 1000, burst: 1000, maxKeys: 100 }),
      receiptTimeoutMs: 10,
    });

    const q = quoteFee(cfg, cfg.pools[0]!, chain.state.gasPrice);
    const min = minAcceptableFee(cfg, q);
    const withdrawn = 10n ** 10n;
    const cap = feeCap(cfg, withdrawn);

    // Exact bounds succeed
    expect(await relayCode(svc, goodRequest({ fee: min }))).toBe('ok');
    expect(await relayCode(svc, goodRequest({ fee: cap }))).toBe('ok');

    // Out-of-window fees and misdirected addresses fail closed
    expect(await relayCode(svc, goodRequest({ fee: min - 1n }))).toBe('400:fee_too_low');
    expect(await relayCode(svc, goodRequest({ fee: cap + 1n }))).toBe('400:fee_too_high');
    expect(await relayCode(svc, goodRequest({ w: { feeTo: DEST } }))).toBe('400:wrong_fee_to');
    expect(await relayCode(svc, goodRequest({ w: { relayer: DEST } }))).toBe('400:wrong_relayer');
    expect(await relayCode(svc, goodRequest({ w: { relayer: RELAYER, feeTo: FEE_TO } }))).toBe('ok');

    // F-03: gasPrice == 0n zero-fee relays accept feeTo = zeroAddress (SDK output)
    chain.state.gasPrice = 0n;
    expect(quoteFee(cfg, cfg.pools[0]!, 0n)).toBe(0n);
    expect(await relayCode(svc, goodRequest({ w: { relayerFee: 0n, feeTo: zeroAddress } }))).toBe('ok');
    expect(await relayCode(svc, goodRequest({ w: { relayerFee: 1n, feeTo: zeroAddress } }))).toBe('400:wrong_fee_to');

    // INFO-5: excessive tree depth or value > MAX_VALUE rejects before verify()
    expect(await relayCode(svc, goodRequest({ sig: { 2: MAX_VALUE + 1n } }))).toBe('400:bad_field');
    expect(await relayCode(svc, goodRequest({ sig: { 4: 33n } }))).toBe('400:bad_field');
  });
});
