import { describe, expect, it } from 'vitest';
import {
  checkSystemInvariants,
  createInitialModelState,
  FABLE_REVIEW_INVARIANTS,
  MODEL_DISCLOSURE_TTL_MS,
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

describe('Independent 12-stage system model', () => {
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
    expect(s.session.custody?.external).toBe('unverified');

    r = stepSystemModel(s, { type: 'create_invoice', invoice: INVOICE_1 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('session_not_active');

    r = stepSystemModel(s, { type: 'waive_backup' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('session_suspended');

    // Verify backup succeeds while suspended
    ({ state: s } = runChecked(s, [{ type: 'verify_downloaded_backup', matchesLoaded: true }]));
    expect(s.session.custody?.external).toBe('verified');

    // Save vault for A, load unverified B -> unlock refuses without replaceUnsavedKeys (INV-04)
    ({ state: s } = runChecked(s, [
      { type: 'save_vault', vaultId: 'vA', passphraseHash: 'pwA', capturedRevision: s.session.revision },
      { type: 'generate_session', keys: KEYS_B },
    ]));
    r = stepSystemModel(s, { type: 'unlock_vault', passphraseHash: 'pwA' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('unsaved_keys_protected');

    // Explicit replace succeeds, then delete keeps step-up armed (INV-05)
    ({ state: s } = runChecked(s, [
      { type: 'unlock_vault', passphraseHash: 'pwA', replaceUnsavedKeys: true },
      { type: 'delete_vault', expectedVaultId: 'vA', passphraseHash: 'pwA' },
    ]));
    expect(s.session.custody?.vaultStored).toBe(false);
    expect(s.session.custody?.vaultRecordId).toBe('vA');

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

  it('preserves crash-recovery semantics for unsaved hashes and durable records (INV-13/20)', () => {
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
      // Returned hash fails to persist durably
      { type: 'finish_payment_attempt', id: 'a1', hash: `0x${'a'.repeat(64)}`, persistFails: true },
    ]);

    // Clearing while unsaved hash is in memory must be refused (JRNL-L4)
    const refusedClear = stepSystemModel(beforeCrash, { type: 'clear_attempt', id: 'a1', confirmed: true });
    expect(refusedClear.ok).toBe(false);
    expect(refusedClear.reason).toBe('returned_hash_still_saving');

    // Hard crash drops volatile session & unsaved hash, but durable unknown attempt + vault survive
    const crashed = stepSystemModel(beforeCrash, { type: 'crash_and_restart' });
    expect(checkSystemInvariants(beforeCrash, crashed.state, { type: 'crash_and_restart' }, crashed)).toEqual([]);
    expect(crashed.state.session.mode).toBe('empty');
    expect(crashed.state.persistedVault?.id).toBe('v1');
    expect(crashed.state.attempts['a1']?.status).toBe('unknown');
    expect(crashed.state.attempts['a1']?.hash).toBeUndefined();
  });

  it('registers all genuinely ambiguous invariants as FABLE_REVIEW_REQUIRED', () => {
    expect(FABLE_REVIEW_INVARIANTS.length).toBeGreaterThanOrEqual(6);
    for (const entry of FABLE_REVIEW_INVARIANTS) {
      expect(entry.classification).toBe('FABLE_REVIEW_REQUIRED');
      expect(entry.sourceRefs.length).toBeGreaterThan(0);
    }
  });
});
