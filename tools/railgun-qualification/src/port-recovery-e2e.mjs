#!/usr/bin/env node
// Storage-loss recovery qualification of @ghostpay/settlement-railgun recovery (built dist) with the real-SDK restore
// port (port.mjs) on UNMODIFIED upstream RAILGUN contracts on local anvil 31337. Synthetic assets and keys only.
//
//   node --disable-warning=UNDICI-EHPA src/port-recovery-e2e.mjs --out evidence/recovery-e2e.json [--label run1]
//
// (1) offline derivation + fingerprint, (2) wrong credentials, (3) wipe + restore from the creation block and from the
// deployment block, (4) interrupted rescan resumed from its checkpoint, (5) reconcile by receipt and by nullifiers,
// (6) wipe between send and reconcile, (7) creation block after activity, (8) corrupted / incomplete inventories and
// the spend gate. "Wipe" = stop the engine and start it over a NEW empty memdown store (the old one is dropped).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Interface } from 'ethers';
import * as C from './contracts.mjs';
import * as PE from './port-engine.mjs';
import * as P from './port.mjs';
import { failGetLogsFrom } from './port-faults.mjs';
import * as K from './port-testkit.mjs';

const { RG, SP } = K;
const AMOUNTS = { mint: 10_000_000n, shield: 1_000_000n, t1: 250_000n, shield2: 10_000n, t2: 50_000n, t3: 20_000n, approveOnly: 5_000n };
const fee = (a) => (a * 25n) / 10_000n;
const now = () => Math.floor(Date.now() / 1000);

/** Session store that counts writes (evidence that refusals happen before any session write). */
function countingSessions() {
  const inner = new RG.InMemoryRestoreSessionStore();
  const writes = { putIfAbsent: 0, compareAndSet: 0 };
  return {
    store: {
      get: (k) => inner.get(k),
      putIfAbsent: (r) => { writes.putIfAbsent += 1; return inner.putIfAbsent(r); },
      compareAndSet: (k, v, r) => { writes.compareAndSet += 1; return inner.compareAndSet(k, v, r); },
    },
    writes: () => writes.putIfAbsent + writes.compareAndSet,
  };
}

export async function runRecoveryE2E({ out, label = 'run' } = {}) {
  const tStart = performance.now();
  const rec = new K.Recorder();
  const timings = {};
  const ev = {
    schema: 1,
    kind: 'railgun-recovery-real-sdk-e2e',
    label,
    generatedAt: new Date().toISOString(),
    scope: 'Local anvil chain 31337 only. Synthetic assets and keys. Recovery module imported from packages/settlement-railgun/dist (built). No public-chain access.',
    environment: { node: process.version, platform: process.platform, arch: process.arch, cpus: cpus().length, cpuModel: cpus()[0]?.model, totalMemBytes: totalmem() },
    wipeMeaning: 'stop the engine, drop its memdown store and port metadata, start over a new empty store',
    restores: [],
  };
  let env;
  try {
    env = await K.setupLocalRailgun();
    Object.assign(timings, env.timings);
    const payerEOA = await C.fundedRandomWallet(env.provider);
    const payeeEOA = await C.fundedRandomWallet(env.provider);
    const tk = await K.setupToken(env, [[payerEOA.address, AMOUNTS.mint]]);
    ev.token = { address: tk.address, decimals: tk.token.decimals };
    const iface = new Interface(env.railgunAbi);
    const reader = P.createJsonRpcChainReader(env.anvil.url);
    const verifier = P.createSnarkjsProofVerifier();
    const sealer = K.testSealer();
    const journal = new SP.InMemoryIntentJournal();
    const pub = (w) => ({ address: w.address, signMessage: (m) => w.signMessage(m) });
    const ctx = { storage: PE.createLocalStorage('s1') };
    const storageRef = { get meta() { return ctx.storage.meta; } };
    const payerW = PE.createWalletHandle();
    const payeeW = PE.createWalletHandle();
    const sdkPort = (w, eoa) => P.createSdkEnginePort({ wallet: w, publicWallet: pub(eoa), reader, artifactDir: K.ARTIFACT_DIR, railgunAbi: env.railgunAbi, storage: storageRef });
    const payerSdk = sdkPort(payerW, payerEOA);
    const payeeSdk = sdkPort(payeeW, payeeEOA);
    const base = { deployment: env.deployment, policy: tk.policy, reader, verifier, journal, seal: sealer.seal, open: sealer.open, approval: tk.approval };
    const payerProvider = RG.createRailgunSettlementProvider({ ...base, port: payerSdk.port });
    const sessions = countingSessions();

    // ------------------------------------------------------------------ (1) offline derivation (engine without provider)
    const C0 = await env.provider.getBlockNumber();
    await K.phase(timings, '1.engineOfflineStart', () => PE.startPortEngine({ storage: ctx.storage, artifactDir: K.ARTIFACT_DIR, rpcUrl: null, expectedProxy: env.dep.proxy }));
    const offPayer = await K.phase(timings, '1.deriveOffline(noEngineNoDb)', () => payerW.deriveAddressOffline());
    const payer = await payerW.create(C0);
    const payee = await payeeW.create(C0);
    rec.check('1.offlineDerivationEqualsEngineWallet', offPayer === payer.railgunAddress && (await payeeW.deriveAddressOffline()) === payee.railgunAddress);
    const fpPayer = await RG.railgunWalletFingerprint(payer.railgunAddress);
    const fpPayee = await RG.railgunWalletFingerprint(payee.railgunAddress);
    rec.check('1.fingerprintFromOfflineAddressMatches', (await RG.railgunWalletFingerprint(offPayer)) === fpPayer, { fingerprint: `${fpPayer.slice(0, 20)}...` });
    await PE.attachProvider(env.faults.url);
    ev.creationBlock = C0;

    ctx.storage.meta.creationBlocks = { [payerW.id]: C0, [payeeW.id]: C0 };
    const wipe = async (lbl) => {
      await PE.stopPortEngine();
      ctx.storage = PE.createLocalStorage(lbl);
      await PE.startPortEngine({ storage: ctx.storage, artifactDir: K.ARTIFACT_DIR, rpcUrl: env.faults.url, expectedProxy: env.dep.proxy });
    };
    const restorePortFor = (w, sdk) => P.createSdkRestorePort({ wallet: w, reader, storage: storageRef, enginePort: sdk });
    const balanceOf = async (sdk) => {
      await sdk.scanToHead();
      return (await sdk.port.balances({ chainId: 31337, token: tk.address })).Spendable;
    };

    // ------------------------------------------------------------------ activity: shield, 1200 blocks, transfer, shield
    const deposit = async (amount, { sendShield = true } = {}) => {
      const intent = K.newIntent({ operation: 'deposit', asset: tk.address, amount, recipient: payer.railgunAddress });
      const auth = await payerProvider.authorize(intent, { from: payerEOA.address });
      const receipts = [];
      for (const [i, tx] of auth.transactions.entries()) {
        if (!sendShield && i === auth.transactions.length - 1) break;
        receipts.push(await K.signAndSend(payerEOA, tx));
      }
      return { intent, auth, receipts };
    };
    const transfer = async (amount, recipient) => {
      const intent = K.newIntent({ operation: 'private-transfer', asset: tk.address, amount, recipient });
      const auth = await payerProvider.authorize(intent, { from: payerEOA.address });
      const receipt = await K.signAndSend(payerEOA, auth.transactions[0]);
      return { intent, auth, receipt };
    };
    const s1 = await deposit(AMOUNTS.shield);
    const B1 = s1.receipts.at(-1).blockNumber;
    await payerProvider.reconcile({ intentDigest: s1.auth.intentDigest, txHash: s1.receipts.at(-1).hash });
    await K.mine(env, 1200);
    const t1 = await K.phase(timings, 'activity.transfer1(prove)', () => transfer(AMOUNTS.t1, payee.railgunAddress));
    const B2 = t1.receipt.blockNumber;
    await payerProvider.reconcile({ intentDigest: t1.auth.intentDigest, txHash: t1.receipt.hash });
    const s2 = await deposit(AMOUNTS.shield2);
    const B3 = s2.receipts.at(-1).blockNumber;
    await payerProvider.reconcile({ intentDigest: s2.auth.intentDigest, txHash: s2.receipts.at(-1).hash });
    const P0 = await K.phase(timings, 'activity.scanPayer', () => balanceOf(payerSdk));
    const Q0 = await balanceOf(payeeSdk);
    const expectP0 = AMOUNTS.shield - fee(AMOUNTS.shield) - AMOUNTS.t1 + AMOUNTS.shield2 - fee(AMOUNTS.shield2);
    rec.check('activity.balancesBeforeWipe', P0 === expectP0 && Q0 === AMOUNTS.t1, { P0, Q0, expectP0 });
    ev.activity = { C0, B1, B2, B3, head: await env.provider.getBlockNumber() };

    const confirmedEntry = async (digest, block) => ({ intentDigest: digest, chainId: 31337, state: 'confirmed', everSubmitted: true, txHash: null, nullifiers: [], includedBlock: block });
    const spendEntry = async (digest, { state = 'submitted', txHash = null, includedBlock = null, withNullifiers = true } = {}) => {
      const r = await journal.get(digest);
      const p = sealer.peek(r.payload);
      return { intentDigest: digest, chainId: 31337, state, everSubmitted: true, txHash, nullifiers: withNullifiers ? p.nullifiers.map((n) => ({ treeNumber: p.tree, nullifier: n })) : [], includedBlock };
    };
    const inventory = async ({ fp, seq, creationBlock, lastActivityBlock, intents = [], lastFullScanBlock = null, lastFullScanAt = null }) => {
      const built = RG.buildInventory({ walletFingerprint: fp, derivationIndex: 0, usesMnemonicPassword: false, sequence: seq, journalCoverage: 'complete', chains: [{ chainId: 31337, creationBlock, lastFullScanBlock, lastFullScanAt, lastActivityBlock }], intents });
      const bytes = await RG.encodeInventory(built);
      return { built, bytes, verified: await RG.decodeInventory(bytes) };
    };
    const payerIntents1 = [await confirmedEntry(s1.auth.intentDigest, B1), await confirmedEntry(t1.auth.intentDigest, B2), await confirmedEntry(s2.auth.intentDigest, B3)];
    const invPayer1 = await inventory({ fp: fpPayer, seq: 1, creationBlock: C0, lastActivityBlock: B3, intents: payerIntents1 });
    const invPayee1 = await inventory({ fp: fpPayee, seq: 1, creationBlock: C0, lastActivityBlock: B2 });
    ev.inventoryBytes = invPayer1.bytes.length;

    const restore = async (id, w, sdk, inv, opts = {}) => {
      const rp = restorePortFor(w, sdk);
      const before = sessions.writes();
      const t0 = performance.now();
      const r = await K.refusal(() => RG.restoreRailgunWallet({ inventory: inv, port: opts.port?.(rp.port) ?? rp.port, sessions: sessions.store, now, ...opts.args }));
      const entry = {
        id, ms: Math.round(performance.now() - t0), refused: r.threw, reason: r.reason ?? null, code: r.code ?? null,
        phase: r.value?.phase ?? null, chains: r.value?.chains ?? null, flags: r.value?.flags ?? null, reconciliations: r.value?.reconciliations ?? null,
        unresolved: r.value?.unresolved ?? null, sessionWrites: sessions.writes() - before, portCalls: { ...rp.calls },
      };
      ev.restores.push(K.jsonSafe(entry));
      return { ...entry, report: r.value, rp };
    };
    const gate = async (inv, fp, rp, openJournal) => K.refusal(async () => RG.assertRailgunSpendSafeguards({
      inventory: inv, chainId: 31337, backupConfirmation: { walletFingerprint: fp, method: 'seed-reentry-fingerprint-match', confirmedAt: now() },
      openJournal: openJournal ?? (await journal.list()).map((r) => ({ intentDigest: r.intentDigest, state: r.state })),
      local: await rp.readLocalState(31337), headBlock: Number(await reader.getBlockNumber()), now: now(), restorePhase: await RG.readRestorePhase(sessions.store, fp),
    }));

    // ------------------------------------------------------------------ (2) wrong credentials
    for (const [id, variant] of [['wrongPassword', payerW.variant({ password: 'not-the-password' })], ['wrongIndex', payerW.variant({ index: 1 })]]) {
      const offAddr = await variant.deriveAddressOffline();
      const r = await restore(`2.${id}`, variant, payerSdk, invPayer1.verified);
      rec.check(`2.${id}.differentAddress`, offAddr !== payer.railgunAddress);
      rec.check(`2.${id}.WRONG_CREDENTIALS.beforeAnySessionWriteOrScan`, r.refused && r.reason === 'WRONG_CREDENTIALS' && r.sessionWrites === 0 && r.portCalls.scan === 0 && r.portCalls.readLocalState === 0, r);
    }

    // ------------------------------------------------------------------ (8a) corrupted / incomplete inventories
    const flipped = new Uint8Array(invPayer1.bytes);
    flipped[flipped.length - 10] ^= 0x01;
    const c1 = await K.refusal(() => RG.decodeInventory(flipped));
    rec.check('8.corruptedByteRefused', c1.threw && ['INVENTORY_INTEGRITY', 'INVENTORY_MALFORMED'].includes(c1.reason), c1);
    const c2 = await K.refusal(() => RG.decodeInventory(invPayer1.bytes.slice(0, invPayer1.bytes.length - 7)));
    rec.check('8.truncatedRefused', c2.threw && ['INVENTORY_INTEGRITY', 'INVENTORY_MALFORMED'].includes(c2.reason), c2);
    const c3 = await restore('8.notDecodedInventory', payerW, payerSdk, invPayer1.built);
    rec.check('8.undecodedInventoryRefused', c3.refused && c3.reason === 'INVENTORY_UNVERIFIED' && c3.sessionWrites === 0, c3);
    const incomplete = await inventory({ fp: fpPayer, seq: 1, creationBlock: C0, lastActivityBlock: B3, intents: [{ intentDigest: t1.auth.intentDigest, chainId: 31337, state: 'submitted', everSubmitted: true, txHash: null, nullifiers: [], includedBlock: null }] });
    const c4 = await restore('8.incompleteIntent', payerW, payerSdk, incomplete.verified);
    rec.check('8.incompleteInventoryRefused(unreconcilable intent)', c4.refused && c4.reason === 'INVENTORY_INCOMPLETE' && c4.sessionWrites === 0 && c4.portCalls.deriveRailgunAddress === 0, c4);
    const noStart = await inventory({ fp: fpPayer, seq: 1, creationBlock: null, lastActivityBlock: B3 });
    const c5 = await restore('8.scanStartUnknown', payerW, payerSdk, noStart.verified, { args: { deploymentBlocks: {} } });
    rec.check('8.scanStartUnknownRefused', c5.refused && c5.reason === 'INVENTORY_INCOMPLETE' && c5.sessionWrites === 0, c5);

    // ------------------------------------------------------------------ (3) wipe + restore from creation block
    await wipe('s2');
    const rpPayer = () => restorePortFor(payerW, payerSdk).port;
    const g0 = await gate(invPayer1.verified, fpPayer, rpPayer());
    rec.check('8.gate.beforeRestore.RESTORE_REQUIRED', g0.threw && g0.reason === 'RESTORE_REQUIRED', g0);
    const tIntent = K.newIntent({ operation: 'private-transfer', asset: tk.address, amount: 1n, recipient: payee.railgunAddress });
    const during = await K.refusal(() => payerProvider.authorize(tIntent, { from: payerEOA.address }));
    rec.check('3.adapterSpendBeforeRestoreRefused', during.threw && (await journal.get(await SP.intentDigest(tIntent))) === undefined, { code: during.code, reason: during.reason });
    const r3 = await K.phase(timings, '3.restorePayer.fromCreationBlock', () => restore('3.payer.creationBlock', payerW, payerSdk, invPayer1.verified));
    rec.check('3.payer.restored.fromCreationBlock', !r3.refused && r3.phase === 'restored' && r3.chains[0].source === 'creation-block' && r3.chains[0].startBlock === C0, r3);
    const r3b = await restore('3.payee.creationBlock', payeeW, payeeSdk, invPayee1.verified);
    rec.check('3.payee.restored', !r3b.refused && r3b.phase === 'restored', r3b);
    const p3 = await balanceOf(payerSdk);
    const q3 = await balanceOf(payeeSdk);
    rec.check('3.balancesEqualPreWipe(creationBlock)', p3 === P0 && q3 === Q0, { p3, q3, P0, Q0 });
    const idem = await restore('3.payer.idempotent', payerW, payerSdk, invPayer1.verified);
    rec.check('3.restoreIdempotentWhileEngineHoldsScan', !idem.refused && idem.phase === 'restored' && idem.portCalls.scan === 0, idem);

    // (3b) wipe + restore from the deployment block (creation block not recorded)
    await wipe('s3');
    const invPayer2 = await inventory({ fp: fpPayer, seq: 2, creationBlock: null, lastActivityBlock: B3, intents: payerIntents1 });
    const invPayee2 = await inventory({ fp: fpPayee, seq: 2, creationBlock: null, lastActivityBlock: B2 });
    const r3c = await K.phase(timings, '3.restorePayer.fromDeploymentBlock', () => restore('3.payer.deploymentBlock', payerW, payerSdk, invPayer2.verified));
    rec.check('3.payer.restored.fromDeploymentBlock0', !r3c.refused && r3c.phase === 'restored' && r3c.chains[0].source === 'deployment-block' && r3c.chains[0].startBlock === 0 && r3c.flags.some((f) => f.flag === 'creation-block-missing'), r3c);
    await restore('3.payee.deploymentBlock', payeeW, payeeSdk, invPayee2.verified);
    const p3c = await balanceOf(payerSdk);
    const q3c = await balanceOf(payeeSdk);
    rec.check('3.balancesEqualPreWipe(deploymentBlock)', p3c === P0 && q3c === Q0, { p3c, q3c });

    // ------------------------------------------------------------------ (4) interrupted rescan, resumed from checkpoint
    await wipe('s4');
    const invPayer3 = await inventory({ fp: fpPayer, seq: 3, creationBlock: C0, lastActivityBlock: B3, intents: payerIntents1 });
    const FAULT_FROM = C0 + 700;
    env.faults.setRule(failGetLogsFrom(FAULT_FROM));
    const r4a = await K.phase(timings, '4.restore.interrupted', () => restore('4.interrupted', payerW, payerSdk, invPayer3.verified));
    env.faults.setRule(null);
    const phaseAfterFail = await RG.readRestorePhase(sessions.store, fpPayer);
    rec.check('4.interrupted.SCAN_INTERRUPTED', r4a.refused && r4a.reason === 'SCAN_INTERRUPTED', { reason: r4a.reason, code: r4a.code });
    rec.check('4.interrupted.phaseBalancesUnverified', phaseAfterFail === 'balances-unverified', { phaseAfterFail });
    const g4 = await gate(invPayer3.verified, fpPayer, rpPayer());
    rec.check('8.gate.duringInterruptedRestore.RESTORE_REQUIRED', g4.threw && g4.reason === 'RESTORE_REQUIRED', g4);
    const synced = await PE.lastSyncedBlock();
    rec.check('4.engineStoppedMidway', synced !== null && synced >= C0 && synced < FAULT_FROM + 499, { synced, FAULT_FROM, C0 });
    const logsMark = env.faults.stats.getLogsRanges.length;
    let resumedFrom = null;
    const r4b = await K.phase(timings, '4.restore.resumed', () => restore('4.resumed', payerW, payerSdk, invPayer3.verified, {
      port: (p) => ({ ...p, scan: (chainId, fromBlock, checkpoint) => { resumedFrom = fromBlock; return p.scan(chainId, fromBlock, checkpoint); } }),
    }));
    const resumedRanges = env.faults.stats.getLogsRanges.slice(logsMark).filter(([f]) => f !== null);
    rec.check('4.resumed.restored', !r4b.refused && r4b.phase === 'restored', r4b);
    rec.check('4.resumed.fromCheckpointNotStart', resumedFrom !== null && resumedFrom > C0 && resumedFrom <= synced, { resumedFrom, C0, synced });
    rec.check('4.resumed.engineDidNotRefetchEarlyBlocks', resumedRanges.length > 0 && Math.min(...resumedRanges.map(([f]) => f)) >= synced, { firstFrom: Math.min(...resumedRanges.map(([f]) => f)), synced, ranges: resumedRanges.length });
    const p4 = await balanceOf(payerSdk);
    rec.check('4.balancesEqualPreWipe', p4 === P0, { p4, P0 });
    await restore('4.payee', payeeW, payeeSdk, (await inventory({ fp: fpPayee, seq: 3, creationBlock: C0, lastActivityBlock: B2 })).verified);
    ev.interruption = { FAULT_FROM, syncedAtInterruption: synced, resumedFrom, resumedGetLogsRanges: resumedRanges.length };

    // ------------------------------------------------------------------ (5) reconcile a submitted transfer by receipt and by nullifiers
    const t2 = await transfer(AMOUNTS.t2, payee.railgunAddress);
    const B4 = t2.receipt.blockNumber;
    await K.mine(env, 12);
    const t2Entry = await spendEntry(t2.auth.intentDigest, { txHash: t2.receipt.hash });
    const r5 = await restore('5.receipt', payerW, payerSdk, (await inventory({ fp: fpPayer, seq: 4, creationBlock: C0, lastActivityBlock: B3, intents: [...payerIntents1, t2Entry] })).verified);
    const rc5 = r5.reconciliations?.find((x) => x.intentDigest === t2.auth.intentDigest);
    rec.check('5.receiptAndNullifiers.confirmed', !r5.refused && rc5?.evidence === 'receipt-success' && rc5.outcome === 'confirmed' && rc5.recommendedState === 'confirmed' && rc5.block === B4 && r5.phase === 'restored', rc5 ?? r5);
    const r5b = await restore('5.nullifiersOnly', payerW, payerSdk, (await inventory({ fp: fpPayer, seq: 5, creationBlock: C0, lastActivityBlock: B3, intents: [...payerIntents1, { ...t2Entry, txHash: null }] })).verified);
    const rc5b = r5b.reconciliations?.find((x) => x.intentDigest === t2.auth.intentDigest);
    rec.check('5.nullifiersOnly.confirmed', !r5b.refused && rc5b?.evidence === 'nullifiers-spent' && rc5b.outcome === 'confirmed' && rc5b.block === B4, rc5b ?? r5b);
    const j5 = await payerProvider.reconcile({ intentDigest: t2.auth.intentDigest, txHash: t2.receipt.hash });
    rec.check('5.journalReconciledConfirmed', j5.state === 'confirmed', j5);

    // ------------------------------------------------------------------ (6) send, wipe BEFORE reconcile, restore
    const t3 = await transfer(AMOUNTS.t3, payee.railgunAddress);
    const B5 = t3.receipt.blockNumber;
    const preWipe6 = await balanceOf(payerSdk);
    await wipe('s5');
    const t3Entry = await spendEntry(t3.auth.intentDigest, { txHash: t3.receipt.hash });
    const payerIntents6 = [...payerIntents1, await confirmedEntry(t2.auth.intentDigest, B4), t3Entry];
    const invPayer6 = await inventory({ fp: fpPayer, seq: 6, creationBlock: C0, lastActivityBlock: B4, intents: payerIntents6 });
    const g6a = await gate(invPayer6.verified, fpPayer, rpPayer());
    rec.check('8.gate.afterWipe.RESTORE_REQUIRED', g6a.threw && g6a.reason === 'RESTORE_REQUIRED', g6a);
    const r6a = await restore('6.beforeFinality', payerW, payerSdk, invPayer6.verified);
    const rc6a = r6a.reconciliations?.find((x) => x.intentDigest === t3.auth.intentDigest);
    rec.check('6.included.notFinalYet(minConf12)', !r6a.refused && rc6a?.outcome === 'included' && r6a.phase === 'reconciling' && r6a.unresolved.includes(t3.auth.intentDigest), { rc6a, phase: r6a.phase });
    const g6b = await gate(invPayer6.verified, fpPayer, rpPayer());
    rec.check('8.gate.whileReconciling.RESTORE_REQUIRED', g6b.threw && g6b.reason === 'RESTORE_REQUIRED', g6b);
    await K.mine(env, 12);
    const r6b = await restore('6.afterFinality', payerW, payerSdk, invPayer6.verified);
    const rc6b = r6b.reconciliations?.find((x) => x.intentDigest === t3.auth.intentDigest);
    rec.check('6.confirmedAfterRestore', !r6b.refused && rc6b?.outcome === 'confirmed' && rc6b.recommendedState === 'confirmed' && r6b.phase === 'restored' && r6b.portCalls.scan === 0, { rc6b, phase: r6b.phase, scans: r6b.portCalls.scan });
    const p6 = await balanceOf(payerSdk);
    rec.check('6.balanceAfterRestoreEqualsPreWipe', p6 === preWipe6 && p6 === P0 - AMOUNTS.t2 - AMOUNTS.t3, { p6, preWipe6 });
    const next = r6b.report?.nextInventory;
    const nextVerified = await RG.decodeInventory(await RG.encodeInventory(next));
    const g6c = await gate(nextVerified, fpPayer, rpPayer());
    rec.check('8.gate.restoredButJournalOpen.UNRECONCILED_INTENTS', g6c.threw && g6c.reason === 'UNRECONCILED_INTENTS', g6c);
    const j6 = await payerProvider.reconcile({ intentDigest: t3.auth.intentDigest, txHash: t3.receipt.hash });
    rec.check('6.journalIntentReconciledConfirmed', j6.state === 'confirmed', j6);
    const g6d = await gate(nextVerified, fpPayer, rpPayer());
    rec.check('8.gate.afterRestoreAndReconcile.passes', !g6d.threw && g6d.value?.walletFingerprint === fpPayer, g6d.threw ? g6d : { scanPlan: g6d.value.scanPlan });
    const g6e = await K.refusal(async () => RG.assertRailgunSpendSafeguards({
      inventory: nextVerified, chainId: 31337, backupConfirmation: null, openJournal: [], local: await rpPayer().readLocalState(31337),
      headBlock: Number(await reader.getBlockNumber()), now: now(), restorePhase: 'restored',
    }));
    rec.check('8.gate.noBackupConfirmation.BACKUP_UNCONFIRMED', g6e.threw && g6e.reason === 'BACKUP_UNCONFIRMED', g6e);
    ev.reconcileFlow = { B4, B5, nextInventorySequence: next?.sequence ?? null };

    // ------------------------------------------------------------------ (7) creation block after first activity
    const Q7 = AMOUNTS.t1 + AMOUNTS.t2 + AMOUNTS.t3;
    await wipe('s6');
    const inv7 = await inventory({ fp: fpPayee, seq: 4, creationBlock: B5 + 5, lastActivityBlock: B5 });
    const r7 = await restore('7.creationAfterAllActivity', payeeW, payeeSdk, inv7.verified);
    const q7 = await balanceOf(payeeSdk);
    rec.check('7.creationAfterActivity.flaggedAndDeploymentBlockUsed', !r7.refused && r7.flags.some((f) => f.flag === 'creation-block-after-activity') && r7.chains[0].source === 'deployment-block', r7);
    rec.check('7.creationAfterActivity.allNotesRecovered', q7 === Q7, { q7, Q7 });
    // (7b) creation block after the FIRST activity but not after the last one: not detectable from the inventory.
    // The engine starts decrypting at the last commitment block at or before the creation block (abstract-wallet.js
    // getCreationTreeAndPosition), so B2 + 1 would still include B2; B4 (> B3 > B2, <= last activity B5) skips B2.
    await wipe('s7');
    const inv7b = await inventory({ fp: fpPayee, seq: 5, creationBlock: B4, lastActivityBlock: B5 });
    const r7b = await restore('7b.creationBetweenActivities', payeeW, payeeSdk, inv7b.verified);
    const q7b = await balanceOf(payeeSdk);
    rec.defect('7b.creationBlockBetweenFirstAndLastActivityUndetected', {
      severity: 'medium',
      expected: 'flagged (creation-block-after-activity) and scanned from the deployment block, or refused; all notes recovered',
      actual: `restore phase ${r7b.phase}, flags ${JSON.stringify(r7b.flags)}, source ${r7b.chains?.[0]?.source}; payee balance ${q7b} instead of ${Q7}`,
      reproduced: !r7b.refused && r7b.phase === 'restored' && q7b !== Q7,
      detail: { creationBlock: B4, firstActivity: B2, lastActivityBlock: B5, recovered: q7b, expected: Q7, cause: 'inventory records only lastActivityBlock; checkInventoryCompleteness flags a creation block only when it is after the LAST activity, and restore checks scannedTo >= last activity, not that the scan started before the first one' },
    });
    await wipe('s8');
    await restore('7.payee.repair', payeeW, payeeSdk, (await inventory({ fp: fpPayee, seq: 6, creationBlock: C0, lastActivityBlock: B5 })).verified);
    rec.check('7.repairFromCorrectCreationBlock', (await balanceOf(payeeSdk)) === Q7);

    // ------------------------------------------------------------------ (5b) receipt-only evidence for a deposit
    await restore('5b.payer.restore', payerW, payerSdk, (await inventory({ fp: fpPayer, seq: 7, creationBlock: C0, lastActivityBlock: B5, intents: payerIntents1 })).verified);
    const dep2 = await deposit(AMOUNTS.approveOnly, { sendShield: false }); // approve mined, shield NEVER sent
    await K.mine(env, 12);
    const approveHash = dep2.receipts[0].hash;
    const dEntry = { intentDigest: dep2.auth.intentDigest, chainId: 31337, state: 'submitted', everSubmitted: true, txHash: approveHash, nullifiers: [], includedBlock: null };
    const r5c = await restore('5b.depositWithApprovalHash', payerW, payerSdk, (await inventory({ fp: fpPayer, seq: 8, creationBlock: C0, lastActivityBlock: B5, intents: [...payerIntents1, dEntry] })).verified);
    const rc5c = r5c.reconciliations?.find((x) => x.intentDigest === dep2.auth.intentDigest);
    const adapterView = await K.refusal(() => payerProvider.reconcile({ intentDigest: dep2.auth.intentDigest, txHash: approveHash }));
    rec.check('5b.adapterReconcileRejectsForeignReceipt', adapterView.threw && adapterView.reason === 'RECEIPT_INVALID', { code: adapterView.code, reason: adapterView.reason });
    rec.defect('5b.restoreConfirmsDepositFromUnrelatedReceipt', {
      severity: 'medium',
      expected: 'a receipt that does not carry the intent\'s effect (shield note / nullifiers) is not evidence of inclusion (unresolved)',
      actual: `restore reconciliation ${rc5c?.evidence}/${rc5c?.outcome}, recommendedState ${rc5c?.recommendedState}, although only the ERC-20 approve was mined and shield() was never sent`,
      reproduced: rc5c?.outcome === 'confirmed',
      detail: { cause: 'RailgunRestorePort.receipt returns only status/blockNumber and restore.ts reconcileIntent accepts any successful receipt when the intent has no nullifiers; the adapter reconcile (provider.ts receiptMatches) checks the Shield event npk and refuses the same hash' },
    });

    ev.egress = { poiSentinelRequests: PE.poiSentinelRequests(), faultProxy: { injected: env.faults.stats.injected, getLogsCalls: env.faults.stats.getLogsRanges.length } };
    rec.check('egress.noPoiRequests', ev.egress.poiSentinelRequests.length === 0);
    ev.proofs = [...payerSdk.stats.proofs];
    ev.scanStats = { payer: payerSdk.stats.scans.length, payee: payeeSdk.stats.scans.length, failed: [...payerSdk.stats.scans, ...payeeSdk.stats.scans].filter((s) => s.failed).length };
    ev.engineErrorLogs = PE.engineLogs().filter((l) => l.startsWith('ERROR')).slice(-20);
  } catch (err) {
    rec.check('run.noUnexpectedError', false, K.errInfo(err));
    ev.engineLogsTail = PE.engineLogs().slice(-60);
    console.error(err);
  } finally {
    await PE.shutdownPortEngine().catch(() => {});
    if (env) await env.close().catch(() => {});
  }
  ev.timings = timings;
  ev.elapsedMs = Math.round(performance.now() - tStart);
  ev.checks = rec.checks;
  ev.defects = rec.defects;
  const failed = rec.checks.filter((c) => !c.pass);
  ev.summary = { checks: rec.checks.length, passed: rec.checks.length - failed.length, failed: failed.map((c) => c.id), defectsReproduced: rec.defects.filter((d) => d.reproduced).map((d) => d.id) };
  ev.result = failed.length === 0 ? 'PASS' : 'FAIL';
  if (out) {
    let runs = [];
    if (existsSync(out)) {
      try {
        runs = JSON.parse(readFileSync(out, 'utf8')).runs ?? [];
      } catch {
        runs = [];
      }
    }
    runs.push({ label, generatedAt: ev.generatedAt, result: ev.result, checks: ev.summary.checks, passed: ev.summary.passed, defectsReproduced: ev.summary.defectsReproduced, elapsedMs: ev.elapsedMs, restoreMs: ev.restores.map((r) => [r.id, r.ms]) });
    ev.runs = runs.slice(-10);
    writeFileSync(out, JSON.stringify(K.jsonSafe(ev), null, 2) + '\n');
  }
  return ev;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, label: { type: 'string' } } });
  const ev = await runRecoveryE2E({ out: values.out ? resolve(values.out) : undefined, label: values.label ?? 'cli' });
  console.log(JSON.stringify(ev.summary));
  process.exit(ev.result === 'PASS' ? 0 : 1);
}
