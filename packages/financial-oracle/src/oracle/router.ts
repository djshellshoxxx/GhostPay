/**
 * Independent model of a GhostPayRouter / GhostPayPolicyRouter checkout payment (F-PAY).
 *
 * Derived from docs/CONTRACTS_SPEC.md section 1 rules and docs/FEE_SCHEDULE.md section 3, using exact
 * rational arithmetic with explicit floor rounding. It returns either the full set of value movements
 * for a successful payment or every spec rule the input violates. A differential test accepts the
 * contract's actual revert only when it names one of the violated rules, so the oracle does not have
 * to copy the contract's check order (the spec does not define one).
 *
 * Original work for GhostPay (GP-FINANCIAL-ORACLE, 2026-12-09). UNLICENSED, test-only.
 */
import { ceil, floor, int, mul, rat, round } from './rational.js';
import { SPEC, UINT256_MAX } from './spec.js';

/** Rules from CONTRACTS_SPEC section 1 that concern value. Non-financial rules (deadline, stealth, key) are assumed met. */
export type RouterViolation =
  | 'ZeroAmount'
  | 'ArithmeticOverflow'
  | 'SlippageExceeded'
  | 'InvalidMetadata'
  | 'BufferRequired'
  | 'BufferTooLarge'
  | 'InsufficientBalance'
  | 'InsufficientAllowance';

export interface RouterPaymentInput {
  /** Gross amount (`msg.value` for native). Must be a uint256. */
  readonly gross: bigint;
  /** Minimum net the payer accepts. */
  readonly minNet: bigint;
  /** Net amount written in the 57-byte metadata; the spec requires it to equal the computed net. */
  readonly metadataNet: bigint;
  /** ERC-20 only: payer token balance and router allowance. Omit for native or when not modelled. */
  readonly payerBalance?: bigint;
  readonly allowance?: bigint;
  /** `payERC20WithBuffer` only: `msg.value` and `maxBufferWei`. */
  readonly buffer?: { readonly value: bigint; readonly maxBufferWei: bigint };
}

export type RouterOutcome =
  | {
      readonly kind: 'success';
      readonly fee: bigint;
      readonly net: bigint;
      /** Token (or native for payNative) leaving the payer, excluding gas. */
      readonly payerDebit: bigint;
      readonly stealthCredit: bigint;
      readonly feeRecipientCredit: bigint;
      /** `FeeCollected` amount, or null when the spec says no event (fee == 0). */
      readonly feeEvent: bigint | null;
      /** Native buffer forwarded to the stealth address with no fee (0 when not a buffer payment). */
      readonly bufferToStealth: bigint;
    }
  | { readonly kind: 'revert'; readonly violations: readonly RouterViolation[] }
  | { readonly kind: 'invalid'; readonly reason: string };

function isUint256(x: bigint): boolean {
  return typeof x === 'bigint' && x >= 0n && x <= UINT256_MAX;
}

/** Exact router fee for a representable gross: `floor(gross * 25 / 10_000)`. */
export function oracleRouterFee(gross: bigint): bigint {
  return round(mul(int(gross), SPEC.routerFeeRate), SPEC.routerFeeRounding);
}

/** True when Solidity's checked `gross * FEE_BPS` would overflow uint256. */
export function routerProductOverflows(gross: bigint): boolean {
  return gross * SPEC.routerFeeMultiplierBps > UINT256_MAX;
}

/** Largest gross for which the router can compute a fee: `floor(UINT256_MAX / 25)`. */
export const ORACLE_MAX_GROSS: bigint = floor(rat(UINT256_MAX, SPEC.routerFeeMultiplierBps));

/** Expected outcome of one router payment. */
export function expectRouterPayment(input: RouterPaymentInput): RouterOutcome {
  const values = [input.gross, input.minNet, input.metadataNet, input.payerBalance, input.allowance, input.buffer?.value, input.buffer?.maxBufferWei];
  if (!values.every((v) => v === undefined || isUint256(v))) return { kind: 'invalid', reason: 'value outside uint256' };

  const violations: RouterViolation[] = [];
  if (input.buffer !== undefined) {
    if (input.buffer.value === 0n) violations.push('BufferRequired');
    if (input.buffer.value > input.buffer.maxBufferWei) violations.push('BufferTooLarge');
  }
  if (input.gross === 0n) violations.push('ZeroAmount');
  if (routerProductOverflows(input.gross)) {
    violations.push('ArithmeticOverflow');
    return { kind: 'revert', violations };
  }
  const fee = oracleRouterFee(input.gross);
  const net = input.gross - fee;
  if (input.gross !== 0n && (net < input.minNet || net === 0n)) violations.push('SlippageExceeded');
  if (input.gross !== 0n && input.metadataNet !== net) violations.push('InvalidMetadata');
  if (input.payerBalance !== undefined && input.payerBalance < input.gross) violations.push('InsufficientBalance');
  if (input.allowance !== undefined && input.allowance < input.gross) violations.push('InsufficientAllowance');
  if (violations.length > 0) return { kind: 'revert', violations };
  return {
    kind: 'success',
    fee,
    net,
    payerDebit: input.gross,
    stealthCredit: net,
    feeRecipientCredit: fee,
    feeEvent: fee === 0n ? null : fee,
    bufferToStealth: input.buffer?.value ?? 0n,
  };
}

/**
 * Minimal gross whose router net is at least `net` ("payer pays the fee").
 *
 * Independent closed form. Because `25 / 10_000 = 1 / 400` exactly, `fee(g) = floor(g / 400)`. Writing
 * `g = 400q + r` with `0 <= r < 400` gives `net(g) = 399q + r`, a non-decreasing function that is flat
 * only across `g = 400q - 1 -> 400q`. Hence, for `N >= 1` with `q = floor(N / 399)` and `r = N mod 399`:
 * `r == 0` gives `g = 400q - 1`, otherwise `g = 400q + r`. The result must also satisfy the router's
 * overflow bound, else the net is unrepresentable through the router.
 */
export type GrossForNet = { readonly kind: 'ok'; readonly gross: bigint } | { readonly kind: 'invalid' | 'unrepresentable'; readonly reason: string };

export function oracleGrossForNet(net: bigint): GrossForNet {
  if (!isUint256(net)) return { kind: 'invalid', reason: 'net outside uint256' };
  if (net === 0n) return { kind: 'invalid', reason: 'net must be positive' };
  const q = net / 399n;
  const r = net % 399n;
  const gross = r === 0n ? 400n * q - 1n : 400n * q + r;
  if (gross > ORACLE_MAX_GROSS) return { kind: 'unrepresentable', reason: 'minimal gross exceeds the router overflow bound' };
  return { kind: 'ok', gross };
}

/** Largest net any single router payment can deliver: `net(ORACLE_MAX_GROSS)`. */
export const ORACLE_MAX_NET: bigint = ORACLE_MAX_GROSS - oracleRouterFee(ORACLE_MAX_GROSS);

/** Smallest gross that pays a non-zero fee (`ceil(1 / rate)`); equals the spec's 400 dust threshold. */
export const ORACLE_FIRST_FEE_GROSS: bigint = ceil(rat(SPEC.routerFeeRate.d, SPEC.routerFeeRate.n));
