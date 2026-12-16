// Test-only helpers for src/recovery (excluded from coverage by vitest.config.ts). SYNTHETIC data only: the 0zk
// strings below match the address alphabet and length but are not derived from any key or seed phrase.
import { createHash } from 'node:crypto';
import { SettlementError } from '@ghostpay/settlement-provider';
import type { InventoryInput } from './inventory.js';
import type { LocalEngineState, NullifierEvidence, RailgunRestorePort, ReceiptEvidence } from './restore.js';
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

/** A complete, consistent inventory for chain 31337 with one confirmed and no pending intents. */
export function baseInput(over: Partial<InventoryInput> = {}): InventoryInput {
  return {
    walletFingerprint: fingerprintOf(ADDRESS_A),
    derivationIndex: 0,
    usesMnemonicPassword: false,
    sequence: 3,
    journalCoverage: 'complete',
    chains: [{ chainId: 31337, creationBlock: 10, lastFullScanBlock: 120, lastFullScanAt: 1_800_000_000, lastActivityBlock: 100 }],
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
  receipts: Map<string, ReceiptEvidence>;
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

  public constructor(chainIds: readonly number[] = [31337], head = 200) {
    for (const id of chainIds) this.chains.set(id, { head, spent: new Map(), receipts: new Map() });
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
    return Promise.resolve(this.engine.get(chainId) ?? { walletLoaded: false, scannedToBlock: null, scannedAt: null });
  }

  public headBlock(chainId: number): Promise<number> {
    return Promise.resolve(this.chain(chainId).head);
  }

  public async scan(chainId: number, fromBlock: number, checkpoint: (block: number) => Promise<void>): Promise<number> {
    this.scanCalls.push({ chainId, fromBlock });
    if (this.onScanStart !== undefined) await this.onScanStart();
    const head = this.chain(chainId).head;
    const prev = this.engine.get(chainId);
    let b = Math.max(fromBlock, prev?.scannedToBlock ?? fromBlock);
    this.engine.set(chainId, { walletLoaded: true, scannedToBlock: prev?.scannedToBlock ?? null, scannedAt: prev?.scannedAt ?? null });
    while (b < head) {
      b = Math.min(head, b + this.scanStep);
      this.engine.set(chainId, { walletLoaded: true, scannedToBlock: b, scannedAt: this.now });
      await checkpoint(b);
      if (this.failScanAt !== undefined && b >= this.failScanAt) {
        this.failScanAt = undefined;
        throw new Error('rpc connection reset');
      }
    }
    this.engine.set(chainId, { walletLoaded: true, scannedToBlock: head, scannedAt: this.now });
    return this.scanReportsTo ?? head;
  }

  public nullifierStatus(chainId: number, _treeNumber: number, nullifier: string): Promise<NullifierEvidence> {
    const block = this.chain(chainId).spent.get(nullifier);
    return Promise.resolve(block === undefined ? { spent: false } : { spent: true, blockNumber: block });
  }

  public receipt(chainId: number, txHash: string): Promise<ReceiptEvidence> {
    return Promise.resolve(this.chain(chainId).receipts.get(txHash) ?? { status: 'not-found' });
  }
}
