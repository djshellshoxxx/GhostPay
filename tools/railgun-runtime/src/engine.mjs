// SDK lifecycle in the worker: network settings, start order, the one wallet, and scans that must prove themselves.
import * as W from '@railgun-community/wallet';
import * as E from '@railgun-community/engine';
import * as SM from '@railgun-community/shared-models';
import MemDown from 'memdown';
import { Mnemonic } from 'ethers';
import { CHAIN_ID, RuntimeError } from './protocol.mjs';
import { installProver } from './prover.mjs';

export const NETWORK = SM.NetworkName.Hardhat;
export const TXID_VERSION = SM.TXIDVersion.V2_PoseidonMerkle;
export const CHAIN = Object.freeze({ type: 0, id: CHAIN_ID });
/** The runtime scans on request only. The SDK wants an interval, so it gets a long one. */
const POLL_MS = 3_600_000;
const SCAN_ATTEMPTS = 3;
/** Longer than the 250 ms for which ethers shares the result of an identical request, also a failed one. */
const SCAN_RETRY_MS = 300;
const CHECKPOINT_MS = 25;
/** Database keys of wallet records: `wallet` and the wallet id, each as 64 hex. */
const WALLET_KEY = /^0{52}77616c6c6574:([0-9a-f]{64})$/;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** JSON-RPC over the guarded fetch. Any failure is `rpc`. */
export function createRpc(url) {
  let id = 0;
  return async (method, params = []) => {
    try {
      id += 1;
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), cache: 'no-store' });
      const body = r.ok ? await r.json() : null;
      if (body !== null && body.jsonrpc === '2.0' && body.id === id && body.error === undefined && body.result !== undefined) return body.result;
    } catch {
      // reported below
    }
    throw new RuntimeError('rpc', method);
  };
}

/** The proxy that the SDK will use for this chain. The SDK takes it from its own table, not from the app. */
export const sdkProxy = () => SM.NETWORK_CONFIG[NETWORK].proxyContract.toLowerCase();

/** Refuses another chain, another proxy address, or an address without code. */
export async function checkChain(rpc, proxy) {
  if (Number(await rpc('eth_chainId')) !== CHAIN_ID) throw new RuntimeError('wrong-chain');
  if (proxy !== sdkProxy()) throw new RuntimeError('proxy-mismatch', 'not the proxy of the SDK');
  const code = await rpc('eth_getCode', [proxy, 'latest']);
  if (typeof code !== 'string' || !/^0x[0-9a-f]{2,}$/i.test(code)) throw new RuntimeError('proxy-mismatch', 'no code');
}

const decodeSeed = (buffer) => {
  let text = '';
  const bytes = new Uint8Array(buffer);
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (Mnemonic.fromPhrase(text).phrase !== text) text = '';
  } catch {
    text = '';
  } finally {
    bytes.fill(0);
  }
  if (text === '') throw new RuntimeError('bad-mnemonic');
  return text;
};

/** Address of a seed. Uses a throwaway in-memory database, so nothing reaches the store. */
async function addressOf(mnemonic) {
  const key = E.ByteUtils.randomHex(32);
  const wallet = await E.RailgunWallet.fromMnemonic(new E.Database(new MemDown()), key, mnemonic, 0, undefined, W.getProver());
  return wallet.getAddress();
}
export const deriveAddress = (buffer) => addressOf(decodeSeed(buffer));

/**
 * Starts the SDK over an authenticated store.
 * @param {{rpcUrl: string, rpc: ReturnType<typeof createRpc>, deploymentBlock: number, store: object, source: object}} o
 */
export async function startEngine({ rpcUrl, rpc, deploymentBlock, store, source }) {
  const cfg = SM.NETWORK_CONFIG[NETWORK];
  if (cfg.chain.id !== CHAIN_ID || cfg.poi !== undefined) throw new RuntimeError('fatal', 'unexpected network settings');
  cfg.supportsV3 = false;
  cfg.deploymentBlock = deploymentBlock;
  const deny = async () => { throw new RuntimeError('fatal', 'the artifact store is off'); };
  await W.startRailgunEngine('ghostpay', store.leveldown, false, new W.ArtifactStore(deny, deny, async () => false), false, false, []);
  const engine = W.getEngine();
  engine.quickSyncEvents = async () => ({ commitmentEvents: [], unshieldEvents: [], nullifierEvents: [] });
  engine.quickSyncRailgunTransactionsV2 = async () => [];
  await installProver(W.getProver(), source);

  /** State of the running scan: progress sink, and whether the SDK reported an incomplete one. */
  let onScan = null;
  let incomplete = false;
  W.setOnUTXOMerkletreeScanCallback(({ scanStatus, progress }) => {
    if (scanStatus === SM.MerkletreeScanStatus.Incomplete) incomplete = true;
    onScan?.(progress);
  });
  try {
    await W.loadProvider({ chainId: CHAIN_ID, providers: [{ provider: rpcUrl, priority: 1, weight: 2, stallTimeout: 2500 }] }, NETWORK, POLL_MS);
  } catch {
    throw new RuntimeError('rpc', 'provider');
  }

  let wallet = null;
  const storedId = () => {
    for (const k of store.keys()) {
      const m = WALLET_KEY.exec(k);
      if (m !== null) return m[1];
    }
    return null;
  };
  const current = () => {
    if (wallet === null) throw new RuntimeError('wallet-missing');
    return W.fullWalletForID(wallet);
  };
  /** Loads the stored wallet through the wallet package, which attaches its listeners only on a load. */
  const load = async (expected) => {
    const id = storedId();
    if (id === null) throw new RuntimeError('wallet-missing');
    if (wallet !== null) W.unloadWalletByID(wallet);
    wallet = null;
    const { railgunAddress } = await W.loadWalletByID(store.walletKey, id, false);
    if (railgunAddress !== expected) {
      W.unloadWalletByID(id);
      throw new RuntimeError('wallet-mismatch');
    }
    wallet = id;
    return railgunAddress;
  };
  /**
   * The engine call takes the plain block number. The wallet package call would turn it into a tree position list of
   * many megabytes.
   */
  const write = async (mnemonic, creationBlock) => {
    if (storedId() !== null) throw new RuntimeError('wallet-exists');
    if (creationBlock > Number(await rpc('eth_blockNumber'))) throw new RuntimeError('bad-request', 'creation block is ahead of the chain');
    const address = await addressOf(mnemonic);
    const made = await engine.createWalletFromMnemonic(store.walletKey, mnemonic, 0, { [CHAIN.type]: { [CHAIN.id]: creationBlock } });
    W.unloadWalletByID(made.id);
    return load(address);
  };

  const lastSyncedBlock = async () => {
    const v = await engine.getLastSyncedBlock(TXID_VERSION, CHAIN);
    return v === undefined || v === null ? null : Number(v);
  };
  const tree = () => engine.getUTXOMerkletree(TXID_VERSION, CHAIN);
  /** Whether the wallet decrypted every leaf that the engine holds. */
  const caughtUp = async () => {
    const details = await current().getWalletDetails(TXID_VERSION, CHAIN);
    const latest = await tree().getLatestTreeAndIndex();
    for (let t = 0; t <= latest.tree; t++) if ((details.treeScannedHeights[t] ?? 0) < await tree().getTreeLength(t)) return false;
    return true;
  };
  const idle = async () => { while (tree().isScanning === true) await pause(50); };

  /**
   * Scans to the head that was read before the scan. The SDK reports a failed scan only as an event, so success needs
   * all of: no such event, the engine at or above that head, the wallet caught up, and a store without a failure.
   * @param {{onProgress?: (fraction: number) => void, onBlock?: (block: number) => void}} o
   */
  async function scan({ onProgress, onBlock } = {}) {
    current();
    const head = Number(await rpc('eth_blockNumber'));
    for (let attempt = 0; attempt < SCAN_ATTEMPTS; attempt++) {
      if (attempt > 0) await pause(SCAN_RETRY_MS);
      await idle();
      incomplete = false;
      onScan = onProgress ?? null;
      let seen = -1;
      let watching = onBlock !== undefined;
      const watch = (async () => {
        while (watching) {
          const b = await lastSyncedBlock();
          if (b !== null && b > seen) {
            await store.flush(); // report only what is on disk
            if (store.failed() !== null) return;
            seen = b;
            onBlock(b);
          }
          await pause(CHECKPOINT_MS);
        }
      })();
      let failed = false;
      try {
        await W.refreshBalances(CHAIN, [wallet]);
        await idle();
      } catch {
        failed = true;
      } finally {
        watching = false;
        onScan = null;
        await watch.catch(() => { failed = true; });
      }
      await store.flush();
      const last = failed || incomplete ? null : await lastSyncedBlock();
      if (last !== null && last >= head && store.failed() === null && await caughtUp()) {
        await store.setMeta({ scannedAt: Math.floor(Date.now() / 1000) });
        onProgress?.(1);
        onBlock?.(last);
        return last;
      }
    }
    throw new RuntimeError('sync-incomplete');
  }

  return {
    rpc, store, source, current, scan, lastSyncedBlock, caughtUp,
    walletId: () => { current(); return wallet; },
    walletKey: store.walletKey,
    hasWallet: () => storedId() !== null,
    loaded: () => wallet !== null,
    load,
    async create(creationBlock) {
      const mnemonic = Mnemonic.fromEntropy(crypto.getRandomValues(new Uint8Array(16))).phrase;
      const address = await write(mnemonic, creationBlock);
      return { address, mnemonic: new TextEncoder().encode(mnemonic).buffer };
    },
    async importSeed({ mnemonic: buffer, creationBlock, expectedAddress }) {
      const mnemonic = decodeSeed(buffer);
      if (expectedAddress !== null && await addressOf(mnemonic) !== expectedAddress) throw new RuntimeError('wallet-mismatch');
      return write(mnemonic, creationBlock);
    },
    /** Block from which this wallet is decrypted: its stored creation block. */
    scannedFrom: () => Number(current().creationBlockNumbers?.[CHAIN.type]?.[CHAIN.id] ?? 0),
    async stop() {
      await W.unloadProvider(NETWORK).catch(() => {});
      await W.stopRailgunEngine().catch(() => {});
    },
  };
}
