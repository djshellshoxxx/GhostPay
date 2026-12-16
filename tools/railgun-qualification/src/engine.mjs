// Reusable wrapper around the authentic upstream RAILGUN SDK (@railgun-community/wallet 11.3.5, engine 9.9.1,
// shared-models 8.2.3) for a LOCAL anvil chain (31337, shared-models NetworkName.Hardhat).
//
// Exports: startLocalEngine, createWallets, shield, proveTransfer, proveUnshield, transfer, unshield, submit, scan,
// balanceOf, shutdown. A typed port can be built against these. Secrets (mnemonics, encryption keys, EOA keys) are
// created here at random, kept in memory only and never returned in evidence-facing objects.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Contract, JsonRpcProvider, Mnemonic, Wallet, getAddress, hexlify, keccak256, randomBytes } from 'ethers';
import walletSdk from '@railgun-community/wallet';
import sharedModels from '@railgun-community/shared-models';
import MemDown from 'memdown';
import * as snarkjs from 'snarkjs';

const require = createRequire(import.meta.url);
// The wallet is CommonJS: resolve axios exactly as the wallet does, so the measurement interceptor sees its requests.
const axios = createRequire(require.resolve('@railgun-community/wallet'))('axios');
/**
 * Transport-only environment adaptation: the wallet pins axios 1.7.2, which sends plain-HTTP proxy requests when
 * HTTPS_PROXY is set; CONNECT-only egress proxies answer 405. With NODE_USE_ENV_PROXY=1, Node's own https agent
 * tunnels via CONNECT (honouring NO_PROXY), so axios' built-in proxy handling is turned off. URLs, TLS verification
 * and the wallet's hash checks are untouched. Without NODE_USE_ENV_PROXY nothing is changed.
 */
export const AXIOS_TRANSPORT_ADAPTED = process.env.NODE_USE_ENV_PROXY === '1';
if (AXIOS_TRANSPORT_ADAPTED) axios.defaults.proxy = false;
const {
  ArtifactStore, startRailgunEngine, stopRailgunEngine, loadProvider, unloadProvider, getProver, setLoggers,
  createRailgunWallet, walletForID, refreshBalances, balanceForERC20Token, getShieldPrivateKeySignatureMessage,
  populateShield, gasEstimateForUnprovenTransfer, generateTransferProof, populateProvedTransfer,
  gasEstimateForUnprovenUnshield, generateUnshieldProof, populateProvedUnshield, getEngine,
} = walletSdk;
const { NETWORK_CONFIG, NetworkName, TXIDVersion, EVMGasType } = sharedModels;

export const NETWORK = NetworkName.Hardhat;
export const TXID_VERSION = TXIDVersion.V2_PoseidonMerkle;
export const WALLET_PACKAGE_DIR = dirname(dirname(require.resolve('@railgun-community/wallet')));

const state = {
  started: false,
  provider: undefined,
  rpcUrl: undefined,
  downloads: [],
  interceptorId: undefined,
  wallets: new Map(), // id -> { encryptionKey, railgunAddress } (in-memory only)
  logs: [],
  poiSentinel: undefined,
  poiRequests: [],
};

/**
 * Loopback "POI sentinel": the wallet's balance code needs WalletPOI initialised (engine POI.init) even where POI is
 * not required, and that only happens when poiNodeURLs are passed. Hardhat has no `poi` config upstream, so
 * POIRequired.isRequiredForNetwork(Hardhat) is false and no aggregator should ever be called. The sentinel records
 * any request (answering 503) so evidence can show zero POI traffic; no real POI node is configured.
 */
async function startPoiSentinel() {
  const server = createServer((req, res) => {
    state.poiRequests.push({ method: req.method, url: req.url });
    req.resume();
    res.writeHead(503).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

/** Filesystem ArtifactStore rooted at `root`; refuses paths that escape it. */
export function createArtifactStore(root) {
  const abs = resolve(root);
  const inRoot = (p) => {
    const full = resolve(abs, p);
    if (full !== abs && !full.startsWith(abs + sep)) throw new Error(`artifact path escapes store: ${p}`);
    return full;
  };
  return new ArtifactStore(
    async (p) => readFile(inRoot(p)),
    async (dir, p, item) => {
      await mkdir(inRoot(dir), { recursive: true });
      await writeFile(inRoot(p), item);
    },
    async (p) => access(inRoot(p)).then(() => true, () => false),
  );
}

/**
 * Harness-only Hardhat (31337) network config adjustments. shared-models declares supportsV3=true for Hardhat with
 * V3 (PoseidonMerkleAccumulator/TokenVault) addresses; this local chain deploys only the V2 RailgunSmartWallet, so V3
 * is switched off in-process. Nothing else is changed. Hardhat has no `poi` entry upstream: POI is not required there.
 */
function applyHardhatOverrides(expectedProxy) {
  const cfg = NETWORK_CONFIG[NETWORK];
  const before = { proxyContract: cfg.proxyContract, supportsV3: cfg.supportsV3, poi: cfg.poi ?? null, chainId: cfg.chain.id };
  if (cfg.chain.id !== 31337) throw new Error('unexpected Hardhat chain id');
  if (expectedProxy && getAddress(cfg.proxyContract) !== getAddress(expectedProxy)) {
    throw new Error(`deployed proxy ${expectedProxy} != shared-models Hardhat proxyContract ${cfg.proxyContract}`);
  }
  if (cfg.poi !== undefined) throw new Error('Hardhat config unexpectedly requires POI; refusing to continue without POI');
  cfg.supportsV3 = false;
  return { before, after: { supportsV3: false }, note: 'supportsV3 disabled in-process only (no V3 contracts on the local chain)' };
}

/**
 * Start the RAILGUN engine against a local anvil RPC.
 * @returns {Promise<{chain, timings: {engineStartMs:number, loadProviderMs:number}, fees, overrides}>}
 */
export async function startLocalEngine({ rpcUrl, artifactDir, walletSource = 'ghostpayqual', debug = false, expectedProxy, pollingInterval = 2000 }) {
  if (state.started) throw new Error('engine already started');
  state.rpcUrl = rpcUrl;
  state.provider = new JsonRpcProvider(rpcUrl, 31337, { staticNetwork: true, cacheTimeout: -1 });
  const overrides = applyHardhatOverrides(expectedProxy);
  // Measurement only: record every artifact URL the wallet's own downloader fetches and its byte size.
  state.interceptorId = axios.interceptors.response.use((res) => {
    const size = res.data?.byteLength ?? (typeof res.data === 'string' ? Buffer.byteLength(res.data) : Buffer.byteLength(JSON.stringify(res.data ?? '')));
    state.downloads.push({ url: res.config.url, status: res.status, bytes: size });
    return res;
  });
  setLoggers((m) => state.logs.push(String(m)), (e) => state.logs.push(`ERROR ${String(e?.message ?? e)}`));
  if (debug) setLoggers(console.log, console.error);
  await mkdir(artifactDir, { recursive: true });
  state.poiSentinel = await startPoiSentinel();
  const t0 = performance.now();
  await startRailgunEngine(
    walletSource, new MemDown(), debug, createArtifactStore(artifactDir),
    false, // useNativeArtifacts: false for Node (WASM + snarkjs)
    false, // skipMerkletreeScans
    [state.poiSentinel.url], // loopback sentinel only; see startPoiSentinel()
    undefined, false,
  );
  getProver().setSnarkJSGroth16(snarkjs.groth16); // includes groth16.verify => engine self-verifies every proof
  const t1 = performance.now();
  const { feesSerialized } = await loadProvider(
    { chainId: 31337, providers: [{ provider: rpcUrl, priority: 1, weight: 2, stallTimeout: 2500 }] }, NETWORK, pollingInterval,
  );
  const t2 = performance.now();
  state.started = true;
  return {
    chain: NETWORK_CONFIG[NETWORK].chain,
    timings: { engineStartMs: Math.round(t1 - t0), loadProviderMs: Math.round(t2 - t1) },
    fees: feesSerialized,
    overrides,
  };
}

/** Create RAILGUN wallets from fresh random SYNTHETIC mnemonics (never persisted, never returned). */
export async function createWallets(labels) {
  const out = {};
  for (const label of labels) {
    const mnemonic = Mnemonic.fromEntropy(randomBytes(16)).phrase; // SYNTHETIC, in-memory only
    const encryptionKey = hexlify(randomBytes(32)).slice(2); // SYNTHETIC, in-memory only; SDK expects 32-byte hex without 0x (as pbkdf2() returns)
    const info = await createRailgunWallet(encryptionKey, mnemonic, { [NETWORK]: 0 });
    state.wallets.set(info.id, { encryptionKey, railgunAddress: info.railgunAddress });
    out[label] = { id: info.id, railgunAddress: info.railgunAddress };
  }
  return out;
}

const keyFor = (walletID) => {
  const w = state.wallets.get(walletID);
  if (!w) throw new Error('unknown wallet id');
  return w.encryptionKey;
};

/** Rescan the chain (full on-chain log scan; Hardhat has no quick-sync source) and return elapsed ms. */
export async function scan(walletIDs) {
  const t0 = performance.now();
  await refreshBalances(NETWORK_CONFIG[NETWORK].chain, walletIDs);
  return Math.round(performance.now() - t0);
}

/** Private ERC-20 balance via the SDK. Polls briefly so the async decrypt after scan settles. */
export async function balanceOf(walletID, token, { onlySpendable = true, expect, timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let value;
  for (;;) {
    value = await balanceForERC20Token(TXID_VERSION, walletForID(walletID), NETWORK, token, onlySpendable);
    if (expect === undefined || value === expect || Date.now() > deadline) return value;
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function gasDetails(gasEstimate) {
  const fee = await state.provider.getFeeData();
  return { evmGasType: EVMGasType.Type2, gasEstimate, maxFeePerGas: fee.maxFeePerGas, maxPriorityFeePerGas: fee.maxPriorityFeePerGas };
}

/**
 * Sign client-side with a synthetic EOA (ethers Wallet, key in memory) and broadcast the raw transaction to anvil.
 * Returns the mined receipt and the signed raw bytes (throws on revert).
 */
export async function signAndSend(signer, transaction, { gasLimit } = {}) {
  const populated = await signer.populateTransaction({
    to: transaction.to, data: transaction.data, value: transaction.value ?? 0n, gasLimit: gasLimit ?? transaction.gasLimit,
    maxFeePerGas: transaction.maxFeePerGas, maxPriorityFeePerGas: transaction.maxPriorityFeePerGas, type: 2, chainId: 31337n,
  });
  const raw = await signer.signTransaction(populated);
  const sent = await state.provider.broadcastTransaction(raw);
  return { receipt: await sent.wait(), raw };
}

/** signAndSend, returning only the receipt. */
export async function submit(signer, transaction, opts = {}) {
  return (await signAndSend(signer, transaction, opts)).receipt;
}

/** Shield ERC-20 from a public EOA into a RAILGUN address (approve + populateShield + client-side signature). */
export async function shield({ signer, token, amount, railgunAddress }) {
  const proxy = NETWORK_CONFIG[NETWORK].proxyContract;
  const erc20 = new Contract(token, ['function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)'], signer);
  if ((await erc20.allowance(signer.address, proxy)) < amount) await (await erc20.approve(proxy, amount)).wait();
  // RAILGUN docs: shieldPrivateKey = keccak256(signature over getShieldPrivateKeySignatureMessage()).
  const shieldPrivateKey = keccak256(await signer.signMessage(getShieldPrivateKeySignatureMessage()));
  const recipients = [{ tokenAddress: token, amount, recipientAddress: railgunAddress }];
  const { transaction } = await populateShield(TXID_VERSION, NETWORK, shieldPrivateKey, recipients, [], await gasDetails(1_000_000n));
  if (getAddress(transaction.to) !== getAddress(proxy)) throw new Error('populateShield targets an unexpected contract');
  const receipt = await submit(signer, transaction);
  return { receipt, transaction };
}

const progressRecorder = () => {
  const points = [];
  return { points, cb: (p) => points.push(Math.round(p)) };
};

/**
 * Generate a real Groth16 transfer proof (snarkjs, WASM) and populate the self-submitted (sendWithPublicWallet=true,
 * no broadcaster) transaction. Nothing is sent.
 */
export async function proveTransfer({ walletID, token, amount, recipientRailgunAddress, memoText }) {
  const encryptionKey = keyFor(walletID);
  const recipients = [{ tokenAddress: token, amount, recipientAddress: recipientRailgunAddress }];
  const original = await gasDetails(0n);
  const tEst = performance.now();
  const { gasEstimate } = await gasEstimateForUnprovenTransfer(TXID_VERSION, NETWORK, walletID, encryptionKey, memoText, recipients, [], original, undefined, true);
  const estimateMs = Math.round(performance.now() - tEst);
  const progress = progressRecorder();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  await generateTransferProof(TXID_VERSION, NETWORK, walletID, encryptionKey, false, memoText, recipients, [], undefined, true, undefined, progress.cb);
  const proofMs = Math.round(performance.now() - t0);
  const cpu = process.cpuUsage(cpu0);
  const populated = await populateProvedTransfer(TXID_VERSION, NETWORK, walletID, false, memoText, recipients, [], undefined, true, undefined, await gasDetails(gasEstimate));
  return { transaction: populated.transaction, nullifiers: populated.nullifiers, gasEstimate, estimateMs, proofMs, proofCpuMs: Math.round((cpu.user + cpu.system) / 1000), progress: progress.points };
}

/** Generate a real unshield proof to a public address and populate the self-submitted transaction. */
export async function proveUnshield({ walletID, token, amount, toAddress }) {
  const encryptionKey = keyFor(walletID);
  const recipients = [{ tokenAddress: token, amount, recipientAddress: toAddress }];
  const original = await gasDetails(0n);
  const tEst = performance.now();
  const { gasEstimate } = await gasEstimateForUnprovenUnshield(TXID_VERSION, NETWORK, walletID, encryptionKey, recipients, [], original, undefined, true);
  const estimateMs = Math.round(performance.now() - tEst);
  const progress = progressRecorder();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  await generateUnshieldProof(TXID_VERSION, NETWORK, walletID, encryptionKey, recipients, [], undefined, true, undefined, progress.cb);
  const proofMs = Math.round(performance.now() - t0);
  const cpu = process.cpuUsage(cpu0);
  const populated = await populateProvedUnshield(TXID_VERSION, NETWORK, walletID, recipients, [], undefined, true, undefined, await gasDetails(gasEstimate));
  return { transaction: populated.transaction, nullifiers: populated.nullifiers, gasEstimate, estimateMs, proofMs, proofCpuMs: Math.round((cpu.user + cpu.system) / 1000), progress: progress.points };
}

/** Prove + submit a private transfer. */
export async function transfer(args) {
  const proved = await proveTransfer(args);
  return { ...proved, receipt: await submit(args.submitter, proved.transaction) };
}

/** Prove + submit an unshield. */
export async function unshield(args) {
  const proved = await proveUnshield(args);
  return { ...proved, receipt: await submit(args.submitter, proved.transaction) };
}

/** Artifact URLs and byte counts the wallet's downloader fetched in this process. */
export const downloads = () => state.downloads.map((d) => ({ ...d }));
/** Requests that reached the loopback POI sentinel (expected: none on Hardhat). */
export const poiSentinelRequests = () => state.poiRequests.map((r) => ({ ...r }));
export const engineLogs = () => [...state.logs];
export const jsonRpcProvider = () => state.provider;
export const engine = () => getEngine();

/** Stop the engine, unload providers, terminate snarkjs/ffjavascript worker threads. Idempotent. */
export async function shutdown() {
  if (state.started) {
    try {
      await unloadProvider(NETWORK);
    } catch {
      // provider may already be gone
    }
    await stopRailgunEngine();
  }
  if (state.interceptorId !== undefined) axios.interceptors.response.eject(state.interceptorId);
  state.interceptorId = undefined;
  state.provider?.destroy();
  state.provider = undefined;
  if (state.poiSentinel) await new Promise((r) => state.poiSentinel.server.close(r));
  state.poiSentinel = undefined;
  state.started = false;
  state.wallets.clear();
  const curve = globalThis.curve_bn128;
  if (curve && typeof curve.terminate === 'function') {
    await curve.terminate();
    globalThis.curve_bn128 = null;
  }
}

/** Wallet hash table shipped inside @railgun-community/wallet (dist/services/artifacts/json/artifact-v2-hashes.json). */
export async function walletArtifactHashTable() {
  return JSON.parse(await readFile(join(WALLET_PACKAGE_DIR, 'dist/services/artifacts/json/artifact-v2-hashes.json'), 'utf8'));
}
