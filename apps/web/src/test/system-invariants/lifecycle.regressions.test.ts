/**
 * Preliminary regression tests for GP-SYSTEM-INVARIANTS-A covering all 12
 * required categories against real GhostPay production modules on origin/main.
 *
 * Strictly test-only; zero production files modified.
 */

import { createReceipt, parseReceipt, PRESETS } from '@ghostpay/ux-receipts';
import type { VaultRecord } from '@ghostpay/ux-vault/portable';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAttempt } from '../../lib/attemptStatus';
import {
  ATTEMPT_JOURNAL_KEY,
  addReplacement,
  attemptTxDigest,
  beginAttempt,
  clearAttempt,
  finishAttempt,
  finishReturnedAttempt,
  readAttempts,
  recordAttemptNonce,
  removeUnsentAttempt,
  withAttemptJournal,
  type WalletAttempt,
} from '../../lib/duplicateAttemptJournal';
import { blankDraft, draftSlot, openDraft, sealDraft } from '../../lib/invoiceDraft';
import {
  authorizeKeyExport,
  deleteEncryptedVault,
  loadedKeysRecoverable,
  requireSecretExportAuthorization,
  saveEncryptedVault,
  setKeyVaultStoreForTests,
  unlockEncryptedVault,
} from '../../lib/keyVault';
import { buildFinal, createPayContext, reviewInvoice } from '../../lib/pay';
import { exportEncryptedPayment } from '../../lib/paymentKeyExport';
import { bindReceiptToInvoice, receiptBindingForInvoice, signReceipt } from '../../lib/receipts';
import { proposeInvoiceMatch, registrationFromInvoice } from '../../lib/reconciliationMatch';
import { checkpointSlot } from '../../lib/scanCursorSlot';
import {
  captureSessionBackupGuard,
  captureSessionGuard,
  clearSession,
  exportKeystore,
  generateSession,
  getSessionBackup,
  getSessionPublic,
  importKeystore,
  markKeystoreDownloaded,
  revealViewingKey,
  suspendSession,
  verifyDownloadedBackup,
  withSessionSecrets,
} from '../../lib/session';
import { inspectPaymentKeys, parsePublicRecord } from '../../lib/stealthExport';
import { readSweepAttempts, SWEEP_JOURNAL_KEY, SweepJournalUnavailableError, writeSweepAttempt } from '../../lib/sweepAttemptJournal';
import { approvedPaymentOutcome } from '../../lib/transactionOutcome';
import { sendViaWallet, type WalletSession } from '../../lib/wallet';
import { prepareWalletTransaction, WALLET_DISCLOSURE_MS, WalletDisclosureController } from '../../lib/walletDisclosure';
import { FAKE_ROUTER, fakeManifest } from '../fakeManifest';
import { NOW, USDC_84532 } from '../invoiceFixtures';
import { createTestLocks, stubJournalWindow } from '../locks';
import {
  createControllableWallet,
  createDeferredKeyVaultStore,
  createFaultableStorage,
  createSyntheticRpc,
  createSyntheticSettlementFixture,
  deterministicHex32,
  FAST_SCRYPT,
  installDualClock,
  mapAttemptStorage,
  SYNTHETIC_PASSPHRASE,
  SYNTHETIC_PAYER,
  verifyCrossFeatureConservation,
} from './harness';

const ACTION_KEY_1 = deterministicHex32(101);
const HASH_1 = deterministicHex32(201);
const HASH_2 = deterministicHex32(202);
const HASH_3 = deterministicHex32(203);

describe('GP-SYSTEM-INVARIANTS preliminary regressions (12 categories)', () => {
  let restoreClock: (() => void) | undefined;

  afterEach(() => {
    restoreClock?.();
    restoreClock = undefined;
    setKeyVaultStoreForTests(undefined);
    clearSession();
    vi.unstubAllGlobals();
  });

  // 1. Invalid state transitions
  it('1. invalid state transitions: refuses unverified overwrite, unconfirmed clear, hash overwrite, and nonce mutation', async () => {
    const store = createDeferredKeyVaultStore();
    setKeyVaultStoreForTests(store);

    generateSession();
    await saveEncryptedVault(SYNTHETIC_PASSPHRASE, FAST_SCRYPT, store);
    // Replace with freshly generated unverified keys
    generateSession();
    expect(getSessionBackup()?.verified).toBe(false);
    await expect(unlockEncryptedVault(SYNTHETIC_PASSPHRASE, store)).rejects.toThrow();

    // Journal invalid transitions
    const jStore = mapAttemptStorage();
    const attempt = beginAttempt(
      {
        key: ACTION_KEY_1,
        chainId: 84532,
        account: SYNTHETIC_PAYER,
        kind: 'payment',
        txDigest: attemptTxDigest(84532, SYNTHETIC_PAYER, FAKE_ROUTER, '0x1234', 0n),
      },
      jStore,
    );
    // Unconfirmed clear refused
    expect(() => clearAttempt(attempt.id, false, jStore)).toThrow();
    // Duplicate begin refused
    expect(() =>
      beginAttempt(
        { key: ACTION_KEY_1, chainId: 84532, account: SYNTHETIC_PAYER, kind: 'payment' },
        jStore,
      ),
    ).toThrow();
    // Finish with HASH_1, then conflicting HASH_2 refused (P0-HASH / REC-P0-02)
    finishAttempt(attempt, HASH_1, jStore);
    expect(() => finishAttempt(attempt, HASH_2, jStore)).toThrow();

    // removeUnsentAttempt must NEVER remove a submitted attempt
    removeUnsentAttempt(attempt, jStore);
    expect(readAttempts(jStore)).toHaveLength(1);
    expect(readAttempts(jStore)[0]?.hash).toBe(HASH_1);

    // Nonce set once; mutating to another nonce refused
    const locks = createTestLocks();
    const saved = readAttempts(jStore)[0] as WalletAttempt;
    await recordAttemptNonce(HASH_1, 4, saved, { storage: jStore, lockManager: locks });
    await expect(recordAttemptNonce(HASH_1, 5, saved, { storage: jStore, lockManager: locks })).rejects.toThrow();
  });

  // 2. Stale authorization
  it('2. stale authorization: WalletDisclosureController rejects expiry, clock regression, and revision revocation', async () => {
    const clk = installDualClock(1_750_000_000_000, 10_000);
    restoreClock = () => { clk.restore(); };

    const ctrl = new WalletDisclosureController();
    const unmount = ctrl.mount();
    ctrl.allowPresentation(true);
    const req = prepareWalletTransaction(84532, SYNTHETIC_PAYER, { to: FAKE_ROUTER, data: '0x1234', value: 0n });

    // 2a. Clock advances past 120s TTL before use
    const p1 = ctrl.request(req.disclosure);
    const pending1 = ctrl.getSnapshot();
    expect(pending1).toBeDefined();
    ctrl.approve(pending1!);
    const approval1 = await p1;
    approval1.assertCurrent();
    clk.advance(WALLET_DISCLOSURE_MS, WALLET_DISCLOSURE_MS);
    expect(() => approval1.assertCurrent()).toThrow();

    // 2b. Wall clock regression fails closed
    const p2 = ctrl.request(req.disclosure);
    const pending2 = ctrl.getSnapshot();
    ctrl.approve(pending2!);
    const approval2 = await p2;
    clk.regressWall(1);
    expect(() => approval2.assertCurrent()).toThrow();

    // 2c. Monotonic clock regression fails closed
    const p3 = ctrl.request(req.disclosure);
    const pending3 = ctrl.getSnapshot();
    ctrl.approve(pending3!);
    const approval3 = await p3;
    clk.regressMonotonic(1);
    expect(() => approval3.assertCurrent()).toThrow();

    // 2d. Presentation disallow / revoke invalidates approval
    const p4 = ctrl.request(req.disclosure);
    const pending4 = ctrl.getSnapshot();
    ctrl.approve(pending4!);
    const approval4 = await p4;
    ctrl.allowPresentation(false);
    expect(() => approval4.assertCurrent()).toThrow();
    unmount();
  });

  // 3. Changed invoice terms
  it('3. changed invoice terms: expired invoice refused at buildFinal and tampered amount rejected at receipt binding', async () => {
    const fixture = await createSyntheticSettlementFixture({ token: USDC_84532, tokenAmount: '100', feePolicy: 'seller_pays' });
    const manifest = fakeManifest(84532);
    const review = reviewInvoice(fixture.parsed, NOW, { status: 'loaded', manifest });
    const ctx = await createPayContext(review, undefined, { nowSeconds: NOW });

    // Building after invoice expiry fails closed
    expect(() => buildFinal(ctx, { nowSeconds: fixture.parsed.invoice.expiresAt })).toThrow();
    expect(() => buildFinal(ctx, { nowSeconds: fixture.parsed.invoice.expiresAt + 1 })).toThrow();

    // Cross-feature conservation holds on genuine fixture
    const conservation = verifyCrossFeatureConservation({
      invoiceRequestedMinorUnits: 100_000_000n,
      feePolicy: 'seller_pays',
      preparedGross: fixture.expectedGross,
      preparedFee: fixture.expectedFee,
      preparedNet: fixture.expectedNet,
      settledNet: fixture.expectedNet,
      receiptNet: fixture.expectedNet,
    });
    expect(conservation).toEqual({ ok: true, reasons: [] });

    // Tampered netAmount in ScanMatch refused by receiptBindingForInvoice
    const pub = getSessionPublic()!;
    const tamperedMatch = {
      ...fixture.match,
      metadata: { ...fixture.match.metadata!, netAmount: fixture.expectedNet - 1n },
    };
    expect(() =>
      withSessionSecrets((s) => receiptBindingForInvoice(fixture.parsed, tamperedMatch, pub.signerPublicKey, s.keys, NOW)),
    ).toThrow();
  });

  // 4. Session locking
  it('4. session locking: suspend revokes active guard, preserves backup guard, and vault step-up persists after delete (L1-02)', async () => {
    const store = createDeferredKeyVaultStore();
    setKeyVaultStoreForTests(store);

    generateSession();
    const activeGuard = captureSessionGuard();
    const backupGuard = captureSessionBackupGuard();
    const keystore = await exportKeystore(SYNTHETIC_PASSPHRASE, FAST_SCRYPT);
    markKeystoreDownloaded(backupGuard);
    expect(getSessionBackup()?.backedUp).toBe(true);
    expect(getSessionBackup()?.verified).toBe(false);

    // Suspend revokes active guard, but backup verification still works
    suspendSession();
    expect(() => activeGuard()).toThrow();
    expect(() => captureSessionGuard()).toThrow();
    await verifyDownloadedBackup(keystore, SYNTHETIC_PASSPHRASE);
    expect(getSessionBackup()?.verified).toBe(true);

    // Unlock from vault, then delete vault -> step-up stays armed (L1-02)
    await saveEncryptedVault(SYNTHETIC_PASSPHRASE, FAST_SCRYPT, store);
    const savedCiphertext = await store.get();
    expect(savedCiphertext).toBeDefined();
    await unlockEncryptedVault(SYNTHETIC_PASSPHRASE, store);
    await deleteEncryptedVault(savedCiphertext!, store, SYNTHETIC_PASSPHRASE);
    expect(await loadedKeysRecoverable(store)).toBe(false);
    expect(getSessionBackup()?.vaultStepUp).toBe(true);
    await expect(authorizeKeyExport('', store)).rejects.toThrow();
    await expect(authorizeKeyExport(SYNTHETIC_PASSPHRASE, store)).resolves.toBeTypeOf('function');
  });

  // 5. Cancellation
  it('5. cancellation: AbortSignal cancels disclosure, keystore import, backup verify, and secret export authorization', async () => {
    const store = createDeferredKeyVaultStore();
    setKeyVaultStoreForTests(store);
    generateSession();
    const ks = await exportKeystore(SYNTHETIC_PASSPHRASE, FAST_SCRYPT);
    await saveEncryptedVault(SYNTHETIC_PASSPHRASE, FAST_SCRYPT, store);

    const aborted = new AbortController();
    aborted.abort();

    // Disclosure
    const ctrl = new WalletDisclosureController();
    const unmount = ctrl.mount();
    ctrl.allowPresentation(true);
    const req = prepareWalletTransaction(84532, SYNTHETIC_PAYER, { to: FAKE_ROUTER, data: '0x1234', value: 0n });
    await expect(ctrl.request(req.disclosure, aborted.signal)).rejects.toThrow();
    unmount();

    // Keystore import, backup verify, and secret export re-auth
    await expect(importKeystore(ks, SYNTHETIC_PASSPHRASE, aborted.signal)).rejects.toThrow();
    await expect(verifyDownloadedBackup(ks, SYNTHETIC_PASSPHRASE, aborted.signal)).rejects.toThrow();
    await expect(
      requireSecretExportAuthorization({ kind: 'vault', passphrase: SYNTHETIC_PASSPHRASE }, aborted.signal, store),
    ).rejects.toThrow();
  });

  // 6. Duplicate callbacks
  it('6. duplicate callbacks: idempotent finishAttempt, idempotent addReplacement, and duplicate disclosure approve/cancel', async () => {
    const ctrl = new WalletDisclosureController();
    const unmount = ctrl.mount();
    ctrl.allowPresentation(true);
    const req = prepareWalletTransaction(84532, SYNTHETIC_PAYER, { to: FAKE_ROUTER, data: '0x1234', value: 0n });
    const p = ctrl.request(req.disclosure);
    const pending = ctrl.getSnapshot()!;
    ctrl.approve(pending);
    // Duplicate approve and late cancel are no-ops
    ctrl.approve(pending);
    ctrl.cancel(pending);
    const approval = await p;
    approval.assertCurrent();
    unmount();

    const jStore = mapAttemptStorage();
    const a = beginAttempt({ key: ACTION_KEY_1, chainId: 84532, account: SYNTHETIC_PAYER, kind: 'payment' }, jStore);
    finishAttempt(a, HASH_1, jStore);
    // Duplicate identical finishAttempt is idempotent
    finishAttempt(a, HASH_1, jStore);
    expect(readAttempts(jStore)).toHaveLength(1);
    const rep1 = addReplacement(a.id, HASH_1, 3, HASH_2, jStore);
    const rep2 = addReplacement(a.id, HASH_1, 3, HASH_2, jStore);
    expect(rep1.replacements).toEqual([HASH_2]);
    expect(rep2.replacements).toEqual([HASH_2]);
  });

  // 7. Storage failures
  it('7. storage failures: quota/corrupt/non-string/readback mismatch fail closed; unsaved hash blocks clear', async () => {
    const fStore = createFaultableStorage();
    fStore.setFault('corrupt_json');
    expect(() => readAttempts(fStore)).toThrow();

    fStore.setFault('non_string_return');
    expect(() => readAttempts(fStore)).toThrow();

    fStore.setFault('none');
    fStore.setFault('quota_exceeded', 1);
    expect(() =>
      beginAttempt({ key: ACTION_KEY_1, chainId: 84532, account: SYNTHETIC_PAYER, kind: 'payment' }, fStore),
    ).toThrow();

    fStore.setFault('readback_mismatch');
    expect(() =>
      beginAttempt({ key: ACTION_KEY_1, chainId: 84532, account: SYNTHETIC_PAYER, kind: 'payment' }, fStore),
    ).toThrow();

    // Unsaved returned hash blocks clearAttempt (JRNL-L4)
    const fStore2 = createFaultableStorage();
    const a = beginAttempt({ key: ACTION_KEY_1, chainId: 84532, account: SYNTHETIC_PAYER, kind: 'payment' }, fStore2);
    fStore2.setFault('quota_exceeded');
    const locks = createTestLocks();
    await expect(finishReturnedAttempt(a, HASH_1, { storage: fStore2, lockManager: locks }, fStore2)).rejects.toThrow();
    fStore2.setFault('none');
    expect(() => clearAttempt(a.id, true, fStore2)).toThrow();

    // Corrupt sweep journal throws typed SweepJournalUnavailableError
    const sweepStore = createFaultableStorage();
    sweepStore.backing.set(SWEEP_JOURNAL_KEY, '{not-valid-json');
    expect(() => readSweepAttempts(sweepStore)).toThrow(SweepJournalUnavailableError);
    sweepStore.backing.delete(SWEEP_JOURNAL_KEY);
    sweepStore.setFault('quota_exceeded');
    expect(() =>
      writeSweepAttempt(
        { chainId: 84532, owner: SYNTHETIC_PAYER, nonce: 0, expectedHash: HASH_1, status: 'submitted' },
        sweepStore,
      ),
    ).toThrow(SweepJournalUnavailableError);
  });

  // 8. Network timeouts & RPC faults
  it('8. network timeouts and RPC faults: reorged block, inclusion-without-receipt, timeout, and chainId mismatch fail closed', async () => {
    const digest = attemptTxDigest(84532, SYNTHETIC_PAYER, FAKE_ROUTER, '0x1234', 0n);
    const attempt: WalletAttempt = {
      id: '11111111-1111-4111-8111-111111111111',
      key: ACTION_KEY_1,
      chainId: 84532,
      account: SYNTHETIC_PAYER.toLowerCase(),
      kind: 'payment',
      createdAt: 1_750_000_000_000,
      status: 'submitted',
      hash: HASH_1,
      txDigest: digest,
      nonce: 2,
    };

    const synth = createSyntheticRpc({ chainId: 84532, headBlock: 250n });
    const blockHash200 = `0x${(200n).toString(16).padStart(64, '0')}`;
    synth.state.txs.set(HASH_1, {
      hash: HASH_1,
      from: SYNTHETIC_PAYER,
      to: FAKE_ROUTER,
      input: '0x1234',
      value: '0x0',
      chainId: '0x14a34',
      nonce: '0x2',
      blockNumber: '0xc8',
      blockHash: blockHash200,
    });
    synth.state.receipts.set(HASH_1, {
      transactionHash: HASH_1,
      to: FAKE_ROUTER,
      blockNumber: '0xc8',
      blockHash: blockHash200,
      status: '0x1',
    });

    // Canonical mined confirms
    const confirmed = await resolveAttempt(synth.rpc, attempt);
    expect(confirmed.state).toBe('confirmed');

    // Reorg block 200 -> canonical check rejects receipt and reports reorged pending
    synth.reorgBlock(200n, HASH_3);
    const reorged = await resolveAttempt(synth.rpc, attempt);
    expect(reorged).toEqual({ state: 'pending', reorged: true, nonce: 2 });

    // Inclusion without receipt -> unusable -> rpc-error
    synth.state.receipts.delete(HASH_1);
    expect(await resolveAttempt(synth.rpc, attempt)).toEqual({ state: 'rpc-error' });

    // Timeout -> rpc-error
    synth.state.timeoutMethods.add('eth_getTransactionByHash');
    expect(await resolveAttempt(synth.rpc, attempt)).toEqual({ state: 'rpc-error' });

    // Wrong chain RPC -> rpc-error
    const wrongChain = createSyntheticRpc({ chainId: 11155111 });
    expect(await resolveAttempt(wrongChain.rpc, attempt)).toEqual({ state: 'rpc-error' });

    // Post-approval outcome never claims nothing was sent
    const postApprove = approvedPaymentOutcome(new Error('network error'), true, HASH_1);
    expect(postApprove.phase).toBe('broadcast-unknown');
    expect(postApprove.approvalHash).toBe(HASH_1);
  });

  // 9. Incorrect settlement observations
  it('9. incorrect settlement observations: rejects unverified claims, wrong amounts, late auto-link, and double-link', async () => {
    const fixture = await createSyntheticSettlementFixture({ token: USDC_84532, tokenAmount: '100', feePolicy: 'seller_pays' });
    const inv = fixture.parsed.invoice;
    const reg = registrationFromInvoice(inv, NOW * 1000);
    const sellerKeyId = `seller-${inv.signer.slice(0, 12)}`;
    const baseObs: VaultRecord = {
      version: 1,
      id: `${sellerKeyId}:84532:${fixture.txHash}:${fixture.stealthAddress.toLowerCase()}:${fixture.blockHash}:1`,
      sellerKeyId,
      chainId: inv.chainId,
      transactionHash: fixture.txHash,
      blockNumber: '200',
      blockHash: fixture.blockHash,
      blockTimestamp: String(NOW + 10),
      logIndex: 1,
      stealthAddress: fixture.stealthAddress.toLowerCase(),
      asset: USDC_84532.toLowerCase(),
      amountMinorUnits: fixture.expectedNet.toString(),
      viewTagMatched: true,
      recordedAt: (NOW + 15) * 1000,
      evidenceStatus: 'verified-at-scan',
      evidenceSource: 'verified-router-scan',
      provenance: 'live-scan',
    };

    // Unverified/pending observation must NOT propose an invoice link
    const pendingObs: VaultRecord = { ...baseObs, evidenceStatus: 'pending-at-scan' };
    expect(proposeInvoiceMatch(pendingObs, [reg], [pendingObs])).toEqual({ kind: 'none' });

    // Wrong net amount must NOT propose an invoice link
    const wrongAmtObs: VaultRecord = { ...baseObs, amountMinorUnits: (fixture.expectedNet - 1n).toString() };
    expect(proposeInvoiceMatch(wrongAmtObs, [reg], [wrongAmtObs])).toEqual({ kind: 'none' });

    // Late observation (blockTimestamp >= expiresAt) is marked ambiguous late-observation, not auto-matched
    const lateObs: VaultRecord = { ...baseObs, blockTimestamp: String(inv.expiresAt + 10) };
    const lateProp = proposeInvoiceMatch(lateObs, [reg], [lateObs]);
    expect(lateProp.kind).toBe('ambiguous');
    if (lateProp.kind === 'ambiguous') {
      expect(lateProp.reason).toBe('late-observation');
    }

    // Live quarantined linked record keeps invoice reserved (LATE-LM1)
    const quarantinedLinked: VaultRecord = {
      ...baseObs,
      evidenceStatus: 'unverified-at-scan',
      invoiceDigest: reg.invoiceDigest,
    };
    const secondObs: VaultRecord = { ...baseObs, id: `${baseObs.id}-2`, transactionHash: HASH_2 };
    expect(proposeInvoiceMatch(secondObs, [reg], [quarantinedLinked, secondObs])).toEqual({ kind: 'none' });
  });

  // 10. Receipt mismatches
  it('10. receipt mismatches: signed receipt rejects wrong signer/amount/chain/asset and ux-receipts enforces redaction & secret-key guards', async () => {
    const fixture = await createSyntheticSettlementFixture({ token: USDC_84532, tokenAmount: '100', feePolicy: 'seller_pays' });
    const pub = getSessionPublic()!;
    const binding = withSessionSecrets((s) =>
      receiptBindingForInvoice(fixture.parsed, fixture.match, pub.signerPublicKey, s.keys, NOW),
    );
    const signed = withSessionSecrets((s) =>
      signReceipt(
        {
          invoiceDigest: binding.invoiceDigest,
          chainId: binding.chainId,
          txHash: binding.txHash!,
          stealthAddress: binding.stealthAddress!,
          asset: binding.asset,
          amountMinorUnits: binding.amountMinorUnits,
          issuedAt: NOW,
        },
        s.signingKey,
      ),
    );

    // Valid binding succeeds
    expect(bindReceiptToInvoice(signed, binding).receipt.invoiceDigest).toBe(binding.invoiceDigest);
    // Mismatched amount / chain / asset / trusted signer all fail closed
    expect(() => bindReceiptToInvoice(signed, { ...binding, amountMinorUnits: '1' })).toThrow();
    expect(() => bindReceiptToInvoice(signed, { ...binding, chainId: 11155111 })).toThrow();
    expect(() => bindReceiptToInvoice(signed, { ...binding, asset: 'native' })).toThrow();
    expect(() =>
      bindReceiptToInvoice(signed, { ...binding, trustedSignerPublicKey: `0x02${'f'.repeat(64)}` }),
    ).toThrow();

    // Unsigned ux-receipts guards
    const validUx = await createReceipt(
      {
        createdAt: '2026-12-09T00:00:00.000Z',
        chain: 'eip155:84532',
        asset: { symbol: 'USDC', decimals: 6 },
        amountBase: '99750000',
        memo: 'Consulting',
        txHash: fixture.txHash,
        sender: SYNTHETIC_PAYER,
        recipient: fixture.stealthAddress,
        recipientKind: 'stealth',
      },
      PRESETS.standard,
    );
    expect(parseReceipt(JSON.stringify(validUx)).ok).toBe(true);
    // Forbidden secret-like field name refused
    const withForbidden = JSON.stringify({ ...validUx, privateKey: '0x11' });
    expect(parseReceipt(withForbidden).ok).toBe(false);
    // Secret-like memo (64-hex string) refused
    await expect(
      createReceipt(
        {
          createdAt: '2026-12-09T00:00:00.000Z',
          chain: 'eip155:84532',
          asset: { symbol: 'USDC', decimals: 6 },
          amountBase: '99750000',
          memo: `0x${'a'.repeat(64)}`,
          txHash: fixture.txHash,
          sender: SYNTHETIC_PAYER,
          recipient: fixture.stealthAddress,
          recipientKind: 'stealth',
        },
        PRESETS.full,
      ),
    ).rejects.toThrow();
  });

  // 11. Unsupported recovery data
  it('11. unsupported recovery data: rejects corrupt/truncated exports, wrong-key backups, and contract-code targets', async () => {
    expect(() => parsePublicRecord('not-json')).toThrow();
    expect(() => inspectPaymentKeys(JSON.stringify({ format: 'ghostpay-stealth-keypair-v99', version: 99 }))).toThrow();

    // Wrong-key backup verification refused
    generateSession();
    const ksA = await exportKeystore(SYNTHETIC_PASSPHRASE, FAST_SCRYPT);
    generateSession(); // Seller B
    await expect(verifyDownloadedBackup(ksA, SYNTHETIC_PASSPHRASE)).rejects.toThrow();

    // Contract/EIP-7702 stealth address refused by exportEncryptedPayment (`eth_getCode !== '0x'`)
    const fixture = await createSyntheticSettlementFixture({ token: 'native', tokenAmount: '1', feePolicy: 'seller_pays' });
    const store = createDeferredKeyVaultStore();
    setKeyVaultStoreForTests(store);
    await saveEncryptedVault(SYNTHETIC_PASSPHRASE, FAST_SCRYPT, store);

    const synth = createSyntheticRpc({ chainId: 84532 });
    // Deploy non-empty bytecode (EIP-7702 delegation prefix) at the stealth address
    synth.state.code.set(fixture.stealthAddress.toLowerCase(), '0xef01001111111111111111111111111111111111111111');
    await expect(
      exportEncryptedPayment(
        fixture.match,
        { kind: 'vault', passphrase: SYNTHETIC_PASSPHRASE },
        SYNTHETIC_PASSPHRASE,
        { rpc: synth.rpc, ...FAST_SCRYPT },
      ),
    ).rejects.toThrow(/contract|code|smart/i);
  });

  // 12. Cross-session isolation
  it('12. cross-session isolation: switching seller keys invalidates guards, isolates drafts, and isolates checkpoint slots', async () => {
    const sellerA = generateSession();
    const guardA = captureSessionGuard();
    const vkA = revealViewingKey();
    const slotA = checkpointSlot(vkA, 84532, sellerA.metaAddress);
    vkA.fill(0);
    const draftSlotA = draftSlot(sellerA);
    const sealedA = await sealDraft(
      draftSlotA,
      { ...blankDraft(84532), token: USDC_84532, tokenAmount: '42', minimalMetadata: false },
    );

    // Switch to Seller B
    const sellerB = generateSession();
    expect(() => guardA()).toThrow();
    const vkB = revealViewingKey();
    const slotB = checkpointSlot(vkB, 84532, sellerB.metaAddress);
    vkB.fill(0);
    expect(slotB).not.toBe(slotA);
    const draftSlotB = draftSlot(sellerB);
    expect(draftSlotB).not.toBe(draftSlotA);
    // Seller B cannot decrypt Seller A's sealed draft
    await expect(openDraft(draftSlotA, sealedA)).rejects.toThrow();
    await expect(openDraft(draftSlotB, sealedA)).rejects.toThrow();
  });

  // Bonus cross-check: sendViaWallet rolls back unsent unknown attempt on authority failure before provider invoke
  it('sendViaWallet rolls back unsent unknown attempt when authority fails before provider invocation (QA-5)', async () => {
    const mem = stubJournalWindow(vi.stubGlobal);
    const wallet = createControllableWallet();
    let allow = true;
    const session: WalletSession = {
      wallet: { id: 'mock', name: 'Mock', kind: 'eip6963', provider: wallet },
      account: SYNTHETIC_PAYER,
      chainId: 84532,
      disclosure: () => {
        // Flip authority right after disclosure resolves, before provider call
        allow = false;
        return Promise.resolve({ assertCurrent: () => undefined });
      },
    };
    await expect(
      sendViaWallet(session, { to: FAKE_ROUTER, data: '0x1234', value: 0n }, () => {
        if (!allow) throw new Error('session revoked');
      }),
    ).rejects.toThrow(/session revoked/);
    expect(wallet.sendCount()).toBe(0);
    // Journal must have no leftover blocking record
    const stored = mem.get(ATTEMPT_JOURNAL_KEY);
    expect(stored === undefined || stored === '[]').toBe(true);
    // Ensure withAttemptJournal works cleanly after rollback
    const count = await withAttemptJournal((s) => readAttempts(s).length);
    expect(count).toBe(0);
  });
});
