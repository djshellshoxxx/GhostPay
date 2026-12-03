/**
 * Signed confidential terms: a seller-signed statement of the privacy mode an invoice must be paid in, bound to the
 * invoice by its digest. The invoice format is unchanged (v1/v2 invoices reject unknown keys and a new field would
 * change `invoiceDigest`), so the mode travels in a separate object modelled on `packages/invoice-schema/src/receipts.ts`:
 * a distinct domain string, canonical JSON, `keccak256(domain || canonical)`, secp256k1 ECDSA with deterministic
 * low-s signatures, a compressed signer public key, an exact key allow-list and lowercase-only hex.
 *
 * Primitives: `@noble/curves` secp256k1 (sign / verify, `prehash: false`, `lowS: true`), `@noble/hashes` keccak_256,
 * and invoice-schema `canonicalize`, `invoiceDigest`, `verifyInvoiceSignature`, `signerPublicKeyHex` (ADR-0004).
 * No custom cryptography.
 *
 * Security notes: a valid signature proves control of the signer key, not seller identity or a payment. Absent terms
 * mean a standard payment, but terms that are present and fail are never read as absent. A payer never settles in a
 * mode other than the bound one ({@link assertSettlementMode}).
 *
 * Snapshot rule: terms are decoded once into a frozen plain copy (`snapshotTerms`). Verification, binding, export and
 * mode resolution read only that copy and return copies of it, never the caller's object, so a hostile object (for
 * example a Proxy) cannot vary between the check and the use.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  canonicalize,
  invoiceDigest,
  parseStrictJson,
  signerPublicKeyHex,
  validateInvoice,
  verifyInvoiceSignature,
  type SignedInvoice,
} from '@ghostpay/invoice-schema';
import { check, fail, P13Error } from './errors.js';
import { exactRecord, intIn, matchString } from './strict.js';
import { isPrivacyModeId, selectableModes, type PrivacyModeDescriptor, type PrivacyModeId } from './modes.js';

/** Domain separation: distinct from `GhostPay.Invoice.v1\0`, `GhostPay/receipt/v1\n` and the merchant-profile domain. */
export const CONFIDENTIAL_TERMS_DOMAIN = 'GhostPay/confidential-terms/v1\n';
/** Schema id carried in every terms object. */
export const CONFIDENTIAL_TERMS_SCHEMA = 'ghostpay.confidential-terms/v1';
/** Largest accepted serialized terms (bytes), as for receipts. */
export const MAX_TERMS_JSON_BYTES = 65_536;

/** Protocol and pinned manifest the terms refer to (`null` in the terms for the standard mode). */
export interface TermsAsset {
  readonly protocolId: string;
  readonly manifestDigest: string;
}

/** Everything the signature covers. */
export interface ConfidentialTermsPayload {
  readonly schema: typeof CONFIDENTIAL_TERMS_SCHEMA;
  readonly version: 1;
  /** `0x` + 64 lowercase hex: the invoice-schema `invoiceDigest` of the invoice these terms apply to. */
  readonly invoiceDigest: string;
  readonly chainId: number;
  readonly privacyMode: PrivacyModeId;
  /** `null` for `standard`; required for `confidential-fhe` and `shielded-zk`. */
  readonly asset: TermsAsset | null;
  /** 33-byte compressed secp256k1 public key, lowercase hex. Must be the invoice signer to bind. */
  readonly signerPublicKey: string;
}

/** Payload plus its 64-byte compact low-s ECDSA signature (lowercase hex). */
export interface ConfidentialTerms extends ConfidentialTermsPayload {
  readonly signature: string;
}

/** What a caller supplies to {@link signConfidentialTerms}; schema, version and signer key are derived. */
export type TermsPayloadInput = Omit<ConfidentialTermsPayload, 'schema' | 'version' | 'signerPublicKey'>;

/** Result of {@link bindTermsToInvoice}. */
export interface BoundPrivacyMode {
  readonly privacyMode: PrivacyModeId;
  readonly asset: TermsAsset | null;
  readonly signerPublicKey: string;
}

const DIGEST = /^0x[0-9a-f]{64}$/;
const MANIFEST_DIGEST = /^(?:sha256|keccak256):[0-9a-f]{64}$/;
const PUBKEY = /^(?:02|03)[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const PROTOCOL_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_PROTOCOL_ID_LENGTH = 64;
const PAYLOAD_KEYS = ['asset', 'chainId', 'invoiceDigest', 'privacyMode', 'schema', 'signerPublicKey', 'version'] as const;
const INPUT_KEYS = ['asset', 'chainId', 'invoiceDigest', 'privacyMode'] as const;
const FHE_PROTOCOL = 'ct1-zama';
/** Protocol ids that belong to the FHE route or the cleartext fixture and can never name a shielded pool. */
const NOT_SHIELDED = ['ct1-zama', 'ctm-cleartext'];
const INVALID = 'P13_TERMS_INVALID';

function decodeAsset(value: unknown, mode: PrivacyModeId): TermsAsset | null {
  if (mode === 'standard') {
    check(value === null, INVALID, 'standard terms carry no asset');
    return null;
  }
  const r = exactRecord(value, ['manifestDigest', 'protocolId'], [], INVALID);
  const protocolId = matchString(r['protocolId'], PROTOCOL_ID, INVALID);
  check(protocolId.length <= MAX_PROTOCOL_ID_LENGTH, INVALID, 'invalid string field');
  const manifestDigest = matchString(r['manifestDigest'], MANIFEST_DIGEST, INVALID);
  if (mode === 'confidential-fhe') check(protocolId === FHE_PROTOCOL, INVALID, 'wrong protocol for this mode');
  else check(!NOT_SHIELDED.includes(protocolId), INVALID, 'wrong protocol for this mode');
  return { protocolId, manifestDigest };
}

/** Strictly validates a payload. @throws {P13Error} `P13_TERMS_INVALID` (fixed message, never echoes the input). */
function validatePayload(value: unknown): ConfidentialTermsPayload {
  const r = exactRecord(value, PAYLOAD_KEYS, [], INVALID);
  check(r['schema'] === CONFIDENTIAL_TERMS_SCHEMA, INVALID, 'unknown schema');
  check(r['version'] === 1, INVALID, 'unknown version');
  const invoiceDigestHex = matchString(r['invoiceDigest'], DIGEST, INVALID);
  const chainId = intIn(r['chainId'], 1, Number.MAX_SAFE_INTEGER, INVALID);
  const mode = r['privacyMode'];
  check(isPrivacyModeId(mode), INVALID, 'unknown privacy mode');
  const asset = decodeAsset(r['asset'], mode);
  const signerPublicKey = matchString(r['signerPublicKey'], PUBKEY, INVALID);
  try {
    secp256k1.Point.fromHex(signerPublicKey);
  } catch {
    return fail(INVALID, 'signer key is not a curve point');
  }
  return { schema: CONFIDENTIAL_TERMS_SCHEMA, version: 1, invoiceDigest: invoiceDigestHex, chainId, privacyMode: mode, asset, signerPublicKey };
}

/** Domain-separated Keccak digest that the terms signature covers. @throws {P13Error} `P13_TERMS_INVALID`. */
export function confidentialTermsDigest(payload: ConfidentialTermsPayload): Uint8Array {
  return keccak_256(concatBytes(utf8ToBytes(CONFIDENTIAL_TERMS_DOMAIN), utf8ToBytes(canonicalize(validatePayload(payload)))));
}

/**
 * Signs terms with the invoice-signing key. The signer public key is derived from `signingKey`, so key and field cannot
 * disagree. A seller-key attestation: it proves control of the key, not seller identity.
 * @throws {P13Error} `P13_TERMS_INVALID` for an invalid payload (extra keys included), an invalid key or a mode/asset mismatch.
 */
export function signConfidentialTerms(payload: TermsPayloadInput, signingKey: Uint8Array): ConfidentialTerms {
  const input = exactRecord(payload, INPUT_KEYS, [], INVALID);
  let signerPublicKey: string;
  try {
    signerPublicKey = signerPublicKeyHex(signingKey);
  } catch {
    return fail(INVALID, 'invalid signing key');
  }
  const clean = validatePayload({
    schema: CONFIDENTIAL_TERMS_SCHEMA,
    version: 1,
    invoiceDigest: input['invoiceDigest'],
    chainId: input['chainId'],
    privacyMode: input['privacyMode'],
    asset: input['asset'],
    signerPublicKey,
  });
  const signature = bytesToHex(secp256k1.sign(confidentialTermsDigest(clean), signingKey, { prehash: false, lowS: true }));
  return { ...clean, signature };
}

/**
 * Decodes and verifies `value` once. Returns a deep-frozen plain copy built from the captured own data properties
 * (exactRecord snapshots), or `undefined` for anything malformed, tampered, high-s, uppercase or carrying unknown keys.
 * Every later step must use the returned copy and never `value` again.
 */
function snapshotTerms(value: unknown): ConfidentialTerms | undefined {
  try {
    const o = exactRecord(value, [...PAYLOAD_KEYS, 'signature'], [], INVALID);
    const payload = validatePayload(Object.fromEntries(PAYLOAD_KEYS.map((key) => [key, o[key]])));
    const signature = o['signature'];
    if (typeof signature !== 'string' || !SIGNATURE.test(signature)) return undefined;
    const ok = secp256k1.verify(hexToBytes(signature), confidentialTermsDigest(payload), hexToBytes(payload.signerPublicKey), {
      prehash: false,
      lowS: true,
    });
    if (!ok) return undefined;
    return Object.freeze({ ...payload, asset: payload.asset === null ? null : Object.freeze({ ...payload.asset }), signature });
  } catch {
    return undefined;
  }
}

/** The verified snapshot of `value`. @throws {P13Error} `P13_TERMS_INVALID`. */
function verifiedTerms(value: unknown): ConfidentialTerms {
  const t = snapshotTerms(value);
  check(t !== undefined, INVALID, 'terms do not verify');
  return t;
}

/**
 * Type guard: true only for exactly-shaped terms with a valid low-s signature by `signerPublicKey` over the terms
 * domain. False (never a throw) for anything malformed, tampered, high-s, uppercase or carrying unknown keys.
 * It only answers the question: use {@link bindTermsToInvoice}, {@link confidentialTermsJson} or
 * {@link parseConfidentialTerms}, which return what was checked, rather than reading `value` after this returns.
 */
export function verifyConfidentialTerms(value: unknown): value is ConfidentialTerms {
  return snapshotTerms(value) !== undefined;
}

/** Deterministic export (canonical JSON) of the verified copy of valid terms. @throws {P13Error} `P13_TERMS_INVALID`. */
export function confidentialTermsJson(terms: ConfidentialTerms): string {
  return canonicalize(verifiedTerms(terms));
}

/**
 * Parses a terms file: size cap in bytes first, then strict JSON (no duplicate keys, integers only), then verification.
 * Returns the frozen verified copy.
 * @throws {P13Error} `P13_TERMS_INVALID`.
 */
export function parseConfidentialTerms(text: string): ConfidentialTerms {
  check(typeof text === 'string', INVALID, 'terms must be text');
  check(new TextEncoder().encode(text).byteLength <= MAX_TERMS_JSON_BYTES, INVALID, 'terms too large');
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text);
  } catch {
    return fail(INVALID, 'terms are not valid JSON');
  }
  return verifiedTerms(parsed);
}

/**
 * Binds verified terms to the invoice they were made for: the invoice signature must verify, the terms signer must be
 * the invoice signer, and the invoice digest and chain must be equal. Returns the bound mode and a frozen copy of the
 * asset, both taken from the verified snapshot of `terms`, never from the caller's object.
 * @throws {P13Error} `P13_TERMS_INVALID` (terms fail), `P13_INVOICE_INCOMPATIBLE` (invoice invalid or its signature
 * fails), `P13_TERMS_MISMATCH` (other signer, invoice or chain).
 */
export function bindTermsToInvoice(terms: unknown, signedInvoice: SignedInvoice): BoundPrivacyMode {
  const t = verifiedTerms(terms);
  let signer: string;
  let digest: string;
  let chainId: number;
  try {
    const inv = validateInvoice(signedInvoice.invoice);
    if (!verifyInvoiceSignature({ invoice: inv, signature: signedInvoice.signature })) throw new P13Error('P13_INVOICE_INCOMPATIBLE', 'invoice signature invalid');
    signer = inv.signer.toLowerCase();
    digest = `0x${bytesToHex(invoiceDigest(inv))}`;
    chainId = inv.chainId;
  } catch {
    return fail('P13_INVOICE_INCOMPATIBLE', 'invoice does not verify');
  }
  check(t.signerPublicKey === signer, 'P13_TERMS_MISMATCH', 'terms are signed by another key');
  check(t.invoiceDigest === digest, 'P13_TERMS_MISMATCH', 'terms are for another invoice');
  check(t.chainId === chainId, 'P13_TERMS_MISMATCH', 'terms are for another chain');
  return Object.freeze({ privacyMode: t.privacyMode, asset: t.asset, signerPublicKey: t.signerPublicKey });
}

/**
 * The privacy mode an invoice requires: `standard` only when no terms exist (`undefined`). Terms that are present are
 * bound or refused; a failure is never read as "no terms", so a broken or foreign terms object cannot downgrade.
 *
 * Limit: absent terms are not authenticated. The signed invoice does not commit to terms existing (its format is
 * unchanged), so removing the terms in transit makes the invoice standard, and nothing here can tell. Only present
 * terms are bound; binding their absence needs a field inside what the seller signs.
 * @throws {P13Error} as {@link bindTermsToInvoice}.
 */
export function resolveInvoicePrivacyMode(signedInvoice: SignedInvoice, terms: unknown): PrivacyModeId {
  if (terms === undefined) return 'standard';
  return bindTermsToInvoice(terms, signedInvoice).privacyMode;
}

/**
 * Refuses to settle in anything but the bound mode. Never substitutes: a bound mode that is not selectable is refused
 * (not paid as standard), and an offered mode that differs from the bound one is refused (no downgrade, no upgrade).
 * Availability is not taken from the caller: a mode is settleable only if it is in `selectable` AND the catalogue's own
 * `selectableModes(undefined)` offers it, so a list or descriptor that claims more than the catalogue grants is ignored.
 * @param selectable Mode ids or descriptors the caller offers (normally `selectableModes()`); it can only narrow.
 * @returns The bound mode, when it is offered and selectable.
 * @throws {P13Error} `P13_MODE_UNAVAILABLE`, `P13_MODE_MISMATCH`, `P13_UNSUPPORTED` (unknown mode or list).
 */
export function assertSettlementMode(
  bound: PrivacyModeId,
  offered: PrivacyModeId,
  selectable: readonly (PrivacyModeId | PrivacyModeDescriptor)[],
): PrivacyModeId {
  check(isPrivacyModeId(bound) && isPrivacyModeId(offered), 'P13_UNSUPPORTED', 'unknown privacy mode');
  check(Array.isArray(selectable), 'P13_UNSUPPORTED', 'invalid selectable list');
  const ids = (selectable as readonly unknown[]).map((m) => (typeof m === 'string' ? m : (m as { id?: unknown } | null)?.id));
  const available = selectableModes(undefined).map((m) => m.id);
  check(ids.includes(bound) && available.includes(bound), 'P13_MODE_UNAVAILABLE', 'the required privacy mode is not available');
  check(offered === bound, 'P13_MODE_MISMATCH', 'the offered privacy mode differs from the required one');
  return bound;
}
