// Restartable RAILGUN engine lifecycle for the port qualification (local anvil 31337 only).
//
// Differences from engine.mjs startLocalEngine (which stays untouched for the phase-1 E2E):
// - the engine database (a memdown LevelDOWN) is injected, so a test can reload the engine over the SAME storage
//   (no loss) or over a FRESH store (storage loss / "wiped DB");
// - the RPC provider is optional, so the engine can run without any network (offline address derivation);
// - the polling interval is long by default, so scans happen only when the port asks for them.
// Secrets (synthetic mnemonic, BIP39 password, engine encryption key) live in closures of a wallet handle and are
// never returned, logged or serialised.
// R1 port contracts:
// - RG-PRIV-02: engine 9.9.1 writes decrypted notes with plain db.put; the engine DB here MUST be in-memory (memdown),
//   so nothing decrypted reaches disk. startPortEngine refuses any other store.
// - W6S-06 / W6-CRYPTO-06: the prover's artifact getter is wrapped so the SHA-256 of the exact zkey/wasm bytes handed
//   to the prover is recorded at load time (cache hits included; upstream does not re-validate cached artifacts).
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { Mnemonic, getAddress, hexlify, randomBytes } from 'ethers';
import walletSdk from '@railgun-community/wallet';
import sharedModels from '@railgun-community/shared-models';
import MemDown from 'memdown';
import * as snarkjs from 'snarkjs';
import { createArtifactStore, NETWORK, TXID_VERSION } from './engine.mjs';

const require = createRequire(import.meta.url);
const engineLib = require('@railgun-community/engine');
const {
  startRailgunEngine, stopRailgunEngine, loadProvider, unloadProvider, getProver, setLoggers, getEngine,
  createRailgunWallet, loadWalletByID, walletForID,
} = walletSdk;
const { NETWORK_CONFIG } = sharedModels;

export { NETWORK, TXID_VERSION };
export const CHAIN = Object.freeze({ type: 0, id: 31337 });

const state = { running: false, storage: null, sentinel: null, poiRequests: [], logs: [], rpcUrl: null };

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const shapeOf = (n, m) => `${String(n).padStart(2, '0')}x${String(m).padStart(2, '0')}`;

/**
 * Wraps an engine ArtifactGetter: every `getArtifacts(publicInputs)` (in-memory cache hit, store read or download)
 * records SHA-256 of the zkey and wasm bytes it returns, with the vkey object, per shape, with a sequence number.
 * The returned artifacts are the very objects the base getter produced (no copy, no re-read from disk).
 */
let loadSeq = 0; // module-wide: monotonic across engine restarts
export function recordingArtifactGetter(base) {
  const latest = new Map();
  const getter = {
    ...base,
    getArtifacts: async (publicInputs) => {
      const a = await base.getArtifacts(publicInputs);
      const shape = shapeOf(publicInputs.nullifiers.length, publicInputs.commitmentsOut.length);
      if (!a || a.zkey === undefined || a.zkey === null) throw new Error(`artifact ${shape} has no zkey bytes`);
      if (a.wasm === undefined || a.wasm === null) throw new Error(`artifact ${shape} has no wasm bytes (native/dat prover is not supported by this port)`);
      loadSeq += 1;
      latest.set(shape, Object.freeze({ shape, zkeySha256: sha256(a.zkey), wasmSha256: sha256(a.wasm), vkey: a.vkey, seq: loadSeq }));
      return a;
    },
  };
  return { getter, latest: (shape) => latest.get(shape) ?? null, seq: () => loadSeq };
}

let recorder = null;
/** Artifact loads recorded by the getter installed on the running engine's prover (see startPortEngine). */
export const artifactLoads = Object.freeze({
  latest: (shape) => (recorder === null ? null : recorder.latest(shape)),
  seq: () => loadSeq,
});

/** Local engine storage: one memdown store plus port metadata that lives "next to" the DB (lost with it). */
export function createLocalStorage(label = 'store') {
  return { label, leveldown: new MemDown(), meta: { scannedAt: null, walletIds: [] } };
}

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

/** Same in-process Hardhat adjustment as engine.mjs (S1): V3 off, proxy must be the deployed one, no POI. */
function applyHardhatOverrides(expectedProxy) {
  const cfg = NETWORK_CONFIG[NETWORK];
  if (cfg.chain.id !== 31337) throw new Error('unexpected Hardhat chain id');
  if (expectedProxy && getAddress(cfg.proxyContract) !== getAddress(expectedProxy)) throw new Error('deployed proxy differs from shared-models Hardhat proxyContract');
  if (cfg.poi !== undefined) throw new Error('Hardhat config unexpectedly requires POI');
  cfg.supportsV3 = false;
}

/**
 * Start the engine over `storage`. With `rpcUrl` null the engine has no provider (offline).
 * @returns {Promise<{startMs:number, loadProviderMs:number|null}>}
 */
export async function startPortEngine({ storage, artifactDir, rpcUrl = null, expectedProxy, pollingInterval = 3_600_000, debug = false }) {
  // RG-PRIV-02: only an in-memory store (nothing decrypted is ever written to disk).
  if (storage === null || typeof storage !== 'object' || !(storage.leveldown instanceof MemDown)) throw new Error('engine DB must be in-memory (memdown): engine 9.9.1 stores decrypted notes unencrypted (RG-PRIV-02)');
  if (state.running) throw new Error('port engine already running');
  applyHardhatOverrides(expectedProxy);
  setLoggers((m) => state.logs.push(String(m).slice(0, 300)), (e) => state.logs.push(`ERROR ${String(e?.message ?? e).slice(0, 300)}`));
  if (debug) setLoggers(console.log, console.error);
  await mkdir(artifactDir, { recursive: true });
  state.sentinel ??= await startPoiSentinel();
  const t0 = performance.now();
  await startRailgunEngine('ghostpayport', storage.leveldown, debug, createArtifactStore(artifactDir), false, false, [state.sentinel.url], undefined, false);
  getProver().setSnarkJSGroth16(snarkjs.groth16);
  const prover = getProver();
  recorder = recordingArtifactGetter(prover.artifactGetter);
  prover.artifactGetter = recorder.getter;
  state.running = true;
  state.storage = storage;
  const startMs = Math.round(performance.now() - t0);
  let loadProviderMs = null;
  if (rpcUrl !== null) loadProviderMs = await attachProvider(rpcUrl, pollingInterval);
  return { startMs, loadProviderMs };
}

/** Load the chain provider into a running engine (separate so offline-then-online can be shown). */
export async function attachProvider(rpcUrl, pollingInterval = 3_600_000) {
  const t0 = performance.now();
  await loadProvider({ chainId: 31337, providers: [{ provider: rpcUrl, priority: 1, weight: 2, stallTimeout: 2500 }] }, NETWORK, pollingInterval);
  state.rpcUrl = rpcUrl;
  return Math.round(performance.now() - t0);
}

/** Stop the engine (closes the DB; a memdown store keeps its data and can be reopened). */
export async function stopPortEngine() {
  if (!state.running) return;
  if (state.rpcUrl !== null) {
    try {
      await unloadProvider(NETWORK);
    } catch {
      // provider may already be gone
    }
  }
  await stopRailgunEngine();
  state.running = false;
  state.storage = null;
  state.rpcUrl = null;
}

/** Final teardown: engine, sentinel and snarkjs worker threads. */
export async function shutdownPortEngine() {
  await stopPortEngine();
  if (state.sentinel) await new Promise((r) => state.sentinel.server.close(r));
  state.sentinel = null;
  const curve = globalThis.curve_bn128;
  if (curve && typeof curve.terminate === 'function') {
    await curve.terminate();
    globalThis.curve_bn128 = null;
  }
}

export const portEngineRunning = () => state.running;
export const currentStorage = () => state.storage;
export const poiSentinelRequests = () => state.poiRequests.map((r) => ({ ...r }));
export const engineLogs = () => [...state.logs];

/** Creation block the engine stored for `walletId` on 31337 (null when none): where its decryption starts. */
export function walletCreationBlock(walletId) {
  const v = walletForID(walletId).creationBlockNumbers?.[CHAIN.type]?.[CHAIN.id];
  return v === undefined || v === null ? null : Number(v);
}

/**
 * First and last block of the notes and transactions of `walletId` as the engine found them, and the block its scan
 * started from; null without any. The same answer as `engine.activity` of tools/railgun-runtime.
 */
export async function walletActivity(walletId) {
  const wallet = walletForID(walletId);
  const blocks = [...await wallet.TXOs(TXID_VERSION, CHAIN), ...await wallet.getTransactionHistory(CHAIN, undefined)].map((x) => x.blockNumber).filter(Number.isSafeInteger);
  if (blocks.length === 0) return null;
  const [firstBlock, lastBlock] = [Math.min(...blocks), Math.max(...blocks)];
  return { firstBlock, lastBlock, scannedFromBlock: Math.min(walletCreationBlock(walletId) ?? 0, firstBlock) };
}

/** Highest block whose RAILGUN events the engine's UTXO merkletree holds (engine-private getter; read only). */
export async function lastSyncedBlock() {
  const v = await getEngine().getLastSyncedBlock(TXID_VERSION, CHAIN);
  return v === undefined || v === null ? null : Number(v);
}

export const isScanning = () => {
  try {
    return getEngine().getUTXOMerkletree(TXID_VERSION, CHAIN).isScanning === true;
  } catch {
    return false;
  }
};

/** Whether `walletId` has decrypted every leaf the engine's merkletree holds (wallet treeScannedHeights vs tree lengths). */
export async function walletCaughtUp(walletId) {
  const mt = getEngine().getUTXOMerkletree(TXID_VERSION, CHAIN);
  const wallet = walletForID(walletId);
  const details = await wallet.getWalletDetails(TXID_VERSION, CHAIN);
  const { tree } = await mt.getLatestTreeAndIndex();
  for (let t = 0; t <= tree; t++) {
    const len = await mt.getTreeLength(t);
    if ((details.treeScannedHeights[t] ?? 0) < len) return false;
  }
  return true;
}

/**
 * Wallet handle over a SYNTHETIC mnemonic. The mnemonic, BIP39 password and engine encryption key stay in this
 * closure; `toJSON`/inspection reveal nothing. `index` is the RAILGUN derivation index.
 */
export function createWalletHandle({ mnemonic = Mnemonic.fromEntropy(randomBytes(16)).phrase, password = '', index = 0, encryptionKey = hexlify(randomBytes(32)).slice(2) } = {}) {
  let id = null;
  const pw = password === '' ? undefined : password;
  const handle = {
    get id() {
      return id;
    },
    index,
    usesPassword: password !== '',
    /** Chain-agnostic 0zk address derived with no engine, no provider and no DB write (upstream RailgunWallet key derivation). */
    async deriveAddressOffline() {
      const db = new engineLib.Database(new MemDown());
      // RailgunWallet.createWallet derives the viewing/spending keys from the mnemonic; it does not write to `db`.
      const w = await engineLib.RailgunWallet.createWallet('offline-derivation', db, mnemonic, password, index, undefined, undefined);
      return w.getAddress();
    },
    /** createRailgunWallet with a creation block for 31337 (writes the encrypted wallet to the engine DB). */
    async create(creationBlock) {
      const info = await createRailgunWallet(encryptionKey, mnemonic, creationBlock === null ? undefined : { [NETWORK]: creationBlock }, index, pw);
      id = info.id;
      return { id: info.id, railgunAddress: info.railgunAddress };
    },
    /** loadWalletByID (throws if the engine DB does not hold the wallet). */
    async load(walletId = id) {
      const info = await loadWalletByID(encryptionKey, walletId, false, pw);
      id = info.id;
      return { id: info.id, railgunAddress: info.railgunAddress };
    },
    /** SDK calls that need the key get it through this function only. */
    withKey: (fn) => fn(encryptionKey),
    /** A different handle over the same mnemonic with other derivation inputs (wrong password / index tests). */
    variant: (o) => createWalletHandle({ mnemonic, password: o.password ?? password, index: o.index ?? index, encryptionKey }),
    toJSON: () => '[synthetic wallet handle: secrets withheld]',
    [Symbol.for('nodejs.util.inspect.custom')]: () => '[synthetic wallet handle: secrets withheld]',
  };
  return Object.freeze(handle);
}

export { engineLib, getEngine, walletForID };
