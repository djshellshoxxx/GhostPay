/**
 * Deterministic concurrency, barrier, crash-recovery, and cross-module
 * invariant probe tests against GhostPay production code on origin/main.
 *
 * Each INV-C01..INV-C09 test deterministically characterizes actual behavior on
 * origin/main `b40f2eca` so confirmed findings and FABLE_REVIEW_REQUIRED items
 * have exact, single-command runnable evidence without mutating production code.
 */

import type { Address, Hex } from '@ghostpay/chain-adapters';
import type { VaultRecord } from '@ghostpay/ux-vault/portable';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAttempt } from '../../lib/attemptStatus';
import {
  addReplacement,
  attemptTxDigest,
  beginAttempt,
  finishAttempt,
  readAttempts,
} from '../../lib/duplicateAttemptJournal';
import {
  loadedKeysRecoverable,
  saveEncryptedVault,
  setKeyVaultStoreForTests,
  unlockEncryptedVault,
} from '../../lib/keyVault';
import { buildFinal, createPayContext, quoteBuffer, reviewInvoice } from '../../lib/pay';
import { sendPayment, submitTx } from '../../lib/payExec';
import { receiptBindingForInvoice } from '../../lib/receipts';
import { proposeInvoiceMatch, registrationFromInvoice } from '../../lib/reconciliationMatch';
import { checkpointKeyId, localCheckpointStore } from '../../lib/scanClient';
import {
  clearSession,
  generateSession,
  getSessionBackup,
  getSessionPublic,
  isSessionSuspended,
  sessionHasStoredVault,
  suspendSession,
  waiveSessionBackup,
  withSessionSecrets,
} from '../../lib/session';
import { getSweepQuote } from '../../lib/sweep';
import { readSweepAttempts, SWEEP_JOURNAL_KEY, writeSweepAttempt } from '../../lib/sweepAttemptJournal';
import { sendViaWallet, type WalletSession } from '../../lib/wallet';
import { WalletDisclosureController } from '../../lib/walletDisclosure';
import { FAKE_FEE_RECIPIENT, FAKE_ROUTER, fakeManifest } from '../fakeManifest';
import { NOW, USDC_84532 } from '../invoiceFixtures';
import { stubJournalWindow } from '../locks';
import {
  createBarrier,
  createControllableWallet,
  createDeferred,
  createDeferredKeyVaultStore,
  createMultiTabOrigin,
  createSyntheticRpc,
  createSyntheticSettlementFixture,
  deterministicHex32,
  FAST_SCRYPT,
  flushMicrotasks,
  installDualClock,
  mapAttemptStorage,
  SYNTHETIC_DESTINATION,
  SYNTHETIC_PASSPHRASE,
  SYNTHETIC_PAYER,
} from './harness';

const ACTION_KEY = deterministicHex32(301);
const HASH_ORIG = deterministicHex32(401);
const HASH_REPL = deterministicHex32(402);

describe('GP-SYSTEM-INVARIANTS deterministic interleavings and candidate probes', () => {
  let restoreClock: (() => void) | undefined;

  afterEach(() => {
    restoreClock?.();
    restoreClock = undefined;
    setKeyVaultStoreForTests(undefined);
    clearSession();
    vi.unstubAllGlobals();
  });

  it('Multi-tab concurrent payment admission barrier: at most one wallet send proceeds across lagging localStorage mirrors', async () => {
    const origin = createMultiTabOrigin();
    const tabA = origin.openTab('tabA');
    const tabB = origin.openTab('tabB', { mirrorLag: true });

    // Stub globals using shared IndexedDB and shared Web Locks
    vi.stubGlobal('indexedDB', origin.indexedDB);
    Object.defineProperty(navigator, 'locks', { configurable: true, value: origin.locks });
    vi.stubGlobal('window', {
      localStorage: tabA.localStorage,
      sessionStorage: tabA.sessionStorage,
      dispatchEvent: () => true,
    });

    const wallet = createControllableWallet();
    const tx = { to: FAKE_ROUTER, data: '0xdeadbeef' as Hex, value: 0n };
    const gate = createBarrier(2);

    const makeSession = (id: string): WalletSession => ({
      wallet: { id, name: id, kind: 'eip6963', provider: wallet },
      account: SYNTHETIC_PAYER,
      chainId: 84532,
      disclosure: async () => {
        await gate.arrive();
        return { assertCurrent: () => undefined };
      },
    });

    const pA = sendViaWallet(makeSession('tabA'), tx, undefined, {
      kind: 'payment',
      scope: 'inv-barrier-1',
      lockManager: tabA.lockManager,
    });
    const pB = sendViaWallet(makeSession('tabB'), tx, undefined, {
      kind: 'payment',
      scope: 'inv-barrier-1',
      lockManager: tabB.lockManager,
    });

    await gate.allArrived;
    gate.release();
    const settled = await Promise.allSettled([pA, pB]);
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(wallet.sendCount()).toBe(1);
  });

  it('INV-C01 [FIXED / FABLE-P4]: receiptBindingForInvoice binds on-time reconciled payment scanned after expiry and rejects late-accepted payment', async () => {
    const fixture = await createSyntheticSettlementFixture({ token: USDC_84532, tokenAmount: '100', feePolicy: 'seller_pays' });
    const inv = fixture.parsed.invoice;
    const pub = getSessionPublic()!;
    const reg = registrationFromInvoice(inv, NOW * 1000);
    const sellerKeyId = checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey);

    // Case A: Payment settled ON TIME (blockTimestamp < expiresAt), seller scans after expiresAt
    const onTimeObs: VaultRecord = {
      version: 1,
      id: `${sellerKeyId}:84532:${fixture.txHash}:${fixture.stealthAddress.toLowerCase()}:${fixture.blockHash}:1`,
      sellerKeyId,
      chainId: inv.chainId,
      transactionHash: fixture.txHash,
      blockNumber: '200',
      blockHash: fixture.blockHash,
      blockTimestamp: String(inv.expiresAt - 60),
      logIndex: 1,
      stealthAddress: fixture.stealthAddress.toLowerCase(),
      asset: USDC_84532.toLowerCase(),
      amountMinorUnits: fixture.expectedNet.toString(),
      viewTagMatched: true,
      recordedAt: (inv.expiresAt + 120) * 1000,
      evidenceStatus: 'verified-at-scan',
      evidenceSource: 'verified-router-scan',
      provenance: 'live-scan',
    };
    const proposal = proposeInvoiceMatch(onTimeObs, [reg], [onTimeObs]);
    expect(proposal.kind).toBe('exact');

    // After FABLE-P4 fix: receiptBindingForInvoice binds on-time settlement using canonical blockTimestamp regardless of wall clock
    const bound = withSessionSecrets((s) =>
      receiptBindingForInvoice(fixture.parsed, fixture.match, pub.signerPublicKey, s.keys),
    );
    expect(bound.amountMinorUnits).toBe(fixture.expectedNet.toString());

    // Late settlement (blockTimestamp >= expiresAt) is refused even when wall clock has not expired
    const lateMatch = {
      ...fixture.match,
      announcement: { ...fixture.match.announcement, blockTimestamp: String(inv.expiresAt) },
    };
    expect(() =>
      withSessionSecrets((s) =>
        receiptBindingForInvoice(fixture.parsed, lateMatch, pub.signerPublicKey, s.keys),
      ),
    ).toThrow(/expiry/i);
  });

  it('INV-C02 [ACCEPTED LIMIT / SI-P2-a]: sendPayment does not re-check eth_gasPrice or eth_call after the wallet disclosure wait', async () => {
    const clk = installDualClock(NOW * 1000, 10_000);
    restoreClock = () => { clk.restore(); };
    stubJournalWindow(vi.stubGlobal);

    const fixture = await createSyntheticSettlementFixture({ token: USDC_84532, tokenAmount: '100', feePolicy: 'seller_pays' });
    const manifest = fakeManifest(84532);
    const review = reviewInvoice(fixture.parsed, NOW, { status: 'loaded', manifest });
    const synth = createSyntheticRpc({ chainId: 84532, gasPriceWei: 1_000_000_000n });
    const ctx = await createPayContext(review, synth.rpc, { nowSeconds: NOW });

    const buffer = await quoteBuffer(synth.rpc, NOW);
    const built = buildFinal(ctx, { nowSeconds: NOW, buffer });

    const wallet = createControllableWallet();
    const ctrl = new WalletDisclosureController();
    const unmount = ctrl.mount();
    ctrl.allowPresentation(true);
    const session: WalletSession = {
      wallet: { id: 'mock', name: 'Mock', kind: 'eip6963', provider: wallet },
      account: SYNTHETIC_PAYER,
      chainId: 84532,
      disclosure: ctrl.request,
    };

    const gasCallsBeforeDisclosure = synth.calls.filter((c) => c.method === 'eth_gasPrice').length;
    const sendP = sendPayment(
      session,
      ctx,
      built,
      { rpc: synth.rpc, nowSeconds: () => clk.nowSeconds(), sleep: () => Promise.resolve() },
      () => undefined,
    );

    // Wait until disclosure prompt is active (after pre-disclosure assertBufferStillSufficient + simulateCall)
    for (let i = 0; i < 20 && ctrl.getSnapshot() === undefined; i++) await flushMicrotasks(2);
    const pending = ctrl.getSnapshot();
    expect(pending).toBeDefined();

    const gasCallsAtPrompt = synth.calls.filter((c) => c.method === 'eth_gasPrice').length;
    const simCallsAtPrompt = synth.calls.filter((c) => c.method === 'eth_call').length;
    expect(gasCallsAtPrompt - gasCallsBeforeDisclosure).toBe(1);
    expect(simCallsAtPrompt).toBeGreaterThanOrEqual(1);

    // Spike gas price 100x while user is reviewing disclosure (buffer would now be insufficient!)
    synth.state.gasPriceWei = 100_000_000_000n;
    clk.advance(30_000, 30_000);
    ctrl.approve(pending!);

    const res = await sendP;
    expect(res.hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(wallet.sendCount()).toBe(1);
    // Neither eth_gasPrice nor eth_call was re-run after disclosure approval
    expect(synth.calls.filter((c) => c.method === 'eth_gasPrice').length).toBe(gasCallsAtPrompt);
    expect(synth.calls.filter((c) => c.method === 'eth_call').length).toBe(simCallsAtPrompt);
    unmount();
  });

  it('INV-C02 [SI-P2-a TTL]: refuses with nothing sent or journaled when disclosure waits >= 60 s and expires the buffer quote', async () => {
    const clk = installDualClock(NOW * 1000, 10_000);
    restoreClock = () => { clk.restore(); };
    stubJournalWindow(vi.stubGlobal);

    const fixture = await createSyntheticSettlementFixture({ token: USDC_84532, tokenAmount: '100', feePolicy: 'seller_pays' });
    const manifest = fakeManifest(84532);
    const review = reviewInvoice(fixture.parsed, NOW, { status: 'loaded', manifest });
    const synth = createSyntheticRpc({ chainId: 84532, gasPriceWei: 1_000_000_000n });
    const ctx = await createPayContext(review, synth.rpc, { nowSeconds: NOW });

    const buffer = await quoteBuffer(synth.rpc, NOW);
    const built = buildFinal(ctx, { nowSeconds: NOW, buffer });

    const wallet = createControllableWallet();
    const ctrl = new WalletDisclosureController();
    const unmount = ctrl.mount();
    ctrl.allowPresentation(true);
    const session: WalletSession = {
      wallet: { id: 'mock', name: 'Mock', kind: 'eip6963', provider: wallet },
      account: SYNTHETIC_PAYER,
      chainId: 84532,
      disclosure: ctrl.request,
    };

    const sendP = sendPayment(
      session,
      ctx,
      built,
      { rpc: synth.rpc, nowSeconds: () => clk.nowSeconds(), sleep: () => Promise.resolve() },
      () => undefined,
    );

    for (let i = 0; i < 20 && ctrl.getSnapshot() === undefined; i++) await flushMicrotasks(2);
    const pending = ctrl.getSnapshot();
    expect(pending).toBeDefined();

    clk.advance(60_000, 60_000);
    ctrl.approve(pending!);

    await expect(sendP).rejects.toMatchObject({
      translation: { key: 'error.pay.theGasBufferQuoteExpiredBeforeSendingNothingWasSent' },
    });
    expect(wallet.sendCount()).toBe(0);
    expect(readAttempts()).toEqual([]);
    unmount();
  });

  it('INV-C03 [CONFIRMED / FABLE-INV-05]: resolveAttempt returns pending early and masks a linked pending replacement while original tx stays in mempool', async () => {
    const jStore = mapAttemptStorage();
    const digest = attemptTxDigest(84532, SYNTHETIC_PAYER, FAKE_ROUTER, '0x1234', 0n);
    const a = beginAttempt(
      { key: ACTION_KEY, chainId: 84532, account: SYNTHETIC_PAYER, kind: 'payment', txDigest: digest },
      jStore,
    );
    finishAttempt(a, HASH_ORIG, jStore);
    const withRepl = addReplacement(a.id, HASH_ORIG, 7, HASH_REPL, jStore);

    const synth = createSyntheticRpc({ chainId: 84532, headBlock: 300n });
    synth.state.nonces.set(SYNTHETIC_PAYER.toLowerCase(), 7n); // accountNonce <= 7
    // Both original and replacement are currently pending in mempool
    synth.state.txs.set(HASH_ORIG, {
      hash: HASH_ORIG,
      from: SYNTHETIC_PAYER,
      to: FAKE_ROUTER,
      input: '0x1234',
      value: '0x0',
      chainId: '0x14a34',
      nonce: '0x7',
      blockNumber: null,
      blockHash: null,
    });
    synth.state.txs.set(HASH_REPL, {
      hash: HASH_REPL,
      from: SYNTHETIC_PAYER,
      to: SYNTHETIC_PAYER,
      input: '0x',
      value: '0x0',
      chainId: '0x14a34',
      nonce: '0x7',
      blockNumber: null,
      blockHash: null,
    });

    // Actual origin/main behavior (attemptStatus.ts:166): returns pending without consulting replacements
    const res = await resolveAttempt(synth.rpc, withRepl);
    expect(res).toEqual({ state: 'pending', reorged: false, nonce: 7 });

    // Once original disappears from mempool, the exact same linked pending replacement surfaces
    synth.state.txs.delete(HASH_ORIG);
    const resAfterDrop = await resolveAttempt(synth.rpc, withRepl);
    expect(resAfterDrop).toEqual({
      state: 'replaced',
      hash: HASH_REPL,
      kind: 'different-call',
      outcome: { state: 'pending' },
    });
  });

  it('INV-C04 [CONFIRMED]: submitTx skips saveObservedNonce when journalLockHeld is true', async () => {
    const jStore = mapAttemptStorage();
    const wallet = createControllableWallet();
    const sendGate = wallet.deferNextSend();
    const synth = createSyntheticRpc({ chainId: 84532, headBlock: 200n });

    const tx = { to: FAKE_ROUTER, data: '0x1234' as Hex, value: 0n };
    const session: WalletSession = {
      wallet: { id: 'mock', name: 'Mock', kind: 'eip6963', provider: wallet },
      account: SYNTHETIC_PAYER,
      chainId: 84532,
    };

    const p = submitTx(
      session,
      tx,
      { rpc: synth.rpc, nowSeconds: () => NOW, sleep: () => Promise.resolve() },
      () => undefined,
      undefined,
      undefined,
      { kind: 'payment', scope: 'inv-nonce', storage: jStore, journalLockHeld: true },
    );
    await flushMicrotasks(4);

    synth.state.txs.set(HASH_ORIG, {
      hash: HASH_ORIG,
      from: SYNTHETIC_PAYER,
      to: FAKE_ROUTER,
      input: '0x1234',
      value: '0x0',
      chainId: '0x14a34',
      nonce: '0x9',
      blockNumber: null,
      blockHash: null,
    });
    sendGate.resolve(HASH_ORIG);
    const res = await p;
    expect(res.verification).toBe('verified');
    // Actual origin/main behavior (payExec.ts:122): nonce was observed on RPC (9) but NOT persisted because journalLockHeld===true
    const saved = readAttempts(jStore);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.hash).toBe(HASH_ORIG);
    expect(saved[0]?.nonce).toBeUndefined();
  });

  it('INV-C05 [FIXED]: localCheckpointStore keeps the last reorg anchor when the block hash contains uppercase hex', () => {
    const pub = generateSession();
    const keyId = checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey);
    const backing = new Map<string, string>();
    const storage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v); },
      removeItem: (k: string) => { backing.delete(k); },
      key: (i: number) => [...backing.keys()][i] ?? null,
      get length(): number { return backing.size; },
    };
    const store = localCheckpointStore(storage);
    const upperHash: Hex = `0x${'AB'.repeat(32)}`;
    store.save(84532, keyId, { nextBlock: 500n, last: { number: 499n, hash: upperHash } });
    const reloaded = store.load(84532, keyId);
    expect(reloaded?.nextBlock).toBe(500n);
    expect(reloaded?.last).toEqual({ number: 499n, hash: upperHash.toLowerCase() });
    // A slot written with uppercase hex by an earlier build also loads with its anchor.
    const [name] = [...backing.keys()];
    backing.set(name!, JSON.stringify({ nextBlock: '600', last: { number: '599', hash: upperHash } }));
    expect(store.load(84532, keyId)?.last).toEqual({ number: 599n, hash: upperHash.toLowerCase() });
    // Compare-and-swap against the anchor still matches regardless of case.
    store.save(84532, keyId, { nextBlock: 700n, last: { number: 699n, hash: `0x${'cd'.repeat(32)}` } }, { nextBlock: 600n, last: { number: 599n, hash: upperHash } });
    expect(store.load(84532, keyId)?.nextBlock).toBe(700n);
  });

  it('INV-C06 [CONFIRMED]: waiveSessionBackup succeeds while session is suspended', () => {
    generateSession();
    expect(getSessionBackup()?.waived).toBe(false);
    suspendSession();
    expect(isSessionSuspended()).toBe(true);
    // Actual origin/main behavior (session.ts:192): no-op guard allows waived=true during suspension
    waiveSessionBackup();
    expect(getSessionBackup()?.waived).toBe(true);
  });

  it('INV-C07 [CONFIRMED / FABLE-INV-04]: a deleted vault can temporarily appear stored and never verifies an independent backup', async () => {
    const store = createDeferredKeyVaultStore();
    setKeyVaultStoreForTests(store);

    generateSession();
    await saveEncryptedVault(SYNTHETIC_PASSPHRASE, FAST_SCRYPT, store);
    const saved = await store.get();
    expect(saved).toBeDefined();
    clearSession();

    // Start unlock in Tab 1, pause at store.get() then delete in Tab 2 right after get() resolves (during scrypt!)
    const getGate = store.holdNextGet();
    const unlockP = unlockEncryptedVault(SYNTHETIC_PASSPHRASE, store);
    await flushMicrotasks(2);
    // Release store.get() -> unlockEncryptedVault now receives ciphertext and enters async scrypt in importKeystore
    getGate.resolve();
    await flushMicrotasks(2);
    // Tab 2 deletes the vault from IndexedDB while Tab 1 is still running scrypt
    store.ciphertext = undefined;

    await unlockP;
    expect(sessionHasStoredVault()).toBe(true);
    expect(getSessionBackup()?.verified).toBe(false);
    // The next record check discovers the deletion, while the independent-backup status stays unverified.
    expect(await loadedKeysRecoverable(store)).toBe(false);
    expect(sessionHasStoredVault()).toBe(false);
    expect(getSessionBackup()?.verified).toBe(false);
    expect(getSessionBackup()?.vaultStepUp).toBe(true);
  });

  it('INV-C08 [CONFIRMED DOCUMENTED LIMIT REC-P1-03 / FABLE-INV-01]: lagging localStorage mirror allows two tabs to pass synchronous sweep lock read', () => {
    const origin = createMultiTabOrigin();
    const tabA = origin.openTab('tabA');
    const tabB = origin.openTab('tabB', { mirrorLag: true });

    const owner: Address = '0x2222222222222222222222222222222222222222';
    // Tab A writes unresolved sweep lock
    expect(readSweepAttempts(tabA.localStorage)).toEqual([]);
    writeSweepAttempt(
      { chainId: 84532, owner, nonce: 0, expectedHash: HASH_ORIG, status: 'submitted' },
      tabA.localStorage,
    );

    // Tab B with cross-process localStorage cache lag still observes an empty journal synchronously!
    expect(readSweepAttempts(tabB.localStorage)).toEqual([]);
    // Once IPC sync completes, Tab B observes the lock
    tabB.syncMirrorFromShared();
    expect(readSweepAttempts(tabB.localStorage)).toHaveLength(1);
    expect(tabB.localStorage.getItem(SWEEP_JOURNAL_KEY)).toContain(HASH_ORIG);
  });

  it('INV-C09 [REFUTED on relayer feeTo normalization]: getSweepQuote accepts lowercase relayer feeTo because requestQuote checksums it', async () => {
    const owner: Address = '0x2222222222222222222222222222222222222222';
    const target = {
      chainId: 84532,
      owner,
      token: USDC_84532 as Address,
      announcement: {
        schemeId: 1n,
        stealthAddress: owner,
        ephemeralPublicKey: `0x02${'11'.repeat(32)}`,
        metadata: '0x00',
      },
    };
    const fakeFetch = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            fee: '1000000',
            feeTo: FAKE_FEE_RECIPIENT.toLowerCase(),
            expiresAt: NOW + 600,
            quoteToken: 'qt-1',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    const view = await getSweepQuote(
      'https://relayer.test',
      target,
      SYNTHETIC_DESTINATION,
      100_000_000n,
      NOW,
      FAKE_FEE_RECIPIENT,
      fakeFetch,
    );
    expect(view.net).toBe(99_000_000n);
  });

  // Ensure deterministic deferred helper cleanly cancels pending work without leaks
  it('deferred cancellation cleanly rejects stale work without leaking side effects', async () => {
    const d = createDeferred<string>();
    d.reject(new Error('cancelled'));
    await expect(d.promise).rejects.toThrow('cancelled');
  });
});

describe('GP-SYSTEM-INVARIANTS WP-7 INV-C02 +60s characterization sibling', () => {
  it('INV-C02 [+60s characterization / FABLE-P2]: characterizes pre-WP-2 gas-buffer boundary at +60s vs 0 post-disclosure eth_gasPrice/eth_call re-checks', async () => {
    const [{ vi }, { stubJournalWindow }, { quoteBuffer }, { preparePayment, sendPayment }] = await Promise.all([
      import('vitest'),
      import('../locks'),
      import('../../lib/pay'),
      import('../../lib/payExec'),
    ]);
    stubJournalWindow(vi.stubGlobal);
    const startSec = NOW;
    const clk = installDualClock(startSec * 1000, 10_000);
    try {
      const synth = createSyntheticRpc({ chainId: 84532, headBlock: 500n, gasPriceWei: 1_000_000_000n });
      const rpc: typeof synth.rpc = {
        ...synth.rpc,
        request: async (method, params) => {
          const target =
            Array.isArray(params) && typeof params[0] === 'object' && params[0] !== null
              ? (params[0] as { to?: string }).to?.toLowerCase()
              : undefined;
          if (method === 'eth_call' && target === USDC_84532.toLowerCase()) return `0x${'f'.repeat(64)}`;
          return synth.rpc.request(method, params);
        },
      };
      const wallet = createControllableWallet(SYNTHETIC_PAYER, 84532);
      const fixture = await createSyntheticSettlementFixture({ token: USDC_84532, tokenAmount: '100', feePolicy: 'seller_pays' });
      const manifest = fakeManifest(84532);
      const review = reviewInvoice(fixture.parsed, startSec, { status: 'loaded', manifest });
      const ctx = await createPayContext(review, rpc, { nowSeconds: startSec });
      const buffer = await quoteBuffer(rpc, startSec);

      const ctrl = new WalletDisclosureController();
      const unmount = ctrl.mount();
      ctrl.allowPresentation(true);
      try {
        const session = {
          wallet: { id: 'mock', name: 'Mock', kind: 'eip6963' as const, provider: wallet },
          account: SYNTHETIC_PAYER,
          chainId: 84532,
          disclosure: async (req: Parameters<WalletDisclosureController['request']>[0]) => {
            const p = ctrl.request(req);
            const pending = ctrl.getSnapshot()!;
            // Exact +60s step hits BUFFER_QUOTE_TTL_SECONDS boundary while still < 120s disclosure timeout
            clk.advance(60_000, 60_000);
            synth.state.gasPriceWei = 100_000_000_000n;
            ctrl.approve(pending);
            return p;
          },
        };
        const rt = {
          rpc,
          nowSeconds: () => Math.floor(clk.wallMs() / 1000),
          sleep: () => Promise.resolve(),
        };
        const built = await preparePayment(session, ctx, { usePermit: false, buffer }, rt, () => undefined);
        const callsBeforeSend = synth.calls.length;
        // Fresh-quote check rejects at >=60s or passes only without buffer; check exact boundary behavior
        await expect(sendPayment(session, ctx, built, rt, () => undefined)).rejects.toThrow();
        expect(wallet.sendCount()).toBe(0);
        const postCalls = synth.calls.slice(callsBeforeSend).map((c) => c.method);
        expect(postCalls.filter((m) => m === 'eth_gasPrice')).toHaveLength(1);
      } finally {
        unmount();
        clearSession();
        vi.unstubAllGlobals();
      }
    } finally {
      clk.restore();
    }
  });
});
