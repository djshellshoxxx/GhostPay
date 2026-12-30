import type { ChainReader, LogLike } from '@ghostpay/external-pools';
import type { Address, Hex } from 'viem';

/** Groth16 proof in snarkjs JSON layout (`pi_a`, `pi_b`, `pi_c` as decimal strings, projective coordinates). */
export interface Groth16Json {
  readonly pi_a: readonly string[];
  readonly pi_b: readonly (readonly string[])[];
  readonly pi_c: readonly string[];
}

/** A proof plus its public signals (decimal strings), as produced by the SDK and sent to the relayer. */
export interface ProofBundle {
  readonly proof: Groth16Json;
  readonly publicSignals: readonly string[];
}

/** Secret material of one commitment. Lives only inside the encrypted vault. */
export interface CommitmentSecrets {
  readonly value: bigint;
  readonly label: bigint;
  readonly nullifier: bigint;
  readonly secret: bigint;
}

export interface WithdrawProofInput extends CommitmentSecrets {
  /** `calculateContext(withdrawal, scope)`. */
  readonly context: bigint;
  /** Full note value in the PoC (partial withdrawals are non-goal G1). */
  readonly withdrawalAmount: bigint;
  readonly stateLeaves: readonly bigint[];
  readonly aspLeaves: readonly bigint[];
  readonly newNullifier: bigint;
  readonly newSecret: bigint;
}

/**
 * Cryptographic operations the adapter needs from the Privacy Pools SDK. The adapter never imports the SDK
 * itself: the real implementation (`createSdkCrypto`, `createSdkProver`) is loaded lazily by the application (EP-SUP-2),
 * and tests inject deterministic fakes.
 *
 * @security `entropy` is 16 bytes derived from the root seed with HKDF (EP-PP-10). Implementations MUST NOT keep it
 *   beyond the call and MUST NOT log it.
 */
export interface PrivacyPoolsCrypto {
  depositSecrets(entropy: Uint8Array, scope: bigint, index: bigint): { nullifier: bigint; secret: bigint; precommitment: bigint };
  withdrawalSecrets(entropy: Uint8Array, label: bigint, index: bigint): { nullifier: bigint; secret: bigint };
  /**
   * `hash` is the commitment Poseidon(value, label, Poseidon(nullifier, secret)); `nullifierHash` is the circuit's
   * Poseidon(nullifier), the value the pool emits as `Withdrawn._spentNullifier`. NOTE: the SDK's own `Commitment.nullifierHash`
   * field is the precommitment, not this value (verified in sdk 1.5.0 `getCommitment`).
   */
  commitment(value: bigint, label: bigint, nullifier: bigint, secret: bigint): { hash: bigint; nullifierHash: bigint };
  calculateContext(withdrawal: { processooor: Hex; data: Hex }, scope: bigint): bigint;
  proveWithdrawal(input: WithdrawProofInput): Promise<ProofBundle>;
  verifyWithdrawal(p: ProofBundle): Promise<boolean>;
  proveRagequit(input: CommitmentSecrets): Promise<ProofBundle>;
  /** Local verification of a ragequit (commitment circuit) proof. */
  verifyRagequit(p: ProofBundle): Promise<boolean>;
  /** Poseidon(nullifier, secret), the value the ASP and `usedPrecommitments` are keyed by. */
  precommitment(nullifier: bigint, secret: bigint): bigint;
  /** Lean incremental Merkle tree root of `leaves`, to compare a leaf list with a root read from chain. */
  merkleRoot(leaves: readonly bigint[]): bigint;
  /**
   * SHA-256 hex of each circuit artifact loaded, keyed `commitment.wasm`, `withdraw.zkey`, ...
   *
   * @param circuits Load only these (default both). Ragequit asks for `commitment` alone.
   */
  artifactDigests(circuits?: readonly ('commitment' | 'withdraw')[]): Promise<Readonly<Record<string, string>>>;
}

/** Association set published by the ASP for one pool scope. The adapter checks its root against `Entrypoint.latestRoot()`. */
export interface AspSet {
  readonly leaves: readonly bigint[];
}

/**
 * ASP data source (`OxbowAsp` is the implementation for the 0xbow test ASP). The adapter trusts nothing from it that it
 * cannot compare with chain state.
 */
export interface AspSource {
  getAssociationSet(chainId: number, scope: bigint): Promise<AspSet>;
}

/** State-tree leaves from an indexer. Used only when their root is one the pool still accepts. */
export interface PpStateSource {
  getStateLeaves(chainId: number, scope: bigint): Promise<readonly bigint[]>;
}

/** The ASP's review of one deposit. Only `approved` deposits are in the association set; the others can ragequit. */
export type DepositReview = 'approved' | 'pending' | 'declined' | 'poi_required';

/** One deposit as the ASP lists it. Only a locator and a hint: recovery takes nothing from it that the chain cannot confirm. */
export interface AspDeposit {
  readonly precommitment: bigint;
  /** Committed amount as the list reports it. Believed only when the commitment it implies is in the state tree. */
  readonly value?: bigint;
  readonly txHash: Hex;
  /** `unrecognised` is a status this version does not know; it is never reported as any of the known ones. */
  readonly reviewStatus: DepositReview | 'unrecognised';
}

/** Deposit list of a pool. Implementations must fetch all of it: asking for one deposit would reveal which is ours. */
export interface PpDepositHistory {
  getDeposits(chainId: number, scope: bigint): Promise<readonly AspDeposit[]>;
}

/** Chain access of the adapter: {@link ChainReader} plus what the implementation pin, ragequit and recovery need. */
export interface PpChainReader extends ChainReader {
  getStorageAt(chainId: number, address: Address, slot: Hex): Promise<Hex>;
  /** `eth_call` with a sender, to simulate a ragequit before it is signed. Rejects when the call reverts. */
  callFrom(chainId: number, from: Address, to: Address, data: Hex): Promise<Hex>;
  /** Logs of one successful transaction; used by recovery from an ASP deposit list. */
  getTransactionLogs(chainId: number, txHash: Hex): Promise<readonly LogLike[]>;
}

/** Decoded `PoolNote.adapterData` for Privacy Pools (version 1). Secret-bearing. */
export interface PpNoteData {
  readonly v: 1;
  readonly entrypoint: Hex;
  readonly pool: Hex;
  readonly scope: bigint;
  readonly label: bigint;
  readonly value: bigint;
  readonly nullifier: bigint;
  readonly secret: bigint;
  readonly commitment: bigint;
  readonly nullifierHash: bigint;
  readonly index: number;
  /** Secrets for the (single) full withdrawal, derived at entry from the withdrawal index 0. */
  readonly newNullifier: bigint;
  readonly newSecret: bigint;
}
