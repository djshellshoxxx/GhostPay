/**
 * Pure specification-derived transition system for GhostPay's 12-stage
 * client-side privacy payment and recovery lifecycle.
 *
 * No production module is imported here. Every guard models an authoritative
 * specification requirement (docs/specs/, docs/product/, docs/engineering/,
 * and docs/handoffs/GP-SYSTEM-INVARIANTS/FABLE_RESOLUTION.md MR-01..MR-16).
 */

import type {
  ExternalEffect,
  ModelAttemptRecord,
  ModelInvoice,
  ModelKeySet,
  ModelMutationToggles,
  ModelObservation,
  ModelReceiptRecord,
  ModelResolveSubmittedInput,
  ModelResolveSubmittedResult,
  ModelSweepLock,
  ModelSystemState,
  SystemAction,
  TransitionResult,
} from './types';

export const MODEL_DISCLOSURE_TTL_MS = 120_000;
export const MODEL_MAX_ATTEMPTS = 128;
export const MODEL_MAX_REPLACEMENTS = 8;
export const MODEL_MAX_SWEEP_ATTEMPTS = 64;
export const MODEL_MAX_SWEEP_OTHER_HASHES = 3;
export const MODEL_MAX_TOMBSTONES = 2_000;
export const MODEL_ROUTER_FEE_BPS = 25n;
export const MODEL_BPS_DENOM = 10_000n;

export function createInitialModelState(initialWallMs = 1_750_000_000_000): ModelSystemState {
  return {
    clock: { wallMs: initialWallMs, monotonicMs: 0 },
    session: { mode: 'empty', revision: 0, keys: undefined, custody: undefined },
    persistedVault: undefined,
    pendingVaultUnlock: undefined,
    pendingVaultSave: undefined,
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
      anchorless: false,
      persistenceFloor: 0n,
      pinnedRetryBlock: undefined,
      resumed: false,
      reconciliationVaultUnreadable: false,
      dualRpcDisagreement: false,
    },
    observations: {},
    tombstones: 0,
    receipts: {},
    sweepLocks: {},
    sweepTabLocks: {},
    sweepTabMirrorStale: false,
    sweepJournalBroken: false,
    recoveryExports: [],
  };
}

/**
 * MR-02 / INV-04: Vault recoverability requires either verified external backup
 * or BOTH tab-local cache claiming vaultStored AND matching durable shared `persistedVault`.
 */
export function hasRecoverableCopyForUnlock(state: ModelSystemState): boolean {
  const custody = state.session.custody;
  if (custody === undefined) return false;
  if (custody.authority.external === 'verified') return true;
  return (
    custody.cache.vaultStored &&
    custody.cache.vaultRecordId !== undefined &&
    state.persistedVault?.id === custody.cache.vaultRecordId
  );
}

export function isUnresolvedSweepStatus(status: ModelSweepLock['status']): boolean {
  return status === 'submitted' || status === 'unknown-after-handoff';
}

export function attemptTupleKey(chainId: number, account: string, actionKey: string): string {
  return `${chainId}:${account.toLowerCase()}:${actionKey}`;
}

export function expectedRouterFee(gross: bigint): bigint {
  return (gross * MODEL_ROUTER_FEE_BPS) / MODEL_BPS_DENOM;
}

/**
 * MR-01: Pure specification-derived reference classifier for submitted payment
 * attempts (`FABLE-P5` / WP-5 target semantics). Never suppresses a linked
 * active replacement behind a still-pending mempool original tx.
 */
export function resolveSubmittedModel(input: ModelResolveSubmittedInput): ModelResolveSubmittedResult {
  let origReorged = false;
  switch (input.original) {
    case 'confirmed-canonical':
      return { state: 'confirmed' };
    case 'reverted-canonical':
      return { state: 'reverted' };
    case 'pending-mismatch':
      return { state: 'mismatch' };
    case 'confirmed-noncanonical':
    case 'reverted-noncanonical':
      origReorged = true;
      break;
    case 'rpc-error':
      return { state: 'rpc-error' };
    case 'missing':
    case 'pending-same-digest':
      break;
  }

  if (input.nonceKnown && input.replacements.length > 0) {
    let firstPending:
      | { readonly hash: string; readonly kind: 'same-call' | 'different-call' }
      | undefined;

    for (const r of input.replacements) {
      switch (r.obs) {
        case 'confirmed-same-call':
          return { state: 'replaced', hash: r.hash, kind: 'same-call', outcomeState: 'confirmed' };
        case 'confirmed-different-call':
          return { state: 'replaced', hash: r.hash, kind: 'different-call', outcomeState: 'confirmed' };
        case 'reverted-same-call':
          return { state: 'replaced', hash: r.hash, kind: 'same-call', outcomeState: 'reverted' };
        case 'reverted-different-call':
          return { state: 'replaced', hash: r.hash, kind: 'different-call', outcomeState: 'reverted' };
        case 'confirmed-noncanonical':
        case 'reverted-noncanonical':
          // Orphaned fork replacement is not canonical yet; fall through without setting origReorged.
          break;
        case 'pending-same-call':
          firstPending ??= { hash: r.hash, kind: 'same-call' };
          break;
        case 'pending-different-call':
          firstPending ??= { hash: r.hash, kind: 'different-call' };
          break;
        case 'rpc-error':
          return { state: 'rpc-error' };
        case 'missing':
          break;
      }
    }

    if (firstPending !== undefined) {
      return { state: 'replaced', hash: firstPending.hash, kind: firstPending.kind, outcomeState: 'pending' };
    }
  }

  const effectiveNonceKnown =
    input.nonceKnown || input.original === 'pending-same-digest' || origReorged;
  if (effectiveNonceKnown) {
    if (input.accountNonceRelation === 'unknown') {
      return { state: 'rpc-error' };
    }
    if (input.accountNonceRelation === 'gt-nonce') {
      return { state: 'nonce-consumed' };
    }
  }

  if (origReorged) {
    return { state: 'pending', reorged: true };
  }
  if (input.original === 'pending-same-digest') {
    return { state: 'pending', reorged: false };
  }
  return { state: 'not-found' };
}

export function computePinnedRetryBlock(
  observations: Readonly<Record<string, ModelObservation>>,
  invoices: Readonly<Record<string, ModelInvoice>>,
): bigint | undefined {
  let minBlock: bigint | undefined;
  const invList = Object.values(invoices);
  for (const obs of Object.values(observations)) {
    if (obs.status !== 'unverified-at-scan') continue;
    const isCandidate = invList.some(
      (inv) => inv.chainId === obs.chainId && inv.asset === obs.asset && inv.netMinorUnits === obs.netMinorUnits,
    );
    const replayable =
      obs.linkedInvoiceDigest !== undefined || (obs.verifiedRouterEvidence === true && isCandidate);
    if (!replayable) continue;
    if (minBlock === undefined || obs.blockNumber < minBlock) minBlock = obs.blockNumber;
  }
  return minBlock;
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
            authority: {
              external: 'none',
              paymentKeysExternal: false,
              vaultStepUpRecordId: undefined,
              waived: false,
            },
            cache: {
              vaultRecordId: undefined,
              vaultStored: false,
            },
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
            authority: {
              external: action.fullExternal ? 'verified' : 'none',
              paymentKeysExternal: action.paymentKeysExternal || action.fullExternal,
              vaultStepUpRecordId: undefined,
              waived: false,
            },
            cache: {
              vaultRecordId: undefined,
              vaultStored: false,
            },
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
      const nextExternal = state.session.custody.authority.external === 'verified' ? 'verified' : 'unverified';
      return accept(
        {
          ...state,
          session: {
            ...state.session,
            custody: {
              ...state.session.custody,
              authority: { ...state.session.custody.authority, external: nextExternal },
            },
          },
        },
        [{ kind: 'file_download', target: 'keystore' }],
      );
    }

    case 'verify_downloaded_backup': {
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
          custody: {
            ...state.session.custody,
            authority: { ...state.session.custody.authority, external: 'verified' },
          },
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
          custody: {
            ...state.session.custody,
            authority: { ...state.session.custody.authority, waived: true },
          },
        },
      });
    }

    case 'begin_save_vault': {
      if (state.pendingVaultSave !== undefined) {
        return refuse(state, 'save_vault_busy');
      }
      if (state.session.mode === 'empty' || state.session.keys === undefined || state.session.custody === undefined) {
        return refuse(state, 'no_session');
      }
      if (action.capturedRevision !== state.session.revision) {
        return refuse(state, 'stale_session_revision');
      }
      if (state.persistedVault !== undefined) {
        return refuse(state, 'vault_already_exists');
      }
      if (state.session.custody.authority.vaultStepUpRecordId !== undefined) {
        if (action.stepUpPassphraseHash === undefined || action.stepUpPassphraseHash === '') {
          return refuse(state, 'vault_step_up_required');
        }
      }
      return accept({
        ...state,
        pendingVaultSave: {
          id: action.opId,
          vaultId: action.vaultId,
          passphraseHash: action.passphraseHash,
          stepUpPassphraseHash: action.stepUpPassphraseHash,
          capturedRevision: action.capturedRevision,
        },
      });
    }

    case 'finish_save_vault': {
      const pending = state.pendingVaultSave;
      if (pending === undefined || pending.id !== action.opId) {
        return refuse(state, 'no_pending_save_vault');
      }
      const clearedState: ModelSystemState = { ...state, pendingVaultSave: undefined };
      if (
        clearedState.session.mode === 'empty' ||
        clearedState.session.keys === undefined ||
        clearedState.session.custody === undefined ||
        pending.capturedRevision !== clearedState.session.revision
      ) {
        return refuse(clearedState, 'stale_session_revision');
      }
      if (clearedState.persistedVault !== undefined) {
        return refuse(clearedState, 'vault_already_exists');
      }
      const record = {
        id: pending.vaultId,
        metaAddress: clearedState.session.keys.metaAddress,
        signerPublicKey: clearedState.session.keys.signerPublicKey,
        passphraseHash: pending.passphraseHash,
        keys: clearedState.session.keys,
      };
      return accept(
        {
          ...clearedState,
          persistedVault: record,
          session: {
            ...clearedState.session,
            custody: {
              authority: { ...clearedState.session.custody.authority, vaultStepUpRecordId: record.id },
              cache: { vaultRecordId: record.id, vaultStored: true },
            },
          },
        },
        [{ kind: 'idb_commit', target: 'keyVault', detail: record.id }],
      );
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
      if (state.session.custody.authority.vaultStepUpRecordId !== undefined) {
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
              authority: {
                ...state.session.custody.authority,
                vaultStepUpRecordId: record.id,
              },
              cache: {
                vaultRecordId: record.id,
                vaultStored: true,
              },
            },
          },
        },
        [{ kind: 'idb_commit', target: 'keyVault', detail: record.id }],
      );
    }

    case 'begin_unlock_vault': {
      if (state.pendingVaultUnlock !== undefined) {
        return refuse(state, 'unlock_vault_busy');
      }
      if (state.persistedVault === undefined) {
        return refuse(state, 'no_vault');
      }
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
        pendingVaultUnlock: {
          id: action.opId,
          vaultRecordId: state.persistedVault.id,
          passphraseHash: action.passphraseHash,
          capturedRevision: state.session.revision,
          replaceUnsavedKeys: action.replaceUnsavedKeys === true,
        },
      });
    }

    case 'finish_unlock_vault': {
      const pending = state.pendingVaultUnlock;
      if (pending === undefined || pending.id !== action.opId) {
        return refuse(state, 'no_pending_unlock_vault');
      }
      const cleared: ModelSystemState = { ...state, pendingVaultUnlock: undefined };
      const vault = cleared.persistedVault;
      const sessionChangedToUnsaved =
        cleared.session.mode !== 'empty' &&
        cleared.session.revision !== pending.capturedRevision &&
        !hasRecoverableCopyForUnlock(cleared) &&
        !pending.replaceUnsavedKeys;
      if (toggles.disableSoleCopyProtection !== true && sessionChangedToUnsaved) {
        return refuse(cleared, 'unsaved_keys_protected');
      }
      const verifyPresent = action.verifyVaultPresentAtFinish !== false;
      if (verifyPresent && (vault === undefined || vault.id !== pending.vaultRecordId)) {
        return refuse(cleared, 'vault_deleted_during_unlock');
      }
      const keys = vault?.keys ?? cleared.session.keys;
      if (keys === undefined) {
        return refuse(cleared, 'vault_deleted_during_unlock');
      }
      const present = vault !== undefined && vault.id === pending.vaultRecordId;
      return accept({
        ...cleared,
        session: {
          mode: 'active',
          revision: cleared.session.revision + 1,
          keys,
          custody: {
            authority: {
              external: 'none',
              paymentKeysExternal: false,
              vaultStepUpRecordId: pending.vaultRecordId,
              waived: false,
            },
            cache: {
              vaultRecordId: present ? pending.vaultRecordId : undefined,
              vaultStored: present,
            },
          },
        },
      });
    }

    case 'unlock_vault': {
      if (state.persistedVault === undefined) {
        return refuse(state, 'no_vault');
      }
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
            authority: {
              external: 'none',
              paymentKeysExternal: false,
              vaultStepUpRecordId: state.persistedVault.id,
              waived: false,
            },
            cache: {
              vaultRecordId: state.persistedVault.id,
              vaultStored: true,
            },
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
      if (!action.crossTab && sameAsLoaded && action.passphraseHash !== state.persistedVault.passphraseHash) {
        return refuse(state, 'delete_loaded_vault_requires_passphrase');
      }
      const nextCustody =
        state.session.custody === undefined
          ? undefined
          : action.crossTab
            ? state.session.custody // cross-tab delete leaves Tab 1 cache stale until re-check
            : state.session.custody.cache.vaultRecordId === action.expectedVaultId ||
                state.session.custody.authority.vaultStepUpRecordId === action.expectedVaultId
              ? {
                  authority: {
                    ...state.session.custody.authority,
                    vaultStepUpRecordId:
                      toggles.disableVaultStepUpPersistence === true
                        ? undefined
                        : state.session.custody.authority.vaultStepUpRecordId,
                  },
                  cache: {
                    ...state.session.custody.cache,
                    vaultStored: false,
                  },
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
      if (inv.feeMinorUnits !== expectedRouterFee(inv.grossMinorUnits)) {
        return refuse(state, 'fee_schedule_violated');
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
      const guardDisabled = toggles.disablePendingDisclosureClockGuard === true;
      if (
        !guardDisabled &&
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
      const tuple = attemptTupleKey(inv.chainId, state.walletAuth.connectedAccount, action.actionKey);
      if (
        toggles.disableDuplicateAttemptBlock !== true &&
        existingList.some((a) => attemptTupleKey(a.chainId, a.account, a.actionKey) === tuple)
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
        durableStatus: 'unknown',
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
      const persisted = action.persistFails !== true;
      const updated: ModelAttemptRecord = {
        ...existing,
        status: 'submitted',
        durableStatus: persisted ? 'submitted' : existing.durableStatus,
        hash: normalized,
        unsavedReturnedHash: !persisted,
      };
      const effects: ExternalEffect[] = persisted
        ? [{ kind: 'idb_commit', target: 'attemptJournal', detail: `${existing.id}:${normalized}` }]
        : [];
      return accept({ ...state, attempts: { ...state.attempts, [existing.id]: updated } }, effects);
    }

    case 'retry_unsaved_attempts': {
      if (action.persistFails === true) return refuse(state, 'persist_failed');
      const nextAttempts: Record<string, ModelAttemptRecord> = {};
      for (const [id, rec] of Object.entries(state.attempts)) {
        nextAttempts[id] = rec.unsavedReturnedHash
          ? { ...rec, unsavedReturnedHash: false, durableStatus: 'submitted' }
          : rec;
      }
      return accept(
        { ...state, attempts: nextAttempts },
        [{ kind: 'idb_commit', target: 'attemptJournal', detail: 'retry_unsaved' }],
      );
    }

    case 'remove_unsent_attempt': {
      const existing = state.attempts[action.id];
      if (existing === undefined) return accept(state);
      const blockInvoked = toggles.disablePostCrashInvokedProtection === true ? false : existing.providerInvoked;
      if (existing.status !== 'unknown' || blockInvoked) {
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
            attempts: { ...state.attempts, [existing.id]: { ...existing, observedOutcome: 'pending', reorged: true } },
          },
          [{ kind: 'rpc_read', target: 'resolveAttempt', detail: 'non_canonical_downgraded' }],
        );
      }
      return accept(
        {
          ...state,
          attempts: { ...state.attempts, [existing.id]: { ...existing, observedOutcome: action.outcome, reorged: false } },
        },
        [{ kind: 'rpc_read', target: 'resolveAttempt', detail: action.outcome }],
      );
    }

    case 'resolve_submitted_chain': {
      const existing = state.attempts[action.id];
      if (existing === undefined) return refuse(state, 'attempt_not_found');
      if (existing.hash === undefined) return refuse(state, 'no_hash');
      const res = resolveSubmittedModel(action.chainView);
      const outcomeMap: Record<ModelResolveSubmittedResult['state'], ModelAttemptRecord['observedOutcome']> = {
        'no-hash': 'no-hash',
        confirmed: 'confirmed',
        reverted: 'reverted',
        pending: 'pending',
        mismatch: 'mismatch',
        'nonce-consumed': 'nonce-consumed',
        replaced: 'replaced',
        'not-found': 'not-found',
        'rpc-error': 'rpc-error',
      };
      return accept(
        {
          ...state,
          attempts: {
            ...state.attempts,
            [existing.id]: {
              ...existing,
              observedOutcome: outcomeMap[res.state],
              reorged: res.state === 'pending' ? res.reorged : false,
            },
          },
        },
        [{ kind: 'rpc_read', target: 'resolveSubmitted', detail: res.state }],
      );
    }

    case 'set_reconciliation_vault_unreadable': {
      return accept({
        ...state,
        scanner: { ...state.scanner, reconciliationVaultUnreadable: action.unreadable },
      });
    }

    case 'reload_scanner_cursor': {
      const drop = action.uppercaseBlockHashDropped;
      return accept({
        ...state,
        scanner: {
          ...state.scanner,
          checkpointLastHash: drop ? undefined : state.scanner.checkpointLastHash,
          anchorless: drop || state.scanner.checkpointLastHash === undefined,
          resumed: !drop && state.scanner.checkpointNextBlock > 0n,
        },
      });
    }

    case 'scan_page': {
      if (action.dualRpcDisagrees) {
        if (toggles.disableScannerReorgPinClamp === true) {
          return accept(
            {
              ...state,
              scanner: {
                ...state.scanner,
                dualRpcDisagreement: true,
                checkpointNextBlock: action.nextBlock,
                checkpointLastHash: action.blockHash.toLowerCase(),
              },
            },
            [{ kind: 'rpc_read', target: 'scan_page', detail: 'mutated_dual_rpc_advance' }],
          );
        }
        return accept(
          {
            ...state,
            scanner: { ...state.scanner, dualRpcDisagreement: true },
          },
          [{ kind: 'rpc_read', target: 'scan_page', detail: 'dual_rpc_disagreement' }],
        );
      }
      const nextObservations: Record<string, ModelObservation> =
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
      if (action.finalizedThrough !== undefined) {
        for (const [id, obs] of Object.entries(nextObservations)) {
          if (
            obs.blockNumber > action.finalizedThrough &&
            obs.status === 'verified-at-scan' &&
            (obs.linkedInvoiceDigest !== undefined || obs.verifiedRouterEvidence === true)
          ) {
            nextObservations[id] = { ...obs, status: 'unverified-at-scan' };
          }
        }
      }
      const pin = computePinnedRetryBlock(nextObservations, state.invoices);
      const resumed = action.resumed ?? state.scanner.resumed;
      const clampFloor = !resumed ? state.scanner.persistenceFloor : state.scanner.persistenceFloor;
      const abovePin = pin !== undefined && action.nextBlock > pin;
      const clampedTarget =
        abovePin && pin !== undefined ? pin : action.nextBlock;
      const blockedByVault = state.scanner.reconciliationVaultUnreadable;
      const canAdvance =
        toggles.disableScannerReorgPinClamp === true ||
        (!blockedByVault && clampedTarget >= clampFloor && clampedTarget >= state.scanner.checkpointNextBlock);
      const nextBlock = canAdvance ? clampedTarget : state.scanner.checkpointNextBlock;
      const nextHash = canAdvance
        ? action.anchorlessReload === true
          ? undefined
          : action.blockHash.toLowerCase()
        : state.scanner.checkpointLastHash;
      return accept(
        {
          ...state,
          scanner: {
            ...state.scanner,
            dualRpcDisagreement: false,
            resumed,
            pinnedRetryBlock: pin,
            checkpointNextBlock: nextBlock,
            checkpointLastHash: nextHash,
            anchorless: nextHash === undefined,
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
      const pin = computePinnedRetryBlock(nextObservations, state.invoices);
      return accept({
        ...state,
        tombstones: state.tombstones + addedTombstones,
        scanner: {
          ...state.scanner,
          checkpointNextBlock: action.blockNumber,
          checkpointLastHash: action.canonicalHash.toLowerCase(),
          anchorless: false,
          persistenceFloor: nextFloor,
          pinnedRetryBlock: pin,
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
      if (obs.status !== 'verified-at-scan' || !obs.viaRouter) {
        if (toggles.disableLateReceiptRefusal !== true) return refuse(state, 'unverified_observation');
      }
      // OD-1: late-accepted settlements never receive a bound receipt.
      if (toggles.disableLateReceiptRefusal !== true && (obs.lateAccepted || obs.blockTimestamp >= inv.expiresAt)) {
        return refuse(state, 'late_payment_receipt_disallowed_od1');
      }
      if (inv.signerPublicKey !== state.session.keys.signerPublicKey || inv.metaAddress !== state.session.keys.metaAddress) {
        return refuse(state, 'receipt_signer_mismatch');
      }
      const nowSec = Math.floor(state.clock.wallMs / 1000);
      const mode = action.windowMode ?? 'wall-clock';
      if (toggles.disableLateReceiptRefusal !== true) {
        if (mode === 'wall-clock' && nowSec >= inv.expiresAt) {
          return refuse(state, 'receipt_invoice_expired_wall_clock');
        }
        if (mode === 'block-time' && obs.blockTimestamp >= inv.expiresAt) {
          return refuse(state, 'receipt_settlement_expired_block_time');
        }
      }
      if (
        toggles.disableReceiptAmountBinding !== true &&
        (obs.chainId !== inv.chainId || obs.asset !== inv.asset || obs.netMinorUnits !== inv.netMinorUnits)
      ) {
        return refuse(state, 'receipt_amount_or_asset_mismatch');
      }
      const receipt: ModelReceiptRecord = {
        invoiceDigest: inv.digest,
        observationId: obs.id,
        chainId: inv.chainId,
        asset: inv.asset,
        amountMinorUnits: obs.netMinorUnits,
        txHash: obs.txHash.toLowerCase(),
        stealthAddress: obs.stealthAddress.toLowerCase(),
        metaAddress: inv.metaAddress,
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
      // MR-15: Direct sweeps must carry a concrete nonce.
      if (action.mode === 'direct' && action.nonce === undefined) {
        return refuse(state, 'direct_sweep_requires_nonce');
      }
      const viewLocks = action.mirrorLag === true ? state.sweepTabLocks : state.sweepLocks;
      const existing = viewLocks[action.key];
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
        const nextShared = { ...state.sweepLocks, [action.key]: nextLock };
        return accept(
          {
            ...state,
            sweepLocks: nextShared,
            sweepTabLocks: action.mirrorLag === true ? state.sweepTabLocks : nextShared,
            sweepTabMirrorStale: action.mirrorLag === true ? true : state.sweepTabMirrorStale,
          },
          [
            { kind: 'storage_write', target: 'sweepJournal', detail: action.key },
            { kind: 'broadcast_tx', target: 'sweep', detail: action.expectedHash },
          ],
        );
      }
      if (existing === undefined && Object.keys(state.sweepLocks).length >= MODEL_MAX_SWEEP_ATTEMPTS) {
        return refuse(state, 'sweep_journal_capacity_exceeded');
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
      const nextShared = { ...state.sweepLocks, [action.key]: nextLock };
      return accept(
        {
          ...state,
          sweepLocks: nextShared,
          sweepTabLocks: action.mirrorLag === true ? state.sweepTabLocks : nextShared,
          sweepTabMirrorStale: action.mirrorLag === true ? true : state.sweepTabMirrorStale,
        },
        [
          { kind: 'storage_write', target: 'sweepJournal', detail: action.key },
          { kind: 'broadcast_tx', target: 'sweep', detail: action.expectedHash ?? 'relayed' },
        ],
      );
    }

    case 'resolve_sweep': {
      // MR-16: Broken sweep journal fails closed for resolution too unless reviewed/discarded.
      if (toggles.disableSweepBrokenResolveGuard !== true && state.sweepJournalBroken) {
        return refuse(state, 'sweep_journal_broken');
      }
      const existing = state.sweepLocks[action.key];
      if (existing === undefined) return refuse(state, 'sweep_lock_not_found');
      if (!isUnresolvedSweepStatus(existing.status)) return refuse(state, 'sweep_lock_already_terminal');
      if (action.status === 'replaced' && existing.mode !== 'direct') {
        return refuse(state, 'relayed_sweep_cannot_be_replaced');
      }
      const updated = { ...existing, status: action.status };
      const nextShared = { ...state.sweepLocks, [action.key]: updated };
      return accept(
        {
          ...state,
          sweepLocks: nextShared,
          sweepTabLocks: state.sweepTabMirrorStale ? state.sweepTabLocks : nextShared,
        },
        [{ kind: 'storage_write', target: 'sweepJournal', detail: `${action.key}:${action.status}` }],
      );
    }

    case 'sync_sweep_mirror': {
      return accept({
        ...state,
        sweepTabLocks: state.sweepLocks,
        sweepTabMirrorStale: false,
      });
    }

    case 'corrupt_sweep_journal': {
      return accept({ ...state, sweepJournalBroken: true });
    }

    case 'discard_sweep_journal': {
      if (!action.confirmedReview) return refuse(state, 'discard_requires_two_step_review');
      return accept(
        { ...state, sweepLocks: {}, sweepTabLocks: {}, sweepTabMirrorStale: false, sweepJournalBroken: false },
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
      // MR-05 / MR-06: Crash wipes volatile session, async vault ops, pending disclosures,
      // tab mirror caches, and uncommitted returned hashes while retaining durable journal records
      // and preserving `providerInvoked` uncertainty.
      const survivingAttempts: Record<string, ModelAttemptRecord> = {};
      for (const [id, rec] of Object.entries(state.attempts)) {
        if (rec.durableStatus === 'unknown') {
          survivingAttempts[id] = {
            ...rec,
            status: 'unknown',
            durableStatus: 'unknown',
            hash: undefined,
            nonce: undefined,
            replacements: [],
            unsavedReturnedHash: false,
            observedOutcome: 'no-hash',
            reorged: false,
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
        pendingVaultUnlock: undefined,
        pendingVaultSave: undefined,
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
        sweepTabLocks: state.sweepLocks,
        sweepTabMirrorStale: false,
      });
    }
  }
}
