/**
 * Seller-signed privacy terms for ordinary invoices and the dormant confidential invoice envelope.
 * Sidecars sign the base invoice digest, chain, mode, asset and invoice-signing key. The confidential envelope signs
 * the full invoice and the sidecar digest, allowing the payer to detect a missing sidecar. Ordinary v1/v2 signatures
 * preserve the legacy removable-sidecar behavior.
 *
 * Both formats use domains distinct from ordinary invoices, canonical invoice-schema JSON, Keccak-256 and
 * deterministic low-s secp256k1 ECDSA from noble (ADR-0004). The signature authenticates the embedded key.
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
  type Invoice,
} from '@ghostpay/invoice-schema';
import { check, fail } from './errors.js';
import { intIn, matchString } from './strict.js';
import { ownRecord as exactRecord } from './settlement/own-record.js';
import { digestOf } from './asset.js';
import { BACKEND_CHAINS } from '../../manifest.js';
import { isPrivacyModeId, selectableModes, type PrivacyModeDescriptor, type PrivacyModeId } from './modes.js';

/** Domain separation: distinct from `GhostPay.Invoice.v1\0`, `GhostPay/receipt/v1\n` and the merchant-profile domain. */
export const CONFIDENTIAL_TERMS_DOMAIN = 'GhostPay/confidential-terms/v1\n';
/** Schema id carried in every terms object. */
export const CONFIDENTIAL_TERMS_SCHEMA = 'ghostpay.confidential-terms/v1';
/** Largest accepted serialized terms (bytes), as for receipts. */
export const MAX_TERMS_JSON_BYTES = 65_536;

const CONFIDENTIAL_INVOICE_DOMAIN = 'GhostPay/confidential-invoice/v1\n';
const CONFIDENTIAL_INVOICE_SCHEMA = 'ghostpay.confidential-invoice/v1';
const INCOMPATIBLE = 'P13_INVOICE_INCOMPATIBLE';
const COMMITMENT = /^sha256:[0-9a-f]{64}$/;

/** Standalone confidential request. The sole invoice signature authenticates the envelope in its own domain. */
export interface SignedConfidentialInvoice {
  readonly schema: typeof CONFIDENTIAL_INVOICE_SCHEMA;
  readonly invoice: Invoice;
  readonly termsDigest: string;
  readonly signature: string;
}

/** The two authenticated parts exchanged inside a protected confidential request. */
export interface ConfidentialRequest {
  readonly signedInvoice: SignedConfidentialInvoice;
  readonly terms: ConfidentialTerms;
}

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

/** Digest of an already validated envelope payload. The base invoice has no ordinary invoice signature. */
function envelopeDigest(invoice: Invoice, termsDigest: string): Uint8Array {
  const canonical = canonicalize({ schema: CONFIDENTIAL_INVOICE_SCHEMA, invoice, termsDigest });
  return keccak_256(concatBytes(utf8ToBytes(CONFIDENTIAL_INVOICE_DOMAIN), utf8ToBytes(canonical)));
}

/** P13 accepts both modes only on its local development chain and Sepolia. */
function checkEnvelopeChain(invoice: Invoice): void {
  check(BACKEND_CHAINS['ct1-zama'].includes(invoice.chainId), 'P13_NETWORK_REFUSED', 'unsupported confidential invoice network');
}

/**
 * Issues a confidential invoice from an unsigned v1/v2 invoice. The sidecar authenticates the invoice digest, chain,
 * signer, mode and asset. The envelope authenticates the invoice and SHA-256 of the entire canonical signed sidecar.
 * Neither signature verifies as an ordinary invoice signature. Issuing another set of terms creates a new envelope.
 */
export function signConfidentialInvoice(
  invoice: Invoice,
  mode: Exclude<PrivacyModeId, 'standard'>,
  asset: TermsAsset,
  signingKey: Uint8Array,
): ConfidentialRequest {
  check(mode === 'confidential-fhe' || mode === 'shielded-zk', INVALID, 'a confidential mode is required');
  let clean: Invoice;
  try {
    clean = validateInvoice(invoice);
  } catch {
    return fail(INCOMPATIBLE, 'invoice does not validate');
  }
  checkEnvelopeChain(clean);
  const terms = signConfidentialTerms({
    invoiceDigest: `0x${bytesToHex(invoiceDigest(clean))}`,
    chainId: clean.chainId,
    privacyMode: mode,
    asset,
  }, signingKey);
  check(terms.signerPublicKey === clean.signer, INCOMPATIBLE, 'invoice signer does not match');
  const termsDigest = digestOf(terms);
  const signature = bytesToHex(secp256k1.sign(envelopeDigest(clean, termsDigest), signingKey, { lowS: true, prehash: false }));
  return { signedInvoice: { schema: CONFIDENTIAL_INVOICE_SCHEMA, invoice: clean, termsDigest, signature }, terms };
}

interface VerifiedInvoice { invoice: Invoice; signature: string; termsDigest: string | undefined }

/** Verify the captured wire shape. Both binding fields must be present together. */
function verifiedInvoice(value: unknown): VerifiedInvoice {
  let committed: VerifiedInvoice;
  try {
    const raw = exactRecord(value, ['invoice', 'signature'], ['schema', 'termsDigest'], INCOMPATIBLE);
    const signature = matchString(raw['signature'], SIGNATURE, INCOMPATIBLE);
    const inv = validateInvoice(raw['invoice']);
    if (!Object.hasOwn(raw, 'schema') && !Object.hasOwn(raw, 'termsDigest')) {
      check(verifyInvoiceSignature({ invoice: inv, signature }), INCOMPATIBLE, 'invoice signature invalid');
      return { invoice: inv, signature, termsDigest: undefined };
    }
    check(raw['schema'] === CONFIDENTIAL_INVOICE_SCHEMA, INCOMPATIBLE, 'unknown confidential invoice schema');
    const termsDigest = matchString(raw['termsDigest'], COMMITMENT, INCOMPATIBLE);
    const ok = secp256k1.verify(hexToBytes(signature), envelopeDigest(inv, termsDigest), hexToBytes(inv.signer), {
      lowS: true, prehash: false,
    });
    check(ok, INCOMPATIBLE, 'confidential invoice signature invalid');
    committed = { invoice: inv, signature, termsDigest };
  } catch {
    return fail(INCOMPATIBLE, 'invoice does not verify');
  }
  checkEnvelopeChain(committed.invoice);
  return committed;
}

/**
 * Accepts legacy and committed invoices. Verifies the sidecar and invoice signatures, their signer, invoice digest
 * and chain. A confidential envelope additionally requires its exact committed sidecar and a confidential mode.
 * @throws {P13Error} Invalid invoice, invalid terms or mismatch.
 */
function verifiedBinding(terms: unknown, signedInvoice: unknown): { t: ConfidentialTerms; verified: VerifiedInvoice } {
  const t = verifiedTerms(terms);
  const verified = verifiedInvoice(signedInvoice);
  const { invoice: inv, termsDigest } = verified;
  const signer = inv.signer;
  const digest = `0x${bytesToHex(invoiceDigest(inv))}`;
  const chainId = inv.chainId;
  check(t.signerPublicKey === signer, 'P13_TERMS_MISMATCH', 'terms are signed by another key');
  check(t.invoiceDigest === digest, 'P13_TERMS_MISMATCH', 'terms are for another invoice');
  check(t.chainId === chainId, 'P13_TERMS_MISMATCH', 'terms are for another chain');
  if (termsDigest !== undefined) {
    check(t.privacyMode !== 'standard' && digestOf(t) === termsDigest, 'P13_TERMS_MISMATCH', 'invoice requires its committed confidential terms');
  }
  return { t, verified };
}

/** The verified mode, asset and seller key for either accepted invoice format. */
export function bindTermsToInvoice(terms: unknown, signedInvoice: unknown): BoundPrivacyMode {
  const { t } = verifiedBinding(terms, signedInvoice);
  return Object.freeze({ privacyMode: t.privacyMode, asset: t.asset, signerPublicKey: t.signerPublicKey });
}

/** Return only the verified copies of a committed envelope and its exact sidecar, for import or export. */
export function verifyConfidentialRequest(value: unknown): ConfidentialRequest {
  const req = exactRecord(value, ['signedInvoice', 'terms'], [], INCOMPATIBLE);
  const { t, verified } = verifiedBinding(req['terms'], req['signedInvoice']);
  const { invoice, signature, termsDigest } = verified;
  check(termsDigest !== undefined, INCOMPATIBLE, 'a committed confidential invoice is required');
  return { signedInvoice: { schema: CONFIDENTIAL_INVOICE_SCHEMA, invoice, signature, termsDigest }, terms: t };
}

function modeWithoutTerms(signedInvoice: unknown): PrivacyModeId {
  const verified = verifiedInvoice(signedInvoice);
  check(verified.termsDigest === undefined, INVALID, 'the signed invoice requires its terms');
  return 'standard';
}

/**
 * Resolves only authenticated invoices. For legacy v1/v2 signatures, absent terms still mean standard. A confidential
 * envelope authenticates the existence of its terms, so deleting the sidecar, the commitment or both is refused.
 */
export function resolveInvoicePrivacyMode(signedInvoice: unknown, terms: unknown): PrivacyModeId {
  if (terms === undefined) return modeWithoutTerms(signedInvoice);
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
