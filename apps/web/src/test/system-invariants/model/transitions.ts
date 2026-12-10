/**
 * Pure specification-derived transition system for GhostPay's 12-stage
 * client-side privacy payment and recovery lifecycle.
 *
 * No production module is imported here. Every guard models an authoritative
 * specification requirement (docs/specs/, docs/product/, docs/engineering/).
 */

import type {
  ExternalEffect,
  ModelAttemptRecord,
  ModelInvoice,
  ModelKeySet,
  ModelMutationToggles,
  ModelObservation,
  ModelReceiptRecord,
  ModelSweepLock,
  ModelSystemState,
  SystemAction,
  TransitionResult,
} from './types';

export const MODEL_DISCLOSURE_TTL_MS = 120_000;
export const MODEL_MAX_ATTEMPTS = 128;
export const MODEL_MAX_REPLACEMENTS = 8;
export const MODEL_MAX_SWEEP_OTHER_HASHES = 3;
export const MODEL_MAX_TOMBSTONES = 2_000;

export function createInitialModelState(initialWallMs = 1_750_000_000_000): ModelSystemState {
  return {
    clock: { wallMs: initialWallMs, monotonicMs: 0 },
    session: { mode: 'empty', revision: 0, keys: undefined, custody: undefined },
    persistedVault: undefined,
    invoices: {},
    walletAuth: {
      mounted: false,
      presentationAllowed: false,
      revision: 0,
      connectedAccount: undefined,
      connectedChainId: undefined,
      pending: undefined,
      lastApproval: undefined,
    },
    attempts: {},
    scanner: {
      checkpointNextBlock: 0n,
      checkpointLastHash: undefined,
      persistenceFloor: 0n,
      dualRpcDisagreement: false,
    },
    observations: {},
    tombstones: 0,
    receipts: {},
    sweepLocks: {},
    sweepJournalBroken: false,
    recoveryExports: [],
  };
}

export function hasRecoverableCopyForUnlock(state: ModelSystemState): boolean {
  const custody = state.session.custody;
  return custody?.external === 'verified' ||
    (custody?.vaultStored === true && custody.vaultRecordId !== undefined && state.persistedVault?.id === custody.vaultRecordId);
}

export function isUnresolvedSweepStatus(status: ModelSweepLock['status']): boolean {
  return status === 'submitted' || status === 'unknown-after-handoff';
}

function refuse(state: ModelSystemState, reason: string, effects: readonly ExternalEffect[] = []): TransitionResult {
  return { ok: false, reason, state, effects };
}

function accept(state: ModelSystemState, effects: readonly ExternalEffect[] = []): TransitionResult {
  return { ok: true, state, effects };
}

function keysArePairwiseDistinct(k: ModelKeySet): boolean {
  return k.spendingKey !== k.viewingKey && k.signingKey !== k.spendingKey && k.signingKey !== k.viewingKey;
}

function isApprovalValid(state: ModelSystemState, approvalId: string, toggles: ModelMutationToggles): boolean {
  const { walletAuth, clock } = state;
  const a = walletAuth.lastApproval;
  if (a === undefined || a.id !== approvalId || a.aborted) return false;
  if (!walletAuth.mounted || !walletAuth.presentationAllowed) return false;
  if (a.revision !== walletAuth.revision) return false;
  if (toggles.disableDisclosureExpiry === true) return true;
  if (clock.wallMs < a.observedWallMs || clock.monotonicMs < a.observedMonotonicMs) return false;
  if (clock.wallMs - a.approvedWallMs >= MODEL_DISCLOSURE_TTL_MS) return false;
  if (clock.monotonicMs - a.approvedMonotonicMs >= MODEL_DISCLOSURE_TTL_MS) return false;
  return true;
}

function invoiceHasActiveReservation(state: ModelSystemState, invoiceDigest: string): boolean {
  return Object.values(state.observations).some(
    (o) => o.linkedInvoiceDigest === invoiceDigest && o.status !== 'invalidated-after-reorg',
  );
}

export function stepSystemModel(
  state: ModelSystemState,
  action: SystemAction,
  toggles: ModelMutationToggles = {},
): TransitionResult {
  switch (action.type) {
    case 'tick_clock': {
      const nextClock = {
        wallMs: state.clock.wallMs + action.deltaWallMs,
        monotonicMs: state.clock.monotonicMs + action.deltaMonotonicMs,
      };
      return accept({ ...state, clock: nextClock });
    }

    case 'generate_session': {
      if (toggles.disableKeySeparation !== true && !keysArePairwiseDistinct(action.keys)) {
        return refuse(state, 'keys_not_distinct');
      }
      return accept({
        ...state,
        session: {
          mode: 'active',
          revision: state.session.revision + 1,
          keys: action.keys,
          custody: {
            external: 'none',
            paymentKeysExternal: false,
            vaultRecordId: undefined,
            vaultStored: false,
            waived: false,
          },
        },
      });
    }

    case 'import_session': {
      if (toggles.disableKeySeparation !== true && !keysArePairwiseDistinct(action.keys)) {
        return refuse(state, 'keys_not_distinct');
      }
      return accept({
        ...state,
        session: {
          mode: 'active',
          revision: state.session.revision + 1,
          keys: action.keys,
          custody: {
            external: action.fullExternal ? 'verified' : 'none',
            paymentKeysExternal: action.paymentKeysExternal || action.fullExternal,
            vaultRecordId: undefined,
            vaultStored: false,
            waived: false,
          },
        },
      });
    }

    case 'suspend_session': {
      if (state.session.mode === 'empty') {
        return accept({
          ...state,
          session: { ...state.session, revision: state.session.revision + 1 },
        });
      }
      return accept({
        ...state,
        session: {
          ...state.session,
          mode: 'suspended',
          revision: state.session.revision + 1,
        },
      });
    }

    case 'clear_session': {
      return accept({
        ...state,
        session: {
          mode: 'empty',
          revision: state.session.revision + 1,
          keys: undefined,
          custody: undefined,
        },
      });
    }

    case 'mark_keystore_downloaded': {
      if (state.session.mode === 'empty' || state.session.custody === undefined) {
        return refuse(state, 'no_session');
      }
      const nextExternal = state.session.custody.external === 'verified' ? 'verified' : 'unverified';
      return accept(
        {
          ...state,
          session: {
            ...state.session,
            custody: { ...state.session.custody, external: nextExternal },
          },
        },
        [{ kind: 'file_download', target: 'keystore' }],
      );
    }

    case 'verify_downloaded_backup': {
      // Allowed while active or suspended (captureSessionBackupGuard)
      if (state.session.mode === 'empty' || state.session.custody === undefined) {
        return refuse(state, 'no_session');
      }
      if (!action.matchesLoaded) {
        return refuse(state, 'backup_key_mismatch');
      }
      return accept({
        ...state,
        session: {
          ...state.session,
          custody: { ...state.session.custody, external: 'verified' },
        },
      });
    }

    case 'waive_backup': {
      if (state.session.mode === 'empty' || state.session.custody === undefined) {
        return refuse(state, 'no_session');
      }
      if (toggles.disableSuspendedGuard !== true && state.session.mode === 'suspended') {
        return refuse(state, 'session_suspended');
      }
      return accept({
        ...state,
        session: {
          ...state.session,
          custody: { ...state.session.custody, waived: true },
        },
      });
    }

    case 'save_vault': {
      if (state.session.mode === 'empty' || state.session.keys === undefined || state.session.custody === undefined) {
        return refuse(state, 'no_session');
      }
      if (action.capturedRevision !== state.session.revision) {
        return refuse(state, 'stale_session_revision');
      }
      if (state.persistedVault !== undefined) {
        return refuse(state, 'vault_already_exists');
      }
      // L1-02: keys already tied to a vault require step-up passphrase before re-saving
      if (state.session.custody.vaultRecordId !== undefined) {
        if (action.stepUpPassphraseHash === undefined || action.stepUpPassphraseHash === '') {
          return refuse(state, 'vault_step_up_required');
        }
      }
      const record = {
        id: action.vaultId,
        metaAddress: state.session.keys.metaAddress,
        signerPublicKey: state.session.keys.signerPublicKey,
        passphraseHash: action.passphraseHash,
        keys: state.session.keys,
      };
      return accept(
        {
          ...state,
          persistedVault: record,
          session: {
            ...state.session,
            custody: {
              ...state.session.custody,
              vaultRecordId: record.id,
              vaultStored: true,
            },
          },
        },
        [{ kind: 'idb_commit', target: 'keyVault', detail: record.id }],
      );
    }

    case 'unlock_vault': {
      if (state.persistedVault === undefined) {
        return refuse(state, 'no_vault');
      }
      // L1-01 & GP-PAGES-02: never overwrite unverified sole-copy keys without explicit confirmation
      if (
        toggles.disableSoleCopyProtection !== true &&
        state.session.mode !== 'empty' &&
        !hasRecoverableCopyForUnlock(state) &&
        action.replaceUnsavedKeys !== true
      ) {
        return refuse(state, 'unsaved_keys_protected');
      }
      if (state.persistedVault.passphraseHash !== action.passphraseHash) {
        return refuse(state, 'wrong_passphrase');
      }
      return accept({
        ...state,
        session: {
          mode: 'active',
          revision: state.session.revision + 1,
          keys: state.persistedVault.keys,
          custody: {
            external: 'none',
            paymentKeysExternal: false,
            vaultRecordId: state.persistedVault.id,
            vaultStored: true,
            waived: false,
          },
        },
      });
    }

    case 'delete_vault': {
      if (state.persistedVault === undefined || state.persistedVault.id !== action.expectedVaultId) {
        return refuse(state, 'vault_changed');
      }
      const sameAsLoaded =
        state.session.keys !== undefined &&
        state.persistedVault.metaAddress === state.session.keys.metaAddress;
      if (sameAsLoaded && action.passphraseHash !== state.persistedVault.passphraseHash) {
        return refuse(state, 'delete_loaded_vault_requires_passphrase');
      }
      const nextCustody =
        state.session.custody === undefined
          ? undefined
          : state.session.custody.vaultRecordId === action.expectedVaultId
            ? {
                ...state.session.custody,
                vaultStored: false,
                // L1-02: step-up stays armed even after deletion unless mutated
                vaultRecordId:
                  toggles.disableVaultStepUpPersistence === true
                    ? undefined
                    : state.session.custody.vaultRecordId,
              }
            : state.session.custody;
      return accept(
        {
          ...state,
          persistedVault: undefined,
          session: { ...state.session, custody: nextCustody },
        },
        [{ kind: 'idb_commit', target: 'keyVault', detail: 'delete' }],
      );
    }

    case 'create_invoice': {
      if (toggles.disableSuspendedGuard !== true && state.session.mode !== 'active') {
        return refuse(state, 'session_not_active');
      }
      if (state.session.keys === undefined) {
        return refuse(state, 'no_session');
      }
      const inv: ModelInvoice = action.invoice;
      if (inv.grossMinorUnits <= 0n || inv.netMinorUnits <= 0n || inv.feeMinorUnits < 0n) {
        return refuse(state, 'invalid_amounts');
      }
      if (inv.grossMinorUnits !== inv.netMinorUnits + inv.feeMinorUnits) {
        return refuse(state, 'fee_conservation_violated');
      }
      if (inv.minimalMetadata && inv.hasMemoOrItems) {
        return refuse(state, 'minimal_metadata_leaked');
      }
      if (inv.signerPublicKey !== state.session.keys.signerPublicKey || inv.metaAddress !== state.session.keys.metaAddress) {
        return refuse(state, 'invoice_key_mismatch');
      }
      if (state.invoices[inv.digest] !== undefined) {
        return refuse(state, 'duplicate_invoice_digest');
      }
      return accept({
        ...state,
        invoices: { ...state.invoices, [inv.digest]: inv },
      });
    }

    case 'mount_disclosure': {
      if (state.walletAuth.mounted) return refuse(state, 'disclosure_already_mounted');
      return accept({
        ...state,
        walletAuth: {
          ...state.walletAuth,
          mounted: true,
          presentationAllowed: action.allowed,
        },
      });
    }

    case 'set_disclosure_allowed': {
      if (!action.allowed) {
        return accept({
          ...state,
          walletAuth: {
            ...state.walletAuth,
            presentationAllowed: false,
            revision: state.walletAuth.revision + 1,
            pending: undefined,
          },
        });
      }
      return accept({
        ...state,
        walletAuth: { ...state.walletAuth, presentationAllowed: true },
      });
    }

    case 'request_disclosure': {
      if (!state.walletAuth.mounted || !state.walletAuth.presentationAllowed) {
        return refuse(state, 'disclosure_unavailable');
      }
      if (state.walletAuth.pending !== undefined) {
        return refuse(state, 'disclosure_busy');
      }
      const nextRev = state.walletAuth.revision + 1;
      return accept(
        {
          ...state,
          walletAuth: {
            ...state.walletAuth,
            revision: nextRev,
            pending: {
              id: action.id,
              method: action.method,
              revision: nextRev,
              startedWallMs: state.clock.wallMs,
              startedMonotonicMs: state.clock.monotonicMs,
              observedWallMs: state.clock.wallMs,
              observedMonotonicMs: state.clock.monotonicMs,
              aborted: false,
            },
          },
        },
        [{ kind: 'wallet_prompt', target: action.method, detail: action.id }],
      );
    }

    case 'approve_disclosure': {
      const p = state.walletAuth.pending;
      if (p === undefined || p.id !== action.id) {
        return refuse(state, 'no_matching_pending_disclosure');
      }
      const wallExpired = state.clock.wallMs - p.startedWallMs >= MODEL_DISCLOSURE_TTL_MS;
      const monoExpired = state.clock.monotonicMs - p.startedMonotonicMs >= MODEL_DISCLOSURE_TTL_MS;
      const clockRegressed = state.clock.wallMs < p.observedWallMs || state.clock.monotonicMs < p.observedMonotonicMs;
      if (
        toggles.disableDisclosureExpiry !== true &&
        (p.aborted || wallExpired || monoExpired || clockRegressed || p.revision !== state.walletAuth.revision)
      ) {
        return refuse(
          {
            ...state,
            walletAuth: { ...state.walletAuth, pending: undefined },
          },
          'disclosure_expired_or_regressed',
        );
      }
      return accept({
        ...state,
        walletAuth: {
          ...state.walletAuth,
          pending: undefined,
          lastApproval: {
            id: p.id,
            revision: p.revision,
            approvedWallMs: state.clock.wallMs,
            approvedMonotonicMs: state.clock.monotonicMs,
            observedWallMs: state.clock.wallMs,
            observedMonotonicMs: state.clock.monotonicMs,
            aborted: false,
          },
        },
      });
    }

    case 'revoke_disclosure': {
      return accept({
        ...state,
        walletAuth: {
          ...state.walletAuth,
          revision: state.walletAuth.revision + 1,
          pending: undefined,
        },
      });
    }

    case 'wallet_connect': {
      return accept({
        ...state,
        walletAuth: {
          ...state.walletAuth,
          connectedAccount: action.account.toLowerCase(),
          connectedChainId: action.chainId,
        },
      });
    }

    case 'wallet_account_changed': {
      return accept({
        ...state,
        walletAuth: {
          ...state.walletAuth,
          connectedAccount: action.account?.toLowerCase(),
          revision: state.walletAuth.revision + 1,
          pending: undefined,
        },
      });
    }

    case 'wallet_chain_changed': {
      return accept({
        ...state,
        walletAuth: {
          ...state.walletAuth,
          connectedChainId: action.chainId,
          revision: state.walletAuth.revision + 1,
          pending: undefined,
        },
      });
    }

    case 'begin_payment_attempt': {
      const inv = state.invoices[action.invoiceDigest];
      if (inv === undefined || !inv.signatureValid) return refuse(state, 'invalid_invoice');
      const nowSec = Math.floor(state.clock.wallMs / 1000);
      if (nowSec >= inv.expiresAt) return refuse(state, 'invoice_expired');
      if (state.walletAuth.connectedAccount === undefined || state.walletAuth.connectedChainId !== inv.chainId) {
        return refuse(state, 'wallet_session_mismatch');
      }
      if (!isApprovalValid(state, action.approvalId, toggles)) {
        return refuse(state, 'stale_wallet_approval');
      }
      const existingList = Object.values(state.attempts);
      if (
        toggles.disableDuplicateAttemptBlock !== true &&
        existingList.some((a) => a.actionKey === action.actionKey)
      ) {
        return refuse(state, 'duplicate_attempt');
      }
      if (existingList.length >= MODEL_MAX_ATTEMPTS) {
        return refuse(state, 'attempt_journal_full');
      }
      if (action.storageFails === true) {
        return refuse(state, 'journal_storage_failed');
      }
      const record: ModelAttemptRecord = {
        id: action.id,
        actionKey: action.actionKey,
        chainId: inv.chainId,
        account: state.walletAuth.connectedAccount,
        kind: 'payment',
        txDigest: action.txDigest,
        status: 'unknown',
        hash: undefined,
        nonce: undefined,
        replacements: [],
        providerInvoked: action.invokeProvider,
        unsavedReturnedHash: false,
        observedOutcome: 'no-hash',
      };
      const effects: ExternalEffect[] = [
        { kind: 'idb_commit', target: 'attemptJournal', detail: record.id },
      ];
      if (action.invokeProvider) {
        effects.push({ kind: 'broadcast_tx', target: record.actionKey, detail: record.id });
      }
      return accept(
        {
          ...state,
          attempts: { ...state.attempts, [record.id]: record },
        },
        effects,
      );
    }

    case 'finish_payment_attempt': {
      const existing = state.attempts[action.id];
      if (existing === undefined) return refuse(state, 'attempt_not_found');
      const normalized = action.hash.toLowerCase();
      if (existing.status === 'submitted') {
        if (existing.hash === normalized) return accept(state);
        if (toggles.disableHashImmutability !== true) {
          return refuse(state, 'hash_immutable');
        }
      }
      const updated: ModelAttemptRecord = {
        ...existing,
        status: 'submitted',
        hash: normalized,
        unsavedReturnedHash: action.persistFails === true,
      };
      const effects: ExternalEffect[] =
        action.persistFails === true
          ? []
          : [{ kind: 'idb_commit', target: 'attemptJournal', detail: `${existing.id}:${normalized}` }];
      return accept({ ...state, attempts: { ...state.attempts, [existing.id]: updated } }, effects);
    }

    case 'retry_unsaved_attempts': {
      if (action.persistFails === true) return refuse(state, 'persist_failed');
      const nextAttempts: Record<string, ModelAttemptRecord> = {};
      for (const [id, rec] of Object.entries(state.attempts)) {
        nextAttempts[id] = rec.unsavedReturnedHash ? { ...rec, unsavedReturnedHash: false } : rec;
      }
      return accept(
        { ...state, attempts: nextAttempts },
        [{ kind: 'idb_commit', target: 'attemptJournal', detail: 'retry_unsaved' }],
      );
    }

    case 'remove_unsent_attempt': {
      const existing = state.attempts[action.id];
      if (existing === undefined) return accept(state);
      if (existing.status !== 'unknown' || existing.providerInvoked) {
        return refuse(state, 'cannot_rollback_invoked_or_submitted');
      }
      const nextAttempts = { ...state.attempts };
      delete nextAttempts[action.id];
      return accept(
        { ...state, attempts: nextAttempts },
        [{ kind: 'idb_commit', target: 'attemptJournal', detail: `rollback:${action.id}` }],
      );
    }

    case 'clear_attempt': {
      if (toggles.disableClearConfirmation !== true && !action.confirmed) {
        return refuse(state, 'clear_requires_confirmation');
      }
      const existing = state.attempts[action.id];
      if (existing === undefined) return accept(state);
      if (toggles.disableUnsavedClearGuard !== true && existing.unsavedReturnedHash) {
        return refuse(state, 'returned_hash_still_saving');
      }
      const nextAttempts = { ...state.attempts };
      delete nextAttempts[action.id];
      return accept(
        { ...state, attempts: nextAttempts },
        [{ kind: 'idb_commit', target: 'attemptJournal', detail: `clear:${action.id}` }],
      );
    }

    case 'record_attempt_nonce': {
      const existing = state.attempts[action.id];
      if (existing === undefined || existing.status !== 'submitted') return refuse(state, 'attempt_not_submitted');
      if (existing.nonce !== undefined && existing.nonce !== action.nonce) {
        return refuse(state, 'nonce_immutable');
      }
      return accept({
        ...state,
        attempts: { ...state.attempts, [existing.id]: { ...existing, nonce: action.nonce } },
      });
    }

    case 'link_replacement': {
      const existing = state.attempts[action.id];
      if (existing === undefined || existing.status !== 'submitted' || existing.hash === undefined || existing.nonce === undefined) {
        return refuse(state, 'replacement_requires_submitted_nonce');
      }
      if (!action.sameSenderNonceChain) return refuse(state, 'replacement_invalid');
      const normalized = action.replacementHash.toLowerCase();
      if (normalized === existing.hash) return refuse(state, 'replacement_equals_original');
      if (existing.replacements.includes(normalized)) return accept(state);
      if (existing.replacements.length >= MODEL_MAX_REPLACEMENTS) return refuse(state, 'replacement_limit');
      return accept({
        ...state,
        attempts: {
          ...state.attempts,
          [existing.id]: { ...existing, replacements: [...existing.replacements, normalized] },
        },
      });
    }

    case 'resolve_attempt_outcome': {
      const existing = state.attempts[action.id];
      if (existing === undefined) return refuse(state, 'attempt_not_found');
      if (existing.hash === undefined) return refuse(state, 'no_hash');
      if ((action.outcome === 'confirmed' || action.outcome === 'reverted') && !action.canonicalBlockMatches) {
        return accept(
          {
            ...state,
            attempts: { ...state.attempts, [existing.id]: { ...existing, observedOutcome: 'pending' } },
          },
          [{ kind: 'rpc_read', target: 'resolveAttempt', detail: 'non_canonical_downgraded' }],
        );
      }
      return accept(
        {
          ...state,
          attempts: { ...state.attempts, [existing.id]: { ...existing, observedOutcome: action.outcome } },
        },
        [{ kind: 'rpc_read', target: 'resolveAttempt', detail: action.outcome }],
      );
    }

    case 'scan_page': {
      if (action.dualRpcDisagrees) {
        return accept(
          {
            ...state,
            scanner: { ...state.scanner, dualRpcDisagreement: true },
          },
          [{ kind: 'rpc_read', target: 'scan_page', detail: 'dual_rpc_disagreement' }],
        );
      }
      const nextObservations =
        action.observation === undefined
          ? state.observations
          : {
              ...state.observations,
              [action.observation.id]: {
                ...action.observation,
                linkedInvoiceDigest: state.observations[action.observation.id]?.linkedInvoiceDigest,
                lateAccepted: state.observations[action.observation.id]?.lateAccepted ?? false,
              },
            };
      const canAdvance = action.nextBlock >= state.scanner.persistenceFloor;
      return accept(
        {
          ...state,
          scanner: {
            ...state.scanner,
            dualRpcDisagreement: false,
            checkpointNextBlock: canAdvance ? action.nextBlock : state.scanner.checkpointNextBlock,
            checkpointLastHash: canAdvance ? action.blockHash.toLowerCase() : state.scanner.checkpointLastHash,
          },
          observations: nextObservations,
        },
        [{ kind: 'rpc_read', target: 'scan_page', detail: action.nextBlock.toString() }],
      );
    }

    case 'reorg_from': {
      const nextObservations: Record<string, ModelObservation> = {};
      let addedTombstones = 0;
      for (const [id, obs] of Object.entries(state.observations)) {
        if (obs.blockNumber >= action.blockNumber && obs.status !== 'invalidated-after-reorg') {
          nextObservations[id] = { ...obs, status: 'invalidated-after-reorg' };
          addedTombstones++;
        } else {
          nextObservations[id] = obs;
        }
      }
      const nextFloor = action.blockNumber < state.scanner.persistenceFloor ? action.blockNumber : state.scanner.persistenceFloor;
      return accept({
        ...state,
        tombstones: state.tombstones + addedTombstones,
        scanner: {
          ...state.scanner,
          checkpointNextBlock: action.blockNumber,
          checkpointLastHash: action.canonicalHash.toLowerCase(),
          persistenceFloor: nextFloor,
        },
        observations: nextObservations,
      });
    }

    case 'confirm_reconciliation_match': {
      if (state.tombstones > MODEL_MAX_TOMBSTONES) return refuse(state, 'vault_tombstone_saturated');
      const obs = state.observations[action.observationId];
      const inv = state.invoices[action.invoiceDigest];
      if (obs === undefined || inv === undefined) return refuse(state, 'missing_observation_or_invoice');
      if (obs.status !== 'verified-at-scan' || !obs.viaRouter) {
        return refuse(state, 'observation_not_verified');
      }
      if (obs.chainId !== inv.chainId || obs.asset !== inv.asset || obs.netMinorUnits !== inv.netMinorUnits) {
        return refuse(state, 'observation_terms_mismatch');
      }
      if (
        toggles.disableReconciliationReservation !== true &&
        invoiceHasActiveReservation(state, inv.digest)
      ) {
        return refuse(state, 'invoice_already_reserved');
      }
      // Late observation (settled at or after expiresAt) requires explicit acceptLate
      const isLate = obs.blockTimestamp >= inv.expiresAt;
      if (isLate && action.acceptLate !== true) {
        return refuse(state, 'late_observation_requires_explicit_accept');
      }
      return accept(
        {
          ...state,
          observations: {
            ...state.observations,
            [obs.id]: { ...obs, linkedInvoiceDigest: inv.digest, lateAccepted: isLate },
          },
        },
        [{ kind: 'idb_commit', target: 'reconciliationVault', detail: `${obs.id}->${inv.digest}` }],
      );
    }

    case 'issue_bound_receipt': {
      if (toggles.disableSuspendedGuard !== true && state.session.mode !== 'active') {
        return refuse(state, 'session_not_active');
      }
      const obs = state.observations[action.observationId];
      const inv = state.invoices[action.invoiceDigest];
      if (obs === undefined || inv === undefined || state.session.keys === undefined) {
        return refuse(state, 'missing_receipt_inputs');
      }
      if (obs.status !== 'verified-at-scan' || !obs.viaRouter) return refuse(state, 'unverified_observation');
      if (inv.signerPublicKey !== state.session.keys.signerPublicKey || inv.metaAddress !== state.session.keys.metaAddress) {
        return refuse(state, 'receipt_signer_mismatch');
      }
      const nowSec = Math.floor(state.clock.wallMs / 1000);
      if (action.allowExpiredSettled !== true && nowSec >= inv.expiresAt) {
        return refuse(state, 'receipt_invoice_expired_wall_clock');
      }
      if (
        toggles.disableReceiptAmountBinding !== true &&
        (obs.chainId !== inv.chainId || obs.asset !== inv.asset || obs.netMinorUnits !== inv.netMinorUnits)
      ) {
        return refuse(state, 'receipt_amount_or_asset_mismatch');
      }
      const receipt: ModelReceiptRecord = {
        invoiceDigest: inv.digest,
        chainId: inv.chainId,
        asset: inv.asset,
        amountMinorUnits: obs.netMinorUnits,
        txHash: obs.txHash.toLowerCase(),
        stealthAddress: obs.stealthAddress.toLowerCase(),
        signerPublicKey: inv.signerPublicKey,
        issuedAt: nowSec,
        bound: true,
      };
      return accept({
        ...state,
        receipts: { ...state.receipts, [`${inv.digest}:${receipt.txHash}`]: receipt },
      });
    }

    case 'begin_sweep': {
      if (toggles.disableSuspendedGuard !== true && state.session.mode !== 'active') {
        return refuse(state, 'session_not_active');
      }
      if (toggles.disableSweepBrokenLatch !== true && state.sweepJournalBroken) {
        return refuse(state, 'sweep_journal_broken');
      }
      if (!action.destinationSafe) return refuse(state, 'unsafe_sweep_destination');
      const existing = state.sweepLocks[action.key];
      if (existing !== undefined && isUnresolvedSweepStatus(existing.status)) {
        const canReplace =
          action.replaceSameNonce === true &&
          existing.mode === 'direct' &&
          action.mode === 'direct' &&
          existing.status === 'unknown-after-handoff' &&
          existing.nonce !== undefined &&
          existing.nonce === action.nonce &&
          action.expectedHash !== undefined &&
          existing.expectedHash !== undefined &&
          action.expectedHash.toLowerCase() !== existing.expectedHash.toLowerCase() &&
          !existing.otherHashes.includes(action.expectedHash.toLowerCase()) &&
          existing.otherHashes.length < MODEL_MAX_SWEEP_OTHER_HASHES;
        if (!canReplace) return refuse(state, 'unresolved_sweep_lock');
        const nextLock: ModelSweepLock = {
          ...existing,
          status: 'submitted',
          otherHashes: [...existing.otherHashes, action.expectedHash.toLowerCase()],
        };
        return accept(
          { ...state, sweepLocks: { ...state.sweepLocks, [action.key]: nextLock } },
          [
            { kind: 'storage_write', target: 'sweepJournal', detail: action.key },
            { kind: 'broadcast_tx', target: 'sweep', detail: action.expectedHash },
          ],
        );
      }
      const nextLock: ModelSweepLock = {
        key: action.key,
        chainId: action.chainId,
        owner: action.owner.toLowerCase(),
        mode: action.mode,
        nonce: action.nonce,
        expectedHash: action.expectedHash?.toLowerCase(),
        otherHashes: [],
        status: 'submitted',
      };
      return accept(
        { ...state, sweepLocks: { ...state.sweepLocks, [action.key]: nextLock } },
        [
          { kind: 'storage_write', target: 'sweepJournal', detail: action.key },
          { kind: 'broadcast_tx', target: 'sweep', detail: action.expectedHash ?? 'relayed' },
        ],
      );
    }

    case 'resolve_sweep': {
      const existing = state.sweepLocks[action.key];
      if (existing === undefined) return refuse(state, 'sweep_lock_not_found');
      if (!isUnresolvedSweepStatus(existing.status)) return refuse(state, 'sweep_lock_already_terminal');
      return accept(
        {
          ...state,
          sweepLocks: { ...state.sweepLocks, [action.key]: { ...existing, status: action.status } },
        },
        [{ kind: 'storage_write', target: 'sweepJournal', detail: `${action.key}:${action.status}` }],
      );
    }

    case 'corrupt_sweep_journal': {
      return accept({ ...state, sweepJournalBroken: true });
    }

    case 'discard_sweep_journal': {
      if (!action.confirmedReview) return refuse(state, 'discard_requires_two_step_review');
      return accept(
        { ...state, sweepLocks: {}, sweepJournalBroken: false },
        [{ kind: 'storage_write', target: 'sweepJournal', detail: 'discard_after_review' }],
      );
    }

    case 'export_stealth_key': {
      if (toggles.disableSuspendedGuard !== true && state.session.mode !== 'active') {
        return refuse(state, 'session_not_active');
      }
      if (!action.reauthenticated) return refuse(state, 'reauth_required');
      if (!action.targetIsEoa) return refuse(state, 'contract_or_eip7702_refused');
      if (!action.keyMatchesAddress) return refuse(state, 'derived_key_address_mismatch');
      return accept(
        {
          ...state,
          recoveryExports: [
            ...state.recoveryExports,
            { stealthAddress: action.stealthAddress.toLowerCase(), chainId: action.chainId, reauthenticated: true },
          ],
        },
        [{ kind: 'file_download', target: 'stealth_export', detail: action.stealthAddress.toLowerCase() }],
      );
    }

    case 'crash_and_restart': {
      // Crash wipes volatile in-memory state: session keys, pending disclosures,
      // wallet connection, and any returned hash that never committed durably.
      const survivingAttempts: Record<string, ModelAttemptRecord> = {};
      for (const [id, rec] of Object.entries(state.attempts)) {
        if (rec.unsavedReturnedHash) {
          // Pre-broadcast `unknown` record survived IDB commit; unsaved hash in memory is lost.
          survivingAttempts[id] = {
            ...rec,
            status: 'unknown',
            hash: undefined,
            nonce: undefined,
            replacements: [],
            unsavedReturnedHash: false,
            observedOutcome: 'no-hash',
          };
        } else {
          survivingAttempts[id] = rec;
        }
      }
      return accept({
        ...state,
        session: {
          mode: 'empty',
          revision: 0,
          keys: undefined,
          custody: undefined,
        },
        walletAuth: {
          mounted: false,
          presentationAllowed: false,
          revision: 0,
          connectedAccount: undefined,
          connectedChainId: undefined,
          pending: undefined,
          lastApproval: undefined,
        },
        attempts: survivingAttempts,
      });
    }
  }
}
