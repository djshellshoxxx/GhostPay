/**
 * Pure, specification-derived independent system model types for GhostPay's
 * supported browser payment and recovery lifecycle (stages 1-12).
 *
 * Isolation rule: imports ZERO production code from `apps/` or `packages/`.
 * Derived strictly from authoritative specifications under `docs/` and
 * `docs/handoffs/GP-SYSTEM-INVARIANTS/FABLE_RESOLUTION.md` (MR-01..MR-16).
 */

export type SessionMode = 'empty' | 'active' | 'suspended';

export interface ModelKeySet {
  readonly spendingKey: string;
  readonly viewingKey: string;
  readonly signingKey: string;
  readonly metaAddress: string;
  readonly signerPublicKey: string;
}

/**
 * MR-02: Session custody split into cryptographic/local authority vs tab-local cache.
 * Shared durable vault state lives separately on `ModelSystemState.persistedVault`.
 */
export interface ModelCustodyAuthority {
  readonly external: 'none' | 'unverified' | 'verified';
  readonly paymentKeysExternal: boolean;
  /** Sticky L1-02 requirement set when keys originated from or were saved to a vault. */
  readonly vaultStepUpRecordId: string | undefined;
  readonly waived: boolean;
}

export interface ModelCustodyCache {
  readonly vaultRecordId: string | undefined;
  readonly vaultStored: boolean;
}

export interface ModelCustody {
  readonly authority: ModelCustodyAuthority;
  readonly cache: ModelCustodyCache;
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

/** MR-09: In-flight async scrypt/IDB unlock window (enables interleaving cross-tab delete/session swap). */
export interface ModelPendingVaultUnlock {
  readonly id: string;
  readonly vaultRecordId: string;
  readonly passphraseHash: string;
  readonly capturedRevision: number;
  readonly replaceUnsavedKeys: boolean;
}

/** MR-09: In-flight async save window between putIfEmpty snapshot and IDB commit. */
export interface ModelPendingVaultSave {
  readonly id: string;
  readonly vaultId: string;
  readonly passphraseHash: string;
  readonly stepUpPassphraseHash?: string | undefined;
  readonly capturedRevision: number;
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

/** MR-01: Pure chain-observation input for reference `resolveSubmittedModel`. */
export type ModelTxRpcObservation =
  | 'missing'
  | 'pending-same-digest'
  | 'pending-mismatch'
  | 'confirmed-canonical'
  | 'reverted-canonical'
  | 'confirmed-noncanonical'
  | 'reverted-noncanonical'
  | 'rpc-error';

export type ModelAccountNonceRelation = 'unknown' | 'le-nonce' | 'gt-nonce';

export type ModelReplacementObservation =
  | 'missing'
  | 'pending-same-call'
  | 'pending-different-call'
  | 'confirmed-same-call'
  | 'confirmed-different-call'
  | 'reverted-same-call'
  | 'reverted-different-call'
  | 'confirmed-noncanonical'
  | 'reverted-noncanonical'
  | 'rpc-error';

export interface ModelReplacementInput {
  readonly hash: string;
  readonly obs: ModelReplacementObservation;
}

export interface ModelResolveSubmittedInput {
  readonly original: ModelTxRpcObservation;
  readonly nonceKnown: boolean;
  readonly accountNonceRelation: ModelAccountNonceRelation;
  readonly replacements: readonly ModelReplacementInput[];
}

export type ModelResolveSubmittedResult =
  | { readonly state: 'no-hash' | 'confirmed' | 'reverted' | 'mismatch' | 'not-found' | 'rpc-error' }
  | { readonly state: 'pending'; readonly reorged: boolean }
  | { readonly state: 'nonce-consumed' }
  | {
      readonly state: 'replaced';
      readonly hash: string;
      readonly kind: 'same-call' | 'different-call' | 'unknown-call';
      readonly outcomeState: 'confirmed' | 'reverted' | 'pending';
    };

export interface ModelAttemptRecord {
  readonly id: string;
  readonly actionKey: string;
  readonly chainId: number;
  readonly account: string;
  readonly kind: 'payment' | 'approval' | 'registry' | 'transaction';
  readonly txDigest: string;
  readonly status: AttemptStatus;
  /** MR-05: Committed status in durable IDB (`unknown` while returned hash awaits save). */
  readonly durableStatus: AttemptStatus;
  readonly hash: string | undefined;
  readonly nonce: number | undefined;
  readonly replacements: readonly string[];
  readonly providerInvoked: boolean;
  readonly unsavedReturnedHash: boolean;
  readonly observedOutcome: AttemptOutcomeClass;
  readonly reorged?: boolean;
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
  /** MR-08: Needed by replayable pin computation (verified-router-scan vs indirect/other). */
  readonly verifiedRouterEvidence?: boolean;
}

/** MR-08: Explicit scanner pin, `!resumed` floor clamp, anchorless cursor, and LATE-M1 vault readability. */
export interface ModelScannerState {
  readonly checkpointNextBlock: bigint;
  readonly checkpointLastHash: string | undefined;
  readonly anchorless: boolean;
  readonly persistenceFloor: bigint;
  readonly pinnedRetryBlock: bigint | undefined;
  readonly resumed: boolean;
  readonly reconciliationVaultUnreadable: boolean;
  readonly dualRpcDisagreement: boolean;
}

export interface ModelReceiptRecord {
  readonly invoiceDigest: string;
  readonly observationId: string;
  readonly chainId: number;
  readonly asset: string;
  readonly amountMinorUnits: bigint;
  readonly txHash: string;
  readonly stealthAddress: string;
  readonly metaAddress: string;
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
  /** Shared durable vault record (`shared`). */
  readonly persistedVault: ModelVaultRecord | undefined;
  readonly pendingVaultUnlock: ModelPendingVaultUnlock | undefined;
  readonly pendingVaultSave: ModelPendingVaultSave | undefined;
  readonly invoices: Readonly<Record<string, ModelInvoice>>;
  readonly walletAuth: ModelWalletAuth;
  readonly attempts: Readonly<Record<string, ModelAttemptRecord>>;
  readonly scanner: ModelScannerState;
  readonly observations: Readonly<Record<string, ModelObservation>>;
  readonly tombstones: number;
  readonly receipts: Readonly<Record<string, ModelReceiptRecord>>;
  /** Shared durable sweep lock journal (`sweepStore`). */
  readonly sweepLocks: Readonly<Record<string, ModelSweepLock>>;
  /** MR-03/04: Tab-local sweep mirror cache (can lag shared `sweepLocks` pre-WP-1). */
  readonly sweepTabLocks: Readonly<Record<string, ModelSweepLock>>;
  readonly sweepTabMirrorStale: boolean;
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
  | { readonly type: 'begin_save_vault'; readonly opId: string; readonly vaultId: string; readonly passphraseHash: string; readonly stepUpPassphraseHash?: string | undefined; readonly capturedRevision: number }
  | { readonly type: 'finish_save_vault'; readonly opId: string }
  | { readonly type: 'unlock_vault'; readonly passphraseHash: string; readonly replaceUnsavedKeys?: boolean | undefined }
  | { readonly type: 'begin_unlock_vault'; readonly opId: string; readonly passphraseHash: string; readonly replaceUnsavedKeys?: boolean | undefined }
  | { readonly type: 'finish_unlock_vault'; readonly opId: string; readonly verifyVaultPresentAtFinish?: boolean }
  | { readonly type: 'delete_vault'; readonly expectedVaultId: string; readonly passphraseHash?: string | undefined; readonly crossTab?: boolean }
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
  | { readonly type: 'resolve_submitted_chain'; readonly id: string; readonly chainView: ModelResolveSubmittedInput }
  | {
      readonly type: 'scan_page';
      readonly nextBlock: bigint;
      readonly blockHash: string;
      readonly dualRpcDisagrees: boolean;
      readonly resumed?: boolean;
      readonly anchorlessReload?: boolean;
      readonly finalizedThrough?: bigint;
      readonly observation?: Omit<ModelObservation, 'linkedInvoiceDigest' | 'lateAccepted'>;
    }
  | { readonly type: 'set_reconciliation_vault_unreadable'; readonly unreadable: boolean }
  | { readonly type: 'reload_scanner_cursor'; readonly uppercaseBlockHashDropped: boolean }
  | { readonly type: 'reorg_from'; readonly blockNumber: bigint; readonly canonicalHash: string }
  | { readonly type: 'confirm_reconciliation_match'; readonly observationId: string; readonly invoiceDigest: string; readonly acceptLate?: boolean }
  | { readonly type: 'issue_bound_receipt'; readonly observationId: string; readonly invoiceDigest: string; readonly windowMode?: 'wall-clock' | 'block-time' }
  | { readonly type: 'begin_sweep'; readonly key: string; readonly chainId: number; readonly owner: string; readonly mode: 'direct' | 'relayed'; readonly nonce?: number; readonly expectedHash?: string; readonly destinationSafe: boolean; readonly replaceSameNonce?: boolean; readonly mirrorLag?: boolean }
  | { readonly type: 'resolve_sweep'; readonly key: string; readonly status: SweepLockStatus }
  | { readonly type: 'sync_sweep_mirror' }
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
  readonly disablePendingDisclosureClockGuard?: boolean;
  readonly disableDuplicateAttemptBlock?: boolean;
  readonly disableHashImmutability?: boolean;
  readonly disableClearConfirmation?: boolean;
  readonly disableUnsavedClearGuard?: boolean;
  readonly disablePostCrashInvokedProtection?: boolean;
  readonly disableReconciliationReservation?: boolean;
  readonly disableReceiptAmountBinding?: boolean;
  readonly disableLateReceiptRefusal?: boolean;
  readonly disableScannerReorgPinClamp?: boolean;
  readonly disableSweepBrokenLatch?: boolean;
  readonly disableSweepBrokenResolveGuard?: boolean;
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
  readonly resolutionStatus: string;
  readonly stages: readonly number[];
  readonly summary: string;
  readonly sourceRefs: readonly string[];
}
