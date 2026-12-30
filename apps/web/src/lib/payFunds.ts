/**
 * Payer affordability checks (GP-1230-S7-FUNDS): read-only, exact bigint arithmetic, before every wallet request of a
 * checkout (permit signature, ERC-20 approval, allowance revocation, payment).
 *
 * Lower-bound semantics. The wallet keeps the final fee authority: this module never sets gas or fee fields on a
 * request. It computes the least the remaining transactions can cost (each transaction's value, its gas as estimated by
 * the user's RPC but never below the EIP-2028 intrinsic gas of its calldata, times today's `eth_gasPrice`, plus the
 * OP Stack L1 data and operator fee where the chain has one) and refuses only when the balance is proven to be below
 * that. A part it cannot read lowers the bound (a fee price it cannot read counts as zero) and is reported, never
 * guessed upward, so an unreadable estimate cannot refuse a payment that may well be affordable. A balance it cannot
 * read is reported as unverified, the same way an unavailable dry run is (payExec `transaction.status.unsimulated`):
 * the node and the wallet still refuse an unfunded transaction without charging for it. A shortfall of network fees
 * alone refuses only an account the RPC reports as having no code: a smart or EIP-7702 delegated account may have
 * its gas paid by a paymaster, so for it the fees are reported as unverified instead. Once the balances alone decide
 * a refusal (token or value short), no fee is read, so no calldata is sent for an estimate.
 *
 * Privacy: every read goes through the caller's verified RPC (`Runtime.rpc`) inside the caller's chain and session
 * guard. Nothing is read through the wallet provider and no other endpoint is contacted. Refusal values carry amounts
 * and symbols only, never an address, RPC URL or node text; the Pay view masks them with the rest of the checkout.
 *
 * Adapted idea (not copied code): MetaMask core `packages/transaction-controller/src/utils/balance.ts`
 * `isNativeBalanceSufficientForGas`, MIT License, Copyright (c) 2018 MetaMask, at commit
 * 3f48f647cb077558dbdc8c69b53feb6a2fe153b2 (balance.ts sha256 a43b0b99...e5632): missing fee fields must never make a
 * balance look sufficient for the fee. See THIRD_PARTY.md.
 */
import { ChainAdapterError, erc20Abi, findChain, parseQuantity, type Address, type Hex, type RpcClient } from '@ghostpay/chain-adapters';
import { encodeFunctionData } from 'viem/utils';
import { UserFacingError } from './errors';
import { FUNDS_ERROR_KEYS, FUNDS_REFUSAL_KEYS } from './fundsKeys';
import { formatUnits } from './format';
import { OP_STACK_FEE_RESERVE_MULTIPLIER, sweepFeeFields, sweepFeeReserve } from './opStackFee';
import type { MessageKey } from '../i18n/catalog';
import { reportTransactionStatus, type TransactionStatusFn } from './transactionOutcome';

/** One transaction the payer still has to send, exactly as it will be passed to the wallet. */
export interface FundsTx {
  readonly to: Address;
  readonly data: Hex;
  readonly value: bigint;
  /**
   * `false`: price only the intrinsic gas, without asking the node to estimate. For a stand-in transaction whose
   * exact calldata does not exist yet (a permit payment before its signature).
   */
  readonly estimate?: false;
}

/** What the remaining steps of one checkout need from the payer's account. */
export interface FundsPlan {
  readonly account: Address;
  readonly chainId: number;
  readonly native: { readonly symbol: string; readonly decimals: number };
  /** ERC-20 payments only: the gross token amount the router will pull. */
  readonly token?: { readonly address: Address; readonly symbol: string; readonly decimals: number; readonly amount: bigint };
  /** In send order. Their values (a native payment, a gas buffer) and fees all come from the native balance. */
  readonly txs: readonly FundsTx[];
}

/** Balances and lower-bound fees, one fee per `FundsPlan.txs` entry. */
export interface FundsReading {
  readonly nativeBalance: bigint;
  /** Absent for a token plan when `balanceOf` had no usable answer. */
  readonly tokenBalance?: bigint;
  readonly fees: readonly bigint[];
  /** False when `eth_gasPrice` could not be read: every fee is then counted as zero. */
  readonly feePriceKnown: boolean;
  /** False when an OP Stack fee oracle could not be read: that part is counted as zero. */
  readonly l1FeeKnown: boolean;
  /** False when an `eth_estimateGas` had no usable answer: that transaction is counted at its intrinsic gas. */
  readonly gasEstimated?: boolean;
}

/** A proven shortfall. `short` is always the total still missing, in the unit of the balance that is short. */
export type FundsShortfall =
  | { readonly kind: 'token'; readonly have: bigint; readonly need: bigint; readonly short: bigint }
  /** Native payment: the balance does not even cover the amount (`need`) before fees. */
  | { readonly kind: 'native'; readonly have: bigint; readonly need: bigint; readonly short: bigint }
  /** Native payment: the amount is covered, the amount plus the estimated fee is not. */
  | { readonly kind: 'estimated'; readonly have: bigint; readonly amount: bigint; readonly fee: bigint; readonly short: bigint }
  /** ERC-20 checkout: native coin for the fees (and any gas buffer, `buffer`) is short. */
  | { readonly kind: 'gas'; readonly have: bigint; readonly need: bigint; readonly short: bigint; readonly buffer: bigint };

/**
 * `checked`: balance and fees read. `fees-unverified`: balance read, a fee part counted as zero or at its floor.
 * `fees-unproven`: the balance is below the estimated fees, but the account has code (or its code is unread), so a
 * paymaster may pay them. `unavailable`: balance not read.
 */
export type FundsVerification = 'checked' | 'fees-unverified' | 'fees-unproven' | 'unavailable';

export { FUNDS_ERROR_KEYS, FUNDS_REFUSAL_KEYS };

const TX_GAS = 21_000n;
const HEX_DATA = /^0x(?:[0-9a-fA-F]{2})*$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;
const MAX_UINT256 = (1n << 256n) - 1n;

/**
 * EIP-2028 intrinsic gas of a plain call: 21000 plus 4 per zero and 16 per non-zero calldata byte. Every fork since
 * Istanbul charges at least this, so it is a safe lower bound when the node cannot estimate (for example a payment
 * that will only succeed once its approval is mined).
 */
export function intrinsicGas(data: Hex): bigint {
  if (typeof data !== 'string' || !HEX_DATA.test(data)) throw new RangeError('Invalid calldata.');
  let gas = TX_GAS;
  for (let i = 2; i < data.length; i += 2) gas += data.slice(i, i + 2) === '00' ? 4n : 16n;
  return gas;
}

const isAmount = (v: unknown): v is bigint => typeof v === 'bigint' && v >= 0n;

/** Pure decision. Token first (the payment cannot happen at all), then the native requirement. */
export function assessFunds(plan: FundsPlan, reading: FundsReading): FundsShortfall | undefined {
  if (reading.fees.length !== plan.txs.length) throw new RangeError('One fee per transaction is required.');
  if (!isAmount(reading.nativeBalance) || !reading.fees.every(isAmount) || !plan.txs.every((tx) => isAmount(tx.value))) {
    throw new RangeError('Invalid funds reading.');
  }
  if (plan.token !== undefined) {
    if (!isAmount(reading.tokenBalance) || !isAmount(plan.token.amount)) throw new RangeError('A token balance is required.');
    if (reading.tokenBalance < plan.token.amount) {
      return { kind: 'token', have: reading.tokenBalance, need: plan.token.amount, short: plan.token.amount - reading.tokenBalance };
    }
  }
  const values = plan.txs.reduce((sum, tx) => sum + tx.value, 0n);
  const fee = reading.fees.reduce((sum, f) => sum + f, 0n);
  const need = values + fee;
  const have = reading.nativeBalance;
  if (have >= need) return undefined;
  const short = need - have;
  // A step that moves no native value (a revocation) or pays in a token is short of gas, not of the payment amount.
  if (plan.token !== undefined || values === 0n) return { kind: 'gas', have, need, short, buffer: values };
  if (have < values) return { kind: 'native', have, need: values, short };
  return { kind: 'estimated', have, amount: values, fee, short };
}

/** The refusal shown to the payer: formatted public amounts and symbols only. */
export function fundsShortfallError(short: FundsShortfall, plan: FundsPlan): UserFacingError {
  const native = (v: bigint): string => formatUnits(v, plan.native.decimals);
  switch (short.kind) {
    case 'token': {
      const token = plan.token;
      if (token === undefined) throw new RangeError('A token shortfall needs a token.');
      const fmt = (v: bigint): string => formatUnits(v, token.decimals);
      return new UserFacingError({ key: FUNDS_ERROR_KEYS.token, values: { have: fmt(short.have), need: fmt(short.need), short: fmt(short.short), symbol: token.symbol } });
    }
    case 'native':
      return new UserFacingError({ key: FUNDS_ERROR_KEYS.native, values: { have: native(short.have), need: native(short.need), short: native(short.short), symbol: plan.native.symbol } });
    case 'estimated':
      return new UserFacingError({ key: FUNDS_ERROR_KEYS.estimated, values: {
        have: native(short.have), amount: native(short.amount), fee: native(short.fee), short: native(short.short), symbol: plan.native.symbol,
      } });
    case 'gas':
      return new UserFacingError({ key: short.buffer > 0n ? FUNDS_ERROR_KEYS.gasWithBuffer : FUNDS_ERROR_KEYS.gas, values: {
        have: native(short.have), need: native(short.need), short: native(short.short), symbol: plan.native.symbol,
      } });
  }
}

/**
 * A read that failed for want of a usable answer (transport failure, node error, malformed reply) leaves the check
 * incomplete. An abort, a chain change or a localized refusal is not an answer and propagates. A caller's currency
 * guard may throw a plain Error, so callers that pass one must rethrow its refusal themselves (payExec `checkFunds`).
 */
function unanswered(error: unknown): boolean {
  if (error instanceof UserFacingError) return false;
  if (error instanceof ChainAdapterError) return error.code !== 'ABORTED' && error.code !== 'CHAIN_MISMATCH';
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) return false;
  return error instanceof Error;
}

/** `read`'s result, or `undefined` when the RPC gave no usable answer. Aborts and refusals propagate. */
export async function answer<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (e) {
    if (unanswered(e)) return undefined;
    throw e;
  }
}

type Rpc = Pick<RpcClient, 'request'>;

/** Mirrors sweep.ts `readBalance` (not imported: the checkout bundle does not load the sweep module). */
async function readNative(rpc: Rpc, owner: Address): Promise<bigint> {
  return parseQuantity(await rpc.request('eth_getBalance', [owner, 'latest']));
}

async function readToken(rpc: Rpc, token: Address, owner: Address): Promise<bigint> {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [owner] });
  const r = await rpc.request('eth_call', [{ to: token, data }, 'latest']);
  if (typeof r !== 'string' || !WORD.test(r)) throw new ChainAdapterError('RPC_FAILURE', 'malformed balance');
  return BigInt(r);
}

/** `estimated` is false only when the RPC gave no usable estimate; a stand-in (`estimate: false`) is a deliberate floor. */
async function estimateGas(rpc: Rpc, from: Address, tx: FundsTx): Promise<{ readonly gas: bigint; readonly estimated: boolean }> {
  const floor = intrinsicGas(tx.data);
  if (tx.estimate === false) return { gas: floor, estimated: true };
  const estimated = await answer(async () => parseQuantity(await rpc.request('eth_estimateGas', [
    { from, to: tx.to, data: tx.data, value: `0x${tx.value.toString(16)}` },
  ])));
  if (estimated === undefined) return { gas: floor, estimated: false };
  return { gas: estimated < floor ? floor : estimated, estimated: true };
}

/**
 * True only when the RPC answers that the payer account has no code. A smart account (or an EIP-7702 delegated one)
 * may have its gas sponsored by a paymaster, so a fee shortfall is no proof for it; `undefined` (unread) proves nothing.
 */
async function provenPlainAccount(rpc: Rpc, account: Address, onChain: <T>(read: () => Promise<T>) => Promise<T>): Promise<boolean> {
  const code = await onChain(() => answer(async () => {
    const r = await rpc.request('eth_getCode', [account, 'latest']);
    if (typeof r !== 'string' || !HEX_DATA.test(r)) throw new ChainAdapterError('RPC_FAILURE', 'malformed code');
    return r;
  }));
  return code === '0x';
}

/** A shortfall made of network fees alone (the values are covered), which a paymaster could pay for. */
function feeOnly(short: FundsShortfall): boolean {
  return short.kind === 'estimated' || (short.kind === 'gas' && short.have >= short.buffer);
}

/** OP Stack L1 data and operator fee at today's oracle price, without the sweep's reserve multiple. `undefined`: unread. */
async function opStackFee(rpc: Rpc, chainId: number, gas: bigint, gasPrice: bigint, tx: FundsTx): Promise<bigint | undefined> {
  if (findChain(chainId)?.opStack !== true) return 0n;
  if (gasPrice > MAX_UINT256 / 2n) return undefined;
  try {
    // Priced as the sweep prices it (EIP-1559, nonce 0). The wallet's own fee fields or envelope can encode a few
    // bytes shorter, so this part is an estimate, not a strict floor; the shortfall it can add is a few bytes of L1
    // data fee, far below the slack of the payment estimate this sum already leaves out (see the module header).
    const reserve = await sweepFeeReserve(rpc, { chainId, nonce: 0, gas, ...sweepFeeFields(gasPrice, chainId), to: tx.to, value: tx.value, data: tx.data });
    return reserve / OP_STACK_FEE_RESERVE_MULTIPLIER;
  } catch (e) {
    if (e instanceof UserFacingError && e.translation?.key === 'error.sweep.couldNotReadTheL1DataFeeFromThisChain') return undefined;
    throw e;
  }
}

/**
 * Reads what {@link assessFunds} needs. `onChain` runs the reads inside the caller's chain and session guard (payExec
 * `readOnBuyerChain`). Returns `undefined` when a balance has no usable answer.
 */
export async function readFunds(rpc: Rpc, plan: FundsPlan, onChain: <T>(read: () => Promise<T>) => Promise<T>): Promise<FundsReading | undefined> {
  return onChain(async () => {
    const nativeBalance = await answer(() => readNative(rpc, plan.account));
    if (nativeBalance === undefined) return undefined;
    let tokenBalance: bigint | undefined;
    if (plan.token !== undefined) {
      const token = plan.token;
      // An unread token balance is left out: the native requirement can still be proven short without it.
      tokenBalance = await answer(() => readToken(rpc, token.address, plan.account));
    }
    // Already decided by the balances: no fee read, so the payment calldata is not sent for an estimate it cannot change.
    const values = plan.txs.reduce((sum, tx) => sum + tx.value, 0n);
    const tokenShort = plan.token !== undefined && tokenBalance !== undefined && tokenBalance < plan.token.amount;
    if (tokenShort || nativeBalance < values) {
      return {
        nativeBalance, ...(tokenBalance === undefined ? {} : { tokenBalance }), fees: plan.txs.map(() => 0n), feePriceKnown: false, l1FeeKnown: false,
      };
    }
    const gasPrice = await answer(async () => parseQuantity(await rpc.request('eth_gasPrice', [])));
    let l1FeeKnown = true;
    let gasEstimated = true;
    const fees: bigint[] = [];
    for (const tx of plan.txs) {
      if (gasPrice === undefined) { fees.push(0n); continue; }
      const { gas, estimated } = await estimateGas(rpc, plan.account, tx);
      if (!estimated) gasEstimated = false;
      const l1 = await opStackFee(rpc, plan.chainId, gas, gasPrice, tx);
      if (l1 === undefined) l1FeeKnown = false;
      fees.push(gas * gasPrice + (l1 ?? 0n));
    }
    return {
      nativeBalance, ...(tokenBalance === undefined ? {} : { tokenBalance }), fees, feePriceKnown: gasPrice !== undefined, l1FeeKnown, gasEstimated,
    };
  });
}

/**
 * The check every checkout step runs before its wallet request. Throws the localized refusal on a proven shortfall;
 * otherwise says how complete the check was. With no RPC (documented offline native checkout) nothing is read.
 */
export async function assertFundsSufficient(
  rpc: Rpc | undefined, plan: FundsPlan, onChain: <T>(read: () => Promise<T>) => Promise<T>,
): Promise<FundsVerification> {
  if (rpc === undefined) return 'unavailable';
  const reading = await readFunds(rpc, plan, onChain);
  if (reading === undefined) return 'unavailable';
  // A fee-only shortfall is proof only for an account without code; otherwise it is reported as unproven.
  const refuse = async (short: FundsShortfall): Promise<void> => {
    if (feeOnly(short) && !(await provenPlainAccount(rpc, plan.account, onChain))) return;
    throw fundsShortfallError(short, plan);
  };
  if (plan.token !== undefined && reading.tokenBalance === undefined) {
    // Token unread: only the native side can be judged. Its values (any gas buffer) and fees must still fit.
    const short = assessFunds({ ...plan, token: { ...plan.token, amount: 0n } }, { ...reading, tokenBalance: 0n });
    if (short !== undefined) await refuse(short);
    return 'unavailable';
  }
  const short = assessFunds(plan, reading);
  if (short !== undefined) {
    await refuse(short);
    return 'fees-unproven';
  }
  return reading.feePriceKnown && reading.l1FeeKnown && reading.gasEstimated !== false ? 'checked' : 'fees-unverified';
}

const NOTE_KEYS: Readonly<Record<Exclude<FundsVerification, 'checked'>, MessageKey>> = {
  unavailable: 'transaction.status.fundsUnverified',
  'fees-unverified': 'transaction.status.feesUnverified',
  'fees-unproven': 'transaction.status.feesShortUnlessSponsored',
};

/**
 * While a check is incomplete, every status of the request it guarded says so (as an unavailable dry run does).
 * `verification` is read at each status, so a later recheck that loses its answer is reported too.
 */
export function fundsNoteStatus(status: TransactionStatusFn, verification: () => FundsVerification): TransactionStatusFn {
  return (message, outcome) => {
    const state = verification();
    if (state === 'checked') { status(message, outcome); return; }
    reportTransactionStatus(status, {
      ...(outcome ?? { phase: 'verification-incomplete' }),
      message: { key: NOTE_KEYS[state], values: { status: outcome?.message ?? message } },
    });
  };
}

// i18n-use: error.pay.fundsTokenShort error.pay.fundsNativeShort error.pay.fundsEstimatedShortfall error.pay.fundsGasShort error.pay.fundsGasAndBufferShort transaction.status.fundsUnverified transaction.status.feesUnverified transaction.status.feesShortUnlessSponsored transaction.detail.insufficientFunds
