import { afterEach, describe, expect, it } from 'vitest';
import { call, CHAIN_ID, testConfig, DEST, errCode, OWNER, prepare, startHarness, USDC, type Harness } from './harness.testutil.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
const used = (s: Harness): bigint =>
  BigInt(/relayer_daily_budget_used_wei\{[^}]*\} (\d+)/.exec(s.relayer.metrics.render())?.[1] ?? '-1');
const quoteBody = (amount = '100000000') => ({ chainId: CHAIN_ID, token: USDC, owner: OWNER, destination: DEST, amount });

describe('extra (OP Stack L1) fee in the service (R2-5)', () => {
  it('quote prices the extra fee: a larger L1 fee raises the fee and, past the cap, refuses amount_too_small', async () => {
    const s = await startHarness();
    h = s;
    const base = BigInt(((await call(s, 'POST', '/v1/quote', quoteBody('20000000'))).json as { fee: string }).fee);
    s.fake.extraFee = 5n * 10n ** 13n;
    s.clock.ms += 4_000; // past the quote cache TTL
    const raised = BigInt(((await call(s, 'POST', '/v1/quote', quoteBody('20000000'))).json as { fee: string }).fee);
    expect(raised).toBeGreaterThan(base);
    s.fake.extraFee = 10n ** 24n;
    s.clock.ms += 4_000;
    const huge = await call(s, 'POST', '/v1/quote', quoteBody('1000000'));
    expect(huge.status).toBe(422);
    expect(errCode(huge)).toBe('amount_too_small');
  });

  it('quote refuses with 503 rpc_unavailable when the extra fee cannot be read', async () => {
    const s = await startHarness();
    h = s;
    s.fake.extraFeeFails = true;
    const r = await call(s, 'POST', '/v1/quote', quoteBody());
    expect(r.status).toBe(503);
    expect(errCode(r)).toBe('rpc_unavailable');
  });

  it('refuses a sweep whose fee no longer covers gas plus the extra fee, and sends nothing', async () => {
    const s = await startHarness();
    h = s;
    const { body } = await prepare(s, { nonce: 5n });
    s.fake.extraFee = 10n ** 24n; // L1 fee spike after the quote
    const r = await call(s, 'POST', '/v1/sweep', body);
    expect(errCode(r)).toBe('fee_below_gas_cost');
    expect(s.fake.sent).toHaveLength(0);
  });

  it('refuses with 503 and signs nothing when the extra fee cannot be read at send time', async () => {
    const s = await startHarness();
    h = s;
    const { body } = await prepare(s, { nonce: 6n });
    s.fake.extraFeeFails = true;
    const r = await call(s, 'POST', '/v1/sweep', body);
    expect(r.status).toBe(503);
    expect(s.fake.sent).toHaveLength(0);
  });

  it('reserves gas plus the extra fee and settles the receipt extra fee on success', async () => {
    const s = await startHarness();
    h = s;
    s.fake.extraFee = 4_000_000_000n; // reserve for this transaction
    s.fake.receipt = { status: 'success', gasUsed: 100_000n, extraFeeWei: 1_000_000_000n };
    const { body } = await prepare(s, { nonce: 7n });
    expect((await call(s, 'POST', '/v1/sweep', body)).status).toBe(200);
    await settle();
    // gasUsed * price (1 gwei) + receipt extra fee; the rest of the reservation is returned.
    expect(used(s)).toBe(100_000n * 1_000_000_000n + 1_000_000_000n);
    expect(s.relayer.metrics.stats().integerCounters['relayer_gas_spent_wei_total']).toBe((100_000n * 1_000_000_000n + 1_000_000_000n).toString());
  });

  it('charges the extra fee to the loss counters on a mined revert', async () => {
    const s = await startHarness();
    h = s;
    s.fake.receipt = { status: 'reverted', gasUsed: 100_000n, extraFeeWei: 2_000_000_000n };
    const { body } = await prepare(s, { nonce: 8n });
    expect((await call(s, 'POST', '/v1/sweep', body)).status).toBe(200);
    await settle();
    expect(s.relayer.metrics.stats().integerCounters['relayer_loss_wei_total']).toBe((100_000n * 1_000_000_000n + 2_000_000_000n).toString());
  });

  it('keeps the whole reservation when the receipt should carry an extra fee but does not (null)', async () => {
    const s = await startHarness();
    h = s;
    s.fake.extraFee = 4_000_000_000n;
    s.fake.receipt = { status: 'success', gasUsed: 100_000n, extraFeeWei: null };
    const { body } = await prepare(s, { nonce: 9n });
    expect((await call(s, 'POST', '/v1/sweep', body)).status).toBe(200);
    await settle();
    expect(used(s)).toBe(150_000n * 1_000_000_000n + 4_000_000_000n); // gasLimit * price + extra reserve, nothing returned
  });

  it('charges the daily budget at actual cost when a receipt exceeds the reservation, and later sweeps feel it', async () => {
    const s = await startHarness({ config: { chains: [{ ...testConfig().chains[0]!, dailyBudgetWei: 10_200_000_000_000_000n }] } });
    h = s;
    s.fake.extraFee = 1_000_000_000n; // reserve
    s.fake.receipt = { status: 'success', gasUsed: 100_000n, extraFeeWei: 10n ** 16n }; // the L1 fee more than doubled
    const first = await prepare(s, { nonce: 60n });
    expect((await call(s, 'POST', '/v1/sweep', first.body)).status).toBe(200);
    await settle();
    const actual = 100_000n * 1_000_000_000n + 10n ** 16n;
    expect(used(s)).toBe(actual);
    // 1.01e16 used of 1.02e16: the next reservation (1.5e14 + reserve) no longer fits.
    const second = await prepare(s, { nonce: 61n });
    const refused = await call(s, 'POST', '/v1/sweep', second.body);
    expect(refused.status).toBe(503);
    expect(errCode(refused)).toBe('budget_exhausted');
  });

  it('books a receipt that overshoots the daily limit at its real cost, and refuses the next sweep', async () => {
    const s = await startHarness({ config: { chains: [{ ...testConfig().chains[0]!, dailyBudgetWei: 5_000_000_000_000_000n }] } });
    h = s;
    s.fake.extraFee = 1_000_000_000n;
    s.fake.receipt = { status: 'success', gasUsed: 100_000n, extraFeeWei: 10n ** 16n };
    expect((await call(s, 'POST', '/v1/sweep', (await prepare(s, { nonce: 62n })).body)).status).toBe(200);
    await settle();
    expect(used(s)).toBe(100_000n * 1_000_000_000n + 10n ** 16n); // above the 5e15 limit: neither clamped nor skipped
    const refused = await call(s, 'POST', '/v1/sweep', (await prepare(s, { nonce: 63n })).body);
    expect(refused.status).toBe(503);
    expect(errCode(refused)).toBe('budget_exhausted');
  });

  it('charges an excess that settles after UTC midnight to the new day', async () => {
    const s = await startHarness();
    h = s;
    let release: () => void = () => undefined;
    s.fake.receiptGate = new Promise<void>((r) => { release = r; });
    s.fake.receipt = { status: 'success', gasUsed: 100_000n, extraFeeWei: 10n ** 15n };
    expect((await call(s, 'POST', '/v1/sweep', (await prepare(s, { nonce: 64n })).body)).status).toBe(200);
    s.clock.ms = (Math.floor(s.clock.ms / 86_400_000) + 1) * 86_400_000 + 60_000; // 00:01 UTC the next day
    release();
    await settle();
    // The reservation belonged to the old day; the real cost above it (1.1e15 - 1.5e14) is charged to the new one.
    expect(used(s)).toBe(100_000n * 1_000_000_000n + 10n ** 15n - 150_000n * 1_000_000_000n);
  });
});
