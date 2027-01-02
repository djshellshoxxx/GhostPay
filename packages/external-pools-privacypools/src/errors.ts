import { ExternalPoolError } from '@ghostpay/external-pools';
import type { Hex } from 'viem';

/** A caught value as short printable text, for reports that reach a UI or a log. */
export const printable = (e: unknown, fallback: string): string => (e instanceof Error ? e.message : fallback).replace(/[^\x20-\x7e]/g, '?').slice(0, 200);

/**
 * A relayer refused over HTTP. Nothing was sent. Only the status, the relayer's upper-case error code and its
 * suggested minimum are kept: the free text echoes request data.
 */
export class RelayerHttpError extends ExternalPoolError {
  public readonly status: number;
  public readonly relayerCode: string | undefined;
  public readonly suggestedMinAmount: bigint | undefined;

  public constructor(status: number, relayerCode?: string, suggestedMinAmount?: bigint) {
    super('RELAYER_REJECTED', `relayer answered HTTP ${String(status)}${relayerCode === undefined ? '' : ` (${relayerCode})`}`);
    this.name = 'RelayerHttpError';
    this.status = status;
    this.relayerCode = relayerCode;
    this.suggestedMinAmount = suggestedMinAmount;
  }
}

/**
 * The withdrawal reached the relayer and may still be mined. It must not be resent automatically: the caller keeps the
 * note as `exiting` and reconciles from chain evidence (`PrivacyPoolsAdapter.noteEvidence`).
 */
export class RelayOutcomeUnknownError extends ExternalPoolError {
  public readonly outcomeUnknown = true;
  /** Hash reported by the relayer, unverified. */
  public readonly txHash: Hex | undefined;

  public constructor(reason: string, txHash?: Hex) {
    super('STATE_UNAVAILABLE', `the relay may or may not have been sent (${reason}); do not resend, check the chain`);
    this.name = 'RelayOutcomeUnknownError';
    this.txHash = txHash;
  }
}

/** The quoted relay fee is above the cap in force. Carries the numbers so a user can raise the cap after seeing them. */
export class RelayFeeAboveCapError extends ExternalPoolError {
  public readonly quotedBps: number;
  public readonly capBps: number;

  public constructor(quotedBps: number, capBps: number) {
    super('FEE_TOO_HIGH', `relayer fee of ${String(quotedBps)} bps exceeds your limit of ${String(capBps)} bps`);
    this.name = 'RelayFeeAboveCapError';
    this.quotedBps = quotedBps;
    this.capBps = capBps;
  }
}

/** The withdrawal amount is below the relayer's minimum. Carries the minimum so the UI can explain it directly. */
export class RelayerBelowMinimumError extends ExternalPoolError {
  public readonly minWithdrawAmount: bigint;

  public constructor(minWithdrawAmount: bigint) {
    super('NOT_SUPPORTED', `amount is below the relayer minimum of ${minWithdrawAmount.toString()}`);
    this.name = 'RelayerBelowMinimumError';
    this.minWithdrawAmount = minWithdrawAmount;
  }
}

/** A relayer quote expired, or could not be replaced under the same terms before it expired. */
export class RelayQuoteExpiredError extends ExternalPoolError {
  public constructor(message: string) {
    super('RELAYER_REJECTED', message);
    this.name = 'RelayQuoteExpiredError';
  }
}
