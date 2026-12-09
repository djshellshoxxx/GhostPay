/**
 * Independent models of the sweep relayer (F-SPONSOR) and the native gas buffer.
 *
 * Sources: docs/CONTRACTS_SPEC.md section 2 (`amount > fee`, destination receives `amount - fee`,
 * `feeTo` receives `fee` when non-zero, `sweepWithPermit` requires `permit.value >= amount`, exact
 * balance deltas) and section 3 (buffer formula); docs/FEE_SCHEDULE.md sections 2-3 (sponsor policy).
 *
 * Original work for GhostPay (GP-FINANCIAL-ORACLE, 2026-12-09). UNLICENSED, test-only.
 */
import { ceil, cmp, floor, int, max, mul, rat, round, type Rational } from './rational.js';
import { SPEC, UINT256_MAX } from './spec.js';

function isUint256(x: bigint): boolean {
  return typeof x === 'bigint' && x >= 0n && x <= UINT256_MAX;
}

export type SweepViolation = 'FeeNotBelowAmount' | 'PermitBelowAmount' | 'InsufficientBalance' | 'InsufficientAllowance';

export interface SweepInput {
  readonly amount: bigint;
  readonly fee: bigint;
  readonly ownerBalance?: bigint;
  /** Allowance the relayer holds after any permit. */
  readonly allowance?: bigint;
  /** `sweepWithPermit` only: the signed permit value. */
  readonly permitValue?: bigint;
}

export type SweepOutcome =
  | {
      readonly kind: 'success';
      readonly ownerDebit: bigint;
      readonly destinationCredit: bigint;
      readonly feeToCredit: bigint;
    }
  | { readonly kind: 'revert'; readonly violations: readonly SweepViolation[] }
  | { readonly kind: 'invalid'; readonly reason: string };

export function expectSweep(input: SweepInput): SweepOutcome {
  const values = [input.amount, input.fee, input.ownerBalance, input.allowance, input.permitValue];
  if (!values.every((v) => v === undefined || isUint256(v))) return { kind: 'invalid', reason: 'value outside uint256' };
  const violations: SweepViolation[] = [];
  if (!(input.amount > input.fee)) violations.push('FeeNotBelowAmount');
  if (input.permitValue !== undefined && input.permitValue < input.amount) violations.push('PermitBelowAmount');
  if (input.ownerBalance !== undefined && input.ownerBalance < input.amount) violations.push('InsufficientBalance');
  if (input.allowance !== undefined && input.allowance < input.amount) violations.push('InsufficientAllowance');
  if (violations.length > 0) return { kind: 'revert', violations };
  return { kind: 'success', ownerDebit: input.amount, destinationCredit: input.amount - input.fee, feeToCredit: input.fee };
}

/**
 * F-SPONSOR expectation. The policy term `max(gas x 1.10, 50 bps x amount)` is computed exactly; the
 * spec does not state its rounding, so the oracle returns the closed interval of integer fees that
 * round it either way, each clamped by the floor-rounded 300 bps cap.
 */
export interface SponsorExpectation {
  readonly exactTerm: Rational;
  readonly cap: bigint;
  /** Fee if the policy term rounds down, then clamps. */
  readonly lo: bigint;
  /** Fee if the policy term rounds up, then clamps. */
  readonly hi: bigint;
  /** True when the exact policy term exceeds the exact cap. */
  readonly capBinds: boolean;
}

export type SponsorResult = { readonly kind: 'ok'; readonly value: SponsorExpectation } | { readonly kind: 'invalid'; readonly reason: string };

export function expectSponsorFee(amount: bigint, gasReimbursement: bigint): SponsorResult {
  if (!isUint256(amount) || !isUint256(gasReimbursement)) return { kind: 'invalid', reason: 'value outside uint256' };
  if (amount === 0n) return { kind: 'invalid', reason: 'amount must be positive (contract: amount > fee >= 0)' };
  const exactTerm = max(mul(int(gasReimbursement), SPEC.sponsorGasMultiplier), mul(int(amount), SPEC.sponsorMinRate));
  const capExact = mul(int(amount), SPEC.sponsorCapRate);
  const cap = floor(capExact);
  const clamp = (x: bigint): bigint => (x > cap ? cap : x);
  return {
    kind: 'ok',
    value: { exactTerm, cap, lo: clamp(floor(exactTerm)), hi: clamp(ceil(exactTerm)), capBinds: cmp(exactTerm, capExact) > 0 },
  };
}

/** Client acceptance of a relayer quote: below the amount and at most the floor-rounded 300 bps cap. */
export function sponsorQuoteAcceptable(amount: bigint, quotedFee: bigint): boolean {
  if (!isUint256(amount) || !isUint256(quotedFee)) return false;
  return quotedFee < amount && quotedFee <= floor(mul(int(amount), SPEC.sponsorCapRate));
}

export type BufferResult = { readonly kind: 'ok'; readonly bufferWei: bigint } | { readonly kind: 'invalid' | 'unrepresentable'; readonly reason: string };

/** `ceil(gasLimit * maxFeePerGas * (10_000 + safetyBps) / 10_000)`, which must be a positive uint256. */
export function expectBuffer(gasLimit: bigint, maxFeePerGas: bigint, safetyBps: bigint): BufferResult {
  if (![gasLimit, maxFeePerGas, safetyBps].every(isUint256)) return { kind: 'invalid', reason: 'value outside uint256' };
  const exact = rat(gasLimit * maxFeePerGas * (SPEC.bps + safetyBps), SPEC.bps);
  const bufferWei = round(exact, SPEC.bufferRounding);
  if (bufferWei === 0n) return { kind: 'invalid', reason: 'zero buffer (contract: BufferRequired)' };
  if (bufferWei > UINT256_MAX) return { kind: 'unrepresentable', reason: 'buffer exceeds uint256' };
  return { kind: 'ok', bufferWei };
}
