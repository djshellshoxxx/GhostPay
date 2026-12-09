/**
 * Pure, specification-derived independent system model types for GhostPay's
 * supported browser payment and recovery lifecycle (stages 1-12).
 *
 * Isolation rule: imports ZERO production code from `apps/` or `packages/`.
 * Derived strictly from authoritative specifications under `docs/`.
 */

export type SessionMode = 'empty' | 'active' | 'suspended';

export interface ModelKeySet {
  readonly spendingKey: string;
  readonly viewingKey: string;
  readonly signingKey: string;
  readonly metaAddress: string;
  readonly signerPublicKey: string;
}

export interface ModelCustody {
  readonly external: 'none' | 'unverified' | 'verified';
  readonly paymentKeysExternal: boolean;
  readonly vaultRecordId: string | undefined;
  readonly vaultStored: boolean;
  readonly waived: boolean;
}

export interface ModelSession {
  readonly mode: SessionMode;
  readonly revision: number;
  readonly keys: ModelKeySet | undefined;
  readonly custody: ModelCustody | undefined;
}

export interface ModelVaultRecord {
  readonly id: string;
  readonly metaAddress: string;
  readonly signerPublicKey: string;
  readonly passphraseHash: string;
  readonly keys: ModelKeySet;
}

export interface ModelInvoice {
  readonly digest: string;
  readonly chainId: number;
  readonly asset: string;
  readonly grossMinorUnits: bigint;
  readonly feeMinorUnits: bigint;
  readonly netMinorUnits: bigint;
  readonly feePolicy: 'payer_pays' | 'seller_pays';
  readonly metaAddress: string;
  readonly signerPublicKey: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly minimalMetadata: boolean;
  readonly hasMemoOrItems: boolean;
  readonly signatureValid: boolean;
}

export interface ModelDisclosurePending {
  readonly id: string;
  readonly method: 'eth_requestAccounts' | 'wallet_switchEthereumChain' | 'eth_sendTransaction' | 'eth_signTypedData_v4';
  readonly revision: number;
  readonly startedWallMs: number;
  readonly startedMonotonicMs: number;
  readonly observedWallMs: number;
  readonly observedMonotonicMs: number;
  readonly aborted: boolean;
}

export interface ModelDisclosureApproval {
  readonly id: string;
  readonly revision: number;
  readonly approvedWallMs: number;
  readonly approvedMonotonicMs: number;
  readonly observedWallMs: number;
  readonly observedMonotonicMs: number;
  readonly aborted: boolean;
}

export interface ModelWalletAuth {
  readonly mounted: boolean;
  readonly presentationAllowed: boolean;
  readonly revision: number;
  readonly connectedAccount: string | undefined;
  readonly connectedChainId: number | undefined;
  readonly pending: ModelDisclosurePending | undefined;
  readonly lastApproval: ModelDisclosureApproval | undefined;
}

export type AttemptStatus = 'unknown' | 'submitted';

export type AttemptOutcomeClass =
  | 'no-hash'
  | 'not-found'
  | 'pending'
  | 'confirmed'
  | 'reverted'
  | 'replaced'
  | 'nonce-consumed'
  | 'mismatch'
  | 'rpc-error';

export interface ModelAttemptRecord {
  readonly id: string;
  readonly actionKey: string;
  readonly chainId: number;
  readonly account: string;
  readonly kind: 'payment' | 'approval' | 'registry' | 'transaction';
  readonly txDigest: string;
  readonly status: AttemptStatus;
  readonly hash: string | undefined;
  readonly nonce: number | undefined;
  readonly replacements: readonly string[];
  readonly providerInvoked: boolean;
  readonly unsavedReturnedHash: boolean;
  readonly observedOutcome: AttemptOutcomeClass;
}

export type ReconciliationRecordStatus =
  | 'pending-at-scan'
  | 'verified-at-scan'
  | 'unverified-at-scan'
  | 'invalidated-after-reorg';

export interface ModelObservation {
  readonly id: string;
  readonly chainId: number;
  readonly txHash: string;
  readonly stealthAddress: string;
  readonly asset: string;
  readonly netMinorUnits: bigint;
  readonly blockNumber: bigint;
  readonly blockHash: string;
  readonly blockTimestamp: number;
  readonly viaRouter: boolean;
  readonly status: ReconciliationRecordStatus;
  readonly linkedInvoiceDigest: string | undefined;
  readonly lateAccepted: boolean;
}

export interface ModelScannerState {
  readonly checkpointNextBlock: bigint;
  readonly checkpointLastHash: string | undefined;
  readonly persistenceFloor: bigint;
  readonly dualRpcDisagreement: boolean;
}

export interface ModelReceiptRecord {
  readonly invoiceDigest: string;
  readonly chainId: number;
  readonly asset: string;
  readonly amountMinorUnits: bigint;
  readonly txHash: string;
  readonly stealthAddress: string;
  readonly signerPublicKey: string;
  readonly issuedAt: number;
  readonly bound: boolean;
}

export type SweepLockStatus =
  | 'submitted'
  | 'unknown-after-handoff'
  | 'included'
  | 'reverted'
  | 'expired'
  | 'refused'
  | 'replaced';

export interface ModelSweepLock {
  readonly key: string;
  readonly chainId: number;
  readonly owner: string;
  readonly mode: 'direct' | 'relayed';
  readonly nonce: number | undefined;
  readonly expectedHash: string | undefined;
  readonly otherHashes: readonly string[];
  readonly status: SweepLockStatus;
}

export interface ModelClock {
  readonly wallMs: number;
  readonly monotonicMs: number;
}

export interface ModelSystemState {
  readonly clock: ModelClock;
  readonly session: ModelSession;
  readonly persistedVault: ModelVaultRecord | undefined;
  readonly invoices: Readonly<Record<string, ModelInvoice>>;
  readonly walletAuth: ModelWalletAuth;
  readonly attempts: Readonly<Record<string, ModelAttemptRecord>>;
  readonly scanner: ModelScannerState;
  readonly observations: Readonly<Record<string, ModelObservation>>;
  readonly tombstones: number;
  readonly receipts: Readonly<Record<string, ModelReceiptRecord>>;
  readonly sweepLocks: Readonly<Record<string, ModelSweepLock>>;
  readonly sweepJournalBroken: boolean;
  readonly recoveryExports: readonly { readonly stealthAddress: string; readonly chainId: number; readonly reauthenticated: boolean }[];
}

export type ExternalEffectKind =
  | 'wallet_prompt'
  | 'broadcast_tx'
  | 'rpc_read'
  | 'idb_commit'
  | 'storage_write'
  | 'file_download';

export interface ExternalEffect {
  readonly kind: ExternalEffectKind;
  readonly target: string;
  readonly detail?: string;
}

export type SystemAction =
  | { readonly type: 'tick_clock'; readonly deltaWallMs: number; readonly deltaMonotonicMs: number }
  | { readonly type: 'generate_session'; readonly keys: ModelKeySet }
  | { readonly type: 'import_session'; readonly keys: ModelKeySet; readonly paymentKeysExternal: boolean; readonly fullExternal: boolean }
  | { readonly type: 'suspend_session' }
  | { readonly type: 'clear_session' }
  | { readonly type: 'mark_keystore_downloaded' }
  | { readonly type: 'verify_downloaded_backup'; readonly matchesLoaded: boolean }
  | { readonly type: 'waive_backup' }
  | { readonly type: 'save_vault'; readonly vaultId: string; readonly passphraseHash: string; readonly stepUpPassphraseHash?: string | undefined; readonly capturedRevision: number }
  | { readonly type: 'unlock_vault'; readonly passphraseHash: string; readonly replaceUnsavedKeys?: boolean | undefined }
  | { readonly type: 'delete_vault'; readonly expectedVaultId: string; readonly passphraseHash?: string | undefined }
  | { readonly type: 'create_invoice'; readonly invoice: ModelInvoice }
  | { readonly type: 'mount_disclosure'; readonly allowed: boolean }
  | { readonly type: 'set_disclosure_allowed'; readonly allowed: boolean }
  | { readonly type: 'request_disclosure'; readonly id: string; readonly method: ModelDisclosurePending['method'] }
  | { readonly type: 'approve_disclosure'; readonly id: string }
  | { readonly type: 'revoke_disclosure' }
  | { readonly type: 'wallet_connect'; readonly account: string; readonly chainId: number }
  | { readonly type: 'wallet_account_changed'; readonly account: string | undefined }
  | { readonly type: 'wallet_chain_changed'; readonly chainId: number }
  | {
      readonly type: 'begin_payment_attempt';
      readonly id: string;
      readonly invoiceDigest: string;
      readonly actionKey: string;
      readonly txDigest: string;
      readonly approvalId: string;
      readonly invokeProvider: boolean;
      readonly storageFails?: boolean;
    }
  | { readonly type: 'finish_payment_attempt'; readonly id: string; readonly hash: string; readonly persistFails?: boolean }
  | { readonly type: 'retry_unsaved_attempts'; readonly persistFails?: boolean }
  | { readonly type: 'remove_unsent_attempt'; readonly id: string }
  | { readonly type: 'clear_attempt'; readonly id: string; readonly confirmed: boolean }
  | { readonly type: 'record_attempt_nonce'; readonly id: string; readonly nonce: number }
  | { readonly type: 'link_replacement'; readonly id: string; readonly replacementHash: string; readonly sameSenderNonceChain: boolean }
  | { readonly type: 'resolve_attempt_outcome'; readonly id: string; readonly outcome: AttemptOutcomeClass; readonly canonicalBlockMatches: boolean }
  | { readonly type: 'scan_page'; readonly nextBlock: bigint; readonly blockHash: string; readonly dualRpcDisagrees: boolean; readonly observation?: Omit<ModelObservation, 'linkedInvoiceDigest' | 'lateAccepted'> }
  | { readonly type: 'reorg_from'; readonly blockNumber: bigint; readonly canonicalHash: string }
  | { readonly type: 'confirm_reconciliation_match'; readonly observationId: string; readonly invoiceDigest: string; readonly acceptLate?: boolean }
  | { readonly type: 'issue_bound_receipt'; readonly observationId: string; readonly invoiceDigest: string; readonly allowExpiredSettled?: boolean }
  | { readonly type: 'begin_sweep'; readonly key: string; readonly chainId: number; readonly owner: string; readonly mode: 'direct' | 'relayed'; readonly nonce?: number; readonly expectedHash?: string; readonly destinationSafe: boolean; readonly replaceSameNonce?: boolean }
  | { readonly type: 'resolve_sweep'; readonly key: string; readonly status: SweepLockStatus }
  | { readonly type: 'corrupt_sweep_journal' }
  | { readonly type: 'discard_sweep_journal'; readonly confirmedReview: boolean }
  | { readonly type: 'export_stealth_key'; readonly stealthAddress: string; readonly chainId: number; readonly reauthenticated: boolean; readonly targetIsEoa: boolean; readonly keyMatchesAddress: boolean }
  | { readonly type: 'crash_and_restart' };

export interface ModelMutationToggles {
  readonly disableKeySeparation?: boolean;
  readonly disableSuspendedGuard?: boolean;
  readonly disableSoleCopyProtection?: boolean;
  readonly disableVaultStepUpPersistence?: boolean;
  readonly disableDisclosureExpiry?: boolean;
  readonly disableDuplicateAttemptBlock?: boolean;
  readonly disableHashImmutability?: boolean;
  readonly disableClearConfirmation?: boolean;
  readonly disableUnsavedClearGuard?: boolean;
  readonly disableReconciliationReservation?: boolean;
  readonly disableReceiptAmountBinding?: boolean;
  readonly disableSweepBrokenLatch?: boolean;
}

export interface TransitionResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly state: ModelSystemState;
  readonly effects: readonly ExternalEffect[];
}

export type InvariantClassification = 'STRAIGHTFORWARD' | 'FABLE_REVIEW_REQUIRED';

export interface InvariantViolation {
  readonly id: string;
  readonly message: string;
}

export interface FableInvariantEntry {
  readonly id: string;
  readonly title: string;
  readonly classification: 'FABLE_REVIEW_REQUIRED';
  readonly stages: readonly number[];
  readonly summary: string;
  readonly sourceRefs: readonly string[];
}
