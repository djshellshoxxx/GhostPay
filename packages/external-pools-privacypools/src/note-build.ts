/** One way to turn a deposit found on chain into a note, shared by every recovery path. */
import { fail, type AssetId, type PoolNote } from '@ghostpay/external-pools';
import type { SecretBox } from '@ghostpay/secret-box';
import { getAddress, type Address, type Hex } from 'viem';
import { withEntropy } from './derive.js';
import { encodeNoteData } from './note-data.js';
import type { PrivacyPoolsCrypto } from './types.js';
import { assertFieldElement } from './validate.js';

export interface FoundDeposit {
  readonly noteId: string;
  readonly chainId: number;
  readonly asset: AssetId;
  readonly entrypoint: Address;
  readonly pool: Address;
  readonly scope: bigint;
  readonly index: number;
  /** Committed value. */
  readonly value: bigint;
  readonly label: bigint;
  readonly nullifier: bigint;
  readonly secret: bigint;
  readonly depositor: Address;
  readonly depositTx: Hex;
  /** 0 when it is not known. */
  readonly depositBlock: bigint;
}

/** Commitment and nullifier hash of a found deposit; the caller compares the commitment with what the chain holds. */
export function commitmentOf(crypto: PrivacyPoolsCrypto, value: bigint, label: bigint, nullifier: bigint, secret: bigint): { hash: bigint; nullifierHash: bigint } {
  const c = crypto.commitment(value, label, nullifier, secret);
  assertFieldElement(c.hash, 'commitment', 'SDK_OUTPUT_REJECTED', true);
  assertFieldElement(c.nullifierHash, 'nullifierHash', 'SDK_OUTPUT_REJECTED', true);
  return c;
}

/**
 * @returns The note without its state, and the commitment a full withdrawal of it would add to the state tree (which
 *   tells a withdrawn note from a ragequit one).
 */
export function buildNote(crypto: PrivacyPoolsCrypto, seed: SecretBox, f: FoundDeposit): { note: Omit<PoolNote, 'state'>; change: () => bigint } {
  if (typeof f.depositTx !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(f.depositTx)) return fail('RECEIPT_INVALID', 'deposit without transaction hash');
  const c = commitmentOf(crypto, f.value, f.label, f.nullifier, f.secret);
  const w = withEntropy(seed, (e) => crypto.withdrawalSecrets(e, f.label, 0n));
  const adapterData = encodeNoteData({
    v: 1, entrypoint: f.entrypoint, pool: f.pool, scope: f.scope, label: f.label, value: f.value, nullifier: f.nullifier, secret: f.secret,
    commitment: c.hash, nullifierHash: c.nullifierHash, index: f.index, newNullifier: w.nullifier, newSecret: w.secret,
  });
  return {
    note: {
      noteId: f.noteId,
      routeId: 'privacy-pools',
      chainId: f.chainId,
      asset: f.asset,
      depositedAmount: f.value,
      depositor: getAddress(f.depositor),
      depositTx: f.depositTx,
      depositBlock: f.depositBlock,
      adapterData,
      createdAt: 0,
    },
    change: () => crypto.commitment(0n, f.label, w.nullifier, w.secret).hash,
  };
}
