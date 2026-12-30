// Test-only helpers for src/recovery (excluded from coverage by vitest.config.ts). SYNTHETIC data only: the 0zk
// strings below match the address alphabet and length but are not derived from any key or seed phrase.
import { createHash } from 'node:crypto';
import { SettlementError } from '@ghostpay/settlement-provider';
import { railgunAbi } from '@ghostpay/external-pools-railgun';
import { encodeAbiParameters, encodeEventTopics, keccak256, type Hex } from 'viem';
import type { InventoryInput, InventoryIntent } from './inventory.js';
import type { LocalEngineState, NullifierEvidence, RailgunRestorePort, ReceiptEvidence, ReceiptLog } from './restore.js';
import { RailgunRecoveryError } from './errors.js';

const ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

/** Synthetic 127-character 0zk string (format only; not a real address). */
export function syntheticAddress(seed: number): string {
  let s = '';
  let x = seed >>> 0;
  for (let i = 0; i < 123; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    s += ALPHABET[(x >>> 16) % 32];
  }
  return `0zk1${s}`;
}

/** Independent reference digest (node:crypto) for cross-checking the WebCrypto path. */
export const nodeSha256 = (text: string): string => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
export const fingerprintOf = (address: string): string => nodeSha256(`ghostpay.railgun-wallet-fingerprint/v1\n${address}`);

export const hex64 = (n: number): string => n.toString(16).padStart(64, '0');
export const digestN = (n: number): string => `sha256:${hex64(n)}`;
export const txN = (n: number): string => `0x${hex64(n)}`;

export const ADDRESS_A = syntheticAddress(1);
export const ADDRESS_B = syntheticAddress(2);

/** Synthetic RAILGUN proxy of the fake chain (the captured anvil proxy address, lowercase). */
export const PROXY = '0x610178da211fef7d417bc0e6fed39f05609ad788';
export const TOKEN_ADDR = '0x9a9f2ccfde556a7e9ff0848998aa4a0cfd8863ae';
export const PROXIES: Readonly<Record<number, string>> = Object.freeze({ 31337: PROXY, 11155111: PROXY, 84532: PROXY });

const NULLIFIED_ABI = [{ type: 'event', name: 'Nullified', anonymous: false, inputs: [{ name: 'treeNumber', type: 'uint16', indexed: false }, { name: 'nullifier', type: 'bytes32[]', indexed: false }] }] as const;
const SHIELD_EVENT = railgunAbi.find((x) => x.type === 'event' && x.name === 'Shield')!;

/** A `Nullified(uint16,bytes32[])` log as an RPC returns it (encoded independently of the decoder under test). */
export function nullifiedLog(treeNumber: number, nullifiers: readonly string[], address = PROXY): ReceiptLog {
  return { address, topics: encodeEventTopics({ abi: NULLIFIED_ABI, eventName: 'Nullified' }) as string[], data: encodeAbiParameters(NULLIFIED_ABI[0].inputs, [treeNumber, nullifiers as Hex[]]) };
}

/** A `Shield` log carrying one commitment with note public key `npk`. */
export function shieldLog(npk: string, address = PROXY): ReceiptLog {
  const inputs = (SHIELD_EVENT as { inputs: readonly { type: string; components?: unknown }[] }).inputs;
  const data = encodeAbiParameters(inputs as never, [3n, 0n, [{ npk, token: { tokenType: 0, tokenAddress: TOKEN_ADDR, tokenSubID: 0n }, value: 1000n }],
    [{ encryptedBundle: [txN(1), txN(2), txN(3)], shieldKey: txN(4) }], [0n]] as never);
  return { address, topics: [...encodeEventTopics({ abi: [SHIELD_EVENT], eventName: 'Shield' })] as string[], data };
}

/** Synthetic calldata `0xd8ae136a` + n, and its keccak256 (what the journal records as `txKeccak`). */
export const inputN = (n: number): string => `0xd8ae136a${hex64(n)}`;
export const keccakN = (n: number): string => keccak256(inputN(n) as Hex);

export type ReceiptOver = Partial<{ to: string | null; input: string; logs: readonly ReceiptLog[] }>;
/** Receipt of a spend whose calldata is `inputN(n)` sent to the proxy, emitting `Nullified` for the given nullifiers. */
export function spendReceipt(status: 'success' | 'reverted', blockNumber: number, n: number, nullifiers: readonly string[], over: ReceiptOver = {}): ReceiptEvidence {
  return { status, blockNumber, to: PROXY, input: inputN(n), logs: status === 'success' ? [nullifiedLog(0, nullifiers)] : [], ...over };
}
/** Receipt of a shield whose calldata is `inputN(n)` sent to the proxy, emitting `Shield` with `npk`. */
export function shieldReceipt(status: 'success' | 'reverted', blockNumber: number, n: number, npk: string, over: ReceiptOver = {}): ReceiptEvidence {
  return { status, blockNumber, to: PROXY, input: inputN(n), logs: status === 'success' ? [shieldLog(npk)] : [], ...over };
}

/** A submitted spend intent n with one nullifier `txN(n * 11)` whose calldata is `inputN(n)`. */
export function spendIntent(n: number, over: Partial<InventoryIntent> = {}): InventoryIntent {
  return { intentDigest: digestN(n), chainId: 31337, state: 'submitted', everSubmitted: true, txHash: txN(n), nullifiers: [{ treeNumber: 0, nullifier: txN(n * 11) }], includedBlock: null, txKeccak: [keccakN(n)], npk: null, ...over };
}
/** A submitted deposit intent n with note public key `txN(n * 13)`, calldata `inputN(n)` (and an approve `inputN(n + 1000)`). */
export function depositIntent(n: number, over: Partial<InventoryIntent> = {}): InventoryIntent {
  return { intentDigest: digestN(n), chainId: 31337, state: 'submitted', everSubmitted: true, txHash: txN(n), nullifiers: [], includedBlock: null, txKeccak: [keccakN(n), keccakN(n + 1000)], npk: txN(n * 13), ...over };
}

/** A complete, consistent inventory for chain 31337 with one confirmed and no pending intents. */
export function baseInput(over: Partial<InventoryInput> = {}): InventoryInput {
  return {
    walletFingerprint: fingerprintOf(ADDRESS_A),
    derivationIndex: 0,
    usesMnemonicPassword: false,
    sequence: 3,
    journalCoverage: 'complete',
    chains: [{ chainId: 31337, creationBlock: 10, firstActivityBlock: 100, lastFullScanBlock: 120, lastFullScanAt: 1_800_000_000, lastActivityBlock: 100 }],
    intents: [
      { intentDigest: digestN(1), chainId: 31337, state: 'confirmed', everSubmitted: true, txHash: txN(1), nullifiers: [{ treeNumber: 0, nullifier: txN(11) }], includedBlock: 100 },
    ],
    ...over,
  };
}

export const errReason = async (f: () => unknown): Promise<string> => {
  try {
    await f();
  } catch (e) {
    if (e instanceof RailgunRecoveryError) return `${e.code}/${e.reason}`;
    if (e instanceof SettlementError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};

export interface FakeChain {
  head: number;
  /** nullifier hex -> block where it was spent */
  spent: Map<string, number>;
  /** nullifier hex -> hash of the transaction that spent it (reported only when present) */
  spentBy: Map<string, string>;
  receipts: Map<string, ReceiptEvidence>;
  /** npk -> hash of the shield transaction (for the optional Shield lookup) */
  shields: Map<string, string>;
}

/**
 * Scriptable fake of the adapter port. `engine` models the local engine database: wiping it simulates browser storage
 * loss. `failScanAt` throws after the checkpoint at that block was reported (interrupted synchronization).
 */
export class FakeRestorePort implements RailgunRestorePort {
  public address = ADDRESS_A;
  public engine = new Map<number, LocalEngineState>();
  public chains = new Map<number, FakeChain>();
  public scanCalls: { chainId: number; fromBlock: number }[] = [];
  public failScanAt: number | undefined;
  public scanStep = 25;
  public scanReportsTo: number | undefined;
  public onScanStart: (() => Promise<void>) | undefined;
  public deriveThrows = false;
  public now = 1_800_000_500;
  /** When false, readLocalState omits the R1 identity and lower-bound fields (an adapter written before R1). */
  public reportsR1Fields = true;

  public constructor(chainIds: readonly number[] = [31337], head = 200) {
    for (const id of chainIds) this.chains.set(id, { head, spent: new Map(), spentBy: new Map(), receipts: new Map(), shields: new Map() });
  }

  private chain(chainId: number): FakeChain {
    const c = this.chains.get(chainId);
    if (c === undefined) throw new Error('unknown chain in fake');
    return c;
  }

  public deriveRailgunAddress(): Promise<string> {
    if (this.deriveThrows) return Promise.reject(new Error('sdk exploded with secret words in the message'));
    return Promise.resolve(this.address);
  }

  public readLocalState(chainId: number): Promise<LocalEngineState> {
    const e = this.engine.get(chainId) ?? { walletLoaded: false, scannedToBlock: null, scannedAt: null };
    if (this.reportsR1Fields) return Promise.resolve(e);
    return Promise.resolve({ walletLoaded: e.walletLoaded, scannedToBlock: e.scannedToBlock, scannedAt: e.scannedAt });
  }

  public headBlock(chainId: number): Promise<number> {
    return Promise.resolve(this.chain(chainId).head);
  }

  public async scan(chainId: number, fromBlock: number, checkpoint: (block: number) => Promise<void>): Promise<number> {
    this.scanCalls.push({ chainId, fromBlock });
    if (this.onScanStart !== undefined) await this.onScanStart();
    const head = this.chain(chainId).head;
    const wallet = fingerprintOf(this.address);
    let prev = this.engine.get(chainId);
    // The adapter (re)creates the engine wallet for the re-derived secret; a wallet created above `fromBlock`, or one for
    // another wallet, is wiped and re-created at `fromBlock` (the upstream engine cannot widen a creation tree in place).
    if (prev !== undefined && (prev.walletFingerprint !== wallet || (prev.scannedFromBlock ?? Infinity) > fromBlock)) prev = undefined;
    const lower = prev?.scannedFromBlock ?? fromBlock;
    let b = Math.max(fromBlock, prev?.scannedToBlock ?? fromBlock);
    const set = (to: number | null, at: number | null): void => {
      this.engine.set(chainId, { walletLoaded: true, scannedToBlock: to, scannedAt: at, walletFingerprint: wallet, scannedFromBlock: lower });
    };
    set(prev?.scannedToBlock ?? null, prev?.scannedAt ?? null);
    while (b < head) {
      b = Math.min(head, b + this.scanStep);
      set(b, this.now);
      await checkpoint(b);
      if (this.failScanAt !== undefined && b >= this.failScanAt) {
        this.failScanAt = undefined;
        throw new Error('rpc connection reset');
      }
    }
    set(head, this.now);
    return this.scanReportsTo ?? head;
  }

  public nullifierStatus(chainId: number, _treeNumber: number, nullifier: string): Promise<NullifierEvidence> {
    const c = this.chain(chainId);
    const block = c.spent.get(nullifier);
    const by = c.spentBy.get(nullifier);
    return Promise.resolve(block === undefined ? { spent: false } : { spent: true, blockNumber: block, ...(by === undefined ? {} : { txHash: by }) });
  }

  public receipt(chainId: number, txHash: string): Promise<ReceiptEvidence> {
    return Promise.resolve(this.chain(chainId).receipts.get(txHash) ?? { status: 'not-found' });
  }

  /** Engine state of a finished scan of `address` from `from` to `to` (what a healthy adapter reports). */
  public engineAt(chainId: number, from: number, to: number, address = this.address): void {
    this.engine.set(chainId, { walletLoaded: true, scannedToBlock: to, scannedAt: this.now, walletFingerprint: fingerprintOf(address), scannedFromBlock: from });
  }
}

/** FakeRestorePort plus the optional Shield lookup (`findShieldTransaction`). */
export class FakeRestorePortWithShieldLookup extends FakeRestorePort {
  public shieldLookups: { chainId: number; npk: string; fromBlock: number }[] = [];
  public findShieldTransaction(chainId: number, npk: string, fromBlock: number): Promise<string | null> {
    this.shieldLookups.push({ chainId, npk, fromBlock });
    return Promise.resolve(this.chains.get(chainId)?.shields.get(npk) ?? null);
  }
}
