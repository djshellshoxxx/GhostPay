/**
 * Financial constants transcribed from the authoritative specifications, NOT from production code.
 *
 * Every value cites its source. A differential test reads the compiled contracts' own constants on a
 * local anvil and compares them with these, so a drift in either direction is detected rather than
 * silently shared. Nothing here imports a GhostPay package.
 *
 * Original work for GhostPay (GP-FINANCIAL-ORACLE, 2026-12-09). UNLICENSED, test-only.
 */
import { rat, type Rational, type Rounding } from './rational.js';

/** `2^256 - 1`, the largest Solidity `uint256`. */
export const UINT256_MAX: bigint = (1n << 256n) - 1n;

interface Spec {
  readonly routerFeeRate: Rational;
  readonly routerFeeBps: bigint;
  readonly bps: bigint;
  readonly routerFeeRounding: Rounding;
  readonly routerFeeMultiplierBps: bigint;
  readonly dustThreshold: bigint;
  readonly sponsorGasMultiplier: Rational;
  readonly sponsorMinRate: Rational;
  readonly sponsorCapRate: Rational;
  readonly bufferRounding: Rounding;
}

export const SPEC: Spec = Object.freeze({
  /**
   * F-PAY checkout fee rate: 25 bps of gross.
   * docs/CONTRACTS_SPEC.md:11 (`FEE_BPS = 25`, `BPS = 10_000`) and :27 (`fee = gross * FEE_BPS / BPS`);
   * docs/FEE_SCHEDULE.md section 2 (F-PAY, "floor-rounded") and section 3.
   */
  routerFeeRate: rat(25n, 10_000n),
  routerFeeBps: 25n,
  bps: 10_000n,
  /** docs/FEE_SCHEDULE.md section 2: "floor-rounded"; section 3: `fee = gross * 25 / 10_000` (floor). */
  routerFeeRounding: 'floor',
  /**
   * Solidity evaluates `gross * FEE_BPS` with checked arithmetic (pragma >= 0.8), so a gross whose
   * product exceeds `uint256` reverts. docs/CONTRACTS_SPEC.md:27 gives the expression; the checked
   * overflow follows from the compiler version pinned in packages/contracts/foundry.toml.
   */
  routerFeeMultiplierBps: 25n,
  /** docs/FEE_SCHEDULE.md section 3 and ADR-0013 item 4: gross below 400 base units pays no fee. */
  dustThreshold: 400n,
  /**
   * F-SPONSOR: `max(gasReimbursement x 1.10, 50 bps of amount)` capped at 300 bps
   * (docs/FEE_SCHEDULE.md section 2). Rounding of the 1.10 and 50 bps terms is NOT stated there; the
   * cap is a ceiling on the charge, so it is applied as floor (never above 300 bps). See
   * MATHEMATICAL_INVARIANTS.md "S-ROUND" for the recorded ambiguity.
   */
  sponsorGasMultiplier: rat(110n, 100n),
  sponsorMinRate: rat(50n, 10_000n),
  sponsorCapRate: rat(300n, 10_000n),
  /** docs/FEE_SCHEDULE.md section 3 F-SPONSOR: `relayerFee <= amount - 1`; contract rule `amount > relayerFee`. */
  /**
   * Gas buffer: `bufferWei = ceil(gasLimit * maxFeePerGas * (10_000 + safetyBps) / 10_000)`
   * (docs/CONTRACTS_SPEC.md:59). No router fee applies to the buffer (FEE_SCHEDULE section 3, ADR-0013 item 4).
   */
  bufferRounding: 'ceil',
});
