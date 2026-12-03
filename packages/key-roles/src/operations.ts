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
  deriveStealthSecret,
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
import type { LentSecrets } from './port.js';
import { ok, refuse, type ModuleResult } from './result.js';
import type { KeyPurpose, SecretRole } from './roles.js';

declare const resultBrand: unique symbol;

export interface ScopedKeyOperation<T> {
  readonly role: SecretRole;
  readonly purpose: KeyPurpose;
  readonly kind: string;
  readonly [resultBrand]?: T;
}

export interface PublicKeys {
  readonly spend?: CompressedPoint;
}

export interface OperationEntry {
  readonly role: SecretRole;
  readonly purpose: KeyPurpose;
  readonly needsSpendPublic: boolean;
  readonly run: (lent: LentSecrets, pub: PublicKeys) => unknown;
}

const REGISTRY = new WeakMap<object, OperationEntry>();

/** Registry lookup for the provider. Not re-exported from the package index. */
export function lookupOperation(value: unknown): OperationEntry | undefined {
  return typeof value === 'object' && value !== null ? REGISTRY.get(value) : undefined;
}

function make<T>(kind: string, entry: OperationEntry): ModuleResult<ScopedKeyOperation<T>> {
  const op = Object.freeze({ role: entry.role, purpose: entry.purpose, kind }) as ScopedKeyOperation<T>;
  REGISTRY.set(op, Object.freeze(entry));
  return ok(op);
}

function need<K extends SecretRole>(lent: LentSecrets, role: K): NonNullable<LentSecrets[K]> {
  const secret = lent[role];
  if (secret === undefined) throw new Error('missing lent secret');
  return secret;
}

const MAX_FIELD = 4096;
const ANNOUNCEMENT_KEYS = ['ephemeralPublicKey', 'metadata', 'stealthAddress'] as const;

function snapshotAnnouncement(value: unknown): PublicAnnouncement | undefined {
  const rec = snapshotRecord(value, ANNOUNCEMENT_KEYS) ?? snapshotRecord(value, [...ANNOUNCEMENT_KEYS, 'schemeId']);
  if (rec === undefined) return undefined;
  const { stealthAddress, ephemeralPublicKey, metadata, schemeId } = rec;
  for (const f of [stealthAddress, ephemeralPublicKey, metadata]) {
    if (typeof f !== 'string' || f.length > MAX_FIELD) return undefined;
  }
  if ('schemeId' in rec && typeof schemeId !== 'bigint') return undefined;
  const base = {
    stealthAddress: stealthAddress as string,
    ephemeralPublicKey: ephemeralPublicKey as string,
    metadata: metadata as string,
  };
  return Object.freeze('schemeId' in rec ? { ...base, schemeId: schemeId as bigint } : base);
}

/** Scan: does this announcement pay the holder of the viewing key? Lends only the view secret. */
export function checkAnnouncementOp(
  announcement: unknown,
  options?: { readonly ignoreViewTag?: boolean },
): ModuleResult<ScopedKeyOperation<AnnouncementCheck>> {
  const snap = snapshotAnnouncement(announcement);
  const ignoreViewTag = options?.ignoreViewTag === true;
  if (snap === undefined) return refuse('INVALID_INPUT');
  return make('check-announcement', {
    role: 'view',
    purpose: 'scan.check-announcement',
    needsSpendPublic: true,
    run: (lent, pub) => checkAnnouncement(snap, need(lent, 'view'), pub.spend as CompressedPoint, { ignoreViewTag }),
  });
}

/** Signs one invoice with the invoice-signing key. Lends only that secret. */
export function signInvoiceOp(invoice: unknown): ModuleResult<ScopedKeyOperation<SignedInvoice>> {
  let snap: Invoice;
  try {
    snap = validateInvoice(invoice);
  } catch {
    return refuse('INVALID_INPUT');
  }
  return make('invoice-sign', {
    role: 'invoice-sign',
    purpose: 'invoice.sign',
    needsSpendPublic: false,
    run: (lent) => signInvoice(snap, need(lent, 'invoice-sign')),
  });
}

const RECEIPT_KEYS = ['amountMinorUnits', 'asset', 'chainId', 'invoiceDigest', 'issuedAt', 'stealthAddress', 'txHash'];
/** Public placeholder (the secp256k1 generator) so the shared validator can check every other field up front. */
const PLACEHOLDER_SIGNER = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

/** Signs one payment receipt with the invoice-signing key. Lends only that secret. */
export function signReceiptOp(payload: unknown): ModuleResult<ScopedKeyOperation<SignedReceipt>> {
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
    needsSpendPublic: false,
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
): ModuleResult<ScopedKeyOperation<{ readonly controlled: true; readonly stealthAddress: string }>> {
  const snap = snapshotAnnouncement(announcement);
  // Deep-scan parity with the production sweep (L4-02): the view tag is only a scan filter; control is still proven
  // by deriveStealthSecret's address comparison, which ignoreViewTag never skips.
  const ignoreViewTag = options?.ignoreViewTag === true;
  if (snap === undefined) return refuse('INVALID_INPUT');
  return make('verify-control', {
    role: 'spend',
    purpose: 'sweep.verify-control',
    needsSpendPublic: true,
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
