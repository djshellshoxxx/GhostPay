#!/usr/bin/env node
// Captures REAL RAILGUN SDK outputs (populated shield/transact calldata, Groth16 proofs, verification key, decrypted
// output-note preimages, receipts) from the W1 qualification harness running against UNMODIFIED upstream RAILGUN
// contracts on a LOCAL anvil chain (31337). Output is synthetic test data only: random throwaway mnemonics and EOA keys
// live in memory and are never written; the fixture holds public chain data, public 0zk addresses of those throwaway
// wallets and note preimages of synthetic notes.
//
//   node packages/settlement-railgun/scripts/capture-fixtures.mjs [--out <file>] [--work <dir>]
//
// Needs the harness (RG_HARNESS, default: this repository's tools/railgun-qualification) with its own
// node_modules, Foundry (anvil, forge) and the upstream contract fixture (RG_FIXTURES). Nothing is broadcast to any
// public chain. The harness worktree is only read: artifacts are copied into the work directory.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = dirname(fileURLToPath(import.meta.url));
const HARNESS = resolve(process.env.RG_HARNESS ?? join(HERE, '..', '..', '..', 'tools', 'railgun-qualification'));
const { values } = parseArgs({ options: { out: { type: 'string' }, work: { type: 'string' } } });
const OUT = resolve(values.out ?? join(HERE, '..', 'src', 'fixtures', 'anvil-capture.json'));
const WORK = resolve(values.work ?? join(process.env.TMPDIR ?? '/tmp', 'gp-railgun-w3-capture'));

const imp = (rel) => import(pathToFileURL(join(HARNESS, rel)).href);
const req = createRequire(join(HARNESS, 'package.json'));
const E = await imp('src/engine.mjs');
const C = await imp('src/contracts.mjs');
const A = await imp('src/artifacts.mjs');
const { startAnvil } = await imp('src/anvil.mjs');
const { Contract, JsonRpcProvider, Wallet, getAddress, keccak256, toBeHex } = req('ethers');
const snarkjs = req('snarkjs');
const engineLib = req('@railgun-community/engine');
const walletSdk = req('@railgun-community/wallet');
// Not re-exported at the package root; same module instance the engine itself uses (CJS cache by filename).
const { getSharedSymmetricKey } = req(join(dirname(req.resolve('@railgun-community/engine')), 'utils', 'keys-utils.js'));

const AMOUNTS = { mint: 10_000_000n, shield: 1_000_000n, transfer: 250_000n, unshield: 100_000n };
const json = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));
const hex32 = (v) => toBeHex(BigInt(v), 32);

function plainParam(param, value) {
  if (param.baseType === 'array') return Array.from(value, (v) => plainParam(param.arrayChildren, v));
  if (param.baseType === 'tuple') return Object.fromEntries(param.components.map((c, i) => [c.name, plainParam(c, value[i])]));
  return value;
}

/** snarkjs inputs exactly as the harness e2e builds them (inverse of the SDK's formatProof). */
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
  return { proof, publicSignals, boundParamsHash: boundParamsHash.toString() };
}

/** Sender-side decryption of every commitment ciphertext (what a real port does to expose output-note preimages). */
async function decryptOutputs(walletID, tx) {
  const wallet = walletSdk.walletForID(walletID);
  const { privateKey } = wallet.getViewingKeyPair();
  const out = [];
  for (const [i, ct] of tx.boundParams.commitmentCiphertext.entries()) {
    const f = engineLib.V2Events.formatCommitmentCiphertext(ct);
    const blindedReceiver = engineLib.ByteUtils.hexStringToBytes(f.blindedReceiverViewingKey);
    const blindedSender = engineLib.ByteUtils.hexStringToBytes(f.blindedSenderViewingKey);
    const sharedKey = await getSharedSymmetricKey(privateKey, blindedReceiver);
    const note = await wallet.decryptLeaf(E.TXID_VERSION, { type: 0, id: 31337 }, f.ciphertext, f.memo, f.annotationData, sharedKey, blindedReceiver, blindedSender, true, false, undefined, undefined);
    if (!note) throw new Error(`could not decrypt output ${i}`);
    const hash = hex32(note.hash);
    if (hash !== hex32(tx.commitments[i])) throw new Error(`decrypted note ${i} does not hash to its commitment`);
    out.push({
      index: i,
      random: `0x${engineLib.ByteUtils.strip0x(note.random)}`,
      value: note.value.toString(),
      receiverMasterPublicKey: hex32(note.receiverAddressData.masterPublicKey),
      notePublicKey: hex32(note.notePublicKey),
      tokenHash: hex32(BigInt(`0x${engineLib.ByteUtils.strip0x(note.tokenHash)}`)),
      commitment: hash,
    });
  }
  return out;
}

const receiptJson = (r) => ({
  transactionHash: r.hash, status: r.status, to: r.to, from: r.from, blockNumber: r.blockNumber, blockHash: r.blockHash,
  gasUsed: r.gasUsed.toString(), logs: r.logs.map((l) => ({ address: l.address, topics: [...l.topics], data: l.data, logIndex: l.index })),
});

let anvil;
const providers = [];
try {
  mkdirSync(WORK, { recursive: true });
  const artifactDir = join(WORK, 'artifacts');
  const cached = join(HARNESS, '.cache', 'artifacts', 'artifacts-v2.1');
  if (existsSync(cached)) cpSync(cached, join(artifactDir, 'artifacts-v2.1'), { recursive: true });
  const build = C.buildUpstreamContracts(WORK);
  anvil = await startAnvil();
  const provider = new JsonRpcProvider(anvil.url, 31337, { staticNetwork: true, cacheTimeout: -1 });
  providers.push(provider);
  const treasury = Wallet.createRandom().address;
  const dep = await C.deployUpstream({ provider, build, expectedProxy: '0x610178dA211FEF7D417bC0e6FeD39F05609AD788', treasury });
  const payerEOA = await C.fundedRandomWallet(provider);
  const submitter = await C.fundedRandomWallet(provider);
  const exitAddress = Wallet.createRandom().address;
  const token = await C.deployTestToken({ provider, mints: [[payerEOA.address, AMOUNTS.mint]] });
  const railgun = new Contract(dep.proxy, build.out.RailgunSmartWallet.abi, provider);
  const iface = C.railgunInterface(build);
  const decode = (data) => {
    const desc = iface.parseTransaction({ data });
    return { name: desc.name, args: plainParam(desc.fragment.inputs[0], desc.args[0]) };
  };

  await E.startLocalEngine({ rpcUrl: anvil.url, artifactDir, expectedProxy: dep.proxy });
  await A.fetchShapeArtifacts(1, 2);
  const integrity = await A.verifyShapeArtifacts(artifactDir, '01x02');
  if (!(integrity.zkey.ok && integrity.wasm.ok && integrity.vkey.matchesKeyExportedFromZkey)) throw new Error('artifact integrity failed');
  const vkey = integrity.vkeyObject;
  await C.ensureVerificationKey({ provider, proxy: dep.proxy, abi: build.out.RailgunSmartWallet.abi, nullifiers: 1, commitments: 2, vkey, artifactsIPFSHash: C.upstreamArtifactsIPFSHash(1, 2) });
  const onchainVkey = await railgun.getVerificationKey(1, 2);

  const w = await E.createWallets(['payer', 'payee']);
  const ids = [w.payer.id, w.payee.id];
  const payerMpk = hex32(engineLib.RailgunEngine.decodeAddress(w.payer.railgunAddress).masterPublicKey);
  const payeeMpk = hex32(engineLib.RailgunEngine.decodeAddress(w.payee.railgunAddress).masterPublicKey);

  // Shield
  const sh = await E.shield({ signer: payerEOA, token: token.address, amount: AMOUNTS.shield, railgunAddress: w.payer.railgunAddress });
  const shDecoded = decode(sh.transaction.data);
  const req0 = shDecoded.args[0];
  const shKey = engineLib.ByteUtils.hexToBytes(req0.ciphertext.shieldKey);
  const sharedShield = await getSharedSymmetricKey(walletSdk.walletForID(w.payer.id).getViewingKeyPair().privateKey, shKey);
  const shieldRandom = engineLib.ShieldNote.decryptRandom(req0.ciphertext.encryptedBundle, sharedShield);
  await E.scan(ids);
  await E.balanceOf(w.payer.id, token.address, { expect: AMOUNTS.shield - (AMOUNTS.shield * 25n) / 10_000n });

  // Transfer payer -> payee (01x02: recipient + change), self-submitted
  const pt = await E.proveTransfer({ walletID: w.payer.id, token: token.address, amount: AMOUNTS.transfer, recipientRailgunAddress: w.payee.railgunAddress });
  const tDecoded = decode(pt.transaction.data);
  const tTx = tDecoded.args[0];
  const tSj = await snarkjsInputs(railgun, tTx);
  const tVerified = await snarkjs.groth16.verify(vkey, tSj.publicSignals, tSj.proof);
  const tOutputs = await decryptOutputs(w.payer.id, tTx);
  const rootBeforeTransfer = await railgun.merkleRoot();
  const { receipt: tReceipt } = await E.signAndSend(submitter, pt.transaction);
  await E.scan(ids);
  await E.balanceOf(w.payee.id, token.address, { expect: AMOUNTS.transfer });

  // Unshield payee -> fresh EOA (01x02: change + unshield note), self-submitted
  const pu = await E.proveUnshield({ walletID: w.payee.id, token: token.address, amount: AMOUNTS.unshield, toAddress: exitAddress });
  const uDecoded = decode(pu.transaction.data);
  const uTx = uDecoded.args[0];
  const uSj = await snarkjsInputs(railgun, uTx);
  const uVerified = await snarkjs.groth16.verify(vkey, uSj.publicSignals, uSj.proof);
  const uOutputs = await decryptOutputs(w.payee.id, uTx);
  const uReceipt = await E.submit(submitter, pu.transaction);
  const uHashCommitment = await railgun.hashCommitment(uTx.unshieldPreimage);

  const txJson = (t) => ({ to: t.to, data: t.data, value: (t.value ?? 0n).toString(), gasLimit: t.gasLimit?.toString(), maxFeePerGas: t.maxFeePerGas?.toString(), maxPriorityFeePerGas: t.maxPriorityFeePerGas?.toString(), type: t.type });
  const fixture = {
    schema: 'gp-railgun-01/w3-anvil-capture/v1',
    note: 'SYNTHETIC local anvil 31337 data from the real RAILGUN SDK (wallet 11.3.5, engine 9.9.1) and unmodified upstream contracts @36bcf5ed. Throwaway random wallets; no mnemonic, private key or encryption key is recorded.',
    capturedAt: new Date().toISOString(),
    harness: { path: 'tools/railgun-qualification (W1)', packages: { wallet: '11.3.5', engine: '9.9.1', sharedModels: '8.2.3', snarkjs: JSON.parse(readFileSync(join(HARNESS, 'node_modules', 'snarkjs', 'package.json'), 'utf8')).version } },
    chainId: 31337,
    deployment: {
      proxy: dep.proxy, implementation: dep.implementation, proxyAdmin: dep.proxyAdmin, treasury,
      proxyCodeHash: dep.runtimeCodeHashes.proxy, implementationCodeHash: dep.runtimeCodeHashes.implementation,
      implementationSlotRaw: await provider.getStorage(dep.proxy, '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'),
      pausedSlotRaw: await provider.getStorage(dep.proxy, '0x8dea8703c3cf94703383ce38a9c894669dccd4ca8e65ddb43267aa0248711450'),
      shieldFeeBps: dep.fees.shieldBps, unshieldFeeBps: dep.fees.unshieldBps,
      proxyCodeKeccakRecomputed: keccak256(await provider.getCode(dep.proxy)),
    },
    token: { address: token.address, decimals: token.decimals, symbol: token.symbol },
    wallets: { payer: { railgunAddress: w.payer.railgunAddress, masterPublicKey: payerMpk }, payee: { railgunAddress: w.payee.railgunAddress, masterPublicKey: payeeMpk } },
    eoas: { payer: payerEOA.address, submitter: submitter.address, exit: exitAddress },
    vkey01x02: vkey,
    onchainVkey01x02: json({ artifactsIPFSHash: onchainVkey.artifactsIPFSHash, alpha1: { x: onchainVkey.alpha1.x, y: onchainVkey.alpha1.y }, beta2: { x: [...onchainVkey.beta2.x], y: [...onchainVkey.beta2.y] }, gamma2: { x: [...onchainVkey.gamma2.x], y: [...onchainVkey.gamma2.y] }, delta2: { x: [...onchainVkey.delta2.x], y: [...onchainVkey.delta2.y] }, ic: onchainVkey.ic.map((p) => ({ x: p.x, y: p.y })) }),
    shield: { amount: AMOUNTS.shield.toString(), transaction: txJson(sh.transaction), random: shieldRandom.startsWith('0x') ? shieldRandom : `0x${shieldRandom}`, recipientMasterPublicKey: payerMpk, receipt: receiptJson(sh.receipt) },
    transfer: {
      amount: AMOUNTS.transfer.toString(), transaction: txJson(pt.transaction), gasEstimate: pt.gasEstimate.toString(), nullifiers: pt.nullifiers,
      snarkjs: { ...tSj, verified: tVerified }, outputs: tOutputs, merkleRootAtSubmit: rootBeforeTransfer, receipt: receiptJson(tReceipt),
    },
    unshield: {
      amount: AMOUNTS.unshield.toString(), to: exitAddress, transaction: txJson(pu.transaction), gasEstimate: pu.gasEstimate.toString(), nullifiers: pu.nullifiers,
      snarkjs: { ...uSj, verified: uVerified }, outputs: uOutputs, unshieldCommitment: uHashCommitment, receipt: receiptJson(uReceipt),
    },
  };
  const text = JSON.stringify(json(fixture), null, 2);
  const keys = [];
  JSON.parse(text, (k, v) => (keys.push(k), v));
  if (keys.some((k) => /mnemonic|private|encryption|secret|seed|signature/i.test(k))) throw new Error('refusing to write a fixture with a secret-looking field');
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${text}\n`);
  console.log(JSON.stringify({ written: OUT, transferVerified: tVerified, unshieldVerified: uVerified, transferStatus: tReceipt.status, unshieldStatus: uReceipt.status }));
} finally {
  await E.shutdown();
  for (const p of providers) p.destroy();
  if (anvil) await anvil.stop();
}
process.exit(0);
