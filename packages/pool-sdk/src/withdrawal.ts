import { encodeAbiParameters, keccak256, type Address, type Hex } from 'viem';
import { fail } from './errors.js';
import { SNARK_SCALAR_FIELD, assertValue } from './field.js';

/** On-chain `Withdrawal` struct (spec 6.1). Every field is bound into the proof through `context`. */
export interface Withdrawal {
  readonly recipient: Address;
  /** `0x0` means anyone may submit. */
  readonly relayer: Address;
  readonly relayerFee: bigint;
  readonly feeTo: Address;
  readonly deadline: bigint;
  /** `0x0` iff the proof has `aspEnabled == 0`. */
  readonly aspPublisher: Address;
  /** Empty, or `abi.encode(bytes ephemeralPubKey, bytes metadata)` for SP-PAY. */
  readonly announce: Hex;
}

/** The ABI tuple of {@link Withdrawal}. */
export const WITHDRAWAL_COMPONENTS = [
  { name: 'recipient', type: 'address' },
  { name: 'relayer', type: 'address' },
  { name: 'relayerFee', type: 'uint256' },
  { name: 'feeTo', type: 'address' },
  { name: 'deadline', type: 'uint256' },
  { name: 'aspPublisher', type: 'address' },
  { name: 'announce', type: 'bytes' },
] as const;

/** `abi.encode(withdrawal)` as a dynamic tuple (leading 0x20 offset), matching Solidity. */
export function encodeWithdrawal(w: Withdrawal): Hex {
  return encodeAbiParameters([{ type: 'tuple', components: WITHDRAWAL_COMPONENTS }], [w]);
}

/**
 * `uint256(keccak256(abi.encode(withdrawal, SCOPE))) % P`: the public `context` input of the proof.
 *
 * @security Any change to any field of `w` changes the context and invalidates the proof; this is
 *   what stops a relayer or front-runner from redirecting funds (SP-CON-3).
 */
export function contextOf(w: Withdrawal, scope: bigint): bigint {
  if (scope < 0n || scope >= SNARK_SCALAR_FIELD) fail('INVALID_INPUT', 'scope not a field element');
  const data = encodeAbiParameters(
    [{ type: 'tuple', components: WITHDRAWAL_COMPONENTS }, { type: 'uint256' }],
    [w, scope],
  );
  return BigInt(keccak256(data)) % SNARK_SCALAR_FIELD;
}

/** Fee in bps of `value`, rounded down. */
export function maxFee(value: bigint, bps: bigint): bigint {
  if (typeof value !== 'bigint' || typeof bps !== 'bigint' || value < 0n || bps < 0n || bps > 10_000n) {
    fail('INVALID_INPUT', 'maxFee arguments out of range');
  }
  return (value * bps) / 10_000n;
}

/** Who bears the relayer fee of an SP-PAY payment (GPZK-14). */
export type FeeLiability = 'sender' | 'recipient';

/** Output of {@link planPaymentAmounts}; `withdrawnValue === net + fee` always holds. */
export interface PaymentAmounts {
  /** `withdrawnValue` for `prepareWithdrawal`: what leaves the payer's note. */
  readonly withdrawnValue: bigint;
  /** What the recipient receives: the SP-PAY announcement amount. */
  readonly net: bigint;
  readonly fee: bigint;
  readonly liability: FeeLiability;
}

/**
 * Splits an SP-PAY payment of `amount` between the payer's note, the recipient and the relayer, with the fee borne
 * explicitly by one side (GPZK-14: the pool pays `net = withdrawnValue - fee`, which charges the recipient unless the
 * payer grosses up; the announcement must state the net either way).
 * `sender`: the recipient receives exactly `amount`; the note pays `amount + fee`. `recipient`: the note pays `amount`;
 * the recipient receives `amount - fee`. `fee` is the already quoted relayer fee (0 for self-submission); it is checked
 * against the pool cap on the withdrawn value, as the contract checks it, and is bound into the proof by `context`,
 * so it cannot change after authorization.
 *
 * @throws PoolSdkError `INVALID_INPUT` for a bad amount, fee or liability or a withdrawn value above `MAX_VALUE`;
 *   `FEE_TOO_HIGH` when the fee exceeds the cap or leaves the recipient nothing.
 */
export function planPaymentAmounts(amount: bigint, fee: bigint, liability: FeeLiability, maxFeeBps = 1000n): PaymentAmounts {
  assertValue(amount, 'amount');
  if (typeof fee !== 'bigint' || fee < 0n) fail('INVALID_INPUT', 'fee must be a non-negative bigint');
  if (liability !== 'sender' && liability !== 'recipient') fail('INVALID_INPUT', 'liability must be sender or recipient');
  if (typeof maxFeeBps !== 'bigint' || maxFeeBps < 0n || maxFeeBps > 1000n) fail('INVALID_INPUT', 'maxFeeBps out of range');
  const withdrawnValue = liability === 'sender' ? amount + fee : amount;
  assertValue(withdrawnValue, 'withdrawnValue');
  const net = withdrawnValue - fee;
  if (net <= 0n || fee > maxFee(withdrawnValue, maxFeeBps)) fail('FEE_TOO_HIGH', 'relayer fee above the pool cap');
  return { withdrawnValue, net, fee, liability };
}
