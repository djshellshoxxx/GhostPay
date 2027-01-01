import type { ScannedAnnouncement } from '@ghostpay/chain-adapters';
import { parseCompressedPoint, type ParsedMetadata } from '@ghostpay/core-crypto';
import { parseStrictJson, invoiceDigest, receiptJson, validateReceiptPayload, verifyReceipt, type Invoice, type SignedReceipt } from '@ghostpay/invoice-schema';
import { grossForNet, routerNet } from '@ghostpay/chain-adapters';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { PortableVaultError, type PortableErrorConstructor, type PortableMessageDescriptor as MessageDescriptor } from './portable-errors.js';


export interface ReconciliationRecord {
  readonly version: 1;
  readonly id: string;
  /** Hash of the seller's public spending/viewing key pair. It scopes records without storing either key. */
  readonly sellerKeyId: string;
  readonly chainId: number;
  readonly transactionHash: string;
  readonly blockNumber: string;
  readonly blockHash: string;
  /** Unix seconds from the canonical header for blockNumber and blockHash; absent on legacy records. */
  readonly blockTimestamp?: string;
  readonly logIndex: number;
  readonly stealthAddress: string;
  readonly asset: string;
  readonly amountMinorUnits: string;
  readonly viewTagMatched: boolean;
  /** Seller-entered association only; no invoice content is loaded or verified here. */
  readonly invoiceDigest?: string;
  readonly recordedAt: number;
  readonly evidenceStatus: 'verified-at-scan' | 'pending-at-scan' | 'unverified-at-scan' | 'invalidated-after-reorg';
  /** Explicit seller decision, kept even if this exact inclusion is later invalidated. */
  readonly lateAcceptedAt?: number;
  readonly evidenceSource: 'verified-router-scan' | 'router-scan-candidate';
}


export interface ReconciliationLedgerDocument {
  readonly version: 1;
  readonly records: readonly ReconciliationRecord[];
}


export interface RegisteredInvoice {
  readonly version: 1;
  readonly invoiceDigest: string;
  /** Local identity only; the nonce never appears on chain. */
  readonly nonce: string;
  readonly chainId: number;
  readonly asset: string;
  /** Exact router net amount a GhostPay payment of this invoice delivers to the one-time address. */
  readonly expectedNetMinorUnits: string;
  /** Unix seconds (invoice quote timestamp). */
  readonly createdAt: number;
  /** Unix seconds. */
  readonly expiresAt: number;
  /** Milliseconds since the epoch. */
  readonly registeredAt: number;
}


export type MatchProposal =
  | { readonly kind: 'exact'; readonly invoice: RegisteredInvoice }
  | {
      readonly kind: 'ambiguous';
      readonly candidates: readonly RegisteredInvoice[];
      readonly reason: 'multiple-invoices' | 'multiple-payments' | 'late-observation' | 'missing-block-time' |
        'restored-link' | 'restored-link-late';
    }
  | { readonly kind: 'none' };


export type ContextRecord = ReconciliationRecord & { readonly provenance?: 'live-scan' | 'imported-history' };

export interface ReconciliationScope {
  readonly sellerKeyId: string;
  readonly chainId: number;
}

export interface VaultRecord extends ReconciliationRecord {
  readonly provenance: 'live-scan' | 'imported-history';
}

/** A seller-issued receipt kept for the seller's records. It is never payment evidence and never feeds matching. */
export interface ArchivedReceipt {
  readonly receipt: SignedReceipt;
  readonly archivedAt: number;
}

export interface Document {
  readonly saturated: boolean;
  readonly version: 3;
  readonly records: readonly VaultRecord[];
  /**
   * Lowest block of any reorg this vault handled. Records the vault held then were checked against the chain; the
   * cutoff only covers observations it did not hold, recorded before `invalidatedAt` (imported later).
   */
  readonly invalidatedFrom: string | null;
  /** When the cutoff was last moved (ms); null for documents written before it was recorded (applies to all). */
  readonly invalidatedAt: number | null;
  /** Ids of observations whose block a confirmed reorg replaced; never accepted again. */
  readonly tombstones: readonly string[];
  /** Opt-in, minimized invoice registrations for local matching. */
  readonly invoices: readonly RegisteredInvoice[];
  readonly receipts: readonly ArchivedReceipt[];
}

export interface Envelope extends ReconciliationScope {
  readonly format: 'ghostpay-reconciliation';
  readonly version: 1;
  readonly salt: string;
  readonly iv: string;
  readonly ciphertext: string;
}

export interface ReconciliationVaultStore {
  read(key: string): Promise<string | null>;
  /** Exact previous ciphertext comparison and guard run inside the same readwrite transaction, before put. */
  compareAndSwap(key: string, expected: string | null, next: string, guard: () => void): Promise<boolean>;
}

/**
 * What the store holds for this scope, judged by opening it with the unlocked key. `unreadable` covers text that is not
 * this vault's envelope, an envelope the key cannot authenticate, and an authentic one whose document fails validation.
 */
export type StoredVaultState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'readable' }
  /** `cause: 'newer-version'`: a later GhostPay wrote it. The data is intact, so update this build before discarding. */
  | { readonly kind: 'unreadable'; readonly cause?: 'newer-version' };

export interface ReconciliationState {
  readonly records: readonly VaultRecord[];
  readonly readOnly: boolean;
  readonly invoices: readonly RegisteredInvoice[];
  readonly receipts: readonly ArchivedReceipt[];
  /**
   * Ids whose invalidation is confirmed, present when there are any. `proposeInvoiceMatch` needs them to release a
   * restored link; without them it would hold its invoice.
   */
  readonly tombstones?: readonly string[];
}

export interface ReconciliationImportPreview {
  readonly readOnly: boolean;
  readonly recordCount: number;
  readonly invalidatedCount: number;
  readonly invoiceCount: number;
  readonly receiptCount: number;
  /**
   * Backup receipts activation will not add: already archived, or a different receipt for a payment that already has a
   * local one (the local receipt is kept). Always set by the vault; callers should disclose a nonzero count.
   */
  readonly receiptSkippedCount?: number;
  /**
   * Present only when nonzero: imported accepted late-payment decisions withheld because another reserving payment for
   * the same invoice already holds a decision locally or multiple decisions appear in the backup.
   */
  readonly withheldLateDecisionCount?: number;
  /** Observations the vault would hold after activation, from the same merge activation applies; backup observations it already holds count once. */
  readonly mergedRecordCount: number;
  /** The most observations one vault holds. */
  readonly recordLimit: number;
  /** Whether `mergedRecordCount` exceeds `recordLimit`. Activation then refuses with its own error and writes nothing. */
  readonly overRecordLimit: boolean;
  /** Present only if registration, receipt or serialized size limits would prevent activation. */
  readonly overArchiveLimit?: boolean;
  /** For size refusals, the same public error as the serializer or encrypted envelope writer. */
  readonly archiveByteError?: 'error.reconciliationLedger.theLocalReconciliationLedgerReachedItsStorageLimit'
    | 'error.reconciliationVault.encryptedReconciliationDataExceedsItsSafetyLimit';
}

export interface Cutoff {
  readonly from: bigint;
  /** Null: recorded before cutoff times existed, so it covers every observation at or above `from`. */
  readonly at: number | null;
}
interface ScannedPaymentPage {
  readonly finalizedThrough?: bigint;
  readonly resumed?: boolean;
  /** Whether wrong view tags were also checked. Only an explicit `false` excuses a record such a page cannot report. */
  readonly deep?: boolean;
  readonly from: bigint;
  readonly through: bigint;
  readonly canonicalHash: (height: bigint) => Promise<string>;
  readonly retryFrom?: (height: bigint) => void;
}

export interface ReconciliationVaultHandle {
unlock(key: Uint8Array): Promise<void>;
lock(): void;
read(): Promise<readonly VaultRecord[]>;
readState(): Promise<ReconciliationState>;
save(value: ReconciliationRecord, actionGuard?: () => void): Promise<void>;
confirmProposal(value: ReconciliationRecord | VaultRecord, invoiceDigest: string, options?: {
    readonly current?: readonly ReconciliationRecord[];
    readonly guard?: () => void;
    readonly acceptLate?: boolean;
}): Promise<void>;
observeInvoicePayments(values: readonly ReconciliationRecord[], actionGuard?: () => void, page?: ScannedPaymentPage): Promise<void>;
quarantineInvoicePayments(from: bigint, actionGuard?: () => void): Promise<void>;
proposals(current?: readonly ReconciliationRecord[]): Promise<ReadonlyMap<string, MatchProposal>>;
registerInvoice(value: RegisteredInvoice): Promise<void>;
removeInvoice(invoiceDigest: string): Promise<void>;
clearInvoices(): Promise<void>;
archiveReceipt(receipt: SignedReceipt, archivedAt?: number, expectedSignerPublicKey?: string): Promise<void>;
removeReceipt(signature: string): Promise<void>;
clearReceipts(): Promise<void>;
exportReceipts(): Promise<string>;
invalidateFrom(block: bigint, observed: readonly ReconciliationRecord[], canonicalHash: (height: bigint) => Promise<string>): Promise<void>;
clearRecords(): Promise<void>;
exportEncrypted(): Promise<string>;
/** The exact stored text, never decrypted, so an unreadable vault can still be kept before it is discarded. */
exportRaw(): Promise<string>;
inspectStored(): Promise<StoredVaultState>;
/**
 * Replaces exactly `expectedText` with an encrypted empty vault, only if the store still holds that text and it still
 * cannot be opened. The empty vault carries a local invalidation cutoff (every block, every record recorded before now).
 */
discardUnreadable(expectedText: string): Promise<void>;
previewImport(text: string): Promise<ReconciliationImportPreview>;
activateImport(preview: ReconciliationImportPreview): Promise<void>;
}
export type ReconciliationVaultConstructor = new (store: ReconciliationVaultStore, scope: ReconciliationScope, sessionGuard: () => void, now?: () => number, signerPublicKey?: string) => ReconciliationVaultHandle;


export interface VerifiedReconciliationMatch {
 readonly chainId: number; readonly announcement: ScannedAnnouncement; readonly stealthAddress: string;
 readonly metadata: ParsedMetadata | undefined; readonly viaRouter: boolean; readonly tagMatches: boolean;
 readonly receipt: 'verified' | 'claimed' | 'pending';
}

/** Shared browser/CLI domain engine. Storage, notifications and diagnostics are injected. */
export function createReconciliationApi(options: { readonly Error?: PortableErrorConstructor; readonly notify?: () => void } = {}) {
  const UserFacingError = options.Error ?? PortableVaultError;
  const announce = options.notify ?? (() => undefined);

const MAX_RECONCILIATION_RECORDS = 2_000;
/** One scanned page can hold more payments than the vault may store; the scanner itself stops at this many matches. */
const MAX_PAGE_OBSERVATIONS = 10_000;
/** The current results of one scan session (saved matches plus one page) that a seller decision is checked against. */
const MAX_SCAN_OBSERVATIONS = 20_000;

const MAX_LEDGER_BYTES = 2_000_000;

const MAX_UINT256 = (1n << 256n) - 1n;

const MAX_TIME_MS = 8_640_000_000_000_000;


function isObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isArrayValue(value: unknown): boolean {
  return Array.isArray(value);
}


function validateReconciliationRecord(rawValue: unknown): ReconciliationRecord {
  if (!isObject(rawValue)) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryIsNotAnObject' });
  const value: Record<string, unknown> = { ...rawValue };
  const allowed = new Set([
    'version', 'id', 'sellerKeyId', 'chainId', 'transactionHash', 'blockNumber', 'blockHash', 'logIndex',
    'stealthAddress', 'asset', 'amountMinorUnits', 'viewTagMatched', 'invoiceDigest', 'blockTimestamp', 'recordedAt', 'evidenceStatus', 'evidenceSource', 'lateAcceptedAt',
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasUnsupportedFields' });
  const hex32 = /^0x[0-9a-f]{64}$/;
  const hex20 = /^0x[0-9a-f]{40}$/;
  const keyId = /^[0-9a-f]{64}$/;
  if (value.version !== 1 || typeof value.sellerKeyId !== 'string' || !keyId.test(value.sellerKeyId)) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidVersionOrSeller' });
  if (!Number.isSafeInteger(value.chainId) || (value.chainId as number) <= 0) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidChain' });
  if (typeof value.transactionHash !== 'string' || !hex32.test(value.transactionHash) || value.transactionHash !== value.transactionHash.toLowerCase()) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidTransactionHash' });
  if (typeof value.blockNumber !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(value.blockNumber)) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidBlockNumber' });
  if (typeof value.blockHash !== 'string' || !hex32.test(value.blockHash) || value.blockHash !== value.blockHash.toLowerCase()) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidBlockHash' });
  if (value.blockTimestamp !== undefined && (typeof value.blockTimestamp !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(value.blockTimestamp))) return fail({ key: 'error.reconciliationLedger.theLedgerTimestampIsInvalid' });
  if (!Number.isSafeInteger(value.logIndex) || (value.logIndex as number) < 0) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidLogIndex' });
  if (typeof value.stealthAddress !== 'string' || !hex20.test(value.stealthAddress) || value.stealthAddress !== value.stealthAddress.toLowerCase()) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidRecipient' });
  if (value.asset !== 'native' && (typeof value.asset !== 'string' || !hex20.test(value.asset) || value.asset !== value.asset.toLowerCase())) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidAsset' });
  if (typeof value.amountMinorUnits !== 'string' || !/^[1-9][0-9]{0,77}$/.test(value.amountMinorUnits) || BigInt(value.amountMinorUnits) > MAX_UINT256) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidAmount' });
  if (typeof value.viewTagMatched !== 'boolean') return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidViewTagFlag' });
  if (value.invoiceDigest !== undefined && (typeof value.invoiceDigest !== 'string' || !hex32.test(value.invoiceDigest) || value.invoiceDigest !== value.invoiceDigest.toLowerCase())) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidInvoiceDigest' });
  if (!Number.isSafeInteger(value.recordedAt) || (value.recordedAt as number) <= 0 || (value.recordedAt as number) > MAX_TIME_MS) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidTimestamp' });
  if (value.evidenceStatus !== 'verified-at-scan' && value.evidenceStatus !== 'invalidated-after-reorg' &&
      value.evidenceStatus !== 'pending-at-scan' && value.evidenceStatus !== 'unverified-at-scan')
    return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidEvidenceStatus' });
  if ((value.evidenceSource !== 'verified-router-scan' && value.evidenceSource !== 'router-scan-candidate') ||
      (value.evidenceStatus === 'verified-at-scan' && value.evidenceSource !== 'verified-router-scan') ||
      (value.evidenceStatus === 'pending-at-scan' && value.evidenceSource !== 'router-scan-candidate'))
    return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryHasAnInvalidEvidenceSource' });
  if (value.lateAcceptedAt !== undefined &&
      (value.invoiceDigest === undefined || value.blockTimestamp === undefined || value.evidenceSource !== 'verified-router-scan' ||
       typeof value.lateAcceptedAt !== 'number' || !Number.isSafeInteger(value.lateAcceptedAt) ||
       value.lateAcceptedAt <= 0 || value.lateAcceptedAt > MAX_TIME_MS))
    return fail({ key: 'error.reconciliationLedger.theLedgerTimestampIsInvalid' });
  const expectedId = `${value.sellerKeyId}:${String(value.chainId)}:${value.transactionHash}:${value.stealthAddress}:${value.blockHash}:${String(value.logIndex)}`;
  if (value.id !== expectedId) return fail({ key: 'error.reconciliationLedger.aLocalLedgerEntryIdentityDoesNotMatchItsEvidence' });
  return value as unknown as ReconciliationRecord;
}


function utf8Length(value: string): number {
  const bytes = encoder.encode(value);
  const length = bytes.byteLength;
  bytes.fill(0);
  return length;
}

function serialize(document: ReconciliationLedgerDocument): string | undefined {
  const value = JSON.stringify({ version: 1, records: document.records });
  return utf8Length(value) > MAX_LEDGER_BYTES ? undefined : value;
}


function exportReconciliationLedger(records: readonly ReconciliationRecord[]): string {
  if (!isArrayValue(records) || records.length > MAX_RECONCILIATION_RECORDS) return fail({ key: 'error.reconciliationLedger.theLocalReconciliationLedgerHasTooManyRecordsToExport' });
  return serialize({ version: 1, records: records.map(validateReconciliationRecord) })
    ?? fail({ key: 'error.reconciliationLedger.theLocalReconciliationLedgerReachedItsStorageLimit' });
}


function searchReconciliationRecords<T extends ReconciliationRecord>(records: readonly T[], query: string): readonly T[] {
  if (!isArrayValue(records)) return [];
  if (typeof query !== 'string') return records;
  const needle = query.trim().toLowerCase();
  if (needle === '') return records;
  return records.filter((record) => isObject(record) && [
    record.id, record.sellerKeyId, String(record.chainId), record.transactionHash, record.blockNumber,
    record.blockHash, record.stealthAddress, record.asset, record.amountMinorUnits, record.invoiceDigest ?? '', record.evidenceStatus,
  ].some((value) => typeof value === 'string' && value.toLowerCase().includes(needle)));
}


/**
 * Local invoice-to-payment matching (audit gap G-04). Nothing here is published: the chain carries no invoice
 * reference, so matches are inferred on this device from chain, asset, exact router net amount and a time window.
 * A proposal is a hint for the seller, never payment evidence; seller-signed receipts are never an input.
 */
const MAX_REGISTERED_INVOICES = 500;

/** Tolerated device clock difference between invoice creation and the scan that recorded a payment. */
const MATCH_CLOCK_SKEW_MS = 5 * 60_000;


const KEYS = 'asset|chainId|createdAt|expectedNetMinorUnits|expiresAt|invoiceDigest|nonce|registeredAt|version';


function validateRegisteredInvoice(value: unknown): RegisteredInvoice {
  const prototype: unknown = typeof value === 'object' && value !== null ? Object.getPrototypeOf(value) : undefined;
  if (Array.isArray(value) || (prototype !== Object.prototype && prototype !== null))
    return fail({ key: 'error.reconciliationMatch.invalidRegisteredInvoice' });
  // Strict JSON parsing yields null-prototype objects; keep a plain copy.
  const o = { ...(value as Record<string, unknown>) };
  // Schema keys use locale-independent UTF-16 order, matching the canonical ASCII key list.
  if (Object.keys(o).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).join('|') !== KEYS || o.version !== 1) return fail({ key: 'error.reconciliationMatch.invalidRegisteredInvoice' });
  if (typeof o.invoiceDigest !== 'string' || !/^0x[0-9a-f]{64}$/.test(o.invoiceDigest)) return fail({ key: 'error.reconciliationMatch.invalidRegisteredInvoiceDigest' });
  if (typeof o.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(o.nonce)) return fail({ key: 'error.reconciliationMatch.invalidRegisteredInvoiceNonce' });
  if (!Number.isSafeInteger(o.chainId) || (o.chainId as number) <= 0) return fail({ key: 'error.reconciliationMatch.invalidRegisteredInvoiceChain' });
  if (typeof o.asset !== 'string' || (o.asset !== 'native' && !/^0x[0-9a-f]{40}$/.test(o.asset))) return fail({ key: 'error.reconciliationMatch.invalidRegisteredInvoiceAsset' });
  if (typeof o.expectedNetMinorUnits !== 'string' || !/^[1-9][0-9]{0,77}$/.test(o.expectedNetMinorUnits) || BigInt(o.expectedNetMinorUnits) > MAX_UINT256)
    return fail({ key: 'error.reconciliationMatch.invalidRegisteredInvoiceAmount' });
  const seconds = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) > 0 && (n as number) * 1000 <= MAX_TIME_MS;
  if (!seconds(o.createdAt) || !seconds(o.expiresAt) || (o.expiresAt as number) <= (o.createdAt as number))
    return fail({ key: 'error.reconciliationMatch.invalidRegisteredInvoiceTimeWindow' });
  if (!Number.isSafeInteger(o.registeredAt) || (o.registeredAt as number) <= 0 || (o.registeredAt as number) > MAX_TIME_MS)
    return fail({ key: 'error.reconciliationMatch.invalidRegisteredInvoiceTimestamp' });
  return o as unknown as RegisteredInvoice;
}


/** Keeps only the fields matching needs: no line items, memo, fiat totals, meta-address or signer key. */
function registrationFromInvoice(invoice: Invoice, registeredAt = Date.now()): RegisteredInvoice {
  if (!isObject(invoice) || !isObject(invoice.amountPolicy) || !isObject(invoice.quote)) {
    throw new UserFacingError({ key: 'error.reconciliationMatch.onlyInvoicesWithAFixedTokenAmountCanBeRegistered' });
  }
  if (invoice.amountPolicy.mode !== 'fixed_token')
    throw new UserFacingError({ key: 'error.reconciliationMatch.onlyInvoicesWithAFixedTokenAmountCanBeRegistered' });
  let net: bigint;
  let digestHex: string;
  try {
    if (typeof invoice.amountPolicy.tokenAmount !== 'string' || !/^[1-9][0-9]{0,77}$/.test(invoice.amountPolicy.tokenAmount)) {
      throw new Error('bad-amount');
    }
    const wanted = BigInt(invoice.amountPolicy.tokenAmount);
    net = invoice.feePolicy === 'payer_pays' ? routerNet(grossForNet(wanted)) : routerNet(wanted);
    digestHex = `0x${bytesToHex(invoiceDigest(invoice))}`;
  } catch {
    return fail({ key: 'error.reconciliationMatch.invalidRegisteredInvoiceAmount' });
  }
  return validateRegisteredInvoice({
    version: 1,
    invoiceDigest: digestHex,
    nonce: invoice.nonce,
    chainId: invoice.chainId,
    asset: invoice.token,
    expectedNetMinorUnits: net.toString(),
    createdAt: invoice.quote.timestamp,
    expiresAt: invoice.expiresAt,
    registeredAt,
  });
}


/** Historical annotations cannot establish a current invoice-to-payment association. */
function verifiedLiveObservation(record: ContextRecord): boolean {
  return (
    record.evidenceStatus === 'verified-at-scan' &&
    record.evidenceSource === 'verified-router-scan' &&
    (record.provenance === undefined || record.provenance === 'live-scan')
  );
}


/** Only current router-verified live observations without an annotation take part in automatic matching. */
function eligible(record: ContextRecord): boolean {
  return verifiedLiveObservation(record) && record.invoiceDigest === undefined;
}


/** The payment's block time is not before the invoice's creation, within the matching clock skew. */
function paymentNotBefore(invoice: RegisteredInvoice, record: ContextRecord): boolean {
  return record.blockTimestamp === undefined ||
    BigInt(record.blockTimestamp) * 1000n >= BigInt(invoice.createdAt * 1000 - MATCH_CLOCK_SKEW_MS);
}

function candidate(invoice: RegisteredInvoice, record: ContextRecord): boolean {
  return (
    invoice.chainId === record.chainId &&
    invoice.asset === record.asset &&
    invoice.expectedNetMinorUnits === record.amountMinorUnits &&
    paymentNotBefore(invoice, record)
  );
}

/** Verified block time at or after expiry. A record without a block time is not late here; callers review it separately. */
function lateFor(invoice: RegisteredInvoice, blockTimestamp: string | undefined): boolean {
  return blockTimestamp !== undefined && BigInt(blockTimestamp) >= BigInt(invoice.expiresAt);
}

const NONE: ReadonlySet<string> = new Set();

/**
 * Invalidation that a confirmed replaced block stands behind. A restored copy without a tombstone (`released`) was only
 * marked as a precaution, by a reorg cutoff, and could not be checked either way.
 */
function confirmedInvalid(r: ContextRecord, released: ReadonlySet<string>): boolean {
  return r.evidenceStatus === 'invalidated-after-reorg' && (r.provenance !== 'imported-history' || released.has(r.id));
}

/**
 * A linked record keeps its invoice until it is invalidated after a reorg. Quarantined (unverified) or pending evidence
 * is reversible, and a link restored from a backup is only provisional until a scan verifies the payment: releasing
 * either would let a second payment be linked and double-count the invoice. A precautionary invalidation holds it too.
 * A reservation only withholds matching; it is never payment evidence.
 */
function reservesInvoice(r: ContextRecord, released: ReadonlySet<string> = NONE): boolean {
  return r.invoiceDigest !== undefined && !confirmedInvalid(r, released);
}


/**
 * Proposes a registered invoice for one observation. `exact` needs a unique pairing in both directions within the
 * supplied context and an observation before expiry; every other overlap is `ambiguous` and must be resolved
 * by the seller. Invoices another record still reserves are not offered again.
 */
function proposeInvoiceMatch(
  record: ContextRecord,
  invoices: readonly RegisteredInvoice[],
  context: readonly ContextRecord[],
  released?: ReadonlySet<string>,
): MatchProposal {
  // The seller already chose the invoice. A late payment still needs the explicit decision to count, offered exactly
  // when it would be offered for this payment and that invoice without the link.
  if (record.invoiceDigest !== undefined) {
    const { invoiceDigest, lateAcceptedAt, ...unlinked } = record;
    const own = invoices.filter((i) => i.invoiceDigest === invoiceDigest && lateFor(i, record.blockTimestamp));
    if (lateAcceptedAt !== undefined || own.length === 0) return { kind: 'none' };
    // Other late links to this invoice that also lack the decision are rivals, not holders: as with unlinked late
    // payments, the seller accepts one of them.
    const others = context.filter((other) => other.id !== record.id && !(other.invoiceDigest === invoiceDigest &&
      other.lateAcceptedAt === undefined && verifiedLiveObservation(other) &&
      lateFor(own[0]!, other.blockTimestamp)));
    const again = proposeInvoiceMatch(unlinked, own, others, released);
    return again.kind === 'ambiguous' && (again.reason === 'late-observation' || again.reason === 'restored-link-late')
      ? again : { kind: 'none' };
  }
  if (!eligible(record)) return { kind: 'none' };
  // A direct router call carries a single payment. A conflicting copy of its inclusion cannot be credited again.
  if (context.some((other) => other.id !== record.id && other.chainId === record.chainId &&
      other.sellerKeyId === record.sellerKeyId && other.transactionHash === record.transactionHash &&
      verifiedLiveObservation(other))) return { kind: 'none' };
  const byId = new Map<string, ContextRecord>();
  for (const item of [...context, record]) byId.set(item.id, item);
  const all = [...byId.values()];
  const held = all.filter((r) => reservesInvoice(r, released));
  const claimed = new Set(held.map((r) => r.invoiceDigest));
  const matching = invoices.filter((invoice) => candidate(invoice, record));
  let candidates = matching.filter((invoice) => !claimed.has(invoice.invoiceDigest));
  // With nothing open, name the invoices held only by links restored from a backup, so the seller knows what to scan.
  // They are never matched: only the seller's explicit late decision or manual link can use one.
  const restored = candidates.length === 0;
  if (restored) {
    const heldLive = new Set(held.filter((r) => r.provenance !== 'imported-history').map((r) => r.invoiceDigest));
    candidates = matching.filter((invoice) => !heldLive.has(invoice.invoiceDigest));
    if (candidates.length === 0) return { kind: 'none' };
  }
  if (candidates.length > 1) return { kind: 'ambiguous', candidates, reason: restored ? 'restored-link' : 'multiple-invoices' };
  const invoice = candidates[0]!;
  const competing = all.filter((r) => r.id !== record.id && (
    (eligible(r) || ((r.evidenceStatus === 'pending-at-scan' || r.evidenceStatus === 'unverified-at-scan') &&
      r.provenance !== 'imported-history' && r.invoiceDigest === undefined)) &&
    candidate(invoice, r)
  ));
  // A manual link cannot replace late acceptance, so an invoice paid more than once after expiry needs that decision for
  // the payment the seller picks; accepting one reserves the invoice against the others. A rival that is on time, not
  // final yet or lost its verification could still be the right one, so it keeps every late payment under review. A late
  // claim that a scan could not verify (a smart wallet call) usually stays one and cannot be credited, so it does not.
  const onlyLateRivals = competing.every((r) => lateFor(invoice, r.blockTimestamp) && (eligible(r) ||
    (r.evidenceStatus === 'unverified-at-scan' && r.evidenceSource === 'router-scan-candidate')));
  const rivalled = competing.length > 0 && !(lateFor(invoice, record.blockTimestamp) && onlyLateRivals);
  if (restored) return { kind: 'ambiguous', candidates,
    reason: !rivalled && lateFor(invoice, record.blockTimestamp) ? 'restored-link-late' : 'restored-link' };
  if (rivalled) return { kind: 'ambiguous', candidates, reason: 'multiple-payments' };
  // Wall-clock scan time cannot establish invoice timing. Missing legacy block time stays ambiguous.
  if (record.blockTimestamp === undefined)
    return { kind: 'ambiguous', candidates, reason: 'missing-block-time' };
  if (lateFor(invoice, record.blockTimestamp))
    return { kind: 'ambiguous', candidates, reason: 'late-observation' };
  return { kind: 'exact', invoice };
}


/** Only ciphertext and public seller/chain scope identifiers are persisted. No plaintext document is cached. */
const MAX_VAULT_BYTES = 8_000_000;
const SALT_BYTES = 32;
const IV_BYTES = 12;
const TAG_BITS = 128;

/** Canonical block-hash reads in flight during a reorg check (a rollback to genesis can cover every stored height). */
const CANONICAL_READS_IN_FLIGHT = 8;

const MAX_ARCHIVED_RECEIPTS = 500;

const encoder = new TextEncoder();

const decoder = new TextDecoder('utf-8', { fatal: true });

const empty = (): Document => ({
  version: 3,
  records: [],
  invalidatedFrom: null,
  invalidatedAt: null,
  tombstones: [],
  saturated: false,
  invoices: [],
  receipts: [],
});

const READ_ONLY_MESSAGE: MessageDescriptor = { key: 'error.reconciliationVault.theReconciliationVaultReachedItsInvalidationCapacityAndIsRead' };

const receiptId = (receipt: SignedReceipt): string => receipt.signature;

/**
 * The payment a receipt attests, scoped to its signer within this vault's chain. Receipts from one signer that differ
 * only in issue time, invoice or amount for one transfer would be conflicting authoritative receipts, so new archives
 * and imports keep only the first; scoping by signer prevents an imported foreign-signer receipt from blocking the seller.
 */
const receiptPayment = (receipt: SignedReceipt): string =>
  `${receipt.signerPublicKey}:${receipt.txHash}:${receipt.stealthAddress}:${receipt.asset}`;

/**
 * Backups are authenticated only by the viewing key, so their receipts are untrusted input: each must still carry a
 * valid low-s signature before it can enter the archive (local entries were verified when archived).
 */
function assertImportedReceipts(document: Document): void {
  if (!document.receipts.every((entry) => verifyReceipt(entry.receipt)))
    fail({ key: 'error.reconciliationVault.invalidArchivedReceipt' });
}

function fail(message: MessageDescriptor): never {
  throw new UserFacingError(message);
}

function object(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function exact(value: Record<string, unknown>, keys: string): boolean {
  return Object.keys(value).sort().join('|') === keys.split('|').sort().join('|');
}

function random(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length));
}

function scopeKey(scope: ReconciliationScope): string {
  return `${scope.sellerKeyId}:${scope.chainId}`;
}

function assertScope(scope: ReconciliationScope): void {
  if (!object(scope) || !/^[a-f0-9]{64}$/.test(scope.sellerKeyId) || !Number.isSafeInteger(scope.chainId) || scope.chainId <= 0)
    fail({ key: 'error.reconciliationVault.invalidReconciliationScope' });
}
function assertSignerPublicKey(signerPublicKey: string): string {
  if (typeof signerPublicKey !== 'string' || !/^(02|03)[0-9a-f]{64}$/.test(signerPublicKey))
    fail({ key: 'error.reconciliationVault.invalidReconciliationScope' });
  try {
    parseCompressedPoint(hexToBytes(signerPublicKey));
  } catch {
    fail({ key: 'error.reconciliationVault.invalidReconciliationScope' });
  }
  return signerPublicKey;
}

const NEWER_VERSION: MessageDescriptor = { key: 'error.reconciliationVault.thisReconciliationDataWasMadeByANewerGhostPayAndCannot' };

/** A later version may add, drop or rename fields, so only the format name and an integer version above `known` count. */
function isNewerVersion(value: unknown, known: number): boolean {
  return object(value) && Number.isSafeInteger(value.version) && (value.version as number) > known;
}

function parseEnvelope(text: string, scope: ReconciliationScope): Envelope {
  if (typeof text !== 'string')
    fail({ key: 'error.reconciliationVault.invalidEncryptedReconciliationFormat' });
  if (text.length > MAX_VAULT_BYTES || encoder.encode(text).byteLength > MAX_VAULT_BYTES)
    fail({ key: 'error.reconciliationVault.encryptedReconciliationDataExceedsItsSafetyLimit' });
  let value: unknown;
  try {
    value = parseStrictJson(text);
  } catch {
    return fail({ key: 'error.reconciliationVault.invalidEncryptedReconciliationFormat' });
  }
  // Read the version first: a newer envelope can change its field set, which must not read as a damaged file.
  if (object(value) && value.format === 'ghostpay-reconciliation' && isNewerVersion(value, 1)) fail(NEWER_VERSION);
  if (
    !object(value) ||
    !exact(value, 'format|version|sellerKeyId|chainId|salt|iv|ciphertext') ||
    value.format !== 'ghostpay-reconciliation' ||
    value.version !== 1
  )
    fail({ key: 'error.reconciliationVault.invalidEncryptedReconciliationFormat' });
  if (value.sellerKeyId !== scope.sellerKeyId || value.chainId !== scope.chainId)
    fail({ key: 'error.reconciliationVault.encryptedReconciliationDataBelongsToAnotherSellerOrChainScope' });
  if (
    typeof value.salt !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.salt) ||
    typeof value.iv !== 'string' ||
    !/^[a-f0-9]{24}$/.test(value.iv) ||
    typeof value.ciphertext !== 'string' ||
    value.ciphertext.length < 32 ||
    value.ciphertext.length % 2 !== 0 ||
    !/^[a-f0-9]+$/.test(value.ciphertext)
  )
    fail({ key: 'error.reconciliationVault.invalidEncryptedReconciliationFields' });
  return value as unknown as Envelope;
}

function validateDocument(value: unknown, scope: ReconciliationScope): Document {
  // An authenticated document from a later version is intact but unknown to this build: name that, not a limit.
  if (isNewerVersion(value, 3)) fail(NEWER_VERSION);
  // Version 1 documents (before invoice registration and receipt archiving) and version 2 documents (before the
  // reorg cutoff time) upgrade on the next write.
  const legacy =
    object(value) && value.version === 1 && exact(value, 'version|records|invalidatedFrom|tombstones|saturated');
  const timed = object(value) && value.version === 3;
  if (
    !object(value) ||
    (!legacy &&
      ((value.version !== 2 && value.version !== 3) ||
        !exact(
          value,
          `version|records|invalidatedFrom|tombstones|saturated|invoices|receipts${timed ? '|invalidatedAt' : ''}`,
        ) ||
        !Array.isArray(value.invoices) ||
        value.invoices.length > MAX_REGISTERED_INVOICES ||
        !Array.isArray(value.receipts) ||
        value.receipts.length > MAX_ARCHIVED_RECEIPTS)) ||
    typeof value.saturated !== 'boolean' ||
    !Array.isArray(value.records) ||
    value.records.length > MAX_RECONCILIATION_RECORDS ||
    !Array.isArray(value.tombstones) ||
    value.tombstones.length > MAX_RECONCILIATION_RECORDS
  )
    fail({ key: 'error.reconciliationVault.invalidReconciliationDocumentOrRecordLimit' });
  if (
    value.invalidatedFrom !== null &&
    (typeof value.invalidatedFrom !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(value.invalidatedFrom))
  )
    fail({ key: 'error.reconciliationVault.invalidReconciliationReorgCutoff' });
  const invalidatedAt = timed ? value.invalidatedAt : null;
  if (
    invalidatedAt !== null &&
    (value.invalidatedFrom === null ||
      !Number.isSafeInteger(invalidatedAt) ||
      (invalidatedAt as number) <= 0 ||
      (invalidatedAt as number) > MAX_TIME_MS)
  )
    fail({ key: 'error.reconciliationVault.invalidReconciliationReorgCutoffTime' });
  const records = value.records.map((item: unknown): VaultRecord => {
    if (!object(item) || (item.provenance !== 'live-scan' && item.provenance !== 'imported-history'))
      return fail({ key: 'error.reconciliationVault.invalidReconciliationProvenance' });
    const { provenance, ...rest } = item;
    const record = validateReconciliationRecord(rest);
    if (record.chainId !== scope.chainId || record.sellerKeyId !== scope.sellerKeyId)
      fail({ key: 'error.reconciliationVault.reconciliationRecordHasAnotherScope' });
    return { ...record, provenance };
  });
  if (new Set(records.map((r) => r.id)).size !== records.length) fail({ key: 'error.reconciliationVault.duplicateReconciliationRecords' });
  const tombstones = value.tombstones.map((id: unknown): string =>
    typeof id === 'string' && id.length <= 400 && id.startsWith(`${scopeKey(scope)}:`)
      ? id
      : fail({ key: 'error.reconciliationVault.invalidReconciliationTombstone' }),
  );
  if (new Set(tombstones).size !== tombstones.length) fail({ key: 'error.reconciliationVault.duplicateReconciliationTombstones' });
  const invoices = legacy
    ? []
    : (value.invoices as unknown[]).map((item) => {
        const invoice = validateRegisteredInvoice(item);
        if (invoice.chainId !== scope.chainId) fail({ key: 'error.reconciliationVault.registeredInvoiceHasAnotherScope' });
        return invoice;
      });
  if (new Set(invoices.map((i) => i.invoiceDigest)).size !== invoices.length) fail({ key: 'error.reconciliationVault.duplicateRegisteredInvoice' });
  if (new Set(invoices.map((i) => i.nonce)).size !== invoices.length) fail({ key: 'error.reconciliationVault.duplicateRegisteredInvoiceNonce' });
  const receipts = legacy ? [] : (value.receipts as unknown[]).map((item) => validateArchivedReceipt(item, scope));
  if (new Set(receipts.map((r) => receiptId(r.receipt))).size !== receipts.length) fail({ key: 'error.reconciliationVault.duplicateArchivedReceipt' });
  return {
    version: 3,
    records,
    invalidatedFrom: value.invalidatedFrom,
    invalidatedAt: invalidatedAt as number | null,
    tombstones,
    saturated: value.saturated,
    invoices,
    receipts,
  };
}

/** Authenticated ciphertext already protects stored receipts; signatures are verified when archived. */
function validateArchivedReceipt(value: unknown, scope: ReconciliationScope): ArchivedReceipt {
  if (!object(value) || !exact(value, 'receipt|archivedAt') || !object(value.receipt))
    return fail({ key: 'error.reconciliationVault.invalidArchivedReceipt' });
  const { signature, ...payload } = value.receipt;
  let clean: ReturnType<typeof validateReceiptPayload>;
  try {
    clean = validateReceiptPayload(payload);
  } catch {
    return fail({ key: 'error.reconciliationVault.invalidArchivedReceipt' });
  }
  if (typeof signature !== 'string' || !/^[0-9a-f]{128}$/.test(signature)) return fail({ key: 'error.reconciliationVault.invalidArchivedReceipt' });
  if (clean.chainId !== scope.chainId) fail({ key: 'error.reconciliationVault.archivedReceiptHasAnotherScope' });
  const at = value.archivedAt;
  if (!Number.isSafeInteger(at) || (at as number) <= 0 || (at as number) > MAX_TIME_MS)
    fail({ key: 'error.reconciliationVault.invalidArchivedReceiptTimestamp' });
  return { receipt: { ...clean, signature }, archivedAt: at as number };
}

/**
 * Applies a live verified observation, preserving reorg tombstones and any prior annotation. A tombstoned id (its block
 * was replaced) is refused for good; a precautionary invalidation without a tombstone (an imported observation under a
 * reorg cutoff) is replaced by this fresh verified observation of the same block hash.
 */
function sameTransfer(a: ReconciliationRecord, b: ReconciliationRecord): boolean {
  return a.blockNumber === b.blockNumber && a.asset === b.asset && a.amountMinorUnits === b.amountMinorUnits;
}

function withSaved(document: Document, record: ReconciliationRecord): Document {
  if (document.saturated) throw new UserFacingError(READ_ONLY_MESSAGE);
  if (document.tombstones.includes(record.id)) fail({ key: 'error.reconciliationVault.thisHistoricalObservationWasInvalidatedByAReorg' });
  const prior = document.records.find((r) => r.id === record.id);
  // Saving would drop a restored link and any late decision: neither can be checked without the block time.
  if (prior?.provenance === 'imported-history' && prior.invoiceDigest !== undefined && prior.blockTimestamp !== undefined &&
      record.blockTimestamp === undefined)
    fail({ key: 'error.reconciliationLedger.theLedgerTimestampIsInvalid' });
  if (prior?.provenance === 'live-scan' && prior.evidenceStatus === 'verified-at-scan' && !sameTransfer(prior, record))
    fail({ key: 'error.reconciliationVault.onlyACurrentVerifiedScanObservationCanBeSaved' });
  if (prior?.provenance === 'live-scan' && prior.evidenceStatus === 'unverified-at-scan' &&
      prior.evidenceSource === 'verified-router-scan')
    fail({ key: 'error.reconciliationVault.onlyACurrentVerifiedScanObservationCanBeSaved' });
  if (document.records.some((other) => other.id !== record.id && other.transactionHash === record.transactionHash &&
      verifiedLiveObservation(other)))
    fail({ key: 'error.reconciliationVault.thisPaymentNoLongerHasASingleExactInvoiceMatch' });
  // Keep first-seen time for audit and reorg cutoffs. Imported or invalidated priors take fresh time when revived.
  const keepTime =
    prior !== undefined &&
    prior.evidenceStatus === 'verified-at-scan' &&
    (prior.provenance === undefined || prior.provenance === 'live-scan');
  if (
    keepTime && prior.blockTimestamp !== undefined && record.blockTimestamp !== undefined &&
    prior.blockTimestamp !== record.blockTimestamp
  )
    fail({ key: 'error.reconciliationLedger.theLedgerTimestampIsInvalid' });
  const blockTimestamp = record.blockTimestamp ?? (keepTime ? prior?.blockTimestamp : undefined);
  const { lateAcceptedAt: _discardedDecision, invoiceDigest: chosen, ...observation } = record;
  void _discardedDecision;
  const live: VaultRecord = {
    ...observation,
    ...(keepTime ? { recordedAt: Math.min(prior.recordedAt, record.recordedAt) } : {}),
    ...(blockTimestamp === undefined ? {} : { blockTimestamp }),
    provenance: 'live-scan',
  };
  // Single-record save checks conflicts against the current document (at most one accepted late decision survives;
  // observeInvoicePayments precomputes conflicts across the whole batch).
  const kept = prior?.provenance === 'imported-history'
    ? revalidated(live, prior, lateDecisionConflict(prior, document.records, new Set(document.tombstones)))
    : prior;
  if (kept?.invoiceDigest !== undefined && chosen !== undefined && kept.invoiceDigest !== chosen)
    fail({ key: 'error.reconciliationVault.thisRecordAlreadyHasADifferentInvoiceAnnotation' });
  const invoiceDigest = kept?.invoiceDigest ?? chosen;
  const next: VaultRecord = {
    ...live,
    ...(invoiceDigest === undefined ? {} : { invoiceDigest }),
    ...(kept?.lateAcceptedAt === undefined ? {} : { lateAcceptedAt: kept.lateAcceptedAt }),
  };
  const records =
    prior === undefined ? [...document.records, next] : document.records.map((r) => (r.id === record.id ? next : r));
  return { ...document, records };
}

function cutoffOf(document: Document): Cutoff | undefined {
  return document.invalidatedFrom === null
    ? undefined
    : { from: BigInt(document.invalidatedFrom), at: document.invalidatedAt };
}

/** Whether a cutoff covers an observation its vault did not hold: at or above the block, recorded before it. */
function covers(cutoff: Cutoff | undefined, record: ReconciliationRecord): boolean {
  return (
    cutoff !== undefined &&
    BigInt(record.blockNumber) >= cutoff.from &&
    (cutoff.at === null || record.recordedAt < cutoff.at)
  );
}

/** The lower block and the later time of two cutoffs (a missing time stays missing): conservative for later imports. */
function mergeCutoffs(a: Cutoff | undefined, b: Cutoff | undefined): Cutoff | undefined {
  if (a === undefined || b === undefined) return a ?? b;
  return { from: a.from < b.from ? a.from : b.from, at: a.at === null || b.at === null ? null : Math.max(a.at, b.at) };
}

/**
 * Next valid cutoff time strictly after `maxRecordedAt` (and at least `now`). Returns `null` when the bound cannot
 * be represented within `[1, MAX_TIME_MS]` so `covers()` conservatively invalidates every record at or above `from`.
 */
function overflowCutoffAt(now: number, maxRecordedAt: number | undefined): number | null {
  if (
    maxRecordedAt === undefined ||
    !Number.isSafeInteger(maxRecordedAt) ||
    maxRecordedAt < 0 ||
    maxRecordedAt >= MAX_TIME_MS
  ) {
    return null;
  }
  const candidate = Math.max(now, maxRecordedAt + 1);
  return Number.isSafeInteger(candidate) && candidate > 0 && candidate <= MAX_TIME_MS ? candidate : null;
}

const invalidated = (record: VaultRecord): VaultRecord => ({ ...record, evidenceStatus: 'invalidated-after-reorg' });

/**
 * An already saved payment takes over the invoice link of the same payment in a backup, as it does when the backup is
 * restored first and the payment saved after it. Without the link it would be offered for another invoice. It also
 * takes the late decision that its own matching link lacks. A different local link or an existing decision, different
 * facts, a confirmed invalidation of either copy, or another payment that holds the invoice here (`held`) keep the local
 * record as is. So does a late link without a decision (for the `invoices` given): the payment then stays open for it.
 */
function withImportedLink(
  local: VaultRecord, imported: VaultRecord, held: boolean, invoices: readonly RegisteredInvoice[],
  released: ReadonlySet<string> = NONE,
): VaultRecord {
  const { invoiceDigest, lateAcceptedAt } = imported;
  const blockTimestamp = local.blockTimestamp ?? imported.blockTimestamp;
  const adds = local.invoiceDigest === undefined ||
    (local.invoiceDigest === invoiceDigest && local.lateAcceptedAt === undefined && lateAcceptedAt !== undefined);
  if (invoiceDigest === undefined || !adds || held || !sameTransfer(local, imported) ||
      (imported.blockTimestamp !== undefined && imported.blockTimestamp !== blockTimestamp) ||
      confirmedInvalid(local, released) || confirmedInvalid(imported, released) ||
      (lateAcceptedAt !== undefined && local.evidenceSource !== 'verified-router-scan') ||
      (lateAcceptedAt === undefined && invoices.some((i) => i.invoiceDigest === invoiceDigest && lateFor(i, blockTimestamp))))
    return local;
  return {
    ...local, invoiceDigest,
    ...(blockTimestamp === undefined ? {} : { blockTimestamp }),
    ...(lateAcceptedAt === undefined ? {} : { lateAcceptedAt }),
  };
}

function lateDecisionConflict(
  restored: VaultRecord,
  records: Iterable<VaultRecord>,
  released: ReadonlySet<string>,
): boolean {
  if (restored.lateAcceptedAt === undefined || restored.invoiceDigest === undefined) return false;
  if (!reservesInvoice(restored, released)) return false;
  for (const other of records) {
    if (other.id !== restored.id && other.invoiceDigest === restored.invoiceDigest &&
        other.lateAcceptedAt !== undefined && reservesInvoice(other, released)) {
      return true;
    }
  }
  return false;
}

/**
 * A live observation takes over the link of the restored copy of the same inclusion only as far as its own facts support
 * it (see `withImportedLink`). The copy's status is backup data and tombstoned ids never get here, so a precautionary
 * invalidation does not drop the link. Without a live block time the copy's time and late decision cannot be checked.
 * The copy's own link survives a payment that proves late: it is the seller's annotation, counts nothing until
 * accepted, and `proposeInvoiceMatch` offers that decision. When another reserving payment already holds an accepted
 * late decision for the same invoice (`heldLateDecision`), the annotation survives without promoting `lateAcceptedAt`.
 */
function revalidated(live: VaultRecord, restored: VaultRecord, heldLateDecision = false): VaultRecord {
  if (live.blockTimestamp === undefined && restored.blockTimestamp !== undefined) return live;
  const candidate = heldLateDecision && restored.lateAcceptedAt !== undefined
    ? (({ lateAcceptedAt: _dropped, ...rest }) => { void _dropped; return { ...rest, evidenceStatus: live.evidenceStatus }; })(restored)
    : { ...restored, evidenceStatus: live.evidenceStatus };
  return withImportedLink(live, candidate, false, []);
}

/**
 * The document an import activates; previews count from the same merge. Tombstones always apply. A cutoff covers only
 * observations its own vault did not hold when it was set: the local cutoff applies to imported records, the imported
 * cutoff to local imported history (to every record once tombstones are saturated). Records already invalid stay so.
 */
function mergeImportResult(document: Document, imported: Document, now: number): { readonly merged: Document; readonly withheldLateDecisionCount: number } {
  const tombstones = [...new Set([...document.tombstones, ...imported.tombstones])];
  const overflowed = tombstones.length > MAX_RECONCILIATION_RECORDS;
  const saturated = document.saturated || imported.saturated || overflowed;
  const local = cutoffOf(document);
  const remote = cutoffOf(imported);
  const records = document.records.map((r): VaultRecord =>
    tombstones.includes(r.id) || ((saturated || r.provenance === 'imported-history') && covers(remote, r))
      ? invalidated(r)
      : r,
  );
  // Registrations and archived receipts merge by identity; a nonce reused by another digest keeps the local one, and so
  // does a payment that already has a local receipt. Receipts within one backup are not compared with each other, so a
  // vault written before one-receipt-per-payment restores whole into a fresh profile.
  const invoices = [...document.invoices];
  for (const invoice of imported.invoices)
    if (!invoices.some((i) => i.invoiceDigest === invoice.invoiceDigest || i.nonce === invoice.nonce))
      invoices.push(invoice);
  // Several payments of one backup can share an invoice (paid in parts), so only a payment that this vault linked and the
  // backup did not actively link to the same invoice holds it against them.
  const released = new Set(tombstones);
  const linkedThere = new Set(
    imported.records.filter((r) => reservesInvoice(r, released)).map((r) => `${r.id} ${r.invoiceDigest}`),
  );
  const heldHere = new Set(records.filter((r) => reservesInvoice(r, released) && !linkedThere.has(`${r.id} ${r.invoiceDigest}`))
    .map((r) => r.invoiceDigest));
  // A backup never adds a late decision to a payment beside one this vault already holds for that invoice,
  // nor when the backup itself carries accepted late decisions for more than one reserving payment of that invoice.
  const decidedHere = new Set(records.filter((r) => r.lateAcceptedAt !== undefined && reservesInvoice(r, released))
    .map((r) => r.invoiceDigest));
  const decidedThere = new Map<string, number>();
  for (const r of imported.records) {
    if (r.lateAcceptedAt !== undefined && r.invoiceDigest !== undefined && reservesInvoice(r, released)) {
      decidedThere.set(r.invoiceDigest, (decidedThere.get(r.invoiceDigest) ?? 0) + 1);
    }
  }
  let withheldLateDecisionCount = 0;
  const known = new Map(records.map((r, index) => [r.id, index]));
  for (const record of imported.records) {
    const index = known.get(record.id);
    const lateConflict = record.lateAcceptedAt !== undefined &&
      record.invoiceDigest !== undefined &&
      (decidedHere.has(record.invoiceDigest) || (decidedThere.get(record.invoiceDigest) ?? 0) > 1);
    if (index !== undefined) {
      const held = heldHere.has(record.invoiceDigest) || lateConflict;
      if (!saturated) {
        const before = records[index]!;
        const after = withImportedLink(before, record, held, invoices, released);
        if (lateConflict && before.lateAcceptedAt === undefined && after.lateAcceptedAt === undefined &&
            withImportedLink(before, record, heldHere.has(record.invoiceDigest), invoices, released).lateAcceptedAt !== undefined) {
          withheldLateDecisionCount += 1;
        }
        records[index] = after;
      }
      continue;
    }
    const willInvalidate = record.evidenceStatus === 'invalidated-after-reorg' ||
      tombstones.includes(record.id) ||
      covers(local, record) ||
      (saturated && covers(remote, record));
    const stripLate = lateConflict && reservesInvoice(record, released);
    const next: VaultRecord = stripLate
      ? (({ lateAcceptedAt: _dropped, ...rest }) => { void _dropped; return { ...rest, provenance: 'imported-history' }; })(record)
      : { ...record, provenance: 'imported-history' };
    const candidate = willInvalidate ? invalidated(next) : next;
    if (stripLate && !confirmedInvalid(candidate, released)) withheldLateDecisionCount += 1;
    records.push(candidate);
  }
  const receipts = [...document.receipts];
  const localPayments = new Set(document.receipts.map((r) => receiptPayment(r.receipt)));
  for (const entry of imported.receipts)
    if (!localPayments.has(receiptPayment(entry.receipt)) && !receipts.some((r) => receiptId(r.receipt) === receiptId(entry.receipt)))
      receipts.push(entry);
  let cutoff = mergeCutoffs(local, remote);
  if (overflowed) {
    const byId = new Map<string, VaultRecord[]>();
    for (const r of [...document.records, ...imported.records]) {
      const list = byId.get(r.id);
      if (list === undefined) byId.set(r.id, [r]);
      else list.push(r);
    }
    let minBlock: bigint | undefined;
    let at: number | null | undefined;
    for (const id of tombstones.slice(MAX_RECONCILIATION_RECORDS)) {
      const entries = byId.get(id);
      if (entries === undefined) {
        minBlock = 0n;
        at = null;
        break;
      }
      for (const rec of entries) {
        if (covers(local, rec) || covers(remote, rec)) continue;
        const b = BigInt(rec.blockNumber);
        if (minBlock === undefined || b < minBlock) minBlock = b;
        if (at !== null) {
          at = overflowCutoffAt(at ?? now, rec.recordedAt);
        }
      }
    }
    if (minBlock !== undefined) cutoff = mergeCutoffs(cutoff, { from: minBlock, at: at ?? null });
  }
  return {
    merged: {
      version: 3,
      records,
      tombstones: tombstones.slice(0, MAX_RECONCILIATION_RECORDS),
      invalidatedFrom: cutoff?.from.toString() ?? null,
      invalidatedAt: cutoff?.at ?? null,
      saturated,
      invoices,
      receipts,
    },
    withheldLateDecisionCount,
  };
}

function mergeImport(document: Document, imported: Document, now: number): Document {
  return mergeImportResult(document, imported, now).merged;
}

const exceedsArchiveLimit = (merged: Document): boolean =>
  merged.invoices.length > MAX_REGISTERED_INVOICES || merged.receipts.length > MAX_ARCHIVED_RECEIPTS;

function ledgerRecords(document: Document): ReconciliationRecord[] {
  return document.records.map(({ provenance, ...record }) => { void provenance; return record; });
}

function envelopeHeader(scope: ReconciliationScope, salt: string, iv: string): Omit<Envelope, 'ciphertext'> {
  return { format: 'ghostpay-reconciliation', version: 1, ...scope, salt, iv };
}

function envelopeText(header: Omit<Envelope, 'ciphertext'>, ciphertext: string): string {
  return JSON.stringify({ ...header, ciphertext });
}

/** Preserve activation's count errors before measuring the already validated merged records. */
function previewArchiveLimits(merged: Document, scope: ReconciliationScope): Pick<ReconciliationImportPreview, 'overArchiveLimit' | 'archiveByteError'> {
  if (exceedsArchiveLimit(merged)) return { overArchiveLimit: true };
  if (merged.records.length > MAX_RECONCILIATION_RECORDS) return {};
  if (serialize({ version: 1, records: ledgerRecords(merged) }) === undefined)
    return { overArchiveLimit: true, archiveByteError: 'error.reconciliationLedger.theLocalReconciliationLedgerReachedItsStorageLimit' };
  // The header and hexadecimal ciphertext are ASCII. AES-GCM appends one tag and has no padding.
  const header = envelopeHeader(scope, '0'.repeat(SALT_BYTES * 2), '0'.repeat(IV_BYTES * 2));
  const wireBytes = envelopeText(header, '').length + 2 * (utf8Length(JSON.stringify(merged)) + TAG_BITS / 8);
  if (wireBytes > MAX_VAULT_BYTES)
    return { overArchiveLimit: true, archiveByteError: 'error.reconciliationVault.encryptedReconciliationDataExceedsItsSafetyLimit' };
  return {};
}

const invalidCount = (document: Document): number =>
  document.records.filter((r) => r.evidenceStatus === 'invalidated-after-reorg').length;


class ReconciliationVault {
  private base: CryptoKey | undefined;
  private revision = 0;
  private readonly scope: ReconciliationScope;
  private readonly signerPublicKey: string | undefined;
  private readonly previews = new WeakMap<
    ReconciliationImportPreview,
    { readonly text: string; readonly revision: number }
  >();
  public constructor(
    private readonly store: ReconciliationVaultStore,
    scope: ReconciliationScope,
    private readonly sessionGuard: () => void,
    private readonly now: () => number = () => Date.now(),
    signerPublicKey?: string,
  ) {
    if (!object(scope)) fail({ key: 'error.reconciliationVault.invalidReconciliationScope' });
    const frozenScope = Object.freeze({ ...scope });
    assertScope(frozenScope);
    this.scope = frozenScope;
    this.signerPublicKey = signerPublicKey === undefined ? undefined : assertSignerPublicKey(signerPublicKey);
  }
  private guard(revision = this.revision): void {
    this.sessionGuard();
    if (this.base === undefined) fail({ key: 'error.reconciliationVault.theReconciliationVaultIsLocked' });
    if (revision !== this.revision) fail({ key: 'error.reconciliationVault.reconciliationVaultActionBecameStale' });
  }
  public async unlock(key: Uint8Array): Promise<void> {
    const revision = ++this.revision;
    this.base = undefined;
    if (!(key instanceof Uint8Array)) fail({ key: 'error.reconciliationVault.invalidReconciliationViewingKey' });
    const material = Uint8Array.from(key);
    try {
      this.sessionGuard();
      if (key.byteLength !== 32) fail({ key: 'error.reconciliationVault.invalidReconciliationViewingKey' });
      const base = await crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveKey']);
      this.sessionGuard();
      if (revision !== this.revision) fail({ key: 'error.reconciliationVault.reconciliationVaultActionBecameStale' });
      this.base = base;
    } finally {
      if (key instanceof Uint8Array) key.fill(0);
      material.fill(0);
    }
  }
  public lock(): void {
    this.base = undefined;
    this.revision++;
  }
  private async aes(salt: string): Promise<CryptoKey> {
    this.guard();
    const base = this.base!;
    const revision = this.revision;
    const key = await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: hexToBytes(salt),
        info: encoder.encode(`GhostPay/reconciliation/v1/aes-gcm|${scopeKey(this.scope)}`),
      },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    this.guard();
    if (revision !== this.revision) fail({ key: 'error.reconciliationVault.reconciliationVaultActionBecameStale' });
    return key;
  }
  private aad(envelope: Omit<Envelope, 'ciphertext'>): Uint8Array<ArrayBuffer> {
    return encoder.encode(JSON.stringify(envelope));
  }
  private async decrypt(text: string): Promise<Document> {
    const revision = this.revision;
    this.guard(revision);
    const envelope = parseEnvelope(text, this.scope);
    const key = await this.aes(envelope.salt);
    const { ciphertext, ...header } = envelope;
    let plaintext: Uint8Array<ArrayBuffer> | undefined;
    try {
      plaintext = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: hexToBytes(envelope.iv), additionalData: this.aad(header), tagLength: TAG_BITS },
          key,
          hexToBytes(ciphertext),
        ),
      );
      this.guard(revision);
      if (plaintext.byteLength > MAX_VAULT_BYTES / 2)
        fail({ key: 'error.reconciliationVault.reconciliationPlaintextExceedsItsSafetyLimit' });
      return validateDocument(parseStrictJson(decoder.decode(plaintext)), this.scope);
    } catch (error) {
      this.guard(revision);
      const translation = error instanceof UserFacingError
        ? (error as unknown as { translation?: { key?: unknown } }).translation
        : undefined;
      const errorKey =
        error instanceof PortableVaultError
          ? error.code
          : typeof translation?.key === 'string'
            ? translation.key
            : undefined;
      if (
        errorKey !== undefined &&
        (errorKey.startsWith('error.reconciliationVault.') || errorKey.startsWith('error.reconciliationMatch.'))
      )
        throw error;
      throw new UserFacingError({ key: 'error.reconciliationVault.couldNotDecryptOrValidateTheReconciliationData' });
    } finally {
      plaintext?.fill(0);
    }
  }
  private async encrypt(document: Document): Promise<string> {
    const revision = this.revision;
    this.guard(revision);
    validateDocument(document, this.scope);
    // Also apply the legacy record byte bound before allocation/encryption.
    exportReconciliationLedger(ledgerRecords(document));
    const header = envelopeHeader(this.scope, bytesToHex(random(SALT_BYTES)), bytesToHex(random(IV_BYTES)));
    const key = await this.aes(header.salt);
    const plaintext = encoder.encode(JSON.stringify(document));
    try {
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: hexToBytes(header.iv), additionalData: this.aad(header), tagLength: TAG_BITS },
        key,
        plaintext,
      );
      this.guard(revision);
      const result = envelopeText(header, bytesToHex(new Uint8Array(ciphertext)));
      if (result.length > MAX_VAULT_BYTES) fail({ key: 'error.reconciliationVault.encryptedReconciliationDataExceedsItsSafetyLimit' });
      return result;
    } finally {
      plaintext.fill(0);
    }
  }
  private async snapshot(): Promise<{ text: string | null; document: Document }> {
    const revision = this.revision;
    this.guard(revision);
    const text = await this.store.read(scopeKey(this.scope));
    this.guard(revision);
    return { text, document: text === null ? empty() : await this.decrypt(text) };
  }
  private async change(update: (document: Document) => Document | Promise<Document>, actionGuard: () => void = () => undefined, skipUnchanged = false): Promise<void> {
    if (typeof actionGuard !== 'function') fail({ key: 'error.reconciliationVault.reconciliationVaultActionBecameStale' });
    const revision = this.revision;
    const guard = (): void => {
      this.guard(revision);
      actionGuard();
    };
    guard();
    // Bounded optimistic retries. Never replace a concurrent writer's ciphertext blindly.
    for (let attempt = 0; attempt < 4; attempt++) {
      const { text, document } = await this.snapshot();
      guard();
      const updated = await update(document);
      guard();
      if (skipUnchanged && updated === document) return;
      const next = await this.encrypt(updated);
      guard();
      if (await this.store.compareAndSwap(scopeKey(this.scope), text, next, guard)) {
        guard();
        announce();
        return;
      }
      guard();
    }
    fail({ key: 'error.reconciliationVault.reconciliationDataChangedInAnotherTabReloadAndTryAgain' });
  }
  public async read(): Promise<readonly VaultRecord[]> {
    const revision = this.revision;
    const snapshot = await this.snapshot();
    this.guard(revision);
    return snapshot.document.records;
  }
  /** Atomic decrypted view for rendering status and observations from the same guarded snapshot. */
  public async readState(): Promise<ReconciliationState> {
    const revision = this.revision;
    const snapshot = await this.snapshot();
    this.guard(revision);
    const { records, saturated, invoices, receipts, tombstones } = snapshot.document;
    return { records, readOnly: saturated, invoices, receipts, ...(tombstones.length === 0 ? {} : { tombstones }) };
  }
  public async save(value: ReconciliationRecord, actionGuard?: () => void): Promise<void> {
    const record = { ...validateReconciliationRecord(value) };
    if (record.sellerKeyId !== this.scope.sellerKeyId || record.chainId !== this.scope.chainId)
      fail({ key: 'error.reconciliationVault.reconciliationRecordHasAnotherScope' });
    if (record.evidenceStatus !== 'verified-at-scan')
      fail({ key: 'error.reconciliationVault.onlyACurrentVerifiedScanObservationCanBeSaved' });
    await this.change((document) => {
      // Judge lateness with the block time that will be stored: a re-save that omits it keeps the stored time.
      const prior = document.records.find((r) => r.id === record.id);
      const keepsTime = prior !== undefined && prior.evidenceStatus === 'verified-at-scan' &&
        (prior.provenance === undefined || prior.provenance === 'live-scan');
      const blockTimestamp = record.blockTimestamp ?? (keepsTime ? prior.blockTimestamp : undefined);
      if (record.invoiceDigest !== undefined && blockTimestamp !== undefined) {
        // A manual link names one invoice. When the payment does not predate it, only that invoice's expiry decides
        // lateness, so an older expired invoice with the same amount cannot block the link that resolves an ambiguous
        // match. A payment that predates the named invoice (a reissue created after a late payment) is judged like an
        // unregistered digest: it cannot bypass late acceptance for any compatible invoice that is still open.
        const timed = { ...record, blockTimestamp };
        const target = document.invoices.find((invoice) => invoice.invoiceDigest === record.invoiceDigest);
        const released = new Set(document.tombstones);
        const claimed = new Set(document.records.filter((r) => r.id !== record.id && reservesInvoice(r, released))
          .map((r) => r.invoiceDigest));
        const refused = target !== undefined && (lateFor(target, blockTimestamp) || paymentNotBefore(target, timed))
          ? lateFor(target, blockTimestamp)
          : document.invoices.some((invoice) => !claimed.has(invoice.invoiceDigest) && candidate(invoice, timed) && lateFor(invoice, blockTimestamp));
        if (refused) fail({ key: 'error.reconciliationVault.thisPaymentNoLongerHasASingleExactInvoiceMatch' });
      }
      return withSaved(document, record);
    }, actionGuard);
  }
  /** Persist only scan observations relevant to a registered invoice or an already saved inclusion. */
  public async observeInvoicePayments(
    values: readonly ReconciliationRecord[], actionGuard?: () => void, page?: ScannedPaymentPage,
  ): Promise<void> {
    if (!isArrayValue(values) || values.length > MAX_PAGE_OBSERVATIONS)
      fail({ key: 'error.reconciliationVault.currentReconciliationObservationsExceedTheirSafetyLimit' });
    if (
      page !== undefined &&
      (!object(page) ||
        typeof page.from !== 'bigint' ||
        typeof page.through !== 'bigint' ||
        page.from < 0n ||
        page.through < page.from - 1n ||
        page.through > 9_999_999_999_999_999n ||
        (page.finalizedThrough !== undefined && typeof page.finalizedThrough !== 'bigint') ||
        typeof page.canonicalHash !== 'function')
    )
      fail({ key: 'error.reconciliationVault.invalidReorgBlock' });
    if (actionGuard !== undefined && typeof actionGuard !== 'function')
      fail({ key: 'error.reconciliationVault.reconciliationVaultActionBecameStale' });
    const outerRevision = this.revision;
    const fencedGuard = (): void => {
      this.guard(outerRevision);
      actionGuard?.();
    };
    fencedGuard();
    const observations = new Map<string, ReconciliationRecord>();
    const disputed = new Set<string>();
    for (const value of values) {
      const record = { ...validateReconciliationRecord(value) };
      if (record.sellerKeyId !== this.scope.sellerKeyId || record.chainId !== this.scope.chainId ||
          record.invoiceDigest !== undefined || record.lateAcceptedAt !== undefined ||
          record.evidenceStatus === 'invalidated-after-reorg')
        fail({ key: 'error.reconciliationVault.reconciliationRecordHasAnotherScope' });
      const first = observations.get(record.id);
      if (first === undefined) observations.set(record.id, record);
      else if (!sameTransfer(first, record) || first.blockTimestamp !== record.blockTimestamp ||
          first.evidenceStatus !== record.evidenceStatus || first.evidenceSource !== record.evidenceSource)
        disputed.add(record.id);
    }
    if (disputed.size > 0) {
      // A contradictory page cannot advance the checkpoint or restore credit by delivery order.
      await this.change((document) => {
        let changed = false;
        const records = document.records.map((record): VaultRecord => {
          if (!disputed.has(record.id) || record.provenance !== 'live-scan' ||
              record.evidenceStatus === 'invalidated-after-reorg' || record.evidenceStatus === 'unverified-at-scan') return record;
          changed = true;
          return { ...record, evidenceStatus: 'unverified-at-scan' };
        });
        return changed ? { ...document, records } : document;
      }, fencedGuard, true);
      fail({ key: 'error.reconciliationVault.onlyACurrentVerifiedScanObservationCanBeSaved' });
    }
    const missing = new Map<string, VaultRecord>();
    const checkedHashes = new Map<string, string | undefined>();
    if (page !== undefined) {
      const { document } = await this.snapshot();
      fencedGuard();
      const released = new Set(document.tombstones);
      for (const record of document.records) {
        const block = BigInt(record.blockNumber);
        // Every live observation that is not invalidated, and every restored link that still holds its invoice. A saturated
        // vault cannot keep another tombstone, so it would rewrite an invalidated restored copy on every scan.
        const open = record.provenance === 'live-scan'
          ? record.evidenceStatus !== 'invalidated-after-reorg'
          : reservesInvoice(record, released) && !(document.saturated && record.evidenceStatus === 'invalidated-after-reorg');
        if (block >= page.from && block <= page.through && open && !observations.has(record.id)) {
          missing.set(record.id, record);
        }
      }
      const queue = [...new Set([...missing.values()].map((record) => record.blockNumber))];
      const check = async (): Promise<void> => {
        for (let height = queue.shift(); height !== undefined; height = queue.shift()) {
          fencedGuard();
          let hash: string | undefined;
          try {
            const canonical = await page.canonicalHash(BigInt(height));
            fencedGuard();
            if (typeof canonical === 'string' && /^0x[0-9a-fA-F]{64}$/.test(canonical)) hash = canonical.toLowerCase();
          } catch { /* A missing or disputed block leaves the old evidence unresolved. */ }
          checkedHashes.set(height, hash);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CANONICAL_READS_IN_FLIGHT, queue.length) }, check));
    }
    let retryHeight: bigint | undefined;
    await this.change((document) => {
      retryHeight = undefined; // A concurrent write may have resolved the observation before this attempt.
      if (document.invoices.length === 0 && document.records.length === 0) return document;
      const records = new Map(document.records.map((record) => [record.id, record]));
      const tombstones = new Set(document.tombstones);
      let changed = false;
      for (const record of document.records) {
        const checked = missing.get(record.id);
        if (checked === undefined || checked.blockNumber !== record.blockNumber ||
            checked.provenance !== record.provenance || checked.recordedAt !== record.recordedAt ||
            checked.evidenceStatus !== record.evidenceStatus || checked.lateAcceptedAt !== record.lateAcceptedAt) continue;
        const hash = checkedHashes.get(record.blockNumber);
        // A normal scan cannot report a wrong-view-tag payment, so its absence says nothing while the block is
        // confirmed unchanged. A replaced or unconfirmed block, and the depth check below, still apply.
        if (page?.deep === false && !record.viewTagMatched && record.evidenceStatus === 'verified-at-scan' &&
            hash === record.blockHash) continue;
        const replaced = hash !== undefined && hash !== record.blockHash;
        // A restored link was never verified here, so only a replaced block releases it; absence proves nothing. A block
        // that could not be read is asked for again, or the checkpoint could pass over its replacement.
        if (!replaced && record.provenance === 'imported-history') {
          const height = BigInt(record.blockNumber);
          if (hash === undefined && (retryHeight === undefined || height < retryHeight)) retryHeight = height;
          continue;
        }
        // A saved payment that no invoice claims is never replayed (see `replayable`), so only a replaced block changes it.
        if (!replaced && record.invoiceDigest === undefined && !document.invoices.some((invoice) => candidate(invoice, record))) continue;
        const evidenceStatus = replaced ? 'invalidated-after-reorg' : 'unverified-at-scan';
        if (replaced && !tombstones.has(record.id)) {
          tombstones.add(record.id);
          changed = true;
        }
        if (record.evidenceStatus !== evidenceStatus) {
          records.set(record.id, { ...record, evidenceStatus });
          changed = true;
        }
      }
      const byTransaction = new Map<string, Set<string>>();
      const index = (record: ReconciliationRecord): void => {
        const ids = byTransaction.get(record.transactionHash) ?? new Set<string>();
        ids.add(record.id);
        byTransaction.set(record.transactionHash, ids);
      };
      for (const record of records.values()) {
        if (record.provenance === 'live-scan' && record.evidenceStatus !== 'invalidated-after-reorg') index(record);
      }
      const isRelated = (rec: ReconciliationRecord): boolean =>
        document.invoices.some((invoice) => candidate(invoice, rec) &&
          (rec.evidenceStatus !== 'verified-at-scan' || rec.blockTimestamp === undefined ||
           BigInt(rec.blockTimestamp) >= BigInt(invoice.expiresAt)));
      const obsByTx = new Map<string, ReconciliationRecord[]>();
      const txActive = new Set<string>();
      // Invalidated is final here, except for a restored link without a tombstone (marked only as a precaution).
      const dead = (id: string): boolean => {
        const prior = records.get(id);
        return tombstones.has(id) || (prior?.evidenceStatus === 'invalidated-after-reorg' &&
          !reservesInvoice(prior, tombstones));
      };
      for (const rec of observations.values()) {
        if (dead(rec.id)) continue;
        const list = obsByTx.get(rec.transactionHash) ?? [];
        list.push(rec);
        obsByTx.set(rec.transactionHash, list);
        if (records.has(rec.id) || byTransaction.has(rec.transactionHash) || isRelated(rec)) {
          txActive.add(rec.transactionHash);
        }
      }
      const lateCounts = new Map<string, number>();
      for (const existing of records.values()) {
        if (existing.lateAcceptedAt !== undefined && existing.invoiceDigest !== undefined && reservesInvoice(existing, tombstones)) {
          lateCounts.set(existing.invoiceDigest, (lateCounts.get(existing.invoiceDigest) ?? 0) + 1);
        }
      }
      const priorLateConflicts = new Set<string>();
      for (const [digest, count] of lateCounts) if (count > 1) priorLateConflicts.add(digest);
      for (const record of observations.values()) {
        const prior = records.get(record.id);
        const related = isRelated(record);
        const conflicting = [...(byTransaction.get(record.transactionHash) ?? [])]
          .filter((id) => id !== record.id).map((id) => records.get(id)!);
        const multiActiveObs = txActive.has(record.transactionHash) &&
          (obsByTx.get(record.transactionHash)?.some((other) => other.id !== record.id) ?? false);
        if (dead(record.id) || (prior === undefined && !related && conflicting.length === 0 && !multiActiveObs)) continue;
        // A restored copy is untrusted history: a write takes the live facts and never converts the copy's own.
        const restored = prior?.provenance === 'imported-history' ? prior : undefined;
        const live: VaultRecord = { ...record, provenance: 'live-scan' };
        const heldLate = restored?.invoiceDigest !== undefined && priorLateConflicts.has(restored.invoiceDigest);
        const fresh = restored === undefined ? live : revalidated(live, restored, heldLate);
        // A restored link changes only on verified evidence that carries at least its block time.
        const waits = restored?.invoiceDigest !== undefined && (record.evidenceStatus !== 'verified-at-scan' ||
          (record.blockTimestamp === undefined && restored.blockTimestamp !== undefined));
        if (conflicting.length > 0 || multiActiveObs) {
          for (const other of conflicting) {
            if (other.evidenceStatus === 'unverified-at-scan') continue;
            records.set(other.id, { ...other, evidenceStatus: 'unverified-at-scan' });
            changed = true;
          }
          // An unproven sibling that fits no registered invoice can never be credited. Storing it would let one contract
          // call with many tiny payments fill the ledger; the invoice-priced one still disputes the transaction.
          if (prior === undefined && record.evidenceSource === 'router-scan-candidate' &&
              !document.invoices.some((invoice) => candidate(invoice, record))) continue;
          const untouched = restored !== undefined ? waits || document.saturated
            : (document.saturated && prior === undefined) || prior?.evidenceStatus === 'unverified-at-scan';
          if (!untouched) {
            records.set(record.id, { ...(restored === undefined ? prior ?? live : fresh), evidenceStatus: 'unverified-at-scan' });
            index(record);
            changed = true;
          }
          continue;
        }
        if (prior !== undefined && prior.provenance === 'live-scan') {
          const sameFacts = sameTransfer(prior, record) &&
            (prior.blockTimestamp === undefined || prior.blockTimestamp === record.blockTimestamp);
          if (!sameFacts || (prior.evidenceSource === 'verified-router-scan' && record.evidenceStatus !== 'verified-at-scan')) {
            if (prior.evidenceStatus !== 'unverified-at-scan')
              records.set(prior.id, { ...prior, evidenceStatus: 'unverified-at-scan' });
            changed ||= prior.evidenceStatus !== 'unverified-at-scan';
            continue;
          }
          if (prior.evidenceStatus === record.evidenceStatus && prior.blockTimestamp === record.blockTimestamp)
            continue;
        }
        // Read-only vaults can lose credit, but cannot acquire or revive a payment.
        if (document.saturated || waits) continue;
        records.set(record.id, prior?.provenance !== 'live-scan' ? fresh : {
          ...live,
          recordedAt: prior.recordedAt,
          ...(prior.invoiceDigest === undefined ? {} : { invoiceDigest: prior.invoiceDigest }),
          ...(prior.lateAcceptedAt === undefined ? {} : { lateAcceptedAt: prior.lateAcceptedAt }),
        });
        index(record);
        changed = true;
      }
      // Check the final CAS snapshot. A missing log and a present but unverifiable transfer both need a replay.
      if (page !== undefined) {
        // An unverified record is replayed while it can still be credited: a linked payment, or an unlinked candidate
        // that lost verified evidence, such as a late payment awaiting the seller's decision (LATE-L1). A candidate
        // that was never verified is not: an indirect router call stays `claimed` and would pin every later checkpoint.
        const replayable = (record: VaultRecord): boolean => record.invoiceDigest !== undefined ||
          (record.evidenceSource === 'verified-router-scan' && document.invoices.some((invoice) => candidate(invoice, record)));
        for (const record of records.values()) {
          if (record.provenance !== 'live-scan' || record.evidenceStatus === 'invalidated-after-reorg') continue;
          const height = BigInt(record.blockNumber);
          const lacksDepth = page.finalizedThrough !== undefined && height > page.finalizedThrough;
          if (lacksDepth && (record.invoiceDigest !== undefined || document.invoices.some((invoice) => candidate(invoice, record)))) {
            // A lower tip can remove confirmations even behind a still-canonical checkpoint.
            if (record.evidenceStatus === 'verified-at-scan') {
              records.set(record.id, { ...record, evidenceStatus: 'unverified-at-scan' });
              changed = true;
            }
          } else if (record.evidenceStatus !== 'unverified-at-scan' || (height < page.from && !page.resumed) ||
              height > page.through || !replayable(record)) continue;
          if (retryHeight === undefined || height < retryHeight) retryHeight = height;
        }
      }
      if (!changed) return document;
      const allTombstones = [...tombstones];
      const overflowed = allTombstones.length > MAX_RECONCILIATION_RECORDS;
      let cutoff = cutoffOf(document);
      if (overflowed) {
        let minBlock: bigint | undefined;
        let maxRecordedAt: number | undefined;
        for (const id of allTombstones.slice(MAX_RECONCILIATION_RECORDS)) {
          const rec = records.get(id);
          if (rec === undefined) {
            minBlock = 0n;
            maxRecordedAt = undefined;
            break;
          }
          const b = BigInt(rec.blockNumber);
          if (minBlock === undefined || b < minBlock) minBlock = b;
          if (maxRecordedAt === undefined || rec.recordedAt > maxRecordedAt) maxRecordedAt = rec.recordedAt;
        }
        const overflowAt = overflowCutoffAt(this.now(), maxRecordedAt);
        cutoff = mergeCutoffs(cutoff, { from: minBlock ?? 0n, at: overflowAt });
      }
      return {
        ...document,
        records: [...records.values()],
        tombstones: allTombstones.slice(0, MAX_RECONCILIATION_RECORDS),
        invalidatedFrom: cutoff?.from.toString() ?? null,
        invalidatedAt: cutoff?.at ?? null,
        saturated: document.saturated || overflowed,
      };
    }, fencedGuard, true);
    if (retryHeight !== undefined) page?.retryFrom?.(retryHeight);
  }
  /** An unconfirmed rollback withholds current verification without creating permanent tombstones. */
  public async quarantineInvoicePayments(from: bigint, actionGuard?: () => void): Promise<void> {
    if (typeof from !== 'bigint' || from < 0n || from > 9_999_999_999_999_999n)
      fail({ key: 'error.reconciliationVault.invalidReorgBlock' });
    await this.change((document) => {
      const affected = (record: VaultRecord): boolean => record.provenance === 'live-scan' &&
        (record.evidenceStatus === 'verified-at-scan' || record.evidenceStatus === 'pending-at-scan') &&
        BigInt(record.blockNumber) >= from &&
        (record.invoiceDigest !== undefined || document.invoices.some((invoice) => candidate(invoice, record)));
      if (!document.records.some(affected)) return document;
      return { ...document, records: document.records.map((record) =>
        affected(record) ? { ...record, evidenceStatus: 'unverified-at-scan' } : record) };
    }, actionGuard, true);
  }
  /**
   * Links a verified observation to a registered invoice only if local matching, re-run on the current encrypted
   * document inside the compare-and-swap loop, still yields an exact pairing. Ambiguous or missing pairs are refused.
   */
  public async confirmProposal(
    value: ReconciliationRecord | VaultRecord,
    invoiceDigest: string,
    options: { readonly current?: readonly ReconciliationRecord[]; readonly guard?: () => void; readonly acceptLate?: boolean } = {},
  ): Promise<void> {
    if (!object(value))
      fail({ key: 'error.reconciliationVault.onlyACurrentUnlinkedVerifiedScanObservationCanBeMatched' });
    if (typeof invoiceDigest !== 'string' || !/^0x[0-9a-f]{64}$/.test(invoiceDigest))
      fail({ key: 'error.reconciliationMatch.invalidRegisteredInvoiceDigest' });
    if (!object(options))
      fail({ key: 'error.reconciliationVault.thisPaymentNoLongerHasASingleExactInvoiceMatch' });
    if (options.current !== undefined && (!Array.isArray(options.current) || options.current.length > MAX_SCAN_OBSERVATIONS))
      fail({ key: 'error.reconciliationVault.currentReconciliationObservationsExceedTheirSafetyLimit' });
    const { provenance, ...plain } = value as VaultRecord;
    if (provenance !== undefined && provenance !== 'live-scan') fail({ key: 'error.reconciliationVault.importedHistoryCannotBeMatchedAutomatically' });
    const record = { ...validateReconciliationRecord(plain) };
    if (record.sellerKeyId !== this.scope.sellerKeyId || record.chainId !== this.scope.chainId)
      fail({ key: 'error.reconciliationVault.reconciliationRecordHasAnotherScope' });
    if (record.evidenceStatus !== 'verified-at-scan' || record.invoiceDigest !== undefined)
      fail({ key: 'error.reconciliationVault.onlyACurrentUnlinkedVerifiedScanObservationCanBeMatched' });
    const context = (options.current ?? []).map((value) => {
      const current = { ...validateReconciliationRecord(value) };
      if (current.sellerKeyId !== this.scope.sellerKeyId || current.chainId !== this.scope.chainId)
        fail({ key: 'error.reconciliationVault.reconciliationRecordHasAnotherScope' });
      return current;
    });
    const late = options.acceptLate === true;
    if (late && !context.some((item) => item.id === record.id && item.evidenceStatus === 'verified-at-scan' &&
        item.blockNumber === record.blockNumber && item.blockTimestamp === record.blockTimestamp &&
        item.asset === record.asset && item.amountMinorUnits === record.amountMinorUnits))
      fail({ key: 'error.reconciliationVault.thisPaymentNoLongerHasASingleExactInvoiceMatch' });
    await this.change((document) => {
      // This inclusion's restored copy is judged by withSaved against the live facts, not by its own status or link.
      if (document.records.some((prior) => prior.transactionHash === record.transactionHash &&
          (prior.id !== record.id || prior.provenance === 'live-scan') &&
          prior.lateAcceptedAt !== undefined && prior.invoiceDigest !== invoiceDigest))
        fail({ key: 'error.reconciliationVault.thisPaymentNoLongerHasASingleExactInvoiceMatch' });
      const before = document.records.find((r) => r.id === record.id);
      if (before?.evidenceStatus === 'invalidated-after-reorg')
        fail({ key: 'error.reconciliationVault.thisHistoricalObservationWasInvalidatedByAReorg' });
      // A linked record can only take the late decision its own link still lacks.
      const decides = late && before?.invoiceDigest === invoiceDigest && before.lateAcceptedAt === undefined;
      if (before?.provenance === 'live-scan' &&
          ((before.invoiceDigest !== undefined && !decides) || before.evidenceStatus === 'unverified-at-scan'))
        fail({ key: 'error.reconciliationVault.thisPaymentNoLongerHasASingleExactInvoiceMatch' });
      const saved = withSaved(document, record);
      const current = saved.records.find((r) => r.id === record.id)!;
      // Unsaved scan results can make a pairing ambiguous too. Saved provenance/invalidation wins on duplicates.
      const stored = new Set(saved.records.map((r) => r.id));
      const proposal = proposeInvoiceMatch(current, saved.invoices, [
        ...saved.records,
        ...context.filter((r) => !stored.has(r.id)),
      ], new Set(saved.tombstones));
      const proposed = late
        ? proposal.kind === 'ambiguous' && (proposal.reason === 'late-observation' || proposal.reason === 'restored-link-late')
          ? proposal.candidates[0] : undefined
        : proposal.kind === 'exact' ? proposal.invoice : undefined;
      if (proposed?.invoiceDigest !== invoiceDigest)
        throw new UserFacingError(
          { key: 'error.reconciliationVault.thisPaymentNoLongerHasASingleExactInvoiceMatch' },
        );
      return {
        ...saved,
        records: saved.records.map((r) => (r.id === record.id ? { ...r, invoiceDigest, ...(late ? { lateAcceptedAt: this.now() } : {}) } : r)),
      };
    }, options.guard);
  }
  /** Proposals for stored and supplied current observations, computed from one guarded snapshot. */
  public async proposals(
    current: readonly ReconciliationRecord[] = [],
  ): Promise<ReadonlyMap<string, MatchProposal>> {
    if (!Array.isArray(current) || current.length > MAX_SCAN_OBSERVATIONS)
      fail({ key: 'error.reconciliationVault.currentReconciliationObservationsExceedTheirSafetyLimit' });
    const currentRecords = current.map((item) => {
      const parsed = validateReconciliationRecord(item);
      if (parsed.sellerKeyId !== this.scope.sellerKeyId || parsed.chainId !== this.scope.chainId)
        fail({ key: 'error.reconciliationVault.reconciliationRecordHasAnotherScope' });
      return parsed;
    });
    const revision = this.revision;
    const { document } = await this.snapshot();
    this.guard(revision);
    const stored = new Set(document.records.map((r) => r.id));
    const context = [...document.records, ...currentRecords.filter((r) => !stored.has(r.id))];
    const released = new Set(document.tombstones);
    return new Map(context.map((r) => [r.id, proposeInvoiceMatch(r, document.invoices, context, released)]));
  }
  /** Opt-in registration of an invoice this seller created; only matching fields are kept. */
  public async registerInvoice(value: RegisteredInvoice): Promise<void> {
    const invoice = validateRegisteredInvoice(value);
    if (invoice.chainId !== this.scope.chainId) fail({ key: 'error.reconciliationVault.registeredInvoiceHasAnotherScope' });
    await this.change((document) => {
      if (document.saturated) throw new UserFacingError(READ_ONLY_MESSAGE);
      const prior = document.invoices.find(
        (i) => i.invoiceDigest === invoice.invoiceDigest || i.nonce === invoice.nonce,
      );
      if (prior !== undefined) {
        if (prior.invoiceDigest !== invoice.invoiceDigest) fail({ key: 'error.reconciliationVault.anotherRegisteredInvoiceAlreadyUsesThisNonce' });
        return document;
      }
      if (document.invoices.length >= MAX_REGISTERED_INVOICES)
        throw new UserFacingError(
          { key: 'error.reconciliationVault.invoiceCapacity', values: { count: String(MAX_REGISTERED_INVOICES) } },
        );
      return { ...document, invoices: [...document.invoices, invoice] };
    });
  }
  /** Removing a registration never changes saved observations or their annotations. */
  public async removeInvoice(invoiceDigest: string): Promise<void> {
    await this.change((document) => ({
      ...document,
      invoices: document.invoices.filter((i) => i.invoiceDigest !== invoiceDigest),
    }));
  }
  public async clearInvoices(): Promise<void> {
    await this.change((document) => ({ ...document, invoices: [] }));
  }
  /**
   * Archives a receipt this seller issued. The archive is never consulted as payment evidence. Archiving the same receipt
   * again is a no-op without a write, so a full or failing store cannot report an already durable receipt as lost. A
   * different receipt for an already archived payment is refused: the archive keeps one authoritative receipt per payment.
   */
  public async archiveReceipt(
    receipt: SignedReceipt,
    archivedAt = this.now(),
    expectedSignerPublicKey?: string,
  ): Promise<void> {
    const boundSigner =
      expectedSignerPublicKey === undefined
        ? this.signerPublicKey
        : assertSignerPublicKey(expectedSignerPublicKey);
    if (this.signerPublicKey !== undefined && boundSigner !== this.signerPublicKey)
      fail({ key: 'error.reconciliationVault.archivedReceiptHasAnotherScope' });
    if (!object(receipt)) fail({ key: 'error.reconciliationVault.onlyAValidSignedReceiptCanBeArchived' });
    const snapshot: SignedReceipt = { ...receipt };
    if (!verifyReceipt(snapshot)) fail({ key: 'error.reconciliationVault.onlyAValidSignedReceiptCanBeArchived' });
    const entry = validateArchivedReceipt({ receipt: snapshot, archivedAt }, this.scope);
    if (boundSigner !== undefined && entry.receipt.signerPublicKey !== boundSigner)
      fail({ key: 'error.reconciliationVault.archivedReceiptHasAnotherScope' });
    await this.change((document) => {
      if (document.receipts.some((r) => receiptId(r.receipt) === receiptId(entry.receipt))) return document;
      if (document.saturated) throw new UserFacingError(READ_ONLY_MESSAGE);
      if (document.receipts.some((r) => receiptPayment(r.receipt) === receiptPayment(entry.receipt)))
        fail({ key: 'error.reconciliationVault.duplicateArchivedReceipt' });
      if (document.receipts.length >= MAX_ARCHIVED_RECEIPTS)
        throw new UserFacingError(
          { key: 'error.reconciliationVault.receiptCapacity', values: { count: String(MAX_ARCHIVED_RECEIPTS) } },
        );
      return { ...document, receipts: [...document.receipts, entry] };
    }, undefined, true);
  }
  public async removeReceipt(signature: string): Promise<void> {
    await this.change((document) => ({
      ...document,
      receipts: document.receipts.filter((r) => receiptId(r.receipt) !== signature),
    }));
  }
  public async clearReceipts(): Promise<void> {
    await this.change((document) => ({ ...document, receipts: [] }));
  }
  /** Plaintext export of archived receipts on explicit request; every entry is re-verified by `receiptJson`. */
  public async exportReceipts(): Promise<string> {
    const revision = this.revision;
    const { receipts } = (await this.snapshot()).document;
    this.guard(revision);
    return `[${receipts.map((r) => receiptJson(r.receipt)).join(',')}]`;
  }
  /**
   * Applies a confirmed reorg at or above `block`. Each stored or `observed` (not yet saved) observation at or above it
   * is compared with `canonicalHash(height)`, the block hash the scan's providers now report: only observations whose
   * block was replaced are invalidated and tombstoned. Unchanged history stays as it is, so a shallow or overstated
   * rollback cannot invalidate it. `canonicalHash` must throw when it cannot answer; nothing is written then.
   */
  public async invalidateFrom(
    block: bigint,
    observed: readonly ReconciliationRecord[],
    canonicalHash: (height: bigint) => Promise<string>,
  ): Promise<void> {
    if (typeof block !== 'bigint' || block < 0n || block > 9_999_999_999_999_999n) fail({ key: 'error.reconciliationVault.invalidReorgBlock' });
    if (!Array.isArray(observed))
      fail({ key: 'error.reconciliationVault.invalidReorgObservationScope' });
    if (typeof canonicalHash !== 'function')
      fail({ key: 'error.reconciliationVault.invalidReorgBlock' });
    const observedRecords = observed.map((value) => {
      const record = validateReconciliationRecord(value);
      if (
        record.chainId !== this.scope.chainId ||
        record.sellerKeyId !== this.scope.sellerKeyId ||
        BigInt(record.blockNumber) < block
      )
        return fail({ key: 'error.reconciliationVault.invalidReorgObservationScope' });
      return record;
    });
    const revision = this.revision;
    let saturated = false;
    // Read canonical hashes against the same snapshot used for the write. A competing
    // writer changes the ciphertext, so CAS retries also verify any newly added heights.
    await this.change(async (document) => {
      // Already invalid observations stay invalid; only the valid ones need their block checked, and a restored link
      // that was invalidated as a precaution, so that a replaced block releases it.
      const released = new Set(document.tombstones);
      const heights = new Set(
        [...document.records.filter((r) => r.evidenceStatus !== 'invalidated-after-reorg' || reservesInvoice(r, released)),
          ...observedRecords]
          .filter((r) => BigInt(r.blockNumber) >= block)
          .map((r) => r.blockNumber),
      );
      const canonical = new Map<string, string>();
      // A few heights at a time: every height must be read before anything is written, and after the first failed read
      // no further read starts; the in-flight ones settle before the failure is reported, and nothing is written.
      const queue = [...heights];
      const failures: unknown[] = [];
      const reader = async (): Promise<void> => {
        for (let height = queue.shift(); height !== undefined && failures.length === 0; height = queue.shift()) {
          try {
            const hash = await canonicalHash(BigInt(height));
            this.guard(revision);
            if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) fail({ key: 'error.reconciliationVault.invalidCanonicalBlockHash' });
            canonical.set(height, hash.toLowerCase());
          } catch (error) {
            failures.push(error);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CANONICAL_READS_IN_FLIGHT, queue.length) }, reader));
      if (failures.length > 0) throw failures[0];
      const replaced = (r: ReconciliationRecord): boolean => {
        const hash = canonical.get(r.blockNumber);
        return BigInt(r.blockNumber) >= block && hash !== undefined && hash !== r.blockHash;
      };
      const at = this.now();
      const cutoffAt = Number.isSafeInteger(at) && at > 0 && at <= MAX_TIME_MS ? at : null;
      let cutoff = mergeCutoffs(cutoffOf(document), { from: block, at: cutoffAt });
      const records = document.records.map((r): VaultRecord => (replaced(r) ? invalidated(r) : r));
      const tombstones = [
        ...new Set([
          ...document.tombstones,
          ...observedRecords.filter(replaced).map((r) => r.id),
          ...document.records.filter(replaced).map((r) => r.id),
        ]),
      ];
      const overflowed = tombstones.length > MAX_RECONCILIATION_RECORDS;
      if (overflowed) {
        // Widen the cutoff over every evicted tombstone, so an older backup cannot revive one of them.
        const byId = new Map<string, ReconciliationRecord[]>();
        for (const r of [...document.records, ...observedRecords]) {
          const list = byId.get(r.id);
          if (list === undefined) byId.set(r.id, [r]);
          else list.push(r);
        }
        let minBlock: bigint | undefined;
        let maxRecordedAt: number | undefined;
        for (const id of tombstones.slice(MAX_RECONCILIATION_RECORDS)) {
          const entries = byId.get(id);
          if (entries === undefined) {
            minBlock = 0n;
            maxRecordedAt = undefined;
            break;
          }
          for (const rec of entries) {
            const b = BigInt(rec.blockNumber);
            if (minBlock === undefined || b < minBlock) minBlock = b;
            if (maxRecordedAt === undefined || rec.recordedAt > maxRecordedAt) maxRecordedAt = rec.recordedAt;
          }
        }
        const overflowAt = overflowCutoffAt(at, maxRecordedAt);
        cutoff = mergeCutoffs(cutoff, { from: minBlock ?? 0n, at: overflowAt });
      }
      saturated = document.saturated || overflowed;
      return {
        ...document,
        records,
        tombstones: tombstones.slice(0, MAX_RECONCILIATION_RECORDS),
        invalidatedFrom: cutoff!.from.toString(),
        invalidatedAt: cutoff!.at,
        saturated,
      };
    });
    if (saturated)
      throw new UserFacingError(
        { key: 'error.reconciliationVault.reorgInvalidationWasSavedButItsHistoryReachedTheSafety' },
      );
  }
  /** Delete observations while retaining reorg invalidation history; old backups cannot resurrect it. */
  public async clearRecords(): Promise<void> {
    await this.change((document) => ({ ...document, records: [] }));
  }
  public async exportEncrypted(): Promise<string> {
    const { text, document } = await this.snapshot();
    return text ?? this.encrypt(document);
  }
  /** The stored text exactly as held, with no decryption, parsing or validation; refused when nothing is stored. */
  public async exportRaw(): Promise<string> {
    const revision = this.revision;
    this.guard(revision);
    const text = await this.store.read(scopeKey(this.scope));
    this.guard(revision);
    if (text === null) return fail({ key: 'error.reconciliationVault.noStoredReconciliationDataToExport' });
    return text;
  }
  public async inspectStored(): Promise<StoredVaultState> {
    const revision = this.revision;
    this.guard(revision);
    const text = await this.store.read(scopeKey(this.scope));
    this.guard(revision);
    if (text === null) return { kind: 'absent' };
    const opened = await this.opens(text, revision);
    if (opened === 'readable') return { kind: 'readable' };
    return opened === 'newer' ? { kind: 'unreadable', cause: 'newer-version' } : { kind: 'unreadable' };
  }
  /**
   * Whether `text` opens with the unlocked key, and when it does not, whether a later version wrote it. A failure after
   * which the vault is locked, replaced or its session ended is rethrown: only a failure of the data itself counts as
   * unreadable, so a guard failure can never lead to a discard.
   */
  private async opens(text: string, revision: number): Promise<'readable' | 'unreadable' | 'newer'> {
    try {
      await this.decrypt(text);
      return 'readable';
    } catch (error) {
      this.guard(revision);
      const translation = error instanceof UserFacingError
        ? (error as unknown as { translation?: { key?: unknown } }).translation
        : undefined;
      const key = error instanceof PortableVaultError ? error.code : translation?.key;
      return key === NEWER_VERSION.key ? 'newer' : 'unreadable';
    }
  }
  /**
   * Explicit recovery for a vault that cannot be opened. One compare-and-swap of exactly `expectedText` (the text the
   * caller exported) for an empty document, through the same store contract as every other write; a stale text, a lost
   * race, a readable vault and a failed guard all leave the stored text untouched, each with its own error. The reorg tombstones and cutoff the
   * old vault held are gone with it, so the empty document marks every block and every record recorded before now:
   * a backup taken earlier restores as invalidated, and only a fresh verified scan can bring an observation back.
   */
  public async discardUnreadable(expectedText: string): Promise<void> {
    const revision = this.revision;
    this.guard(revision);
    if (typeof expectedText !== 'string') fail({ key: 'error.reconciliationVault.storedReconciliationDataChangedAndWasNotDiscarded' });
    const key = scopeKey(this.scope);
    const text = await this.store.read(key);
    this.guard(revision);
    if (text === null || text !== expectedText)
      fail({ key: 'error.reconciliationVault.storedReconciliationDataChangedAndWasNotDiscarded' });
    if ((await this.opens(text, revision)) === 'readable')
      fail({ key: 'error.reconciliationVault.storedReconciliationDataIsReadableAndWasNotDiscarded' });
    const next = await this.encrypt({ ...empty(), invalidatedFrom: '0', invalidatedAt: this.now() });
    this.guard(revision);
    // A lost swap is its own error: the text was what the caller exported when it was read, and changed after that.
    if (!(await this.store.compareAndSwap(key, text, next, () => this.guard(revision))))
      fail({ key: 'error.reconciliationVault.storedReconciliationDataChangedWhileDiscardingAndWasNotDiscarded' });
    this.guard(revision);
    announce();
  }
  public async previewImport(text: string): Promise<ReconciliationImportPreview> {
    const revision = this.revision;
    const document = await this.decrypt(text);
    assertImportedReceipts(document);
    const current = (await this.snapshot()).document;
    this.guard(revision);
    // The same merge as activation: the count is what activation would mark invalid, not only what the backup says.
    const { merged, withheldLateDecisionCount } = mergeImportResult(current, document, this.now());
    const preview = Object.freeze({
      readOnly: merged.saturated,
      recordCount: document.records.length,
      invalidatedCount: invalidCount(merged) - invalidCount(current),
      invoiceCount: document.invoices.length,
      receiptCount: document.receipts.length,
      receiptSkippedCount: document.receipts.length - (merged.receipts.length - current.receipts.length),
      ...(withheldLateDecisionCount > 0 ? { withheldLateDecisionCount } : {}),
      mergedRecordCount: merged.records.length,
      recordLimit: MAX_RECONCILIATION_RECORDS,
      overRecordLimit: merged.records.length > MAX_RECONCILIATION_RECORDS,
      ...previewArchiveLimits(merged, this.scope),
    });
    // Retain encrypted input only. Activation decrypts and validates again against the current database.
    this.previews.set(preview, { text, revision: this.revision });
    return preview;
  }
  public async activateImport(preview: ReconciliationImportPreview): Promise<void> {
    this.guard();
    const staged = this.previews.get(preview);
    if (staged === undefined || staged.revision !== this.revision)
      fail({ key: 'error.reconciliationVault.createACurrentImportPreviewBeforeActivation' });
    const imported = await this.decrypt(staged.text);
    assertImportedReceipts(imported);
    await this.change((document) => {
      // Imported tombstones apply to existing records too; imports cannot reverse known invalidation.
      const merged = mergeImport(document, imported, this.now());
      if (merged.saturated && !preview.readOnly)
        throw new UserFacingError(
          { key: 'error.reconciliationVault.theReconciliationSafetyStateChangedPreviewThisBackupAgainBefore' },
        );
      if (exceedsArchiveLimit(merged))
        throw new UserFacingError(
          { key: 'error.reconciliationVault.thisBackupWouldExceedTheInvoiceRegistrationOrReceiptArchive' },
        );
      // Counted on the merge of the vault as it is now, so a preview that fitted before another tab wrote still refuses here.
      if (merged.records.length > MAX_RECONCILIATION_RECORDS)
        throw new UserFacingError({
          key: 'error.reconciliationVault.thisBackupWouldExceedTheReconciliationRecordLimit',
          values: { count: String(merged.records.length), limit: String(MAX_RECONCILIATION_RECORDS) },
        });
      return merged;
    });
    this.previews.delete(preview);
  }
}
  /** Strict unauthenticated header inspection; authentication requires unlock and read/preview. */
  function inspectReconciliationEnvelope(text: string): Envelope {
    if (typeof text !== 'string')
      return fail({ key: 'error.reconciliationVault.invalidEncryptedReconciliationFormat' });
    if (text.length > MAX_VAULT_BYTES || encoder.encode(text).byteLength > MAX_VAULT_BYTES)
      return fail({ key: 'error.reconciliationVault.encryptedReconciliationDataExceedsItsSafetyLimit' });
    let value: unknown;
    try { value = parseStrictJson(text); } catch { return fail({ key: 'error.reconciliationVault.invalidEncryptedReconciliationFormat' }); }
    if (object(value) && value.format === 'ghostpay-reconciliation' && isNewerVersion(value, 1)) fail(NEWER_VERSION);
    if (!object(value) || typeof value.sellerKeyId !== 'string' || typeof value.chainId !== 'number')
      return fail({ key: 'error.reconciliationVault.invalidReconciliationScope' });
    const scope = { sellerKeyId: value.sellerKeyId, chainId: value.chainId };
    assertScope(scope);
    return parseEnvelope(text, scope);
  }


/** Builds a record only from the scan path's verified router result; imported seller receipts are never accepted here. */
function recordFromVerifiedMatch(
  match: VerifiedReconciliationMatch,
  sellerKeyId: string,
  invoiceDigest?: string,
  recordedAt = Date.now(),
): ReconciliationRecord {
  if (!object(match)) return fail({ key: 'error.reconciliationLedger.onlyAVerifiedRouterScanMatchWithParsedMetadataCan' });
  const snapshot = { ...match };
  // Check the original objects before spreading them strips their prototypes.
  if (snapshot.receipt !== 'verified' || !object(snapshot.announcement) || !object(snapshot.metadata)) {
    return fail({ key: 'error.reconciliationLedger.onlyAVerifiedRouterScanMatchWithParsedMetadataCan' });
  }
  snapshot.announcement = { ...snapshot.announcement };
  snapshot.metadata = { ...snapshot.metadata };
  return recordFromObservedMatch(snapshot, sellerKeyId, invoiceDigest, recordedAt);
}

function recordFromObservedMatch(
  match: VerifiedReconciliationMatch,
  sellerKeyId: string,
  invoiceDigest?: string,
  recordedAt = Date.now(),
): ReconciliationRecord {
  if (!object(match) || !match.viaRouter || !object(match.metadata) || !object(match.announcement)) {
    return fail({ key: 'error.reconciliationLedger.onlyAVerifiedRouterScanMatchWithParsedMetadataCan' });
  }
  const transactionHash = typeof match.announcement.transactionHash === 'string'
    ? match.announcement.transactionHash.toLowerCase()
    : undefined;
  if (transactionHash === undefined) return fail({ key: 'error.reconciliationLedger.thisVerifiedScanMatchHasNoTransactionHashAndCannot' });
  if (typeof sellerKeyId !== 'string' || !/^[0-9a-f]{64}$/.test(sellerKeyId)) return fail({ key: 'error.reconciliationLedger.theCurrentSellerKeyScopeIsInvalid' });
  if (invoiceDigest !== undefined && (typeof invoiceDigest !== 'string' || !/^0x[0-9a-f]{64}$/.test(invoiceDigest))) return fail({ key: 'error.reconciliationLedger.invoiceDigestMustBeALowercase32ByteHexValue' });
  if (!Number.isSafeInteger(recordedAt) || recordedAt <= 0 || recordedAt > MAX_TIME_MS) return fail({ key: 'error.reconciliationLedger.theLedgerTimestampIsInvalid' });
  const chainId = match.chainId;
  if (
    typeof match.stealthAddress !== 'string' ||
    typeof match.announcement.stealthAddress !== 'string' ||
    typeof match.announcement.blockHash !== 'string' ||
    (typeof match.announcement.blockNumber !== 'bigint' && typeof match.announcement.blockNumber !== 'number') ||
    typeof match.announcement.logIndex !== 'number' ||
    (match.metadata.kind !== 'native' && typeof match.metadata.token !== 'string') ||
    typeof match.metadata.netAmount !== 'bigint'
  ) {
    return fail({ key: 'error.reconciliationLedger.onlyAVerifiedRouterScanMatchWithParsedMetadataCan' });
  }
  const stealthAddress = match.stealthAddress.toLowerCase();
  if (stealthAddress !== match.announcement.stealthAddress.toLowerCase())
    return fail({ key: 'error.reconciliationLedger.theVerifiedScanRecipientDoesNotMatchItsAnnouncement' });
  const blockHash = match.announcement.blockHash.toLowerCase();
  const blockNumber = match.announcement.blockNumber.toString();
  const blockTimestamp = match.announcement.blockTimestamp;
  if (blockTimestamp !== undefined && (typeof blockTimestamp !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(blockTimestamp)))
    return fail({ key: 'error.reconciliationLedger.theLedgerTimestampIsInvalid' });
  const logIndex = match.announcement.logIndex;
  const asset = match.metadata.kind === 'native' ? 'native' : match.metadata.token.toLowerCase();
  const amountMinorUnits = match.metadata.netAmount.toString();
  const record: ReconciliationRecord = {
    version: 1,
    id: `${sellerKeyId}:${String(chainId)}:${transactionHash}:${stealthAddress}:${blockHash}:${String(logIndex)}`,
    sellerKeyId,
    chainId,
    transactionHash,
    blockNumber,
    blockHash,
    ...(blockTimestamp === undefined ? {} : { blockTimestamp }),
    logIndex,
    stealthAddress,
    asset,
    amountMinorUnits,
    viewTagMatched: match.tagMatches,
    ...(invoiceDigest === undefined ? {} : { invoiceDigest }),
    recordedAt,
    evidenceStatus: match.receipt === 'verified' ? 'verified-at-scan' : match.receipt === 'pending' ? 'pending-at-scan' : 'unverified-at-scan',
    evidenceSource: match.receipt === 'verified' ? 'verified-router-scan' : 'router-scan-candidate',
  };
  return validateReconciliationRecord(record);
}
  return { recordFromVerifiedMatch, recordFromObservedMatch, matchesInvoiceEvidence: candidate, inspectReconciliationEnvelope, MAX_RECONCILIATION_RECORDS, MAX_REGISTERED_INVOICES, MATCH_CLOCK_SKEW_MS, MAX_VAULT_BYTES, MAX_ARCHIVED_RECEIPTS, validateReconciliationRecord, exportReconciliationLedger, searchReconciliationRecords, validateRegisteredInvoice, registrationFromInvoice, proposeInvoiceMatch, ReconciliationVault: ReconciliationVault as ReconciliationVaultConstructor };
}
