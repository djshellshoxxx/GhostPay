import { fail, type DigestPort } from '@ghostpay/settlement-provider';
import { DIGEST_RE, decodeEnvelope, defaultSubtle, encodeEnvelope, exactRecord, isTime, parseJson } from './codec.js';
import { RailgunRecoveryError, recoveryFail } from './errors.js';
import { railgunWalletFingerprint } from './inventory.js';

/**
 * Record that the user re-entered the seed phrase (and passphrase, if any) and the upstream SDK re-derived a 0zk address
 * whose fingerprint equals the inventory's. Clicking "I wrote it down" is not a confirmation.
 *
 * R1 (RG-REC-03): the spend gate accepts only a {@link VerifiedBackupConfirmation}: one returned by
 * {@link confirmRailgunBackup}, by `restoreRailgunWallet` (its report) or by {@link decodeBackupConfirmation} in this
 * process. A plain object with these fields is refused.
 */
export interface MnemonicBackupConfirmation {
  readonly walletFingerprint: string;
  readonly method: 'seed-reentry-fingerprint-match';
  readonly confirmedAt: number;
}

declare const CONFIRMED: unique symbol;
/** A confirmation this module produced after re-deriving the wallet (or decoded from its own envelope). */
export type VerifiedBackupConfirmation = MnemonicBackupConfirmation & { readonly [CONFIRMED]: true };
const confirmedSet = new WeakSet<object>();

/** @returns Whether `v` is the exact object this module produced (look-alikes and copies are not). */
export function isVerifiedBackupConfirmation(v: unknown): v is VerifiedBackupConfirmation {
  return typeof v === 'object' && v !== null && confirmedSet.has(v);
}

function brand(walletFingerprint: string, confirmedAt: number): VerifiedBackupConfirmation {
  const c = Object.freeze({ walletFingerprint, method: 'seed-reentry-fingerprint-match' as const, confirmedAt });
  confirmedSet.add(c);
  return c as VerifiedBackupConfirmation;
}

/**
 * Re-derives the wallet through the adapter and returns its fingerprint.
 * @throws RailgunRecoveryError DERIVATION_FAILED (adapter threw or returned a malformed address), DIGEST_UNAVAILABLE.
 */
export async function deriveWalletFingerprint(port: { deriveRailgunAddress(): Promise<string> }, subtle: DigestPort | null): Promise<string> {
  let address: unknown;
  try {
    address = await port.deriveRailgunAddress();
  } catch {
    return recoveryFail('DERIVATION_FAILED', 'could not re-derive the wallet address');
  }
  try {
    return await railgunWalletFingerprint(address as string, subtle);
  } catch (e) {
    if (e instanceof RailgunRecoveryError && e.reason === 'DIGEST_UNAVAILABLE') throw e;
    return recoveryFail('DERIVATION_FAILED', 're-derived wallet address is malformed');
  }
}

/** Creates a confirmation for a fingerprint already re-derived by this module (restore). Internal. */
export function confirmationFor(walletFingerprint: string, confirmedAt: number): VerifiedBackupConfirmation {
  return brand(walletFingerprint, confirmedAt);
}

/**
 * Seed-phrase backup check (R1, RG-REC-03): the adapter re-derives the 0zk address from the secret the user just
 * re-entered; the fingerprint must equal `walletFingerprint` (the inventory's). This module never sees the secret, so
 * the result is only as true as the adapter's claim that the address came from a re-entered phrase (R2, FV-01).
 * @param args.now Unix seconds, recorded as `confirmedAt`.
 * @throws RailgunRecoveryError WRONG_CREDENTIALS, DERIVATION_FAILED, DIGEST_UNAVAILABLE; SettlementError INVALID_INPUT.
 */
export async function confirmRailgunBackup(args: {
  readonly walletFingerprint: string;
  readonly port: { deriveRailgunAddress(): Promise<string> };
  readonly now: number;
  readonly subtle?: DigestPort | null;
}): Promise<VerifiedBackupConfirmation> {
  if (typeof args !== 'object' || args === null) return fail('INVALID_INPUT', 'backup confirmation arguments must be an object');
  const { walletFingerprint, port, now } = args;
  if (typeof walletFingerprint !== 'string' || !DIGEST_RE.test(walletFingerprint) || typeof port !== 'object' || port === null ||
    typeof port.deriveRailgunAddress !== 'function' || !isTime(now)) {
    return fail('INVALID_INPUT', 'backup confirmation needs a wallet fingerprint, an adapter and a time');
  }
  const fingerprint = await deriveWalletFingerprint(port, args.subtle === undefined ? defaultSubtle() : args.subtle);
  if (fingerprint !== walletFingerprint) recoveryFail('WRONG_CREDENTIALS', 'recovery credentials derive a different wallet; refusing');
  return brand(fingerprint, now);
}

export const BACKUP_CONFIRMATION_FORMAT_TAG = 'ghostpay.railgun-backup-confirmation';
/**
 * R2 (FV-01): default largest age of a backup confirmation the spend gate accepts, 90 days in seconds. Applies whenever
 * `SpendSafeguardPolicy.maxBackupAgeSeconds` is omitted. Owner decision R2-RG-REC-03 (a shorter bound asks for the seed
 * phrase more often, which is its own exposure).
 */
export const DEFAULT_MAX_BACKUP_AGE_SECONDS = 7_776_000;
const BACKUP_CONFIRMATION_VERSION = 1;
const REASONS = { malformed: 'INVENTORY_MALFORMED', integrity: 'INVENTORY_INTEGRITY', version: 'INVENTORY_VERSION_UNSUPPORTED' } as const;
const body = (c: MnemonicBackupConfirmation): string => JSON.stringify({ walletFingerprint: c.walletFingerprint, method: c.method, confirmedAt: c.confirmedAt });

/**
 * Encodes a verified confirmation for storage in the encrypted vault (same envelope layout as the inventory). The
 * digest detects corruption only; authenticity comes from the encrypted store.
 * @throws RailgunRecoveryError BACKUP_UNCONFIRMED (not produced by this module), DIGEST_UNAVAILABLE.
 */
export async function encodeBackupConfirmation(c: VerifiedBackupConfirmation, subtle: DigestPort | null = defaultSubtle()): Promise<Uint8Array> {
  if (!isVerifiedBackupConfirmation(c)) return recoveryFail('BACKUP_UNCONFIRMED', 'backup confirmation was not produced by this module');
  return encodeEnvelope(BACKUP_CONFIRMATION_FORMAT_TAG, BACKUP_CONFIRMATION_VERSION, body(c), subtle);
}

/**
 * Strict decoder for {@link encodeBackupConfirmation} output.
 *
 * @security This decoder authenticates nothing (R2, REG-3 / FV-01): the digest line is unkeyed, the fingerprint is
 *   derivable from the public 0zk address, and anyone who can write well-formed bytes gets a branded confirmation back.
 *   Pass it only bytes read from the same encrypted vault that holds the seed material (whoever can write there can
 *   also replace the inventory). The spend gate bounds the age of every confirmation (`maxBackupAgeSeconds`, default
 *   {@link DEFAULT_MAX_BACKUP_AGE_SECONDS}), so an old copy stops counting; a forged recent `confirmedAt` is not
 *   detected (ACCEPTED-RESIDUAL, owner decision R2-RG-REC-03).
 * @throws RailgunRecoveryError INVENTORY_MALFORMED, INVENTORY_INTEGRITY, INVENTORY_VERSION_UNSUPPORTED, DIGEST_UNAVAILABLE.
 */
export async function decodeBackupConfirmation(raw: Uint8Array, subtle: DigestPort | null = defaultSubtle()): Promise<VerifiedBackupConfirmation> {
  const text = await decodeEnvelope(raw, BACKUP_CONFIRMATION_FORMAT_TAG, BACKUP_CONFIRMATION_VERSION, subtle, REASONS);
  const o = exactRecord(parseJson(text, 'INVENTORY_MALFORMED'), ['walletFingerprint', 'method', 'confirmedAt'], 'INVENTORY_MALFORMED', 'backup confirmation');
  if (typeof o['walletFingerprint'] !== 'string' || !DIGEST_RE.test(o['walletFingerprint']) || o['method'] !== 'seed-reentry-fingerprint-match' || !isTime(o['confirmedAt'])) {
    return recoveryFail('INVENTORY_MALFORMED', 'backup confirmation fields are invalid');
  }
  const plain: MnemonicBackupConfirmation = { walletFingerprint: o['walletFingerprint'], method: 'seed-reentry-fingerprint-match', confirmedAt: o['confirmedAt'] };
  if (body(plain) !== text) recoveryFail('INVENTORY_MALFORMED', 'backup confirmation is not in canonical form');
  return brand(plain.walletFingerprint, plain.confirmedAt);
}
