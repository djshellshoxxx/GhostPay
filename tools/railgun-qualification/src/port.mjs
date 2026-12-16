// Real-SDK implementations of the @ghostpay/settlement-railgun ports (harness only, local anvil 31337).
//
//   createJsonRpcChainReader(url)          ChainReader over raw JSON-RPC (fetch; throws on JSON-RPC errors and reverts)
//   createSnarkjsProofVerifier()           ProofVerifier = snarkjs 0.7.6 groth16.verify
//   createSdkEnginePort(opts)              RailgunEnginePort over @railgun-community/wallet 11.3.5 / engine 9.9.1
//   createSdkRestorePort(opts)             RailgunRestorePort (recovery) over the same engine
//   RELAYED_SUBMISSION                     explicit: unsupported (no broadcaster client; never a fallback)
//
// Port outputs follow packages/settlement-railgun/src/port.ts exactly (bigints, lowercase hex). The adapter treats all
// of it as untrusted and re-checks calldata, commitments, proofs and chain state itself; this port does not try to be
// trusted. No secret leaves the wallet handle (port-engine.mjs); nothing here logs keys, mnemonics or note randoms.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Interface, getAddress, keccak256, toBeHex } from 'ethers';
import walletSdk from '@railgun-community/wallet';
import sharedModels from '@railgun-community/shared-models';
import * as snarkjs from 'snarkjs';
import { CHAIN, NETWORK, TXID_VERSION, engineLib, isScanning, lastSyncedBlock, walletCaughtUp, walletForID } from './port-engine.mjs';

const require = createRequire(import.meta.url);
// Not re-exported at the engine package root; same CJS module instance the engine itself uses.
const { getSharedSymmetricKey } = require(join(dirname(require.resolve('@railgun-community/engine')), 'utils', 'keys-utils.js'));
const {
  gasEstimateForShield, populateShield, getShieldPrivateKeySignatureMessage, gasEstimateForUnprovenTransfer, generateTransferProof,
  populateProvedTransfer, gasEstimateForUnprovenUnshield, generateUnshieldProof, populateProvedUnshield, refreshBalances,
  getSerializedERC20Balances, POIRequired,
} = walletSdk;
const { NETWORK_CONFIG, EVMGasType, calculateGasLimit } = sharedModels;

export const CHAIN_ID = 31337;
/** Gas the port allots to an ERC-20 approve; equals the adapter's APPROVAL_GAS_BOUND. */
export const APPROVAL_GAS = 100_000n;
/**
 * Shield gas used when the allowance is still short at quote time: the SDK's gasEstimateForShield simulates shield()
 * from the public wallet and reverts without allowance, so it cannot be used before the approve is mined. Documented
 * bound, the same value engine.mjs uses (a first shield into an empty tree used 852,687 gas in evidence/local-e2e.json;
 * calculateGasLimit adds 20%). port-e2e records the gas actually used.
 */
export const SHIELD_GAS_FALLBACK_ESTIMATE = 1_000_000n;
/** Pause between scan attempts (> ethers' 250 ms request cache, which also caches failures). */
export const SCAN_RETRY_BACKOFF_MS = 300;
export const RELAYED_SUBMISSION = Object.freeze({
  supported: false,
  reason: 'No broadcaster client in this harness (mission: no relayer). Relayed requests are refused; self-submission is never used as a silent fallback.',
});

const ERC20 = new Interface(['function approve(address spender, uint256 amount) returns (bool)', 'function allowance(address owner, address spender) view returns (uint256)']);
const hasTree = () => {
  try {
    walletSdk.getEngine().getUTXOMerkletree(TXID_VERSION, CHAIN);
    return true;
  } catch {
    return false;
  }
};
const BUCKETS = ['Spendable', 'ShieldPending', 'ProofSubmitted', 'MissingInternalPOI', 'MissingExternalPOI', 'ShieldBlocked', 'Spent'];
const hex32 = (v) => toBeHex(BigInt(v), 32).toLowerCase();
const hex16 = (v) => `0x${engineLib.ByteUtils.strip0x(String(v)).padStart(32, '0').toLowerCase()}`;
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

class PortError extends Error {}
const portFail = (msg) => {
  throw new PortError(msg);
};

// ------------------------------------------------------------------------------------------------- ChainReader

/** ChainReader over raw JSON-RPC. Every call is counted per method (for evidence); `call` throws on revert. */
export function createJsonRpcChainReader(url) {
  let id = 0;
  const counts = {};
  const raw = async (method, params) => {
    counts[method] = (counts[method] ?? 0) + 1;
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    if (!res.ok) throw new Error(`rpc http ${res.status}`);
    const j = await res.json();
    if (j.error) throw new Error(`rpc ${method} error ${j.error.code}`);
    return j.result;
  };
  return {
    url,
    counts: () => ({ ...counts }),
    rpc: raw,
    getChainId: async () => Number(BigInt(await raw('eth_chainId', []))),
    getBlockNumber: async () => BigInt(await raw('eth_blockNumber', [])),
    getCode: (a) => raw('eth_getCode', [a, 'latest']),
    getStorageAt: (a, slot) => raw('eth_getStorageAt', [a, slot, 'latest']),
    call: ({ to, data, from }) => raw('eth_call', [{ to, data, ...(from === undefined ? {} : { from }) }, 'latest']),
    getTransactionReceipt: async (hash) => {
      const r = await raw('eth_getTransactionReceipt', [hash]);
      if (r === null) return null;
      return {
        transactionHash: r.transactionHash, status: r.status === '0x1' ? 'success' : 'reverted', blockNumber: BigInt(r.blockNumber), to: r.to,
        logs: r.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data })),
      };
    },
  };
}

/** Wraps a ChainReader so calls fail on demand (RPC failure injection). `when(method, args)` → true = throw. */
export function faultyChainReader(reader, when) {
  const wrap = (name) => async (...args) => {
    if (when(name, args)) throw new Error(`injected RPC failure (${name})`);
    return reader[name](...args);
  };
  return { ...reader, ...Object.fromEntries(['getChainId', 'getBlockNumber', 'getCode', 'getStorageAt', 'call', 'getTransactionReceipt'].map((n) => [n, wrap(n)])) };
}

// ------------------------------------------------------------------------------------------------- ProofVerifier

/** snarkjs 0.7.6 groth16.verify; `calls` counts invocations (evidence that every spend proof is verified). */
export function createSnarkjsProofVerifier() {
  let calls = 0;
  const verify = async (vkey, publicSignals, proof) => {
    calls += 1;
    return snarkjs.groth16.verify(vkey, [...publicSignals], proof);
  };
  verify.calls = () => calls;
  return verify;
}

// ------------------------------------------------------------------------------------------------- engine port

async function feeNow(reader) {
  const block = await reader.rpc('eth_getBlockByNumber', ['latest', false]);
  const base = BigInt(block.baseFeePerGas);
  const prio = BigInt(await reader.rpc('eth_maxPriorityFeePerGas', []));
  return { maxFeePerGas: base * 2n + prio, maxPriorityFeePerGas: prio };
}

function toUnsigned(tx) {
  return {
    chainId: CHAIN_ID, to: String(tx.to).toLowerCase(), data: String(tx.data).toLowerCase(), value: BigInt(tx.value ?? 0n),
    gasLimit: BigInt(tx.gasLimit), maxFeePerGas: BigInt(tx.maxFeePerGas), maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
  };
}

/**
 * RailgunEnginePort over the real SDK for ONE wallet handle and ONE public (self-submission) wallet.
 * @param {object} o
 * @param {ReturnType<import('./port-engine.mjs').createWalletHandle>} o.wallet  loaded/created wallet handle
 * @param {{address:string, signMessage:(m:string)=>Promise<string>}} o.publicWallet  synthetic EOA (shield key signature)
 * @param {ReturnType<typeof createJsonRpcChainReader>} o.reader
 * @param {string} o.artifactDir   wallet ArtifactStore root (artifacts-v2.1/<shape>/{zkey,wasm,vkey.json})
 * @param {object[]} o.railgunAbi  RailgunSmartWallet ABI (upstream build) for decoding the populated calldata
 * @param {{meta:{scannedAt:number|null}}} o.storage  local storage record (scan bookkeeping)
 */
export function createSdkEnginePort(o) {
  const iface = new Interface(o.railgunAbi);
  const proxy = () => NETWORK_CONFIG[NETWORK].proxyContract.toLowerCase();
  const stats = { scans: [], proofs: [], estimates: [] };
  const estimates = new Map();
  const ownMpk = () => engineLib.RailgunEngine.decodeAddress(walletForID(o.wallet.id).getAddress()).masterPublicKey;

  async function waitIdle(signal) {
    while (isScanning()) {
      if (signal?.aborted) portFail('aborted');
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Scan until the engine holds every block up to the head seen at the start and the wallet decrypted all leaves. */
  async function scanToHead({ signal, onProgress, onSynced } = {}) {
    const t0 = performance.now();
    const head = Number(await o.reader.getBlockNumber());
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) portFail('aborted');
      // ethers 6 shares an identical request's result (including a rejection) for cacheTimeout = 250 ms, and the
      // engine does not retry a failed eth_getLogs: back off past that window before scanning again.
      if (attempt > 0) await new Promise((r) => setTimeout(r, SCAN_RETRY_BACKOFF_MS));
      await waitIdle(signal);
      let poll;
      if (onSynced) {
        let seen = -1;
        let chain = Promise.resolve();
        poll = setInterval(() => {
          chain = chain.then(async () => {
            const b = await lastSyncedBlock();
            if (b !== null && b > seen) {
              seen = b;
              await onSynced(b);
            }
          });
        }, 25);
        poll.done = () => chain;
      }
      try {
        await refreshBalances(CHAIN, [o.wallet.id]);
        await waitIdle(signal);
      } finally {
        if (poll) {
          clearInterval(poll);
          await poll.done();
        }
      }
      last = await lastSyncedBlock();
      if (last !== null && last >= head && (await walletCaughtUp(o.wallet.id))) {
        o.storage.meta.scannedAt = Math.floor(Date.now() / 1000);
        stats.scans.push({ head, lastSyncedBlock: last, attempts: attempt + 1, ms: Math.round(performance.now() - t0) });
        onProgress?.(1);
        return last;
      }
    }
    stats.scans.push({ head, lastSyncedBlock: last, failed: true, ms: Math.round(performance.now() - t0) });
    return portFail(`RAILGUN scan incomplete: engine synced to ${String(last)}, head ${head}`);
  }

  async function allowance(token, owner) {
    const out = await o.reader.call({ to: token, data: ERC20.encodeFunctionData('allowance', [owner, proxy()]) });
    return BigInt(out);
  }

  const gasDetails = (gasEstimate, fee) => ({ evmGasType: EVMGasType.Type2, gasEstimate, maxFeePerGas: fee.maxFeePerGas, maxPriorityFeePerGas: fee.maxPriorityFeePerGas });
  const keyOf = (op, token, amount, recipient) => `${op}:${String(token).toLowerCase()}:${String(amount)}:${String(recipient)}`;
  const selfOnly = (sendWithPublicWallet, broadcasterFee) => {
    if (sendWithPublicWallet !== true || broadcasterFee !== undefined) portFail(RELAYED_SUBMISSION.reason);
  };
  const chainOnly = (chainId) => {
    if (chainId !== CHAIN_ID) portFail('this port serves chain 31337 only');
  };

  async function estimateSpend(op, token, amount, recipient) {
    const fee = await feeNow(o.reader);
    const recipients = [{ tokenAddress: token, amount, recipientAddress: recipient }];
    const t0 = performance.now();
    const { gasEstimate } = await o.wallet.withKey((key) => (op === 'transfer'
      ? gasEstimateForUnprovenTransfer(TXID_VERSION, NETWORK, o.wallet.id, key, undefined, recipients, [], gasDetails(0n, fee), undefined, true)
      : gasEstimateForUnprovenUnshield(TXID_VERSION, NETWORK, o.wallet.id, key, recipients, [], gasDetails(0n, fee), undefined, true)));
    stats.estimates.push({ op, ms: Math.round(performance.now() - t0), gasEstimate: gasEstimate.toString() });
    const e = { gasEstimate, fee };
    estimates.set(keyOf(op, token, amount, recipient), e);
    return e;
  }

  async function estimateShield(token, amount, recipient) {
    const fee = await feeNow(o.reader);
    let gasEstimate = SHIELD_GAS_FALLBACK_ESTIMATE;
    let source = 'fallback-bound (allowance short)';
    if ((await allowance(token, o.publicWallet.address)) >= amount) {
      // The shield private key only affects ciphertext bytes; a throwaway key gives the same gas profile.
      const throwaway = keccak256(Buffer.from(engineLib.ByteUtils.randomHex(32), 'hex'));
      ({ gasEstimate } = await gasEstimateForShield(TXID_VERSION, NETWORK, throwaway, [{ tokenAddress: token, amount, recipientAddress: recipient }], [], o.publicWallet.address));
      source = 'sdk gasEstimateForShield';
    }
    const e = { gasEstimate, fee, source };
    estimates.set(keyOf('shield', token, amount, recipient), e);
    stats.estimates.push({ op: 'shield', source, gasEstimate: gasEstimate.toString() });
    return e;
  }

  /** Sender-side decryption of every commitment ciphertext → output preimages with roles. */
  async function outputsOf(tx, { recipientMpk, broadcasterMpk }) {
    const wallet = walletForID(o.wallet.id);
    const { privateKey } = wallet.getViewingKeyPair();
    const mine = ownMpk();
    const out = [];
    for (const [i, ct] of tx.boundParams.commitmentCiphertext.entries()) {
      const f = engineLib.V2Events.formatCommitmentCiphertext(ct);
      const blindedReceiver = engineLib.ByteUtils.hexStringToBytes(f.blindedReceiverViewingKey);
      const blindedSender = engineLib.ByteUtils.hexStringToBytes(f.blindedSenderViewingKey);
      const sharedKey = await getSharedSymmetricKey(privateKey, blindedReceiver);
      const note = await wallet.decryptLeaf(TXID_VERSION, CHAIN, f.ciphertext, f.memo, f.annotationData, sharedKey, blindedReceiver, blindedSender, true, false, undefined, undefined);
      if (!note) portFail(`could not decrypt output ${i}`);
      if (hex32(note.hash) !== hex32(tx.commitments[i])) portFail(`decrypted output ${i} does not hash to its commitment`);
      const mpk = BigInt(note.receiverAddressData.masterPublicKey);
      const role = recipientMpk !== undefined && mpk === recipientMpk ? 'recipient' : mpk === mine ? 'change' : broadcasterMpk !== undefined && mpk === broadcasterMpk ? 'broadcaster-fee' : null;
      if (role === null) portFail(`output ${i} is for an unexpected receiver`);
      out.push({ role, commitmentIndex: i, random: hex16(note.random), value: BigInt(note.value) });
    }
    return out;
  }

  async function prove(op, req) {
    chainOnly(req.chainId);
    selfOnly(req.sendWithPublicWallet, req.broadcasterFee);
    if (req.signal?.aborted) portFail('aborted');
    const token = req.token;
    const recipients = [{ tokenAddress: token, amount: req.amount, recipientAddress: req.recipient }];
    const est = estimates.get(keyOf(op, token, req.amount, req.recipient)) ?? (await estimateSpend(op, token, req.amount, req.recipient));
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    const progress = (p) => req.onProgress?.(Math.max(0, Math.min(100, Number(p))));
    await o.wallet.withKey((key) => (op === 'transfer'
      ? generateTransferProof(TXID_VERSION, NETWORK, o.wallet.id, key, false, undefined, recipients, [], undefined, true, undefined, progress)
      : generateUnshieldProof(TXID_VERSION, NETWORK, o.wallet.id, key, recipients, [], undefined, true, undefined, progress)));
    const proofMs = Math.round(performance.now() - t0);
    const cpu = process.cpuUsage(cpu0);
    if (req.signal?.aborted) portFail('aborted');
    const gas = { evmGasType: EVMGasType.Type2, gasEstimate: est.gasEstimate, maxFeePerGas: req.gas.maxFeePerGas, maxPriorityFeePerGas: req.gas.maxPriorityFeePerGas };
    const populated = op === 'transfer'
      ? await populateProvedTransfer(TXID_VERSION, NETWORK, o.wallet.id, false, undefined, recipients, [], undefined, true, undefined, gas)
      : await populateProvedUnshield(TXID_VERSION, NETWORK, o.wallet.id, recipients, [], undefined, true, undefined, gas);
    const transaction = toUnsigned(populated.transaction);
    const decoded = iface.decodeFunctionData('transact', transaction.data)[0];
    if (decoded.length !== 1) portFail('expected exactly one RAILGUN transaction');
    const tx = decoded[0];
    const outputs = await outputsOf(tx, { recipientMpk: op === 'transfer' ? engineLib.RailgunEngine.decodeAddress(req.recipient).masterPublicKey : undefined });
    stats.proofs.push({ op, shape: `${String(tx.nullifiers.length).padStart(2, '0')}x${String(tx.commitments.length).padStart(2, '0')}`, proofMs, proofCpuMs: Math.round((cpu.user + cpu.system) / 1000), gasEstimate: est.gasEstimate.toString() });
    return { transaction, nullifiers: populated.nullifiers.map(hex32), outputs };
  }

  const port = {
    async status() {
      let ready = false;
      try {
        walletForID(o.wallet.id);
        ready = hasTree(); // wallet loaded and the chain (provider + UTXO merkletree) loaded
      } catch {
        ready = false;
      }
      return { ready, chainId: NETWORK_CONFIG[NETWORK].chain.id, proxy: proxy(), poiRequired: await POIRequired.isRequiredForNetwork(NETWORK) };
    },
    async walletAddress() {
      return walletForID(o.wallet.id).getAddress();
    },
    async sync(req) {
      chainOnly(req.chainId);
      req.onProgress?.(0);
      await scanToHead({ signal: req.signal, onProgress: req.onProgress });
    },
    async balances(req) {
      chainOnly(req.chainId);
      const byBucket = await walletForID(o.wallet.id).getTokenBalancesByBucket(TXID_VERSION, CHAIN);
      const raw = {};
      for (const b of BUCKETS) {
        const hit = getSerializedERC20Balances(byBucket[b] ?? {}).find((x) => x.tokenAddress.toLowerCase() === req.token.toLowerCase());
        raw[b] = hit ? BigInt(hit.amount) : 0n;
      }
      // Upstream semantics (balanceForERC20Token onlySpendable): the spendable buckets come from POI.getSpendableBalanceBuckets;
      // on a network without POI (Hardhat) every unspent bucket is spendable.
      const spendable = await engineLib.POI.getSpendableBalanceBuckets(CHAIN);
      const out = Object.fromEntries(BUCKETS.map((b) => [b, 0n]));
      for (const b of BUCKETS) {
        if (b === 'Spent') continue;
        if (spendable.includes(b)) out.Spendable += raw[b];
        else out[b] = raw[b];
      }
      return out;
    },
    async estimateGas(req) {
      chainOnly(req.chainId);
      selfOnly(req.sendWithPublicWallet);
      let e;
      if (req.operation === 'shield') e = await estimateShield(req.token, req.amount, req.recipient);
      else {
        await scanToHead(); // the SDK's unproven estimate selects UTXOs: the wallet must be scanned first
        e = await estimateSpend(req.operation, req.token, req.amount, req.recipient);
      }
      return { gasLimit: calculateGasLimit(e.gasEstimate), maxFeePerGas: e.fee.maxFeePerGas, maxPriorityFeePerGas: e.fee.maxPriorityFeePerGas };
    },
    async populateShield(req) {
      chainOnly(req.chainId);
      if (getAddress(req.from) !== getAddress(o.publicWallet.address)) portFail('populateShield: `from` is not this port\'s public wallet');
      const e = estimates.get(keyOf('shield', req.token, req.amount, req.recipient)) ?? (await estimateShield(req.token, req.amount, req.recipient));
      // RAILGUN docs: shieldPrivateKey = keccak256(public-wallet signature over getShieldPrivateKeySignatureMessage()).
      const shieldPrivateKey = keccak256(await o.publicWallet.signMessage(getShieldPrivateKeySignatureMessage()));
      const { transaction } = await populateShield(TXID_VERSION, NETWORK, shieldPrivateKey, [{ tokenAddress: req.token, amount: req.amount, recipientAddress: req.recipient }], [], gasDetails(e.gasEstimate, e.fee));
      const shield = toUnsigned(transaction);
      const approval = (await allowance(req.token, req.from)) >= req.amount ? null : {
        chainId: CHAIN_ID, to: req.token.toLowerCase(), data: ERC20.encodeFunctionData('approve', [proxy(), req.amount]).toLowerCase(), value: 0n,
        gasLimit: APPROVAL_GAS, maxFeePerGas: e.fee.maxFeePerGas, maxPriorityFeePerGas: e.fee.maxPriorityFeePerGas,
      };
      // Sender-side recovery of the note random (needed by the adapter to recompute the note public key).
      const reqs = iface.decodeFunctionData('shield', shield.data)[0];
      if (reqs.length !== 1) portFail('expected one shield request');
      const viewingPublicKey = engineLib.RailgunEngine.decodeAddress(req.recipient).viewingPublicKey;
      const shared = await getSharedSymmetricKey(engineLib.ByteUtils.hexToBytes(shieldPrivateKey), viewingPublicKey);
      const random = engineLib.ShieldNote.decryptRandom([...reqs[0].ciphertext.encryptedBundle], shared);
      return { approval, shield, random: hex16(random) };
    },
    proveTransfer: (req) => prove('transfer', req),
    proveUnshield: (req) => prove('unshield', req),
    async artifacts(req) {
      const shape = `${String(req.nullifiers).padStart(2, '0')}x${String(req.commitments).padStart(2, '0')}`;
      if (!/^(0[1-9]|1[0-3])x(0[1-9]|1[0-3])$/.test(shape)) portFail('bad shape');
      const dir = join(o.artifactDir, 'artifacts-v2.1', shape);
      const [vkey, zkey, wasm] = await Promise.all([readFile(join(dir, 'vkey.json'), 'utf8'), readFile(join(dir, 'zkey')), readFile(join(dir, 'wasm'))]);
      return { vkey: JSON.parse(vkey), zkeySha256: sha256(zkey), wasmSha256: sha256(wasm) };
    },
    async poiNodeStatus(chainId) {
      chainOnly(chainId);
      return (await POIRequired.isRequiredForNetwork(NETWORK)) ? 'unreachable' : 'not-configured';
    },
  };
  /** Gas limit the port quoted for an operation (calculateGasLimit of the cached SDK estimate), or undefined. */
  const quotedGasLimit = (op, token, amount, recipient) => {
    const e = estimates.get(keyOf(op, token, amount, recipient));
    return e === undefined ? undefined : calculateGasLimit(e.gasEstimate);
  };
  return { port, stats, scanToHead, estimates, quotedGasLimit };
}

// ------------------------------------------------------------------------------------------------- restore port

const NULLIFIED = new Interface(['event Nullified(uint16 treeNumber, bytes32[] nullifier)', 'function nullifiers(uint256, bytes32) view returns (bool)']);

/**
 * RailgunRestorePort (packages/settlement-railgun/src/recovery/restore.ts) over the real SDK.
 * `scan` creates the wallet in the (possibly wiped) engine with `fromBlock` as its creation block, then scans with
 * checkpoints = the engine's durable lastSyncedBlock. An engine wallet created AFTER `fromBlock` cannot be widened in
 * place (the engine caches its creation tree): the scan then refuses, and the caller must wipe local storage.
 */
export function createSdkRestorePort({ wallet, reader, storage, enginePort }) {
  const calls = { deriveRailgunAddress: 0, readLocalState: 0, headBlock: 0, scan: 0, nullifierStatus: 0, receipt: 0 };
  const proxy = () => NETWORK_CONFIG[NETWORK].proxyContract.toLowerCase();
  const chainOnly = (chainId) => {
    if (chainId !== CHAIN_ID) portFail('this port serves chain 31337 only');
  };
  async function loaded() {
    try {
      walletForID(wallet.id);
      return true;
    } catch {
      if (wallet.id === null) return false;
      try {
        await wallet.load();
        return true;
      } catch {
        return false;
      }
    }
  }
  const port = {
    async deriveRailgunAddress() {
      calls.deriveRailgunAddress += 1;
      return wallet.deriveAddressOffline();
    },
    async readLocalState(chainId) {
      calls.readLocalState += 1;
      chainOnly(chainId);
      const walletLoaded = await loaded();
      if (!walletLoaded) return { walletLoaded: false, scannedToBlock: null, scannedAt: null };
      const last = await lastSyncedBlock();
      const caught = last !== null && (await walletCaughtUp(wallet.id));
      return { walletLoaded: true, scannedToBlock: caught ? last : null, scannedAt: caught ? storage.meta.scannedAt : null };
    },
    async headBlock(chainId) {
      calls.headBlock += 1;
      chainOnly(chainId);
      return Number(await reader.getBlockNumber());
    },
    async scan(chainId, fromBlock, checkpoint) {
      calls.scan += 1;
      chainOnly(chainId);
      if (!(await loaded())) {
        await wallet.create(fromBlock);
        storage.meta.creationBlocks ??= {};
        storage.meta.creationBlocks[wallet.id] = fromBlock;
      } else {
        const created = storage.meta.creationBlocks?.[wallet.id];
        if (created === undefined || created > fromBlock) portFail('engine wallet was created after the requested scan start; wipe local engine storage and restore');
      }
      let last = null;
      await enginePort.scanToHead({
        onSynced: async (b) => {
          if (b >= fromBlock && (last === null || b > last)) {
            last = b;
            await checkpoint(b);
          }
        },
      });
      const done = await lastSyncedBlock();
      if (done !== null && (last === null || done > last)) await checkpoint(done);
      return done;
    },
    async nullifierStatus(chainId, treeNumber, nullifier) {
      calls.nullifierStatus += 1;
      chainOnly(chainId);
      const out = await reader.call({ to: proxy(), data: NULLIFIED.encodeFunctionData('nullifiers', [treeNumber, nullifier]) });
      if (BigInt(out) === 0n) return { spent: false };
      const logs = await reader.rpc('eth_getLogs', [{ address: proxy(), fromBlock: '0x0', toBlock: 'latest', topics: [NULLIFIED.getEvent('Nullified').topicHash] }]);
      for (const l of logs) {
        const ev = NULLIFIED.decodeEventLog('Nullified', l.data, l.topics);
        if (Number(ev.treeNumber) === Number(treeNumber) && ev.nullifier.some((n) => n.toLowerCase() === String(nullifier).toLowerCase())) return { spent: true, blockNumber: Number(BigInt(l.blockNumber)) };
      }
      return portFail('nullifier is spent but no Nullified event was found');
    },
    async receipt(chainId, txHash) {
      calls.receipt += 1;
      chainOnly(chainId);
      const r = await reader.getTransactionReceipt(txHash);
      if (r === null) return { status: 'not-found' };
      return { status: r.status, blockNumber: Number(r.blockNumber) };
    },
  };
  return { port, calls };
}

export { PortError };
