import type { MessageKey } from '../../../i18n/catalog';
import type { BalanceLine, ComposeCheck, ComposeOperation, InputProblem, LockReason, OperationBlock, RecoveryReasonCode, Refusal, UnavailableReason } from '../contract';

export type VaultProblem = Extract<Refusal, { readonly why: 'vault' }>['code'];

/*
 * One text for each code of the contract. The text of a payment, a fee, an eligibility or a restore is not here: it comes with
 * the views of the settlement package.
 */
// i18n-use: railgun.unavailable.noRuntime railgun.unavailable.runtimeMismatch railgun.unavailable.noConfig railgun.unavailable.configInvalid railgun.unavailable.notApproved railgun.unavailable.noStorage
export const UNAVAILABLE_TEXT: Readonly<Record<UnavailableReason, MessageKey>> = {
  'no-runtime': 'railgun.unavailable.noRuntime',
  'runtime-mismatch': 'railgun.unavailable.runtimeMismatch',
  'no-config': 'railgun.unavailable.noConfig',
  'config-invalid': 'railgun.unavailable.configInvalid',
  'not-approved': 'railgun.unavailable.notApproved',
  'no-storage': 'railgun.unavailable.noStorage',
};

// i18n-use: railgun.vault.wrongPassphrase railgun.vault.weakPassphrase railgun.vault.noVault railgun.vault.vaultExists railgun.vault.corrupt railgun.vault.newerVersion
// i18n-use: railgun.vault.conflict railgun.vault.quota railgun.vault.writeFailed railgun.vault.locked railgun.vault.unavailable railgun.vault.restoreRequired
export const VAULT_TEXT: Readonly<Record<VaultProblem, MessageKey>> = {
  'wrong-passphrase': 'railgun.vault.wrongPassphrase',
  'weak-passphrase': 'railgun.vault.weakPassphrase',
  'no-vault': 'railgun.vault.noVault',
  'vault-exists': 'railgun.vault.vaultExists',
  corrupt: 'railgun.vault.corrupt',
  'newer-version': 'railgun.vault.newerVersion',
  conflict: 'railgun.vault.conflict',
  quota: 'railgun.vault.quota',
  'write-failed': 'railgun.vault.writeFailed',
  locked: 'railgun.vault.locked',
  unavailable: 'railgun.vault.unavailable',
  'restore-required': 'railgun.vault.restoreRequired',
};

// i18n-use: railgun.lockReason.tooManyWords railgun.lockReason.runtimeStopped railgun.lockReason.tabLockLost
export const LOCKED_TEXT: Readonly<Record<VaultProblem | LockReason, MessageKey>> = {
  ...VAULT_TEXT,
  'too-many-word-attempts': 'railgun.lockReason.tooManyWords',
  'runtime-stopped': 'railgun.lockReason.runtimeStopped',
  'tab-lock-lost': 'railgun.lockReason.tabLockLost',
};

type FixedRefusal = Exclude<Refusal['why'], 'input' | 'vault' | 'error' | 'disposed'>;
// i18n-use: railgun.refusal.notAllowed railgun.refusal.busy railgun.refusal.stale railgun.refusal.cancelled railgun.refusal.locked
export const REFUSAL_TEXT: Readonly<Record<FixedRefusal, MessageKey>> = {
  'not-allowed': 'railgun.refusal.notAllowed',
  busy: 'railgun.refusal.busy',
  stale: 'railgun.refusal.stale',
  cancelled: 'railgun.refusal.cancelled',
  locked: 'railgun.refusal.locked',
};

// i18n-use: railgun.input.wordsMalformed railgun.input.wordsWrong railgun.input.fieldsInvalid railgun.input.invoiceMissing railgun.input.invoiceInvalid railgun.input.invoicePassphraseNeeded
// i18n-use: railgun.input.invoicePassphraseWrong railgun.input.invoiceWrongChain railgun.input.invoiceWrongToken railgun.input.invoiceAlreadyUsed railgun.input.sessionMissing railgun.input.signerMismatch railgun.input.walletNotConnected
// i18n-use: railgun.input.walletRefused railgun.input.walletWrongChain railgun.input.operationBlocked railgun.input.noSepoliaRpc
export const INPUT_TEXT: Readonly<Record<InputProblem, MessageKey>> = {
  'words-malformed': 'railgun.input.wordsMalformed',
  'words-wrong': 'railgun.input.wordsWrong',
  'fields-invalid': 'railgun.input.fieldsInvalid',
  'invoice-missing': 'railgun.input.invoiceMissing',
  'invoice-invalid': 'railgun.input.invoiceInvalid',
  'invoice-passphrase-needed': 'railgun.input.invoicePassphraseNeeded',
  'invoice-passphrase-wrong': 'railgun.input.invoicePassphraseWrong',
  'invoice-unavailable': 'error.invoice.verificationUnavailable',
  'invoice-wrong-chain': 'railgun.input.invoiceWrongChain',
  'invoice-wrong-token': 'railgun.input.invoiceWrongToken',
  'invoice-already-used': 'railgun.input.invoiceAlreadyUsed',
  'session-missing': 'railgun.input.sessionMissing',
  'signer-mismatch': 'railgun.input.signerMismatch',
  'wallet-not-connected': 'railgun.input.walletNotConnected',
  'wallet-refused': 'railgun.input.walletRefused',
  'wallet-wrong-chain': 'railgun.input.walletWrongChain',
  'operation-blocked': 'railgun.input.operationBlocked',
  'no-sepolia-rpc': 'railgun.input.noSepoliaRpc',
};

// i18n-use: railgun.block.backupNotCurrent railgun.block.journalLost railgun.block.restoreUnfinished railgun.block.storageReadOnly railgun.block.recordsUnreadable
// i18n-use: railgun.block.paymentOpen railgun.block.runtimeNotReady railgun.block.notApproved railgun.block.feesBlocked railgun.block.notEligible
export const BLOCK_TEXT: Readonly<Record<OperationBlock | 'wallet-not-connected' | 'fees-blocked' | 'not-eligible', MessageKey>> = {
  'backup-not-current': 'railgun.block.backupNotCurrent',
  'journal-lost': 'railgun.block.journalLost',
  'restore-unfinished': 'railgun.block.restoreUnfinished',
  'storage-read-only': 'railgun.block.storageReadOnly',
  'records-unreadable': 'railgun.block.recordsUnreadable',
  'payment-open': 'railgun.block.paymentOpen',
  'runtime-not-ready': 'railgun.block.runtimeNotReady',
  'not-approved': 'railgun.block.notApproved',
  'wallet-not-connected': 'railgun.input.walletNotConnected',
  'fees-blocked': 'railgun.block.feesBlocked',
  'not-eligible': 'railgun.block.notEligible',
};

// i18n-use: railgun.recovery.engineEmpty railgun.recovery.engineCorrupt railgun.recovery.rolledBack railgun.recovery.anchorMissing railgun.recovery.restoreRequired railgun.recovery.unresolved railgun.recovery.walletUnseen railgun.recovery.importUnfinished
export const RECOVERY_TEXT: Readonly<Record<RecoveryReasonCode, MessageKey>> = {
  'engine-empty': 'railgun.recovery.engineEmpty',
  'engine-corrupt': 'railgun.recovery.engineCorrupt',
  'rolled-back': 'railgun.recovery.rolledBack',
  'anchor-missing': 'railgun.recovery.anchorMissing',
  'restore-required': 'railgun.recovery.restoreRequired',
  unresolved: 'railgun.recovery.unresolved',
  'wallet-unseen': 'railgun.recovery.walletUnseen',
  'import-unfinished': 'railgun.recovery.importUnfinished',
};

// i18n-use: railgun.bucket.spendable railgun.bucket.shieldPending railgun.bucket.shieldBlocked railgun.bucket.proofSubmitted railgun.bucket.missingInternal railgun.bucket.missingExternal railgun.bucket.spent
export const BUCKET_TEXT: Readonly<Record<BalanceLine['bucket'], MessageKey>> = {
  Spendable: 'railgun.bucket.spendable',
  ShieldPending: 'railgun.bucket.shieldPending',
  ShieldBlocked: 'railgun.bucket.shieldBlocked',
  ProofSubmitted: 'railgun.bucket.proofSubmitted',
  MissingInternalPOI: 'railgun.bucket.missingInternal',
  MissingExternalPOI: 'railgun.bucket.missingExternal',
  Spent: 'railgun.bucket.spent',
};

// i18n-use: railgun.recipient.missing railgun.recipient.not0zk railgun.recipient.not0x error.sweep.theDestinationMustNotBeATokenContract railgun.recipient.wrongChain
export const RECIPIENT_TEXT: Readonly<Record<Exclude<ComposeCheck['recipient'], 'ok'>, MessageKey>> = {
  missing: 'railgun.recipient.missing',
  'not-0zk': 'railgun.recipient.not0zk',
  'not-0x': 'railgun.recipient.not0x',
  'token-contract': 'error.sweep.theDestinationMustNotBeATokenContract', // the same words as the sweep
  'wrong-chain': 'railgun.recipient.wrongChain',
};

// i18n-use: railgun.h.deposit railgun.h.transfer railgun.h.withdrawal
export const OP_TITLE: Readonly<Record<ComposeOperation, MessageKey>> = {
  deposit: 'railgun.h.deposit',
  'private-transfer': 'railgun.h.transfer',
  withdrawal: 'railgun.h.withdrawal',
};
// i18n-use: railgun.op.deposit railgun.op.transfer railgun.op.withdrawal
export const OP_TEXT: Readonly<Record<ComposeOperation, MessageKey>> = {
  deposit: 'railgun.op.deposit',
  'private-transfer': 'railgun.op.transfer',
  withdrawal: 'railgun.op.withdrawal',
};
