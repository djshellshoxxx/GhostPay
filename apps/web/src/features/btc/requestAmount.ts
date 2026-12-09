import { parseUnits } from '../../lib/format';

/** 21 million BTC in satoshis; the largest amount a payment request may carry. */
export const MAX_REQUEST_SATS = 2_100_000_000_000_000n;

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
  return sats !== undefined && sats > 0n && sats <= MAX_REQUEST_SATS ? { sats, valid: true } : { sats: undefined, valid: false };
}

/**
 * Zero-only text that can still become a valid amount by typing more digits ('0', '0.', '0.00', ... up to seven
 * decimal zeros). It is still invalid (no amount, no link), but the view waits for blur before calling it an error.
 */
export function isUnfinishedAmount(text: string): boolean {
  return /^0+(?:\.0{0,7})?$/.test(text.trim());
}

