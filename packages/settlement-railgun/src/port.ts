import { rgFail } from './errors.js';
import { address, hexToBigInt, isObj, list, type Hex } from './util.js';

/**
 * Ports this adapter talks through. Mirrors the real SDK calls of the W1 harness
 * (`tools/railgun-qualification/src/engine.mjs`, `@railgun-community/wallet@11.3.5`):
 *
 * | Port method | Upstream call(s) |
 * |---|---|
 * | `status` | `startRailgunEngine` + `loadProvider` state, `NETWORK_CONFIG[network]` (proxy, `poi`) |
 * | `walletAddress` | `createRailgunWallet` / `walletForID(id).getAddress()` |
 * | `sync` | `refreshBalances(chain, walletIDs)` (merkletree scan, progress callback) |
 * | `balances` | `balanceForERC20Token` / balances per `WalletBalanceBucket` |
 * | `populateShield` | `getShieldPrivateKeySignatureMessage` + `populateShield` (+ ERC-20 `approve`) |
 * | `estimateGas` | `gasEstimateForShield` / `gasEstimateForUnprovenTransfer` / `gasEstimateForUnprovenUnshield` |
 * | `proveTransfer` | `generateTransferProof` (progress callback) + `populateProvedTransfer` |
 * | `proveUnshield` | `generateUnshieldProof` (progress callback) + `populateProvedUnshield` |
 * | `artifacts` | `getArtifacts` / artifact store (`artifacts-v2.1/NNxMM/{vkey.json,zkey,wasm}`) |
 * | `poiNodeStatus`, `outputPoiStatus` | engine POI (`poiNodeURLs`, `POIRequired`), `getTXOsReceivedPOIStatusInfoForWallet` |
 *
 * Output-note preimages are what the sender's own wallet decrypts from the commitment ciphertexts it just built
 * (`TransactNote.decrypt` with `isSentNote = true`, as `scripts/capture-fixtures.mjs` does).
 *
 * EVERY value a port returns is UNTRUSTED: it is shape-checked here and then cross-checked against the calldata,
 * the proof, Poseidon recomputation and chain state. Spending keys, viewing keys, the mnemonic and the shield
 * signature stay inside the port; this package never receives them and never signs anything.
 */

/** EIP-1559 transaction for the user's own wallet to sign. `from` and `nonce` are chosen by the wallet. */
export interface UnsignedEvmTransaction {
  readonly chainId: number;
  readonly to: Hex;
  readonly data: Hex;
  readonly value: bigint;
  readonly gasLimit: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

export interface EngineStatus {
  readonly ready: boolean;
  readonly chainId: number;
  /** Proxy the engine was configured with (must equal the pinned deployment). */
  readonly proxy: Hex;
  /** Upstream `POIRequired.isRequiredForNetwork`. */
  readonly poiRequired: boolean;
}

/** Upstream `WalletBalanceBucket` names (shared-models 8.2.3). */
export const BALANCE_BUCKETS = Object.freeze(['Spendable', 'ShieldPending', 'ProofSubmitted', 'MissingInternalPOI', 'MissingExternalPOI', 'ShieldBlocked', 'Spent'] as const);
export type BalanceBucket = (typeof BALANCE_BUCKETS)[number];
export type BucketBalances = Readonly<Record<BalanceBucket, bigint>>;

export interface ShieldRequest {
  readonly chainId: number;
  readonly token: Hex;
  /** Gross amount the public wallet sends (the shield fee is taken from it on chain). */
  readonly amount: bigint;
  /** 0zk recipient. */
  readonly recipient: string;
  /** Public address that will sign and pay; the port obtains the shield-key signature from it itself. */
  readonly from: Hex;
}
export interface PopulatedShield {
  /** `approve(proxy, amount)` or null when the allowance already covers the amount (then checked on chain). */
  readonly approval: UnsignedEvmTransaction | null;
  readonly shield: UnsignedEvmTransaction;
  /** 16-byte note random of the shielded note (from the port's own decryption of the shield ciphertext). */
  readonly random: Hex;
}

export interface BroadcasterFeeOutput {
  readonly token: Hex;
  readonly amount: bigint;
  /** Broadcaster's 0zk address. */
  readonly recipient: string;
}

export interface GasSettings {
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

interface ProveCommon {
  readonly chainId: number;
  readonly token: Hex;
  readonly amount: bigint;
  /** true: the user's public wallet submits and pays gas (upstream `sendWithPublicWallet`). */
  readonly sendWithPublicWallet: boolean;
  readonly broadcasterFee?: BroadcasterFeeOutput;
  /** Relayed only: upstream `overallBatchMinGasPrice`. */
  readonly minGasPrice?: bigint;
  readonly gas: GasSettings;
  readonly signal: AbortSignal;
  /** Proof progress, 0..100 (upstream progress callback). */
  readonly onProgress: (percent: number) => void;
}
export interface TransferRequest extends ProveCommon {
  readonly recipient: string;
}
export interface UnshieldRequest extends ProveCommon {
  /** 0x recipient of the unshield. */
  readonly recipient: Hex;
}

export type OutputRole = 'recipient' | 'change' | 'broadcaster-fee';
/** Preimage of one output note: lets the adapter recompute `Poseidon(Poseidon(mpk, random), token, value)`. */
export interface OutputNotePreimage {
  readonly role: OutputRole;
  /** Index into the transaction's `commitments`. */
  readonly commitmentIndex: number;
  /** 16-byte note random. */
  readonly random: Hex;
  readonly value: bigint;
}
export interface ProvedTransact {
  readonly transaction: UnsignedEvmTransaction;
  readonly nullifiers: readonly Hex[];
  readonly outputs: readonly OutputNotePreimage[];
}

export interface GasEstimate extends GasSettings {
  readonly gasLimit: bigint;
}
export interface GasEstimateRequest {
  readonly operation: 'shield' | 'transfer' | 'unshield';
  readonly chainId: number;
  readonly token: Hex;
  readonly amount: bigint;
  readonly recipient: string;
  readonly sendWithPublicWallet: boolean;
}

export interface CircuitArtifacts {
  /** snarkjs vkey.json content as the port holds it (pinned digest is checked here). */
  readonly vkey: unknown;
  readonly zkeySha256: string;
  readonly wasmSha256: string;
}

export type PoiNodeStatus = 'reachable' | 'unreachable' | 'not-configured';
export type OutputPoiStatus = 'valid' | 'pending' | 'blocked' | 'missing';

export interface RailgunEnginePort {
  status(): Promise<EngineStatus>;
  walletAddress(): Promise<string>;
  sync(req: { readonly chainId: number; readonly signal: AbortSignal; readonly onProgress: (fraction: number) => void }): Promise<void>;
  balances(req: { readonly chainId: number; readonly token: Hex }): Promise<BucketBalances>;
  estimateGas(req: GasEstimateRequest): Promise<GasEstimate>;
  populateShield(req: ShieldRequest): Promise<PopulatedShield>;
  proveTransfer(req: TransferRequest): Promise<ProvedTransact>;
  proveUnshield(req: UnshieldRequest): Promise<ProvedTransact>;
  artifacts(shape: { readonly nullifiers: number; readonly commitments: number }): Promise<CircuitArtifacts>;
  poiNodeStatus(chainId: number): Promise<PoiNodeStatus>;
  outputPoiStatus?(req: { readonly chainId: number; readonly commitments: readonly Hex[] }): Promise<readonly OutputPoiStatus[]>;
}

/** Waku broadcaster network (upstream `waku-broadcaster-client`), not a GhostPay service. */
export interface BroadcasterQuote {
  readonly railgunAddress: string;
  /** Fee in the settlement token, base units, for the given gas limit. */
  readonly feeAmount: bigint;
  /** Value the broadcaster requires in `boundParams.minGasPrice`. */
  readonly minGasPrice: bigint;
  readonly expiresAt: number;
}
export interface RailgunBroadcasterPort {
  quote(req: { readonly chainId: number; readonly token: Hex; readonly gasLimit: bigint }): Promise<BroadcasterQuote>;
}

/** Minimal chain reader. Read-only; it never receives signed transactions. */
export interface ChainReceiptLog {
  readonly address: Hex;
  readonly topics: readonly Hex[];
  readonly data: Hex;
}
export interface ChainReceipt {
  readonly transactionHash: Hex;
  readonly status: 'success' | 'reverted';
  readonly blockNumber: bigint;
  readonly to: Hex | null;
  readonly logs: readonly ChainReceiptLog[];
}
export interface ChainReader {
  getChainId(): Promise<number>;
  getBlockNumber(): Promise<bigint>;
  getCode(address: Hex): Promise<Hex>;
  getStorageAt(address: Hex, slot: Hex): Promise<Hex>;
  call(req: { readonly to: Hex; readonly data: Hex; readonly from?: Hex }): Promise<Hex>;
  getTransactionReceipt(hash: Hex): Promise<ChainReceipt | null>;
}

/** snarkjs Groth16 proof (`pi_b` in snarkjs Fp2 order). */
export interface SnarkjsProof {
  readonly pi_a: readonly [string, string, '1'];
  readonly pi_b: readonly [readonly [string, string], readonly [string, string], readonly ['1', '0']];
  readonly pi_c: readonly [string, string, '1'];
  readonly protocol: 'groth16';
  readonly curve: 'bn128';
}
/**
 * Trusted verifier the integration injects, e.g. `snarkjs.groth16.verify` (the W1 harness and `calldata.test.ts` use snarkjs 0.7.6). Receives only the
 * normalized, digest-pinned key ({@link import('./artifacts.js').Groth16VerificationKey}).
 */
export type ProofVerifier = (vkey: unknown, publicSignals: readonly string[], proof: SnarkjsProof) => Promise<boolean>;

// ---------------------------------------------------------------------------------------------------------------
// Shape validation of untrusted port output. Fixed messages; values are never echoed.

const MAX_GAS = 30_000_000n;
const MAX_FEE_PER_GAS = 10n ** 13n; // 10,000 gwei: far above any testnet price; bounds the disclosed upper bound.
const bad = (what: string): never => rgFail('PORT_OUTPUT_INVALID', what);
const big = (v: unknown, max: bigint, what: string): bigint => (typeof v === 'bigint' && v >= 0n && v <= max ? v : bad(`${what} out of range`));
const hex = (v: unknown, what: string, reason: 'PORT_OUTPUT_INVALID' | 'RECEIPT_INVALID' = 'PORT_OUTPUT_INVALID'): Hex => {
  if (typeof v !== 'string' || v.length % 2 !== 0 || v.length > 2 + 2 * (1 << 17) || !/^0x[0-9a-fA-F]*$/.test(v)) return rgFail(reason, `${what} must be hex`);
  return v.toLowerCase() as Hex;
};

/** @throws RailgunSettlementError PORT_OUTPUT_INVALID. */
export function checkUnsignedTx(v: unknown, chainId: number): UnsignedEvmTransaction {
  if (!isObj(v)) return bad('transaction must be an object');
  if (v['chainId'] !== chainId) bad('transaction chain id differs');
  const gasLimit = big(v['gasLimit'], MAX_GAS, 'gasLimit');
  const maxFeePerGas = big(v['maxFeePerGas'], MAX_FEE_PER_GAS, 'maxFeePerGas');
  const maxPriorityFeePerGas = big(v['maxPriorityFeePerGas'], maxFeePerGas, 'maxPriorityFeePerGas');
  if (gasLimit === 0n) bad('gasLimit must be positive');
  return Object.freeze({
    chainId, to: address(v['to'], 'PORT_OUTPUT_INVALID', 'transaction to'), data: hex(v['data'], 'transaction data'),
    value: big(v['value'], (1n << 256n) - 1n, 'value'), gasLimit, maxFeePerGas, maxPriorityFeePerGas,
  });
}

export function checkStatus(v: unknown): EngineStatus {
  if (!isObj(v) || typeof v['ready'] !== 'boolean' || typeof v['poiRequired'] !== 'boolean' || !Number.isSafeInteger(v['chainId'])) return bad('engine status malformed');
  return Object.freeze({ ready: v['ready'], chainId: v['chainId'] as number, proxy: address(v['proxy'], 'PORT_OUTPUT_INVALID', 'engine proxy'), poiRequired: v['poiRequired'] });
}

export function checkBalances(v: unknown): BucketBalances {
  if (!isObj(v)) return bad('balances malformed');
  const out = {} as Record<BalanceBucket, bigint>;
  for (const b of BALANCE_BUCKETS) out[b] = big(v[b], (1n << 128n) - 1n, `balance ${b}`);
  if (Object.keys(v).some((k) => !BALANCE_BUCKETS.includes(k as BalanceBucket))) bad('balances has unknown buckets');
  return Object.freeze(out);
}

export function checkGas(v: unknown): GasEstimate {
  if (!isObj(v)) return bad('gas estimate malformed');
  const gasLimit = big(v['gasLimit'], MAX_GAS, 'gasLimit');
  const maxFeePerGas = big(v['maxFeePerGas'], MAX_FEE_PER_GAS, 'maxFeePerGas');
  if (gasLimit === 0n) bad('gasLimit must be positive');
  return Object.freeze({ gasLimit, maxFeePerGas, maxPriorityFeePerGas: big(v['maxPriorityFeePerGas'], maxFeePerGas, 'maxPriorityFeePerGas') });
}

const random16 = (v: unknown, what: string): Hex => {
  hexToBigInt(v, 16, 'PORT_OUTPUT_INVALID', what);
  return (v as string).toLowerCase() as Hex;
};

export function checkShield(v: unknown, chainId: number): PopulatedShield {
  if (!isObj(v)) return bad('populated shield malformed');
  return Object.freeze({
    approval: v['approval'] === null ? null : checkUnsignedTx(v['approval'], chainId),
    shield: checkUnsignedTx(v['shield'], chainId),
    random: random16(v['random'], 'shield note random'),
  });
}

const ROLES: readonly OutputRole[] = ['recipient', 'change', 'broadcaster-fee'];

export function checkProved(v: unknown, chainId: number): ProvedTransact {
  if (!isObj(v)) return bad('proved transaction malformed');
  const nullifiers = list(v['nullifiers'], 13, 'PORT_OUTPUT_INVALID', 'nullifiers').map((n) => {
    hexToBigInt(n, 32, 'PORT_OUTPUT_INVALID', 'nullifier');
    return (n as string).toLowerCase() as Hex;
  });
  const outputs = list(v['outputs'], 13, 'PORT_OUTPUT_INVALID', 'outputs').map((o): OutputNotePreimage => {
    if (!isObj(o) || !ROLES.includes(o['role'] as OutputRole) || !Number.isSafeInteger(o['commitmentIndex']) || (o['commitmentIndex'] as number) < 0) return bad('output preimage malformed');
    return Object.freeze({ role: o['role'] as OutputRole, commitmentIndex: o['commitmentIndex'] as number, random: random16(o['random'], 'output random'), value: big(o['value'], (1n << 120n) - 1n, 'output value') });
  });
  if (new Set(outputs.map((o) => o.commitmentIndex)).size !== outputs.length) bad('two outputs claim the same commitment');
  return Object.freeze({ transaction: checkUnsignedTx(v['transaction'], chainId), nullifiers: Object.freeze(nullifiers), outputs: Object.freeze(outputs) });
}

export function checkArtifacts(v: unknown): CircuitArtifacts {
  if (!isObj(v)) return bad('artifacts malformed');
  const sha = (x: unknown, what: string): string => (typeof x === 'string' && /^[0-9a-f]{64}$/.test(x) ? x : bad(`${what} must be 64 lowercase hex`));
  return Object.freeze({ vkey: v['vkey'], zkeySha256: sha(v['zkeySha256'], 'zkey digest'), wasmSha256: sha(v['wasmSha256'], 'wasm digest') });
}

export function checkBroadcasterQuote(v: unknown): BroadcasterQuote {
  if (!isObj(v) || typeof v['railgunAddress'] !== 'string' || !Number.isSafeInteger(v['expiresAt'])) return bad('broadcaster quote malformed');
  return Object.freeze({
    railgunAddress: v['railgunAddress'], feeAmount: big(v['feeAmount'], (1n << 120n) - 1n, 'broadcaster fee'),
    minGasPrice: big(v['minGasPrice'], MAX_FEE_PER_GAS, 'broadcaster minGasPrice'), expiresAt: v['expiresAt'] as number,
  });
}

export function checkReceipt(v: unknown): ChainReceipt | null {
  if (v === null) return null;
  if (!isObj(v) || (v['status'] !== 'success' && v['status'] !== 'reverted') || typeof v['blockNumber'] !== 'bigint') return rgFail('RECEIPT_INVALID', 'receipt malformed');
  const logs = list(v['logs'], 512, 'RECEIPT_INVALID', 'receipt logs').map((l): ChainReceiptLog => {
    if (!isObj(l)) return rgFail('RECEIPT_INVALID', 'receipt log malformed');
    const topics = list(l['topics'], 4, 'RECEIPT_INVALID', 'log topics').map((t) => {
      hexToBigInt(t, 32, 'RECEIPT_INVALID', 'log topic');
      return (t as string).toLowerCase() as Hex;
    });
    return Object.freeze({ address: address(l['address'], 'RECEIPT_INVALID', 'log address'), topics: Object.freeze(topics), data: hex(l['data'], 'log data', 'RECEIPT_INVALID') });
  });
  hexToBigInt(v['transactionHash'], 32, 'RECEIPT_INVALID', 'transaction hash');
  return Object.freeze({
    transactionHash: (v['transactionHash'] as string).toLowerCase() as Hex, status: v['status'], blockNumber: v['blockNumber'],
    to: v['to'] === null ? null : address(v['to'], 'RECEIPT_INVALID', 'receipt to'), logs: Object.freeze(logs),
  });
}
