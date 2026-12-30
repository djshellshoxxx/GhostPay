#!/usr/bin/env node
// End-to-end qualification of the authentic RAILGUN SDK against UNMODIFIED upstream RAILGUN contracts on local anvil.
//
//   NODE_USE_ENV_PROXY=1 node --disable-warning=UNDICI-EHPA src/e2e.mjs --out evidence/local-e2e.json [--clean-cache]
//     [--label run1] [--sepolia-vkey-check]
//
// Local chain 31337 only. The optional --sepolia-vkey-check makes ONE read-only eth_call (getVerificationKey) to a
// public Sepolia RPC; nothing is ever broadcast to a public chain. Evidence holds no mnemonics, keys or encryption keys.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Contract, JsonRpcProvider, Wallet, getAddress, toBeHex, zeroPadValue } from 'ethers';
import * as snarkjs from 'snarkjs';
import { startAnvil } from './anvil.mjs';
import * as C from './contracts.mjs';
import * as E from './engine.mjs';
import * as A from './artifacts.mjs';
import { repoState } from './repo-state.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const SEPOLIA_PROXY = '0xeCFCf3b4eC647c4Ca6D49108b311b7a7C9543fea'; // shared-models 8.2.3 EthereumSepolia proxyContract
const BPS = 10_000n;
const AMOUNTS = { mint: 10_000_000n, shield: 1_000_000n, transfer: 250_000n, unshield: 100_000n, extraShield: 10_000n };

const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const pkgVersion = (name) => JSON.parse(readFileSync(join(ROOT, 'node_modules', name, 'package.json'), 'utf8')).version;
const jsonSafe = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));

/** ABI-driven conversion of a decoded ethers value into plain arrays/objects (tuples -> objects by component name). */
function plainParam(param, value) {
  if (param.baseType === 'array') return Array.from(value, (v) => plainParam(param.arrayChildren, v));
  if (param.baseType === 'tuple') return Object.fromEntries(param.components.map((c, i) => [c.name, plainParam(c, value[i])]));
  return value;
}
const decodeTransact = (iface, data) => {
  const fn = iface.getFunction('transact');
  return plainParam(fn.inputs[0], iface.decodeFunctionData(fn, data)[0]);
};

const reasonOf = (e) => String(e?.reason ?? e?.revert?.args?.[0] ?? e?.error?.message ?? e?.info?.error?.message ?? e?.shortMessage ?? e?.message ?? e).slice(0, 300);

class Recorder {
  constructor() {
    this.checks = [];
  }
  check(id, pass, detail = undefined) {
    this.checks.push(jsonSafe({ id, pass: Boolean(pass), detail }));
    if (!pass) console.error(`CHECK FAILED ${id}: ${JSON.stringify(jsonSafe(detail))}`);
    return Boolean(pass);
  }
}

function startRssSampler() {
  let peak = process.memoryUsage().rss;
  const t = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 100);
  t.unref();
  return () => {
    clearInterval(t);
    return Math.max(peak, process.memoryUsage().rss);
  };
}

const phase = async (timings, name, fn) => {
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  const out = await fn();
  const cpu = process.cpuUsage(cpu0);
  timings[name] = { ms: Math.round(performance.now() - t0), cpuMs: Math.round((cpu.user + cpu.system) / 1000) };
  return out;
};

/** snarkjs-format proof + public signals from one decoded RAILGUN Transaction (inverse of the SDK's formatProof). */
async function snarkjsInputs(railgun, tx) {
  const p = tx.proof;
  const proof = {
    pi_a: [p.a.x.toString(), p.a.y.toString(), '1'],
    pi_b: [[p.b.x[1].toString(), p.b.x[0].toString()], [p.b.y[1].toString(), p.b.y[0].toString()], ['1', '0']],
    pi_c: [p.c.x.toString(), p.c.y.toString(), '1'],
    protocol: 'groth16',
    curve: 'bn128',
  };
  const boundParamsHash = await railgun.hashBoundParams(tx.boundParams);
  const publicSignals = [BigInt(tx.merkleRoot), boundParamsHash, ...tx.nullifiers.map(BigInt), ...tx.commitments.map(BigInt)].map(String);
  return { proof, publicSignals };
}

export async function runE2E({ out, label = 'run', cleanCache = false, sepoliaVkeyCheck = false, debug = false } = {}) {
  const peakRss = startRssSampler();
  const cpuStart = process.cpuUsage();
  const tStart = performance.now();
  const rec = new Recorder();
  const timings = {};
  const cacheDir = join(ROOT, '.cache');
  const artifactDir = join(cacheDir, 'artifacts');
  if (cleanCache) {
    rmSync(artifactDir, { recursive: true, force: true });
    rmSync(join(cacheDir, 'rg-build'), { recursive: true, force: true });
  }
  const artifactCacheBefore = (await A.inventory(artifactDir)).length;
  const evidence = {
    schema: 1,
    kind: 'railgun-sdk-local-e2e',
    label,
    generatedAt: new Date().toISOString(),
    base: repoState(),
    scope: 'Local anvil chain 31337 only. Synthetic assets and keys. No public-chain writes.',
    environment: {
      node: process.version, platform: process.platform, arch: process.arch, cpus: cpus().length, cpuModel: cpus()[0]?.model,
      totalMemBytes: totalmem(), axiosTransportAdapted: E.AXIOS_TRANSPORT_ADAPTED,
    },
    packages: Object.fromEntries(['@railgun-community/wallet', '@railgun-community/engine', '@railgun-community/shared-models',
      '@railgun-community/circomlibjs', '@railgun-community/poseidon-hash-wasm', '@railgun-community/curve25519-scalarmult-wasm',
      'snarkjs', 'ethers', 'circomlibjs', 'memdown', 'axios'].map((n) => [n, pkgVersion(n)])),
    harnessLockfileSha256: sha256File(join(ROOT, 'package-lock.json')),
    artifactCache: { cleanAtStart: cleanCache, filesAtStart: artifactCacheBefore },
  };
  let anvil;
  const providers = [];
  try {
    evidence.upstream = C.upstreamSourceProvenance();
    const build = await phase(timings, 'forgeBuild', () => C.buildUpstreamContracts(cacheDir));
    evidence.build = { compiler: build.compiler, optimizerRuns: C.UPSTREAM_OPTIMIZER_RUNS, forge: execFileSync(C.FORGE_BIN, ['--version'], { encoding: 'utf8' }).split('\n')[0] };
    anvil = await startAnvil();
    evidence.environment.anvil = anvil.version;
    const provider = new JsonRpcProvider(anvil.url, 31337, { staticNetwork: true, cacheTimeout: -1 });
    providers.push(provider);
    const treasury = Wallet.createRandom().address;
    const dep = await phase(timings, 'deploy', () => C.deployUpstream({ provider, build, expectedProxy: '0x610178dA211FEF7D417bC0e6FeD39F05609AD788', treasury }));
    evidence.deployment = dep;
    rec.check('poseidon.t3.knownAnswer', dep.poseidonKnownAnswer.t3_1_2 === '0x115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189a', dep.poseidonKnownAnswer);
    rec.check('contract.size.eip170', dep.implementationRuntimeBytes <= 24576, dep.implementationRuntimeBytes);
    rec.check('fees.upstreamValues', dep.fees.shieldBps === '25' && dep.fees.unshieldBps === '25', dep.fees);

    // Synthetic EOAs (random keys, in memory only)
    const payerEOA = await C.fundedRandomWallet(provider);
    const submitter = await C.fundedRandomWallet(provider);
    const thirdParty = await C.fundedRandomWallet(provider);
    const exitAddress = Wallet.createRandom().address;
    const attackerAddress = Wallet.createRandom().address;
    const token = await C.deployTestToken({ provider, mints: [[payerEOA.address, AMOUNTS.mint]] });
    evidence.token = { address: token.address, symbol: token.symbol, decimals: token.decimals, note: 'Fixture TestToken (OZ 4.9.6 ERC20). Amounts are base units; a 6-decimal stablecoin would read 1,000,000 as 1.00.' };
    const erc20 = new Contract(token.address, token.abi, provider);
    const railgun = new Contract(dep.proxy, build.out.RailgunSmartWallet.abi, provider);
    const iface = C.railgunInterface(build);
    const shieldFee = await railgun.shieldFee();
    const unshieldFee = await railgun.unshieldFee();
    const feeOf = (amount, bps) => amount - (amount - (amount * bps) / BPS); // RailgunLogic.getFee(isInclusive=true)

    // Engine
    const eng = await phase(timings, 'engineInit', () => E.startLocalEngine({ rpcUrl: anvil.url, artifactDir, expectedProxy: dep.proxy, debug }));
    evidence.engine = { ...eng, poiRequiredOnHardhat: false, poiNodes: 'loopback sentinel only (see engine.mjs startPoiSentinel)' };
    rec.check('engine.feesFromChain', eng.fees.shieldFeeV2 === shieldFee.toString() && eng.fees.unshieldFeeV2 === unshieldFee.toString(), eng.fees);

    // Circuit artifacts through the wallet's own downloader, independent integrity checks, then the owner sets the
    // verification key on-chain (upstream Verifier.setVerificationKey) before any estimate/proof for that shape.
    evidence.artifacts = { shapes: {} };
    evidence.verificationKeys = [];
    const vkeys = {};
    const ensureShape = async (n, m) => {
      const shape = A.shapeString(n, m);
      if (vkeys[shape]) return vkeys[shape];
      const fetched = await phase(timings, `artifactFetch${shape}`, () => A.fetchShapeArtifacts(n, m));
      const integrity = await A.verifyShapeArtifacts(artifactDir, shape);
      const { vkeyObject, ...integrityPublic } = integrity;
      evidence.artifacts.shapes[shape] = { ...integrityPublic, fetchMs: fetched.ms };
      rec.check(`artifact.${shape}.zkey.sha256`, integrity.zkey.ok, integrity.zkey);
      rec.check(`artifact.${shape}.wasm.sha256`, integrity.wasm.ok, integrity.wasm);
      rec.check(`artifact.${shape}.vkey.derivedFromZkey`, integrity.vkey.matchesKeyExportedFromZkey, integrity.vkey);
      if (!(integrity.zkey.ok && integrity.wasm.ok && integrity.vkey.matchesKeyExportedFromZkey)) throw new Error(`artifact integrity failed for ${shape}`);
      if (vkeyObject?.protocol !== 'groth16' || vkeyObject?.curve !== 'bn128' || vkeyObject?.nPublic !== 2 + n + m) throw new Error(`unexpected vkey for ${shape}`);
      const ipfsHash = C.upstreamArtifactsIPFSHash(n, m);
      const vk = await C.ensureVerificationKey({ provider, proxy: dep.proxy, abi: build.out.RailgunSmartWallet.abi, nullifiers: n, commitments: m, vkey: vkeyObject, artifactsIPFSHash: ipfsHash });
      evidence.verificationKeys.push({ ...vk, artifactsIPFSHash: ipfsHash });
      rec.check(`vkey.${shape}.setOnChainMatches`, vk.matches, vk);
      vkeys[shape] = vkeyObject;
      return vkeyObject;
    };
    const vkey01x02 = await ensureShape(1, 2);
    if (sepoliaVkeyCheck) {
      const sp = new JsonRpcProvider(SEPOLIA_RPC, 11155111, { staticNetwork: true });
      providers.push(sp);
      try {
        const onchain = await new Contract(SEPOLIA_PROXY, build.out.RailgunSmartWallet.abi, sp).getVerificationKey(1, 2);
        const same = C.sameSolidityVKey(onchain, C.formatVKey(vkey01x02, ''));
        evidence.sepoliaVkeyCrossCheck = { rpc: SEPOLIA_RPC, proxy: SEPOLIA_PROXY, method: 'eth_call getVerificationKey(1,2) (read-only)', blockNumber: await sp.getBlockNumber(), onchainArtifactsIPFSHash: onchain.artifactsIPFSHash, equalsSdkVkey: same };
        rec.check('vkey.01x02.equalsSepoliaOnchain', same, evidence.sepoliaVkeyCrossCheck);
      } catch (err) {
        evidence.sepoliaVkeyCrossCheck = { error: reasonOf(err), status: 'not verified' };
      }
    }

    // Wallets
    const w = await E.createWallets(['payer', 'payee']);
    const ids = [w.payer.id, w.payee.id];
    evidence.wallets = { payer: `${w.payer.railgunAddress.slice(0, 10)}...`, payee: `${w.payee.railgunAddress.slice(0, 10)}...`, note: 'random synthetic mnemonics, never persisted' };
    const scans = [];
    const doScan = async (tag) => {
      const ms = await E.scan(ids);
      scans.push({ tag, ms });
      return ms;
    };

    // 1. Shield
    const treasuryBefore = await erc20.balanceOf(treasury);
    const sh = await phase(timings, 'shield', () => E.shield({ signer: payerEOA, token: token.address, amount: AMOUNTS.shield, railgunAddress: w.payer.railgunAddress }));
    const shieldFeeAmount = feeOf(AMOUNTS.shield, shieldFee);
    const shieldBase = AMOUNTS.shield - shieldFeeAmount;
    rec.check('shield.receipt', sh.receipt.status === 1, { gasUsed: sh.receipt.gasUsed });
    rec.check('shield.treasuryFee', (await erc20.balanceOf(treasury)) - treasuryBefore === shieldFeeAmount, { fee: shieldFeeAmount });
    await doScan('afterShield');
    const payerAfterShield = await E.balanceOf(w.payer.id, token.address, { expect: shieldBase });
    rec.check('shield.privateBalanceEqualsValueMinusFee', payerAfterShield === shieldBase, { payerAfterShield, shieldBase, shieldFeeBps: shieldFee });

    // 2. Transfer payer -> payee with change: real proof, then adversarial mutations before the real submission.
    const pt = await phase(timings, 'transferProve', () => E.proveTransfer({ walletID: w.payer.id, token: token.address, amount: AMOUNTS.transfer, recipientRailgunAddress: w.payee.railgunAddress }));
    const tTx = decodeTransact(iface, pt.transaction.data);
    const shapeT = `${String(tTx[0].nullifiers.length).padStart(2, '0')}x${String(tTx[0].commitments.length).padStart(2, '0')}`;
    evidence.proofs = [{ kind: 'transfer', shape: shapeT, proofMs: pt.proofMs, proofCpuMs: pt.proofCpuMs, gasEstimateMs: pt.estimateMs, gasEstimate: pt.gasEstimate }];
    rec.check('transfer.populated.target', getAddress(pt.transaction.to) === getAddress(dep.proxy), pt.transaction.to);
    rec.check('transfer.boundParams', tTx.length === 1 && BigInt(tTx[0].boundParams.chainID) === 31337n && tTx[0].boundParams.adaptContract === '0x0000000000000000000000000000000000000000' && BigInt(tTx[0].boundParams.unshield) === 0n && BigInt(tTx[0].boundParams.minGasPrice) === 0n, tTx[0].boundParams);
    rec.check('transfer.ciphertextPerCommitment', tTx[0].boundParams.commitmentCiphertext.length === tTx[0].commitments.length, tTx[0].commitments.length);

    // (c) off-chain snarkjs verification with the matching vkey
    const sj = await snarkjsInputs(railgun, tTx[0]);
    const vOk = await snarkjs.groth16.verify(vkey01x02, sj.publicSignals, sj.proof);
    const badProof = { ...sj.proof, pi_a: ['1', '2', '1'] };
    const vBadProof = await snarkjs.groth16.verify(vkey01x02, sj.publicSignals, badProof);
    const badSignals = [...sj.publicSignals];
    badSignals[badSignals.length - 1] = (BigInt(badSignals[badSignals.length - 1]) + 1n).toString();
    const vBadSignal = await snarkjs.groth16.verify(vkey01x02, badSignals, sj.proof);
    evidence.snarkjsVerify = { realProof: vOk, mutatedProofA: vBadProof, mutatedPublicSignal: vBadSignal, publicSignalCount: sj.publicSignals.length };
    rec.check('snarkjs.verify.real', vOk === true);
    rec.check('snarkjs.verify.mutatedProof', vBadProof === false);
    rec.check('snarkjs.verify.mutatedSignal', vBadSignal === false);

    const tree = BigInt(tTx[0].boundParams.treeNumber);
    const snapshot = async (txs) => ({
      root: await railgun.merkleRoot(),
      nextLeafIndex: (await railgun.nextLeafIndex()).toString(),
      pool: (await erc20.balanceOf(dep.proxy)).toString(),
      spent: await Promise.all(txs[0].nullifiers.map((n) => railgun.nullifiers(tree, n))),
    });
    const sameSnap = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const negatives = [];
    const attempt = async (id, txs, { to = dep.proxy, expect, from = submitter } = {}) => {
      const data = iface.encodeFunctionData('transact', [txs]);
      const before = await snapshot(txs);
      let callOk = false;
      let reason = null;
      try {
        await provider.call({ to, from: from.address, data });
        callOk = true;
      } catch (err) {
        reason = reasonOf(err);
      }
      let onChain;
      const sent = await from.sendTransaction({ to, data, gasLimit: 3_000_000n });
      try {
        const r = await sent.wait();
        onChain = { status: r.status, hash: r.hash, gasUsed: r.gasUsed.toString() };
      } catch (err) {
        onChain = { status: err?.receipt?.status ?? 0, hash: sent.hash, gasUsed: err?.receipt?.gasUsed?.toString() };
      }
      const after = await snapshot(txs);
      const res = { id, rejectedByEthCall: !callOk, revertReason: reason, minedStatus: onChain.status, gasUsed: onChain.gasUsed, stateUnchanged: sameSnap(before, after) };
      res.pass = !callOk && onChain.status === 0 && res.stateUnchanged && (expect === undefined || (reason ?? '').includes(expect));
      negatives.push(res);
      rec.check(`negative.${id}`, res.pass, res);
      return res;
    };
    const clone = () => structuredClone(tTx);
    // Raw signed transaction the node must refuse before execution (no receipt). State snapshot taken around it.
    const nodeReject = async (id, raw, signerAddress) => {
      const before = { ...(await snapshot(tTx)), nonce: await provider.getTransactionCount(signerAddress) };
      let rejected = false;
      let msg = null;
      try {
        await provider.broadcastTransaction(raw);
      } catch (err) {
        rejected = true;
        msg = reasonOf(err);
      }
      const after = { ...(await snapshot(tTx)), nonce: await provider.getTransactionCount(signerAddress) };
      const res = { id, rejectedByNode: rejected, error: msg, stateUnchanged: sameSnap(before, after) };
      res.pass = rejected && res.stateUnchanged;
      negatives.push(res);
      rec.check(`negative.${id}`, res.pass, res);
      return res;
    };
    const field = C.SNARK_SCALAR_FIELD;
    // (a) proof bytes / public inputs
    // W6-CRYPTO-07: the flipped x is not on BN254 G1, so the verifier's point negation reverts before the pairing check.
    { const t = clone(); t[0].proof.a.x = BigInt(t[0].proof.a.x) ^ (0xffn << 64n); await attempt('a1.proofA.byteFlip', t, { expect: 'Snark: Invalid negation' }); }
    { const t = clone(); t[0].proof.a = { x: 1n, y: 2n }; await attempt('a2.proofA.validPointWrongProof', t, { expect: 'Invalid Snark Proof' }); }
    { const t = clone(); t[0].commitments[0] = toBeHex(BigInt(t[0].commitments[0]) ^ 1n, 32); await attempt('a3.publicInput.commitment', t, { expect: 'Invalid Snark Proof' }); }
    { const t = clone(); t[0].nullifiers[0] = toBeHex(BigInt(t[0].nullifiers[0]) ^ 1n, 32); await attempt('a4.publicInput.nullifier', t, { expect: 'Invalid Snark Proof' }); }
    { const t = clone(); const c0 = t[0].boundParams.commitmentCiphertext[0]; c0.ciphertext[1] = toBeHex(BigInt(c0.ciphertext[1]) ^ 1n, 32); await attempt('a5.boundParams.ciphertextTamper', t, { expect: 'Invalid Snark Proof' }); }
    { const t = clone(); t[0].commitments[0] = toBeHex(BigInt(t[0].commitments[0]) + field, 32); await attempt('a6.publicInput.nonCanonical(+p)', t, { expect: 'SNARK_SCALAR_FIELD' }); }
    // (d) wrong chain / wrong contract
    { const t = clone(); t[0].boundParams.chainID = 1n; await attempt('d1.boundParams.chainID=1', t, { expect: 'ChainID mismatch' }); }
    const second = await C.deployBareInstance({ provider, build, poseidonT3: dep.poseidonT3, poseidonT4: dep.poseidonT4, owner: await C.fundedRandomWallet(provider), vkey: vkey01x02, nullifiers: 1, commitments: 2 });
    // W6-CRYPTO-07: this shows STATE SEPARATION, NOT PROOF BINDING. The second instance has its own (empty) Merkle tree,
    // so the root check refuses before any proof check. Binding of a proof to one contract is not shown here.
    await attempt('d2.otherRailgunInstance(stateSeparation-notProofBinding)', clone(), { to: second, expect: 'Invalid Merkle Root' });
    {
      const wrongChain = { to: dep.proxy, data: pt.transaction.data, gasLimit: 3_000_000n, chainId: 1n, nonce: await provider.getTransactionCount(submitter.address), type: 2, maxFeePerGas: pt.transaction.maxFeePerGas, maxPriorityFeePerGas: pt.transaction.maxPriorityFeePerGas };
      await nodeReject('d3.eip155.wrongChainIdSignature', await submitter.signTransaction(wrongChain), submitter.address);
    }
    // (e) unknown merkle root
    { const t = clone(); t[0].merkleRoot = toBeHex(12345678901234567890n, 32); await attempt('e1.unknownMerkleRoot', t, { expect: 'Invalid Merkle Root' }); }
    // Observation: verifier gas-estimation bypass for tx.origin == 0x...dEaD (Globals.sol VERIFICATION_BYPASS)
    {
      const t = clone();
      t[0].proof.a = { x: 1n, y: 2n };
      let bypassOk = false;
      try {
        await provider.call({ to: dep.proxy, from: '0x000000000000000000000000000000000000dEaD', data: iface.encodeFunctionData('transact', [t]) });
        bypassOk = true;
      } catch {
        bypassOk = false;
      }
      evidence.verificationBypassObservation = { ethCallFrom0xdEaDWithInvalidProofSucceeds: bypassOk, note: 'By design (Verifier.sol): eth_call/estimateGas only; no transaction can be signed by 0x...dEaD.' };
    }

    // Real submission (self-signed, no broadcaster)
    const { receipt: tSent, raw: tRaw } = await phase(timings, 'transferSubmit', () => E.signAndSend(submitter, pt.transaction));
    rec.check('transfer.onchainVerified', tSent.status === 1, { hash: tSent.hash, gasUsed: tSent.gasUsed });
    evidence.proofs[0].gasUsed = tSent.gasUsed.toString();
    const spentAfter = await Promise.all(tTx[0].nullifiers.map((n) => railgun.nullifiers(tree, n)));
    rec.check('transfer.nullifiersSpent', spentAfter.every(Boolean));
    // (b) replays
    await nodeReject('b1.replaySameSignedTx', tRaw, submitter.address);
    {
      // Same proved calldata in a fresh transaction: nullifiers are already spent. Snapshot spent flags are true before and after.
      await attempt('b2.replaySameProofNewTx', clone(), { expect: 'Note already spent' });
      await attempt('b3.replaySameProofOtherSender', clone(), { from: thirdParty, expect: 'Note already spent' });
    }
    await doScan('afterTransfer');
    const payerChange = shieldBase - AMOUNTS.transfer;
    const payerAfterT = await E.balanceOf(w.payer.id, token.address, { expect: payerChange });
    const payeeAfterT = await E.balanceOf(w.payee.id, token.address, { expect: AMOUNTS.transfer });
    rec.check('transfer.payeeBalance', payeeAfterT === AMOUNTS.transfer, { payeeAfterT });
    rec.check('transfer.payerChange', payerAfterT === payerChange, { payerAfterT, payerChange });
    rec.check('transfer.noValueCreated', payerAfterT + payeeAfterT === shieldBase && (await erc20.balanceOf(dep.proxy)) === shieldBase, { sum: payerAfterT + payeeAfterT, pool: await erc20.balanceOf(dep.proxy) });

    // 3. Unshield part of the payee note to a fresh EOA
    const pu = await phase(timings, 'unshieldProve', () => E.proveUnshield({ walletID: w.payee.id, token: token.address, amount: AMOUNTS.unshield, toAddress: exitAddress }));
    const uTx = decodeTransact(iface, pu.transaction.data);
    const shapeU = `${String(uTx[0].nullifiers.length).padStart(2, '0')}x${String(uTx[0].commitments.length).padStart(2, '0')}`;
    evidence.proofs.push({ kind: 'unshield', shape: shapeU, proofMs: pu.proofMs, proofCpuMs: pu.proofCpuMs, gasEstimateMs: pu.estimateMs, gasEstimate: pu.gasEstimate });
    rec.check('unshield.preimage', getAddress(toBeHex(BigInt(uTx[0].unshieldPreimage.npk), 20)) === getAddress(exitAddress) && BigInt(uTx[0].unshieldPreimage.value) === AMOUNTS.unshield, uTx[0].unshieldPreimage);
    const uClone = () => structuredClone(uTx);
    { const t = uClone(); t[0].unshieldPreimage.npk = zeroPadValue(attackerAddress, 32); await attempt('u1.recipientSubstitution', t, { expect: 'Invalid Withdraw Note' }); }
    {
      const t = uClone();
      t[0].unshieldPreimage.npk = zeroPadValue(attackerAddress, 32);
      t[0].commitments[t[0].commitments.length - 1] = await railgun.hashCommitment(t[0].unshieldPreimage);
      await attempt('u2.recipientSubstitutionWithRecomputedCommitment', t, { expect: 'Invalid Snark Proof' });
    }
    { const t = uClone(); t[0].unshieldPreimage.value = BigInt(t[0].unshieldPreimage.value) + 1n; await attempt('u3.unshieldValueInflation', t, { expect: 'Invalid Withdraw Note' }); }
    // Stale-but-historical root: change the tree with another shield, then submit the unshield proved against the older root.
    const rootAtProof = uTx[0].merkleRoot;
    await E.shield({ signer: payerEOA, token: token.address, amount: AMOUNTS.extraShield, railgunAddress: w.payer.railgunAddress });
    const rootNow = await railgun.merkleRoot();
    const rootStillKnown = await railgun.rootHistory(tree, rootAtProof);
    const treasuryBeforeU = await erc20.balanceOf(treasury);
    const uSent = await phase(timings, 'unshieldSubmit', () => E.submit(thirdParty, pu.transaction)); // submitted by an unrelated EOA
    evidence.staleRoot = { rootAtProof, rootAtSubmit: rootNow, rootChanged: rootNow !== rootAtProof, olderRootStillInRootHistory: rootStillKnown, unshieldAcceptedAgainstOlderRoot: uSent.status === 1, note: 'By design: rootHistory never evicts roots of a tree; nullifiers prevent double spends.' };
    rec.check('unshield.onchainVerified', uSent.status === 1, { hash: uSent.hash, gasUsed: uSent.gasUsed });
    evidence.proofs[1].gasUsed = uSent.gasUsed.toString();
    const uFee = feeOf(AMOUNTS.unshield, unshieldFee);
    const exitBal = await erc20.balanceOf(exitAddress);
    rec.check('unshield.erc20Received', exitBal === AMOUNTS.unshield - uFee, { exitBal, expected: AMOUNTS.unshield - uFee });
    rec.check('unshield.treasuryFee', (await erc20.balanceOf(treasury)) - treasuryBeforeU === uFee, { uFee });
    rec.check('unshield.submitterIndependent', uSent.from === undefined || getAddress(uSent.from) === getAddress(thirdParty.address));
    await doScan('afterUnshield');
    const extraBase = AMOUNTS.extraShield - feeOf(AMOUNTS.extraShield, shieldFee);
    const payerFinalA = await E.balanceOf(w.payer.id, token.address, { expect: payerChange + extraBase });
    const payeeFinalA = await E.balanceOf(w.payee.id, token.address, { expect: AMOUNTS.transfer - AMOUNTS.unshield });
    rec.check('unshield.payeeChange', payeeFinalA === AMOUNTS.transfer - AMOUNTS.unshield, { payeeFinalA });
    rec.check('unshield.payerUnchanged', payerFinalA === payerChange + extraBase, { payerFinalA });

    // 4. Multi-input transfer: spends both payer notes (change + second shield) -> 2-nullifier circuit.
    const multiAmount = payerChange + 2_525n; // > largest single payer note, < payer total
    let payerFinal = payerFinalA;
    let payeeFinal = payeeFinalA;
    try {
      await ensureShape(2, 2);
      const pm = await phase(timings, 'multiInputTransferProve', () => E.proveTransfer({ walletID: w.payer.id, token: token.address, amount: multiAmount, recipientRailgunAddress: w.payee.railgunAddress }));
      const mTx = decodeTransact(iface, pm.transaction.data);
      const shapeM = mTx.map((t) => A.shapeString(t.nullifiers.length, t.commitments.length)).join('+');
      evidence.proofs.push({ kind: 'transfer-multi-input', shape: shapeM, proofMs: pm.proofMs, proofCpuMs: pm.proofCpuMs, gasEstimateMs: pm.estimateMs, gasEstimate: pm.gasEstimate });
      const mSent = await phase(timings, 'multiInputTransferSubmit', () => E.submit(submitter, pm.transaction));
      evidence.proofs[evidence.proofs.length - 1].gasUsed = mSent.gasUsed.toString();
      rec.check('multiInput.onchainVerified', mSent.status === 1, { shape: shapeM, gasUsed: mSent.gasUsed });
      await doScan('afterMultiInput');
      payerFinal = await E.balanceOf(w.payer.id, token.address, { expect: payerFinalA - multiAmount });
      payeeFinal = await E.balanceOf(w.payee.id, token.address, { expect: payeeFinalA + multiAmount });
      rec.check('multiInput.balances', payerFinal === payerFinalA - multiAmount && payeeFinal === payeeFinalA + multiAmount, { payerFinal, payeeFinal, multiAmount });
    } catch (err) {
      rec.check('multiInput.completed', false, { error: reasonOf(err) });
    }

    // Conservation: everything that entered is in private notes, at the exit EOA or at the treasury.
    const pool = await erc20.balanceOf(dep.proxy);
    const treasuryFinal = await erc20.balanceOf(treasury);
    const totalIn = AMOUNTS.shield + AMOUNTS.extraShield;
    evidence.conservation = { totalShielded: totalIn, privatePayer: payerFinal, privatePayee: payeeFinal, poolErc20: pool, exitErc20: exitBal, treasuryErc20: treasuryFinal };
    rec.check('conservation.privateEqualsPool', payerFinal + payeeFinal === pool, evidence.conservation);
    rec.check('conservation.noValueCreated', pool + exitBal + treasuryFinal === totalIn, evidence.conservation);

    evidence.negatives = negatives;
    evidence.scans = scans;
    evidence.egress = {
      artifactDownloads: E.downloads(),
      artifactBytesDownloaded: E.downloads().reduce((s, d) => s + d.bytes, 0),
      poiSentinelRequests: E.poiSentinelRequests(),
      note: 'Only the wallet artifact downloader (axios) is instrumented. RPC traffic is loopback anvil.',
    };
    rec.check('egress.noPoiTraffic', E.poiSentinelRequests().length === 0, E.poiSentinelRequests());
    rec.check('egress.artifactsOnlyFromWalletGateway', E.downloads().every((d) => d.url.startsWith('https://ipfs-lb.com/ipfs/QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU/')), E.downloads().map((d) => d.url));
    evidence.artifactInventory = await A.inventory(artifactDir);
    evidence.engineErrorLogs = E.engineLogs().filter((l) => l.startsWith('ERROR')).map((l) => l.slice(0, 300));
  } catch (err) {
    rec.check('flow.completed', false, { error: reasonOf(err), stack: String(err?.stack ?? '').split('\n').slice(0, 6) });
    evidence.engineLogTail = E.engineLogs().slice(-20).map((l) => l.slice(0, 300));
  } finally {
    await E.shutdown();
    for (const p of providers) p.destroy();
    if (anvil) await anvil.stop();
  }
  // What is still alive after the harness released everything it owns. Upstream engine 9.9.1 promiseTimeout()/delay()
  // timers (60 s in loadNetwork, 10 s + 5 s delayed TXID sync) are never cleared, so a Node process would linger up to
  // ~60 s after stopRailgunEngine(); the CLI therefore exits explicitly once evidence is written.
  const active = {};
  for (const r of process.getActiveResourcesInfo()) active[r] = (active[r] ?? 0) + 1;
  evidence.shutdown = { anvilExited: anvil ? anvil.exited() : null, activeResourcesAfterShutdown: active };
  const cpu = process.cpuUsage(cpuStart);
  evidence.metrics = {
    totalMs: Math.round(performance.now() - tStart),
    totalCpuMs: Math.round((cpu.user + cpu.system) / 1000),
    peakRssBytesSampled: peakRss(),
    maxRssKiBResourceUsage: process.resourceUsage().maxRSS,
    phases: timings,
    engineInitMs: (evidence.engine?.timings?.engineStartMs ?? 0) + (evidence.engine?.timings?.loadProviderMs ?? 0),
  };
  evidence.checks = rec.checks;
  evidence.summary = { checks: rec.checks.length, passed: rec.checks.filter((c) => c.pass).length, failed: rec.checks.filter((c) => !c.pass).map((c) => c.id) };
  evidence.result = evidence.summary.failed.length === 0 && rec.checks.length > 0 ? 'PASS' : 'FAIL';
  const safe = jsonSafe(evidence);
  if (out) {
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(resolve(out), `${JSON.stringify(safe, null, 2)}\n`);
  }
  return safe;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, label: { type: 'string' }, 'clean-cache': { type: 'boolean' }, 'sepolia-vkey-check': { type: 'boolean' }, debug: { type: 'boolean' } } });
  const ev = await runE2E({ out: values.out, label: values.label, cleanCache: values['clean-cache'], sepoliaVkeyCheck: values['sepolia-vkey-check'], debug: values.debug });
  console.log(JSON.stringify({ result: ev.result, summary: ev.summary, metrics: ev.metrics, proofs: ev.proofs, scans: ev.scans, artifactBytesDownloaded: ev.egress?.artifactBytesDownloaded }, null, 2));
  // Explicit exit: see evidence.shutdown (un-cleared upstream engine timers would otherwise hold the process ~60 s).
  process.exit(ev.result === 'PASS' ? 0 : 1);
}
