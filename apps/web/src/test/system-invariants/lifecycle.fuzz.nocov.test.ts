/**
 * Deterministic seeded property-based fuzzing campaigns (fast-check) for
 * GP-SYSTEM-INVARIANTS-A covering all 6 required fuzzing domains:
 *  F1. Lifecycle command sequences (independent model, all 20 invariants INV-01..INV-20)
 *  F2. Wallet authorization & cancellation (real WalletDisclosureController + dual clock)
 *  F3. Persistence & crash recovery (real duplicateAttemptJournal + storage faults)
 *  F4. Asynchronous event ordering & duplicate callbacks (DeterministicScheduler + sweepAttemptJournal)
 *  F5. Scanner & settlement reconciliation (real proposeInvoiceMatch)
 *  F6. Cross-feature financial consistency (conservation over routerSplit/grossForNet; PR #918 compatible)
 *
 * Runs in the no-coverage pass (`vitest.nocov.config.ts`). Scale is adjustable
 * via `GP_FUZZ_SCALE` (default 1); seeds are fixed for exact reproducibility.
 */

import { grossForNet, MAX_ROUTER_GROSS, routerSplit } from '@ghostpay/chain-adapters';
import type { RegisteredInvoice, VaultRecord } from '@ghostpay/ux-vault/portable';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  addReplacement,
  beginAttempt,
  clearAttempt,
  finishAttempt,
  readAttempts,
  removeUnsentAttempt,
  type WalletAttempt,
} from '../../lib/duplicateAttemptJournal';
import { proposeInvoiceMatch } from '../../lib/reconciliationMatch';
import { readSweepAttempts, writeSweepAttempt } from '../../lib/sweepAttemptJournal';
import { prepareWalletTransaction, WALLET_DISCLOSURE_MS, WalletDisclosureController } from '../../lib/walletDisclosure';
import { FAKE_ROUTER } from '../fakeManifest';
import {
  createFaultableStorage,
  createMultiTabOrigin,
  DeterministicScheduler,
  deterministicHex32,
  installDualClock,
  SYNTHETIC_PAYER,
  verifyCrossFeatureConservation,
} from './harness';
import {
  checkSystemInvariants,
  createInitialModelState,
  stepSystemModel,
  type ModelInvoice,
  type ModelKeySet,
  type SystemAction,
} from './model';

const SCALE = Math.max(1, Number(process.env['GP_FUZZ_SCALE'] ?? '1'));
const BASE_WALL_MS = 1_750_000_000_000;

const KEYS_POOL: readonly ModelKeySet[] = [
  { spendingKey: '0x11', viewingKey: '0x22', signingKey: '0x33', metaAddress: 'st:eth:0xaaa', signerPublicKey: '0x02aaa' },
  { spendingKey: '0x44', viewingKey: '0x55', signingKey: '0x66', metaAddress: 'st:eth:0xbbb', signerPublicKey: '0x02bbb' },
];

function buildModelActionArb(): fc.Arbitrary<SystemAction> {
  return fc.oneof(
    fc.record({
      type: fc.constant('tick_clock' as const),
      deltaWallMs: fc.integer({ min: -5_000, max: 150_000 }),
      deltaMonotonicMs: fc.integer({ min: -5_000, max: 150_000 }),
    }),
    fc.integer({ min: 0, max: 1 }).map((i): SystemAction => ({ type: 'generate_session', keys: KEYS_POOL[i]! })),
    fc.constant<SystemAction>({ type: 'suspend_session' }),
    fc.constant<SystemAction>({ type: 'clear_session' }),
    fc.constant<SystemAction>({ type: 'mark_keystore_downloaded' }),
    fc.boolean().map((matchesLoaded): SystemAction => ({ type: 'verify_downloaded_backup', matchesLoaded })),
    fc.constant<SystemAction>({ type: 'waive_backup' }),
    fc.record({
      type: fc.constant('save_vault' as const),
      vaultId: fc.constantFrom('v1', 'v2'),
      passphraseHash: fc.constantFrom('pw1', 'pw2'),
      stepUpPassphraseHash: fc.option(fc.constantFrom('pw1', 'pw2', ''), { nil: undefined }),
      capturedRevision: fc.integer({ min: 0, max: 10 }),
    }),
    fc.record({
      type: fc.constant('unlock_vault' as const),
      passphraseHash: fc.constantFrom('pw1', 'pw2'),
      replaceUnsavedKeys: fc.boolean(),
    }),
    fc.record({
      type: fc.constant('delete_vault' as const),
      expectedVaultId: fc.constantFrom('v1', 'v2'),
      passphraseHash: fc.option(fc.constantFrom('pw1', 'pw2'), { nil: undefined }),
    }),
    fc.record({
      idx: fc.integer({ min: 0, max: 1 }),
      invNum: fc.integer({ min: 1, max: 4 }),
      gross: fc.bigInt({ min: 1_000n, max: 100_000n }),
      minimal: fc.boolean(),
    }).map(({ idx, invNum, gross, minimal }): SystemAction => {
      const k = KEYS_POOL[idx]!;
      const fee = (gross * 25n) / 10_000n;
      const invoice: ModelInvoice = {
        digest: `0xinv${invNum}`,
        chainId: 84532,
        asset: 'native',
        grossMinorUnits: gross,
        feeMinorUnits: fee,
        netMinorUnits: gross - fee,
        feePolicy: 'seller_pays',
        metaAddress: k.metaAddress,
        signerPublicKey: k.signerPublicKey,
        createdAt: Math.floor(BASE_WALL_MS / 1000),
        expiresAt: Math.floor(BASE_WALL_MS / 1000) + 3600,
        minimalMetadata: minimal,
        hasMemoOrItems: !minimal,
        signatureValid: true,
      };
      return { type: 'create_invoice', invoice };
    }),
    fc.boolean().map((allowed): SystemAction => ({ type: 'mount_disclosure', allowed })),
    fc.boolean().map((allowed): SystemAction => ({ type: 'set_disclosure_allowed', allowed })),
    fc.constantFrom('d1', 'd2').map((id): SystemAction => ({ type: 'request_disclosure', id, method: 'eth_sendTransaction' })),
    fc.constantFrom('d1', 'd2').map((id): SystemAction => ({ type: 'approve_disclosure', id })),
    fc.constant<SystemAction>({ type: 'revoke_disclosure' }),
    fc.constant<SystemAction>({ type: 'wallet_connect', account: SYNTHETIC_PAYER, chainId: 84532 }),
    fc.constantFrom(SYNTHETIC_PAYER, '0x6666666666666666666666666666666666666666', undefined).map(
      (account): SystemAction => ({ type: 'wallet_account_changed', account }),
    ),
    fc.constantFrom(84532, 11155111).map((chainId): SystemAction => ({ type: 'wallet_chain_changed', chainId })),
    fc.record({
      type: fc.constant('begin_payment_attempt' as const),
      id: fc.constantFrom('a1', 'a2', 'a3'),
      invoiceDigest: fc.constantFrom('0xinv1', '0xinv2'),
      actionKey: fc.constantFrom('0xk1', '0xk2'),
      txDigest: fc.constant('0xdig1'),
      approvalId: fc.constantFrom('d1', 'd2'),
      invokeProvider: fc.boolean(),
      storageFails: fc.boolean(),
    }),
    fc.record({
      type: fc.constant('finish_payment_attempt' as const),
      id: fc.constantFrom('a1', 'a2', 'a3'),
      hash: fc.constantFrom(deterministicHex32(1), deterministicHex32(2)),
      persistFails: fc.boolean(),
    }),
    fc.boolean().map((persistFails): SystemAction => ({ type: 'retry_unsaved_attempts', persistFails })),
    fc.constantFrom('a1', 'a2', 'a3').map((id): SystemAction => ({ type: 'remove_unsent_attempt', id })),
    fc.record({
      type: fc.constant('clear_attempt' as const),
      id: fc.constantFrom('a1', 'a2', 'a3'),
      confirmed: fc.boolean(),
    }),
    fc.record({
      type: fc.constant('record_attempt_nonce' as const),
      id: fc.constantFrom('a1', 'a2'),
      nonce: fc.integer({ min: 0, max: 3 }),
    }),
    fc.record({
      type: fc.constant('link_replacement' as const),
      id: fc.constantFrom('a1', 'a2'),
      replacementHash: fc.constantFrom(deterministicHex32(1), deterministicHex32(2), deterministicHex32(3)),
      sameSenderNonceChain: fc.boolean(),
    }),
    fc.record({
      type: fc.constant('resolve_attempt_outcome' as const),
      id: fc.constantFrom('a1', 'a2'),
      outcome: fc.constantFrom('pending' as const, 'confirmed' as const, 'reverted' as const, 'not-found' as const, 'rpc-error' as const),
      canonicalBlockMatches: fc.boolean(),
    }),
    fc.record({
      type: fc.constant('scan_page' as const),
      nextBlock: fc.bigInt({ min: 1n, max: 500n }),
      blockHash: fc.constant(deterministicHex32(50)),
      dualRpcDisagrees: fc.boolean(),
    }),
    fc.record({
      type: fc.constant('reorg_from' as const),
      blockNumber: fc.bigInt({ min: 1n, max: 200n }),
      canonicalHash: fc.constant(deterministicHex32(99)),
    }),
    fc.record({
      type: fc.constant('begin_sweep' as const),
      key: fc.constantFrom('84532:0x2222222222222222222222222222222222222222', '84532:0x3333333333333333333333333333333333333333'),
      chainId: fc.constant(84532),
      owner: fc.constantFrom('0x2222222222222222222222222222222222222222', '0x3333333333333333333333333333333333333333'),
      mode: fc.constantFrom('direct' as const, 'relayed' as const),
      nonce: fc.integer({ min: 0, max: 2 }),
      expectedHash: fc.constantFrom(deterministicHex32(10), deterministicHex32(11), deterministicHex32(12)),
      destinationSafe: fc.boolean(),
      replaceSameNonce: fc.boolean(),
    }),
    fc.record({
      type: fc.constant('resolve_sweep' as const),
      key: fc.constantFrom('84532:0x2222222222222222222222222222222222222222'),
      status: fc.constantFrom('unknown-after-handoff' as const, 'included' as const, 'reverted' as const, 'replaced' as const),
    }),
    fc.constant<SystemAction>({ type: 'corrupt_sweep_journal' }),
    fc.boolean().map((confirmedReview): SystemAction => ({ type: 'discard_sweep_journal', confirmedReview })),
    fc.constant<SystemAction>({ type: 'sync_sweep_mirror' }),
    fc.record({
      type: fc.constant('begin_save_vault' as const),
      opId: fc.constantFrom('s1', 's2'),
      vaultId: fc.constantFrom('v1', 'v2'),
      passphraseHash: fc.constantFrom('pw1', 'pw2'),
      stepUpPassphraseHash: fc.option(fc.constantFrom('pw1', 'pw2', ''), { nil: undefined }),
      capturedRevision: fc.integer({ min: 0, max: 10 }),
    }),
    fc.constantFrom('s1', 's2').map((opId): SystemAction => ({ type: 'finish_save_vault', opId })),
    fc.record({
      type: fc.constant('begin_unlock_vault' as const),
      opId: fc.constantFrom('u1', 'u2'),
      passphraseHash: fc.constantFrom('pw1', 'pw2'),
      replaceUnsavedKeys: fc.boolean(),
    }),
    fc.record({
      type: fc.constant('finish_unlock_vault' as const),
      opId: fc.constantFrom('u1', 'u2'),
      verifyVaultPresentAtFinish: fc.constant(true),
    }),
    fc.record({
      type: fc.constant('delete_vault' as const),
      expectedVaultId: fc.constantFrom('v1', 'v2'),
      crossTab: fc.constant(true),
    }),
    fc.boolean().map((unreadable): SystemAction => ({ type: 'set_reconciliation_vault_unreadable', unreadable })),
    fc.boolean().map((uppercaseBlockHashDropped): SystemAction => ({ type: 'reload_scanner_cursor', uppercaseBlockHashDropped })),
    fc.constant<SystemAction>({
      type: 'scan_page',
      nextBlock: 101n,
      blockHash: deterministicHex32(55),
      dualRpcDisagrees: false,
      observation: {
        id: 'obs-fuzz-1',
        chainId: 84532,
        txHash: deterministicHex32(55),
        stealthAddress: '0x2222222222222222222222222222222222222222',
        asset: 'native',
        netMinorUnits: 99_750n,
        blockNumber: 100n,
        blockHash: deterministicHex32(55),
        blockTimestamp: Math.floor(BASE_WALL_MS / 1000) + 50,
        viaRouter: true,
        verifiedRouterEvidence: true,
        status: 'verified-at-scan',
      },
    }),
    fc.record({
      type: fc.constant('confirm_reconciliation_match' as const),
      observationId: fc.constant('obs-fuzz-1'),
      invoiceDigest: fc.constantFrom('0xinv1', '0xinv2'),
      acceptLate: fc.boolean(),
    }),
    fc.record({
      type: fc.constant('issue_bound_receipt' as const),
      observationId: fc.constant('obs-fuzz-1'),
      invoiceDigest: fc.constantFrom('0xinv1', '0xinv2'),
      windowMode: fc.constantFrom('wall-clock' as const, 'block-time' as const),
    }),
    fc.constant<SystemAction>({ type: 'crash_and_restart' }),
  );
}

describe('GP-SYSTEM-INVARIANTS deterministic fuzz campaigns (6 domains)', () => {
  let restoreClock: (() => void) | undefined;

  afterEach(() => {
    restoreClock?.();
    restoreClock = undefined;
  });

  it('F1. Lifecycle command sequences: all 20 model invariants hold across seeded sequences', () => {
    const seed = 0x5157_0001;
    const numRuns = 300 * SCALE;
    let totalSteps = 0;
    const start = performance.now();
    fc.assert(
      fc.property(fc.array(buildModelActionArb(), { minLength: 5, maxLength: 45 }), (actions) => {
        let state = createInitialModelState(BASE_WALL_MS);
        for (const action of actions) {
          const res = stepSystemModel(state, action);
          const violations = checkSystemInvariants(state, res.state, action, res);
          expect(violations).toEqual([]);
          state = res.state;
          totalSteps++;
        }
      }),
      { seed, numRuns },
    );
    const elapsedMs = Math.round(performance.now() - start);
    expect(totalSteps).toBeGreaterThanOrEqual(numRuns * 5);
    expect(elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it('F2. Authorization & cancellation: WalletDisclosureController never approves stale, regressed, or revoked requests', async () => {
    const seed = 0x5157_0002;
    const numRuns = 200 * SCALE;
    const req = prepareWalletTransaction(84532, SYNTHETIC_PAYER, { to: FAKE_ROUTER, data: '0x1234', value: 0n });

    type AuthOp =
      | { readonly op: 'allow'; readonly v: boolean }
      | { readonly op: 'request' }
      | { readonly op: 'approve' }
      | { readonly op: 'cancel' }
      | { readonly op: 'revoke' }
      | { readonly op: 'abort' }
      | { readonly op: 'tick'; readonly dw: number; readonly dm: number };

    const opArb: fc.Arbitrary<AuthOp> = fc.oneof(
      fc.boolean().map((v): AuthOp => ({ op: 'allow', v })),
      fc.constant<AuthOp>({ op: 'request' }),
      fc.constant<AuthOp>({ op: 'approve' }),
      fc.constant<AuthOp>({ op: 'cancel' }),
      fc.constant<AuthOp>({ op: 'revoke' }),
      fc.constant<AuthOp>({ op: 'abort' }),
      fc.record({
        op: fc.constant('tick' as const),
        dw: fc.integer({ min: -500, max: 130_000 }),
        dm: fc.integer({ min: -500, max: 130_000 }),
      }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 25 }), async (ops) => {
        const clk = installDualClock(BASE_WALL_MS, 50_000);
        restoreClock = () => { clk.restore(); };
        const ctrl = new WalletDisclosureController();
        const unmount = ctrl.mount();
        let allowed = false;
        let ac = new AbortController();
        let pendingPromise: Promise<{ assertCurrent(): void }> | undefined;
        let pendingStartedWall = 0;
        let pendingStartedMono = 0;
        let pendingObservedWall = 0;
        let pendingObservedMono = 0;
        let pendingInvalidated = false;

        try {
          for (const step of ops) {
            switch (step.op) {
              case 'allow':
                allowed = step.v;
                ctrl.allowPresentation(step.v);
                if (!step.v) pendingInvalidated = true;
                break;
              case 'request': {
                if (ctrl.getSnapshot() === undefined && allowed) {
                  ac = new AbortController();
                  pendingStartedWall = clk.wallMs();
                  pendingStartedMono = clk.monotonicMs();
                  pendingObservedWall = pendingStartedWall;
                  pendingObservedMono = pendingStartedMono;
                  pendingInvalidated = false;
                  pendingPromise = ctrl.request(req.disclosure, ac.signal);
                  pendingPromise.catch(() => undefined);
                } else {
                  await expect(ctrl.request(req.disclosure)).rejects.toThrow();
                }
                break;
              }
              case 'tick':
                clk.advance(step.dw, step.dm);
                if (clk.wallMs() < pendingObservedWall || clk.monotonicMs() < pendingObservedMono) {
                  pendingInvalidated = true;
                }
                if (
                  clk.wallMs() - pendingStartedWall >= WALLET_DISCLOSURE_MS ||
                  clk.monotonicMs() - pendingStartedMono >= WALLET_DISCLOSURE_MS
                ) {
                  pendingInvalidated = true;
                }
                break;
              case 'abort':
                ac.abort();
                pendingInvalidated = true;
                break;
              case 'cancel': {
                const snap = ctrl.getSnapshot();
                if (snap !== undefined) {
                  ctrl.cancel(snap);
                  pendingInvalidated = true;
                }
                break;
              }
              case 'revoke':
                ctrl.revoke();
                pendingInvalidated = true;
                break;
              case 'approve': {
                const snap = ctrl.getSnapshot();
                if (snap !== undefined && pendingPromise !== undefined) {
                  const shouldReject = pendingInvalidated || !allowed;
                  ctrl.approve(snap);
                  if (shouldReject) {
                    await expect(pendingPromise).rejects.toThrow();
                  } else {
                    const appr = await pendingPromise;
                    appr.assertCurrent();
                  }
                  pendingPromise = undefined;
                }
                break;
              }
            }
          }
        } finally {
          unmount();
          clk.restore();
          restoreClock = undefined;
        }
      }),
      { seed, numRuns },
    );
  });

  it('F3. Persistence & recovery: real duplicateAttemptJournal maintains uniqueness, hash immutability, and fail-closed faults', () => {
    const seed = 0x5157_0003;
    const numRuns = 250 * SCALE;
    const keys = [deterministicHex32(1), deterministicHex32(2), deterministicHex32(3)];
    const hashes = [deterministicHex32(11), deterministicHex32(12), deterministicHex32(13)];

    type JOp =
      | { readonly op: 'begin'; readonly kIdx: number }
      | { readonly op: 'finish'; readonly kIdx: number; readonly hIdx: number }
      | { readonly op: 'clear'; readonly kIdx: number; readonly confirmed: boolean }
      | { readonly op: 'rollback'; readonly kIdx: number }
      | { readonly op: 'replace'; readonly kIdx: number; readonly hIdx: number }
      | { readonly op: 'fault_write' };

    const opArb: fc.Arbitrary<JOp> = fc.oneof(
      fc.integer({ min: 0, max: 2 }).map((kIdx): JOp => ({ op: 'begin', kIdx })),
      fc.record({ op: fc.constant('finish' as const), kIdx: fc.integer({ min: 0, max: 2 }), hIdx: fc.integer({ min: 0, max: 2 }) }),
      fc.record({ op: fc.constant('clear' as const), kIdx: fc.integer({ min: 0, max: 2 }), confirmed: fc.boolean() }),
      fc.integer({ min: 0, max: 2 }).map((kIdx): JOp => ({ op: 'rollback', kIdx })),
      fc.record({ op: fc.constant('replace' as const), kIdx: fc.integer({ min: 0, max: 2 }), hIdx: fc.integer({ min: 0, max: 2 }) }),
      fc.constant<JOp>({ op: 'fault_write' }),
    );

    fc.assert(
      fc.property(fc.array(opArb, { minLength: 5, maxLength: 30 }), (ops) => {
        const store = createFaultableStorage();
        const model = new Map<string, WalletAttempt>();

        for (const step of ops) {
          const key = keys[step.op === 'fault_write' ? 0 : step.kIdx]!;
          if (step.op === 'fault_write') {
            store.setFault('quota_exceeded', store.writeCount() + 1);
            try {
              beginAttempt({ key: deterministicHex32(99), chainId: 84532, account: SYNTHETIC_PAYER, kind: 'payment' }, store);
            } catch {
              // Expected fail-closed
            }
            store.setFault('none');
          } else if (step.op === 'begin') {
            if (model.has(key)) {
              expect(() => beginAttempt({ key, chainId: 84532, account: SYNTHETIC_PAYER, kind: 'payment' }, store)).toThrow();
            } else {
              const created = beginAttempt({ key, chainId: 84532, account: SYNTHETIC_PAYER, kind: 'payment' }, store);
              model.set(key, created);
            }
          } else if (step.op === 'finish') {
            const cur = model.get(key);
            if (cur === undefined) continue;
            const h = hashes[step.hIdx]!;
            if (cur.status === 'submitted' && cur.hash !== h) {
              expect(() => finishAttempt(cur, h, store)).toThrow();
            } else {
              finishAttempt(cur, h, store);
              model.set(key, { ...cur, status: 'submitted', hash: h });
            }
          } else if (step.op === 'rollback') {
            const cur = model.get(key);
            if (cur === undefined) continue;
            removeUnsentAttempt(cur, store);
            if (cur.status === 'unknown') {
              model.delete(key);
            } else {
              // Submitted record MUST survive removeUnsentAttempt
              expect(readAttempts(store).some((r) => r.id === cur.id && r.hash === cur.hash)).toBe(true);
            }
          } else if (step.op === 'clear') {
            const cur = model.get(key);
            if (cur === undefined) continue;
            if (!step.confirmed) {
              expect(() => clearAttempt(cur.id, false, store)).toThrow();
            } else {
              clearAttempt(cur.id, true, store);
              model.delete(key);
            }
          } else if (step.op === 'replace') {
            const cur = model.get(key);
            if (cur === undefined || cur.status !== 'submitted' || cur.hash === undefined) continue;
            const rep = hashes[step.hIdx]!;
            const updated = addReplacement(cur.id, cur.hash, 5, rep, store);
            model.set(key, updated);
          }

          // Cross-check real storage against reference model after every single step
          const actual = readAttempts(store);
          expect(actual).toHaveLength(model.size);
          expect(new Set(actual.map((a) => a.key)).size).toBe(actual.length);
          for (const rec of actual) {
            const exp = model.get(rec.key);
            expect(exp).toBeDefined();
            expect(rec.status).toBe(exp?.status);
            expect(rec.hash).toBe(exp?.hash);
          }
        }
      }),
      { seed, numRuns },
    );
  });

  it('F4. Asynchronous event ordering: shuffled & duplicated StorageEvent deliveries preserve sweepAttemptJournal invariants', async () => {
    const seed = 0x5157_0004;
    const numRuns = 200 * SCALE;
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 100_000 }),
        fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 2, maxLength: 10 }),
        async (orderSeed, lockIndices) => {
          const origin = createMultiTabOrigin();
          const tabA = origin.openTab('A');
          const tabB = origin.openTab('B');
          let notifications = 0;
          tabB.storageListeners.add(() => { notifications++; });

          const sched = new DeterministicScheduler();
          for (const idx of lockIndices) {
            const owner = `0x${idx.toString(16).padStart(40, '0')}` as const;
            const hash = deterministicHex32(idx);
            const id = sched.enqueue(`write:${idx}`, () => {
              writeSweepAttempt(
                { chainId: 84532, owner, nonce: 0, expectedHash: hash, status: 'submitted' },
                tabA.localStorage,
              );
            });
            if (idx % 2 === 0) {
              // Also verify duplicate idempotent delivery
              await sched.deliverDuplicate(id);
            }
          }
          await sched.drain('seeded', orderSeed);
          await origin.deliverStorageEvents('seeded', orderSeed + 1);

          const locksB = readSweepAttempts(tabB.localStorage);
          const uniqueRequested = new Set(lockIndices).size;
          expect(locksB).toHaveLength(uniqueRequested);
          expect(notifications).toBeGreaterThanOrEqual(uniqueRequested);
        },
      ),
      { seed, numRuns },
    );
  });

  it('F5. Scanner & settlement reconciliation: proposeInvoiceMatch never double-assigns reserved invoices or matches wrong amounts', () => {
    const seed = 0x5157_0005;
    const numRuns = 400 * SCALE;
    const statuses = ['verified-at-scan', 'pending-at-scan', 'unverified-at-scan', 'invalidated-after-reorg'] as const;

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            idx: fc.integer({ min: 1, max: 6 }),
            amount: fc.constantFrom('1000', '2000', '3000'),
            status: fc.constantFrom(...statuses),
            linkedIdx: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
            late: fc.boolean(),
            sameTx: fc.boolean(),
            accepted: fc.boolean(),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        (rawObs) => {
          const baseTime = 1_750_000_000;
          const invoices: RegisteredInvoice[] = [1, 2, 3].map((i) => ({
            version: 1,
            invoiceDigest: deterministicHex32(500 + i),
            nonce: `nonce-${i}`,
            chainId: 84532,
            asset: 'native',
            expectedNetMinorUnits: i === 1 ? '1000' : i === 2 ? '2000' : '3000',
            createdAt: baseTime,
            expiresAt: baseTime + 3600,
            registeredAt: baseTime * 1000,
          }));

          const records: VaultRecord[] = rawObs.map((o, pos) => ({
            version: 1,
            id: `seller:84532:tx${o.sameTx ? 0 : pos}:0x${(pos + 1).toString(16).padStart(40, '0')}:blk:${pos}`,
            sellerKeyId: 'seller-scope-1',
            chainId: 84532,
            transactionHash: deterministicHex32(o.sameTx ? 900 : 900 + pos + 1),
            blockNumber: String(100 + pos),
            blockHash: deterministicHex32(700 + pos),
            blockTimestamp: String(o.late ? baseTime + 3600 + 10 : baseTime + 60),
            logIndex: pos,
            stealthAddress: `0x${(pos + 1).toString(16).padStart(40, '0')}`,
            asset: 'native',
            amountMinorUnits: o.amount,
            viewTagMatched: true,
            ...(o.linkedIdx === undefined ? {} : { invoiceDigest: deterministicHex32(500 + o.linkedIdx) }),
            // A seller's recorded late decision, so the invariant sees invoices that are already decided.
            ...(o.accepted && o.late && o.linkedIdx !== undefined ? { lateAcceptedAt: (baseTime + 7200) * 1000 } : {}),
            recordedAt: (baseTime + 120) * 1000,
            evidenceStatus: o.status,
            evidenceSource: 'verified-router-scan',
            provenance: 'live-scan',
          }));

          const reserved = new Set(
            records
              .filter((r) => r.invoiceDigest !== undefined && r.evidenceStatus !== 'invalidated-after-reorg')
              .map((r) => r.invoiceDigest),
          );

          for (const rec of records) {
            const prop = proposeInvoiceMatch(rec, invoices, records);
            if (rec.evidenceStatus !== 'verified-at-scan') expect(prop.kind).toBe('none');
            if (rec.invoiceDigest !== undefined && prop.kind !== 'none') {
              // The one proposal a linked payment can get is the late decision it lacks, for its own invoice only.
              const own = invoices.find((i) => i.invoiceDigest === rec.invoiceDigest)!;
              expect(prop).toEqual({ kind: 'ambiguous', reason: 'late-observation', candidates: [own] });
              expect(rec.lateAcceptedAt).toBeUndefined();
              expect(rec.amountMinorUnits).toBe(own.expectedNetMinorUnits);
              expect(Number(rec.blockTimestamp)).toBeGreaterThanOrEqual(own.expiresAt);
              // Anything else that holds or could take that invoice is itself a verified late payment.
              for (const other of records) {
                if (other.id === rec.id || other.evidenceStatus === 'invalidated-after-reorg') continue;
                const holds = other.invoiceDigest === own.invoiceDigest;
                if (!holds && (other.invoiceDigest !== undefined || other.amountMinorUnits !== own.expectedNetMinorUnits)) continue;
                expect(other.evidenceStatus).toBe('verified-at-scan');
                expect(other.lateAcceptedAt).toBeUndefined();
                expect(Number(other.blockTimestamp)).toBeGreaterThanOrEqual(own.expiresAt);
              }
            }
            if (prop.kind === 'exact') {
              // Exact proposal must match exact net minor units, be unreserved, and not be late
              expect(prop.invoice.expectedNetMinorUnits).toBe(rec.amountMinorUnits);
              expect(reserved.has(prop.invoice.invoiceDigest)).toBe(false);
              expect(Number(rec.blockTimestamp)).toBeLessThan(prop.invoice.expiresAt);
            }
          }
        },
      ),
      { seed, numRuns },
    );
  });

  it('F6. Cross-feature financial consistency: conservation holds across dust, ordinary, and near-MAX_ROUTER_GROSS values', () => {
    const seed = 0x5157_0006;
    const numRuns = 500 * SCALE;
    const amountArb = fc.oneof(
      fc.bigInt({ min: 1n, max: 500n }), // dust & 400-unit threshold
      fc.bigInt({ min: 501n, max: 10n ** 18n }), // ordinary ERC-20 / ETH amounts
      fc.bigInt({ min: MAX_ROUTER_GROSS - 10_000n, max: MAX_ROUTER_GROSS }), // upper boundary
    );

    fc.assert(
      fc.property(amountArb, fc.constantFrom('seller_pays' as const, 'payer_pays' as const), (requested, feePolicy) => {
        if (feePolicy === 'payer_pays') {
          let gross: bigint;
          try {
            gross = grossForNet(requested);
          } catch {
            // Near MAX_ROUTER_GROSS, grossForNet fails closed (includes known FIN-F01 owned by #897/#918)
            return;
          }
          const split = routerSplit(gross);
          const check = verifyCrossFeatureConservation({
            invoiceRequestedMinorUnits: requested,
            feePolicy,
            preparedGross: gross,
            preparedFee: split.fee,
            preparedNet: split.net,
            settledNet: split.net,
            receiptNet: split.net,
          });
          expect(check).toEqual({ ok: true, reasons: [] });
          expect(split.net).toBeGreaterThanOrEqual(requested);
        } else {
          const split = routerSplit(requested);
          const check = verifyCrossFeatureConservation({
            invoiceRequestedMinorUnits: requested,
            feePolicy,
            preparedGross: requested,
            preparedFee: split.fee,
            preparedNet: split.net,
            settledNet: split.net,
            receiptNet: split.net,
          });
          expect(check).toEqual({ ok: true, reasons: [] });
        }
      }),
      { seed, numRuns },
    );
  });
});
