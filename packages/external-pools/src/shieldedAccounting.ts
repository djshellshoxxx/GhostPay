import { fail } from './errors.js';

/** Local GP-CS D5 model. All amounts are integer base units of one asset. */
export interface ShieldedAccounting {
  readonly amount: bigint;
  readonly liability: 'sender' | 'recipient';
  readonly ratePpm: number;
  readonly input: bigint;
  readonly recipient: bigint;
  readonly fee: bigint;
  readonly change: bigint;
}

const MAX_UINT256 = (1n << 256n) - 1n;

/**
 * Check a snapshot under the exact invoice-basis hypothesis only.
 * The rate must already be locked. No rounding, sampling, or settlement policy is selected here.
 * @throws ExternalPoolError INVALID_INPUT for unsupported terms, ACCOUNTING_MISMATCH for invalid amounts.
 */
export function assertShieldedAccounting(plan: ShieldedAccounting): void {
  if (typeof plan !== 'object' || plan === null) fail('INVALID_INPUT', 'missing shielded plan');
  const { amount, liability, ratePpm, input, recipient, fee, change } = plan;
  if (
    (liability !== 'sender' && liability !== 'recipient') ||
    !Number.isInteger(ratePpm) ||
    ratePpm < 100 ||
    ratePpm > 20_000
  ) {
    fail('INVALID_INPUT', 'unsupported shielded fee terms');
  }
  if (
    [amount, input, recipient, fee, change].some((x) => typeof x !== 'bigint' || x < 0n || x > MAX_UINT256)
  ) {
    fail('ACCOUNTING_MISMATCH', 'shielded amounts must be uint256');
  }
  // Compare by cross multiplication so a fractional fee cannot be silently truncated.
  if (amount === 0n || fee * 1_000_000n !== amount * BigInt(ratePpm)) {
    fail('ACCOUNTING_MISMATCH', 'shielded fee must be exact on a positive invoice');
  }
  if (recipient !== (liability === 'sender' ? amount : amount - fee) || input !== recipient + fee + change) {
    fail('ACCOUNTING_MISMATCH', 'shielded outputs must respect liability and conserve the input');
  }
}
