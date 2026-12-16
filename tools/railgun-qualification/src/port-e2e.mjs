#!/usr/bin/env node
// End-to-end qualification of @ghostpay/settlement-railgun (built dist) THROUGH createRailgunSettlementProvider, with
// the real-SDK port (port.mjs), on UNMODIFIED upstream RAILGUN contracts on local anvil 31337. Synthetic assets/keys.
//
//   node --disable-warning=UNDICI-EHPA src/port-e2e.mjs --out evidence/port-e2e.json [--label run1]
//
// Scenarios: (a) deposit, (b) private transfer, (c) withdrawal, (d) duplicate authorization, (e) interrupted
// processing over the same journal, (f) malicious port (recipient swap, proof byte, commitment, target, POI lie),
// (g) RPC failure and relayed request without broadcaster. Nothing touches a public chain.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Interface, Wallet, toBeHex } from 'ethers';
import * as C from './contracts.mjs';
import * as PE from './port-engine.mjs';
import * as P from './port.mjs';
import { failAllGetLogs } from './port-faults.mjs';
import * as K from './port-testkit.mjs';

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

/** Port wrapper counting calls per method (no behaviour change). */
function counted(port) {
  const calls = {};
  const wrapped = {};
  for (const k of Object.keys(port)) {
    wrapped[k] = async (...a) => {
      calls[k] = (calls[k] ?? 0) + 1;
      return port[k](...a);
    };
  }
  return { port: wrapped, calls };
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
    scope: 'Local anvil chain 31337 only. Synthetic assets and keys. Adapter imported from packages/settlement-railgun/dist (built). No public-chain access.',
    environment: { node: process.version, platform: process.platform, arch: process.arch, cpus: cpus().length, cpuModel: cpus()[0]?.model, totalMemBytes: totalmem() },
    journalSeal: 'TEST-ONLY tagged reversible wrapper (port-testkit.mjs testSealer), NOT encryption; real sealing is the integration\'s job',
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
    const payee = await payeeW.create(head0);
    ev.wallets = { payer: `${payer.railgunAddress.slice(0, 12)}...`, payee: `${payee.railgunAddress.slice(0, 12)}...`, creationBlock: head0, note: 'random synthetic mnemonics, never persisted' };
    const reader = P.createJsonRpcChainReader(env.anvil.url);
    const verifier = P.createSnarkjsProofVerifier();
    const sealer = K.testSealer();
    const journal = new SP.InMemoryIntentJournal();
    const pub = (w) => ({ address: w.address, signMessage: (m) => w.signMessage(m) });
    const payerSdk = P.createSdkEnginePort({ wallet: payerW, publicWallet: pub(payerEOA), reader, artifactDir: K.ARTIFACT_DIR, railgunAbi: env.railgunAbi, storage });
    const payeeSdk = P.createSdkEnginePort({ wallet: payeeW, publicWallet: pub(payeeEOA), reader, artifactDir: K.ARTIFACT_DIR, railgunAbi: env.railgunAbi, storage });
    const payerCounted = counted(payerSdk.port);
    const base = { deployment: env.deployment, policy: tk.policy, reader, verifier, journal, seal: sealer.seal, open: sealer.open, approval: tk.approval };
    const mk = (port, extra = {}) => RG.createRailgunSettlementProvider({ ...base, port, ...extra });
    const payerProvider = mk(payerCounted.port);
    const payeeProvider = mk(payeeSdk.port);
    const iface = new Interface(env.railgunAbi);
    const shieldFee = await env.railgun.shieldFee();
    const unshieldFee = await env.railgun.unshieldFee();
    const feeOf = (amount, bps) => (amount * bps) / BPS; // RailgunLogic.getFee(isInclusive=true): base = amount - amount*bps/10000
    const nonceOf = (a) => env.provider.getTransactionCount(a);

    // Disabled by default: without the approval record authorize refuses before any port call.
    const disabled = mk(payerSdk.port, { approval: undefined });
    const dIntent = K.newIntent({ operation: 'deposit', asset: tk.address, amount: AMOUNTS.small, recipient: payer.railgunAddress });
    const dOff = await K.refusal(() => disabled.authorize(dIntent, { from: payerEOA.address }));
    rec.check('setup.disabledWithoutApproval', dOff.threw && dOff.code === 'PROVIDER_DISABLED', dOff);
    rec.check('setup.descriptor.disabledByDefault', payerProvider.descriptor.enabledByDefault === false && payerProvider.descriptor.maturity === 'research', payerProvider.descriptor);
    rec.check('setup.relayedUnsupportedOnLocal', payerProvider.capabilities(31337)['relayed-submission'].status === 'unsupported', payerProvider.capabilities(31337)['relayed-submission']);

    // ------------------------------------------------------------------ (a) deposit
    const a = {};
    const aIntent = K.newIntent({ operation: 'deposit', asset: tk.address, amount: AMOUNTS.shield, recipient: payer.railgunAddress });
    const aAuth = await K.phase(timings, 'a.authorize', () => payerProvider.authorize(aIntent, { from: payerEOA.address }));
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
    const aRec = await K.phase(timings, 'a.reconcile', () => payerProvider.reconcile({ intentDigest: aAuth.intentDigest, txHash: aReceipts[1].hash }));
    rec.check('a.reconcile.confirmed', aRec.status === 'confirmed' && aRec.state === 'confirmed', aRec);
    const aWrongHash = await K.refusal(() => payerProvider.reconcile({ intentDigest: aAuth.intentDigest, txHash: aReceipts[0].hash }));
    rec.check('a.reconcile.terminalStaysConfirmed', !aWrongHash.threw && aWrongHash.value.status === 'confirmed', aWrongHash.value ?? aWrongHash);
    await K.phase(timings, 'a.scan', () => payerSdk.scanToHead());
    const aBal = await payerProvider.readBalance({ chainId: 31337, asset: tk.address });
    rec.check('a.privateBalance=amount-fee', aBal.spendable === AMOUNTS.shield - shieldFeeAmount && aBal.pending === 0n, aBal);
    ev.a = a;

    // ------------------------------------------------------------------ (d) duplicate authorization
    const dNonce = await nonceOf(payerEOA.address);
    const popBefore = payerCounted.calls.populateShield ?? 0;
    const dup = await K.refusal(() => payerProvider.authorize(aIntent, { from: payerEOA.address }));
    rec.check('d.duplicateRefused', dup.threw && dup.code === 'DUPLICATE_AUTHORIZATION', dup);
    rec.check('d.noPortPopulate', (payerCounted.calls.populateShield ?? 0) === popBefore, { before: popBefore, after: payerCounted.calls.populateShield });
    rec.check('d.noSecondTx', (await nonceOf(payerEOA.address)) === dNonce);
    rec.check('d.journalUnchanged', (await journal.get(aAuth.intentDigest)).state === 'confirmed');

    // ------------------------------------------------------------------ (b) private transfer payer -> payee
    const b = {};
    const bIntent = K.newIntent({ operation: 'private-transfer', asset: tk.address, amount: AMOUNTS.transfer, recipient: payee.railgunAddress });
    const progress = [];
    const vBefore = verifier.calls();
    const bAuth = await K.phase(timings, 'b.authorize(sync+prove+verify)', () => payerProvider.authorize(bIntent, { from: payerEOA.address, onProgress: (e) => progress.push(e) }));
    rec.check('b.authorize.oneTx', bAuth.transactions.length === 1 && bAuth.transactions[0].to === env.deployment.proxy);
    rec.check('b.verifierCalledOnce', verifier.calls() - vBefore === 1, { calls: verifier.calls() - vBefore });
    rec.check('b.progress.reported', progress.some((p) => p.phase === 'prove') && progress.some((p) => p.phase === 'sync'), { count: progress.length });
    const bTx = iface.decodeFunctionData('transact', bAuth.transactions[0].data)[0][0];
    const bNull = bTx.nullifiers.map((n) => n.toLowerCase());
    rec.check('b.nullifiersUnspentBeforeSend', (await Promise.all(bNull.map((n) => env.railgun.nullifiers(bTx.boundParams.treeNumber, n)))).every((x) => x === false));
    // Reconcile before sending: no receipt and nothing spent -> pending, still submitted.
    const bPending = await payerProvider.reconcile({ intentDigest: bAuth.intentDigest });
    rec.check('b.reconcileBeforeSend.pending', bPending.status === 'pending' && bPending.state === 'submitted', bPending);
    const bReceipt = await K.phase(timings, 'b.signAndSend', () => K.signAndSend(payerEOA, bAuth.transactions[0]));
    b.gasUsed = bReceipt.gasUsed.toString();
    b.gasLimit = bAuth.transactions[0].gasLimit.toString();
    rec.check('b.receipt.success', bReceipt.status === 1);
    const bNoHash = await payerProvider.reconcile({ intentDigest: bAuth.intentDigest });
    rec.check('b.reconcileNoHash.needsScan', bNoHash.status === 'needs-scan' && bNoHash.state === 'submitted', bNoHash);
    const bRec = await payerProvider.reconcile({ intentDigest: bAuth.intentDigest, txHash: bReceipt.hash });
    rec.check('b.reconcile.confirmed', bRec.status === 'confirmed', bRec);
    await K.phase(timings, 'b.scanPayee', () => payeeSdk.scanToHead());
    await payerSdk.scanToHead();
    const payeeBal = await payeeProvider.readBalance({ chainId: 31337, asset: tk.address });
    const payerBal = await payerProvider.readBalance({ chainId: 31337, asset: tk.address });
    rec.check('b.payeeBalance=amount', payeeBal.spendable === AMOUNTS.transfer, payeeBal);
    rec.check('b.payerChange', payerBal.spendable === AMOUNTS.shield - shieldFeeAmount - AMOUNTS.transfer, payerBal);
    b.proofs = payerSdk.stats.proofs.slice(-1);
    ev.b = b;

    // ------------------------------------------------------------------ (c) withdrawal payee -> public exit address
    const c = {};
    const cIntent = K.newIntent({ operation: 'withdrawal', asset: tk.address, amount: AMOUNTS.unshield, recipient: exitAddress });
    const cAuth = await K.phase(timings, 'c.authorize(sync+prove+verify)', () => payeeProvider.authorize(cIntent, { from: payeeEOA.address }));
    const unshieldFeeAmount = feeOf(AMOUNTS.unshield, unshieldFee);
    rec.check('c.fees.netAmount', cAuth.fees.netAmount === AMOUNTS.unshield - unshieldFeeAmount, { net: cAuth.fees.netAmount });
    const cReceipt = await K.phase(timings, 'c.signAndSend', () => K.signAndSend(payeeEOA, cAuth.transactions[0]));
    c.gasUsed = cReceipt.gasUsed.toString();
    const exitBal = await tk.erc20.balanceOf(exitAddress);
    rec.check('c.recipientGotAmountMinusOnChainFee', exitBal === AMOUNTS.unshield - unshieldFeeAmount, { exitBal, unshieldFeeAmount, unshieldFeeBps: unshieldFee });
    const cRec = await payeeProvider.reconcile({ intentDigest: cAuth.intentDigest, txHash: cReceipt.hash });
    rec.check('c.reconcile.confirmed', cRec.status === 'confirmed', cRec);
    await payeeSdk.scanToHead();
    const payeeAfter = await payeeProvider.readBalance({ chainId: 31337, asset: tk.address });
    rec.check('c.payeeRemaining', payeeAfter.spendable === AMOUNTS.transfer - AMOUNTS.unshield, payeeAfter);
    c.proofs = payeeSdk.stats.proofs.slice(-1);
    ev.c = c;

    // ------------------------------------------------------------------ (e) interrupted processing (crash before reconcile)
    const e = {};
    const eIntent = K.newIntent({ operation: 'deposit', asset: tk.address, amount: AMOUNTS.small, recipient: payer.railgunAddress });
    let crashing = mk(payerSdk.port);
    const eAuth = await crashing.authorize(eIntent, { from: payerEOA.address });
    const eReceipts = [];
    for (const tx of eAuth.transactions) eReceipts.push(await K.signAndSend(payerEOA, tx));
    crashing = null; // "crash": the provider instance and everything in memory except the journal is gone
    const fresh = counted(P.createSdkEnginePort({ wallet: payerW, publicWallet: pub(payerEOA), reader, artifactDir: K.ARTIFACT_DIR, railgunAbi: env.railgunAbi, storage }).port);
    const restarted = mk(fresh.port);
    const guard = new SP.SettlementGuard(journal);
    const open = (await guard.open()).find((x) => x.record.intentDigest === eAuth.intentDigest);
    rec.check('e.afterCrash.openRecordSubmitted', open?.record.state === 'submitted' && open.interruption.mustReconcileBeforeRetry === true, open && { state: open.record.state, interruption: open.interruption });
    const eRetryGate = await K.refusal(() => SP.assertRetryAllowed(open.record));
    rec.check('e.retryRefusedUntilReconciled', eRetryGate.threw && eRetryGate.code === 'RECONCILIATION_REQUIRED', eRetryGate);
    const eDup = await K.refusal(() => restarted.authorize(eIntent, { from: payerEOA.address }));
    rec.check('e.reauthorizeRefused', eDup.threw && eDup.code === 'DUPLICATE_AUTHORIZATION' && (fresh.calls.populateShield ?? 0) === 0, eDup);
    const eRec = await restarted.reconcile({ intentDigest: eAuth.intentDigest, txHash: eReceipts.at(-1).hash });
    rec.check('e.newInstanceReconcilesConfirmed', eRec.status === 'confirmed' && eRec.state === 'confirmed', eRec);
    const eAfter = await K.refusal(() => SP.assertRetryAllowed(open.record.state === 'submitted' ? { ...open.record, state: 'confirmed' } : open.record));
    rec.check('e.confirmedIsTerminal(noRetry)', eAfter.threw && eAfter.code === 'ILLEGAL_TRANSITION', eAfter);
    // Crash after authorize but BEFORE sending: reconcile without a hash stays pending (record remains `submitted`).
    const e2Intent = K.newIntent({ operation: 'deposit', asset: tk.address, amount: AMOUNTS.small, recipient: payer.railgunAddress });
    const e2Auth = await mk(payerSdk.port).authorize(e2Intent, { from: payerEOA.address });
    const e2Rec = await restarted.reconcile({ intentDigest: e2Auth.intentDigest });
    rec.check('e.unsentReconcile.pendingStaysSubmitted', e2Rec.status === 'pending' && e2Rec.state === 'submitted', e2Rec);
    const e2Gate = await K.refusal(async () => SP.assertRetryAllowed(await journal.get(e2Auth.intentDigest)));
    rec.check('e.unsentRetryStillRefused', e2Gate.threw && e2Gate.code === 'RECONCILIATION_REQUIRED', e2Gate);
    e.note = 'An authorized-but-never-sent deposit stays `submitted` (pending) until the intent expires or the integration abandons it; the adapter offers no abandon path for `submitted` (owner decision).';
    ev.e = e;

    // ------------------------------------------------------------------ (f) malicious port wrapping the real port
    const f = { cases: {} };
    const attackerW = PE.createWalletHandle();
    const attacker0zk = await attackerW.deriveAddressOffline();
    const fIntent = () => K.newIntent({ operation: 'private-transfer', asset: tk.address, amount: AMOUNTS.small, recipient: payee.railgunAddress });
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
    const fRun = async (id, port, deployment = env.deployment) => {
      const intent = fIntent();
      const p = RG.createRailgunSettlementProvider({ ...base, deployment, port });
      const nonce = await nonceOf(payerEOA.address);
      const r = await K.refusal(() => p.authorize(intent, { from: payerEOA.address }));
      const digest = await SP.intentDigest(intent);
      const recd = await journal.get(digest);
      const outc = { refused: r.threw, code: r.code ?? null, reason: r.reason ?? null, journalState: recd?.state ?? null, txReturned: !r.threw, nonceUnchanged: (await nonceOf(payerEOA.address)) === nonce };
      f.cases[id] = outc;
      return outc;
    };
    const i1 = await K.phase(timings, 'f.i.recipientSwap(prove)', () => fRun('i.recipientSwap', malicious({ proveTransfer: (req) => payerSdk.port.proveTransfer({ ...req, recipient: attacker0zk }) })));
    rec.check('f.i.recipientSwapRefused', i1.refused && ['RECIPIENT_MISMATCH', 'COMMITMENT_MISMATCH'].includes(i1.reason) && i1.journalState === 'failed' && i1.nonceUnchanged, i1);
    const i2 = await K.phase(timings, 'f.ii.proofByte(prove)', () => fRun('ii.proofByte', malicious({ proveTransfer: async (req) => mutateTx(await legitProof(req), (t) => { t.proof.c.y = BigInt(t.proof.c.y) ^ 1n; }) })));
    rec.check('f.ii.proofByteRefused', i2.refused && i2.reason === 'PROOF_INVALID' && i2.journalState === 'failed' && i2.nonceUnchanged, i2);
    const i3 = await fRun('iii.commitment', malicious({ proveTransfer: async (req) => mutateTx(await legitProof(req), (t) => { t.commitments[0] = toBeHex(BigInt(t.commitments[0]) ^ 1n, 32); }) }));
    rec.check('f.iii.commitmentRefused', i3.refused && ['COMMITMENT_MISMATCH', 'RECIPIENT_MISMATCH', 'CALLDATA_INVALID'].includes(i3.reason) && i3.journalState === 'failed' && i3.nonceUnchanged, i3);
    const otherContract = tk.address;
    const i4 = await fRun('iv.target', malicious({ proveTransfer: async (req) => { const pr = await legitProof(req); return { ...pr, transaction: { ...pr.transaction, to: otherContract } }; } }));
    rec.check('f.iv.targetRefused', i4.refused && i4.reason === 'TARGET_MISMATCH' && i4.journalState === 'failed' && i4.nonceUnchanged, i4);
    // Honest replay of the same real proof is accepted (control: the mutations above are what got refused).
    const ctl = await fRun('control.honestReplay', malicious({ proveTransfer: (req) => legitProof(req) }));
    rec.check('f.control.unmutatedProofAccepted', ctl.txReturned && ctl.journalState === 'submitted', ctl);
    // (v) POI/eligibility lie on a POI-required deployment config.
    const poiRaw = { ...env.deploymentRaw, poiRequired: true };
    const poiValid = await K.refusal(() => RG.validateDeployment(poiRaw));
    rec.check('f.v.validateDeploymentRefusesPoiOn31337', poiValid.threw && poiValid.reason === 'DEPLOYMENT_INVALID', poiValid);
    const poiDeployment = Object.freeze({ ...env.deployment, poiRequired: true }); // test-only construct, bypasses validateDeployment
    const liar = malicious({
      status: async () => ({ ...(await payerSdk.port.status()), poiRequired: true }),
      poiNodeStatus: async () => 'reachable',
      proveTransfer: (req) => legitProof(req),
    });
    const v1 = await fRun('v.poiLie', liar, poiDeployment);
    rec.defect('f.v.poiLieNotDetectable', {
      severity: 'medium',
      expected: 'refused before any transaction is returned (brief f.v)',
      actual: v1.refused ? `refused (${v1.code}/${v1.reason})` : 'accepted: authorize returned a transaction and recorded `submitted`',
      reproduced: !v1.refused,
      detail: {
        ...v1,
        input: 'deployment {...local, poiRequired:true}; port status.poiRequired=true, poiNodeStatus="reachable", balances = real SDK buckets (POI not tracked on Hardhat, all Spendable)',
        why: 'provider.ts checkEligibility trusts the port\'s POI buckets (W3-D11); the contract does not enforce POI, so nothing downstream catches the lie',
      },
    });
    const v2 = await fRun('v.statusPoiMismatch', malicious({ status: async () => ({ ...(await payerSdk.port.status()), poiRequired: true }) }));
    rec.check('f.v.statusPoiMismatchRefused(ENGINE_MISMATCH)', v2.refused && v2.reason === 'ENGINE_MISMATCH' && v2.journalState === null, v2);
    const v3 = await fRun('v.poiNodeUnreachable', malicious({ status: async () => ({ ...(await payerSdk.port.status()), poiRequired: true }), poiNodeStatus: async () => 'unreachable' }), poiDeployment);
    rec.check('f.v.poiNodeUnreachableRefused', v3.refused && v3.code === 'ELIGIBILITY_NOT_MET' && v3.journalState === null, v3);
    const v4 = await fRun('v.poiPendingBuckets', malicious({
      status: async () => ({ ...(await payerSdk.port.status()), poiRequired: true }), poiNodeStatus: async () => 'reachable',
      balances: async (q) => { const r = await payerSdk.port.balances(q); return { ...r, Spendable: 0n, MissingExternalPOI: r.Spendable }; },
    }), poiDeployment);
    rec.check('f.v.poiPendingBucketsRefused', v4.refused && v4.journalState === null, v4);
    ev.f = f;

    // ------------------------------------------------------------------ (g) RPC failure mid-flow; relayed without broadcaster
    const g = {};
    // g1: chain reader fails on the rootHistory read AFTER the proof (verifyTransactChainState).
    const rootSel = iface.getFunction('rootHistory').selector;
    const flaky = P.faultyChainReader(reader, (name, args) => name === 'call' && String(args[0]?.data ?? '').startsWith(rootSel));
    const g1Intent = fIntent();
    const g1P = RG.createRailgunSettlementProvider({ ...base, reader: flaky, port: malicious({ proveTransfer: (req) => legitProof(req) }) });
    const g1 = await K.refusal(() => g1P.authorize(g1Intent, { from: payerEOA.address }));
    const g1Rec = await journal.get(await SP.intentDigest(g1Intent));
    g.rootHistoryRpcFailure = { ...g1, error: undefined, journalState: g1Rec?.state ?? null };
    rec.check('g.rpcFailureAfterProof.failClosed', g1.threw && g1.reason === 'RPC_UNAVAILABLE' && g1Rec?.state === 'failed', g.rootHistoryRpcFailure);
    // g2: RPC failure at quote (proxy code read) -> nothing recorded.
    const g2Intent = fIntent();
    const g2P = RG.createRailgunSettlementProvider({ ...base, reader: P.faultyChainReader(reader, (name) => name === 'getCode') });
    const g2 = await K.refusal(() => g2P.authorize(g2Intent, { from: payerEOA.address }));
    rec.check('g.rpcFailureAtQuote.noRecord', g2.threw && g2.reason === 'RPC_UNAVAILABLE' && (await journal.get(await SP.intentDigest(g2Intent))) === undefined, { ...g2, error: undefined });
    // g3: the ENGINE's RPC fails (eth_getLogs through the fault proxy) -> scan fails -> refused, nothing recorded.
    await K.mine(env, 1);
    env.faults.setRule(failAllGetLogs());
    const g3Intent = fIntent();
    const g3 = await K.refusal(() => payerProvider.authorize(g3Intent, { from: payerEOA.address }));
    env.faults.setRule(null);
    rec.check('g.engineRpcFailure.failClosed', g3.threw && ['WALLET_UNAVAILABLE', 'SYNC_FAILED'].includes(g3.reason) && (await journal.get(await SP.intentDigest(g3Intent))) === undefined, { ...g3, error: undefined, injected: env.faults.stats.injected });
    g.engineRpcFailure = { code: g3.code, reason: g3.reason, injected: { ...env.faults.stats.injected } };
    // g4: relayed request with no broadcaster, and with a broadcaster client that is unavailable.
    let quoteCalls = 0;
    const deadBroadcaster = { quote: async () => { quoteCalls += 1; throw new Error('broadcaster unavailable'); } };
    for (const [id, extra] of [['noBroadcaster', {}], ['unavailableBroadcaster', { broadcaster: deadBroadcaster }]]) {
      const cnt = counted(payerSdk.port);
      const p = RG.createRailgunSettlementProvider({ ...base, port: cnt.port, ...extra });
      const intent = K.newIntent({ operation: 'private-transfer', submission: 'relayed-submission', asset: tk.address, amount: AMOUNTS.small, recipient: payee.railgunAddress });
      const nonce = await nonceOf(payerEOA.address);
      const r = await K.refusal(() => p.authorize(intent, { from: payerEOA.address, acknowledged: ['broadcaster', 'p2p-network'] }));
      const recd = await journal.get(await SP.intentDigest(intent));
      g[`relayed.${id}`] = { code: r.code, reason: r.reason, portCalls: cnt.calls, journal: recd?.state ?? null };
      rec.check(`g.relayed.${id}.refusedNoFallback`, r.threw && ['CAPABILITY_UNSUPPORTED', 'BROADCASTER_UNAVAILABLE'].includes(r.code ?? r.reason) && recd === undefined
        && (cnt.calls.proveTransfer ?? 0) === 0 && (await nonceOf(payerEOA.address)) === nonce, g[`relayed.${id}`]);
    }
    rec.check('g.relayed.broadcasterNeverCalledOnLocal', quoteCalls === 0, { quoteCalls });
    g.note = 'On 31337 the adapter never offers relayed submission (provider.ts relayOffered = !local && broadcaster), so the BROADCASTER_UNAVAILABLE branch is not reachable in a local E2E.';
    ev.g = g;

    // Evidence: proofs, scans, egress
    ev.proofs = [...payerSdk.stats.proofs, ...payeeSdk.stats.proofs];
    ev.estimates = [...payerSdk.stats.estimates, ...payeeSdk.stats.estimates];
    ev.scans = { payer: payerSdk.stats.scans, payee: payeeSdk.stats.scans };
    ev.verifierCalls = verifier.calls();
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
    runs.push({ label, generatedAt: ev.generatedAt, result: ev.result, checks: ev.summary.checks, passed: ev.summary.passed, defectsReproduced: ev.summary.defectsReproduced, elapsedMs: ev.elapsedMs, proofMs: (ev.proofs ?? []).map((p) => p.proofMs) });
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
