/**
 * Executable system invariants (INV-01..INV-20) updated per MR-01..MR-16 and
 * reconciled with `#1033` accepted finality semantics, plus the registry of
 * FABLE_REVIEW_REQUIRED entries (FABLE-INV-01..FABLE-INV-06).
 */

import {
  attemptTupleKey,
  expectedRouterFee,
  hasRecoverableCopyForUnlock,
  MODEL_DISCLOSURE_TTL_MS,
  MODEL_MAX_ATTEMPTS,
  MODEL_MAX_REPLACEMENTS,
  MODEL_MAX_SWEEP_ATTEMPTS,
  MODEL_MAX_SWEEP_OTHER_HASHES,
} from './transitions';
import type {
  FableInvariantEntry,
  InvariantViolation,
  ModelSystemState,
  SystemAction,
  TransitionResult,
} from './types';

export const FABLE_REVIEW_INVARIANTS: readonly FableInvariantEntry[] = Object.freeze([
  {
    id: 'FABLE-INV-01',
    title: 'Cross-process localStorage linearizability gap for scan checkpoints',
    classification: 'FABLE_REVIEW_REQUIRED',
    resolutionStatus: 'sweep admission fixed in sweepAttemptStore.ts (IDB strict tx under Web Lock); scan checkpoint localStorage CAS limit accepted',
    stages: [9, 12],
    summary:
      'Scan checkpoint CAS still uses localStorage. Two renderer processes with stale caches can pass its checks concurrently. Sweep admission uses a strict IndexedDB transaction under a Web Lock.',
    sourceRefs: [
      'apps/web/src/lib/sweepAttemptStore.ts',
      'apps/web/src/state.tsx',
      'apps/web/src/lib/scanClient.ts:950-980',
      'docs/audits/fund-recovery-register-20261203.md:11',
    ],
  },
  {
    id: 'FABLE-INV-02',
    title: 'Post-disclosure / pre-broadcast gas-buffer and simulation TOCTOU window in sendPayment',
    classification: 'FABLE_REVIEW_REQUIRED',
    resolutionStatus: '60s gas-buffer TTL enforced in payExec.ts (SI-P2-a); no post-disclosure gasPrice/eth_call re-check within 60s (accepted limit)',
    stages: [5, 7],
    summary:
      'guardRouterPayment, assertBufferStillSufficient, and simulateCall execute before the up-to-120s wallet disclosure wait and 20s journal lock wait; inside sendViaWallet invoke() only deadline/buffer-freshness and recheckWallet re-run.',
    sourceRefs: [
      'apps/web/src/lib/payExec.ts:552-628',
      'apps/web/src/lib/wallet.ts:561-609',
    ],
  },
  {
    id: 'FABLE-INV-03',
    title: 'Wall-clock invoice expiry rejection in receiptBindingForInvoice vs settled/late-accepted reconciliation',
    classification: 'FABLE_REVIEW_REQUIRED',
    resolutionStatus: 'fixed in receipts.ts (blockTimestamp < expiresAt; OD-1 rejects late-accepted payments regardless of wall clock)',
    stages: [10, 11],
    summary:
      'receiptBindingForInvoice evaluates settlement timing against canonical blockTimestamp < expiresAt (OD-1: late-accepted payments never receive a bound receipt), independent of wall-clock scan time.',
    sourceRefs: [
      'apps/web/src/lib/receipts.ts:90-101',
      'apps/web/src/components/ReceiptPanel.tsx:161,192',
      'packages/ux-vault/src/reconciliation-portable.ts',
    ],
  },
  {
    id: 'FABLE-INV-04',
    title: 'Cross-tab vault deletion during async scrypt unlock window',
    classification: 'FABLE_REVIEW_REQUIRED',
    resolutionStatus: 'fixed in keyVault.ts (rechecks persisted vault record after decryption; independent backup stays unverified)',
    stages: [2, 3],
    summary:
      'Unlock checks the persisted record after decryption. The backup gate rechecks that record before relying on it because another tab can still delete or replace the vault. Independent backup verification remains separate.',
    sourceRefs: [
      'apps/web/src/lib/keyVault.ts:394-410',
      'apps/web/src/lib/session.ts:578-595',
    ],
  },
  {
    id: 'FABLE-INV-05',
    title: 'Pending mempool original tx masking user-linked pending replacement tx',
    classification: 'FABLE_REVIEW_REQUIRED',
    resolutionStatus: 'fixed in attemptStatus.ts (decisive linked replacement beats pending original; both-pending stays pending per SI-P5-b)',
    stages: [8],
    summary:
      'resolveSubmitted checks linked replacements before querying account nonce: canonical mined or mismatching replacements resolve immediately, while two pending calls competing for the same nonce stay pending until original drops or account nonce advances.',
    sourceRefs: [
      'apps/web/src/lib/attemptStatus.ts:165-198',
    ],
  },
  {
    id: 'FABLE-INV-06',
    title: 'Scanner !resumed retryFrom floor clamp and unreadable-vault checkpoint interaction (LATE-M1)',
    classification: 'FABLE_REVIEW_REQUIRED',
    resolutionStatus: 'open/documented scanner !resumed retryFrom floor clamp and LATE-M1 unreadable-vault checkpoint interaction',
    stages: [9, 10],
    summary:
      'When !resumed (no saved cursor) and vault records already exist below finalizedThrough, retryFrom does not lower persistenceFloor and persistable clamps next >= floor; combined with LATE-M1 unreadable-vault fail-closed checkpoint blocking.',
    sourceRefs: [
      'apps/web/src/lib/scanClient.ts:613-623,785-800',
      'docs/engineering/SECURITY_FINDINGS.md:31',
    ],
  },
]);

/**
 * Checks straightforward state and step invariants over `(prev, next, action, result)`.
 * Returns an empty array iff every checked invariant holds.
 */
export function checkSystemInvariants(
  prev: ModelSystemState,
  next: ModelSystemState,
  action: SystemAction,
  result: TransitionResult,
): readonly InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  const fail = (id: string, message: string): void => {
    violations.push({ id, message });
  };

  // INV-01: Pairwise distinct session keys
  if (next.session.keys !== undefined) {
    const k = next.session.keys;
    if (k.spendingKey === k.viewingKey || k.signingKey === k.spendingKey || k.signingKey === k.viewingKey) {
      fail('INV-01', 'Session keys are not pairwise distinct.');
    }
  }

  // INV-02: Session revision monotonicity (except full crash/restart reset to 0)
  if (action.type !== 'crash_and_restart' && next.session.revision < prev.session.revision) {
    fail('INV-02', `Session revision regressed from ${prev.session.revision} to ${next.session.revision}.`);
  }

  // INV-03: Suspended session never executes active signing / issuance / sweep / export
  if (
    prev.session.mode === 'suspended' &&
    result.ok &&
    (action.type === 'create_invoice' ||
      action.type === 'issue_bound_receipt' ||
      action.type === 'begin_sweep' ||
      action.type === 'export_stealth_key' ||
      action.type === 'waive_backup')
  ) {
    fail('INV-03', `Action ${action.type} succeeded while session was suspended.`);
  }

  // INV-04: Sole-copy unverified keys never overwritten on unlock without explicit confirmation (MR-02 / MR-09)
  if (
    (action.type === 'unlock_vault' || action.type === 'begin_unlock_vault') &&
    result.ok &&
    prev.session.mode !== 'empty' &&
    !hasRecoverableCopyForUnlock(prev) &&
    action.replaceUnsavedKeys !== true
  ) {
    fail('INV-04', 'Unverified sole-copy keys were overwritten without replaceUnsavedKeys=true.');
  }
  if (
    action.type === 'finish_unlock_vault' &&
    result.ok &&
    prev.pendingVaultUnlock !== undefined &&
    prev.session.mode !== 'empty' &&
    prev.session.revision !== prev.pendingVaultUnlock.capturedRevision &&
    !hasRecoverableCopyForUnlock(prev) &&
    !prev.pendingVaultUnlock.replaceUnsavedKeys
  ) {
    fail('INV-04', 'finish_unlock_vault overwrote newly created unverified keys.');
  }

  // INV-05: Vault step-up authority remains armed across same-tab vault deletion within the same session (L1-02 / MR-02)
  if (
    action.type === 'delete_vault' &&
    result.ok &&
    prev.session.custody?.authority.vaultStepUpRecordId !== undefined &&
    next.session.revision === prev.session.revision &&
    next.session.custody?.authority.vaultStepUpRecordId === undefined
  ) {
    fail('INV-05', 'Deleting persisted vault disarmed session vault step-up (L1-02 violation).');
  }

  // INV-06: Downloading keystore never directly grants external='verified'
  if (
    action.type === 'mark_keystore_downloaded' &&
    result.ok &&
    prev.session.custody?.authority.external === 'none' &&
    next.session.custody?.authority.external === 'verified'
  ) {
    fail('INV-06', 'mark_keystore_downloaded directly marked backup verified without verification.');
  }

  // INV-07: Invoice fee conservation, policy schedule, minimal metadata, and cross-feature consistency (MR-11)
  for (const inv of Object.values(next.invoices)) {
    if (inv.grossMinorUnits <= 0n || inv.netMinorUnits <= 0n || inv.feeMinorUnits < 0n) {
      fail('INV-07', `Invoice ${inv.digest} has non-positive or negative amounts.`);
    }
    if (inv.grossMinorUnits !== inv.netMinorUnits + inv.feeMinorUnits) {
      fail('INV-07', `Invoice ${inv.digest} violates gross === net + fee.`);
    }
    if (inv.feeMinorUnits !== expectedRouterFee(inv.grossMinorUnits)) {
      fail('INV-07', `Invoice ${inv.digest} fee disagrees with 25 bps router split.`);
    }
    if (inv.minimalMetadata && inv.hasMemoOrItems) {
      fail('INV-07', `Invoice ${inv.digest} has minimalMetadata=true with memo or line items.`);
    }
  }
  for (const obs of Object.values(next.observations)) {
    if (obs.linkedInvoiceDigest !== undefined) {
      const inv = next.invoices[obs.linkedInvoiceDigest];
      if (inv !== undefined && obs.netMinorUnits !== inv.netMinorUnits) {
        fail('INV-07', `Linked observation ${obs.id} net differs from invoice ${inv.digest}.`);
      }
    }
  }

  // INV-08: Wallet disclosure pending/approval clock non-regression, expiry, and revision binding (MR-07)
  if (action.type === 'approve_disclosure' && result.ok) {
    const p = prev.walletAuth.pending;
    if (p === undefined) {
      fail('INV-08', 'approve_disclosure succeeded without a matching pending prompt.');
    } else if (
      p.aborted ||
      !prev.walletAuth.mounted ||
      !prev.walletAuth.presentationAllowed ||
      p.revision !== prev.walletAuth.revision ||
      prev.clock.wallMs < p.observedWallMs ||
      prev.clock.monotonicMs < p.observedMonotonicMs ||
      prev.clock.wallMs - p.startedWallMs >= MODEL_DISCLOSURE_TTL_MS ||
      prev.clock.monotonicMs - p.startedMonotonicMs >= MODEL_DISCLOSURE_TTL_MS
    ) {
      fail('INV-08', 'approve_disclosure approved an expired, aborted, stale-revision, or clock-regressed prompt.');
    }
  }
  if (action.type === 'begin_payment_attempt' && result.ok) {
    const appr = prev.walletAuth.lastApproval;
    if (appr === undefined) {
      fail('INV-08', 'Payment attempt began without wallet disclosure approval.');
    } else if (
      !prev.walletAuth.mounted ||
      !prev.walletAuth.presentationAllowed ||
      appr.revision !== prev.walletAuth.revision ||
      prev.clock.wallMs < appr.observedWallMs ||
      prev.clock.monotonicMs < appr.observedMonotonicMs ||
      prev.clock.wallMs - appr.approvedWallMs >= MODEL_DISCLOSURE_TTL_MS ||
      prev.clock.monotonicMs - appr.approvedMonotonicMs >= MODEL_DISCLOSURE_TTL_MS
    ) {
      fail('INV-08', 'Payment attempt began with expired, revoked, or clock-regressed approval.');
    }
  }

  // INV-09: Every broadcast_tx (payment or sweep) is preceded by durable commit in strict order (MR-13)
  if (action.type === 'begin_payment_attempt' && result.ok) {
    const broadcastIdx = result.effects.findIndex((e) => e.kind === 'broadcast_tx');
    const commitIdx = result.effects.findIndex((e) => e.kind === 'idb_commit');
    if (broadcastIdx >= 0 && (commitIdx < 0 || commitIdx > broadcastIdx)) {
      fail('INV-09', 'Payment broadcast_tx occurred without prior durable attempt journal commit.');
    }
  }
  if (action.type === 'begin_sweep' && result.ok) {
    const broadcastIdx = result.effects.findIndex((e) => e.kind === 'broadcast_tx');
    const commitIdx = result.effects.findIndex((e) => e.kind === 'storage_write');
    if (broadcastIdx >= 0 && (commitIdx < 0 || commitIdx > broadcastIdx)) {
      fail('INV-09', 'Sweep broadcast_tx occurred without prior durable sweep lock write.');
    }
  }

  // INV-10: At most one active attempt per (chainId, account, actionKey) tuple and bounded count <= 128 (MR-12)
  const attempts = Object.values(next.attempts);
  if (attempts.length > MODEL_MAX_ATTEMPTS) {
    fail('INV-10', `Attempt journal exceeded cap (${attempts.length} > ${MODEL_MAX_ATTEMPTS}).`);
  }
  const seenTuples = new Set<string>();
  for (const a of attempts) {
    const tuple = attemptTupleKey(a.chainId, a.account, a.actionKey);
    if (seenTuples.has(tuple)) {
      fail('INV-10', `Duplicate active attempt for (chainId, account, actionKey) tuple ${tuple}.`);
    }
    seenTuples.add(tuple);
  }

  // INV-11: Submitted hash immutability (except crash_and_restart dropping unsaved in-memory hash)
  if (action.type !== 'crash_and_restart' && action.type !== 'clear_attempt') {
    for (const [id, prevRec] of Object.entries(prev.attempts)) {
      const nextRec = next.attempts[id];
      if (prevRec.status === 'submitted' && nextRec !== undefined) {
        if (nextRec.status !== 'submitted' || nextRec.hash !== prevRec.hash) {
          fail('INV-11', `Submitted attempt ${id} hash mutated from ${prevRec.hash ?? 'none'} to ${nextRec.hash ?? 'none'}.`);
        }
      }
    }
  }

  // INV-12: remove_unsent_attempt never removes an invoked (including post-crash) or submitted attempt (MR-05)
  if (action.type === 'remove_unsent_attempt' && result.ok) {
    const prevRec = prev.attempts[action.id];
    if (prevRec !== undefined && (prevRec.providerInvoked || prevRec.status === 'submitted')) {
      fail('INV-12', `remove_unsent_attempt removed invoked/submitted attempt ${action.id}.`);
    }
  }

  // INV-13: Clearing requires confirmation and cannot clear an unsaved returned hash
  if (action.type === 'clear_attempt' && result.ok) {
    if (!action.confirmed) fail('INV-13', 'clear_attempt succeeded without explicit confirmation.');
    const prevRec = prev.attempts[action.id];
    if (prevRec?.unsavedReturnedHash === true) {
      fail('INV-13', `clear_attempt cleared attempt ${action.id} while returned hash was still saving.`);
    }
  }

  // INV-14: Nonce immutability & replacement bounds
  for (const [id, rec] of Object.entries(next.attempts)) {
    const prevRec = prev.attempts[id];
    if (prevRec?.nonce !== undefined && rec.nonce !== prevRec.nonce && action.type !== 'crash_and_restart') {
      fail('INV-14', `Attempt ${id} nonce mutated from ${prevRec.nonce} to ${String(rec.nonce)}.`);
    }
    if (rec.replacements.length > MODEL_MAX_REPLACEMENTS) {
      fail('INV-14', `Attempt ${id} exceeded replacement limit.`);
    }
    if (rec.hash !== undefined && rec.replacements.includes(rec.hash)) {
      fail('INV-14', `Attempt ${id} listed original hash as replacement.`);
    }
  }

  // INV-15: Non-canonical receipt never yields confirmed/reverted outcome
  if (
    action.type === 'resolve_attempt_outcome' &&
    result.ok &&
    !action.canonicalBlockMatches &&
    (next.attempts[action.id]?.observedOutcome === 'confirmed' || next.attempts[action.id]?.observedOutcome === 'reverted')
  ) {
    fail('INV-15', `Attempt ${action.id} accepted mined outcome without canonical block-hash match.`);
  }

  // INV-16: Dual-RPC disagreement, LATE-M1 unreadable vault, floor clamp, and replay pin hold scanner checkpoint (MR-08)
  if (action.type === 'scan_page') {
    if (action.dualRpcDisagrees && next.scanner.checkpointNextBlock !== prev.scanner.checkpointNextBlock) {
      fail('INV-16', 'Scanner checkpoint advanced despite dual-RPC disagreement.');
    }
    if (
      prev.scanner.reconciliationVaultUnreadable &&
      next.scanner.checkpointNextBlock > prev.scanner.checkpointNextBlock
    ) {
      fail('INV-16', 'Scanner checkpoint advanced while reconciliation vault was unreadable (LATE-M1).');
    }
    if (
      next.scanner.pinnedRetryBlock !== undefined &&
      next.scanner.checkpointNextBlock > next.scanner.pinnedRetryBlock &&
      next.scanner.checkpointNextBlock > prev.scanner.checkpointNextBlock
    ) {
      fail('INV-16', 'Scanner checkpoint advanced past replayable unverified retry pin.');
    }
    if (
      next.scanner.checkpointNextBlock < prev.scanner.persistenceFloor &&
      next.scanner.checkpointNextBlock > prev.scanner.checkpointNextBlock
    ) {
      fail('INV-16', 'Scanner checkpoint advanced below persistenceFloor.');
    }
  }

  // INV-17: At most one non-tombstoned live observation linked per invoice
  const linkedPerInvoice = new Map<string, number>();
  for (const obs of Object.values(next.observations)) {
    if (obs.linkedInvoiceDigest !== undefined && obs.status !== 'invalidated-after-reorg') {
      linkedPerInvoice.set(obs.linkedInvoiceDigest, (linkedPerInvoice.get(obs.linkedInvoiceDigest) ?? 0) + 1);
    }
  }
  for (const [digest, count] of linkedPerInvoice) {
    if (count > 1) fail('INV-17', `Invoice ${digest} has ${count} active non-tombstoned linked observations.`);
  }

  // INV-18: Bound receipts bind verified non-late settlement, invoice terms, stealthAddress, txHash, metaAddress (MR-10)
  for (const r of Object.values(next.receipts)) {
    const inv = next.invoices[r.invoiceDigest];
    const obs = next.observations[r.observationId];
    if (inv === undefined) {
      fail('INV-18', `Bound receipt references unknown invoice ${r.invoiceDigest}.`);
    } else if (
      r.chainId !== inv.chainId ||
      r.asset !== inv.asset ||
      r.amountMinorUnits !== inv.netMinorUnits ||
      r.signerPublicKey !== inv.signerPublicKey ||
      r.metaAddress !== inv.metaAddress
    ) {
      fail('INV-18', `Bound receipt for ${r.invoiceDigest} disagrees with invoice terms.`);
    }
    if (obs === undefined) {
      fail('INV-18', `Bound receipt references missing observation ${r.observationId}.`);
    } else {
      if (inv !== undefined && (obs.lateAccepted || obs.blockTimestamp >= inv.expiresAt)) {
        fail('INV-18', `Bound receipt issued for late settlement ${obs.id} (OD-1 violation).`);
      }
      if (
        action.type === 'issue_bound_receipt' &&
        result.ok &&
        r.observationId === action.observationId &&
        r.invoiceDigest === action.invoiceDigest &&
        (obs.status !== 'verified-at-scan' || !obs.viaRouter)
      ) {
        fail('INV-18', `Bound receipt issued for unverified/non-router observation ${obs.id}.`);
      }
      if (
        r.txHash !== obs.txHash.toLowerCase() ||
        r.stealthAddress !== obs.stealthAddress.toLowerCase() ||
        r.amountMinorUnits !== obs.netMinorUnits
      ) {
        fail('INV-18', `Bound receipt for ${r.invoiceDigest} disagrees with observation ${obs.id}.`);
      }
    }
  }

  // INV-19: Sweep journal broken latch blocks begin AND resolve (MR-16), cap <= 64, direct requires nonce, otherHashes <= 3 (MR-03/04/15)
  if ((action.type === 'begin_sweep' || action.type === 'resolve_sweep') && result.ok && prev.sweepJournalBroken) {
    fail('INV-19', `${action.type} succeeded while sweepJournalBroken latch was active.`);
  }
  const sweepLocks = Object.values(next.sweepLocks);
  if (sweepLocks.length > MODEL_MAX_SWEEP_ATTEMPTS) {
    fail('INV-19', `Sweep journal exceeded cap (${sweepLocks.length} > ${MODEL_MAX_SWEEP_ATTEMPTS}).`);
  }
  for (const lock of sweepLocks) {
    if (lock.otherHashes.length > MODEL_MAX_SWEEP_OTHER_HASHES) {
      fail('INV-19', `Sweep lock ${lock.key} exceeded MAX_OTHER_HASHES.`);
    }
    if (lock.mode === 'direct' && lock.nonce === undefined) {
      fail('INV-19', `Direct sweep lock ${lock.key} has undefined nonce.`);
    }
    if (lock.mode === 'relayed' && lock.status === 'replaced') {
      fail('INV-19', `Relayed sweep lock ${lock.key} entered replaced state.`);
    }
  }

  // INV-20: Crash/restart clears volatile memory, async vault windows, and mirror lag while preserving durable store (MR-05/06/09)
  if (action.type === 'crash_and_restart') {
    if (
      next.session.mode !== 'empty' ||
      next.session.keys !== undefined ||
      next.walletAuth.pending !== undefined ||
      next.pendingVaultUnlock !== undefined ||
      next.pendingVaultSave !== undefined ||
      next.sweepTabMirrorStale
    ) {
      fail('INV-20', 'crash_and_restart left volatile session, disclosure, pending vault op, or sweep mirror lag active.');
    }
    if (prev.persistedVault !== next.persistedVault) {
      fail('INV-20', 'crash_and_restart altered persisted vault.');
    }
    for (const [id, prevRec] of Object.entries(prev.attempts)) {
      const nextRec = next.attempts[id];
      if (nextRec === undefined) {
        fail('INV-20', `crash_and_restart lost durable attempt record ${id}.`);
      } else if (nextRec.providerInvoked !== prevRec.providerInvoked) {
        fail('INV-20', `crash_and_restart lost providerInvoked uncertainty flag on attempt ${id}.`);
      }
    }
  }

  return violations;
}
