#!/usr/bin/env node
// End-to-end qualification of @ghostpay/settlement-railgun (built dist) THROUGH createRailgunSettlementProvider, with
// the real-SDK port (port.mjs), on UNMODIFIED upstream RAILGUN contracts on local anvil 31337. Synthetic assets/keys.
//
//   node --disable-warning=UNDICI-EHPA src/port-e2e.mjs --out evidence/port-e2e.json [--label run1]
//
// Scenarios: (a) deposit, (b) private transfer, (c) withdrawal, (d) duplicate authorization, (e) interrupted
// processing over the same journal (reconcile without a hash, abandon of an unsent deposit), (f) malicious port
// (recipient swap, proof byte, commitment, target, POI, tampered cached artifact), (g) RPC failure and relayed request
// without broadcaster. Nothing touches a public chain.
// R1 (FINAL API): async factory; every authorize carries the reviewed quote; spends pass the recovery gate with a live
// inventory carried on from recoveryBindings() and the real restore port's local engine state; one journal per wallet.
// Every check id says what the check compares. The gate and the artifact digests are also shown to refuse (REG-INFO-1).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Interface, Wallet, toBeHex } from 'ethers';
import walletSdk from '@railgun-community/wallet';
import * as C from './contracts.mjs';
import * as PE from './port-engine.mjs';
import * as P from './port.mjs';
import { failAllGetLogs } from './port-faults.mjs';
import * as K from './port-testkit.mjs';
import { repoState } from './repo-state.mjs';

const { RG, SP } = K;
const AMOUNTS = { mint: 10_000_000n, shield: 1_000_000n, transfer: 250_000n, unshield: 100_000n, small: 10_000n };
const BPS = 10_000n;

/** ABI-driven conversion of decoded ethers values into plain arrays/objects (tuples -> objects by component name). */
function plainParam(param, value) {
  if (param.baseType === 'array') return Array.from(value, (v) => plainParam(param.arrayChildren, v));
  if (param.baseType === 'tuple') return Object.fromEntries(param.components.map((c, i) => [c.name, plainParam(c, value[i])]));
  return value;
}
export const decodeTransactPlain = (iface, data) => {
  const fn = iface.getFunction('transact');
  return plainParam(fn.inputs[0], iface.decodeFunctionData(fn, data)[0]);
};

/** Port wrapper counting calls per method and keeping the latest answer (no behaviour change). */
function counted(port) {
  const calls = {};
  const answers = {};
  const wrapped = {};
  for (const k of Object.keys(port)) {
    wrapped[k] = async (...a) => {
      calls[k] = (calls[k] ?? 0) + 1;
      answers[k] = await port[k](...a);
      return answers[k];
    };
  }
  return { port: wrapped, calls, answers };
}

export async function runPortE2E({ out, label = 'run' } = {}) {
  const tStart = performance.now();
  const rec = new K.Recorder();
  const timings = {};
  const ev = {
    schema: 1,
    kind: 'railgun-adapter-real-sdk-port-e2e',
    label,
    generatedAt: new Date().toISOString(),
    base: repoState(),
    scope: 'Local anvil chain 31337 only. Synthetic assets and keys. Adapter imported from packages/settlement-railgun/dist (built). No public-chain access.',
    environment: { node: process.version, platform: process.platform, arch: process.arch, cpus: cpus().length, cpuModel: cpus()[0]?.model, totalMemBytes: totalmem() },
    journalSeal: 'TEST-ONLY tagged reversible wrapper bound to the SealContext (port-testkit.mjs testSealer), NOT encryption; real sealing is the integration\'s job',
    engineDb: 'in-memory memdown only (port-engine.mjs refuses any other store, RG-PRIV-02)',
  };
  let env;
  try {
    env = await K.setupLocalRailgun();
    Object.assign(timings, env.timings);
    ev.deployment = { ...K.jsonSafe(env.deployment), anvil: env.anvil.version, implementationRuntimeBytes: env.dep.implementationRuntimeBytes };
    ev.artifactPins = env.artifacts;
    for (const [shape, a] of Object.entries(env.artifacts)) {
      rec.check(`setup.pin.${shape}.equalsOfficial`, a.equalsOfficialPin, a);
      rec.check(`setup.vkey.${shape}.setOnChain`, a.setOnChain);
    }
    // Synthetic EOAs
    const payerEOA = await C.fundedRandomWallet(env.provider);
    const payeeEOA = await C.fundedRandomWallet(env.provider);
    const exitAddress = Wallet.createRandom().address.toLowerCase();
    const tk = await K.setupToken(env, [[payerEOA.address, AMOUNTS.mint]]);
    ev.token = { address: tk.address, symbol: tk.token.symbol, decimals: tk.token.decimals, note: 'Fixture TestToken (OZ ERC20, 18 decimals). The brief asked for a 6-decimal token; deploying a new token contract is out of mission scope, so the policy declares the on-chain 18 decimals. Amounts are base units.' };
    const head0 = await env.provider.getBlockNumber();

    // Engine over a fresh local store, RPC through the (pass-through) fault proxy.
    const storage = PE.createLocalStorage('port-e2e');
    const eng = await K.phase(timings, 'engineStart', () => PE.startPortEngine({ storage, artifactDir: K.ARTIFACT_DIR, rpcUrl: env.faults.url, expectedProxy: env.dep.proxy }));
    ev.engine = eng;
    const payerW = PE.createWalletHandle();
    const payeeW = PE.createWalletHandle();
    const payer = await payerW.create(head0);
    // The payee only receives. Its journal cannot show that a later creation block is early enough, so its engine reads
    // from the deployment block of 31337, as after the restore that the adapter asks such a wallet for (R2, REG-5).
    const payee = await payeeW.create(0);
    ev.wallets = { payer: `${payer.railgunAddress.slice(0, 12)}...`, payee: `${payee.railgunAddress.slice(0, 12)}...`, creationBlock: { payer: head0, payee: 0 }, note: 'random synthetic mnemonics, never persisted' };
    const reader = P.createJsonRpcChainReader(env.anvil.url);
    const verifier = P.createSnarkjsProofVerifier();
    const sealer = K.testSealer();
    const journal = new SP.InMemoryIntentJournal(); // payer's journal
    const payeeJournal = new SP.InMemoryIntentJournal();
    const pub = (w) => ({ address: w.address, signMessage: (m) => w.signMessage(m) });
    const payerSdk = P.createSdkEnginePort({ wallet: payerW, publicWallet: pub(payerEOA), reader, artifactDir: K.ARTIFACT_DIR, railgunAbi: env.railgunAbi, storage });
    const payeeSdk = P.createSdkEnginePort({ wallet: payeeW, publicWallet: pub(payeeEOA), reader, artifactDir: K.ARTIFACT_DIR, railgunAbi: env.railgunAbi, storage });
    const payerRestore = P.createSdkRestorePort({ wallet: payerW, reader, storage, enginePort: payerSdk });
    const payeeRestore = P.createSdkRestorePort({ wallet: payeeW, reader, storage, enginePort: payeeSdk });
    const payerCounted = counted(payerSdk.port);
    const base = { deployment: env.deployment, policy: tk.policy, reader, verifier, seal: sealer.seal, open: sealer.open, approval: tk.approval };
    const secrets = { payer: K.syntheticContentKeySecret(), payee: K.syntheticContentKeySecret() };
    const wiring = {
      payer: { journal, restore: payerRestore.port, creationBlock: head0, activity: () => PE.walletActivity(payerW.id) },
      payee: { journal: payeeJournal, restore: payeeRestore.port, creationBlock: 0, activity: () => PE.walletActivity(payeeW.id) },
    };
    const mkFull = (port, extra = {}, who = 'payer') => K.createRailgunProvider({
      base, port, journal: wiring[who].journal, restore: wiring[who].restore, creationBlock: wiring[who].creationBlock, contentKeySecret: secrets[who], activity: wiring[who].activity, extra,
    });
    const mk = async (port, extra = {}, who = 'payer') => (await mkFull(port, extra, who)).provider;
    const auth = (p, intent, ctx) => K.authorizeReviewed(p, intent, ctx);
    const payerWired = await mkFull(payerCounted.port);
    const payerProvider = payerWired.provider;
    const payeeProvider = await mk(payeeSdk.port, {}, 'payee');
    rec.check('setup.localStateNamesEngineWallet(RG-REC-03/04)', await (async () => {
      const l = await payerRestore.port.readLocalState(31337);
      return l.walletLoaded && l.walletFingerprint === payerWired.walletFingerprint && l.scannedFromBlock === head0;
    })(), await payerRestore.port.readLocalState(31337));
    const iface = new Interface(env.railgunAbi);
    const shieldFee = await env.railgun.shieldFee();
    const unshieldFee = await env.railgun.unshieldFee();
    const feeOf = (amount, bps) => (amount * bps) / BPS; // RailgunLogic.getFee(isInclusive=true): base = amount - amount*bps/10000
    const nonceOf = (a) => env.provider.getTransactionCount(a);

    /** A spend with a recovery state that must not pass the gate: refused before a proof and before a journal record. */
    const spendRefused = async (id, extra, reason, detail) => {
      const cnt = counted(payerSdk.port);
      const { provider: p } = await mkFull(cnt.port, extra);
      const records = (await (extra.journal ?? journal).list()).length;
      const nonce = await nonceOf(payerEOA.address);
      const intent = K.newIntent({ operation: 'private-transfer', asset: tk.address, amount: AMOUNTS.small + 7n, recipient: payee.railgunAddress });
      const r = await K.refusal(() => auth(p, intent, { from: payerEOA.address }));
      rec.check(id, r.threw && r.reason === reason && r.detail === detail && (cnt.calls.proveTransfer ?? 0) === 0
        && (await (extra.journal ?? journal).list()).length === records && (await nonceOf(payerEOA.address)) === nonce, { ...r, error: undefined, portCalls: cnt.calls });
    };

    // Disabled by default: without the approval record authorize refuses before any port call.
    const disabledCnt = counted(payerSdk.port);
    const disabled = await mk(disabledCnt.port, { approval: undefined });
    const disabledCalls0 = JSON.stringify(disabledCnt.calls);
    const dIntent = K.newIntent({ operation: 'deposit', asset: tk.address, amount: AMOUNTS.small, recipient: payer.railgunAddress });
    const dOff = await K.refusal(() => disabled.authorize(dIntent, { from: payerEOA.address }));
    rec.check('setup.disabledWithoutApproval', dOff.threw && dOff.code === 'PROVIDER_DISABLED' && JSON.stringify(disabledCnt.calls) === disabledCalls0, { ...dOff, error: undefined, portCalls: disabledCnt.calls });
    // R1 (W6-08): authorize without the reviewed quote is refused (CONSENT_REQUIRED) before any port call.
    const noReviewCnt = counted(payerSdk.port);
    const noReview = await mk(noReviewCnt.port);
    const noReviewCalls0 = JSON.stringify(noReviewCnt.calls);
    const nr = await K.refusal(() => noReview.authorize(dIntent, { from: payerEOA.address }));
    rec.check('setup.authorizeWithoutReviewedQuoteRefused(CONSENT_REQUIRED)', nr.threw && nr.code === 'CONSENT_REQUIRED' && JSON.stringify(noReviewCnt.calls) === noReviewCalls0 && (await journal.get(await SP.intentDigest(dIntent))) === undefined, { ...nr, error: undefined, portCalls: noReviewCnt.calls });
    // R1 (W6-CRYPTO-02): a provider pinned to another wallet refuses this engine's wallet.
    const otherWallet = await PE.createWalletHandle().deriveAddressOffline();
    const pinned = await RG.createRailgunSettlementProvider({ ...base, journal: new SP.InMemoryIntentJournal(), port: payerSdk.port, expectedWallet: otherWallet, contentKeySecret: secrets.payer, recoveryState: payerWired.recoveryState });
    const pw = await K.refusal(() => K.authorizeReviewed(pinned, K.newIntent({ operation: 'deposit', asset: tk.address, amount: AMOUNTS.small, recipient: payer.railgunAddress }), { from: payerEOA.address }));
    rec.check('setup.otherPinnedWalletRefused(ENGINE_MISMATCH)', pw.threw && pw.reason === 'ENGINE_MISMATCH', { ...pw, error: undefined });
    const sealCtx = await K.refusal(() => sealer.open(new Uint8Array(0), { intentDigest: 'x', version: 1, state: 'authorized' }));
    rec.check('setup.testSealerIsContextBound', sealCtx.threw, { ...sealCtx, error: undefined });
    rec.check('setup.descriptor.disabledByDefault', payerProvider.descriptor.enabledByDefault === false && payerProvider.descriptor.maturity === 'research', payerProvider.descriptor);
    rec.check('setup.relayedUnsupportedOnLocal', payerProvider.capabilities(31337)['relayed-submission'].status === 'unsupported', payerProvider.capabilities(31337)['relayed-submission']);

    // ------------------------------------------------------------------ (a) deposit
    const a = {};
    const aIntent = K.newIntent({ operation: 'deposit', asset: tk.address, amount: AMOUNTS.shield, recipient: payer.railgunAddress });
    const aAuth = await K.phase(timings, 'a.authorize', () => auth(payerProvider, aIntent, { from: payerEOA.address }));
    a.transactions = aAuth.transactions.length;
    rec.check('a.authorize.twoTxs(approve+shield)', aAuth.transactions.length === 2 && aAuth.transactions[0].to === tk.address && aAuth.transactions[1].to === env.deployment.proxy, aAuth.transactions.map((t) => ({ to: t.to, gasLimit: t.gasLimit })));
    rec.check('a.journal.submittedBeforeReturn', (await journal.get(aAuth.intentDigest)).state === 'submitted');
    const shieldFeeAmount = feeOf(AMOUNTS.shield, shieldFee);
    rec.check('a.fees.netAmount', aAuth.fees.netAmount === AMOUNTS.shield - shieldFeeAmount, { net: aAuth.fees.netAmount, shieldFeeAmount });
    const treasuryBefore = await tk.erc20.balanceOf(env.treasury);
    const aReceipts = [];
    await K.phase(timings, 'a.signAndSend', async () => {
      for (const tx of aAuth.transactions) aReceipts.push(await K.signAndSend(payerEOA, tx));
    });
    a.gasUsed = aReceipts.map((r) => r.gasUsed.toString());
    a.gasLimits = aAuth.transactions.map((t) => t.gasLimit.toString());
    rec.check('a.receipts.success', aReceipts.every((r) => r.status === 1));
    rec.check('a.shieldGasWithinLimit', aReceipts[1].gasUsed <= aAuth.transactions[1].gasLimit, { gasUsed: aReceipts[1].gasUsed, gasLimit: aAuth.transactions[1].gasLimit, fallback: P.SHIELD_GAS_FALLBACK_ESTIMATE });
    rec.check('a.treasuryFee', (await tk.erc20.balanceOf(env.treasury)) - treasuryBefore === shieldFeeAmount);
    // R1 (W6-03): the approve receipt is not bound to the deposit (its `to` is the token, not the proxy).
    const aApprove = await payerProvider.reconcile({ intentDigest: aAuth.intentDigest, txHash: aReceipts[0].hash });
    rec.check('a.reconcile.approveReceiptNotBound(W6-03)', aApprove.status === 'needs-scan' && aApprove.evidence === 'receipt-not-bound' && aApprove.state === 'submitted', aApprove);
    const aRec = await K.phase(timings, 'a.reconcile', () => payerProvider.reconcile({ intentDigest: aAuth.intentDigest, txHash: aReceipts[1].hash }));
    rec.check('a.reconcile.confirmed', aRec.status === 'confirmed' && aRec.state === 'confirmed' && aRec.evidence === 'receipt', aRec);
    rec.check('a.reconcile.feeCheckMatch(W6-CRYPTO-04)', aRec.feeCheck === 'match', aRec);
    const aWrongHash = await K.refusal(() => payerProvider.reconcile({ intentDigest: aAuth.intentDigest, txHash: aReceipts[0].hash }));
    rec.check('a.reconcile.terminalStaysConfirmed', !aWrongHash.threw && aWrongHash.value.status === 'confirmed', aWrongHash.value ?? aWrongHash);
    await K.phase(timings, 'a.scan', () => payerSdk.scanToHead());
    const aBal = await payerProvider.readBalance({ chainId: 31337, asset: tk.address });
    rec.check('a.privateBalance=amount-fee', aBal.spendable === AMOUNTS.shield - shieldFeeAmount && aBal.pending === 0n, aBal);
    ev.a = a;

    // ------------------------------------------------------------------ (d) duplicate authorization
    const dNonce = await nonceOf(payerEOA.address);
    const popBefore = payerCounted.calls.populateShield ?? 0;
    const dup = await K.refusal(() => auth(payerProvider, aIntent, { from: payerEOA.address }));
    rec.check('d.duplicateRefused', dup.threw && dup.code === 'DUPLICATE_AUTHORIZATION', dup);
    rec.check('d.noPortPopulate', (payerCounted.calls.populateShield ?? 0) === popBefore, { before: popBefore, after: payerCounted.calls.populateShield });
    rec.check('d.noSecondTx', (await nonceOf(payerEOA.address)) === dNonce);
    rec.check('d.journalUnchanged', (await journal.get(aAuth.intentDigest)).state === 'confirmed');

    // ------------------------------------------------------------------ (b) private transfer payer -> payee
    const b = {};
    // REG-INFO-1: the gate is asked with real states that must not pass. The inventory knows a deposit that the journal of
    // this provider does not hold; the state is older than the allowed scan lag; nothing shows the first activity (REG-5).
    await spendRefused('b.spendGate.replacedJournalRefused(REG-INFO-1)', { journal: new SP.InMemoryIntentJournal(), recoveryState: payerWired.recoveryState }, 'INVENTORY_INCOMPLETE', 'journal-behind');
    const beforeMining = await payerWired.recoveryState();
    await K.mine(env, 40);
    await spendRefused('b.spendGate.staleScanRefused(REG-INFO-1)', { recoveryState: async () => beforeMining }, 'SCAN_STALE', null);
    await spendRefused('b.spendGate.receiveOnlyScanFromCreationBlockRefused(REG-5)', { journal: new SP.InMemoryIntentJournal() }, 'SCAN_INCOMPLETE', 'scan-starts-too-late');
    const bIntent = K.newIntent({ operation: 'private-transfer', asset: tk.address, amount: AMOUNTS.transfer, recipient: payee.railgunAddress });
    const progress = [];
    const vBefore = verifier.calls();
    const gateReads = payerWired.recoveryReads();
    const loadsBefore = PE.artifactLoads.seq();
    const bAuth = await K.phase(timings, 'b.authorize(sync+prove+verify)', () => auth(payerProvider, bIntent, { from: payerEOA.address, onProgress: (e) => progress.push(e) }));
    rec.check('b.spendGate.readsStateOnAuthorize(only a count, the refusals are above)', payerWired.recoveryReads() > gateReads, { reads: payerWired.recoveryReads() - gateReads });
    rec.check('b.authorize.oneTx', bAuth.transactions.length === 1 && bAuth.transactions[0].to === env.deployment.proxy);
    rec.check('b.verifierCalledOnce', verifier.calls() - vBefore === 1, { calls: verifier.calls() - vBefore });
    rec.check('b.progress.reported', progress.some((p) => p.phase === 'prove') && progress.some((p) => p.phase === 'sync'), { count: progress.length });
    const bTx = iface.decodeFunctionData('transact', bAuth.transactions[0].data)[0][0];
    const bNull = bTx.nullifiers.map((n) => n.toLowerCase());
    const bShape = `${String(bTx.nullifiers.length).padStart(2, '0')}x${String(bTx.commitments.length).padStart(2, '0')}`;
    const bDigests = { since: loadsBefore, load: PE.artifactLoads.latest(bShape), reported: payerCounted.answers.artifacts, pinned: env.deployment.artifacts[bShape], onDisk: await K.cachedArtifactDigests(bShape) };
    rec.check('b.artifactDigests.loadedForThisProof=reported=pinned=onDisk(W6S-06, REG-INFO-1)', K.artifactDigestsHold(bDigests),
      { shape: bShape, since: loadsBefore, ...Object.fromEntries(Object.entries(bDigests).slice(1).map(([k, v]) => [k, v && { seq: v.seq, zkeySha256: v.zkeySha256, wasmSha256: v.wasmSha256 }])) });
    rec.check('b.nullifiersUnspentBeforeSend', (await Promise.all(bNull.map((n) => env.railgun.nullifiers(bTx.boundParams.treeNumber, n)))).every((x) => x === false));
    // Reconcile before sending: no receipt and nothing spent -> pending, still submitted.
    const bPending = await payerProvider.reconcile({ intentDigest: bAuth.intentDigest });
    rec.check('b.reconcileBeforeSend.pending', bPending.status === 'pending' && bPending.state === 'submitted' && bPending.evidence === 'no-receipt', bPending);
    const bReceipt = await K.phase(timings, 'b.signAndSend', () => K.signAndSend(payerEOA, bAuth.transactions[0]));
    b.gasUsed = bReceipt.gasUsed.toString();
    b.gasLimit = bAuth.transactions[0].gasLimit.toString();
    rec.check('b.receipt.success', bReceipt.status === 1);
    // Without a hash the notes are spent on chain. The logs name the transaction: no logs leaves it open, a full search
    // settles it (R2, REG-03 and REG-05; before R2 the answer was always `needs-scan`).
    const bNoLogs = await (await mk(payerSdk.port, { reader: P.faultyChainReader(reader, (name) => name === 'getLogs') })).reconcile({ intentDigest: bAuth.intentDigest });
    rec.check('b.reconcileNoHash.logsDown.needsScan', bNoLogs.status === 'needs-scan' && bNoLogs.state === 'submitted' && bNoLogs.evidence === 'nullifier-spent' && bNoLogs.abandonable === false, bNoLogs);
    const bNoHash = await payerProvider.reconcile({ intentDigest: bAuth.intentDigest });
    const bRecorded = sealer.peek((await journal.get(bAuth.intentDigest)).payload).txHash;
    rec.check('b.reconcileNoHash.fullLogSearchConfirms(R2-E2E)', bNoHash.status === 'confirmed' && bNoHash.state === 'confirmed' && bNoHash.evidence === 'receipt' && bRecorded === bReceipt.hash, { ...bNoHash, recordedHash: bRecorded });
    const bRec = await payerProvider.reconcile({ intentDigest: bAuth.intentDigest, txHash: bReceipt.hash });
    rec.check('b.reconcile.confirmed', bRec.status === 'confirmed', bRec);
    await K.phase(timings, 'b.scanPayee', () => payeeSdk.scanToHead());
    await payerSdk.scanToHead();
    const payeeBal = await payeeProvider.readBalance({ chainId: 31337, asset: tk.address });
    const payerBal = await payerProvider.readBalance({ chainId: 31337, asset: tk.address });
    rec.check('b.payeeBalance=amount', payeeBal.spendable === AMOUNTS.transfer, payeeBal);
    rec.check('b.payerChange', payerBal.spendable === AMOUNTS.shield - shieldFeeAmount - AMOUNTS.transfer, payerBal);
    b.proofs = payerSdk.stats.proofs.slice(-1);
    const found = await PE.walletActivity(payeeW.id);
    rec.check('b.payeeActivityFoundByEngine(REG-5)', found.firstBlock === bReceipt.blockNumber && found.lastBlock === bReceipt.blockNumber && found.scannedFromBlock === 0, found);
    ev.b = b;

    // ------------------------------------------------------------------ (c) withdrawal payee -> public exit address
    const c = {};
    const cIntent = K.newIntent({ operation: 'withdrawal', asset: tk.address, amount: AMOUNTS.unshield, recipient: exitAddress });
    const cAuth = await K.phase(timings, 'c.authorize(sync+prove+verify)', () => auth(payeeProvider, cIntent, { from: payeeEOA.address }));
    const unshieldFeeAmount = feeOf(AMOUNTS.unshield, unshieldFee);
    rec.check('c.fees.netAmount', cAuth.fees.netAmount === AMOUNTS.unshield - unshieldFeeAmount, { net: cAuth.fees.netAmount });
    const cReceipt = await K.phase(timings, 'c.signAndSend', () => K.signAndSend(payeeEOA, cAuth.transactions[0]));
    c.gasUsed = cReceipt.gasUsed.toString();
    const exitBal = await tk.erc20.balanceOf(exitAddress);
    rec.check('c.recipientGotAmountMinusOnChainFee', exitBal === AMOUNTS.unshield - unshieldFeeAmount, { exitBal, unshieldFeeAmount, unshieldFeeBps: unshieldFee });
    const cRec = await payeeProvider.reconcile({ intentDigest: cAuth.intentDigest, txHash: cReceipt.hash });
    rec.check('c.reconcile.confirmed', cRec.status === 'confirmed' && cRec.feeCheck === 'match', cRec);
    await payeeSdk.scanToHead();
    const payeeAfter = await payeeProvider.readBalance({ chainId: 31337, asset: tk.address });
    rec.check('c.payeeRemaining', payeeAfter.spendable === AMOUNTS.transfer - AMOUNTS.unshield, payeeAfter);
    c.proofs = payeeSdk.stats.proofs.slice(-1);
    ev.c = c;

    // ------------------------------------------------------------------ (e) interrupted processing (crash before reconcile)
    const e = {};
    const eIntent = K.newIntent({ operation: 'deposit', asset: tk.address, amount: AMOUNTS.small, recipient: payer.railgunAddress });
    const beforeDeposit = await payerWired.recoveryState();
    let crashing = await mk(payerSdk.port);
    const eAuth = await auth(crashing, eIntent, { from: payerEOA.address });
    await spendRefused('e.spendGate.inventoryWithoutOpenIntentRefused(REG-INFO-1)', { recoveryState: async () => beforeDeposit }, 'INVENTORY_INCOMPLETE', 'intents-missing-from-inventory');
    await spendRefused('e.spendGate.openIntentRefused(REG-INFO-1)', {}, 'UNRECONCILED_INTENTS', null);
    const eReceipts = [];
    for (const tx of eAuth.transactions) eReceipts.push(await K.signAndSend(payerEOA, tx));
    crashing = null; // "crash": the provider instance and everything in memory except the journal is gone
    const fresh = counted(P.createSdkEnginePort({ wallet: payerW, publicWallet: pub(payerEOA), reader, artifactDir: K.ARTIFACT_DIR, railgunAbi: env.railgunAbi, storage }).port);
    const restarted = await mk(fresh.port);
    const guard = new SP.SettlementGuard(journal);
    const open = (await guard.open()).find((x) => x.record.intentDigest === eAuth.intentDigest);
    rec.check('e.afterCrash.openRecordSubmitted', open?.record.state === 'submitted' && open.interruption.mustReconcileBeforeRetry === true, open && { state: open.record.state, interruption: open.interruption });
    const eRetryGate = await K.refusal(() => SP.assertRetryAllowed(open.record));
    rec.check('e.retryRefusedUntilReconciled', eRetryGate.threw && eRetryGate.code === 'RECONCILIATION_REQUIRED', eRetryGate);
    const eDup = await K.refusal(() => auth(restarted, eIntent, { from: payerEOA.address }));
    rec.check('e.reauthorizeRefused', eDup.threw && eDup.code === 'DUPLICATE_AUTHORIZATION' && (fresh.calls.populateShield ?? 0) === 0, eDup);
    // R1 (RG-REC-06): a deposit is found without its hash, through the Shield event carrying the recorded npk.
    const eRec = await restarted.reconcile({ intentDigest: eAuth.intentDigest });
    rec.check('e.newInstanceReconcilesConfirmed(noHash, Shield log by npk)', eRec.status === 'confirmed' && eRec.state === 'confirmed' && eRec.evidence === 'receipt', eRec);
    const eAfter = await K.refusal(() => SP.assertRetryAllowed(open.record.state === 'submitted' ? { ...open.record, state: 'confirmed' } : open.record));
    rec.check('e.confirmedIsTerminal(noRetry)', eAfter.threw && eAfter.code === 'ILLEGAL_TRANSITION', eAfter);
    // Crash after authorize but BEFORE sending: reconcile without a hash stays pending (record remains `submitted`).
    // Another payment (a different amount): the same content as the confirmed deposit would be a duplicate payment.
    const e2Intent = K.newIntent({ operation: 'deposit', asset: tk.address, amount: AMOUNTS.small + 3n, recipient: payer.railgunAddress });
    const e2Auth = await auth(await mk(payerSdk.port), e2Intent, { from: payerEOA.address });
    const e2Rec = await restarted.reconcile({ intentDigest: e2Auth.intentDigest });
    rec.check('e.unsentReconcile.pendingStaysSubmitted', e2Rec.status === 'pending' && e2Rec.state === 'submitted' && e2Rec.evidence === 'no-receipt', e2Rec);
    const e2Gate = await K.refusal(async () => SP.assertRetryAllowed(await journal.get(e2Auth.intentDigest)));
    rec.check('e.unsentRetryStillRefused', e2Gate.threw && e2Gate.code === 'RECONCILIATION_REQUIRED', e2Gate);
    // R1 (W6-04): abandon needs the user's acknowledgement and chain evidence (no Shield with the npk, at the pinned depth).
    const e2NoAck = await K.refusal(() => restarted.abandon({ intentDigest: e2Auth.intentDigest }));
    rec.check('e.abandonWithoutAcknowledgementRefused(CONSENT_REQUIRED)', e2NoAck.threw && e2NoAck.code === 'CONSENT_REQUIRED', { ...e2NoAck, error: undefined });
    await K.mine(env, env.deployment.minConfirmations);
    const e2Ab = await restarted.abandon({ intentDigest: e2Auth.intentDigest, userAcknowledged: true });
    rec.check('e.unsentDepositAbandoned(watched)', e2Ab.status === 'abandoned' && e2Ab.state === 'abandoned' && e2Ab.evidence === 'no-receipt', e2Ab);
    const e2Rec2 = await restarted.reconcile({ intentDigest: e2Auth.intentDigest });
    rec.check('e.abandonedStaysWatched(reconcile still checks the chain)', e2Rec2.status === 'abandoned' && e2Rec2.state === 'abandoned', e2Rec2);
    e.note = 'R1: an authorized-but-never-sent deposit stays `submitted` (pending) until abandoned; abandon needs userAcknowledged and chain evidence, and the record stays watched (a signed copy could still land).';
    ev.e = e;

    // ------------------------------------------------------------------ (f) malicious port wrapping the real port
    const f = { cases: {} };
    const attackerW = PE.createWalletHandle();
    const attacker0zk = await attackerW.deriveAddressOffline();
    const fIntent = (amount = AMOUNTS.small) => K.newIntent({ operation: 'private-transfer', asset: tk.address, amount, recipient: payee.railgunAddress });
    const realProved = { value: null };
    // Honest replay of ONE real proof: the gas fields are outside the proof and are re-set from the current quote,
    // exactly as a fresh populateProvedTransfer would (fees move between blocks).
    const legitProof = async (req) => {
      realProved.value ??= await payerSdk.port.proveTransfer(req);
      const pr = structuredClone(realProved.value);
      const gasLimit = payerSdk.quotedGasLimit('transfer', req.token, req.amount, req.recipient) ?? pr.transaction.gasLimit;
      return { ...pr, transaction: { ...pr.transaction, gasLimit, maxFeePerGas: req.gas.maxFeePerGas, maxPriorityFeePerGas: req.gas.maxPriorityFeePerGas } };
    };
    const mutateTx = (proved, fn) => {
      const txs = decodeTransactPlain(iface, proved.transaction.data);
      fn(txs[0], proved);
      return { ...proved, transaction: { ...proved.transaction, data: iface.encodeFunctionData('transact', [txs]).toLowerCase() } };
    };
    const malicious = (overrides) => ({ ...payerSdk.port, ...overrides });
    const fRun = async (id, port, { intent = fIntent(), deployment } = {}) => {
      const p = await mk(port, deployment === undefined ? {} : { deployment });
      const nonce = await nonceOf(payerEOA.address);
      const r = await K.refusal(() => auth(p, intent, { from: payerEOA.address }));
      const digest = await SP.intentDigest(intent);
      const recd = await journal.get(digest);
      const outc = { refused: r.threw, code: r.code ?? null, reason: r.reason ?? null, journalState: recd?.state ?? null, txReturned: !r.threw, nonceUnchanged: (await nonceOf(payerEOA.address)) === nonce, digest, provider: p };
      f.cases[id] = { ...outc, provider: undefined };
      return outc;
    };
    const i1 = await K.phase(timings, 'f.i.recipientSwap(prove)', () => fRun('i.recipientSwap', malicious({ proveTransfer: (req) => payerSdk.port.proveTransfer({ ...req, recipient: attacker0zk }) })));
    rec.check('f.i.recipientSwapRefused', i1.refused && ['RECIPIENT_MISMATCH', 'COMMITMENT_MISMATCH'].includes(i1.reason) && i1.journalState === 'failed' && i1.nonceUnchanged, { ...i1, provider: undefined });
    const i2 = await K.phase(timings, 'f.ii.proofByte(prove)', () => fRun('ii.proofByte', malicious({ proveTransfer: async (req) => mutateTx(await legitProof(req), (t) => { t.proof.c.y = BigInt(t.proof.c.y) ^ 1n; }) })));
    // R1 FINAL API: the gas floor (eth_estimateGas of the populated transaction from the user's address) runs before the
    // off-chain verifier, so the chain's own verifier refuses the bad proof first (CALLDATA_INVALID); before R1 the
    // snarkjs verifier refused it (PROOF_INVALID). Either way no transaction is returned.
    rec.check('f.ii.proofByteRefused(chain gas estimate rejects)', i2.refused && i2.reason === 'CALLDATA_INVALID' && i2.journalState === 'failed' && i2.nonceUnchanged, { ...i2, provider: undefined });
    const i3 = await fRun('iii.commitment', malicious({ proveTransfer: async (req) => mutateTx(await legitProof(req), (t) => { t.commitments[0] = toBeHex(BigInt(t.commitments[0]) ^ 1n, 32); }) }));
    rec.check('f.iii.commitmentRefused', i3.refused && ['COMMITMENT_MISMATCH', 'RECIPIENT_MISMATCH', 'CALLDATA_INVALID'].includes(i3.reason) && i3.journalState === 'failed' && i3.nonceUnchanged, { ...i3, provider: undefined });
    const otherContract = tk.address;
    const i4 = await fRun('iv.target', malicious({ proveTransfer: async (req) => { const pr = await legitProof(req); return { ...pr, transaction: { ...pr.transaction, to: otherContract } }; } }));
    rec.check('f.iv.targetRefused', i4.refused && i4.reason === 'TARGET_MISMATCH' && i4.journalState === 'failed' && i4.nonceUnchanged, { ...i4, provider: undefined });
    // Honest replay of the same real proof is accepted (control: the mutations above are what got refused).
    const ctl = await fRun('control.honestReplay', malicious({ proveTransfer: (req) => legitProof(req) }));
    rec.check('f.control.unmutatedProofAccepted', ctl.txReturned && ctl.journalState === 'submitted', { ...ctl, provider: undefined });
    // Never sent: abandon it (R1, W6-04) so the next spends are not blocked by an unreconciled intent.
    await K.mine(env, env.deployment.minConfirmations);
    const ctlAb = await ctl.provider.abandon({ intentDigest: ctl.digest, userAcknowledged: true });
    rec.check('f.control.unsentSpendAbandoned(nullifiersUnspent)', ctlAb.status === 'abandoned' && ctlAb.evidence === 'no-receipt', ctlAb);
    // (v) POI. R1 (W1c D1): a POI-required deployment is refused on 31337 by validateDeployment AND by the factory, so
    // the engine-asserted POI path cannot be exercised locally; the real port reports no POI lists on Hardhat.
    const poiRaw = { ...env.deploymentRaw, poiRequired: true, poiListKeys: ['ab'.repeat(32)] };
    const poiValid = await K.refusal(() => RG.validateDeployment(poiRaw));
    rec.check('f.v.validateDeploymentRefusesPoiOn31337', poiValid.threw && poiValid.reason === 'DEPLOYMENT_INVALID', { ...poiValid, error: undefined });
    const poiDeployment = Object.freeze({ ...env.deployment, poiRequired: true, poiListKeys: Object.freeze(['ab'.repeat(32)]) }); // bypasses validateDeployment
    const poiFactory = await K.refusal(() => mk(malicious({ status: async () => ({ ...(await payerSdk.port.status()), poiRequired: true }), poiNodeStatus: async () => 'reachable' }), { deployment: poiDeployment }));
    rec.check('f.v.factoryRefusesPoiRequiredDeploymentOn31337(W1c-D1)', poiFactory.threw && poiFactory.reason === 'DEPLOYMENT_INVALID', { ...poiFactory, error: undefined });
    const poiLists = await K.refusal(() => payerSdk.port.poiLists(31337));
    rec.check('f.v.realPortPoiListsRefusedOnHardhat(engine enforces none)', poiLists.threw && /POI is not required/.test(poiLists.message), { ...poiLists, error: undefined });
    rec.check('f.v.realPortStatusPoiRequiredFalse', (await payerSdk.port.status()).poiRequired === false);
    const v2 = await fRun('v.statusPoiMismatch', malicious({ status: async () => ({ ...(await payerSdk.port.status()), poiRequired: true }) }));
    rec.check('f.v.statusPoiMismatchRefused(ENGINE_MISMATCH)', v2.refused && v2.reason === 'ENGINE_MISMATCH' && v2.journalState === null, { ...v2, provider: undefined });
    rec.residual('R1-W1c-D1.engineAssertedPoi', {
      severity: 'medium',
      why: 'On POI chains the adapter still relies on the engine port for POI (status.poiRequired, poiNodeStatus, poiLists keys and refresh time, POI balance buckets); a lying port is not detectable by the adapter. On 31337 the FINAL API refuses a POI-required deployment (validateDeployment and the factory), so this path cannot run locally; the real port refuses poiLists on Hardhat.',
      detail: { factory: poiFactory.reason ?? null, poiLists: poiLists.message ?? null },
    });
    // (vi) tampered cached artifact (W6S-06 / W6-CRYPTO-06): the in-memory artifact cache holds modified bytes that still
    // prove (a valid WASM custom section is appended); the port attests the loaded bytes, the adapter refuses the pins.
    // The attested digest must be the one of the changed bytes: a port that answers with the pins fails here.
    const CUSTOM_SECTION = Buffer.from([0x00, 0x05, 0x04, 0x74, 0x65, 0x73, 0x74]); // id 0, size 5, name "test"
    const originals = {};
    for (const [n, m] of K.SHAPES) {
      const v = `${String(n).padStart(2, '0')}x${String(m).padStart(2, '0')}`;
      originals[v] = await walletSdk.getArtifacts({ nullifiers: Array(n).fill(0n), commitmentsOut: Array(m).fill(0n) });
      walletSdk.overrideArtifact(v, { ...originals[v], wasm: Buffer.concat([Buffer.from(originals[v].wasm), CUSTOM_SECTION]) });
    }
    let i6;
    try {
      i6 = await K.phase(timings, 'f.vi.tamperedCachedArtifact(prove)', () => fRun('vi.tamperedCachedArtifact', payerSdk.port, { intent: fIntent(AMOUNTS.small + 1n) }));
    } finally {
      for (const [v, a] of Object.entries(originals)) walletSdk.overrideArtifact(v, a);
    }
    const lastLoad = K.SHAPES.map(([n, m]) => PE.artifactLoads.latest(`${String(n).padStart(2, '0')}x${String(m).padStart(2, '0')}`)).filter(Boolean).sort((x, y) => y.seq - x.seq)[0];
    const changedWasmSha256 = lastLoad && K.fileSha256(Buffer.concat([Buffer.from(originals[lastLoad.shape].wasm), CUSTOM_SECTION]));
    rec.check('f.vi.tamperedCachedArtifactRefused(ARTIFACT_MISMATCH)', i6.refused && i6.reason === 'ARTIFACT_MISMATCH' && i6.journalState === 'failed' && i6.nonceUnchanged && lastLoad?.wasmSha256 === changedWasmSha256,
      { ...i6, provider: undefined, attestedWasmSha256: lastLoad?.wasmSha256, changedWasmSha256, pinnedWasmSha256: env.deployment.artifacts[lastLoad?.shape]?.wasmSha256 });
    // After restoring the cache, the same payment proves and verifies again (the refusal came from the tampered bytes).
    const i6ok = await K.phase(timings, 'f.vi.afterCacheRestored(prove)', () => fRun('vi.afterCacheRestored', payerSdk.port, { intent: fIntent(AMOUNTS.small + 2n) }));
    rec.check('f.vi.untamperedCacheAccepted', i6ok.txReturned && i6ok.journalState === 'submitted', { ...i6ok, provider: undefined });
    await K.mine(env, env.deployment.minConfirmations);
    const i6okAb = await i6ok.provider.abandon({ intentDigest: i6ok.digest, userAcknowledged: true });
    rec.check('f.vi.unsentControlAbandoned', i6okAb.status === 'abandoned', i6okAb);
    ev.f = f;

    // ------------------------------------------------------------------ (g) RPC failure mid-flow; relayed without broadcaster
    const g = {};
    // g1: chain reader fails on the rootHistory read AFTER the proof (verifyTransactChainState).
    const rootSel = iface.getFunction('rootHistory').selector;
    const flaky = P.faultyChainReader(reader, (name, args) => name === 'call' && String(args[0]?.data ?? '').startsWith(rootSel));
    const g1Intent = fIntent();
    const g1P = await mk(malicious({ proveTransfer: (req) => legitProof(req) }), { reader: flaky });
    const g1 = await K.refusal(() => auth(g1P, g1Intent, { from: payerEOA.address }));
    const g1Rec = await journal.get(await SP.intentDigest(g1Intent));
    g.rootHistoryRpcFailure = { ...g1, error: undefined, journalState: g1Rec?.state ?? null };
    rec.check('g.rpcFailureAfterProof.failClosed', g1.threw && g1.reason === 'RPC_UNAVAILABLE' && g1Rec?.state === 'failed', g.rootHistoryRpcFailure);
    // g2: RPC failure at quote (proxy code read) -> nothing recorded.
    const g2Intent = fIntent();
    let failCode = false;
    const g2P = await mk(payerSdk.port, { reader: P.faultyChainReader(reader, (name) => failCode && name === 'getCode') });
    const g2Reviewed = await K.prepareFor(g2P, g2Intent);
    failCode = true;
    const g2 = await K.refusal(() => g2P.authorize(g2Intent, { from: payerEOA.address, reviewed: g2Reviewed }));
    rec.check('g.rpcFailureAtQuote.noRecord', g2.threw && g2.reason === 'RPC_UNAVAILABLE' && (await journal.get(await SP.intentDigest(g2Intent))) === undefined, { ...g2, error: undefined });
    // g3: the ENGINE's RPC fails (eth_getLogs through the fault proxy) -> scan fails -> refused, nothing recorded.
    await K.mine(env, 1);
    const g3Intent = fIntent();
    const g3Reviewed = await K.prepareFor(payerProvider, g3Intent);
    await K.mine(env, 1);
    env.faults.setRule(failAllGetLogs());
    const g3 = await K.refusal(() => payerProvider.authorize(g3Intent, { from: payerEOA.address, reviewed: g3Reviewed }));
    env.faults.setRule(null);
    rec.check('g.engineRpcFailure.failClosed', g3.threw && ['WALLET_UNAVAILABLE', 'SYNC_FAILED'].includes(g3.reason) && (await journal.get(await SP.intentDigest(g3Intent))) === undefined, { ...g3, error: undefined, injected: env.faults.stats.injected });
    g.engineRpcFailure = { code: g3.code, reason: g3.reason, injected: { ...env.faults.stats.injected } };
    // g4: relayed request with no broadcaster, and with a broadcaster client that is unavailable.
    let quoteCalls = 0;
    const deadBroadcaster = { quote: async () => { quoteCalls += 1; throw new Error('broadcaster unavailable'); } };
    for (const [id, extra] of [['noBroadcaster', {}], ['unavailableBroadcaster', { broadcaster: deadBroadcaster }]]) {
      const cnt = counted(payerSdk.port);
      const p = await mk(cnt.port, extra);
      const calls0 = JSON.stringify(cnt.calls);
      const intent = K.newIntent({ operation: 'private-transfer', submission: 'relayed-submission', asset: tk.address, amount: AMOUNTS.small, recipient: payee.railgunAddress });
      const nonce = await nonceOf(payerEOA.address);
      const r = await K.refusal(() => auth(p, intent, { from: payerEOA.address, acknowledged: ['broadcaster', 'p2p-network'] }));
      const recd = await journal.get(await SP.intentDigest(intent));
      g[`relayed.${id}`] = { code: r.code, reason: r.reason, portCalls: cnt.calls, journal: recd?.state ?? null };
      rec.check(`g.relayed.${id}.refusedNoFallback`, r.threw && ['CAPABILITY_UNSUPPORTED', 'BROADCASTER_UNAVAILABLE'].includes(r.code ?? r.reason) && recd === undefined
        && (cnt.calls.proveTransfer ?? 0) === 0 && JSON.stringify(cnt.calls) === calls0 && (await nonceOf(payerEOA.address)) === nonce, g[`relayed.${id}`]);
    }
    rec.check('g.relayed.broadcasterNeverCalledOnLocal', quoteCalls === 0, { quoteCalls });
    g.note = 'On 31337 the adapter never offers relayed submission (provider.ts relayOffered = !local && broadcaster), so the BROADCASTER_UNAVAILABLE branch is not reachable in a local E2E.';
    ev.g = g;

    // Evidence: proofs, scans, egress
    ev.proofs = [...payerSdk.stats.proofs, ...payeeSdk.stats.proofs];
    ev.estimates = [...payerSdk.stats.estimates, ...payeeSdk.stats.estimates];
    ev.scans = { payer: payerSdk.stats.scans, payee: payeeSdk.stats.scans };
    ev.verifierCalls = verifier.calls();
    ev.verifierCallsNote = 'includes the factory known-answer test (W6-CRYPTO-09) run by every createRailgunSettlementProvider';
    ev.artifactLoads = PE.artifactLoads.seq();
    ev.chainReaderCalls = reader.counts();
    ev.egress = { poiSentinelRequests: PE.poiSentinelRequests(), engineRpc: 'loopback fault proxy -> anvil only', faultProxy: { forwarded: env.faults.stats.forwarded, injected: env.faults.stats.injected } };
    rec.check('egress.noPoiRequests', ev.egress.poiSentinelRequests.length === 0);
    ev.engineErrorLogs = PE.engineLogs().filter((l) => l.startsWith('ERROR')).slice(-20);
  } catch (err) {
    rec.check('run.noUnexpectedError', false, K.errInfo(err));
    console.error(err);
  } finally {
    await PE.shutdownPortEngine().catch(() => {});
    if (env) await env.close().catch(() => {});
  }
  ev.timings = timings;
  ev.elapsedMs = Math.round(performance.now() - tStart);
  ev.checks = rec.checks;
  ev.defects = rec.defects;
  ev.residuals = rec.residuals ?? [];
  const failed = rec.checks.filter((c) => !c.pass);
  ev.summary = { checks: rec.checks.length, passed: rec.checks.length - failed.length, failed: failed.map((c) => c.id), defectsReproduced: rec.defects.filter((d) => d.reproduced).map((d) => d.id), residuals: ev.residuals.map((r) => r.id) };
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
    runs.push({ label, generatedAt: ev.generatedAt, result: ev.result, checks: ev.summary.checks, passed: ev.summary.passed, commit: ev.base.commit, defectsReproduced: ev.summary.defectsReproduced, elapsedMs: ev.elapsedMs, proofMs: (ev.proofs ?? []).map((p) => p.proofMs) });
    ev.runs = runs.slice(-10);
    writeFileSync(out, JSON.stringify(K.jsonSafe(ev), null, 2) + '\n');
  }
  return ev;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, label: { type: 'string' } } });
  const ev = await runPortE2E({ out: values.out ? resolve(values.out) : undefined, label: values.label ?? 'cli' });
  console.log(JSON.stringify(ev.summary));
  // engine 9.9.1 leaves un-cleared timers (see DEVIATIONS S7): exit explicitly after the evidence is written.
  process.exit(ev.result === 'PASS' ? 0 : 1);
}
