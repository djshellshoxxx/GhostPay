/**
 * Closed set of reviewed scoped key operations. A {@link ScopedKeyOperation} is an opaque frozen descriptor; the
 * function that runs is kept in a module-private registry, so a caller cannot supply its own code to receive a
 * lent secret. Public inputs are snapshotted when the operation is created.
 *
 * No one-time stealth key is ever returned: with the viewing key it would reveal the master spending key
 * (audit B-1, pinned in core-crypto viewing-key-boundary.test.ts). Spend operations are public preflights.
 */
import {
  checkAnnouncement,
  decodeMetaAddress,
  deriveStealthSecret,
  parseCompressedPoint,
  zeroize,
  type AnnouncementCheck,
  type CompressedPoint,
  type PublicAnnouncement,
} from '@ghostpay/core-crypto';
import {
  signInvoice,
  signReceipt,
  validateInvoice,
  validateReceiptPayload,
  type Invoice,
  type ReceiptPayload,
  type SignedInvoice,
  type SignedReceipt,
} from '@ghostpay/invoice-schema';
import { snapshotRecord } from './grant.js';
import { NOT_PLAIN, plainCopy } from './plain.js';
import type { LentSecrets } from './port.js';
import { ok, refuse, type ModuleResult } from './result.js';
import type { KeyPurpose, RoleOfPurpose, SecretRole } from './roles.js';

declare const resultBrand: unique symbol;

/** `P` is the operation's purpose; its role follows from the closed allowlist ({@link RoleOfPurpose}). */
export interface ScopedKeyOperation<T, P extends KeyPurpose = KeyPurpose> {
  readonly role: RoleOfPurpose<P>;
  readonly purpose: P;
  readonly kind: string;
  readonly [resultBrand]?: T;
}

/** Public keys the handle was bound to at acquire (see ROLE_PUBLIC_BINDING); already checked against the port. */
export type PublicKeys = Readonly<Partial<Record<SecretRole, Uint8Array>>>;

export interface OperationEntry {
  readonly role: SecretRole;
  readonly purpose: KeyPurpose;
  /** Public-only check run before anything is consumed or lent; `false` refuses with KEY_MISMATCH. */
  readonly precheck?: (pub: PublicKeys) => boolean;
  readonly run: (lent: LentSecrets, pub: PublicKeys) => unknown;
}

const REGISTRY = new WeakMap<object, OperationEntry>();

/** Registry lookup for the provider. Not re-exported from the package index. */
export function lookupOperation(value: unknown): OperationEntry | undefined {
  return typeof value === 'object' && value !== null ? REGISTRY.get(value) : undefined;
}

function make<T, P extends KeyPurpose>(
  kind: string,
  entry: OperationEntry & { readonly purpose: P; readonly role: RoleOfPurpose<P> },
): ModuleResult<ScopedKeyOperation<T, P>> {
  const op = Object.freeze({ role: entry.role, purpose: entry.purpose, kind }) as ScopedKeyOperation<T, P>;
  REGISTRY.set(op, Object.freeze<OperationEntry>(entry));
  return ok(op);
}

function need<K extends SecretRole>(lent: LentSecrets, role: K): NonNullable<LentSecrets[K]> {
  const secret = lent[role];
  if (secret === undefined) throw new Error('missing lent secret');
  return secret;
}

const MAX_FIELD = 4096;
const ANNOUNCEMENT_KEYS = ['ephemeralPublicKey', 'metadata', 'stealthAddress'] as const;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const POINT_HEX_RE = /^0x([0-9a-fA-F]{66})$/;
const METADATA_RE = /^0x(?:[0-9a-fA-F]{2})+$/;

/** True for a 0x-prefixed 33-byte compressed point on secp256k1. */
function isPointHex(value: string): boolean {
  const m = POINT_HEX_RE.exec(value);
  if (m === null) return false;
  try {
    parseCompressedPoint(Uint8Array.from((m[1] as string).match(/../g) as string[], (h) => parseInt(h, 16)));
    return true;
  } catch {
    return false;
  }
}

/**
 * Single-read snapshot plus format check of a public announcement. Malformed announcements are refused at operation
 * creation, so no secret is lent for them and a single-use spend handle is never burned on unusable input.
 */
function snapshotAnnouncement(value: unknown): PublicAnnouncement | undefined {
  const rec = snapshotRecord(value, ANNOUNCEMENT_KEYS) ?? snapshotRecord(value, [...ANNOUNCEMENT_KEYS, 'schemeId']);
  if (rec === undefined) return undefined;
  const { stealthAddress, ephemeralPublicKey, metadata, schemeId } = rec;
  for (const f of [stealthAddress, ephemeralPublicKey, metadata]) {
    if (typeof f !== 'string' || f.length > MAX_FIELD) return undefined;
  }
  if (!ADDRESS_RE.test(stealthAddress as string) || !METADATA_RE.test(metadata as string)) return undefined;
  if (!isPointHex(ephemeralPublicKey as string)) return undefined;
  if ('schemeId' in rec && typeof schemeId !== 'bigint') return undefined;
  const base = {
    stealthAddress: stealthAddress as string,
    ephemeralPublicKey: ephemeralPublicKey as string,
    metadata: metadata as string,
  };
  return Object.freeze('schemeId' in rec ? { ...base, schemeId: schemeId as bigint } : base);
}

/** Reads `{ ignoreViewTag?: boolean }` once; `undefined` means refuse. Absent options mean the strict default. */
function readIgnoreViewTag(options: unknown): boolean | undefined {
  if (options === undefined) return false;
  const rec = snapshotRecord(options, []) ?? snapshotRecord(options, ['ignoreViewTag']);
  if (rec === undefined) return undefined;
  if (!('ignoreViewTag' in rec)) return false;
  return typeof rec.ignoreViewTag === 'boolean' ? rec.ignoreViewTag : undefined;
}

/** Scan: does this announcement pay the holder of the viewing key? Lends only the view secret. */
export function checkAnnouncementOp(
  announcement: unknown,
  options?: { readonly ignoreViewTag?: boolean },
): ModuleResult<ScopedKeyOperation<AnnouncementCheck, 'scan.check-announcement'>> {
  const snap = snapshotAnnouncement(announcement);
  const ignoreViewTag = readIgnoreViewTag(options);
  if (snap === undefined || ignoreViewTag === undefined) return refuse('INVALID_INPUT');
  return make('check-announcement', {
    role: 'view',
    purpose: 'scan.check-announcement',
    run: (lent, pub) => checkAnnouncement(snap, need(lent, 'view'), pub.spend as CompressedPoint, { ignoreViewTag }),
  });
}

/** Signs one invoice with the invoice-signing key. Lends only that secret. */
export function signInvoiceOp(invoice: unknown): ModuleResult<ScopedKeyOperation<SignedInvoice, 'invoice.sign'>> {
  // Copy once, then validate the copy: a getter cannot answer differently to validation and to signing.
  const copy = plainCopy(invoice);
  if (copy === NOT_PLAIN) return refuse('INVALID_INPUT');
  let snap: Invoice;
  try {
    snap = validateInvoice(copy);
  } catch {
    return refuse('INVALID_INPUT');
  }
  return make('invoice-sign', {
    role: 'invoice-sign',
    purpose: 'invoice.sign',
    // An invoice-sign handle signs only invoices that pay its owner's own meta-address (security review F1).
    precheck: (pub) => paysOwner(snap.metaAddress, pub),
    run: (lent) => signInvoice(snap, need(lent, 'invoice-sign')),
  });
}

function sameKey(a: Uint8Array, b: Uint8Array | undefined): boolean {
  if (b === undefined || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

/** True when `metaAddress` decodes to exactly the bound spend and view public keys. */
function paysOwner(metaAddress: string, pub: PublicKeys): boolean {
  try {
    const keys = decodeMetaAddress(metaAddress);
    return sameKey(keys.spendingPublicKey, pub.spend) && sameKey(keys.viewingPublicKey, pub.view);
  } catch {
    return false;
  }
}

const RECEIPT_KEYS = ['amountMinorUnits', 'asset', 'chainId', 'invoiceDigest', 'issuedAt', 'stealthAddress', 'txHash'];
/** Public placeholder (the secp256k1 generator) so the shared validator can check every other field up front. */
const PLACEHOLDER_SIGNER = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

/** Signs one payment receipt with the invoice-signing key. Lends only that secret. */
export function signReceiptOp(payload: unknown): ModuleResult<ScopedKeyOperation<SignedReceipt, 'receipt.sign'>> {
  const rec = snapshotRecord(payload, RECEIPT_KEYS);
  if (rec === undefined) return refuse('INVALID_INPUT');
  let snap: Omit<ReceiptPayload, 'signerPublicKey' | 'version'>;
  try {
    const clean = validateReceiptPayload({ ...rec, version: 1, signerPublicKey: PLACEHOLDER_SIGNER });
    const { signerPublicKey: _s, version: _v, ...rest } = clean;
    void _s;
    void _v;
    snap = Object.freeze(rest);
  } catch {
    return refuse('INVALID_INPUT');
  }
  return make('receipt-sign', {
    role: 'invoice-sign',
    purpose: 'receipt.sign',
    run: (lent) => signReceipt(snap, need(lent, 'invoice-sign')),
  });
}

/**
 * Sweep preflight: proves the keys control this announcement's one-time address. Returns only public data; the
 * derived one-time key is zeroized and never leaves this function.
 */
export function verifyStealthControlOp(
  announcement: unknown,
  options?: { readonly ignoreViewTag?: boolean },
): ModuleResult<ScopedKeyOperation<{ readonly controlled: true; readonly stealthAddress: string }, 'sweep.verify-control'>> {
  const snap = snapshotAnnouncement(announcement);
  // Deep-scan parity with the production sweep (L4-02): the view tag is only a scan filter; control is still proven
  // by deriveStealthSecret's address comparison, which ignoreViewTag never skips.
  const ignoreViewTag = readIgnoreViewTag(options);
  if (snap === undefined || ignoreViewTag === undefined) return refuse('INVALID_INPUT');
  return make('verify-control', {
    role: 'spend',
    purpose: 'sweep.verify-control',
    run: (lent, pub) => {
      const viewingSecret = need(lent, 'view');
      const derived = deriveStealthSecret(snap, { viewingSecret, spendingSecret: need(lent, 'spend') }, { ignoreViewTag });
      try {
        const check = checkAnnouncement(snap, viewingSecret, pub.spend as CompressedPoint, { ignoreViewTag });
        if (!check.matches) throw new Error('control not verified');
        return { controlled: true as const, stealthAddress: check.stealthAddress };
      } finally {
        zeroize(derived);
      }
    },
  });
}
