// Browser entry for the measurement page. Bundles the AUTHENTIC upstream SDK (no source changes) and exposes a small
// API on globalThis.__rg that the Playwright driver (measure.mjs) calls step by step. Local anvil 31337 only.
// Secrets (mnemonics, encryption keys, EOA keys) are SYNTHETIC, created here at random, kept in this page's memory
// and never returned to the driver.
import * as W from '@railgun-community/wallet';
import * as SM from '@railgun-community/shared-models';
import * as snarkjs from 'snarkjs';
import LevelJS from 'level-js';
import { Contract, JsonRpcProvider, Mnemonic, Wallet, getAddress, hexlify, keccak256, randomBytes } from 'ethers';

const { NETWORK_CONFIG, NetworkName, TXIDVersion, EVMGasType } = SM;
const NETWORK = NetworkName.Hardhat;
const TXID_VERSION = TXIDVersion.V2_PoseidonMerkle;

const state = {
  provider: undefined,
  wallets: new Map(), // label -> { id, railgunAddress, encryptionKey }
  eoas: new Map(), // label -> ethers Wallet (synthetic key, page memory only)
  logs: [],
  proveMode: 'main',
  lastFullProve: null,
  worker: undefined,
  workerSeq: 0,
  pending: new Map(),
  lastPopulated: null,
  artifactStoreBytes: 0,
};

const msg = (e) => String(e?.message ?? e);
const errInfo = (e) => {
  const out = { message: msg(e).slice(0, 600), name: e?.name ?? null };
  let c = e?.cause;
  const causes = [];
  while (c && causes.length < 4) {
    causes.push(msg(c).slice(0, 400));
    c = c.cause;
  }
  if (causes.length) out.causes = causes;
  return out;
};

/** Minimal IndexedDB-backed ArtifactStore (the docs leave the store to the dApp; this is the browser equivalent of the Node fs store). */
function idbArtifactStore(dbName) {
  const dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const run = async (mode, fn) => {
    const db = await dbp;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('files', mode);
      const req = fn(tx.objectStore('files'));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  };
  return new W.ArtifactStore(
    async (path) => {
      const v = await run('readonly', (s) => s.get(path));
      if (v === undefined) throw new Error(`artifact not stored: ${path}`);
      return v;
    },
    async (_dir, path, item) => {
      const value = item instanceof Uint8Array ? new Uint8Array(item) : item;
      state.artifactStoreBytes += typeof value === 'string' ? value.length : value.byteLength;
      await run('readwrite', (s) => s.put(value, path));
    },
    async (path) => (await run('readonly', (s) => s.count(path))) > 0,
  );
}

function ensureWorker() {
  if (state.worker) return state.worker;
  state.worker = new Worker(new URL('./rg-prove-worker.js', import.meta.url), { type: 'module' });
  state.worker.onmessage = (e) => {
    const p = state.pending.get(e.data.id);
    if (!p) return;
    state.pending.delete(e.data.id);
    if (e.data.ok) p.resolve(e.data);
    else p.reject(new Error(`worker fullProve failed: ${e.data.error}`));
  };
  state.worker.onerror = (e) => {
    for (const p of state.pending.values()) p.reject(new Error(`worker error: ${e.message}`));
    state.pending.clear();
  };
  return state.worker;
}

/**
 * Groth16 implementation handed to the SDK: snarkjs on the main thread (default ffjavascript worker pool), on the main
 * thread single-threaded, or the same snarkjs in a module worker. `verify` is always stock snarkjs on the main thread.
 */
const groth16 = {
  fullProve: async (input, wasm, zkey, logger) => {
    const t0 = performance.now();
    if (state.proveMode === 'worker') {
      const id = ++state.workerSeq;
      const worker = ensureWorker();
      const done = new Promise((resolve, reject) => state.pending.set(id, { resolve, reject }));
      worker.postMessage({ id, input, wasm, zkey });
      const r = await done;
      state.lastFullProve = { mode: 'worker', ms: performance.now() - t0, workerMs: r.workerMs };
      return { proof: r.proof, publicSignals: r.publicSignals };
    }
    if (state.proveMode === 'main-single') {
      // snarkjs proverOptions.singleThread: ffjavascript builds the curve without its Web Worker pool, so the witness
      // (which carries private circuit inputs) is never posted to a worker. Same circuit, same zkey, same checks.
      const r = await snarkjs.groth16.fullProve(input, wasm, zkey, logger, undefined, { singleThread: true });
      state.lastFullProve = { mode: 'main-single', ms: performance.now() - t0 };
      return r;
    }
    const r = await snarkjs.groth16.fullProve(input, wasm, zkey, logger);
    state.lastFullProve = { mode: 'main', ms: performance.now() - t0 };
    return r;
  },
  verify: (...args) => snarkjs.groth16.verify(...args),
};

/** Wrap an async step: wall time, main-thread long tasks inside the window, worst heartbeat gap, JS heap. */
async function measured(fn) {
  const longtasks = globalThis.__pagePerf?.longtasks ?? [];
  const firstIdx = longtasks.length;
  let last = performance.now();
  let maxGap = 0;
  let beats = 0;
  const hb = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    beats += 1;
  }, 16);
  const heap0 = performance.memory ? performance.memory.usedJSHeapSize : null;
  const t0 = performance.now();
  try {
    const value = await fn();
    const t1 = performance.now();
    maxGap = Math.max(maxGap, t1 - last);
    // Long tasks are reported after they end; yield once so the observer delivers the last one.
    await new Promise((r) => setTimeout(r, 60));
    const inWindow = longtasks.slice(firstIdx).filter((e) => e.startTime < t1 && e.startTime + e.duration > t0);
    return {
      ok: true,
      value,
      ms: t1 - t0,
      longTasks: {
        count: inWindow.length,
        totalMs: inWindow.reduce((a, e) => a + e.duration, 0),
        maxMs: inWindow.reduce((a, e) => Math.max(a, e.duration), 0),
      },
      heartbeat: { intervalMs: 16, beats, maxGapMs: maxGap },
      heapUsedBefore: heap0,
      heapUsedAfter: performance.memory ? performance.memory.usedJSHeapSize : null,
    };
  } catch (e) {
    return { ok: false, error: errInfo(e), ms: performance.now() - t0 };
  } finally {
    clearInterval(hb);
  }
}

async function gasDetails(gasEstimate) {
  const fee = await state.provider.getFeeData();
  return { evmGasType: EVMGasType.Type2, gasEstimate, maxFeePerGas: fee.maxFeePerGas, maxPriorityFeePerGas: fee.maxPriorityFeePerGas };
}

async function signAndSend(signer, transaction) {
  const populated = await signer.populateTransaction({
    to: transaction.to, data: transaction.data, value: transaction.value ?? 0n, gasLimit: transaction.gasLimit,
    maxFeePerGas: transaction.maxFeePerGas, maxPriorityFeePerGas: transaction.maxPriorityFeePerGas, type: 2, chainId: 31337n,
  });
  const raw = await signer.signTransaction(populated);
  const sent = await state.provider.broadcastTransaction(raw);
  const r = await sent.wait();
  return { hash: r.hash, status: r.status, gasUsed: r.gasUsed.toString(), blockNumber: r.blockNumber };
}

const api = {
  sdkInfo: () => ({
    hardhat: { chainId: NETWORK_CONFIG[NETWORK].chain.id, proxy: NETWORK_CONFIG[NETWORK].proxyContract, poi: NETWORK_CONFIG[NETWORK].poi ?? null },
    webAssembly: typeof WebAssembly,
  }),

  /** startRailgunEngine (level-js DB, IndexedDB artifact store, loopback POI sentinel) + loadProvider. */
  init: (o) => measured(async () => {
    const cfg = NETWORK_CONFIG[NETWORK];
    if (cfg.chain.id !== 31337) throw new Error('unexpected Hardhat chain id');
    if (getAddress(cfg.proxyContract) !== getAddress(o.expectedProxy)) throw new Error('deployed proxy differs from shared-models Hardhat proxyContract');
    if (cfg.poi !== undefined) throw new Error('Hardhat config unexpectedly requires POI');
    cfg.supportsV3 = false; // same in-process override as ../src/engine.mjs: only V2 contracts exist on the local chain
    W.setLoggers((m) => state.logs.push(String(m).slice(0, 300)), (e) => state.logs.push(`ERROR ${msg(e).slice(0, 300)}`));
    state.provider = new JsonRpcProvider(o.rpcUrl, 31337, { staticNetwork: true, cacheTimeout: -1 });
    const t0 = performance.now();
    await W.startRailgunEngine(o.walletSource ?? 'ghostpaybrowser', new LevelJS(`rg-engine-${o.runId}`), false, idbArtifactStore(`rg-artifacts-${o.runId}`),
      false, false, [o.poiUrl], undefined, false);
    W.getProver().setSnarkJSGroth16(groth16);
    const t1 = performance.now();
    const { feesSerialized } = await W.loadProvider({ chainId: 31337, providers: [{ provider: o.rpcUrl, priority: 1, weight: 2, stallTimeout: 2500 }] }, NETWORK, 2000);
    const t2 = performance.now();
    return { engineStartMs: t1 - t0, loadProviderMs: t2 - t1, fees: feesSerialized };
  }),

  createWallet: (label) => measured(async () => {
    const mnemonic = Mnemonic.fromEntropy(randomBytes(16)).phrase; // SYNTHETIC, page memory only
    const encryptionKey = hexlify(randomBytes(32)).slice(2); // SYNTHETIC, page memory only
    const info = await W.createRailgunWallet(encryptionKey, mnemonic, { [NETWORK]: 0 });
    state.wallets.set(label, { id: info.id, railgunAddress: info.railgunAddress, encryptionKey });
    return { railgunAddressPrefix: `${info.railgunAddress.slice(0, 8)}...` };
  }),

  createEOA: (label) => {
    const w = Wallet.createRandom().connect(state.provider); // SYNTHETIC key, page memory only
    state.eoas.set(label, w);
    return w.address;
  },

  fetchArtifacts: (nullifiers, commitments) => measured(async () => {
    const before = state.artifactStoreBytes;
    await W.getArtifacts({ nullifiers: new Array(nullifiers).fill(0n), commitmentsOut: new Array(commitments).fill(0n) });
    return { storedBytes: state.artifactStoreBytes - before };
  }),

  shield: ({ eoa, token, amount, wallet }) => measured(async () => {
    const signer = state.eoas.get(eoa);
    const proxy = NETWORK_CONFIG[NETWORK].proxyContract;
    const erc20 = new Contract(token, ['function approve(address,uint256) returns (bool)'], signer);
    await (await erc20.approve(proxy, BigInt(amount))).wait();
    const shieldPrivateKey = keccak256(await signer.signMessage(W.getShieldPrivateKeySignatureMessage()));
    const recipients = [{ tokenAddress: token, amount: BigInt(amount), recipientAddress: state.wallets.get(wallet).railgunAddress }];
    const { transaction } = await W.populateShield(TXID_VERSION, NETWORK, shieldPrivateKey, recipients, [], await gasDetails(1_000_000n));
    if (getAddress(transaction.to) !== getAddress(proxy)) throw new Error('populateShield targets an unexpected contract');
    return signAndSend(signer, transaction);
  }),

  scan: (labels) => measured(async () => {
    await W.refreshBalances(NETWORK_CONFIG[NETWORK].chain, labels.map((l) => state.wallets.get(l).id));
  }),

  balance: async ({ wallet, token, expect, timeoutMs = 30_000 }) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = await W.balanceForERC20Token(TXID_VERSION, W.walletForID(state.wallets.get(wallet).id), NETWORK, token, true);
      if (expect === undefined || v.toString() === String(expect) || Date.now() > deadline) return v.toString();
      await new Promise((r) => setTimeout(r, 250));
    }
  },

  /** Real 01x02 transfer proof (with change) via the SDK; `mode` selects main-thread or worker snarkjs. Nothing is sent. */
  proveTransfer: async ({ from, to, token, amount, mode }) => {
    state.proveMode = mode;
    state.lastFullProve = null;
    const w = state.wallets.get(from);
    const recipients = [{ tokenAddress: token, amount: BigInt(amount), recipientAddress: state.wallets.get(to).railgunAddress }];
    const est = await measured(async () => (await W.gasEstimateForUnprovenTransfer(TXID_VERSION, NETWORK, w.id, w.encryptionKey, undefined, recipients, [], await gasDetails(0n), undefined, true)).gasEstimate);
    if (!est.ok) return { estimate: est };
    const progress = [];
    const tp = performance.now();
    const proof = await measured(() => W.generateTransferProof(TXID_VERSION, NETWORK, w.id, w.encryptionKey, false, undefined, recipients, [], undefined, true, undefined,
      (p) => progress.push([Math.round(performance.now() - tp), Math.round(p)])));
    proof.fullProve = state.lastFullProve;
    proof.sdkProgressCallback = progress;
    if (!proof.ok) return { estimate: { ...est, value: est.value.toString() }, proof };
    const populated = await W.populateProvedTransfer(TXID_VERSION, NETWORK, w.id, false, undefined, recipients, [], undefined, true, undefined, await gasDetails(est.value));
    state.lastPopulated = populated.transaction;
    return { estimate: { ...est, value: est.value.toString() }, proof, nullifiers: populated.nullifiers.length, to: populated.transaction.to };
  },

  submitLast: ({ eoa }) => measured(() => signAndSend(state.eoas.get(eoa), state.lastPopulated)),

  stats: () => ({
    logs: state.logs.slice(-40),
    errorLogs: state.logs.filter((l) => l.startsWith('ERROR')).slice(-20),
    artifactStoreBytes: state.artifactStoreBytes,
    heap: performance.memory ? { used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize, limit: performance.memory.jsHeapSizeLimit } : null,
  }),

  shutdown: async () => {
    try {
      await W.unloadProvider(NETWORK);
    } catch {
      // already gone
    }
    await W.stopRailgunEngine();
    state.worker?.terminate();
    state.wallets.clear();
    state.eoas.clear();
    return true;
  },
};

globalThis.__rg = api;
export default api;
