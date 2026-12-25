import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PortableVaultError, type PortableMessageKey } from '@ghostpay/ux-vault/portable';
import { withBackupErrors } from './backup-data.js';
import { CliError } from './io.js';

/** Every key the portable codecs can raise, read from the source so a new key cannot go unmapped unnoticed. */
const source = readFileSync(fileURLToPath(new URL('../../ux-vault/src/portable-errors.ts', import.meta.url)), 'utf8');
const portableKeys: readonly string[] = [...new Set((source.match(/'error\.[A-Za-z0-9_.]+'/g) ?? []).map(quoted => quoted.slice(1, -1)))];

/**
 * The deliberate CLI code for each portable key. BACKUP_INVALID is listed explicitly, never inherited from the
 * fallback, so a new key has to be classified here. Keys containing "Newer" are resolved by rule (see expectedFor).
 */
const GROUPS: Readonly<Record<string, readonly string[]>> = {
  BACKUP_AUTHENTICATION_FAILED: [
    'error.keystore.wrongPassphraseOrTheKeystoreWasModified',
    'error.reconciliationVault.couldNotDecryptOrValidateTheReconciliationData',
    'error.stealthExport.wrongPassphraseOrModified',
    'error.tagArchive.authentication',
  ],
  BAD_PASSPHRASE: [
    'error.keystore.passphraseShort',
    'error.keystore.passphraseWeak',
  ],
  BACKUP_TOO_LARGE: [
    'error.keystore.fileTooLarge',
    'error.stealthExport.tooLarge',
    'error.stealthExport.tooMany',
    'error.tagArchive.capacity',
    'error.tagArchive.thisArchiveWouldExceedThe20MBLimit',
  ],
  BACKUP_UNSUPPORTED_VERSION: [
    'error.keystore.unsupportedVersion',
    'error.stealthExport.unsupportedVersion',
  ],
  BACKUP_SCOPE_OR_VERSION: [
    'error.stealthExport.scopeMismatch',
    'error.stealthExport.wrongChain',
    'error.reconciliationVault.archivedReceiptHasAnotherScope',
    'error.reconciliationVault.reconciliationRecordHasAnotherScope',
    'error.reconciliationVault.registeredInvoiceHasAnotherScope',
    'error.reconciliationVault.encryptedReconciliationDataBelongsToAnotherSellerOrChainScope',
    'error.reconciliationVault.invalidReconciliationScope',
  ],
  RECONCILIATION_ARCHIVE_LIMIT: [
    'error.reconciliationVault.invoiceCapacity',
    'error.reconciliationVault.receiptCapacity',
    'error.reconciliationVault.thisBackupWouldExceedTheInvoiceRegistrationOrReceiptArchive',
  ],
  RECONCILIATION_RECORD_LIMIT: [
    'error.reconciliationVault.currentReconciliationObservationsExceedTheirSafetyLimit',
    'error.reconciliationVault.theReconciliationVaultReachedItsInvalidationCapacityAndIsRead',
    'error.reconciliationVault.reorgInvalidationWasSavedButItsHistoryReachedTheSafety',
    'error.reconciliationVault.thisBackupWouldExceedTheReconciliationRecordLimit',
  ],
  RECONCILIATION_SIZE_LIMIT: [
    'error.reconciliationVault.reconciliationPlaintextExceedsItsSafetyLimit',
    'error.reconciliationVault.encryptedReconciliationDataExceedsItsSafetyLimit',
  ],
  RECONCILIATION_STORAGE_LIMIT: [
    'error.reconciliationLedger.theLocalReconciliationLedgerReachedItsStorageLimit',
  ],
  BACKUP_INVALID: [
    'error.keystore.invalidFile',
    'error.keystore.invalidKeys',
    'error.keystore.invalidScryptCost',
    'error.keystore.theKeystoreMetadataDoesNotMatchItsIndependentSellerKeys',
    'error.keystore.thisBrowserHasNoWebCryptoSupport',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidAmount',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidAsset',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidBlockHash',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidBlockNumber',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidChain',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidEvidenceSource',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidEvidenceStatus',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidInvoiceDigest',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidLogIndex',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidRecipient',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidTimestamp',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidTransactionHash',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidVersionOrSeller',
    'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidViewTagFlag',
    'error.reconciliationLedger.aLocalLedgerEntryHasUnsupportedFields',
    'error.reconciliationLedger.aLocalLedgerEntryIdentityDoesNotMatchItsEvidence',
    'error.reconciliationLedger.aLocalLedgerEntryIsNotAnObject',
    'error.reconciliationLedger.invoiceDigestMustBeALowercase32ByteHexValue',
    'error.reconciliationLedger.localBrowserStorageIsUnavailable',
    'error.reconciliationLedger.noLegacyPlaintextReconciliationDataIsStored',
    'error.reconciliationLedger.onlyAVerifiedRouterScanMatchWithParsedMetadataCan',
    'error.reconciliationLedger.theCurrentSellerKeyScopeIsInvalid',
    'error.reconciliationLedger.theLedgerTimestampIsInvalid',
    'error.reconciliationLedger.theLegacyLedgerIsReadOnlyUseTheEncryptedReconciliation',
    'error.reconciliationLedger.theLegacyReconciliationDataExceedsItsSafetyLimit',
    'error.reconciliationLedger.theLocalReconciliationLedgerContainsDuplicateEntries',
    'error.reconciliationLedger.theLocalReconciliationLedgerHasAnUnsupportedFormat',
    'error.reconciliationLedger.theLocalReconciliationLedgerHasTooManyRecordsToExport',
    'error.reconciliationLedger.theLocalReconciliationLedgerIsCorruptAndWasNotChanged',
    'error.reconciliationLedger.theLocalReconciliationLedgerIsLargerThanItsSafetyLimit',
    'error.reconciliationLedger.theVerifiedScanRecipientDoesNotMatchItsAnnouncement',
    'error.reconciliationLedger.thisVerifiedScanMatchHasNoTransactionHashAndCannot',
    'error.reconciliationMatch.invalidRegisteredInvoice',
    'error.reconciliationMatch.invalidRegisteredInvoiceAmount',
    'error.reconciliationMatch.invalidRegisteredInvoiceAsset',
    'error.reconciliationMatch.invalidRegisteredInvoiceChain',
    'error.reconciliationMatch.invalidRegisteredInvoiceDigest',
    'error.reconciliationMatch.invalidRegisteredInvoiceNonce',
    'error.reconciliationMatch.invalidRegisteredInvoiceTimeWindow',
    'error.reconciliationMatch.invalidRegisteredInvoiceTimestamp',
    'error.reconciliationMatch.onlyInvoicesWithAFixedTokenAmountCanBeRegistered',
    'error.reconciliationVault.anotherRegisteredInvoiceAlreadyUsesThisNonce',
    'error.reconciliationVault.closeOtherGhostPayTabsToOpenEncryptedReconciliationStorage',
    'error.reconciliationVault.createACurrentImportPreviewBeforeActivation',
    'error.reconciliationVault.duplicateArchivedReceipt',
    'error.reconciliationVault.duplicateReconciliationRecords',
    'error.reconciliationVault.duplicateReconciliationTombstones',
    'error.reconciliationVault.duplicateRegisteredInvoice',
    'error.reconciliationVault.duplicateRegisteredInvoiceNonce',
    'error.reconciliationVault.encryptedReconciliationStorageCouldNotBeRead',
    'error.reconciliationVault.encryptedReconciliationStorageIsUnavailable',
    'error.reconciliationVault.encryptedReconciliationWriteDidNotCommit',
    'error.reconciliationVault.importedHistoryCannotBeMatchedAutomatically',
    'error.reconciliationVault.invalidArchivedReceipt',
    'error.reconciliationVault.invalidArchivedReceiptTimestamp',
    'error.reconciliationVault.invalidCanonicalBlockHash',
    'error.reconciliationVault.invalidEncryptedReconciliationFields',
    'error.reconciliationVault.invalidEncryptedReconciliationFormat',
    'error.reconciliationVault.invalidReconciliationDocumentOrRecordLimit',
    'error.reconciliationVault.invalidReconciliationProvenance',
    'error.reconciliationVault.invalidReconciliationReorgCutoff',
    'error.reconciliationVault.invalidReconciliationReorgCutoffTime',
    'error.reconciliationVault.invalidReconciliationTombstone',
    'error.reconciliationVault.invalidReconciliationViewingKey',
    'error.reconciliationVault.invalidReorgBlock',
    'error.reconciliationVault.invalidReorgObservationScope',
    'error.reconciliationVault.noStoredReconciliationDataToExport',
    'error.reconciliationVault.onlyACurrentUnlinkedVerifiedScanObservationCanBeMatched',
    'error.reconciliationVault.onlyACurrentVerifiedScanObservationCanBeSaved',
    'error.reconciliationVault.onlyAValidSignedReceiptCanBeArchived',
    'error.reconciliationVault.reconciliationDataChangedInAnotherTabReloadAndTryAgain',
    'error.reconciliationVault.reconciliationVaultActionBecameStale',
    'error.reconciliationVault.storedReconciliationDataChangedAndWasNotDiscarded',
    'error.reconciliationVault.storedReconciliationDataChangedWhileDiscardingAndWasNotDiscarded',
    'error.reconciliationVault.storedReconciliationDataIsReadableAndWasNotDiscarded',
    'error.reconciliationVault.theCurrentSellerScopeChanged',
    'error.reconciliationVault.theReconciliationSafetyStateChangedPreviewThisBackupAgainBefore',
    'error.reconciliationVault.theReconciliationVaultIsLocked',
    'error.reconciliationVault.thisHistoricalObservationWasInvalidatedByAReorg',
    'error.reconciliationVault.thisPaymentNoLongerHasASingleExactInvoiceMatch',
    'error.reconciliationVault.thisRecordAlreadyHasADifferentInvoiceAnnotation',
    'error.stealthExport.conflict',
    'error.stealthExport.duplicate',
    'error.stealthExport.invalidAnnouncement',
    'error.stealthExport.invalidChain',
    'error.stealthExport.invalidFile',
    'error.stealthExport.invalidRecord',
    'error.stealthExport.invalidScryptCost',
    'error.stealthExport.invalidTime',
    'error.stealthExport.keyDoesNotMatch',
    'error.stealthExport.masterKeysDoNotMatch',
    'error.stealthExport.mixedChains',
    'error.stealthExport.noWebCrypto',
    'error.stealthExport.unsupportedScheme',
    'error.tagArchive.importCancelled',
    'error.tagArchive.invalidFile',
    'error.tagArchive.invalidScryptCost',
    'error.tagArchive.thisBrowserHasNoWebCryptoSupport',
    'error.tags.invalidAnnouncementId',
    'error.tags.invalidLogIndex',
    'error.tags.invalidStealthAddress',
    'error.tags.invoiceLabelAndNotesMustBeText',
    'error.tags.labelLength',
    'error.tags.labelOrNotesTooLong',
  ],
};

const EXPECTED = new Map<string, string>();
for (const [code, keys] of Object.entries(GROUPS)) for (const key of keys) {
  if (EXPECTED.has(key)) throw new Error(`mapping table lists ${key} twice`);
  EXPECTED.set(key, code);
}
const NEWER_RULE = /Newer/;
const expectedFor = (key: string): string | undefined => NEWER_RULE.test(key) ? 'BACKUP_UNSUPPORTED_VERSION' : EXPECTED.get(key);
const kindOf = (code: string): string => code === 'BAD_PASSPHRASE' ? 'usage' : code === 'BACKUP_UNSUPPORTED_VERSION' ? 'unsupported' : 'fail';
const mapped = async (key: string): Promise<CliError> => {
  const error = await withBackupErrors(() => Promise.reject(new PortableVaultError({ key: key as PortableMessageKey }))).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(CliError);
  return error as CliError;
};

describe('every portable error key has a deliberate CLI mapping', () => {
  it('reads a plausible number of keys from portable-errors.ts', () => {
    expect(portableKeys.length).toBeGreaterThan(100);
    expect(portableKeys).toContain('error.keystore.invalidFile');
  });

  it('has an explicit entry for every key (no silent BACKUP_INVALID default)', () => {
    expect(portableKeys.filter(key => expectedFor(key) === undefined)).toEqual([]);
  });

  it.each(portableKeys)('%s', async (key) => {
    const expected = expectedFor(key);
    expect(expected, `${key} has no explicit expected CLI code`).toBeDefined();
    const error = await mapped(key);
    expect(error.code).toBe(expected);
    expect(error.kind).toBe(kindOf(expected as string));
    expect(error.message).not.toContain('error.');
  });

  it('resolves any key containing "Newer" to an unsupported-version refusal by rule', async () => {
    const error = await mapped('error.reconciliationVault.thisBackupWasMadeByANewerGhostPay');
    expect(error).toMatchObject({ kind: 'unsupported', code: 'BACKUP_UNSUPPORTED_VERSION' });
    expect(error.exitCode).toBe(5);
    expect((await mapped('error.tagArchive.thisArchiveWasMadeByANewerGhostPayAndCannot')).code).toBe('BACKUP_UNSUPPORTED_VERSION');
  });

  it('does not describe single-file capacity errors as a merged history', async () => {
    for (const key of ['error.reconciliationVault.invoiceCapacity', 'error.reconciliationVault.receiptCapacity']) {
      const error = await mapped(key);
      expect(error.code).toBe('RECONCILIATION_ARCHIVE_LIMIT');
      expect(error.message).not.toMatch(/merged/i);
    }
    expect((await mapped('error.reconciliationVault.thisBackupWouldExceedTheInvoiceRegistrationOrReceiptArchive')).message).toMatch(/merged history/);
  });

  it('keeps BACKUP_INVALID only as the last resort for a key the table has never seen', async () => {
    const error = await mapped('error.futureCodec.somethingNobodyClassified');
    expect(error).toMatchObject({ kind: 'fail', code: 'BACKUP_INVALID' });
  });
});
