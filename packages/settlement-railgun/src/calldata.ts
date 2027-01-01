import { erc20Abi, railgunAbi } from '@ghostpay/external-pools-railgun';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, keccak256 } from 'viem';
import { isRailgunError, rgFail } from './errors.js';
import { noteCommitment, notePublicKey } from './poseidon.js';
import type { OutputNotePreimage, ProvedTransact, SnarkjsProof, UnsignedEvmTransaction } from './port.js';
import { BN254_BASE_FIELD, SNARK_SCALAR_FIELD, ZERO_ADDRESS, sameAddress, shapeKey, type Hex } from './util.js';

/**
 * Decoding and static validation of the calldata the SDK populated. Rules transcribed from
 * Railgun-Privacy/contract @36bcf5ed `contracts/logic/RailgunLogic.sol` (`validateTransaction` L420, `hashCommitment` L202,
 * `getFee` L162, `transferTokenOut` L315), `Verifier.sol` (`hashBoundParams` L63, `verify` L87) and `RailgunSmartWallet.sol`
 * (`shield` L21, `transact` L97), and from
 * `@railgun-community/engine@9.9.1` `transaction/bound-params.ts`, `note/transact-note.ts` (note hashing).
 * Upstream unshield types (`Globals.sol UnshieldType`): 0 NONE, 1 NORMAL, 2 REDIRECT.
 */
export const UNSHIELD_TYPE = Object.freeze({ NONE: 0, NORMAL: 1, REDIRECT: 2 } as const);
export const TOKEN_TYPE_ERC20 = 0;

function decodeTransactArgs(data: Hex) {
  const f = decodeFunctionData({ abi: railgunAbi, data });
  if (f.functionName !== 'transact') return rgFail('CALLDATA_INVALID', 'calldata is not a transact call');
  return f.args[0];
}
export type RailgunTransaction = ReturnType<typeof decodeTransactArgs>[number];
export type BoundParams = RailgunTransaction['boundParams'];

function decodeShieldArgs(data: Hex) {
  const f = decodeFunctionData({ abi: railgunAbi, data });
  if (f.functionName !== 'shield') return rgFail('CALLDATA_INVALID', 'calldata is not a shield call');
  return f.args[0];
}
export type RailgunShieldRequest = ReturnType<typeof decodeShieldArgs>[number];

/** Decodes and refuses anything but the canonical ABI encoding (no trailing bytes, no alternative offsets). */
function canonical<T>(data: Hex, decode: (d: Hex) => T, encode: (v: T) => Hex): T {
  let v: T;
  try {
    v = decode(data);
  } catch (e) {
    if (isRailgunError(e)) throw e;
    return rgFail('CALLDATA_INVALID', 'calldata does not decode');
  }
  let again: Hex;
  try {
    again = encode(v);
  } catch {
    // viem decodes out-of-range values of narrow integer types (e.g. uint120) without complaint; re-encoding refuses.
    return rgFail('CALLDATA_INVALID', 'calldata holds out-of-range values');
  }
  if (again.toLowerCase() !== data.toLowerCase()) rgFail('CALLDATA_INVALID', 'calldata is not canonically encoded');
  return v;
}

/** Exactly one `Transaction` per `transact` call is supported (one UTXO tree, one proof). */
export function decodeTransact(data: Hex): RailgunTransaction {
  const txs = canonical(data, decodeTransactArgs, (v) => encodeFunctionData({ abi: railgunAbi, functionName: 'transact', args: [v] }));
  if (txs.length !== 1) return rgFail('UNSUPPORTED_SHAPE', 'only one Transaction per transact call is supported');
  return txs[0] as RailgunTransaction;
}

export function decodeShield(data: Hex): readonly RailgunShieldRequest[] {
  return canonical(data, decodeShieldArgs, (v) => encodeFunctionData({ abi: railgunAbi, functionName: 'shield', args: [v] }));
}

const boundParamsAbi = [railgunAbi[1].inputs[0].components[4]] as const;

/** `uint256(keccak256(abi.encode(boundParams))) % SNARK_SCALAR_FIELD` (Verifier.sol `hashBoundParams`, L63). */
export function hashBoundParams(bp: BoundParams): bigint {
  return BigInt(keccak256(encodeAbiParameters(boundParamsAbi, [bp]))) % SNARK_SCALAR_FIELD;
}

/** Public inputs in upstream order: `[merkleRoot, boundParamsHash, nullifiers..., commitments...]` (Verifier.verify). */
export function publicSignals(t: RailgunTransaction): readonly string[] {
  return Object.freeze([
    BigInt(t.merkleRoot).toString(), hashBoundParams(t.boundParams).toString(),
    ...t.nullifiers.map((n) => BigInt(n).toString()), ...t.commitments.map((c) => BigInt(c).toString()),
  ]);
}

/** The contract proof as snarkjs expects it (G2 Fp2 pairs swapped back: engine `formatProof` stores `[x1, x0]`). */
export function toSnarkjsProof(t: RailgunTransaction): SnarkjsProof {
  const { a, b, c } = t.proof;
  const s = (v: bigint): string => v.toString();
  const proof: SnarkjsProof = {
    pi_a: [s(a.x), s(a.y), '1'], pi_b: [[s(b.x[1]), s(b.x[0])], [s(b.y[1]), s(b.y[0])], ['1', '0']], pi_c: [s(c.x), s(c.y), '1'],
    protocol: 'groth16', curve: 'bn128',
  };
  return Object.freeze(proof);
}

export interface TransactRules {
  readonly kind: 'transfer' | 'unshield';
  readonly chainId: number;
  readonly proxy: Hex;
  readonly token: Hex;
  /** transfer: value of the recipient note; unshield: `unshieldPreimage.value` (gross, before the unshield fee). */
  readonly amount: bigint;
  /** Exact `boundParams.minGasPrice` expected: 0 for self-submission, the broadcaster's quoted value when relayed. */
  readonly minGasPrice: bigint;
  /** Supported shapes (`NNxMM`), i.e. the pinned deployment artifacts. */
  readonly shapes: readonly string[];
  /** The sender's own master public key: change notes must belong to it. */
  readonly senderMasterPublicKey: bigint;
  /** transfer only: master public key decoded from the intent's 0zk recipient. */
  readonly recipientMasterPublicKey?: bigint;
  /** unshield only: the intent's 0x recipient. */
  readonly unshieldTo?: Hex;
  /** relayed only: broadcaster fee note (owner and exact value). */
  readonly broadcasterFee?: { readonly masterPublicKey: bigint; readonly amount: bigint };
}

export interface CheckedTransact {
  readonly transaction: RailgunTransaction;
  readonly shape: { readonly nullifiers: number; readonly commitments: number; readonly key: string };
  readonly publicSignals: readonly string[];
  readonly proof: SnarkjsProof;
  readonly nullifiers: readonly Hex[];
  readonly commitments: readonly Hex[];
}

/**
 * Bytes of `annotationData` the pinned SDK writes per output note: engine 9.9.1 `Memo.createEncryptedNoteAnnotationDataV2`
 * (`dist/note/memo.js` L111-131) = 16-byte IV + 16-byte tag + 15 + 15 bytes of encrypted output type, wallet source
 * and sender random. Every ciphertext of the anvil capture has exactly this length (R1, W6-CRYPTO-01).
 */
export const ANNOTATION_DATA_BYTES = 62;

/**
 * R1 (W6-CRYPTO-01): `memo` must be empty (engine 9.9.1 `TransactNote.encryptV2`, `dist/note/transact-note.js` L153-177,
 * writes `0x` when no memo text is given; this adapter never asks for one) and `annotationData` must have the exact SDK
 * length. Bounds what a compromised port can put in public calldata. The recipient's ability to decrypt the note is NOT
 * checked here (it would need the recipient's viewing key): `confirmed` means included at the pinned depth, not delivered.
 */
function checkCiphertexts(bp: BoundParams, notes: number): void {
  if (bp.commitmentCiphertext.length !== notes) rgFail('CALLDATA_INVALID', 'commitment ciphertext count does not match the commitments');
  for (const c of bp.commitmentCiphertext) {
    if (c.memo !== '0x') rgFail('CALLDATA_INVALID', 'note memo must be empty');
    if ((c.annotationData.length - 2) / 2 !== ANNOTATION_DATA_BYTES) rgFail('CALLDATA_INVALID', 'note annotation data has an unexpected length');
  }
}

const inField = (v: bigint): boolean => v >= 0n && v < SNARK_SCALAR_FIELD;
const inBase = (v: bigint): boolean => v >= 0n && v < BN254_BASE_FIELD;

/**
 * LOAD-BEARING (R1, W6-CRYPTO-08): the injected verifier (snarkjs 0.7.6 / ffjavascript 0.3.1 `isValid`) checks only that
 * points are on the curve, and accepts non-canonical coordinates such as `a.x + p`, which the on-chain pairing refuses.
 * This base-field range check keeps the off-chain verdict equal to the on-chain one; do not remove it. The infinity check
 * below is defense in depth only (the verifier and the contract both refuse those points). G2 subgroup membership is
 * checked on chain only: the adapter does no EC arithmetic (mission rule), so an invalid `b` costs a failed simulation.
 */
function checkProofPoints(t: RailgunTransaction): void {
  const { a, b, c } = t.proof;
  const coords = [a.x, a.y, c.x, c.y, ...b.x, ...b.y];
  if (b.x.length !== 2 || b.y.length !== 2 || !coords.every(inBase)) rgFail('CALLDATA_INVALID', 'proof coordinate is not a base-field element');
  if ((a.x === 0n && a.y === 0n) || (c.x === 0n && c.y === 0n) || coords.slice(4).every((v) => v === 0n)) rgFail('CALLDATA_INVALID', 'proof point at infinity');
}

function checkOutputs(t: RailgunTransaction, outputs: readonly OutputNotePreimage[], r: TransactRules, notes: number): void {
  const tokenId = BigInt(r.token);
  if (outputs.length !== notes) rgFail('COMMITMENT_MISMATCH', 'every output note needs exactly one preimage');
  const count = (role: OutputNotePreimage['role']): number => outputs.filter((o) => o.role === role).length;
  if (count('recipient') !== (r.kind === 'transfer' ? 1 : 0)) rgFail('COMMITMENT_MISMATCH', 'unexpected recipient outputs');
  if (count('change') > 1) rgFail('COMMITMENT_MISMATCH', 'more than one change output');
  if (count('broadcaster-fee') !== (r.broadcasterFee === undefined ? 0 : 1)) rgFail('COMMITMENT_MISMATCH', 'broadcaster fee output does not match the submission mode');
  for (const o of outputs) {
    if (o.commitmentIndex >= notes) rgFail('COMMITMENT_MISMATCH', 'output preimage points outside the note commitments');
    let owner: bigint;
    if (o.role === 'recipient') {
      owner = r.recipientMasterPublicKey ?? rgFail('RECIPIENT_MISMATCH', 'recipient key missing');
      if (o.value !== r.amount) rgFail('AMOUNT_MISMATCH', 'recipient note value differs from the intent amount');
    } else if (o.role === 'broadcaster-fee') {
      const fee = r.broadcasterFee as NonNullable<TransactRules['broadcasterFee']>;
      owner = fee.masterPublicKey;
      if (o.value !== fee.amount) rgFail('AMOUNT_MISMATCH', 'broadcaster fee note differs from the quote');
    } else {
      owner = r.senderMasterPublicKey;
    }
    const expected = noteCommitment(notePublicKey(owner, BigInt(o.random)), tokenId, o.value);
    if (expected !== BigInt(t.commitments[o.commitmentIndex] as Hex)) {
      rgFail(o.role === 'recipient' ? 'RECIPIENT_MISMATCH' : 'COMMITMENT_MISMATCH', `${o.role} commitment does not match its preimage`);
    }
  }
}

function checkUnshieldPreimage(t: RailgunTransaction, r: TransactRules): void {
  const p = t.unshieldPreimage;
  if (r.kind === 'transfer') {
    if (BigInt(p.npk) !== 0n || p.token.tokenType !== 0 || !sameAddress(p.token.tokenAddress, ZERO_ADDRESS) || p.token.tokenSubID !== 0n || p.value !== 0n) {
      rgFail('CALLDATA_INVALID', 'transfer carries an unshield preimage');
    }
    return;
  }
  const to = r.unshieldTo ?? rgFail('RECIPIENT_MISMATCH', 'unshield recipient missing');
  if (BigInt(p.npk) !== BigInt(to)) rgFail('RECIPIENT_MISMATCH', 'unshield destination differs from the intent recipient');
  if (p.token.tokenType !== TOKEN_TYPE_ERC20 || p.token.tokenSubID !== 0n) rgFail('UNSUPPORTED_ASSET_TYPE', 'only ERC-20 unshields are supported');
  if (!sameAddress(p.token.tokenAddress, r.token)) rgFail('CALLDATA_INVALID', 'unshield token differs from the intent asset');
  if (p.value !== r.amount) rgFail('AMOUNT_MISMATCH', 'unshield value differs from the intent amount');
  const last = t.commitments[t.commitments.length - 1] as Hex;
  if (noteCommitment(BigInt(p.npk), BigInt(p.token.tokenAddress), p.value) !== BigInt(last)) rgFail('COMMITMENT_MISMATCH', 'last commitment is not the unshield preimage hash');
}

/**
 * Static checks of a populated private transfer / unshield against the intent. Does NOT verify the proof or chain
 * state: see `verify.ts`.
 * @throws RailgunSettlementError TARGET_MISMATCH, CALLDATA_INVALID, CHAIN_MISMATCH, UNSUPPORTED_SHAPE,
 *   UNSUPPORTED_ASSET_TYPE, RECIPIENT_MISMATCH, AMOUNT_MISMATCH, COMMITMENT_MISMATCH.
 */
export function checkTransact(unsigned: UnsignedEvmTransaction, proved: ProvedTransact, r: TransactRules): CheckedTransact {
  if (unsigned.chainId !== r.chainId) rgFail('CHAIN_MISMATCH', 'transaction chain differs from the intent');
  if (!sameAddress(unsigned.to, r.proxy)) rgFail('TARGET_MISMATCH', 'transaction does not target the pinned RAILGUN proxy');
  if (unsigned.value !== 0n) rgFail('CALLDATA_INVALID', 'transact must not carry value');
  const t = decodeTransact(unsigned.data);
  const bp = t.boundParams;
  if (bp.chainID !== BigInt(r.chainId)) rgFail('CHAIN_MISMATCH', 'boundParams.chainID differs from the chain');
  if (!sameAddress(bp.adaptContract, ZERO_ADDRESS) || BigInt(bp.adaptParams) !== 0n) rgFail('CALLDATA_INVALID', 'relay adapt contract calls are not supported');
  if (bp.minGasPrice !== r.minGasPrice) rgFail('CALLDATA_INVALID', 'boundParams.minGasPrice differs from the submission terms');
  const expectedType = r.kind === 'transfer' ? UNSHIELD_TYPE.NONE : UNSHIELD_TYPE.NORMAL;
  if (bp.unshield !== expectedType) rgFail('CALLDATA_INVALID', 'unshield type does not match the operation');
  const n = t.nullifiers.length;
  const m = t.commitments.length;
  const key = n >= 1 && n <= 13 && m >= 1 && m <= 13 ? shapeKey(n, m) : '';
  if (!r.shapes.includes(key)) rgFail('UNSUPPORTED_SHAPE', 'circuit shape is not pinned for this deployment');
  const notes = expectedType === UNSHIELD_TYPE.NONE ? m : m - 1;
  checkCiphertexts(bp, notes);
  const elems = [t.merkleRoot, ...t.nullifiers, ...t.commitments].map((h) => BigInt(h));
  if (!elems.every(inField)) rgFail('CALLDATA_INVALID', 'value is not a SNARK scalar field element');
  if (new Set(t.nullifiers.map((h) => h.toLowerCase())).size !== n) rgFail('CALLDATA_INVALID', 'duplicate nullifier');
  checkProofPoints(t);
  const ownNullifiers = proved.nullifiers.map((h) => h.toLowerCase());
  if (ownNullifiers.length !== n || t.nullifiers.some((h, i) => h.toLowerCase() !== ownNullifiers[i])) rgFail('PORT_OUTPUT_INVALID', 'port nullifiers differ from the calldata');
  checkUnshieldPreimage(t, r);
  checkOutputs(t, proved.outputs, r, notes);
  return Object.freeze({
    transaction: t, shape: Object.freeze({ nullifiers: n, commitments: m, key }), publicSignals: publicSignals(t), proof: toSnarkjsProof(t),
    nullifiers: Object.freeze(t.nullifiers.map((h) => h.toLowerCase() as Hex)), commitments: Object.freeze(t.commitments.map((h) => h.toLowerCase() as Hex)),
  });
}

export interface ShieldRules {
  readonly chainId: number;
  readonly proxy: Hex;
  readonly token: Hex;
  /** Gross amount sent; the shield fee is deducted on chain. */
  readonly amount: bigint;
  readonly recipientMasterPublicKey: bigint;
}

/** `approve(proxy, amount)` calldata (EP-RG-2: spender is the pinned proxy, exact amount). */
export const approvalCalldata = (proxy: Hex, amount: bigint): Hex => encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [proxy, amount] });

/**
 * EP-RG-2 plus note ownership: the shield targets the pinned proxy, shields exactly one ERC-20 note of the intent
 * token and amount, and the note public key is `Poseidon(recipient master public key, random)`.
 * @throws RailgunSettlementError TARGET_MISMATCH, CALLDATA_INVALID, UNSUPPORTED_SHAPE, UNSUPPORTED_ASSET_TYPE,
 *   AMOUNT_MISMATCH, RECIPIENT_MISMATCH, CHAIN_MISMATCH.
 */
export function checkShieldTx(shield: UnsignedEvmTransaction, approval: UnsignedEvmTransaction | null, random: Hex, r: ShieldRules): RailgunShieldRequest {
  for (const tx of approval === null ? [shield] : [approval, shield]) if (tx.chainId !== r.chainId) rgFail('CHAIN_MISMATCH', 'transaction chain differs from the intent');
  if (approval !== null) {
    if (!sameAddress(approval.to, r.token)) rgFail('TARGET_MISMATCH', 'approval does not target the intent token');
    if (approval.value !== 0n || approval.data.toLowerCase() !== approvalCalldata(r.proxy, r.amount).toLowerCase()) rgFail('CALLDATA_INVALID', 'approval must be approve(pinned proxy, exact amount)');
  }
  if (!sameAddress(shield.to, r.proxy)) rgFail('TARGET_MISMATCH', 'shield does not target the pinned RAILGUN proxy');
  if (shield.value !== 0n) rgFail('CALLDATA_INVALID', 'shield must not carry value');
  const reqs = decodeShield(shield.data);
  if (reqs.length !== 1) return rgFail('UNSUPPORTED_SHAPE', 'expected exactly one shield request');
  const p = (reqs[0] as RailgunShieldRequest).preimage;
  if (p.token.tokenType !== TOKEN_TYPE_ERC20 || p.token.tokenSubID !== 0n) rgFail('UNSUPPORTED_ASSET_TYPE', 'only ERC-20 shields are supported');
  if (!sameAddress(p.token.tokenAddress, r.token)) rgFail('CALLDATA_INVALID', 'shield token differs from the intent asset');
  if (p.value !== r.amount) rgFail('AMOUNT_MISMATCH', 'shield value differs from the intent amount');
  const npk = BigInt(p.npk);
  if (!inField(npk) || npk === 0n) rgFail('CALLDATA_INVALID', 'note public key out of range');
  if (notePublicKey(r.recipientMasterPublicKey, BigInt(random)) !== npk) rgFail('RECIPIENT_MISMATCH', 'shielded note does not belong to the intent recipient');
  return reqs[0] as RailgunShieldRequest;
}
