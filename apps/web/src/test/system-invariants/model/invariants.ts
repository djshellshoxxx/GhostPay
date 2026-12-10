/**
 * Straightforward executable system invariants (INV-01..INV-20) and explicit
 * registry of genuinely ambiguous or high-complexity invariants marked
 * FABLE_REVIEW_REQUIRED (FABLE-INV-01..FABLE-INV-06).
 */

import { isSessionBackupVerified, MODEL_MAX_ATTEMPTS, MODEL_MAX_REPLACEMENTS, MODEL_MAX_SWEEP_OTHER_HASHES } from './transitions';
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
    title: 'Cross-process localStorage linearizability gap for sweep locks and scan checkpoints',
    classification: 'FABLE_REVIEW_REQUIRED',
    stages: [9, 12],
    summary:
      'Synchronous localStorage-only sweep locks (REC-P1-03) and scan checkpoint CAS lack Web Locks and IndexedDB strict durability; two renderer processes with stale localStorage caches can pass local CAS checks concurrently.',
    sourceRefs: [
      'apps/web/src/lib/sweepAttemptJournal.ts:7-18',
      'apps/web/src/state.tsx',
      'apps/web/src/lib/scanClient.ts:950-980',
      'docs/audits/fund-recovery-register-20261203.md:11',
    ],
  },
  {
    id: 'FABLE-INV-02',
    title: 'Post-disclosure / pre-broadcast gas-buffer and simulation TOCTOU window in sendPayment',
    classification: 'FABLE_REVIEW_REQUIRED',
    stages: [5, 7],
    summary:
      'guardRouterPayment, assertBufferStillSufficient, and simulateCall execute before the up-to-120s wallet disclosure wait and 20s journal lock wait; inside sendViaWallet invoke() only deadline/buffer-freshness and recheckWallet re-run.',
    sourceRefs: [
      'apps/web/src/lib/payExec.ts:325-352',
      'apps/web/src/lib/wallet.ts:561-609',
    ],
  },
  {
    id: 'FABLE-INV-03',
    title: 'Wall-clock invoice expiry rejection in receiptBindingForInvoice vs settled/late-accepted reconciliation',
    classification: 'FABLE_REVIEW_REQUIRED',
    stages: [10, 11],
    summary:
      'reconciliation-portable evaluates on-time settlement using blockTimestamp < expiresAt and allows explicit acceptLate confirmation, whereas receiptBindingForInvoice rejects whenever wall-clock nowSeconds >= invoice.expiresAt, blocking receipt issuance for on-time payments scanned after expiry and for late-accepted payments.',
    sourceRefs: [
      'apps/web/src/lib/receipts.ts:90-96',
      'apps/web/src/components/ReceiptPanel.tsx:161,192',
      'packages/ux-vault/src/reconciliation-portable.ts',
    ],
  },
  {
    id: 'FABLE-INV-04',
    title: 'Cross-tab vault deletion during async scrypt unlock window',
    classification: 'FABLE_REVIEW_REQUIRED',
    stages: [2, 3],
    summary:
      'If Tab 2 deletes the IndexedDB vault while Tab 1 is awaiting scrypt decryption inside unlockEncryptedVault -> importKeystore, Tab 1 installs keys with vaultStored=true, verified=true until a later readEncryptedVault or loadedKeysRecoverable check.',
    sourceRefs: [
      'apps/web/src/lib/keyVault.ts:345-362,385-400',
      'apps/web/src/lib/session.ts:578-595',
    ],
  },
  {
    id: 'FABLE-INV-05',
    title: 'Pending mempool original tx masking user-linked pending replacement tx',
    classification: 'FABLE_REVIEW_REQUIRED',
    stages: [8],
    summary:
      'attemptStatus.ts:166 returns { state: "pending" } whenever the original tx is still returned by RPC and accountNonce <= nonce, bypassing resolveReplacements even when a valid pending replacement hash is already linked.',
    sourceRefs: [
      'apps/web/src/lib/attemptStatus.ts:126-175',
    ],
  },
  {
    id: 'FABLE-INV-06',
    title: 'Scanner !resumed retryFrom floor clamp and unreadable-vault checkpoint interaction (LATE-M1)',
    classification: 'FABLE_REVIEW_REQUIRED',
    stages: [9, 10],
    summary:
      'When !resumed (no saved cursor) and vault records already exist below finalizedThrough, retryFrom does not lower persistenceFloor and persistable clamps next >= floor; combined with LATE-M1 unreadable-vault fail-closed checkpoint blocking, crash-resumption guarantees require formal verification.',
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

  // INV-04: Sole-copy unverified keys never overwritten on unlock without explicit confirmation
  if (
    action.type === 'unlock_vault' &&
    result.ok &&
    prev.session.mode !== 'empty' &&
    !isSessionBackupVerified(prev.session.custody) &&
    action.replaceUnsavedKeys !== true
  ) {
    fail('INV-04', 'Unverified sole-copy keys were overwritten without replaceUnsavedKeys=true.');
  }

  // INV-05: Vault step-up remains armed across vault deletion within the same session (L1-02)
  if (
    action.type === 'delete_vault' &&
    result.ok &&
    prev.session.custody?.vaultRecordId !== undefined &&
    next.session.revision === prev.session.revision &&
    next.session.custody?.vaultRecordId === undefined
  ) {
    fail('INV-05', 'Deleting persisted vault disarmed session vault step-up (L1-02 violation).');
  }

  // INV-06: Downloading keystore never directly grants external='verified'
  if (
    action.type === 'mark_keystore_downloaded' &&
    result.ok &&
    prev.session.custody?.external === 'none' &&
    next.session.custody?.external === 'verified'
  ) {
    fail('INV-06', 'mark_keystore_downloaded directly marked backup verified without verification.');
  }

  // INV-07: Invoice fee conservation and minimal metadata honesty
  for (const inv of Object.values(next.invoices)) {
    if (inv.grossMinorUnits !== inv.netMinorUnits + inv.feeMinorUnits) {
      fail('INV-07', `Invoice ${inv.digest} violates gross === net + fee.`);
    }
    if (inv.minimalMetadata && inv.hasMemoOrItems) {
      fail('INV-07', `Invoice ${inv.digest} has minimalMetadata=true with memo or line items.`);
    }
  }

  // INV-08: Wallet disclosure pending bound and clock non-regression
  if (action.type === 'begin_payment_attempt' && result.ok) {
    const appr = prev.walletAuth.lastApproval;
    if (appr === undefined) {
      fail('INV-08', 'Payment attempt began without wallet disclosure approval.');
    } else if (
      prev.clock.wallMs < appr.observedWallMs ||
      prev.clock.monotonicMs < appr.observedMonotonicMs ||
      prev.clock.wallMs - appr.approvedWallMs >= 120_000 ||
      prev.clock.monotonicMs - appr.approvedMonotonicMs >= 120_000
    ) {
      fail('INV-08', 'Payment attempt began with expired or clock-regressed approval.');
    }
  }

  // INV-09: Every broadcast_tx for payment is preceded by an idb_commit in the same step
  if (action.type === 'begin_payment_attempt' && result.ok) {
    const broadcastIdx = result.effects.findIndex((e) => e.kind === 'broadcast_tx');
    const commitIdx = result.effects.findIndex((e) => e.kind === 'idb_commit');
    if (broadcastIdx >= 0 && (commitIdx < 0 || commitIdx > broadcastIdx)) {
      fail('INV-09', 'broadcast_tx occurred without prior durable attempt journal commit.');
    }
  }

  // INV-10: At most one active attempt per actionKey and bounded count
  const attempts = Object.values(next.attempts);
  if (attempts.length > MODEL_MAX_ATTEMPTS) {
    fail('INV-10', `Attempt journal exceeded cap (${attempts.length} > ${MODEL_MAX_ATTEMPTS}).`);
  }
  const seenKeys = new Set<string>();
  for (const a of attempts) {
    if (seenKeys.has(a.actionKey)) {
      fail('INV-10', `Duplicate active attempt for actionKey ${a.actionKey}.`);
    }
    seenKeys.add(a.actionKey);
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

  // INV-12: remove_unsent_attempt never removes an invoked or submitted attempt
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

  // INV-16: Dual-RPC disagreement never advances scanner checkpoint
  if (
    action.type === 'scan_page' &&
    action.dualRpcDisagrees &&
    next.scanner.checkpointNextBlock !== prev.scanner.checkpointNextBlock
  ) {
    fail('INV-16', 'Scanner checkpoint advanced despite dual-RPC disagreement.');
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

  // INV-18: Bound receipts match invoice terms exactly
  for (const r of Object.values(next.receipts)) {
    const inv = next.invoices[r.invoiceDigest];
    if (inv === undefined) {
      fail('INV-18', `Bound receipt references unknown invoice ${r.invoiceDigest}.`);
    } else if (
      r.chainId !== inv.chainId ||
      r.asset !== inv.asset ||
      r.amountMinorUnits !== inv.netMinorUnits ||
      r.signerPublicKey !== inv.signerPublicKey
    ) {
      fail('INV-18', `Bound receipt for ${r.invoiceDigest} disagrees with invoice terms.`);
    }
  }

  // INV-19: Sweep journal broken latch blocks new sweeps and bounds otherHashes
  if (action.type === 'begin_sweep' && result.ok && prev.sweepJournalBroken) {
    fail('INV-19', 'begin_sweep succeeded while sweepJournalBroken latch was active.');
  }
  for (const lock of Object.values(next.sweepLocks)) {
    if (lock.otherHashes.length > MODEL_MAX_SWEEP_OTHER_HASHES) {
      fail('INV-19', `Sweep lock ${lock.key} exceeded MAX_OTHER_HASHES.`);
    }
  }

  // INV-20: Crash/restart clears all volatile session and wallet disclosure state while preserving durable vault
  if (action.type === 'crash_and_restart') {
    if (next.session.mode !== 'empty' || next.session.keys !== undefined || next.walletAuth.pending !== undefined) {
      fail('INV-20', 'crash_and_restart left volatile session or pending disclosure state in memory.');
    }
    if (prev.persistedVault !== next.persistedVault) {
      fail('INV-20', 'crash_and_restart altered persisted vault.');
    }
  }

  return violations;
}
