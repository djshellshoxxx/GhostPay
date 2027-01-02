/** Adapter and provider errors as catalog messages. Their own text is never shown: it can echo untrusted input. */
import { ExternalPoolError, type ExternalPoolErrorCode } from '@ghostpay/external-pools';
import { RelayOutcomeUnknownError, RelayQuoteExpiredError, RelayerBelowMinimumError, RelayerHttpError, TxNotSentError } from '@ghostpay/external-pools-privacypools';
import type { MessageKey } from '../../i18n/catalog';
import { UserFacingError, type MessageDescriptor } from '../../lib/errors';
import { NotSentError } from './sender';

/** The pool services may not be contacted directly. Thrown before the request it refuses leaves. */
export class PrivatePathError extends ExternalPoolError {
  public constructor() {
    super('ROUTE_NOT_AVAILABLE', 'Settings require the private path');
  }
}

const BY_CODE: Partial<Record<ExternalPoolErrorCode, MessageKey>> = {
  VAULT_BAD_PASSPHRASE: 'privacyPools.error.password',
  VAULT_CORRUPT: 'privacyPools.error.vault',
  MANIFEST_MISMATCH: 'privacyPools.error.deployment',
  MANIFEST_INVALID: 'privacyPools.error.deployment',
  CODE_HASH_MISMATCH: 'privacyPools.error.deployment',
  SDK_OUTPUT_REJECTED: 'privacyPools.error.deployment',
  ARTIFACT_HASH_MISMATCH: 'privacyPools.error.artifactHash',
  PROOF_INVALID: 'privacyPools.error.proof',
  ASP_UNAVAILABLE: 'privacyPools.error.asp',
  STATE_UNAVAILABLE: 'privacyPools.error.state',
  NOT_SUPPORTED: 'privacyPools.error.unsupported',
  PRECOMMITMENT_EXHAUSTED: 'privacyPools.error.noIndex',
  ACK_REQUIRED: 'privacyPools.error.needBackup',
  NOTE_STATE: 'privacyPools.error.earlier',
  SCOPE_INCOMPLETE: 'privacyPools.error.scopeIncomplete',
  KEY_REQUIRED_FOR_NOTE: 'privacyPools.error.noSeed',
  RELAYER_REJECTED: 'privacyPools.error.relayer',
  RELAYER_SCHEMA_DRIFT: 'privacyPools.error.relayer',
  RELAYER_NOT_ALLOWED: 'privacyPools.error.relayer',
  FEE_TOO_HIGH: 'privacyPools.error.relayer',
};

/** While reading a backup, a damaged file or wrong password is about that file, not the vault in this browser. */
export function backupFileError(e: unknown): never {
  if (e instanceof ExternalPoolError && (e.code === 'VAULT_CORRUPT' || e.code === 'VAULT_BAD_PASSPHRASE')) {
    throw new UserFacingError({ key: 'privacyPools.error.backup' });
  }
  throw e;
}

/** An export is unsupported only when the vault does not fit in one backup file. */
export function backupExportError(e: unknown): never {
  if (e instanceof ExternalPoolError && e.code === 'NOT_SUPPORTED') throw new UserFacingError({ key: 'privacyPools.error.backupTooLarge' });
  throw e;
}

export function poolMessage(e: unknown): MessageDescriptor {
  if (e instanceof NotSentError) return e.translation;
  if (e instanceof UserFacingError && e.translation !== undefined) return e.translation;
  if (e instanceof TxNotSentError) return { key: 'privacyPools.error.notSent' };
  if (e instanceof RelayOutcomeUnknownError) return { key: 'privacyPools.error.relayUnknown' };
  if (e instanceof PrivatePathError) return { key: 'privacyPools.error.privatePath' };
  if (e instanceof RelayerBelowMinimumError) return { key: 'privacyPools.error.relayerMinimum' };
  if (e instanceof RelayQuoteExpiredError) return { key: 'privacyPools.error.quoteExpired' };
  if (e instanceof RelayerHttpError && e.suggestedMinAmount !== undefined) return { key: 'privacyPools.error.relayerMinimum' };
  if (e instanceof ExternalPoolError) return { key: BY_CODE[e.code] ?? 'privacyPools.error.generic' };
  return { key: 'privacyPools.error.generic' };
}
