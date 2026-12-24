import { describe, expect, it } from 'vitest';
import {
  checkSystemInvariants,
  createInitialModelState,
  FABLE_REVIEW_INVARIANTS,
  MODEL_DISCLOSURE_TTL_MS,
  resolveSubmittedModel,
  stepSystemModel,
  type ModelInvoice,
  type ModelKeySet,
  type ModelMutationToggles,
  type ModelSystemState,
  type SystemAction,
  type TransitionResult,
} from './model';

const KEYS_A: ModelKeySet = {
  spendingKey: '0x11',
  viewingKey: '0x22',
  signingKey: '0x33',
  metaAddress: 'st:eth:0xaaa',
  signerPublicKey: '0x02aaa',
};

const KEYS_B: ModelKeySet = {
  spendingKey: '0x44',
  viewingKey: '0x55',
  signingKey: '0x66',
  metaAddress: 'st:eth:0xbbb',
  signerPublicKey: '0x02bbb',
};

const INVOICE_1: ModelInvoice = {
  digest: '0xinv1',
  chainId: 84532,
  asset: 'native',
  grossMinorUnits: 100_000n,
  feeMinorUnits: 250n,
  netMinorUnits: 99_750n,
  feePolicy: 'seller_pays',
  metaAddress: KEYS_A.metaAddress,
  signerPublicKey: KEYS_A.signerPublicKey,
  createdAt: 1_750_000_000,
  expiresAt: 1_750_003_600,
  minimalMetadata: true,
  hasMemoOrItems: false,
  signatureValid: true,
};

function runChecked(
  initial: ModelSystemState,
  actions: readonly SystemAction[],
  toggles?: ModelMutationToggles,
): { state: ModelSystemState; results: TransitionResult[] } {
  let state = initial;
  const results: TransitionResult[] = [];
  for (const action of actions) {
    const res = stepSystemModel(state, action, toggles);
    const violations = checkSystemInvariants(state, res.state, action, res);
    expect(violations, `invariant violation on ${action.type}`).toEqual([]);
    state = res.state;
    results.push(res);
  }
  return { state, results };
}

describe('Independent 12-stage system model (MR-01..MR-16, #1033 finality)', () => {
  it('executes a full happy-path lifecycle from session init through sweep and stealth recovery', () => {
    const init = createInitialModelState(1_750_000_000_000);
    const { state, results } = runChecked(init, [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'mark_keystore_downloaded' },
      { type: 'verify_downloaded_backup', matchesLoaded: true },
      { type: 'save_vault', vaultId: 'v1', passphraseHash: 'pw1', capturedRevision: 1 },
      { type: 'create_invoice', invoice: INVOICE_1 },
      { type: 'mount_disclosure', allowed: true },
      { type: 'wallet_connect', account: '0x1111111111111111111111111111111111111111', chainId: 84532 },
      { type: 'request_disclosure', id: 'd1', method: 'eth_sendTransaction' },
      { type: 'approve_disclosure', id: 'd1' },
      {
        type: 'begin_payment_attempt',
        id: 'a1',
        invoiceDigest: INVOICE_1.digest,
        actionKey: '0xkey1',
        txDigest: '0xdigest1',
        approvalId: 'd1',
        invokeProvider: true,
      },
      { type: 'finish_payment_attempt', id: 'a1', hash: `0x${'a'.repeat(64)}` },
      { type: 'record_attempt_nonce', id: 'a1', nonce: 7 },
      { type: 'resolve_attempt_outcome', id: 'a1', outcome: 'confirmed', canonicalBlockMatches: true },
      {
        type: 'scan_page',
        nextBlock: 101n,
        blockHash: `0x${'b'.repeat(64)}`,
        dualRpcDisagrees: false,
        observation: {
          id: 'obs1',
          chainId: 84532,
          txHash: `0x${'a'.repeat(64)}`,
          stealthAddress: '0x2222222222222222222222222222222222222222',
          asset: 'native',
          netMinorUnits: 99_750n,
          blockNumber: 100n,
          blockHash: `0x${'b'.repeat(64)}`,
          blockTimestamp: 1_750_000_050,
          viaRouter: true,
          verifiedRouterEvidence: true,
          status: 'verified-at-scan',
        },
      },
      { type: 'confirm_reconciliation_match', observationId: 'obs1', invoiceDigest: INVOICE_1.digest },
      { type: 'issue_bound_receipt', observationId: 'obs1', invoiceDigest: INVOICE_1.digest },
      {
        type: 'begin_sweep',
        key: '84532:0x2222222222222222222222222222222222222222',
        chainId: 84532,
        owner: '0x2222222222222222222222222222222222222222',
        mode: 'direct',
        nonce: 0,
        expectedHash: `0x${'c'.repeat(64)}`,
        destinationSafe: true,
      },
      { type: 'resolve_sweep', key: '84532:0x2222222222222222222222222222222222222222', status: 'included' },
      {
        type: 'export_stealth_key',
        stealthAddress: '0x2222222222222222222222222222222222222222',
        chainId: 84532,
        reauthenticated: true,
        targetIsEoa: true,
        keyMatchesAddress: true,
      },
    ]);

    expect(results.every((r) => r.ok)).toBe(true);
    expect(state.attempts['a1']?.observedOutcome).toBe('confirmed');
    expect(state.observations['obs1']?.linkedInvoiceDigest).toBe(INVOICE_1.digest);
    expect(Object.keys(state.receipts)).toHaveLength(1);
    expect(state.sweepLocks['84532:0x2222222222222222222222222222222222222222']?.status).toBe('included');
    expect(state.recoveryExports).toHaveLength(1);
  });

  it('refuses invalid transitions across session, vault, disclosure, journal, reconciliation, receipt, and sweep', () => {
    let s = createInitialModelState(1_750_000_000_000);

    // Identical keys rejected (INV-01)
    let r = stepSystemModel(s, { type: 'generate_session', keys: { ...KEYS_A, viewingKey: KEYS_A.spendingKey } });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('keys_not_distinct');

    // Load A, suspend -> blocks active signing/invoice/waiver, allows backup verification (INV-03/06)
    ({ state: s } = runChecked(s, [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'mark_keystore_downloaded' },
      { type: 'suspend_session' },
    ]));
    expect(s.session.custody?.authority.external).toBe('unverified');

    r = stepSystemModel(s, { type: 'create_invoice', invoice: INVOICE_1 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('session_not_active');

    r = stepSystemModel(s, { type: 'waive_backup' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('session_suspended');

    // Verify backup succeeds while suspended
    ({ state: s } = runChecked(s, [{ type: 'verify_downloaded_backup', matchesLoaded: true }]));
    expect(s.session.custody?.authority.external).toBe('verified');

    // Save vault for A, load unverified B -> unlock refuses without replaceUnsavedKeys (INV-04)
    ({ state: s } = runChecked(s, [
      { type: 'save_vault', vaultId: 'vA', passphraseHash: 'pwA', capturedRevision: s.session.revision },
      { type: 'generate_session', keys: KEYS_B },
    ]));
    r = stepSystemModel(s, { type: 'unlock_vault', passphraseHash: 'pwA' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('unsaved_keys_protected');

    // Explicit replace succeeds, then delete keeps step-up armed in authority while cache shows vaultStored=false (INV-05, MR-02)
    ({ state: s } = runChecked(s, [
      { type: 'unlock_vault', passphraseHash: 'pwA', replaceUnsavedKeys: true },
      { type: 'delete_vault', expectedVaultId: 'vA', passphraseHash: 'pwA' },
    ]));
    expect(s.session.custody?.cache.vaultStored).toBe(false);
    expect(s.session.custody?.authority.vaultStepUpRecordId).toBe('vA');

    // Re-saving requires step-up passphrase (L1-02)
    r = stepSystemModel(s, { type: 'save_vault', vaultId: 'vA2', passphraseHash: 'pwA2', capturedRevision: s.session.revision });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('vault_step_up_required');

    // Disclosure expiry and clock regression refuse payment admission (INV-08)
    ({ state: s } = runChecked(s, [
      { type: 'create_invoice', invoice: INVOICE_1 },
      { type: 'mount_disclosure', allowed: true },
      { type: 'wallet_connect', account: '0x1111111111111111111111111111111111111111', chainId: 84532 },
      { type: 'request_disclosure', id: 'd1', method: 'eth_sendTransaction' },
      { type: 'approve_disclosure', id: 'd1' },
      { type: 'tick_clock', deltaWallMs: MODEL_DISCLOSURE_TTL_MS, deltaMonotonicMs: MODEL_DISCLOSURE_TTL_MS },
    ]));
    r = stepSystemModel(s, {
      type: 'begin_payment_attempt',
      id: 'a1',
      invoiceDigest: INVOICE_1.digest,
      actionKey: '0xk1',
      txDigest: '0xd1',
      approvalId: 'd1',
      invokeProvider: true,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('stale_wallet_approval');
  });

  it('preserves crash-recovery semantics including post-crash providerInvoked uncertainty (INV-12/13/20, MR-05/06)', () => {
    const init = createInitialModelState(1_750_000_000_000);
    const { state: beforeCrash } = runChecked(init, [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'save_vault', vaultId: 'v1', passphraseHash: 'pw1', capturedRevision: 1 },
      { type: 'create_invoice', invoice: INVOICE_1 },
      { type: 'mount_disclosure', allowed: true },
      { type: 'wallet_connect', account: '0x1111111111111111111111111111111111111111', chainId: 84532 },
      { type: 'request_disclosure', id: 'd1', method: 'eth_sendTransaction' },
      { type: 'approve_disclosure', id: 'd1' },
      {
        type: 'begin_payment_attempt',
        id: 'a1',
        invoiceDigest: INVOICE_1.digest,
        actionKey: '0xk1',
        txDigest: '0xd1',
        approvalId: 'd1',
        invokeProvider: true,
      },
      { type: 'finish_payment_attempt', id: 'a1', hash: `0x${'a'.repeat(64)}`, persistFails: true },
    ]);

    const refusedClear = stepSystemModel(beforeCrash, { type: 'clear_attempt', id: 'a1', confirmed: true });
    expect(refusedClear.ok).toBe(false);
    expect(refusedClear.reason).toBe('returned_hash_still_saving');

    // Hard crash drops volatile session & unsaved hash, but keeps durable unknown attempt with providerInvoked=true
    const crashed = stepSystemModel(beforeCrash, { type: 'crash_and_restart' });
    expect(checkSystemInvariants(beforeCrash, crashed.state, { type: 'crash_and_restart' }, crashed)).toEqual([]);
    expect(crashed.state.session.mode).toBe('empty');
    expect(crashed.state.persistedVault?.id).toBe('v1');
    expect(crashed.state.attempts['a1']?.status).toBe('unknown');
    expect(crashed.state.attempts['a1']?.hash).toBeUndefined();
    expect(crashed.state.attempts['a1']?.providerInvoked).toBe(true);

    // Post-crash remove_unsent_attempt MUST still refuse because provider was invoked (MR-05 / INV-12)
    const rollback = stepSystemModel(crashed.state, { type: 'remove_unsent_attempt', id: 'a1' });
    expect(rollback.ok).toBe(false);
    expect(rollback.reason).toBe('cannot_rollback_invoked_or_submitted');
  });

  it('models two-phase async unlock interleaved with cross-tab vault deletion (MR-02/09)', () => {
    const init = createInitialModelState(1_750_000_000_000);
    const { state: s1 } = runChecked(init, [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'save_vault', vaultId: 'v1', passphraseHash: 'pw1', capturedRevision: 1 },
      { type: 'begin_unlock_vault', opId: 'u1', passphraseHash: 'pw1' },
      { type: 'delete_vault', expectedVaultId: 'v1', crossTab: true },
    ]);
    // Cache is stale until checked, shared vault is absent
    expect(s1.persistedVault).toBeUndefined();
    expect(s1.session.custody?.cache.vaultStored).toBe(true);

    // finish_unlock_vault rejects stale deleted vault when verifying presence at finish (#1033 INV-C07)
    const finish = stepSystemModel(s1, { type: 'finish_unlock_vault', opId: 'u1', verifyVaultPresentAtFinish: true });
    expect(finish.ok).toBe(false);
    expect(finish.reason).toBe('vault_deleted_during_unlock');
    expect(finish.state.pendingVaultUnlock).toBeUndefined();
  });

  it('enforces #1033 MR-01 finality, MR-08 scanner pin & LATE-M1, MR-10 OD-1/block-time receipt, MR-12 tuple scope, and MR-03/15/16 sweep rules', () => {
    const replHash = `0x${'2'.repeat(64)}`;
    // MR-01 (#1033 SI-P5-b): both pending with accountNonce <= nonce stays pending
    expect(
      resolveSubmittedModel({
        original: 'pending',
        nonceKnown: true,
        accountNonceRelation: 'le-nonce',
        replacements: [{ hash: replHash, obs: 'pending-same-call' }],
      }),
    ).toEqual({ state: 'pending', reorged: false });

    // MR-01 (#1033 SI-P5-a): canonical mined replacement beats still-pending original
    expect(
      resolveSubmittedModel({
        original: 'pending',
        nonceKnown: true,
        accountNonceRelation: 'le-nonce',
        replacements: [{ hash: replHash, obs: 'confirmed-same-call' }],
      }),
    ).toEqual({
      state: 'replaced',
      hash: replHash,
      kind: 'same-call',
      outcomeState: 'confirmed',
    });

    // MR-01 (#1033): stale inclusion + higher account nonce returns rpc-error; orphan-without-tx sets reorged=true
    expect(
      resolveSubmittedModel({
        original: 'confirmed-noncanonical',
        nonceKnown: true,
        accountNonceRelation: 'gt-nonce',
        replacements: [],
      }),
    ).toEqual({ state: 'rpc-error' });
    expect(
      resolveSubmittedModel({
        original: 'orphan-without-tx',
        nonceKnown: false,
        accountNonceRelation: 'unknown',
        replacements: [],
      }),
    ).toEqual({ state: 'not-found', reorged: true });

    // MR-12: same actionKey under two different accounts is allowed in the abstract model
    const init = createInitialModelState(1_750_000_000_000);
    let { state: s } = runChecked(init, [
      { type: 'generate_session', keys: KEYS_A },
      { type: 'create_invoice', invoice: INVOICE_1 },
      { type: 'mount_disclosure', allowed: true },
      { type: 'wallet_connect', account: '0x1111111111111111111111111111111111111111', chainId: 84532 },
      { type: 'request_disclosure', id: 'd1', method: 'eth_sendTransaction' },
      { type: 'approve_disclosure', id: 'd1' },
      {
        type: 'begin_payment_attempt',
        id: 'a1',
        invoiceDigest: INVOICE_1.digest,
        actionKey: '0xsamekey',
        txDigest: '0xd1',
        approvalId: 'd1',
        invokeProvider: false,
      },
      { type: 'finish_payment_attempt', id: 'a1', hash: `0x${'1'.repeat(64)}` },
      {
        type: 'resolve_submitted_chain',
        id: 'a1',
        chainView: {
          original: 'orphan-without-tx',
          nonceKnown: false,
          accountNonceRelation: 'unknown',
          replacements: [],
        },
      },
      { type: 'wallet_account_changed', account: '0x2222222222222222222222222222222222222222' },
      { type: 'request_disclosure', id: 'd2', method: 'eth_sendTransaction' },
      { type: 'approve_disclosure', id: 'd2' },
      {
        type: 'begin_payment_attempt',
        id: 'a2',
        invoiceDigest: INVOICE_1.digest,
        actionKey: '0xsamekey',
        txDigest: '0xd1',
        approvalId: 'd2',
        invokeProvider: false,
      },
    ]);
    expect(Object.keys(s.attempts)).toHaveLength(2);
    expect(s.attempts['a1']?.observedOutcome).toBe('not-found');
    expect(s.attempts['a1']?.reorged).toBe(true);

    // MR-08: LATE-M1 unreadable reconciliation vault holds checkpoint
    ({ state: s } = runChecked(s, [
      { type: 'set_reconciliation_vault_unreadable', unreadable: true },
      { type: 'scan_page', nextBlock: 50n, blockHash: `0x${'a'.repeat(64)}`, dualRpcDisagrees: false },
    ]));
    expect(s.scanner.checkpointNextBlock).toBe(0n);

    // MR-15 / MR-03 / MR-16: direct sweep requires nonce; mirrorLag stays advisory; broken latch blocks resolve_sweep
    const noNonce = stepSystemModel(s, {
      type: 'begin_sweep',
      key: '84532:0x33',
      chainId: 84532,
      owner: '0x3333333333333333333333333333333333333333',
      mode: 'direct',
      expectedHash: `0x${'1'.repeat(64)}`,
      destinationSafe: true,
    });
    expect(noNonce.ok).toBe(false);
    expect(noNonce.reason).toBe('direct_sweep_requires_nonce');

    ({ state: s } = runChecked(s, [
      {
        type: 'begin_sweep',
        key: '84532:0x33',
        chainId: 84532,
        owner: '0x3333333333333333333333333333333333333333',
        mode: 'direct',
        nonce: 0,
        expectedHash: `0x${'1'.repeat(64)}`,
        destinationSafe: true,
        mirrorLag: true,
      },
    ]));
    expect(s.sweepTabMirrorStale).toBe(true);
    const laggingDuplicate = stepSystemModel(s, {
      type: 'begin_sweep',
      key: '84532:0x33',
      chainId: 84532,
      owner: '0x3333333333333333333333333333333333333333',
      mode: 'direct',
      nonce: 1,
      expectedHash: `0x${'2'.repeat(64)}`,
      destinationSafe: true,
      mirrorLag: true,
    });
    expect(laggingDuplicate.ok).toBe(false);
    expect(laggingDuplicate.reason).toBe('unresolved_sweep_lock');

    ({ state: s } = runChecked(s, [
      { type: 'sync_sweep_mirror' },
      { type: 'corrupt_sweep_journal' },
    ]));
    expect(s.sweepTabMirrorStale).toBe(false);
    const brokenResolve = stepSystemModel(s, { type: 'resolve_sweep', key: '84532:0x33', status: 'included' });
    expect(brokenResolve.ok).toBe(false);
    expect(brokenResolve.reason).toBe('sweep_journal_broken');

    // MR-10 / OD-1 (#1033 INV-C01): on-time payment scanned after expiry binds in block-time mode; late-accepted payment refused
    ({ state: s } = runChecked(s, [
      { type: 'set_reconciliation_vault_unreadable', unreadable: false },
      {
        type: 'scan_page',
        nextBlock: 200n,
        blockHash: `0x${'e'.repeat(64)}`,
        dualRpcDisagrees: false,
        observation: {
          id: 'obs-ontime',
          chainId: 84532,
          txHash: `0x${'d'.repeat(64)}`,
          stealthAddress: '0x4444444444444444444444444444444444444444',
          asset: 'native',
          netMinorUnits: 99_750n,
          blockNumber: 198n,
          blockHash: `0x${'e'.repeat(64)}`,
          blockTimestamp: INVOICE_1.expiresAt - 60,
          viaRouter: true,
          verifiedRouterEvidence: true,
          status: 'verified-at-scan',
        },
      },
      {
        type: 'scan_page',
        nextBlock: 201n,
        blockHash: `0x${'f'.repeat(64)}`,
        dualRpcDisagrees: false,
        observation: {
          id: 'obs-late',
          chainId: 84532,
          txHash: `0x${'f'.repeat(64)}`,
          stealthAddress: '0x5555555555555555555555555555555555555555',
          asset: 'native',
          netMinorUnits: 99_750n,
          blockNumber: 199n,
          blockHash: `0x${'f'.repeat(64)}`,
          blockTimestamp: INVOICE_1.expiresAt + 10,
          viaRouter: true,
          verifiedRouterEvidence: true,
          status: 'verified-at-scan',
        },
      },
      { type: 'tick_clock', deltaWallMs: 4_000_000, deltaMonotonicMs: 4_000_000 },
    ]));
    const onTimeReceipt = stepSystemModel(s, {
      type: 'issue_bound_receipt',
      observationId: 'obs-ontime',
      invoiceDigest: INVOICE_1.digest,
      windowMode: 'block-time',
    });
    expect(onTimeReceipt.ok).toBe(true);
    expect(checkSystemInvariants(s, onTimeReceipt.state, {
      type: 'issue_bound_receipt',
      observationId: 'obs-ontime',
      invoiceDigest: INVOICE_1.digest,
      windowMode: 'block-time',
    }, onTimeReceipt)).toEqual([]);

    ({ state: s } = runChecked(onTimeReceipt.state, [
      { type: 'confirm_reconciliation_match', observationId: 'obs-late', invoiceDigest: INVOICE_1.digest, acceptLate: true },
    ]));
    const lateReceipt = stepSystemModel(s, {
      type: 'issue_bound_receipt',
      observationId: 'obs-late',
      invoiceDigest: INVOICE_1.digest,
      windowMode: 'block-time',
    });
    expect(lateReceipt.ok).toBe(false);
    expect(lateReceipt.reason).toBe('late_payment_receipt_disallowed_od1');
  });

  it('registers all FABLE_REVIEW_REQUIRED invariants with #1033-aligned resolutionStatus', () => {
    expect(FABLE_REVIEW_INVARIANTS).toHaveLength(6);
    for (const entry of FABLE_REVIEW_INVARIANTS) {
      expect(entry.classification).toBe('FABLE_REVIEW_REQUIRED');
      expect(entry.resolutionStatus.length).toBeGreaterThan(0);
      expect(entry.sourceRefs.length).toBeGreaterThan(0);
    }
  });
});
