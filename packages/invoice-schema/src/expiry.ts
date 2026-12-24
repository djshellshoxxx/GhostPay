import { SchemaError } from './errors.js';
import type { Invoice } from './schema.js';

/** Result of {@link checkExpiry}. */
export interface ExpiryStatus {
  /** `now >= invoice.expiresAt`. */
  readonly invoiceExpired: boolean;
  /** `now >= invoice.quote.expiresAt`. */
  readonly quoteExpired: boolean;
  /** Seconds until the invoice expires (0 when expired). */
  readonly secondsRemaining: number;
}

/**
 * Checks invoice and quote expiry against a caller-supplied clock.
 *
 * @remarks Expiry is exclusive: an invoice is valid while `now < expiresAt` and
 * expired at `now === expiresAt`. The clock is injected (unix seconds) so the
 * function is pure and testable; the caller owns clock trust, and a payer's
 * clock can be wrong. Requires a non-negative safe integer.
 *
 * @param invoice Validated invoice.
 * @param nowSeconds Current unix time in whole seconds.
 * @returns Expiry flags and time remaining.
 * @throws {SchemaError} If `nowSeconds` is not a non-negative safe integer.
 * @security Expiry is advisory client-side policy; it is not enforced on-chain (ADR-0003).
 * @testVector expiry-edges
 */
export function checkExpiry(invoice: Invoice, nowSeconds: number): ExpiryStatus {
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0) throw new SchemaError('now');
  if (typeof invoice !== 'object' || invoice === null) throw new SchemaError('$');
  let isInvArray: boolean;
  try {
    isInvArray = Array.isArray(invoice);
  } catch {
    throw new SchemaError('$');
  }
  if (isInvArray) throw new SchemaError('$');

  let expiresAt: unknown;
  try {
    expiresAt = (invoice as { readonly expiresAt?: unknown }).expiresAt;
  } catch {
    throw new SchemaError('expiresAt');
  }
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt < 0) {
    throw new SchemaError('expiresAt');
  }

  let quote: unknown;
  try {
    quote = (invoice as { readonly quote?: unknown }).quote;
  } catch {
    throw new SchemaError('quote');
  }
  if (typeof quote !== 'object' || quote === null) throw new SchemaError('quote');
  let isQuoteArray: boolean;
  try {
    isQuoteArray = Array.isArray(quote);
  } catch {
    throw new SchemaError('quote');
  }
  if (isQuoteArray) throw new SchemaError('quote');

  let quoteExpiresAt: unknown;
  try {
    quoteExpiresAt = (quote as { readonly expiresAt?: unknown }).expiresAt;
  } catch {
    throw new SchemaError('quote.expiresAt');
  }
  if (typeof quoteExpiresAt !== 'number' || !Number.isSafeInteger(quoteExpiresAt) || quoteExpiresAt < 0) {
    throw new SchemaError('quote.expiresAt');
  }
  return {
    invoiceExpired: nowSeconds >= expiresAt,
    quoteExpired: nowSeconds >= quoteExpiresAt,
    secondsRemaining: Math.max(0, expiresAt - nowSeconds),
  };
}
