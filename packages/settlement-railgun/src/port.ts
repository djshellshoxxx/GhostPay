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
  /**
   * Public address that will sign and pay. The port makes the shield key itself and never returns it: the isolated
   * runtime uses 32 fresh random bytes for each deposit, the qualification harness a signature of this address.
   */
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

/**
 * PORT CONTRACT (R1, W6S-06, W6-CRYPTO-06): `zkeySha256` and `wasmSha256` MUST be SHA-256 over the exact bytes the
 * prover loads for this proof, computed when they are loaded, not cached metadata or file names. Upstream engine 9.9.1
 * does not re-validate cached zkey/wasm files. The adapter can only compare these port-attested digests with the pins
 * (ARTIFACT_MISMATCH); it cannot measure the bytes itself. The vkey, by contrast, is checked here: its canonical digest
 * against the pin and its points against the contract's `getVerificationKey`.
 */
export interface CircuitArtifacts {
  /** snarkjs vkey.json content as the port holds it (pinned digest is checked here). */
  readonly vkey: unknown;
  /** Port-attested SHA-256 of the loaded zkey bytes (see the port contract above). */
  readonly zkeySha256: string;
  /** Port-attested SHA-256 of the loaded wasm bytes (see the port contract above). */
  readonly wasmSha256: string;
}

export type PoiNodeStatus = 'reachable' | 'unreachable' | 'not-configured';

/**
 * Private POI list configuration the engine enforces (engine 9.9.1 `POI.getActiveListKeys()`, `dist/poi/poi.js` L26),
 * and when its POI status was last refreshed from a POI node. The adapter refuses spends unless the keys equal the
 * deployment's `poiListKeys` and the refresh is recent (R1, W1c D1, W6-05).
 */
export interface PoiListStatus {
  /** 64 lowercase hex list keys. */
  readonly listKeys: readonly string[];
  /** Unix seconds of the last successful POI status refresh. */
  readonly refreshedAt: number;
}
export type OutputPoiStatus = 'valid' | 'pending' | 'blocked' | 'missing';

/**
 * The upstream wallet engine behind this port.
 *
 * PORT CONTRACT (R1, RG-PRIV-02): engine 9.9.1 writes decrypted notes and history with plain `db.put`
 * (abstract-wallet.js L535-576); only the wallet record uses `putEncrypted`. The port MUST give the engine an
 * encrypting store (for example AES-GCM keyed from the vault) or an in-memory store with a rescan on unlock.
 * PORT CONTRACT (R1, W5): long calls (`sync`, `prove*`) MUST stop work when their `signal` aborts; the provider aborts
 * it when its watchdog fires. `poiLists` is required for spends on chains with `poiRequired` (W1c D1).
 */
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
  /** Required where the deployment requires POI: without it eligibility is `unavailable` (fail closed). */
  poiLists?(chainId: number): Promise<PoiListStatus>;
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
/** A mined or pending transaction as `eth_getTransactionByHash` returns it (viem `getTransaction`). */
export interface ChainTransaction {
  readonly hash: Hex;
  readonly from: Hex;
  readonly to: Hex | null;
  /** Calldata. */
  readonly input: Hex;
}
/** One `eth_getLogs` entry. */
export interface ChainLog extends ChainReceiptLog {
  readonly blockNumber: bigint;
  readonly transactionHash: Hex;
}
/**
 * Read-only chain access: `eth_chainId`, `eth_blockNumber`, `eth_getCode`, `eth_getStorageAt`, `eth_call`,
 * `eth_estimateGas`, `eth_getTransactionByHash`, `eth_getTransactionReceipt`, `eth_getLogs`. It never sends a transaction.
 * R1 (breaking): `getTransaction`, `estimateGas` and `getLogs` were added (W6-03 transaction binding, gas lower bound,
 * deposit reconciliation without a hash).
 */
export interface ChainReader {
  getChainId(): Promise<number>;
  getBlockNumber(): Promise<bigint>;
  getCode(address: Hex): Promise<Hex>;
  getStorageAt(address: Hex, slot: Hex): Promise<Hex>;
  call(req: { readonly to: Hex; readonly data: Hex; readonly from?: Hex }): Promise<Hex>;
  /** `eth_estimateGas`; throws when the call would revert. */
  estimateGas(req: { readonly to: Hex; readonly data: Hex; readonly from: Hex }): Promise<bigint>;
  getTransaction(hash: Hex): Promise<ChainTransaction | null>;
  getTransactionReceipt(hash: Hex): Promise<ChainReceipt | null>;
  /** Logs of one contract in `[fromBlock, toBlock]`, optionally filtered by `topics[0]`. */
  getLogs(req: { readonly address: Hex; readonly fromBlock: bigint; readonly toBlock: bigint; readonly topic0?: Hex }): Promise<readonly ChainLog[]>;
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

// R1 (W6-12): every validator reads each field of an untrusted object exactly once, by destructuring, and returns a
// frozen copy built from those locals only. A getter or Proxy therefore cannot pass a check and then store another value.

/** @throws RailgunSettlementError PORT_OUTPUT_INVALID. */
export function checkUnsignedTx(v: unknown, chainId: number): UnsignedEvmTransaction {
  if (!isObj(v)) return bad('transaction must be an object');
  const { chainId: c, to, data, value, gasLimit: gl, maxFeePerGas: mf, maxPriorityFeePerGas: mp } = v;
  if (c !== chainId) bad('transaction chain id differs');
  const gasLimit = big(gl, MAX_GAS, 'gasLimit');
  const maxFeePerGas = big(mf, MAX_FEE_PER_GAS, 'maxFeePerGas');
  const maxPriorityFeePerGas = big(mp, maxFeePerGas, 'maxPriorityFeePerGas');
  if (gasLimit === 0n) bad('gasLimit must be positive');
  return Object.freeze({
    chainId, to: address(to, 'PORT_OUTPUT_INVALID', 'transaction to'), data: hex(data, 'transaction data'),
    value: big(value, (1n << 256n) - 1n, 'value'), gasLimit, maxFeePerGas, maxPriorityFeePerGas,
  });
}

export function checkStatus(v: unknown): EngineStatus {
  if (!isObj(v)) return bad('engine status malformed');
  const { ready, chainId, proxy, poiRequired } = v;
  if (typeof ready !== 'boolean' || typeof poiRequired !== 'boolean' || typeof chainId !== 'number' || !Number.isSafeInteger(chainId)) return bad('engine status malformed');
  return Object.freeze({ ready, chainId, proxy: address(proxy, 'PORT_OUTPUT_INVALID', 'engine proxy'), poiRequired });
}

export function checkBalances(v: unknown): BucketBalances {
  if (!isObj(v)) return bad('balances malformed');
  const keys = Object.keys(v);
  if (keys.some((k) => !BALANCE_BUCKETS.includes(k as BalanceBucket))) bad('balances has unknown buckets');
  const out = {} as Record<BalanceBucket, bigint>;
  for (const b of BALANCE_BUCKETS) {
    const x: unknown = v[b];
    out[b] = big(x, (1n << 128n) - 1n, `balance ${b}`);
  }
  return Object.freeze(out);
}

export function checkGas(v: unknown): GasEstimate {
  if (!isObj(v)) return bad('gas estimate malformed');
  const { gasLimit: gl, maxFeePerGas: mf, maxPriorityFeePerGas: mp } = v;
  const gasLimit = big(gl, MAX_GAS, 'gasLimit');
  const maxFeePerGas = big(mf, MAX_FEE_PER_GAS, 'maxFeePerGas');
  if (gasLimit === 0n) bad('gasLimit must be positive');
  return Object.freeze({ gasLimit, maxFeePerGas, maxPriorityFeePerGas: big(mp, maxFeePerGas, 'maxPriorityFeePerGas') });
}

const random16 = (v: unknown, what: string): Hex => {
  hexToBigInt(v, 16, 'PORT_OUTPUT_INVALID', what);
  return (v as string).toLowerCase() as Hex;
};

export function checkShield(v: unknown, chainId: number): PopulatedShield {
  if (!isObj(v)) return bad('populated shield malformed');
  const { approval, shield, random } = v;
  return Object.freeze({
    approval: approval === null ? null : checkUnsignedTx(approval, chainId),
    shield: checkUnsignedTx(shield, chainId),
    random: random16(random, 'shield note random'),
  });
}

const ROLES: readonly OutputRole[] = ['recipient', 'change', 'broadcaster-fee'];

function checkOutput(o: unknown): OutputNotePreimage {
  if (!isObj(o)) return bad('output preimage malformed');
  const { role, commitmentIndex, random, value } = o;
  if (!ROLES.includes(role as OutputRole) || typeof commitmentIndex !== 'number' || !Number.isSafeInteger(commitmentIndex) || commitmentIndex < 0) return bad('output preimage malformed');
  return Object.freeze({ role: role as OutputRole, commitmentIndex, random: random16(random, 'output random'), value: big(value, (1n << 120n) - 1n, 'output value') });
}

export function checkProved(v: unknown, chainId: number): ProvedTransact {
  if (!isObj(v)) return bad('proved transaction malformed');
  const { nullifiers: rawNullifiers, outputs: rawOutputs, transaction } = v;
  const nullifiers = list(rawNullifiers, 13, 'PORT_OUTPUT_INVALID', 'nullifiers').map((n) => {
    hexToBigInt(n, 32, 'PORT_OUTPUT_INVALID', 'nullifier');
    return (n as string).toLowerCase() as Hex;
  });
  const outputs = list(rawOutputs, 13, 'PORT_OUTPUT_INVALID', 'outputs').map(checkOutput);
  if (new Set(outputs.map((o) => o.commitmentIndex)).size !== outputs.length) bad('two outputs claim the same commitment');
  return Object.freeze({ transaction: checkUnsignedTx(transaction, chainId), nullifiers: Object.freeze(nullifiers), outputs: Object.freeze(outputs) });
}

/** Shape check only: the digests are port-attested (see {@link CircuitArtifacts}). */
export function checkArtifacts(v: unknown): CircuitArtifacts {
  if (!isObj(v)) return bad('artifacts malformed');
  const { vkey, zkeySha256, wasmSha256 } = v;
  const sha = (x: unknown, what: string): string => (typeof x === 'string' && /^[0-9a-f]{64}$/.test(x) ? x : bad(`${what} must be 64 lowercase hex`));
  return Object.freeze({ vkey, zkeySha256: sha(zkeySha256, 'zkey digest'), wasmSha256: sha(wasmSha256, 'wasm digest') });
}

export function checkBroadcasterQuote(v: unknown): BroadcasterQuote {
  if (!isObj(v)) return bad('broadcaster quote malformed');
  const { railgunAddress, feeAmount, minGasPrice, expiresAt } = v;
  if (typeof railgunAddress !== 'string' || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return bad('broadcaster quote malformed');
  return Object.freeze({
    railgunAddress, feeAmount: big(feeAmount, (1n << 120n) - 1n, 'broadcaster fee'), minGasPrice: big(minGasPrice, MAX_FEE_PER_GAS, 'broadcaster minGasPrice'), expiresAt,
  });
}

/** @throws RailgunSettlementError PORT_OUTPUT_INVALID. */
export function checkPoiLists(v: unknown): PoiListStatus {
  if (!isObj(v)) return bad('POI list status malformed');
  const { listKeys, refreshedAt } = v;
  const keys = list(listKeys, 16, 'PORT_OUTPUT_INVALID', 'POI list keys').map((k) => (typeof k === 'string' && /^[0-9a-f]{64}$/.test(k) ? k : bad('POI list key must be 64 lowercase hex')));
  if (typeof refreshedAt !== 'number' || !Number.isSafeInteger(refreshedAt) || refreshedAt < 0) bad('POI refresh time malformed');
  return Object.freeze({ listKeys: Object.freeze(keys), refreshedAt: refreshedAt as number });
}

function checkLog(l: unknown): ChainReceiptLog {
  if (!isObj(l)) return rgFail('RECEIPT_INVALID', 'receipt log malformed');
  const { address: a, topics: rawTopics, data } = l;
  const topics = list(rawTopics, 4, 'RECEIPT_INVALID', 'log topics').map((t) => {
    hexToBigInt(t, 32, 'RECEIPT_INVALID', 'log topic');
    return (t as string).toLowerCase() as Hex;
  });
  return Object.freeze({ address: address(a, 'RECEIPT_INVALID', 'log address'), topics: Object.freeze(topics), data: hex(data, 'log data', 'RECEIPT_INVALID') });
}

const txHash = (v: unknown, what: string): Hex => {
  hexToBigInt(v, 32, 'RECEIPT_INVALID', what);
  return (v as string).toLowerCase() as Hex;
};

export function checkReceipt(v: unknown): ChainReceipt | null {
  if (v === null) return null;
  if (!isObj(v)) return rgFail('RECEIPT_INVALID', 'receipt malformed');
  const { status, blockNumber, logs: rawLogs, transactionHash, to } = v;
  if ((status !== 'success' && status !== 'reverted') || typeof blockNumber !== 'bigint') return rgFail('RECEIPT_INVALID', 'receipt malformed');
  const logs = list(rawLogs, 512, 'RECEIPT_INVALID', 'receipt logs').map(checkLog);
  return Object.freeze({
    transactionHash: txHash(transactionHash, 'transaction hash'), status, blockNumber,
    to: to === null ? null : address(to, 'RECEIPT_INVALID', 'receipt to'), logs: Object.freeze(logs),
  });
}

/** @throws RailgunSettlementError RECEIPT_INVALID. */
export function checkTransaction(v: unknown): ChainTransaction | null {
  if (v === null) return null;
  if (!isObj(v)) return rgFail('RECEIPT_INVALID', 'transaction malformed');
  const { hash, from, to, input } = v;
  return Object.freeze({
    hash: txHash(hash, 'transaction hash'), from: address(from, 'RECEIPT_INVALID', 'transaction from'),
    to: to === null ? null : address(to, 'RECEIPT_INVALID', 'transaction to'), input: hex(input, 'transaction input', 'RECEIPT_INVALID'),
  });
}

/** @throws RailgunSettlementError RECEIPT_INVALID. */
export function checkLogs(v: unknown, max: number): readonly ChainLog[] {
  return Object.freeze(list(v, max, 'RECEIPT_INVALID', 'logs').map((raw): ChainLog => {
    if (!isObj(raw)) return rgFail('RECEIPT_INVALID', 'log malformed');
    const { blockNumber, transactionHash } = raw;
    const base = checkLog(raw);
    if (typeof blockNumber !== 'bigint' || blockNumber < 0n) return rgFail('RECEIPT_INVALID', 'log block malformed');
    return Object.freeze({ ...base, blockNumber, transactionHash: txHash(transactionHash, 'log transaction hash') });
  }));
}
