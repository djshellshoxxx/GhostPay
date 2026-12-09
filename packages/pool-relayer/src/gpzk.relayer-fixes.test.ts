import { LossBudget, TokenBucketLimiter } from '@ghostpay/relayer-guard';
import { getAddress, type Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { buildConfig, type PoolEntry, type RelayerConfig } from './config.js';
import { RelayerError } from './errors.js';
import { FEE_TO, POOL, config, fakeChain, goodRequest, type FakeChain } from './harness.testutil.js';
import { quoteFee } from './quote.js';
import { PoolRelayerService, defaultLossBudget } from './service.js';

// Regression tests for the pool-relayer audit findings relayer-1..4 and finance-3 (red first, then fixed).

const ctx = { clientKey: 'k1', requestId: 'gpzk-relayer-fixes' };
const ok = (): Promise<boolean> => Promise.resolve(true);
const roomy = (): TokenBucketLimiter => new TokenBucketLimiter({ ratePerSecond: 1000, burst: 1000, maxKeys: 100 });
const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const addr = (n: number): Address => getAddress(`0x6${n.toString(16).padStart(39, '0')}`);

function make(o: { cfg?: RelayerConfig; chains?: FakeChain[]; loss?: LossBudget } = {}) {
  const chains = o.chains ?? [fakeChain()];
  const svc = new PoolRelayerService({
    config: o.cfg ?? config(),
    chains: new Map(chains.map((c) => [c.chainId, c])),
    verifyProof: ok,
    limiter: roomy(),
    ...(o.loss ? { lossBudget: o.loss } : {}),
    receiptTimeoutMs: 10,
  });
  return { svc, chain: chains[0] as FakeChain };
}

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof RelayerError ? `${String(e.status)}:${e.code}` : `other:${String(e)}`;
  }
};

describe('relayer-1: loss budget keyed by note, recipient and network group', () => {
  it('a reverting request replayed from many client keys is sent once; an unrelated client still relays', async () => {
    const loss = new LossBudget({ windowMs: 1e9, perKeyLimit: 120_000_000n, globalLimit: 600_000_000n, maxKeys: 100 });
    const r = make({ loss });
    r.chain.state.receipt = 'reverted';
    r.chain.state.costWei = 120_000_000n;
    const got: string[] = [];
    for (let i = 0; i < 5; i++) got.push(await code(r.svc.relay(goodRequest(), { clientKey: `net${String(i)}` })));
    expect(got).toEqual(['502:mined_revert', '429:loss_budget_exhausted', '429:loss_budget_exhausted', '429:loss_budget_exhausted', '429:loss_budget_exhausted']);
    expect(r.chain.sent).toBe(1);
    // A second note paying the same (reverting) recipient is refused too.
    expect(await code(r.svc.relay(goodRequest({ sig: { 1: 98n } }), { clientKey: 'net9' }))).toBe('429:loss_budget_exhausted');
    r.chain.state.receipt = 'success';
    r.chain.state.costWei = 0n;
    expect(await code(r.svc.relay(goodRequest({ w: { recipient: addr(1) }, sig: { 1: 99n } }), { clientKey: 'honest' }))).toBe('ok');
    expect(r.chain.sent).toBe(2);
  });

  it('client buckets in one /24 share an abuse group', async () => {
    const loss = new LossBudget({ windowMs: 1e9, perKeyLimit: 120_000_000n, globalLimit: 10n ** 12n, maxKeys: 100 });
    const r = make({ loss });
    r.chain.state.receipt = 'reverted';
    r.chain.state.costWei = 120_000_000n;
    expect(await code(r.svc.relay(goodRequest(), { clientKey: '4:10.0.0.1/32' }))).toBe('502:mined_revert');
    r.chain.state.receipt = 'success';
    r.chain.state.costWei = 0n;
    expect(await code(r.svc.relay(goodRequest({ w: { recipient: addr(2) }, sig: { 1: 201n } }), { clientKey: '4:10.0.0.2/32' }))).toBe('429:loss_budget_exhausted');
    expect(await code(r.svc.relay(goodRequest({ w: { recipient: addr(3) }, sig: { 1: 202n } }), { clientKey: '4:10.0.1.2/32' }))).toBe('ok');
    expect(r.chain.sent).toBe(2);
  });

  it('the default loss budget keeps a quarter of the global limit for clean sources', () => {
    const lb = defaultLossBudget(config({ lossPerKeyWei: 1_000_000n, lossGlobalWei: 4_000_000n }), () => 0);
    lb.charge('x1', 1_000_000n);
    lb.charge('x2', 1_000_000n);
    lb.charge('x3', 900_000n);
    lb.charge('a', 10_000n);
    // 'a' already lost money this window: it may use only globalLimit - cleanReserve (3_000_000), 90_000 left.
    expect(lb.reserve('a', 100_000n)).toBeNull();
    expect(lb.reserve('fresh', 100_000n)).not.toBeNull();
  });
});

describe('relayer-2: quote only where the default loss budget admits the worst-case send', () => {
  it('every gas price the relayer quotes at is relayable by a clean client; above that it refuses at quote time', async () => {
    const cfg = buildConfig({ pools: [{ chainId: 31337, pool: POOL, rate: { num: 1n, den: 1n } }], feeTo: FEE_TO }); // all defaults
    const entry = cfg.pools[0] as PoolEntry;
    const chain = fakeChain();
    chain.state.gasLimit = (cfg.gasEstimate * BigInt(cfg.gasCapBps)) / 10_000n; // the largest send the gas cap admits
    const { svc } = make({ cfg, chains: [chain] }); // default LossBudget
    const table: [bigint, string, string][] = [];
    let i = 0;
    for (const gwei of [1n, 5n, 11n, 12n, 15n, 20n, 100n, 200n]) {
      const gp = gwei * 10n ** 9n;
      chain.state.gasPrice = gp;
      const q = await code(svc.quote({ chainId: 31337, pool: POOL, withdrawnValue: 10n ** 19n }, { clientKey: 'q' }));
      const req = goodRequest({ fee: quoteFee(cfg, entry, gp), sig: { 2: 10n ** 19n } });
      table.push([gwei, q, await code(svc.relay(req, { clientKey: `fresh${String(i++)}` }))]);
    }
    const refused = '503:gas_price_too_high';
    expect(table).toEqual([
      [1n, 'ok', 'ok'],
      [5n, 'ok', 'ok'],
      [11n, 'ok', 'ok'],
      [12n, refused, refused],
      [15n, refused, refused],
      [20n, refused, refused],
      [100n, refused, refused],
      [200n, refused, refused],
    ]);
    expect(chain.sent).toBe(3);
    expect(svc.info().pools[0]?.maxQuoteGasPrice).toBe((10n ** 16n / 900_000n).toString());
  });

  it('config refuses a per-key loss limit that cannot cover one worst-case withdraw', () => {
    const base = { pools: [{ chainId: 31337, pool: POOL, rate: { num: 1n, den: 1n } }], feeTo: FEE_TO };
    expect(() => buildConfig({ ...base, lossPerKeyWei: 0n })).toThrow(/lossPerKeyWei must be positive/);
    expect(() => buildConfig({ ...base, lossPerKeyWei: 899_999n })).toThrow(/cannot cover one worst-case withdraw/);
    expect(() => buildConfig({ ...base, lossPerKeyWei: 900_000n })).not.toThrow();
    expect(() => buildConfig({ ...base, lossGlobalWei: 10n ** 16n - 1n })).toThrow(/lossGlobalWei/);
  });
});

describe('relayer-3: deadline margin re-checked in the send lane', () => {
  it('a request whose deadline margin lapsed while queued is refused before simulation, reservation and send', async () => {
    const r = make();
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const orig = r.chain.sendWithdraw.bind(r.chain);
    let first = true;
    r.chain.sendWithdraw = async (...a) => {
      if (first) {
        first = false;
        await gate;
      }
      return orig(...a);
    };
    const a = code(r.svc.relay(goodRequest(), { clientKey: 'a' }));
    await tick(20);
    const b = code(r.svc.relay(goodRequest({ w: { deadline: 1_000_060n }, sig: { 1: 77n } }), { clientKey: 'b' }));
    await tick(20);
    r.chain.state.ts = 1_000_059n;
    release();
    expect(await a).toBe('ok');
    expect(await b).toBe('400:deadline_too_soon');
    expect(r.chain.sent).toBe(1);
    expect(r.chain.simulated).toBe(1);
    expect(r.svc.health().status).toBe('ok');
  });
});

describe('relayer-4: OP-stack L1 data fee', () => {
  it('an OP-stack pool needs an L1 data-fee allowance; the quote and the loss reservation include it', async () => {
    const op = (o: Partial<PoolEntry>): PoolEntry => ({ chainId: 84532, pool: POOL, rate: { num: 1n, den: 1n }, ...o });
    const base = { feeTo: FEE_TO, gasEstimate: 100_000n };
    expect(() => buildConfig({ ...base, pools: [op({})] })).toThrow(/l1FeeWei/);
    expect(() => buildConfig({ ...base, pools: [op({ l1FeeWei: 0n })] })).toThrow(/l1FeeWei/);
    expect(() => buildConfig({ ...base, pools: [op({ chainId: 31337, l1FeeWei: -1n })] })).toThrow(/l1FeeWei/);
    const cfg = buildConfig({ ...base, pools: [op({ l1FeeWei: 5_000_000n })] });
    const chain = fakeChain(84532);
    // Worst case: 120_000 gas * 1000 wei + 5_000_000 L1 allowance = 125_000_000, one wei above this per-key limit.
    const loss = new LossBudget({ windowMs: 1e9, perKeyLimit: 124_999_999n, globalLimit: 10n ** 12n, maxKeys: 100 });
    const { svc } = make({ cfg, chains: [chain], loss });
    const q = await svc.quote({ chainId: 84532, pool: POOL, withdrawnValue: 10n ** 12n }, ctx);
    expect(q.relayerFee).toBe((((100_000n * 1_000n + 5_000_000n) * 12_000n) / 10_000n).toString());
    const req = { ...goodRequest({ fee: BigInt(q.relayerFee) }), chainId: 84532 };
    expect(await code(svc.relay(req, ctx))).toBe('429:loss_budget_exhausted');
    expect(chain.sent).toBe(0);
    const roomier = make({ cfg, chains: [fakeChain(84532)], loss: new LossBudget({ windowMs: 1e9, perKeyLimit: 125_000_000n, globalLimit: 10n ** 12n, maxKeys: 100 }) });
    expect(await code(roomier.svc.relay(req, ctx))).toBe('ok');
  });
});

describe('finance-3: /v1/info reproduces the quote (SP-REL-5)', () => {
  it('info carries every quote input, so a client recomputes the quoted fee exactly', async () => {
    const cfg = buildConfig({
      pools: [
        { chainId: 31337, pool: POOL, rate: { num: 3n, den: 7n } },
        { chainId: 84532, pool: POOL, rate: { num: 5n, den: 2n }, l1FeeWei: 777_777n },
      ],
      feeTo: FEE_TO,
      gasEstimate: 123_457n,
      marginBps: 1234,
      maxGasPrice: 5_000n,
    });
    const chains = [fakeChain(31337), fakeChain(84532)];
    const { svc } = make({ cfg, chains });
    // As served on the wire.
    const info = JSON.parse(JSON.stringify(svc.info())) as {
      gasEstimate: string;
      marginBps: number;
      maxGasPrice: string;
      pools: { chainId: number; rate: { num: string; den: string }; l1FeeWei: string; maxQuoteGasPrice: string }[];
    };
    for (const c of chains) {
      const p = info.pools.find((x) => x.chainId === c.chainId);
      expect(p).toBeDefined();
      for (const gp of [0n, 1n, 999n, 4_999n, 5_000n]) {
        c.state.gasPrice = gp;
        const q = await svc.quote({ chainId: c.chainId, pool: POOL, withdrawnValue: 10n ** 18n }, { clientKey: 'f3' });
        const cap = BigInt(info.maxGasPrice);
        const price = gp < cap ? gp : cap;
        const num = (BigInt(info.gasEstimate) * price + BigInt(p?.l1FeeWei ?? 'x')) * BigInt(10_000 + info.marginBps) * BigInt(p?.rate.num ?? 'x');
        const den = 10_000n * BigInt(p?.rate.den ?? 'x');
        expect([c.chainId, gp, q.relayerFee]).toEqual([c.chainId, gp, ((num + den - 1n) / den).toString()]);
      }
      expect(BigInt(p?.maxQuoteGasPrice ?? 'x')).toBe(5_000n);
    }
  });
});
