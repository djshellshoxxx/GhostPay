/**
 * CT-1 (Zama fhEVM) evidence qualification at the GhostPay adapter boundary.
 *
 * Pure structural checks on the bytes GhostPay receives from the SDK port and forwards on-chain: handles, the
 * coprocessor input proof (`payConfidential`) and the KMS public-decryption proof (`finalizeUnwrap`). Each rule mirrors
 * a check of the pinned on-chain verifiers or the exact bytes the pinned SDK emits, so malformed or foreign evidence is
 * refused before a transaction is built instead of reverting on-chain (or, for cleartext-runtime proofs, before a
 * plaintext amount reaches calldata).
 *
 * What this does NOT do: it does not recover or verify any signature, does not check the signer set or threshold, and
 * does not verify the ZK proof of knowledge (which never reaches GhostPay). Those stay with the coprocessors, the
 * on-chain `InputVerifier` / `KMSVerifier` and the SDK's own client-side verification. A proof that passes here can
 * still be refused on-chain.
 *
 * Pinned sources (paths under node_modules):
 * - HC = `@fhevm/host-contracts` 0.10.0 `contracts/`; SDK = `@fhevm/sdk` 0.13.2 `_cjs/core/`;
 * - OZ = `@openzeppelin/contracts` `utils/cryptography/ECDSA.sol` (imported by HC/InputVerifier.sol:7, KMSVerifier.sol:4).
 * @security Every refusal is a {@link CtError} with a fixed message: no handle, signature, proof byte or plaintext
 * amount is ever placed in an error.
 */
import { hexToBytes, type Hex } from 'viem';
import { MAX_PROOF_BYTES } from '../calldata.js';
import { CtError, type CtErrorCode } from '../errors.js';

/** Handle version byte (offset 31). HC/shared/Constants.sol:4 (`HANDLE_VERSION = 0`); SDK handle/FhevmHandle.js:46. */
export const CT1_HANDLE_VERSION = 0;
/**
 * `euint64` FHE type id (handle byte 30). HC/shared/FheType.sol:4-10 (`Bool, Uint4, Uint8, Uint16, Uint32, Uint64` ->
 * Uint64 = 5); SDK handle/FheType.js:39 (`euint64: 5`). Checked on-chain by HC/FHEVMExecutor.sol:723-724.
 */
export const CT1_EUINT64_FHE_TYPE = 5;
/** Index byte (offset 21) of every computed handle. HC/FHEVMExecutor.sol:794-795; SDK handle/FhevmHandle.js:92-94. */
export const CT1_COMPUTED_HANDLE_INDEX = 0xff;
/**
 * Reviewed upper bound on coprocessor signatures in one input proof. The format allows 255 (u8 header,
 * HC/InputVerifier.sol:267); the local mock uses 1 (`INPUT_VERIFIER_THRESHOLD: 1`, @fhevm/hardhat-plugin
 * _cjs/internal/constants.js:9). The live Sepolia signer count is UNVERIFIED: recheck at live qualification.
 */
export const MAX_INPUT_PROOF_SIGNERS = 32;
/** Reviewed upper bound on KMS signatures in one decryption proof (u8 header, HC/KMSVerifier.sol:200). UNVERIFIED live, as above. */
export const MAX_DECRYPTION_PROOF_SIGNERS = 32;
/**
 * The only input-proof extraData the real SDK emits: SDK coprocessor/encrypt.js:7 (`hardCodedExtraData = '0x00'`),
 * appended verbatim by coprocessor/InputProof-p.js:120. The cleartext runtime appends the PLAINTEXT values before it
 * (SDK modules/encrypt/mock.js:102-103), so anything else is refused.
 */
export const CT1_INPUT_PROOF_EXTRA_DATA: Hex = '0x00';
/** KMS extraData v1 tag (SDK kms/kmsExtraData-p.js:33) and its encoded length `1 + 32` (kmsExtraData-p.js:138, 183-191). */
const KMS_EXTRA_DATA_V1 = 0x01;
const KMS_EXTRA_DATA_V1_BYTES = 33;

/** secp256k1 group order n (SEC 2 v2, section 2.4.1). */
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
/** OZ ECDSA low-s bound: `s > 0x7FFF...20A0` (= n/2) is refused (OZ 5.6.1 ECDSA.sol:185-186, `InvalidSignatureS`). */
const SECP256K1_HALF_N = SECP256K1_N >> 1n;
const UINT64_MAX = (1n << 64n) - 1n;

/** Input-proof framing: `u8 numHandles | u8 numSigners | bytes32 handles[n] | bytes65 sigs[s] | extraData` (HC/InputVerifier.sol:262-310). */
const HANDLE_BYTES = 32;
const SIGNATURE_BYTES = 65;
const INPUT_HEADER_BYTES = 2;
/** Largest structurally valid CT-1 input proof for one handle: 2 + 32 + 65 * 32 + 1 bytes. */
const MAX_INPUT_PROOF_BYTES = INPUT_HEADER_BYTES + HANDLE_BYTES + SIGNATURE_BYTES * MAX_INPUT_PROOF_SIGNERS + 1;
/** Largest structurally valid decryption proof: 1 + 65 * 32 + 33 bytes. */
const MAX_DECRYPTION_PROOF_BYTES = 1 + SIGNATURE_BYTES * MAX_DECRYPTION_PROOF_SIGNERS + KMS_EXTRA_DATA_V1_BYTES;

/** Decoded fields of a 32-byte fhEVM handle (layout: HC/FHEVMExecutor.sol:779-781, SDK handle/FhevmHandle.js:47-51). */
export interface Ct1Handle {
  /** Byte 21: input index (0..254) or 255 for a computed handle. */
  readonly index: number;
  /** Bytes 22..29: uint64 big-endian host chain id. */
  readonly chainId: bigint;
  /** Byte 30: FHE type id (5 = euint64). */
  readonly fheType: number;
  /** Byte 31: handle version (0). */
  readonly version: number;
}

/** Framing of an input proof (no semantic checks). */
export interface Ct1InputProofParts {
  readonly numHandles: number;
  readonly numSigners: number;
  readonly handles: readonly Hex[];
  readonly signatures: readonly Hex[];
  readonly extraData: Hex;
}

/** Framing of a public-decryption proof (no semantic checks). */
export interface Ct1DecryptionProofParts {
  readonly numSigners: number;
  readonly signatures: readonly Hex[];
  readonly extraData: Hex;
}

type InvalidCode = Extract<CtErrorCode, 'INVALID_INPUT' | 'INPUT_PROOF_INVALID' | 'DECRYPTION_PROOF_INVALID' | 'DECRYPT_FAILED'>;

function fail(code: InvalidCode, message: string): never {
  throw new CtError(code, message);
}

/** Decodes `0x`-prefixed, even-length hex of at most `maxBytes` bytes (length checked before the pattern). */
function hexBytes(value: unknown, maxBytes: number, code: InvalidCode, what: string): Uint8Array {
  if (typeof value !== 'string') fail(code, `${what} must be a hex string`);
  if (value.length > 2 + 2 * maxBytes) fail(code, `${what} exceeds its size limit`);
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) fail(code, `${what} must be even-length 0x hex`);
  return hexToBytes(value as Hex);
}

const toHex = (b: Uint8Array): Hex => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
const toBig = (b: Uint8Array): bigint => BigInt(toHex(b));

function readHandle(handle: unknown, code: InvalidCode): Ct1Handle {
  if (typeof handle !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(handle)) fail(code, 'handle must be 32 bytes of 0x hex');
  const b = hexToBytes(handle as Hex);
  return {
    index: b[21] ?? 0,
    chainId: toBig(b.subarray(22, 30)),
    fheType: b[30] ?? 0,
    version: b[31] ?? 0,
  };
}

function assertChainId(chainId: number): bigint {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) fail('INVALID_INPUT', 'chainId must be a positive integer');
  return BigInt(chainId);
}

/** Checks version, type and chain of a parsed handle; `index` is checked by the caller. */
function assertEuint64OnChain(h: Ct1Handle, chainId: bigint, code: InvalidCode): void {
  if (h.version !== CT1_HANDLE_VERSION) fail(code, 'handle version is not supported');
  if (h.fheType !== CT1_EUINT64_FHE_TYPE) fail(code, 'handle is not a euint64');
  if (h.chainId !== chainId) fail(code, 'handle belongs to another chain');
}

/**
 * Decodes the fields of a 32-byte handle. Does not judge them.
 * @throws {CtError} `INVALID_INPUT` unless `handle` is a 32-byte `0x` hex string.
 */
export function parseCt1Handle(handle: Hex): Ct1Handle {
  return readHandle(handle, 'INVALID_INPUT');
}

/**
 * Asserts the handle the SDK returned for GhostPay's single `euint64` input: version 0, type euint64, index 0 (one value
 * per request; HC/InputVerifier.sol:270 needs `index < numHandles`), chain id bytes == `chainId` (HC/InputVerifier.sol:250-254).
 * @throws {CtError} `INPUT_PROOF_INVALID` for any mismatch; `INVALID_INPUT` for a bad `chainId` argument.
 */
export function assertCt1InputHandle(handle: Hex, chainId: number): void {
  const expected = assertChainId(chainId);
  const h = readHandle(handle, 'INPUT_PROOF_INVALID');
  assertEuint64OnChain(h, expected, 'INPUT_PROOF_INVALID');
  if (h.index !== 0) fail('INPUT_PROOF_INVALID', 'handle is not the first input handle');
}

/**
 * Asserts a computed `euint64` handle of `chainId` (an unwrap request id, a balance or transfer result): version 0,
 * type euint64, index byte 0xff (HC/FHEVMExecutor.sol:793-802 `_appendMetadataToPrehandle`), chain id bytes == `chainId`.
 * @throws {CtError} `INVALID_INPUT`.
 */
export function assertCt1ComputedHandle(handle: Hex, chainId: number): void {
  const expected = assertChainId(chainId);
  const h = readHandle(handle, 'INVALID_INPUT');
  assertEuint64OnChain(h, expected, 'INVALID_INPUT');
  if (h.index !== CT1_COMPUTED_HANDLE_INDEX) fail('INVALID_INPUT', 'handle is not a computed handle');
}

/**
 * Asserts a non-zero `euint64` handle of `chainId` with any index (input or computed): what user decryption accepts.
 * @throws {CtError} `INVALID_INPUT`.
 */
export function assertCt1Handle(handle: Hex, chainId: number): void {
  const expected = assertChainId(chainId);
  assertEuint64OnChain(readHandle(handle, 'INVALID_INPUT'), expected, 'INVALID_INPUT');
}

/**
 * Splits an input proof into its fields, as HC/InputVerifier.sol:264-310 and SDK coprocessor/InputProof-p.js:136-189
 * do: requires `numHandles >= 1` and at least `2 + 32 * numHandles + 65 * numSigners` bytes; the rest is extraData.
 * @throws {CtError} `INVALID_INPUT` on non-hex, truncated or over-`MAX_PROOF_BYTES` input.
 */
export function parseCt1InputProof(inputProof: Hex): Ct1InputProofParts {
  const b = hexBytes(inputProof, MAX_PROOF_BYTES, 'INVALID_INPUT', 'input proof');
  return splitInputProof(b, 'INVALID_INPUT');
}

function splitInputProof(b: Uint8Array, code: InvalidCode): Ct1InputProofParts {
  if (b.length < INPUT_HEADER_BYTES) fail(code, 'input proof is truncated');
  const numHandles = b[0] ?? 0;
  const numSigners = b[1] ?? 0;
  if (numHandles === 0) fail(code, 'input proof carries no handle');
  const sigStart = INPUT_HEADER_BYTES + HANDLE_BYTES * numHandles;
  const extraStart = sigStart + SIGNATURE_BYTES * numSigners;
  if (b.length < extraStart) fail(code, 'input proof is truncated');
  const handles: Hex[] = [];
  for (let i = 0; i < numHandles; i++) handles.push(toHex(b.subarray(INPUT_HEADER_BYTES + HANDLE_BYTES * i, INPUT_HEADER_BYTES + HANDLE_BYTES * (i + 1))));
  const signatures: Hex[] = [];
  for (let j = 0; j < numSigners; j++) signatures.push(toHex(b.subarray(sigStart + SIGNATURE_BYTES * j, sigStart + SIGNATURE_BYTES * (j + 1))));
  return { numHandles, numSigners, handles, signatures, extraData: toHex(b.subarray(extraStart)) };
}

/**
 * The signature rules OZ ECDSA.recover (via HC/InputVerifier.sol:519-521 `_recoverSigner`) and the ecrecover precompile
 * enforce, checked without recovering: `v` in {27, 28} (65-byte form, `v` used as-is, OZ 5.6.1 ECDSA.sol:61-76; any
 * other `v` makes ecrecover return 0, ECDSA.sol:190-192), `0 < r < n` (precompile range, Yellow Paper appendix F),
 * `0 < s <= n/2` (low-s, ECDSA.sol:185-186), and no two
 * byte-identical signatures (on-chain a repeat is not counted, HC/InputVerifier.sol:462-466; the SDK refuses duplicate
 * signers). Two different signatures by one signer are NOT detected here (that needs recovery).
 */
function assertSignatures(signatures: readonly Hex[], code: InvalidCode, what: string): void {
  const seen = new Set<string>();
  for (const sig of signatures) {
    const b = hexToBytes(sig);
    const r = toBig(b.subarray(0, 32));
    const s = toBig(b.subarray(32, 64));
    const v = b[64];
    if (v !== 27 && v !== 28) fail(code, `${what} signature has an invalid recovery byte`);
    if (r === 0n || r >= SECP256K1_N) fail(code, `${what} signature has an invalid r`);
    if (s === 0n || s > SECP256K1_HALF_N) fail(code, `${what} signature is not low-s`);
    const key = sig.toLowerCase();
    if (seen.has(key)) fail(code, `${what} signatures must be distinct`);
    seen.add(key);
  }
}

/**
 * Asserts a CT-1 input proof for GhostPay's single-value request, against `handle`:
 * even-length `0x` hex; `numHandles == 1`; `1 <= numSigners <= MAX_INPUT_PROOF_SIGNERS`; length exactly
 * `35 + 65 * numSigners` with extraData exactly `0x00` (refuses cleartext-runtime proofs, which carry the plaintext
 * amount); the embedded handle equals `handle`; each signature passes the low-s / `v` / `r` rules; no duplicates.
 * @throws {CtError} `INPUT_PROOF_INVALID`.
 * @security Structural only: signatures are not verified (see the module note).
 */
export function assertCt1InputProof(inputProof: Hex, handle: Hex): void {
  const code = 'INPUT_PROOF_INVALID';
  const b = hexBytes(inputProof, MAX_INPUT_PROOF_BYTES, code, 'input proof');
  if (b.length < INPUT_HEADER_BYTES) fail(code, 'input proof is truncated');
  if (b[0] !== 1) fail(code, 'input proof must carry exactly one handle');
  const numSigners = b[1] ?? 0;
  if (numSigners < 1 || numSigners > MAX_INPUT_PROOF_SIGNERS) fail(code, 'input proof signer count is out of range');
  const parts = splitInputProof(b, code);
  if (parts.extraData !== CT1_INPUT_PROOF_EXTRA_DATA) fail(code, 'input proof extraData must be exactly 0x00');
  readHandle(handle, code);
  if (parts.handles[0] !== handle.toLowerCase()) fail(code, 'input proof does not carry the encrypted handle');
  assertSignatures(parts.signatures, code, 'input proof');
}

/**
 * Asserts the `{ handle, inputProof }` a {@link ZamaSession} returned for one `euint64` on `chainId`
 * ({@link assertCt1InputHandle} plus {@link assertCt1InputProof}) and returns it unchanged.
 * @throws {CtError} `INPUT_PROOF_INVALID` (also for a missing or non-object result).
 */
export function assertCt1InputEvidence(evidence: { handle: Hex; inputProof: Hex }, chainId: number): { handle: Hex; inputProof: Hex } {
  if (typeof evidence !== 'object' || evidence === null) fail('INPUT_PROOF_INVALID', 'encryption returned no evidence');
  const { handle, inputProof } = evidence;
  assertCt1InputHandle(handle, chainId);
  assertCt1InputProof(inputProof, handle);
  return { handle, inputProof };
}

/**
 * Splits a public-decryption proof: `u8 numSigners | bytes65 sigs[n] | extraData` (HC/KMSVerifier.sol:195-223;
 * SDK kms/PublicDecryptionProof-p.js:63-71).
 * @throws {CtError} `INVALID_INPUT` on non-hex, empty or truncated input.
 */
export function parseCt1DecryptionProof(proof: Hex): Ct1DecryptionProofParts {
  return splitDecryptionProof(hexBytes(proof, MAX_PROOF_BYTES, 'INVALID_INPUT', 'decryption proof'), 'INVALID_INPUT');
}

function splitDecryptionProof(b: Uint8Array, code: InvalidCode): Ct1DecryptionProofParts {
  if (b.length < 1) fail(code, 'decryption proof is empty');
  const numSigners = b[0] ?? 0;
  const extraStart = 1 + SIGNATURE_BYTES * numSigners;
  if (b.length < extraStart) fail(code, 'decryption proof is truncated');
  const signatures: Hex[] = [];
  for (let j = 0; j < numSigners; j++) signatures.push(toHex(b.subarray(1 + SIGNATURE_BYTES * j, 1 + SIGNATURE_BYTES * (j + 1))));
  return { numSigners, signatures, extraData: toHex(b.subarray(extraStart)) };
}

/**
 * Asserts a KMS public-decryption proof as the pinned SDK builds it (SDK kms/PublicDecryptionProof-p.js:58-71):
 * `1 <= numSigners <= MAX_DECRYPTION_PROOF_SIGNERS`, signatures as for input proofs, and extraData exactly one of
 * - empty: KMS extraData v0 is signed and sent as `0x` (SDK kms/kmsExtraData-p.js:172-174); the SDK takes this path for
 *   KMSVerifier < 0.2 (readKmsSignersContext-p.js:15-16), e.g. the pinned HC KMSVerifier 0.1.0 (KMSVerifier.sol:80-86);
 * - `0x01 || contextId` (33 bytes, contextId != 0): v1 (kmsExtraData-p.js:137-148, 183-192), which SDK 0.13.2 emits
 *   for KMSVerifier >= 0.2 (readKmsSignersContext-p.js:18-19, 41-46).
 * v2 (`0x02 || contextId || epochId`) is refused: SDK 0.13.2 is capped at protocol API 0.13 and refuses to produce it
 * (readKmsSignersContext-p.js:49-51; runtime/sdkProtocolApiVersion.js:4-6).
 * @throws {CtError} `DECRYPTION_PROOF_INVALID`.
 * @security Structural only: the KMS signatures are not verified and the cleartext is not bound here.
 */
export function assertCt1DecryptionProof(proof: Hex): void {
  const code = 'DECRYPTION_PROOF_INVALID';
  const b = hexBytes(proof, MAX_DECRYPTION_PROOF_BYTES, code, 'decryption proof');
  if (b.length < 1) fail(code, 'decryption proof is empty');
  const numSigners = b[0] ?? 0;
  if (numSigners < 1 || numSigners > MAX_DECRYPTION_PROOF_SIGNERS) fail(code, 'decryption proof signer count is out of range');
  const parts = splitDecryptionProof(b, code);
  const extra = hexToBytes(parts.extraData);
  const v0 = extra.length === 0;
  const v1 = extra.length === KMS_EXTRA_DATA_V1_BYTES && extra[0] === KMS_EXTRA_DATA_V1 && toBig(extra.subarray(1)) !== 0n;
  if (!v0 && !v1) fail(code, 'decryption proof extraData is not a supported KMS context encoding');
  assertSignatures(parts.signatures, code, 'decryption proof');
}

/**
 * Asserts a decrypted `euint64` cleartext: a bigint in `[0, 2^64 - 1]` (SDK handle/FheType.js:64-73, 94-101).
 * @param code Error code on failure: `DECRYPTION_PROOF_INVALID` (default, public decryption) or `DECRYPT_FAILED` (user decryption).
 * @throws {CtError} with `code`; the value is never placed in the message.
 */
export function assertEuint64Cleartext(value: bigint, code: 'DECRYPTION_PROOF_INVALID' | 'DECRYPT_FAILED' = 'DECRYPTION_PROOF_INVALID'): void {
  if (typeof value !== 'bigint' || value < 0n || value > UINT64_MAX) fail(code, 'decrypted value is not a euint64');
}
