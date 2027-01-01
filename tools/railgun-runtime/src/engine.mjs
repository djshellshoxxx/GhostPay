// SDK lifecycle in the worker: network settings, start order, the one wallet, and scans that must prove themselves.
import * as W from '@railgun-community/wallet';
import * as E from '@railgun-community/engine';
import * as SM from '@railgun-community/shared-models';
import MemDown from 'memdown';
import { Interface, Mnemonic, toBeHex, toQuantity } from 'ethers';
import { CHAIN_ID, RuntimeError } from './protocol.mjs';
import { installProver } from './prover.mjs';
import { createScan } from './scan.mjs';

export const NETWORK = SM.NetworkName.Hardhat;
export const TXID_VERSION = SM.TXIDVersion.V2_PoseidonMerkle;
export const CHAIN = Object.freeze({ type: 0, id: CHAIN_ID });
/** The runtime scans on request only. The SDK wants an interval, so it gets a long one. */
const POLL_MS = 3_600_000;
/** Database keys of wallet records: `wallet` and the wallet id, each as 64 hex. */
const WALLET_KEY = /^0{52}77616c6c6574:([0-9a-f]{64})$/;
const RAILGUN = new Interface(E.ABIRailgunSmartWallet);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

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
 * @param {{rpcUrl: string, rpc: ReturnType<typeof import('./rpc.mjs').createRpc>, deploymentBlock: number, store: object, source: object}} o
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

  /** Hears the events of the running scan. */
  let handlers = null;
  W.setOnUTXOMerkletreeScanCallback(({ scanStatus, progress }) => {
    if (scanStatus === SM.MerkletreeScanStatus.Incomplete) handlers?.onIncomplete();
    handlers?.onProgress(progress);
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

  const tree = () => engine.getUTXOMerkletree(TXID_VERSION, CHAIN);
  const sdk = {
    refresh: () => W.refreshBalances(CHAIN, [wallet]),
    rescan: () => W.rescanFullUTXOMerkletreesAndWallets(CHAIN, [wallet]),
    idle: async () => { while (tree().isScanning === true) await pause(50); },
    listen: (h) => { handlers = h; },
    lastSyncedBlock: async () => {
      const v = await engine.getLastSyncedBlock(TXID_VERSION, CHAIN);
      return v === undefined || v === null ? null : Number(v);
    },
    forgetCursor: () => engine.setLastSyncedBlock(TXID_VERSION, CHAIN, 0),
    caughtUp: async () => {
      const details = await current().getWalletDetails(TXID_VERSION, CHAIN);
      const latest = await tree().getLatestTreeAndIndex();
      for (let t = 0; t <= latest.tree; t++) if ((details.treeScannedHeights[t] ?? 0) < await tree().getTreeLength(t)) return false;
      return true;
    },
    /**
     * The contract knows how many notes exist and which are spent. `leaves`: a deposit or transfer is missing here.
     * `spent`: a note counts as unspent here and is spent on chain. The contract knows the size of its newest tree only.
     * An older tree has about 65,536 notes, more than STORE_LIMITS allows. So with a second tree, notes are missing here.
     */
    compare: async (block) => {
      const read = async (name, args = []) => {
        const data = await rpc('eth_call', [{ to: sdkProxy(), data: RAILGUN.encodeFunctionData(name, args) }, toQuantity(block)]);
        return RAILGUN.decodeFunctionResult(name, data)[0];
      };
      const latest = await tree().getLatestTreeAndIndex();
      const root = await tree().getRoot(latest.tree);
      const [number, leaves, onChain] = await Promise.all([read('treeNumber'), read('nextLeafIndex'), read('merkleRoot')]);
      if (Number(number) !== 0 || latest.tree !== 0 || Number(leaves) !== latest.index + 1 || BigInt(onChain) !== E.ByteUtils.hexToBigInt(root)) return 'leaves';
      const unspent = (await current().TXOs(TXID_VERSION, CHAIN)).filter((x) => x.spendtxid === false);
      const spent = await Promise.all(unspent.map((x) => read('nullifiers', [x.tree, toBeHex(E.ByteUtils.hexToBigInt(x.nullifier), 32)])));
      return spent.includes(true) ? 'spent' : 'equal';
    },
  };
  const scanToHead = createScan({ headBlock: async () => Number(await rpc('eth_blockNumber')), sdk, store });
  const scan = async (o) => {
    current();
    return scanToHead(o);
  };

  return {
    rpc, store, source, current, scan,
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
