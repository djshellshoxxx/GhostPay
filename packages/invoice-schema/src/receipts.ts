import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { canonicalize, parseStrictJson } from './json.js';
import { signerPublicKeyHex } from './sign.js';

/** Stable validation codes; messages never include supplied receipt data. */
export type SignedReceiptErrorCode = 'OBJECT' | 'PLAIN_OBJECT' | 'SCHEMA' | 'VERSION' | 'DIGEST' | 'CHAIN' | 'TX_HASH' | 'STEALTH_ADDRESS' | 'ASSET' | 'AMOUNT' | 'AMOUNT_RANGE' | 'ISSUE_TIME' | 'SIGNER_KEY' | 'LOWERCASE' | 'SIGNATURE' | 'OTHER_INVOICE' | 'RECEIPT_CHAIN_MISMATCH' | 'RECEIPT_ASSET_MISMATCH' | 'RECEIPT_AMOUNT_MISMATCH' | 'RECEIPT_TX_MISMATCH' | 'RECEIPT_RECIPIENT_MISMATCH' | 'TRUSTED_KEY' | 'SIGNER_MISMATCH' | 'FILE_LARGE' | 'MALFORMED' | 'EXPORT_INVALID';
export class SignedReceiptError extends TypeError {
  public constructor(public readonly code: SignedReceiptErrorCode, public readonly values?: Readonly<{ name: string }>) {
    super(`Receipt validation failed (${code}).`);
    this.name = 'SignedReceiptError';
  }
}

/** Domain separation keeps a payment receipt signature distinct from every other GhostPay signature. */
export const RECEIPT_DOMAIN = 'GhostPay/receipt/v1\n';

export interface ReceiptPayload {
  readonly version: 1;
  readonly invoiceDigest: string;
  readonly chainId: number;
  readonly txHash: string;
  readonly stealthAddress: string;
  /** `native` or the canonical lowercase token contract address. */
  readonly asset: string;
  /** Exact positive token base units, represented as a decimal integer string. */
  readonly amountMinorUnits: string;
  /** Unix time in seconds. */
  readonly issuedAt: number;
  readonly signerPublicKey: string;
}

export interface SignedReceipt extends ReceiptPayload {
  readonly signature: string;
}

export interface ReceiptInvoiceBinding {
  readonly invoiceDigest: string;
  readonly chainId: number;
  readonly asset: string;
  readonly amountMinorUnits: string;
  readonly invoiceSignerPublicKey: string;
  readonly invoiceSignatureValid: boolean;
  /** A public key the user has already verified out of band; never inferred from receipt content. When present, the receipt must be signed by exactly this key. */
  readonly trustedSignerPublicKey?: string;
  readonly txHash?: string;
  readonly stealthAddress?: string;
}

export interface BoundReceipt {
  readonly receipt: SignedReceipt;
  readonly signerMatch: 'invoice-signing-key' | 'explicitly-trusted-key';
}

const DIGEST = /^0x[0-9a-f]{64}$/;
const HASH = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const PUBKEY = /^[0-9a-f]{66}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const AMOUNT = /^[1-9][0-9]{0,77}$/;
const MAX_AMOUNT = (1n << 256n) - 1n;
/** Matches `MAX_INVOICE_TIME` in `schema.ts` (9999-12-31T23:59:59Z); enforced on signing only so stored external receipts stay readable (P12F-019). */
const MAX_RECEIPT_ISSUED_AT = 253_402_300_799;
export const MAX_RECEIPT_JSON_BYTES = 65_536;
const PAYLOAD_KEYS = ['amountMinorUnits', 'asset', 'chainId', 'invoiceDigest', 'issuedAt', 'signerPublicKey', 'stealthAddress', 'txHash', 'version'] as const;
const RECEIPT_KEYS = [...PAYLOAD_KEYS, 'signature'] as const;
const SIGNING_KEYS = PAYLOAD_KEYS.filter((key) => key !== 'signerPublicKey' && key !== 'version');
const BINDING_KEYS = ['invoiceDigest', 'chainId', 'asset', 'amountMinorUnits', 'invoiceSignerPublicKey', 'invoiceSignatureValid'] as const;
const OPTIONAL_BINDING_KEYS = ['trustedSignerPublicKey', 'txHash', 'stealthAddress'] as const;

/** Capture own data properties once. No caller accessor or later property read enters signed evidence. */
function record(value: unknown, keys: readonly string[], name: string, optional: readonly string[] = []): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new SignedReceiptError('OBJECT', { name });
  let array: boolean;
  let prototype: unknown;
  let descriptors: PropertyDescriptorMap = {};
  try {
    array = Array.isArray(value);
    if (!array) {
      prototype = Object.getPrototypeOf(value) as unknown;
      if (prototype === Object.prototype || prototype === null) descriptors = Object.getOwnPropertyDescriptors(value);
    }
  } catch {
    // Never inspect or propagate an exception supplied by caller-controlled reflection.
    throw new SignedReceiptError('SCHEMA', { name });
  }
  if (array) throw new SignedReceiptError('OBJECT', { name });
  if (prototype !== Object.prototype && prototype !== null) throw new SignedReceiptError('PLAIN_OBJECT', { name });
  const actual = Reflect.ownKeys(descriptors);
  if (keys.some((key) => !Object.hasOwn(descriptors, key)) ||
      actual.some((key) => typeof key !== 'string' || (!keys.includes(key) && !optional.includes(key)))) {
    throw new SignedReceiptError('SCHEMA', { name });
  }
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of actual as string[]) {
    const descriptor = descriptors[key];
    if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')) throw new SignedReceiptError('SCHEMA', { name });
    const field: unknown = descriptor.value;
    snapshot[key] = field;
  }
  return snapshot;
}

/** Strictly validates and canonicalizes the signed receipt payload. */
export function validateReceiptPayload(value: unknown): ReceiptPayload {
  const o = record(value, PAYLOAD_KEYS, 'Receipt payload');
  if (o.version !== 1) throw new SignedReceiptError('VERSION');
  if (typeof o.invoiceDigest !== 'string' || !DIGEST.test(o.invoiceDigest)) throw new SignedReceiptError('DIGEST');
  if (!Number.isSafeInteger(o.chainId) || (o.chainId as number) <= 0) throw new SignedReceiptError('CHAIN');
  if (typeof o.txHash !== 'string' || !HASH.test(o.txHash)) throw new SignedReceiptError('TX_HASH');
  if (typeof o.stealthAddress !== 'string' || !ADDRESS.test(o.stealthAddress)) throw new SignedReceiptError('STEALTH_ADDRESS');
  if (typeof o.asset !== 'string' || (o.asset !== 'native' && !ADDRESS.test(o.asset))) throw new SignedReceiptError('ASSET');
  if (typeof o.amountMinorUnits !== 'string' || !AMOUNT.test(o.amountMinorUnits)) throw new SignedReceiptError('AMOUNT');
  if (BigInt(o.amountMinorUnits) > MAX_AMOUNT) throw new SignedReceiptError('AMOUNT_RANGE');
  if (!Number.isSafeInteger(o.issuedAt) || (o.issuedAt as number) <= 0) throw new SignedReceiptError('ISSUE_TIME');
  if (typeof o.signerPublicKey !== 'string' || !PUBKEY.test(o.signerPublicKey)) throw new SignedReceiptError('SIGNER_KEY');
  try { secp256k1.Point.fromHex(o.signerPublicKey); }
  catch { throw new SignedReceiptError('SIGNER_KEY'); }
  // All public values use one representation, avoiding semantically equivalent signed variants.
  if (o.invoiceDigest !== o.invoiceDigest.toLowerCase() || o.txHash !== o.txHash.toLowerCase() ||
      o.stealthAddress !== o.stealthAddress.toLowerCase() || o.asset !== o.asset.toLowerCase() ||
      o.signerPublicKey !== o.signerPublicKey.toLowerCase()) throw new SignedReceiptError('LOWERCASE');
  return Object.freeze({
    version: 1,
    invoiceDigest: o.invoiceDigest,
    chainId: o.chainId as number,
    txHash: o.txHash,
    stealthAddress: o.stealthAddress,
    asset: o.asset,
    amountMinorUnits: o.amountMinorUnits,
    issuedAt: o.issuedAt as number,
    signerPublicKey: o.signerPublicKey,
  });
}

/** Canonical signed bytes for one receipt payload (sorted keys, no whitespace). */
export function canonicalReceiptPayload(payload: ReceiptPayload): string {
  return canonicalize(validateReceiptPayload(payload));
}

/** Domain-separated Keccak digest for receipt signatures. */
export function receiptDigest(payload: ReceiptPayload): Uint8Array {
  return keccak_256(concatBytes(utf8ToBytes(RECEIPT_DOMAIN), utf8ToBytes(canonicalReceiptPayload(payload))));
}

/** Creates a seller-key attestation. This proves control of the included key, not seller identity or payment independently. */
export function signReceipt(payload: Omit<ReceiptPayload, 'signerPublicKey' | 'version'>, signingKey: Uint8Array): SignedReceipt {
  // Preserve full plain payload inputs: signer and version are always derived here, never trusted from input.
  const fields = record(payload, SIGNING_KEYS, 'Receipt payload', ['signerPublicKey', 'version']);
  const signerPublicKey = signerPublicKeyHex(signingKey);
  const clean = validateReceiptPayload({ ...fields, signerPublicKey, version: 1 });
  // Refuse to sign future timestamps past 9999-12-31T23:59:59Z; read/verify stays permissive for archived external receipts.
  if (clean.issuedAt > MAX_RECEIPT_ISSUED_AT) throw new SignedReceiptError('ISSUE_TIME');
  const signature = bytesToHex(secp256k1.sign(receiptDigest(clean), signingKey, { prehash: false, lowS: true }));
  return Object.freeze({ ...clean, signature });
}

/** All consumers use the same verified snapshot, never the caller's original object. */
function verifiedReceipt(value: unknown): SignedReceipt | undefined {
  try {
    const o = record(value, RECEIPT_KEYS, 'Receipt');
    const payload = validateReceiptPayload(Object.fromEntries(PAYLOAD_KEYS.map((key) => [key, o[key]])));
    const signature = o.signature;
    if (typeof signature !== 'string' || !SIGNATURE.test(signature)) return undefined;
    if (!secp256k1.verify(hexToBytes(signature), receiptDigest(payload), hexToBytes(payload.signerPublicKey), { prehash: false, lowS: true })) return undefined;
    return Object.freeze({ ...payload, signature });
  } catch {
    return undefined;
  }
}

/** Returns false for malformed or tampered receipts; accepts no accessors or unknown fields. */
export function verifyReceipt(value: unknown): value is SignedReceipt {
  return verifiedReceipt(value) !== undefined;
}

/**
 * Verify a seller attestation against the currently opened invoice and expected payment facts.
 * This establishes key control and field consistency only; it does not independently prove an on-chain payment.
 */
export function bindReceiptToInvoice(value: unknown, binding: ReceiptInvoiceBinding): BoundReceipt {
  const receipt = verifiedReceipt(value);
  if (receipt === undefined) throw new SignedReceiptError('SIGNATURE');
  const expected = record(binding, BINDING_KEYS, 'Receipt invoice binding', OPTIONAL_BINDING_KEYS);
  if (typeof expected.invoiceDigest !== 'string' || receipt.invoiceDigest !== expected.invoiceDigest.toLowerCase()) throw new SignedReceiptError('OTHER_INVOICE');
  if (receipt.chainId !== expected.chainId) throw new SignedReceiptError('RECEIPT_CHAIN_MISMATCH');
  if (typeof expected.asset !== 'string' || receipt.asset !== expected.asset.toLowerCase()) throw new SignedReceiptError('RECEIPT_ASSET_MISMATCH');
  if (receipt.amountMinorUnits !== expected.amountMinorUnits) throw new SignedReceiptError('RECEIPT_AMOUNT_MISMATCH');
  if (expected.txHash !== undefined && (typeof expected.txHash !== 'string' || receipt.txHash !== expected.txHash.toLowerCase())) throw new SignedReceiptError('RECEIPT_TX_MISMATCH');
  if (expected.stealthAddress !== undefined && (typeof expected.stealthAddress !== 'string' || receipt.stealthAddress !== expected.stealthAddress.toLowerCase())) throw new SignedReceiptError('RECEIPT_RECIPIENT_MISMATCH');

  if (expected.trustedSignerPublicKey !== undefined && typeof expected.trustedSignerPublicKey !== 'string') throw new SignedReceiptError('TRUSTED_KEY');
  const trustedKey = expected.trustedSignerPublicKey?.trim().toLowerCase();
  if (trustedKey !== undefined) {
    if (!PUBKEY.test(trustedKey)) throw new SignedReceiptError('TRUSTED_KEY');
    // A key the caller supplied is a requirement, not an alternative. Falling back to the invoice key here would
    // accept a receipt signed by an unpinned invoice signer after the payer named a different key out of band.
    if (receipt.signerPublicKey !== trustedKey) throw new SignedReceiptError('SIGNER_MISMATCH');
    return { receipt, signerMatch: 'explicitly-trusted-key' };
  }
  const matchesInvoiceKey = expected.invoiceSignatureValid === true && typeof expected.invoiceSignerPublicKey === 'string' &&
    receipt.signerPublicKey === expected.invoiceSignerPublicKey.toLowerCase();
  if (!matchesInvoiceKey) throw new SignedReceiptError('SIGNER_MISMATCH');
  return { receipt, signerMatch: 'invoice-signing-key' };
}

/** Parses a receipt export and requires a valid signature. */
export function parseVerifiedReceipt(text: string): SignedReceipt {
  if (typeof text !== 'string') throw new SignedReceiptError('MALFORMED');
  if (text.length > MAX_RECEIPT_JSON_BYTES || new TextEncoder().encode(text).byteLength > MAX_RECEIPT_JSON_BYTES) {
    throw new SignedReceiptError('FILE_LARGE');
  }
  let parsed: unknown;
  // The parser's own error describes an invoice link, so it must not reach receipt callers.
  try { parsed = parseStrictJson(text); }
  catch { throw new SignedReceiptError('MALFORMED'); }
  const receipt = verifiedReceipt(parsed);
  if (receipt === undefined) throw new SignedReceiptError('MALFORMED');
  return receipt;
}

/** Deterministic JSON export. */
export function receiptJson(receipt: SignedReceipt): string {
  const snapshot = verifiedReceipt(receipt);
  if (snapshot === undefined) throw new SignedReceiptError('EXPORT_INVALID');
  return canonicalize(snapshot);
}

