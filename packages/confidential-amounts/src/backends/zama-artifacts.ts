import type { Hex } from 'viem';
import { UINT64_MAX } from '../abi.js';
import { assertProofBytes, MAX_PROOF_BYTES } from '../calldata.js';
import { CtError, requireInput } from '../errors.js';

/**
 * P13-07 artifact and response pinning for the CT-1 (Zama) SDK path.
 *
 * Two kinds of artifact reach the SDK:
 * 1. Bundled code (`@zama-fhe/sdk`, `@fhevm/sdk`, the TFHE/TKMS WASM). It arrives through the npm lockfile
 *    (sha512 integrity) and is pinned again here by version and WASM sha256 so a qualification run can record it.
 * 2. The FHE public key and PKE CRS (~50 MB). By default the SDK asks the relayer's `v2/keyurl` for URLs and downloads
 *    them with no integrity check of its own. P13-07 replaces that: the key is fetched here from a reviewed pin
 *    (URL, id, size, sha256), verified, and handed to the SDK as `fheEncryptionKey`. Live key-fetch behaviour and
 *    the SDK's process-global cache still require qualification (Q-ART-2).
 *    No reviewed pin exists yet (no network to Zama from the build sandbox), so every pin is `null` and the
 *    qualification composition refuses to start: unsupported verification is an explicit gap, never a silent fetch.
 */

/** A downloadable artifact pinned by a reviewer. `sha256` is 64 lowercase hex characters without `0x`. */
export interface PinnedBlob {
  /** Identifier the relayer/KMS publishes for this key or CRS (`dataId`). */
  readonly id: string;
  /** Exact HTTPS URL. Redirects are refused, so this must be the final location. */
  readonly url: string;
  /** Exact byte length. One byte more or less is refused. */
  readonly size: number;
  /** SHA-256 of the bytes, lowercase hex, no prefix. */
  readonly sha256: string;
}

/** Reviewed key material and module versions for one chain. `null` blobs mean "not reviewed": refuse. */
export interface FheKeyPin {
  readonly chainId: number;
  /** Disclosed relayer origin the key belongs to (key metadata; the SDK checks it against its chain config). */
  readonly relayerUrl: string;
  /** The only HTTPS origins key artifacts may be fetched from (disclosed key hosts). Empty refuses every download. */
  readonly origins: readonly string[];
  readonly publicKey: PinnedBlob | null;
  readonly crs: (PinnedBlob & { readonly capacity: 2048 }) | null;
  /** TFHE WASM module version the SDK must load (no on-chain auto-resolution). */
  readonly tfhe: '1.5.3';
  /** TKMS WASM module version for user/public decryption. */
  readonly kms: '0.13.10';
}

/** Bundled SDK provenance recorded for a qualification run. Values were read from `node_modules` and the lockfile. */
export const ZAMA_SDK_PROVENANCE = Object.freeze({
  sdk: '@zama-fhe/sdk',
  sdkVersion: '3.7.1',
  sdkLockIntegrity: 'sha512-TDW76u6Tqu+/6tpwqJ3/fw2ZdUC/KAZ1WctuzDkncABbg0mOkM3xFyPyfsI7hfS6f4FnwdZKNlu0F4VdTVvJpg==',
  engine: '@fhevm/sdk',
  engineVersion: '0.13.2',
  /** `@fhevm/sdk/wasm/tfhe/v1.5.3/tfhe_bg.wasm`, the module P13-07 pins (`FheKeyPin.tfhe`). */
  tfheWasm: Object.freeze({
    version: '1.5.3',
    size: 4_997_890,
    sha256: 'dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec',
  }),
  /** `@fhevm/sdk/wasm/tkms/v0.13.10/kms_lib_bg.wasm` (`FheKeyPin.kms`). */
  kmsWasm: Object.freeze({
    version: '0.13.10',
    size: 639_056,
    sha256: '31cfb31392445ae2630f560b961edd21c72e40d58cb20c455f9fc4d4750bb9a0',
  }),
});

/** Hard ceiling on one fetched key artifact, before the exact pinned size applies. */
export const MAX_FHE_ARTIFACT_BYTES = 96 * 1024 * 1024;

/**
 * Reviewed key pins for CT-1. Sepolia is unpinned: nobody has reviewed the live key and CRS (P13-07 qualification gap
 * Q-ART-1). The module versions are the non-prerelease ones bundled with `@fhevm/sdk` 0.13.2; which ones the live
 * Sepolia protocol requires was not read (no RPC) and must be confirmed in the same review.
 */
export const CT1_FHE_KEY_PINS: Readonly<Record<number, FheKeyPin>> = Object.freeze({
  11155111: Object.freeze({
    chainId: 11155111,
    relayerUrl: 'https://relayer.testnet.zama.org',
    origins: Object.freeze([]),
    publicKey: null,
    crs: null,
    tfhe: '1.5.3',
    kms: '0.13.10',
  }),
});

const SHA256_RE = /^[0-9a-f]{64}$/;

/** @internal Throws `ARTIFACT_UNPINNED` unless the pin is complete and well-formed. */
export function assertKeyPin(pin: FheKeyPin | undefined, chainId: number): asserts pin is FheKeyPin & {
  readonly publicKey: PinnedBlob;
  readonly crs: PinnedBlob & { readonly capacity: 2048 };
} {
  const isBlob = (b: unknown): boolean => typeof b === 'object' && b !== null;
  if (pin === undefined || pin.chainId !== chainId || pin.publicKey === null || pin.crs === null || !isBlob(pin.publicKey) || !isBlob(pin.crs)) {
    throw new CtError('ARTIFACT_UNPINNED', 'no reviewed FHE key pin for this chain');
  }
  for (const b of [pin.publicKey, pin.crs]) assertBlob(b);
  requireInput(pin.crs.capacity === 2048, 'crs capacity must be 2048');
  requireInput(
    Array.isArray(pin.origins) && pin.origins.length > 0 && pin.origins.every((o) => typeof o === 'string' && /^https:\/\/[a-z0-9.-]+(?::\d+)?$/.test(o)),
    'key host origins must be explicit https origins',
  );
  for (const b of [pin.publicKey, pin.crs]) {
    requireInput(pin.origins.includes(new URL(b.url).origin), 'pinned artifact url is outside the disclosed key hosts');
  }
  requireInput(typeof pin.relayerUrl === 'string' && pin.relayerUrl.startsWith('https://'), 'key relayer origin must be https');
  // Module versions are typed literals, but a JSON or cast config could select another bundled WASM at runtime.
  requireInput(
    pin.tfhe === ZAMA_SDK_PROVENANCE.tfheWasm.version && pin.kms === ZAMA_SDK_PROVENANCE.kmsWasm.version,
    'pinned FHE module versions differ from the bundled SDK provenance',
  );
}

/** @internal Validates one {@link PinnedBlob}. */
function assertBlob(b: PinnedBlob): void {
  requireInput(typeof b.id === 'string' && b.id.length > 0 && b.id.length <= 256, 'pinned artifact id is invalid');
  requireInput(typeof b.sha256 === 'string' && SHA256_RE.test(b.sha256), 'pinned artifact sha256 is invalid');
  requireInput(Number.isSafeInteger(b.size) && b.size > 0 && b.size <= MAX_FHE_ARTIFACT_BYTES, 'pinned artifact size is invalid');
  // A string only: `new URL` would also accept (and a later fetch re-coerce) an object with a changing toString/href.
  requireInput(typeof b.url === 'string', 'pinned artifact url is invalid');
  let u: URL;
  try {
    u = new URL(b.url);
  } catch {
    throw new CtError('INVALID_INPUT', 'pinned artifact url is invalid');
  }
  requireInput(u.protocol === 'https:' && u.username === '' && u.password === '' && u.hash === '', 'pinned artifact url must be plain https');
}

/** Minimal `fetch` shape used here (WHATWG fetch). Injected so tests and the qualification run control egress. */
export type ArtifactFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Request settings for every artifact fetch: no cookies, no referrer, no cache, no redirects. */
export const ARTIFACT_REQUEST_INIT: Readonly<RequestInit> = Object.freeze({
  method: 'GET',
  redirect: 'error',
  credentials: 'omit',
  cache: 'no-store',
  referrerPolicy: 'no-referrer',
  mode: 'cors',
});

/** @internal Reads each known artifact field once; the caller contains capture errors and validates the copy. */
function capturePinnedBlob(blob: PinnedBlob): PinnedBlob {
  return { id: blob.id, url: blob.url, size: blob.size, sha256: blob.sha256 };
}

/** @internal Captures both request capabilities before work starts; accessor failures stay redacted. */
function snapshotArtifactRequest(o: { fetch: ArtifactFetch; signal?: AbortSignal }): { fetch: ArtifactFetch; signal?: AbortSignal } {
  let signal: AbortSignal | undefined;
  try {
    signal = o.signal;
    const fetch = o.fetch;
    return { fetch, ...(signal === undefined ? {} : { signal }) };
  } catch {
    if (aborted(signal)) throw new CtError('CANCELLED', 'artifact download cancelled');
    throw new CtError('BACKEND_UNAVAILABLE', 'artifact download failed');
  }
}

/**
 * Downloads one pinned artifact and verifies size and sha256 before returning it.
 * Refuses redirects, a different final URL, a declared or streamed length other than the pin (one over is refused
 * without reading further), and any digest mismatch. Errors carry fixed messages only (no URL, status or body).
 */
export async function fetchPinnedBlob(blob: PinnedBlob, o: { fetch: ArtifactFetch; signal?: AbortSignal }): Promise<Uint8Array> {
  let pin: PinnedBlob;
  try {
    pin = capturePinnedBlob(blob);
  } catch {
    throw new CtError('INVALID_INPUT', 'pinned artifact descriptor could not be read');
  }
  // Validate and use only the captured values, including when the caller supplied changing accessors.
  assertBlob(pin);
  const { fetch: fetchArtifact, signal } = snapshotArtifactRequest(o);
  let res: Response;
  try {
    res = await fetchArtifact(pin.url, { ...ARTIFACT_REQUEST_INIT, ...(signal ? { signal } : {}) });
  } catch {
    if (aborted(signal)) throw new CtError('CANCELLED', 'artifact download cancelled');
    throw new CtError('BACKEND_UNAVAILABLE', 'artifact download failed');
  }
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    if (!res.ok || res.redirected || (res.url !== '' && res.url !== pin.url) || res.body === null) {
      throw new CtError('ARTIFACT_MISMATCH', 'artifact response refused');
    }
    const declared = res.headers.get('content-length');
    if (declared !== null && declared !== String(pin.size)) throw new CtError('ARTIFACT_MISMATCH', 'artifact size mismatch');
    bytes = await readExactly(res.body, pin.size, signal);
  } catch (e) {
    if (e instanceof CtError) throw e;
    // A response object that throws from its own accessors or stream is refused, never propagated.
    if (aborted(signal)) throw new CtError('CANCELLED', 'artifact download cancelled');
    throw new CtError('ARTIFACT_MISMATCH', 'artifact response refused');
  }
  const digest = await sha256Hex(bytes);
  if (digest !== pin.sha256) throw new CtError('ARTIFACT_MISMATCH', 'artifact digest mismatch');
  return bytes;
}

/** @internal Re-reads the abort flag (a plain property read would be narrowed away by the compiler across awaits). */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** @internal Reads a stream into a buffer of exactly `size` bytes; one byte over or under is refused. */
async function readExactly(
  body: ReadableStream<Uint8Array>,
  size: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Uint8Array(new ArrayBuffer(size));
  const reader = body.getReader();
  let n = 0;
  try {
    for (;;) {
      if (aborted(signal)) throw new CtError('CANCELLED', 'artifact download cancelled');
      let r: ReadableStreamReadResult<Uint8Array>;
      try {
        r = await reader.read();
      } catch {
        if (aborted(signal)) throw new CtError('CANCELLED', 'artifact download cancelled');
        throw new CtError('BACKEND_UNAVAILABLE', 'artifact download failed');
      }
      if (r.done) break;
      // A chunk that is not bytes (a hostile or foreign stream) would leave the byte count undefined and never end.
      if (!(r.value instanceof Uint8Array)) throw new CtError('ARTIFACT_MISMATCH', 'artifact size mismatch');
      if (n + r.value.byteLength > size) throw new CtError('ARTIFACT_MISMATCH', 'artifact size mismatch');
      out.set(r.value, n);
      n += r.value.byteLength;
    }
  } finally {
    try {
      void Promise.resolve(reader.cancel()).catch(() => undefined);
    } catch {
      // Best-effort stream cleanup must not mask download or validation results.
    }
  }
  if (n !== size) throw new CtError('ARTIFACT_MISMATCH', 'artifact size mismatch');
  return out;
}

/** SHA-256 of `bytes` as lowercase hex (WebCrypto; available in browsers and Node >= 20). */
export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let s = '';
  for (const b of d) s += b.toString(16).padStart(2, '0');
  return s;
}

/** The `fheEncryptionKey` value `@fhevm/sdk` 0.13.2 accepts (`FheEncryptionKeyBytes`), built only from verified bytes. */
export interface VerifiedFheKey {
  readonly publicKeyBytes: { readonly id: string; readonly bytes: Uint8Array };
  readonly crsBytes: { readonly id: string; readonly capacity: 2048; readonly bytes: Uint8Array };
  readonly metadata: { readonly relayerUrl: string; readonly chainId: number };
}

/** Downloads and verifies the pinned public key and CRS of `chainId`. Refuses when the chain has no reviewed pin. */
export async function loadVerifiedFheKey(
  chainId: number,
  o: { fetch: ArtifactFetch; signal?: AbortSignal; pins?: Readonly<Record<number, FheKeyPin>> },
): Promise<VerifiedFheKey> {
  let pin: FheKeyPin | undefined;
  try {
    const supplied = (o.pins ?? CT1_FHE_KEY_PINS)[chainId];
    if (supplied !== undefined) {
      const { chainId: pinnedChainId, relayerUrl, origins, publicKey, crs, tfhe, kms } = supplied;
      pin = {
        chainId: pinnedChainId,
        relayerUrl,
        origins: [...origins],
        publicKey: publicKey === null ? null : capturePinnedBlob(publicKey),
        crs: crs === null ? null : { ...capturePinnedBlob(crs), capacity: crs.capacity },
        tfhe,
        kms,
      };
    }
  } catch {
    throw new CtError('INVALID_INPUT', 'FHE key pin could not be read');
  }
  // Preserve missing/null-pin refusal while validating only our private snapshot.
  assertKeyPin(pin, chainId);
  const request = snapshotArtifactRequest(o);
  // Sequential on purpose: halves peak memory and keeps one artifact request in flight.
  const pk = await fetchPinnedBlob(pin.publicKey, request);
  const crs = await fetchPinnedBlob(pin.crs, request);
  return Object.freeze({
    publicKeyBytes: Object.freeze({ id: pin.publicKey.id, bytes: pk }),
    crsBytes: Object.freeze({ id: pin.crs.id, capacity: 2048 as const, bytes: crs }),
    metadata: Object.freeze({ relayerUrl: pin.relayerUrl, chainId: pin.chainId }),
  });
}

/** fhEVM handle layout (`@fhevm/sdk` 0.13.2 `FhevmHandle`): hash21 | index | chainId (uint64 BE) | fheType | version. */
export const FHE_TYPE_EUINT64 = 5;
/** Ciphertext handle version the pinned SDK produces. */
export const FHE_HANDLE_VERSION = 0;
/** Index byte (offset 21) of every computed handle (`@fhevm/host-contracts` 0.10.0 `FHEVMExecutor.sol` `_appendMetadataToPrehandle`). */
export const FHE_COMPUTED_HANDLE_INDEX = 0xff;
/** Upper bound on an input proof returned by the SDK for one euint64 (bytes): the calldata bound {@link MAX_PROOF_BYTES}. */
export const MAX_INPUT_PROOF_BYTES = MAX_PROOF_BYTES;
/**
 * Reviewed upper bound on coprocessor signatures in one input proof. The format allows 255 (u8 header,
 * `InputVerifier.sol`); the local mock uses 1. The live Sepolia signer count was not read: recheck at live qualification.
 */
export const MAX_INPUT_PROOF_SIGNERS = 32;
/** Reviewed upper bound on KMS signatures in one public-decryption proof (u8 header, `KMSVerifier.sol`). Not read live either. */
export const MAX_DECRYPTION_PROOF_SIGNERS = 32;

/** Which handles {@link assertSdkHandle} accepts: a fresh input (index != 0xff), a computed result (index 0xff), or either. */
export type SdkHandleKind = 'input' | 'computed' | 'any';

/**
 * Checks a handle before it is used: 32 bytes, euint64, the expected chain, the pinned version and the index kind
 * (`input`: not a computed index; `computed`: index 0xff, e.g. an unwrap request id; `any`). The default code is
 * `RESPONSE_INVALID` (an SDK response); callers checking their own input pass `INVALID_INPUT`.
 */
export function assertSdkHandle(
  handle: unknown,
  o: { chainId: number; kind: SdkHandleKind; code?: 'RESPONSE_INVALID' | 'INVALID_INPUT' },
): asserts handle is Hex {
  const code = o.code ?? 'RESPONSE_INVALID';
  if (typeof handle !== 'string' || handle.length !== 66 || !/^0x[0-9a-fA-F]{64}$/.test(handle)) {
    throw new CtError(code, 'SDK returned a malformed handle');
  }
  const b = (i: number): number => parseInt(handle.slice(2 + i * 2, 4 + i * 2), 16);
  const chain = BigInt(`0x${handle.slice(2 + 22 * 2, 2 + 30 * 2)}`);
  if (chain !== BigInt(o.chainId)) throw new CtError(code, 'SDK handle is bound to another chain');
  if (b(30) !== FHE_TYPE_EUINT64) throw new CtError(code, 'SDK handle has the wrong ciphertext type');
  if (b(31) !== FHE_HANDLE_VERSION) throw new CtError(code, 'SDK handle has an unsupported version');
  if (o.kind === 'input' && b(21) === FHE_COMPUTED_HANDLE_INDEX) throw new CtError(code, 'SDK input handle is a computed handle');
  if (o.kind === 'computed' && b(21) !== FHE_COMPUTED_HANDLE_INDEX) throw new CtError(code, 'handle is not a computed handle');
}

/** Checks an SDK input proof: non-empty, even-length hex, at most {@link MAX_INPUT_PROOF_BYTES} (the cheap pre-filter). */
export function assertInputProof(proof: unknown): asserts proof is Hex {
  try {
    assertProofBytes(proof, 'input proof');
  } catch {
    throw new CtError('RESPONSE_INVALID', 'SDK returned a malformed input proof');
  }
}

/** @internal Rejects a decrypted value outside euint64 (a malformed or malicious response). The value is never echoed. */
export function assertUint64(v: unknown): bigint {
  if (typeof v !== 'bigint' || v < 0n || v > UINT64_MAX) throw new CtError('RESPONSE_INVALID', 'SDK returned an out-of-range value');
  return v;
}

// ---- Evidence structure (P13-15). Each rule mirrors a check of the pinned on-chain verifiers or the exact bytes the
// pinned SDK emits (`@fhevm/host-contracts` 0.10.0 `InputVerifier.sol`, `KMSVerifier.sol`; `@fhevm/sdk` 0.13.2
// `coprocessor/InputProof-p.js`, `kms/PublicDecryptionProof-p.js`, `kms/kmsExtraData-p.js`; OpenZeppelin `ECDSA.sol`).
// Structural only: no signature is recovered, no signer set or threshold is checked and the ZK proof of knowledge never
// reaches GhostPay. A proof that passes here can still be refused on-chain.

/** secp256k1 group order n (SEC 2 v2, section 2.4.1). */
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
/** OpenZeppelin ECDSA low-s bound: `s > n/2` is refused (`InvalidSignatureS`). */
const SECP256K1_HALF_N = SECP256K1_N >> 1n;
const HANDLE_BYTES = 32;
const SIGNATURE_BYTES = 65;
/** The only input-proof extraData the real SDK emits (`coprocessor/encrypt.js` `hardCodedExtraData`). The cleartext
 * runtime appends the PLAINTEXT values instead (`modules/encrypt/mock.js`), which would put the amount in calldata. */
const INPUT_PROOF_EXTRA_DATA = 0x00;
/** KMS extraData v1: `0x01 || contextId` (33 bytes, `kmsExtraData-p.js`); v0 is empty; v2 is not emitted by SDK 0.13.2. */
const KMS_EXTRA_DATA_V1 = 0x01;
const KMS_EXTRA_DATA_V1_BYTES = 33;

/** @internal Decodes `0x` hex of at most `maxBytes` bytes (length checked before the pattern) or throws `RESPONSE_INVALID`. */
function responseBytes(value: unknown, maxBytes: number, what: string): Uint8Array {
  if (typeof value !== 'string' || value.length > 2 + 2 * maxBytes || !/^0x(?:[0-9a-fA-F]{2})+$/.test(value)) {
    throw new CtError('RESPONSE_INVALID', `SDK returned a malformed ${what}`);
  }
  const out = new Uint8Array((value.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(value.slice(2 + 2 * i, 4 + 2 * i), 16);
  return out;
}

/** @internal Big-endian unsigned integer of `b`. */
function uint(b: Uint8Array): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}

/**
 * @internal The signature rules OpenZeppelin `ECDSA.recover` and the ecrecover precompile enforce, checked without
 * recovering: `v` in {27, 28}, `0 < r < n`, `0 < s <= n/2` (low-s), and no two byte-identical signatures (a repeat is not
 * counted on-chain). Two different signatures by one signer are NOT detected here (that needs recovery).
 */
function assertSignatures(b: Uint8Array, start: number, count: number, what: string): void {
  const seen = new Set<string>();
  for (let j = 0; j < count; j++) {
    const sig = b.subarray(start + SIGNATURE_BYTES * j, start + SIGNATURE_BYTES * (j + 1));
    const r = uint(sig.subarray(0, 32));
    const s = uint(sig.subarray(32, 64));
    const v = sig[64];
    if (v !== 27 && v !== 28) throw new CtError('RESPONSE_INVALID', `${what} signature has an invalid recovery byte`);
    if (r === 0n || r >= SECP256K1_N) throw new CtError('RESPONSE_INVALID', `${what} signature has an invalid r`);
    if (s === 0n || s > SECP256K1_HALF_N) throw new CtError('RESPONSE_INVALID', `${what} signature is not low-s`);
    const key = Array.from(sig).join(',');
    if (seen.has(key)) throw new CtError('RESPONSE_INVALID', `${what} signatures must be distinct`);
    seen.add(key);
  }
}

/**
 * Checks the `{ handle, inputProof }` an encrypting session returned for GhostPay's single `euint64` and returns a copy.
 * Handle: {@link assertSdkHandle} kind `input` of `chainId`, index 0 (one value per request). Proof
 * (`u8 numHandles | u8 numSigners | bytes32 handles[] | bytes65 signatures[] | extraData`): `numHandles == 1`,
 * `1 <= numSigners <=` {@link MAX_INPUT_PROOF_SIGNERS}, length exactly `35 + 65 * numSigners`, extraData exactly `0x00`
 * (refuses cleartext-runtime proofs, which carry the plaintext amount), the embedded handle equals `handle`, and the
 * signature rules above.
 * @throws {CtError} `RESPONSE_INVALID` (also for a missing or non-object result). No byte of the evidence is echoed.
 */
export function assertInputEvidence(evidence: unknown, chainId: number): { handle: Hex; inputProof: Hex } {
  if (typeof evidence !== 'object' || evidence === null) throw new CtError('RESPONSE_INVALID', 'encryption returned no evidence');
  const { handle, inputProof } = evidence as { handle?: unknown; inputProof?: unknown };
  assertSdkHandle(handle, { chainId, kind: 'input' });
  if (parseInt(handle.slice(2 + 21 * 2, 4 + 21 * 2), 16) !== 0) throw new CtError('RESPONSE_INVALID', 'SDK input handle is not the first input');
  const maxBytes = 2 + HANDLE_BYTES + SIGNATURE_BYTES * MAX_INPUT_PROOF_SIGNERS + 1;
  const b = responseBytes(inputProof, maxBytes, 'input proof');
  if (b[0] !== 1) throw new CtError('RESPONSE_INVALID', 'input proof must carry exactly one handle');
  const numSigners = b[1] ?? 0;
  if (numSigners < 1 || numSigners > MAX_INPUT_PROOF_SIGNERS) throw new CtError('RESPONSE_INVALID', 'input proof signer count is out of range');
  const sigStart = 2 + HANDLE_BYTES;
  if (b.length !== sigStart + SIGNATURE_BYTES * numSigners + 1) throw new CtError('RESPONSE_INVALID', 'input proof length does not match its signer count');
  if (b[b.length - 1] !== INPUT_PROOF_EXTRA_DATA) throw new CtError('RESPONSE_INVALID', 'input proof extraData must be exactly 0x00');
  const want = handle.slice(2).toLowerCase();
  for (let i = 0; i < HANDLE_BYTES; i++) {
    if (b[2 + i] !== parseInt(want.slice(2 * i, 2 * i + 2), 16)) throw new CtError('RESPONSE_INVALID', 'input proof does not carry the encrypted handle');
  }
  assertSignatures(b, sigStart, numSigners, 'input proof');
  return { handle, inputProof: inputProof as Hex };
}

/**
 * Checks a KMS public-decryption proof (`u8 numSigners | bytes65 signatures[] | extraData`) as the pinned SDK builds it:
 * `1 <= numSigners <=` {@link MAX_DECRYPTION_PROOF_SIGNERS}, the signature rules above, and extraData exactly empty
 * (KMS v0) or `0x01 || contextId` with `contextId != 0` (v1). v2 is refused: SDK 0.13.2 never emits it.
 * @throws {CtError} `RESPONSE_INVALID`. The cleartext is not bound to the signatures here.
 */
export function assertDecryptionProof(proof: unknown): asserts proof is Hex {
  const b = responseBytes(proof, 1 + SIGNATURE_BYTES * MAX_DECRYPTION_PROOF_SIGNERS + KMS_EXTRA_DATA_V1_BYTES, 'decryption proof');
  const numSigners = b[0] ?? 0;
  if (numSigners < 1 || numSigners > MAX_DECRYPTION_PROOF_SIGNERS) throw new CtError('RESPONSE_INVALID', 'decryption proof signer count is out of range');
  const extraStart = 1 + SIGNATURE_BYTES * numSigners;
  if (b.length < extraStart) throw new CtError('RESPONSE_INVALID', 'decryption proof is truncated');
  const extra = b.subarray(extraStart);
  const v0 = extra.length === 0;
  const v1 = extra.length === KMS_EXTRA_DATA_V1_BYTES && extra[0] === KMS_EXTRA_DATA_V1 && uint(extra.subarray(1)) !== 0n;
  if (!v0 && !v1) throw new CtError('RESPONSE_INVALID', 'decryption proof extraData is not a supported KMS context encoding');
  assertSignatures(b, 1, numSigners, 'decryption proof');
}
