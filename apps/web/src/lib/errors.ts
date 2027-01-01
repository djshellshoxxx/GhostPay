import { ChainAdapterError, rpcFailure, type RpcFailure } from '@ghostpay/chain-adapters';
import { GhostPayCryptoError } from '@ghostpay/core-crypto';
import { InvoiceError } from '@ghostpay/invoice-schema';
import { SOURCE_TRANSLATOR } from '../i18n/source';
import type { MessageKey } from '../i18n/catalog';
import type { ArgValue, MessageValues } from '../i18n/message';
import type { Translator } from '../i18n/translator';

/** Store public formatting arguments, never exception details or secret-bearing inputs. */
export interface MessageDescriptor {
  readonly key: MessageKey;
  /** Nested public descriptors stay translatable until the message is actually rendered. */
  readonly values?: Readonly<Record<string, ArgValue | MessageDescriptor>>;
}

function renderDescriptor(message: MessageDescriptor, t: Translator['t']): string {
  const values: MessageValues | undefined = message.values === undefined ? undefined : Object.fromEntries(
    Object.entries(message.values).map(([key, value]) => [
      key, typeof value === 'object' && !(value instanceof Date) ? renderDescriptor(value, t) : value,
    ]),
  );
  return t(message.key, values);
}

/** A typed parser failure with a catalog-backed public message; remains a TypeError. */
export class LocalizedTypeError extends TypeError {
  public constructor(public readonly translation: MessageDescriptor) {
    super(renderDescriptor(translation, SOURCE_TRANSLATOR.t));
    this.name = 'TypeError';
  }
}

/** An error whose message is already safe and written for the end user. */
export class UserFacingError extends Error {
  public readonly translation: MessageDescriptor | undefined;
  public constructor(message: string | MessageDescriptor) {
    super(typeof message === 'string' ? message : renderDescriptor(message, SOURCE_TRANSLATOR.t));
    this.translation = typeof message === 'string' ? undefined : message;
    this.name = 'UserFacingError';
  }
}

/**
 * A prepared payment that is refused before any wallet request because it went stale: its router deadline passed
 * (`deadline`), or its gas-buffer quote expired or no longer covers current gas prices (`buffer`). Nothing was sent and
 * the prepared calldata is never rewritten; the payer must prepare again. The view may offer that only when no wallet
 * request for the payment was ever made or recorded (bug hunt 2026-12-03 #4).
 */
export class PreparedPaymentStaleError extends UserFacingError {
  public readonly kind: 'deadline' | 'buffer';
  public constructor(kind: 'deadline' | 'buffer', message: MessageDescriptor) {
    super(message);
    this.kind = kind;
    this.name = 'PreparedPaymentStaleError';
  }
}

const INVOICE_TEXT: Readonly<Record<string, MessageKey>> = {
  FRAGMENT_FORMAT: 'error.invoice.fragmentFormat',
  FRAGMENT_TOO_LARGE: 'error.invoice.fragmentTooLarge',
  BASE64URL: 'error.invoice.base64url',
  UTF8: 'error.invoice.utf8',
  JSON: 'error.invoice.json',
  SCHEMA: 'error.invoice.schema',
  NON_CANONICAL: 'error.invoice.nonCanonical',
  DECRYPT: 'error.invoice.decrypt',
  SIGNING: 'error.invoice.signing',
  RANDOMNESS: 'error.invoice.randomness',
  UNSUPPORTED: 'error.invoice.unsupported',
  PASSPHRASE: 'error.invoice.passphrase',
  PASSPHRASE_REQUIRED: 'error.invoice.passphraseRequired',
  PASSPHRASE_UNEXPECTED: 'error.invoice.passphraseUnexpected',
  PASSPHRASE_POLICY: 'error.invoice.passphrasePolicy',
  MISSING_SIGNATURE: 'error.invoice.missingSignature',
  NEWER_VERSION: 'error.invoice.newerVersion',
  FORBIDDEN_CHARACTER: 'error.invoice.forbiddenCharacter',
  VERIFICATION_UNAVAILABLE: 'error.invoice.verificationUnavailable',
};

/** A safe render-time value: no arbitrary exception or sensitive cause is retained. */
export type DisplayMessage = string | MessageDescriptor;

/** No retry advice: this also renders while a wallet request is open or a submission's outcome is unknown. */
function transportMessage(failure: RpcFailure): MessageDescriptor {
  switch (failure.kind) {
    case 'timeout': return { key: 'error.rpc.timeout' };
    case 'network': return { key: 'error.rpc.unreachable' };
    case 'unusable': return { key: 'error.rpc.unusable' };
    case 'rate-limited': return { key: 'error.rpc.rateLimited' };
    case 'http': return { key: 'error.rpc.http', values: { status: String(failure.status) } };
  }
}

/** Capture only public diagnostics and formatting arguments for later rendering. */
export function captureUserMessage(error: unknown): DisplayMessage {
  if (error instanceof LocalizedTypeError) return error.translation;
  if (error instanceof UserFacingError) return error.translation ?? error.message;
  if (error instanceof InvoiceError) {
    const key = INVOICE_TEXT[error.code] ?? 'error.invoice.rejected';
    return { key };
  }
  if (error instanceof ChainAdapterError) {
    // RESPONSE_TOO_LARGE is a GhostPay size cap: it stays a safety block that names its code.
    const failure = error.code === 'RPC_FAILURE' ? rpcFailure(error) : undefined;
    return failure === undefined ? { key: 'error.chain', values: { code: error.code } } : transportMessage(failure);
  }
  if (error instanceof GhostPayCryptoError) return { key: 'error.crypto', values: { code: error.code } };
  return { key: 'error.unknown' };
}

/** Render existing trusted copy or a public descriptor with the language current now. */
export function displayMessage(message: DisplayMessage, t: Translator['t'] = SOURCE_TRANSLATOR.t): string {
  if (typeof message === 'string') return message;
  return renderDescriptor(message, t);
}

/** Maps any thrown value to safe user text; raw RPC details, inputs and causes are never rendered. */
export function userMessage(error: unknown, t: Translator['t'] = SOURCE_TRANSLATOR.t): string {
  return displayMessage(captureUserMessage(error), t);
}

// i18n-use: error.chain error.crypto error.invoice.base64url error.invoice.decrypt error.invoice.field error.invoice.forbiddenCharacter error.invoice.fragmentFormat error.invoice.fragmentTooLarge error.invoice.json error.invoice.missingSignature error.invoice.newerVersion error.invoice.nonCanonical error.invoice.passphrase error.invoice.passphrasePolicy error.invoice.passphraseRequired error.invoice.passphraseUnexpected error.invoice.randomness error.invoice.rejected error.invoice.schema error.invoice.signing error.invoice.unsupported error.invoice.utf8 error.invoice.verificationUnavailable error.rpc.http error.rpc.rateLimited error.rpc.timeout error.rpc.unreachable error.rpc.unusable error.unknown
