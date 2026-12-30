import { ChainAdapterError, type Address, type Hex } from '@ghostpay/chain-adapters';
import { describe, expect, it } from 'vitest';
import { mockRpc } from '../test/mockRpc';
import { UserFacingError } from './errors';
import {
  FUNDS_ERROR_KEYS, assessFunds, assertFundsSufficient, fundsNoteStatus, fundsShortfallError, intrinsicGas, readFunds,
  type FundsPlan, type FundsReading,
} from './payFunds';
import type { TransactionOutcome } from './transactionOutcome';

const ACCOUNT = '0x00000000000000000000000000000000000000a1' as Address;
const TOKEN = '0x00000000000000000000000000000000000000b2' as Address;
const ROUTER = '0x00000000000000000000000000000000000000c3' as Address;
const NATIVE = { symbol: 'ETH', decimals: 18 } as const;
const word = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const qty = (n: bigint): Hex => `0x${n.toString(16)}`;
const gwei = 10n ** 9n;

const nativePlan = (amount: bigint, data: Hex = '0x'): FundsPlan => ({
  account: ACCOUNT, chainId: 11155111, native: NATIVE, txs: [{ to: ROUTER, data, value: amount }],
});
const tokenPlan = (amount: bigint, txs: FundsPlan['txs'] = [{ to: ROUTER, data: '0x', value: 0n }]): FundsPlan => ({
  account: ACCOUNT, chainId: 11155111, native: NATIVE,
  token: { address: TOKEN, symbol: 'USDC', decimals: 6, amount }, txs,
});
const reading = (patch: Partial<FundsReading>): FundsReading => ({ nativeBalance: 0n, fees: [0n], feePriceKnown: true, l1FeeKnown: true, ...patch });

describe('intrinsicGas (EIP-2028 lower bound)', () => {
  it('charges 21000 plus 4 per zero byte and 16 per non-zero byte', () => {
    expect(intrinsicGas('0x')).toBe(21_000n);
    expect(intrinsicGas('0x00')).toBe(21_004n);
    expect(intrinsicGas('0x01')).toBe(21_016n);
    expect(intrinsicGas('0x0001ff00')).toBe(21_000n + 4n + 16n + 16n + 4n);
    expect(intrinsicGas('0xABcd')).toBe(21_032n);
  });
  it('refuses malformed calldata instead of guessing', () => {
    for (const bad of ['', '0x0', '0xzz', 'abcd', '0x123'] as const) expect(() => intrinsicGas(bad as Hex)).toThrow(RangeError);
  });
});

describe('assessFunds (exact bigint arithmetic)', () => {
  const fee = 21_000n * gwei;
  it('accepts a native payment whose balance covers amount plus fee exactly', () => {
    expect(assessFunds(nativePlan(10n ** 18n), reading({ nativeBalance: 10n ** 18n + fee, fees: [fee] }))).toBeUndefined();
  });
  it('reports one wei short of amount plus fee as an estimated shortfall', () => {
    expect(assessFunds(nativePlan(10n ** 18n), reading({ nativeBalance: 10n ** 18n + fee - 1n, fees: [fee] })))
      .toEqual({ kind: 'estimated', have: 10n ** 18n + fee - 1n, amount: 10n ** 18n, fee, short: 1n });
  });
  it('reports a native balance below the amount itself as an amount shortfall', () => {
    expect(assessFunds(nativePlan(10n ** 18n), reading({ nativeBalance: 10n ** 18n - 1n, fees: [fee] })))
      .toEqual({ kind: 'native', have: 10n ** 18n - 1n, need: 10n ** 18n, short: 1n + fee });
  });
  it('checks the token amount before gas for an ERC-20 payment', () => {
    expect(assessFunds(tokenPlan(5_000_000n), reading({ nativeBalance: 0n, tokenBalance: 4_999_999n, fees: [fee] })))
      .toEqual({ kind: 'token', have: 4_999_999n, need: 5_000_000n, short: 1n });
    expect(assessFunds(tokenPlan(5_000_000n), reading({ nativeBalance: fee, tokenBalance: 5_000_000n, fees: [fee] }))).toBeUndefined();
  });
  it('sums approval and payment fees and any gas buffer for an ERC-20 payment', () => {
    const plan = tokenPlan(1n, [{ to: TOKEN, data: '0x', value: 0n }, { to: ROUTER, data: '0x', value: 7n }]);
    expect(assessFunds(plan, reading({ nativeBalance: 2n * fee + 7n, tokenBalance: 1n, fees: [fee, fee] }))).toBeUndefined();
    expect(assessFunds(plan, reading({ nativeBalance: 2n * fee + 6n, tokenBalance: 1n, fees: [fee, fee] })))
      .toEqual({ kind: 'gas', have: 2n * fee + 6n, need: 2n * fee + 7n, short: 1n, buffer: 7n });
  });
  it('reports a gas-only step without a token (a revocation) as a gas shortfall', () => {
    const plan: FundsPlan = { ...nativePlan(0n), txs: [{ to: TOKEN, data: '0x', value: 0n }] };
    expect(assessFunds(plan, reading({ nativeBalance: fee - 1n, fees: [fee] }))).toEqual({ kind: 'gas', have: fee - 1n, need: fee, short: 1n, buffer: 0n });
  });
  it('treats a zero-fee reading (no fee price) as a check of the amounts only', () => {
    expect(assessFunds(nativePlan(5n), reading({ nativeBalance: 5n, fees: [0n], feePriceKnown: false }))).toBeUndefined();
  });
  it('rejects readings that do not line up with the plan', () => {
    expect(() => assessFunds(nativePlan(1n), reading({ nativeBalance: 1n, fees: [] }))).toThrow(RangeError);
    expect(() => assessFunds(tokenPlan(1n), reading({ nativeBalance: 1n, fees: [0n] }))).toThrow(RangeError);
    expect(() => assessFunds(nativePlan(1n), reading({ nativeBalance: -1n }))).toThrow(RangeError);
  });
  it('property: refuses exactly when the balance is below the total requirement', () => {
    // Deterministic pseudo-random sweep over the boundary (no Math.random, reproducible).
    let seed = 0x2545f491n;
    const next = (bits: bigint): bigint => { seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); return seed >> (64n - bits); };
    for (let i = 0; i < 500; i++) {
      const amount = next(60n);
      const fees = [next(40n), next(40n)];
      const need = amount + fees[0]! + fees[1]!;
      const delta = next(3n) - 4n; // -4 .. +3 around the boundary
      const have = need + delta < 0n ? 0n : need + delta;
      const plan: FundsPlan = { ...nativePlan(amount), txs: [{ to: TOKEN, data: '0x', value: 0n }, { to: ROUTER, data: '0x', value: amount }] };
      const result = assessFunds(plan, reading({ nativeBalance: have, fees }));
      expect(result === undefined).toBe(have >= need);
      if (result !== undefined) expect(result.short).toBe(need - have);
    }
  });
});

describe('fundsShortfallError (localized, amounts only)', () => {
  const descriptor = (e: UserFacingError) => e.translation;
  it('names token, native, estimated and gas shortfalls with formatted amounts and no address', () => {
    const token = fundsShortfallError({ kind: 'token', have: 1_500_000n, need: 5_000_000n, short: 3_500_000n }, tokenPlan(5_000_000n));
    expect(descriptor(token)).toEqual({ key: FUNDS_ERROR_KEYS.token, values: { have: '1.5', need: '5', short: '3.5', symbol: 'USDC' } });
    const native = fundsShortfallError({ kind: 'native', have: 10n ** 17n, need: 10n ** 18n, short: 9n * 10n ** 17n }, nativePlan(10n ** 18n));
    expect(descriptor(native)).toEqual({ key: FUNDS_ERROR_KEYS.native, values: { have: '0.1', need: '1', short: '0.9', symbol: 'ETH' } });
    const estimated = fundsShortfallError({ kind: 'estimated', have: 10n ** 18n, amount: 10n ** 18n, fee: 21_000n * gwei, short: 21_000n * gwei }, nativePlan(10n ** 18n));
    expect(descriptor(estimated)).toEqual({ key: FUNDS_ERROR_KEYS.estimated, values: { have: '1', amount: '1', fee: '0.000021', short: '0.000021', symbol: 'ETH' } });
    const gas = fundsShortfallError({ kind: 'gas', have: 0n, need: 42_000n * gwei, short: 42_000n * gwei, buffer: 0n }, tokenPlan(1n));
    expect(descriptor(gas)).toEqual({ key: FUNDS_ERROR_KEYS.gas, values: { have: '0', need: '0.000042', short: '0.000042', symbol: 'ETH' } });
    const buffered = fundsShortfallError({ kind: 'gas', have: 0n, need: 2n, short: 2n, buffer: 1n }, tokenPlan(1n));
    expect(descriptor(buffered)?.key).toBe(FUNDS_ERROR_KEYS.gasWithBuffer);
    for (const e of [token, native, estimated, gas, buffered]) expect(e.message).not.toMatch(/0x[0-9a-f]{6,}/i);
  });
});

/** An RPC answering the reads a funds check makes. */
function fundsRpc(answers: { balance?: unknown; token?: unknown; gasPrice?: unknown; estimate?: unknown; code?: unknown; chainId?: number } = {}) {
  return mockRpc(answers.chainId ?? 11155111, (method, params) => {
    switch (method) {
      // A plain account (no code) unless a test says otherwise: a fee-only shortfall is then proof.
      case 'eth_getCode': { const code = 'code' in answers ? answers.code : '0x'; if (code instanceof Error) throw code; return code; }
      case 'eth_getBalance': if (answers.balance instanceof Error) throw answers.balance; return answers.balance;
      case 'eth_call': {
        const call = params[0] as { to: string };
        if (call.to.toLowerCase() === TOKEN) { if (answers.token instanceof Error) throw answers.token; return answers.token; }
        throw new Error(`unexpected call to ${call.to}`);
      }
      case 'eth_gasPrice': if (answers.gasPrice instanceof Error) throw answers.gasPrice; return answers.gasPrice;
      case 'eth_estimateGas': if (answers.estimate instanceof Error) throw answers.estimate; return answers.estimate;
      default: throw new Error(`unexpected ${method}`);
    }
  });
}
const direct = <T,>(read: () => Promise<T>): Promise<T> => read();

describe('readFunds (strict, read-only RPC answers)', () => {
  it('reads native balance, gas price and estimated gas', async () => {
    const rpc = fundsRpc({ balance: qty(5n * 10n ** 18n), gasPrice: qty(2n * gwei), estimate: qty(50_000n) });
    expect(await readFunds(rpc, nativePlan(1n), direct)).toEqual({
      nativeBalance: 5n * 10n ** 18n, fees: [100_000n * gwei], feePriceKnown: true, l1FeeKnown: true, gasEstimated: true,
    });
    expect(rpc.calls.map((c) => c.method)).toEqual(['eth_getBalance', 'eth_gasPrice', 'eth_estimateGas']);
    expect(rpc.calls.every((c) => !/^eth_send|sign/i.test(c.method))).toBe(true);
  });
  it('falls back to the calldata lower bound when the node cannot estimate gas', async () => {
    const rpc = fundsRpc({ balance: qty(1n), gasPrice: qty(gwei), estimate: new ChainAdapterError('RPC_FAILURE', 'reverted', { reverted: true }) });
    expect((await readFunds(rpc, nativePlan(1n, '0x01'), direct))?.fees).toEqual([21_016n * gwei]);
  });
  it('never trusts an estimate below the intrinsic gas of the calldata', async () => {
    const rpc = fundsRpc({ balance: qty(1n), gasPrice: qty(gwei), estimate: qty(1n) });
    expect((await readFunds(rpc, nativePlan(1n), direct))?.fees).toEqual([21_000n * gwei]);
  });
  it('reads the token balance with balanceOf for an ERC-20 plan', async () => {
    const rpc = fundsRpc({ balance: qty(0n), token: word(7n), gasPrice: qty(1n), estimate: qty(21_000n) });
    expect((await readFunds(rpc, tokenPlan(7n), direct))?.tokenBalance).toBe(7n);
  });
  it('returns undefined (unverified) for a malformed or missing balance', async () => {
    for (const balance of ['0x', null, undefined, '0x01', 7, `0x${'f'.repeat(65)}`, new Error('down'), new ChainAdapterError('RPC_FAILURE', 'x')]) {
      expect(await readFunds(fundsRpc({ balance, gasPrice: qty(1n), estimate: qty(21_000n) }), nativePlan(1n), direct)).toBeUndefined();
    }
    for (const token of ['0x', '0x01', null, word(1n) + '00']) {
      const r = await readFunds(fundsRpc({ balance: qty(1n), token, gasPrice: qty(1n), estimate: qty(21_000n) }), tokenPlan(1n), direct);
      expect(r).toBeDefined();
      expect(r?.tokenBalance).toBeUndefined();
    }
  });
  it('marks fees unknown and floors them at zero when the gas price is unreadable', async () => {
    const r = await readFunds(fundsRpc({ balance: qty(1n), gasPrice: '0x', estimate: qty(21_000n) }), nativePlan(1n), direct);
    // No price, so no estimate is asked for: gasEstimated stays true (nothing failed to answer); feePriceKnown carries the gap.
    expect(r).toEqual({ nativeBalance: 1n, fees: [0n], feePriceKnown: false, l1FeeKnown: true, gasEstimated: true });
  });
  it('propagates aborts and application refusals instead of hiding them as unverified', async () => {
    const abort = new ChainAdapterError('ABORTED', 'stopped');
    await expect(readFunds(fundsRpc({ balance: abort }), nativePlan(1n), direct)).rejects.toBe(abort);
    const stale = new UserFacingError({ key: 'pay.error.reviewChanged' });
    await expect(readFunds(fundsRpc({ balance: stale }), nativePlan(1n), direct)).rejects.toBe(stale);
    const dom = new DOMException('aborted', 'AbortError');
    await expect(readFunds(fundsRpc({ balance: dom }), nativePlan(1n), direct)).rejects.toBe(dom);
  });
  it('runs every read through the caller chain guard', async () => {
    let guarded = 0;
    const onChain = async <T,>(read: () => Promise<T>): Promise<T> => { guarded++; return read(); };
    await readFunds(fundsRpc({ balance: qty(1n), gasPrice: qty(1n), estimate: qty(21_000n) }), nativePlan(1n), onChain);
    expect(guarded).toBe(1);
  });
});

describe('assertFundsSufficient', () => {
  it('throws a localized refusal on a proven shortfall', async () => {
    const rpc = fundsRpc({ balance: qty(0n), gasPrice: qty(gwei), estimate: qty(21_000n) });
    await expect(assertFundsSufficient(rpc, nativePlan(1n), direct)).rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.native } });
  });
  it('still refuses a proven gas shortfall when the token balance is unreadable', async () => {
    const rpc = fundsRpc({ balance: qty(0n), token: '0x', gasPrice: qty(gwei), estimate: qty(21_000n) });
    await expect(assertFundsSufficient(rpc, tokenPlan(1n), direct)).rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gas } });
    const funded = fundsRpc({ balance: qty(10n ** 18n), token: '0x', gasPrice: qty(gwei), estimate: qty(21_000n) });
    expect(await assertFundsSufficient(funded, tokenPlan(1n), direct)).toBe('unavailable');
  });
  it('returns checked, fees-unverified or unavailable without throwing', async () => {
    expect(await assertFundsSufficient(fundsRpc({ balance: qty(10n ** 18n), gasPrice: qty(1n), estimate: qty(21_000n) }), nativePlan(1n), direct)).toBe('checked');
    expect(await assertFundsSufficient(fundsRpc({ balance: qty(10n ** 18n), gasPrice: null, estimate: qty(21_000n) }), nativePlan(1n), direct)).toBe('fees-unverified');
    expect(await assertFundsSufficient(fundsRpc({ balance: '0x' }), nativePlan(1n), direct)).toBe('unavailable');
    expect(await assertFundsSufficient(undefined, nativePlan(1n), direct)).toBe('unavailable');
  });
});

describe('fee-only shortfalls and accounts with code (N3)', () => {
  const SMART_CODE = '0xef0100' + '00'.repeat(20); // an EIP-7702 delegation designator, or any deployed code
  // Covers the 1 wei amount but not the 21000 x 1 gwei fee: an 'estimated' (fee-only) shortfall.
  const feeShort = (code: unknown) => fundsRpc({ balance: qty(1n), gasPrice: qty(gwei), estimate: qty(21_000n), code });

  it('refuses a fee-only shortfall for a plain account, after asking eth_getCode at latest', async () => {
    const rpc = feeShort('0x');
    await expect(assertFundsSufficient(rpc, nativePlan(1n), direct)).rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.estimated } });
    expect(rpc.calls.filter((c) => c.method === 'eth_getCode').map((c) => c.params)).toEqual([[ACCOUNT, 'latest']]);
  });
  it('reports the fees as unproven, not a refusal, for an account with code (a paymaster may pay)', async () => {
    expect(await assertFundsSufficient(feeShort(SMART_CODE), nativePlan(1n), direct)).toBe('fees-unproven');
    // ERC-20 checkout, token covered, no native coin for gas: a fee-only 'gas' shortfall.
    const gas = fundsRpc({ balance: qty(0n), token: word(5n), gasPrice: qty(gwei), estimate: qty(21_000n), code: SMART_CODE });
    expect(await assertFundsSufficient(gas, tokenPlan(5n), direct)).toBe('fees-unproven');
  });
  it('still refuses a token or value shortfall for an account with code', async () => {
    const token = fundsRpc({ balance: qty(10n ** 18n), token: word(4n), gasPrice: qty(gwei), estimate: qty(21_000n), code: SMART_CODE });
    await expect(assertFundsSufficient(token, tokenPlan(5n), direct)).rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.token } });
    const value = fundsRpc({ balance: qty(0n), gasPrice: qty(gwei), estimate: qty(21_000n), code: SMART_CODE });
    await expect(assertFundsSufficient(value, nativePlan(1n), direct)).rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.native } });
    // A gas buffer the balance does not cover is value, not fee: refused whatever the account's code.
    const buffer = fundsRpc({ balance: qty(6n), token: word(1n), gasPrice: qty(gwei), estimate: qty(21_000n), code: SMART_CODE });
    await expect(assertFundsSufficient(buffer, tokenPlan(1n, [{ to: ROUTER, data: '0x', value: 7n }]), direct))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.gasWithBuffer } });
  });
  it('does not refuse a fee-only shortfall when the code is unreadable or malformed', async () => {
    for (const code of [new Error('down'), new ChainAdapterError('RPC_FAILURE', 'x'), null, undefined, 7, '', '0x0', '0xzz', 'abcd']) {
      expect(await assertFundsSufficient(feeShort(code), nativePlan(1n), direct)).toBe('fees-unproven');
    }
  });
});

describe('balances decide before fees are read (N1)', () => {
  const FEE_METHODS = ['eth_gasPrice', 'eth_estimateGas'];
  it('reads no fee when the token balance is short', async () => {
    const rpc = fundsRpc({ balance: qty(10n ** 18n), token: word(4n), gasPrice: qty(gwei), estimate: qty(21_000n) });
    expect(await readFunds(rpc, tokenPlan(5n), direct)).toEqual({ nativeBalance: 10n ** 18n, tokenBalance: 4n, fees: [0n], feePriceKnown: false, l1FeeKnown: false });
    expect(rpc.calls.map((c) => c.method)).toEqual(['eth_getBalance', 'eth_call']);
    expect(rpc.calls.some((c) => FEE_METHODS.includes(c.method))).toBe(false);
  });
  it('reads no fee when the native balance is below the values, and reports the amount short without a fee', async () => {
    const rpc = fundsRpc({ balance: qty(3n), gasPrice: qty(gwei), estimate: qty(21_000n) });
    await expect(assertFundsSufficient(rpc, nativePlan(10n), direct))
      .rejects.toMatchObject({ translation: { key: FUNDS_ERROR_KEYS.native, values: { have: '0.000000000000000003', need: '0.00000000000000001', short: '0.000000000000000007' } } });
    expect(rpc.calls.map((c) => c.method)).toEqual(['eth_getBalance']);
  });
  it('still reads the fees when the balances cover the values', async () => {
    const rpc = fundsRpc({ balance: qty(10n), gasPrice: qty(gwei), estimate: qty(21_000n) });
    await readFunds(rpc, nativePlan(10n), direct);
    expect(rpc.calls.map((c) => c.method)).toEqual(['eth_getBalance', 'eth_gasPrice', 'eth_estimateGas']);
  });
});

describe('unanswered gas estimates (N2)', () => {
  it('reports fees unverified when eth_estimateGas has no usable answer', async () => {
    for (const estimate of [new ChainAdapterError('RPC_FAILURE', 'reverted', { reverted: true }), '0x', null]) {
      const rpc = fundsRpc({ balance: qty(10n ** 18n), gasPrice: qty(gwei), estimate });
      expect((await readFunds(rpc, nativePlan(1n), direct))?.gasEstimated).toBe(false);
      expect(await assertFundsSufficient(rpc, nativePlan(1n), direct)).toBe('fees-unverified');
    }
  });
  it('treats a stand-in priced at its intrinsic gas as a deliberate floor, still checked', async () => {
    const rpc = fundsRpc({ balance: qty(10n ** 18n), gasPrice: qty(gwei) });
    const plan: FundsPlan = { ...nativePlan(1n), txs: [{ to: ROUTER, data: '0x', value: 1n, estimate: false }] };
    expect(await assertFundsSufficient(rpc, plan, direct)).toBe('checked');
    expect(rpc.calls.map((c) => c.method)).not.toContain('eth_estimateGas');
  });
});

describe('fundsNoteStatus', () => {
  it('passes statuses through unchanged after a full check', () => {
    const seen: TransactionOutcome[] = [];
    const status = fundsNoteStatus((_m, o) => { if (o !== undefined) seen.push(o); }, () => 'checked');
    status('x', { phase: 'awaiting-authorization', message: { key: 'transaction.phase.authorization' } });
    expect(seen).toEqual([{ phase: 'awaiting-authorization', message: { key: 'transaction.phase.authorization' } }]);
  });
  it('adds the unverified note to every status while the check is incomplete', () => {
    const seen: TransactionOutcome[] = [];
    let state: 'checked' | 'unavailable' | 'fees-unverified' = 'unavailable';
    const status = fundsNoteStatus((_m, o) => { if (o !== undefined) seen.push(o); }, () => state);
    status('x', { phase: 'awaiting-authorization', message: { key: 'transaction.phase.authorization' } });
    state = 'fees-unverified';
    status('y', { phase: 'awaiting-authorization', message: { key: 'transaction.phase.authorization' } });
    expect(seen.map((o) => o.message.key)).toEqual(['transaction.status.fundsUnverified', 'transaction.status.feesUnverified']);
    expect(seen[0]?.message.values).toEqual({ status: { key: 'transaction.phase.authorization' } });
  });
});
