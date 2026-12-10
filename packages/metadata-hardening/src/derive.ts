import { expand, extract } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes } from '@noble/hashes/utils.js';
import {
  encodeMetaAddress,
  generateKeySet,
  zeroize,
  type CompressedPoint,
  type RandomSource,
  type SecretScalar,
  type StealthKeySet,
} from '@ghostpay/core-crypto';
import { assertTestnetChain, MetadataHardeningError, requireInput } from './guard.js';
import { bytesLength, checkRecord, isBytes, snapshotBytes } from './validate.js';

const enc = new TextEncoder();
const MAX_RANGE = 10_000;
const U32_MAX = 0xffff_ffff;
/** Seed length bounds: at least the 256-bit security level, at most one SHA-256 block of input. */
const MIN_SEED_BYTES = 32;
const MAX_SEED_BYTES = 64;

/**
 * Which key the invoice `signer` comes from.
 *
 * - `per-invoice`: new signer per invoice (and per chain when a chain is given). Defeats signer
 *   linking, but buyers' pinned-signer trust (`pinnedSigners`) no longer works.
 * - `per-chain`: one signer per chain (needs `chainId`).
 * - `long-lived`: one signer for the whole seed. Pinning works; every invoice stays linkable by it.
 */
export type SignerMode = 'per-invoice' | 'per-chain' | 'long-lived';

/** Options for {@link deriveInvoiceKeys}. */
export interface DeriveOptions {
  /** MH-ID-2: when set, keys are domain-separated per chain (testnet chains only). */
  readonly chainId?: number;
  /** Default `per-invoice`. */
  readonly signerMode?: SignerMode;
}

/** Signing key pair for invoice `signer`. */
export interface SignerKey {
  readonly publicKey: CompressedPoint;
  /** Redacting secret; throws if serialised or logged. */
  readonly secret: SecretScalar;
}

/** Result of {@link deriveInvoiceKeys}. */
export interface InvoiceKeys {
  readonly index: number;
  readonly chainId: number | undefined;
  /** `st:eth:0x...` meta-address for this invoice. */
  readonly metaAddress: string;
  readonly keys: StealthKeySet;
  readonly signer: SignerKey;
  readonly signerMode: SignerMode;
  /** Honest UI strings: what still links invoices (PO-COR-4, spec MH-ID-1 R5). */
  readonly linkability: readonly string[];
}

/** Result of {@link deriveChainKeys}: one key set for a chain, not tied to an invoice index. */
export interface ChainKeys {
  readonly chainId: number;
  /** `st:eth:0x...` meta-address of every invoice that uses this chain key. */
  readonly metaAddress: string;
  readonly keys: StealthKeySet;
  /** The per-chain signer: the same key `deriveInvoiceKeys` gives with `signerMode: 'per-chain'`. */
  readonly signer: SignerKey;
  readonly signerMode: 'per-chain';
  /** Honest UI strings: what still links invoices (PO-COR-4, spec MH-ID-1 R5). */
  readonly linkability: readonly string[];
}

/**
 * Validated private copy of the seed. It is copied once through the intrinsic length and integer
 * indexing (an own iterator, a subclass `length` getter or an own property cannot change it), and
 * the copy is what is checked and derived from. The caller must wipe it.
 */
function seedCopy(seed: Uint8Array): Uint8Array {
  requireInput(isBytes(seed), 'seed must be 32 to 64 bytes');
  const len = bytesLength(seed);
  requireInput(len >= MIN_SEED_BYTES && len <= MAX_SEED_BYTES, 'seed must be 32 to 64 bytes');
  const copy = snapshotBytes(seed);
  // One byte repeated (all 0x00, all 0xff, ...) is a placeholder or a broken RNG, not entropy. Every
  // byte is folded in, so the time taken does not depend on where the seed first differs.
  const first = copy[0] as number;
  let diff = 0;
  for (let i = 1; i < copy.length; i++) diff |= (copy[i] as number) ^ first;
  if (diff === 0) {
    copy.fill(0);
    throw new MetadataHardeningError('INVALID_INPUT', 'seed must not repeat a single byte');
  }
  return copy;
}

/**
 * HKDF-Extract of the seed (salt absent, i.e. 32 zero bytes), once per call. Each block is then an
 * HKDF-Expand from this PRK: the same bytes as a full HKDF per block, without hashing the seed again.
 * The caller must wipe the result.
 */
function rootKey(copy: Uint8Array): Uint8Array {
  // `copy` comes from seedCopy: a this-realm Uint8Array the caller's buffer cannot change.
  return extract(sha256, copy);
}

const SIGNER_MODES: readonly string[] = ['per-invoice', 'per-chain', 'long-lived'];

/** Big-endian u32 of the HKDF info. Refuses, never wraps, a value outside 0..2^32-1 (chain id, index, block). */
function u32(n: number): Uint8Array {
  requireInput(Number.isInteger(n) && n >= 0 && n <= U32_MAX, 'derivation field out of u32 range');
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
}

function infoFor(role: string, chainId: number | undefined, index: number | undefined): Uint8Array {
  const chainPart = chainId === undefined ? new Uint8Array([0]) : concatBytes(new Uint8Array([1]), u32(chainId));
  const indexPart = index === undefined ? new Uint8Array([0]) : concatBytes(new Uint8Array([1]), u32(index));
  const label = chainId === undefined ? 'ghostpay/mh/id/v1' : 'ghostpay/mh/chain/v1';
  return concatBytes(enc.encode(label), new Uint8Array([0]), enc.encode(role), new Uint8Array([0]), chainPart, indexPart);
}

/**
 * Deterministic byte stream: block j = HKDF-SHA256(seed, info || u32be(j)), computed as
 * HKDF-Expand(prk, info || u32be(j)). Fed to core-crypto's own rejection sampler through its
 * `RandomSource` hook, so no curve code is duplicated here.
 */
function streamRng(prk: Uint8Array, info: Uint8Array): RandomSource {
  let counter = 0;
  return {
    getRandomValues<T extends ArrayBufferView | null>(array: T): T {
      if (array === null) return array;
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let off = 0; off < view.length; off += 32) {
        const block = expand(sha256, prk, concatBytes(info, u32(counter++)), 32);
        view.set(block.subarray(0, Math.min(32, view.length - off)), off);
        block.fill(0);
      }
      return array;
    },
  };
}

function deriveKeySet(prk: Uint8Array, role: string, chainId: number | undefined, index: number | undefined): StealthKeySet {
  return generateKeySet(streamRng(prk, infoFor(role, chainId, index)));
}

/** Signer key pair: the first scalar of its own `signer` stream (the second is drawn and wiped). */
function signerAt(prk: Uint8Array, chainId: number | undefined, index: number | undefined): SignerKey {
  const ks = deriveKeySet(prk, 'signer', chainId, index);
  zeroize(ks.viewingSecret);
  return { publicKey: ks.spendingPublicKey, secret: ks.spendingSecret };
}

function deriveSigner(prk: Uint8Array, mode: SignerMode, chainId: number | undefined, index: number): SignerKey {
  if (mode === 'per-invoice') return signerAt(prk, chainId, index);
  if (mode === 'per-chain') return signerAt(prk, chainId, undefined);
  return signerAt(prk, undefined, undefined);
}

const PER_CHAIN_SIGNER_LINK = 'Invoices on the same chain still share one signer key, so they stay linkable through it.';
const CHAIN_KEY_LINK =
  'All invoices that use this chain key share one meta-address and one signer key, so they stay linkable through either. Invoices on other chains get other keys, which only stops linking them by key.';
const PAYMENT_LINK =
  'Payments still use the same router and payer wallet; sweeps to one destination re-link them; an out-of-band channel carrying two invoices links them.';

/**
 * MH-ID-1 / MH-ID-2: derives the key set, meta-address and signer for invoice number `index`.
 *
 * @remarks Deterministic from `seed`: stealth keys come from HKDF-SHA256 blocks (domain
 * `ghostpay/mh/id/v1`, or `ghostpay/mh/chain/v1` plus big-endian chain id when `chainId` is
 * given), reduced into [1, n-1] by core-crypto's rejection sampler. Spending and viewing keys use
 * the same stream, so they differ; the signer uses its own role label. Output meta-addresses pass
 * `decodeMetaAddress`.
 *
 * Does NOT hide: same payer wallet, router use, sweeps to one destination, a channel that carries
 * two invoices, timing. With `signerMode: 'long-lived'` or `'per-chain'` invoices stay linkable
 * through the shared signer (see `linkability`).
 *
 * @param seed 32 to 64 bytes of seed entropy held by the seller's encrypted keystore; not one byte repeated.
 * @param index Invoice index, integer in [0, 2^32-1].
 * @param options Chain scoping and signer mode.
 * @throws {MetadataHardeningError} `INVALID_INPUT`, `UNSUPPORTED_CHAIN`.
 * @security Never persist or log `keys`/`signer.secret`; they are redacting wrappers. The seed is a
 * root secret: store only encrypted. Legacy random keys cannot be derived retroactively.
 */
export function deriveInvoiceKeys(seed: Uint8Array, index: number, options: DeriveOptions = {}): InvoiceKeys {
  const copy = seedCopy(seed);
  try {
    requireInput(Number.isInteger(index) && index >= 0 && index <= U32_MAX, 'index out of range');
    const { chainId, signerMode } = checkOptions(options);
    const prk = rootKey(copy);
    try {
      return derive(prk, index, chainId, signerMode);
    } finally {
      prk.fill(0);
    }
  } finally {
    copy.fill(0);
  }
}

/** Validates and defaults the option bag; shared so an empty range is checked exactly like a single key. */
function checkOptions(options: DeriveOptions): { chainId: number | undefined; signerMode: SignerMode } {
  checkRecord(options, 'options');
  const { chainId } = options;
  if (chainId !== undefined) assertTestnetChain(chainId);
  const signerMode = options.signerMode === undefined ? 'per-invoice' : options.signerMode;
  requireInput(SIGNER_MODES.includes(signerMode), 'unknown signer mode');
  if (signerMode === 'per-chain' && chainId === undefined) {
    throw new MetadataHardeningError('INVALID_INPUT', 'per-chain signer needs a chain id');
  }
  return { chainId, signerMode };
}

function derive(prk: Uint8Array, index: number, chainId: number | undefined, signerMode: SignerMode): InvoiceKeys {
  const keys = deriveKeySet(prk, 'stealth', chainId, index);
  const signer = deriveSigner(prk, signerMode, chainId, index);
  const linkability: string[] = [];
  if (signerMode === 'long-lived') {
    linkability.push('All invoices from this seller still share one signer key, so they stay linkable through it.');
  } else if (signerMode === 'per-chain') {
    linkability.push(PER_CHAIN_SIGNER_LINK);
  } else {
    linkability.push('Buyers cannot pin this seller by signer: each invoice has a new signer key.');
  }
  linkability.push(PAYMENT_LINK);
  return {
    index,
    chainId,
    metaAddress: encodeMetaAddress(keys),
    keys,
    signer,
    signerMode,
    linkability,
  };
}

/**
 * MH-ID-2 on its own: the chain-level key set and per-chain signer for `chainId`.
 *
 * @remarks The spec's `k_c = HKDF(seed, "ghostpay/mh/chain/v1" || u32be(chainId))`: the invoice index is
 * absent from the HKDF info, so this is never the key of an invoice index
 * (`deriveInvoiceKeys(seed, i, { chainId })`). The signer is the per-chain one, the same key
 * `deriveInvoiceKeys` gives with `signerMode: 'per-chain'`.
 *
 * Does NOT hide: every invoice that uses this key shares its meta-address and signer, so they stay
 * linkable to each other (see `linkability`); it only separates chains.
 *
 * @throws {MetadataHardeningError} `INVALID_INPUT`, `UNSUPPORTED_CHAIN`.
 * @security As for {@link deriveInvoiceKeys}: never persist or log `keys`/`signer.secret`.
 */
export function deriveChainKeys(seed: Uint8Array, chainId: number): ChainKeys {
  const copy = seedCopy(seed);
  try {
    assertTestnetChain(chainId);
    const prk = rootKey(copy);
    try {
      const keys = deriveKeySet(prk, 'stealth', chainId, undefined);
      return {
        chainId,
        metaAddress: encodeMetaAddress(keys),
        keys,
        signer: signerAt(prk, chainId, undefined),
        signerMode: 'per-chain',
        linkability: [CHAIN_KEY_LINK, PAYMENT_LINK],
      };
    } finally {
      prk.fill(0);
    }
  } finally {
    copy.fill(0);
  }
}

/**
 * Recovery/scan helper: derives keys for `from .. from+count-1` (at most 10 000).
 *
 * @security A scanner holds one ECDH per announcement per active key: cost grows linearly in
 * `count` (research 4.8).
 */
export function deriveInvoiceKeyRange(
  seed: Uint8Array,
  from: number,
  count: number,
  options: DeriveOptions = {},
): InvoiceKeys[] {
  const copy = seedCopy(seed);
  try {
    const { chainId, signerMode } = checkOptions(options);
    requireInput(Number.isInteger(count) && count >= 0 && count <= MAX_RANGE, 'count out of range');
    requireInput(Number.isInteger(from) && from >= 0 && from <= U32_MAX && from + count - 1 <= U32_MAX, 'range out of bounds');
    const prk = rootKey(copy);
    try {
      const out: InvoiceKeys[] = [];
      for (let i = 0; i < count; i++) out.push(derive(prk, from + i, chainId, signerMode));
      return out;
    } finally {
      prk.fill(0);
    }
  } finally {
    copy.fill(0);
  }
}

/** Hex form of a public key, for tests and display. Reads the intrinsic length and bytes once. */
export function publicKeyHex(k: CompressedPoint): string {
  requireInput(isBytes(k) && bytesLength(k) === 33, 'public key must be 33 bytes');
  return bytesToHex(snapshotBytes(k));
}
