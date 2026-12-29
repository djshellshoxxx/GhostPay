import { MAX_MONEY_SATS } from '@ghostpay/btc-silent-payments';
import { parseUnits } from '../../lib/format';

export interface RequestAmount {
  /** Whole satoshis, or undefined when no amount was typed (or it is unusable). */
  readonly sats: bigint | undefined;
  /** False when text was typed that is not a usable amount. The caller must then show an error and no link. */
  readonly valid: boolean;
}

/**
 * Strictly parses the optional amount (BTC) of a receive request: a plain decimal with at most 8 places, from 1 sat to
 * the 21M supply. Never rounds, never reads hex, binary, exponent or comma forms, never falls back silently.
 */
export function parseRequestAmount(text: string): RequestAmount {
  if (text.trim() === '') return { sats: undefined, valid: true };
  const sats = parseUnits(text, 8);
  return sats !== undefined && sats > 0n && sats <= MAX_MONEY_SATS ? { sats, valid: true } : { sats: undefined, valid: false };
}
