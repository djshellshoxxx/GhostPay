import { createHash, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseStrictJson } from '@ghostpay/invoice-schema';
import { backupFromText, decodeBackup, defaultCryptoDeps, MAX_BACKUP_TEXT_CHARS, parseHeader, VaultError, type DecodedBackup } from '@ghostpay/ux-vault';
import { createKeystoreApi, createReconciliationApi, createTagArchiveApi, PortableVaultError, type KeystoreFile, type ReconciliationScope, type ReconciliationVaultHandle, type ReconciliationVaultStore, type ArchiveContents, type KeystoreSecrets } from '@ghostpay/ux-vault/portable';
import type { Parsed } from './args.js';
import type { Ctx } from './ctx.js';
import { CliError, failError, MAX_BINARY_BYTES, usageError } from './io.js';
import { readPassphrase, readSecret } from './secrets.js';

export const keystoreApi = createKeystoreApi();
export const reconciliationApi = createReconciliationApi();
export const tagArchiveApi = createTagArchiveApi();
export const KEY_RULE = { label: 'viewing key', minBytes: 32, maxBytes: 32 } as const;
export const sha256Text = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export const sha256Bytes = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
export const decodeText = (bytes: Uint8Array): string => {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw failError('BACKUP_INVALID', 'the backup is not valid UTF-8 or a supported binary archive.'); }
};

/**
 * The deliberate CLI classification of a portable codec failure. Every key listed here has a distinct, stable code;
 * keys not listed are damaged or inconsistent content (BACKUP_INVALID). `backup-data.mapping.test.ts` fails when a
 * key in portable-errors.ts has no expected entry, so a new key cannot silently fall into the default.
 */
export function portableErrorToCli(error: PortableVaultError): CliError {
  const code = error.code;
  switch (code) {
    case 'error.reconciliationVault.thisBackupWouldExceedTheInvoiceRegistrationOrReceiptArchive':
      return failError('RECONCILIATION_ARCHIVE_LIMIT', 'the merged history exceeds the invoice registration or receipt archive limit.');
    case 'error.reconciliationVault.invoiceCapacity':
    case 'error.reconciliationVault.receiptCapacity':
      return failError('RECONCILIATION_ARCHIVE_LIMIT', 'the encrypted history exceeds the invoice registration or receipt archive capacity.');
    case 'error.reconciliationVault.thisBackupWouldExceedTheReconciliationRecordLimit':
      return failError('RECONCILIATION_RECORD_LIMIT', 'the merged history exceeds the observation limit.');
    case 'error.reconciliationVault.currentReconciliationObservationsExceedTheirSafetyLimit':
    case 'error.reconciliationVault.theReconciliationVaultReachedItsInvalidationCapacityAndIsRead':
    case 'error.reconciliationVault.reorgInvalidationWasSavedButItsHistoryReachedTheSafety':
      return failError('RECONCILIATION_RECORD_LIMIT', 'the encrypted history exceeds its observation or invalidation limit.');
    case 'error.reconciliationLedger.theLocalReconciliationLedgerReachedItsStorageLimit':
      return failError('RECONCILIATION_STORAGE_LIMIT', 'the local reconciliation ledger exceeded its storage size limit.');
    case 'error.reconciliationVault.encryptedReconciliationDataExceedsItsSafetyLimit':
    case 'error.reconciliationVault.reconciliationPlaintextExceedsItsSafetyLimit':
      return failError('RECONCILIATION_SIZE_LIMIT', 'the encrypted reconciliation data exceeds its safety size limit.');
    case 'error.keystore.fileTooLarge':
    case 'error.stealthExport.tooLarge':
    case 'error.stealthExport.tooMany':
    case 'error.tagArchive.capacity':
    case 'error.tagArchive.thisArchiveWouldExceedThe20MBLimit':
      return failError('BACKUP_TOO_LARGE', 'the backup exceeds the format limit.');
    case 'error.keystore.unsupportedVersion':
    case 'error.stealthExport.unsupportedVersion':
      return new CliError('unsupported', 'BACKUP_UNSUPPORTED_VERSION', 'this backup requires an unsupported version.');
    case 'error.stealthExport.scopeMismatch':
    case 'error.stealthExport.wrongChain':
      return failError('BACKUP_SCOPE_OR_VERSION', 'backup version or seller/chain scope is incompatible.');
    default:
  }
  // A key naming a newer producer ("...MadeByANewerGhostPay...") is a version refusal, wherever it is raised.
  if (/Newer/.test(code)) return new CliError('unsupported', 'BACKUP_UNSUPPORTED_VERSION', 'this backup requires an unsupported version.');
  if (/wrongPassphrase|authentication|couldNotDecrypt/.test(code))
    return failError('BACKUP_AUTHENTICATION_FAILED', 'backup authentication failed: wrong credentials or modified data.');
  if (/passphraseShort|passphraseWeak/.test(code)) return usageError('BAD_PASSPHRASE', 'the new passphrase does not satisfy the existing backup strength policy.');
  if (/AnotherSellerOrChain|anotherScope|invalidReconciliationScope/i.test(code))
    return failError('BACKUP_SCOPE_OR_VERSION', 'backup version or seller/chain scope is incompatible.');
  return failError('BACKUP_INVALID', 'the encrypted backup or protected contents failed validation.');
}

/** Whether the leading bytes are a GPVB1 address-book text (surrounding whitespace is tolerated, as backupFromText does). */
const startsAsAddressBookText = (bytes: Uint8Array): boolean => new TextDecoder().decode(bytes.subarray(0, 4096)).trimStart().startsWith('GPVB1.');
/** Fields only a seller keystore carries; a JSON object holding any of them is a damaged keystore, not a reconciliation file. */
const KEYSTORE_MARKERS = ['v', 'kdf', 'kdfParams', 'cipher'] as const;

export type BackupInput =
  | { readonly format: 'seller-keystore'; readonly text: string; readonly envelope: KeystoreFile; readonly bytes: Uint8Array }
  | { readonly format: 'reconciliation'; readonly text: string; readonly scope: ReconciliationScope; readonly bytes: Uint8Array }
  | { readonly format: 'tag-archive'; readonly bytes: Uint8Array }
  | { readonly format: 'address-book'; readonly bytes: Uint8Array; readonly blob: Uint8Array };

/** File names and embedded fields never become output paths; only explicit CLI arguments do. */
export function inspectBackup(bytes: Uint8Array): BackupInput {
  if (!(bytes instanceof Uint8Array)) throw failError('BACKUP_INVALID', 'the backup is not valid UTF-8 or a supported binary archive.');
  if (bytes.byteLength > MAX_BINARY_BYTES) throw failError('BACKUP_TOO_LARGE', 'encrypted backup exceeds the format limit.');
  const prefix = new TextDecoder().decode(bytes.subarray(0, 5));
  if (/^GPA[0-9]/.test(prefix) && !prefix.startsWith('GPA1')) throw new CliError('unsupported', 'BACKUP_UNSUPPORTED_VERSION', 'unsupported tag archive version.');
  if (prefix.startsWith('GPVT')) { parseHeader(defaultCryptoDeps(), bytes, 'backup'); return { format: 'address-book', bytes, blob: bytes }; }
  if (prefix.startsWith('GPA1')) {
    tagArchiveApi.inspectArchive(bytes);
    return { format: 'tag-archive', bytes };
  }
  // GPVB1 address-book text has its own format limit (MAX_BACKUP_TEXT_CHARS, well above the reconciliation cap), so it
  // is classified before the reconciliation size check; every other text keeps that cap.
  const addressBookText = startsAsAddressBookText(bytes);
  if (addressBookText ? bytes.byteLength > (MAX_BACKUP_TEXT_CHARS + 1024) * 4 : bytes.byteLength > reconciliationApi.MAX_VAULT_BYTES)
    throw failError('BACKUP_TOO_LARGE', 'encrypted backup exceeds the format limit.');
  const text = decodeText(bytes);
  if (/^GPVB[0-9]+\./.test(text.trim()) && !text.trim().startsWith('GPVB1.')) throw new CliError('unsupported', 'BACKUP_UNSUPPORTED_VERSION', 'unsupported address-book backup version.');
  if (text.trim().startsWith('GPVB1.')) {
    let blob: Uint8Array;
    try { blob = backupFromText(text); }
    catch (error) {
      if (error instanceof VaultError && error.code === 'LIMIT') throw failError('BACKUP_TOO_LARGE', 'encrypted backup exceeds the format limit.');
      throw error;
    }
    parseHeader(defaultCryptoDeps(), blob, 'backup');
    return { format: 'address-book', bytes, blob };
  }
  if (text.length > reconciliationApi.MAX_VAULT_BYTES) throw failError('BACKUP_TOO_LARGE', 'encrypted backup exceeds the format limit.');
  let raw: unknown;
  try { raw = parseStrictJson(text); }
  catch { throw failError('BACKUP_INVALID', 'the backup is not valid UTF-8 or a supported binary archive.'); }
  const object = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  if (object !== undefined) {
    if ((typeof object['v'] === 'number' && Number.isInteger(object['v']) && object['v'] !== 1 && object['format'] === undefined)
      || (object['format'] === 'ghostpay-reconciliation' && typeof object['version'] === 'number' && Number.isInteger(object['version']) && object['version'] !== 1))
      throw new CliError('unsupported', 'BACKUP_UNSUPPORTED_VERSION', 'unsupported encrypted backup version.');
  }
  // Try strict existing codecs. Neither parser decrypts or accepts arbitrary extension fields.
  let keystoreFailure: unknown;
  try { return { format: 'seller-keystore', text, envelope: keystoreApi.validateKeystoreEnvelope(text), bytes }; }
  catch (error) { keystoreFailure = error; /* Reconciliation has a separate exact envelope. */ }
  // Keystore markers mean the file claims to be a seller keystore: report what is wrong with it, never a scope problem.
  if (object !== undefined && KEYSTORE_MARKERS.some(marker => marker in object))
    throw keystoreFailure instanceof PortableVaultError ? portableErrorToCli(keystoreFailure) : failError('BACKUP_INVALID', 'the encrypted backup or protected contents failed validation.');
  const envelope = reconciliationApi.inspectReconciliationEnvelope(text);
  return { format: 'reconciliation', text, scope: { sellerKeyId: envelope.sellerKeyId, chainId: envelope.chainId }, bytes };
}

const outputUnverified = (): CliError => failError('BACKUP_OUTPUT_UNVERIFIED', 'the newly produced encrypted backup could not be decrypted with its passphrase and matched to its source, so nothing was written.');
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.byteLength === b.byteLength && timingSafeEqual(a, b);

/**
 * Decrypts a freshly produced seller keystore with its own passphrase and compares all three keys and the public
 * metadata with the inputs. Structural validation alone cannot detect a corrupt ciphertext, so no output is published
 * before this passes.
 * @throws {CliError} `BACKUP_OUTPUT_UNVERIFIED` on any decryption failure or mismatch; the text never names a secret.
 */
export async function verifyKeystoreOutput(text: string, passphrase: string, expected: KeystoreSecrets, meta: KeystoreFile['meta']): Promise<void> {
  let decrypted: KeystoreSecrets | undefined;
  let matches = false;
  try {
    decrypted = await keystoreApi.decryptKeystore(text, passphrase);
    const produced = keystoreApi.validateKeystoreEnvelope(text).meta;
    matches = sameBytes(decrypted.spendingKey, expected.spendingKey) && sameBytes(decrypted.viewingKey, expected.viewingKey) && sameBytes(decrypted.signingKey, expected.signingKey)
      && produced.metaAddress === meta.metaAddress && produced.signer === meta.signer;
  } catch { /* Any decryption or validation failure leaves matches false. */ }
  finally { if (decrypted !== undefined) { decrypted.spendingKey.fill(0); decrypted.viewingKey.fill(0); decrypted.signingKey.fill(0); } }
  if (!matches) throw outputUnverified();
}

/** Decrypts a freshly encoded tag archive with its own passphrase and compares its records and opaque history with its source. */
export async function verifyTagArchiveOutput(bytes: Uint8Array, passphrase: string, expected: ArchiveContents): Promise<void> {
  let matches = false;
  try { matches = isDeepStrictEqual(await tagArchiveApi.decodeArchive(bytes, passphrase), expected); }
  catch { /* Authentication failure leaves matches false. */ }
  if (!matches) throw outputUnverified();
}

/** Decrypts a freshly created address-book blob with its own passphrase and compares its contacts and source profile. */
export async function verifyAddressBookOutput(blob: Uint8Array, passphrase: string, expected: DecodedBackup): Promise<void> {
  let matches = false;
  try {
    const decoded = await decodeBackup(defaultCryptoDeps(), blob, passphrase);
    matches = isDeepStrictEqual(decoded.book, expected.book) && decoded.sourceProfileId === expected.sourceProfileId;
  } catch { /* Authentication failure leaves matches false. */ }
  if (!matches) throw outputUnverified();
}

export class MemoryReconciliationStore implements ReconciliationVaultStore {
  public constructor(public text: string | null = null) {}
  public read(key: string): Promise<string | null> { void key; return Promise.resolve(this.text); }
  public compareAndSwap(_key: string, expected: string | null, next: string, guard: () => void): Promise<boolean> {
    guard();
    if (this.text !== expected) return Promise.resolve(false);
    this.text = next;
    return Promise.resolve(true);
  }
}

export function withBackupErrors<T>(task: () => Promise<T>): Promise<T> {
  return task().catch((error: unknown) => {
    if (error instanceof CliError) throw error;
    if (error instanceof PortableVaultError) throw portableErrorToCli(error);
    if (error instanceof VaultError) {
      if (error.code === 'DECRYPT_FAILED') throw failError('BACKUP_AUTHENTICATION_FAILED', 'backup authentication failed: wrong credentials or modified data.');
      if (error.code === 'UNSUPPORTED_VERSION') throw new CliError('unsupported', 'BACKUP_UNSUPPORTED_VERSION', 'this backup requires an unsupported version.');
      if (error.code === 'WEAK_PASSWORD') throw usageError('BAD_PASSPHRASE', 'the passphrase does not satisfy the existing backup strength policy.');
      throw failError('BACKUP_INVALID', 'the address-book backup failed validation.');
    }
    throw error;
  });
}

export async function readBackup(ctx: Ctx, a: Parsed, option = 'in'): Promise<BackupInput> {
  const path = a.values.get(option);
  if (path === undefined) throw usageError('MISSING_OPTION', `--${option} is required.`);
  return withBackupErrors(async () => inspectBackup(await ctx.readBytes(path)));
}

/** Existing state is readable history, never independent proof of current chain settlement. */
export async function openReconciliation(ctx: Ctx, a: Parsed, input: Extract<BackupInput, { format: 'reconciliation' }>, imported: boolean): Promise<{ vault: ReconciliationVaultHandle; store: MemoryReconciliationStore }> {
  const key = await readSecret(ctx, a, 'viewing-key', KEY_RULE, true);
  if (key === undefined) throw usageError('SECRET_SOURCE_MISSING', 'a viewing key is required.');
  return openReconciliationWithKey(input, key, imported);
}

export async function openReconciliationWithKey(input: Extract<BackupInput, { format: 'reconciliation' }>, key: Uint8Array, imported: boolean): Promise<{ vault: ReconciliationVaultHandle; store: MemoryReconciliationStore }> {
  const store = new MemoryReconciliationStore(imported ? null : input.text);
  const vault = new reconciliationApi.ReconciliationVault(store, input.scope, () => undefined);
  try {
    await vault.unlock(key);
    if (imported) await vault.activateImport(await vault.previewImport(input.text));
    else await vault.readState();
    return { vault, store };
  } catch (error) { vault.lock(); throw error; }
  finally { key.fill(0); }
}

export type AuthenticatedBackup =
  | { readonly format: 'seller-keystore'; readonly count: number }
  | { readonly format: 'reconciliation'; readonly count: number; readonly invoiceCount: number; readonly receiptCount: number; readonly invalidatedCount: number; readonly readOnly: boolean }
  | { readonly format: 'tag-archive'; readonly count: number; readonly historyCount: number; readonly duplicateCount: number; readonly contents: ArchiveContents }
  | { readonly format: 'address-book'; readonly count: number; readonly decoded: DecodedBackup };

export async function authenticateBackup(ctx: Ctx, a: Parsed, input: BackupInput): Promise<AuthenticatedBackup> {
  return withBackupErrors(async () => {
    if (input.format === 'reconciliation') {
      const { vault } = await openReconciliation(ctx, a, input, false);
      try {
        const state = await vault.readState();
        return { format: input.format, count: state.records.length, invoiceCount: state.invoices.length, receiptCount: state.receipts.length, invalidatedCount: state.records.filter(r => r.evidenceStatus === 'invalidated-after-reorg').length, readOnly: state.readOnly };
      } finally { vault.lock(); }
    }
    const passphrase = await readPassphrase(ctx, a);
    if (input.format === 'seller-keystore') {
      const secrets = await keystoreApi.decryptKeystore(input.text, passphrase);
      try { return { format: input.format, count: 3 }; }
      finally { secrets.spendingKey.fill(0); secrets.viewingKey.fill(0); secrets.signingKey.fill(0); }
    }
    if (input.format === 'tag-archive') {
      // Historical GPA1 writers could save updatedAt < createdAt across clock rollbacks; output verification stays strict.
      const contents = await tagArchiveApi.decodeArchiveForRecovery(input.bytes, passphrase);
      const identities = new Set(contents.records.map(r => `${r.chainId}:${r.payload.stealthAddress}`));
      return { format: input.format, count: identities.size, historyCount: Object.keys(contents.history).length, duplicateCount: contents.records.length - identities.size, contents };
    }
    const decoded = await decodeBackup(defaultCryptoDeps(), input.blob, passphrase);
    return { format: input.format, count: decoded.book.contacts.length, decoded };
  });
}
