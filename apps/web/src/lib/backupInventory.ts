import { decodeMetaAddress } from '@ghostpay/core-crypto';
import {
  BACKUP_INVENTORY_LIMITS as limits, buildInventoryEntry, checkpointKeyId, createBackupInventory,
  createReconciliationApi, inspectBackupInventoryHeader, inspectTagArchiveHeader, keystoreTextFromRecoveryFile,
  openBackupInventory, PortableVaultError,
  sealBackupInventory, sha256Hex, verifyBackupInventoryDigests,
  type BackupInventoryBlocker, type BackupInventoryEntry, type BackupInventoryFileDigest, type BackupInventoryVerificationStatus,
  type BackupSessionProfile,
} from '@ghostpay/ux-vault/portable';
import { bytesToHex } from '@noble/hashes/utils.js';
import { inspectJournalBackup } from './attemptJournalPortable';
import { readJournalCopies } from './attemptJournalStorage';
import {
  browserAttemptStorage, diagnoseAttemptJournal, MAX_ATTEMPT_JOURNAL_FILE_BYTES, MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES, readAttempts,
} from './duplicateAttemptJournal';
import { UserFacingError, type MessageDescriptor } from './errors';
import { MAX_KEYSTORE_BYTES, validateKeystoreEnvelope } from './keystore';
import { getSessionPublic, type SessionPublic } from './session';
import { inspectMasterBackup, inspectPaymentKeys, parsePublicRecord, STEALTH_EXPORT_FILENAMES } from './stealthExport';
import { browserSweepStorage, inspectSweepJournalText, legacySweepStorage, SWEEP_JOURNAL_KEY } from './sweepAttemptJournal';
import { inspectSweepBackup, MAX_SWEEP_BACKUP_FILE_BYTES, SWEEP_BACKUP_FILENAME } from './sweepJournalBackup';

const { inspectReconciliationEnvelope } = createReconciliationApi();
const SELLER_KEYSTORE = 'ghostpay-keystore.json';
const WALLET_JOURNAL = 'ghostpay-wallet-attempts.txt';

// Preserve a BOM for the strict parsers. Hash the exact bytes, never a re-encoding of the decoded string.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function invalid(): never { throw new Error('Invalid backup selection'); }
// Only the codec's public key is kept, so a too-large file reads the same as one the codec itself refuses.
function tooLarge(): never { throw new PortableVaultError({ key: 'error.stealthExport.tooLarge' }); }

async function readFile<T>(file: File, maximum: number, signal: AbortSignal, consume: (bytes: Uint8Array) => T): Promise<T> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(file.size) || file.size <= 0) invalid();
  if (file.size > maximum) tooLarge();
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    signal.throwIfAborted();
    if (bytes.length !== file.size) invalid();
    return consume(bytes);
  } finally {
    bytes.fill(0);
  }
}

/**
 * What this browser's wallet attempt journal says, without any record detail. `readable: false` means the journal cannot
 * be shown complete, so unresolved payments cannot be ruled out. Only an active payment attempt counts as unresolved.
 */
export interface PaymentJournalState { readonly readable: boolean; readonly unresolved: boolean }
export type PaymentJournalProbe = () => Promise<PaymentJournalState>;

/**
 * Read-only: takes no lock and writes nothing. Outside a browser there is no journal, so nothing is unresolved.
 * Unresolved means an active payment attempt in any copy: the database snapshot, the mirror, the legacy tab copy or
 * a returned hash not yet saved. Dismissed payments are not active, as the journal itself defines.
 */
export async function readPaymentJournalState(): Promise<PaymentJournalState> {
  try {
    if (browserAttemptStorage() === undefined) return { readable: true, unresolved: false };
    // The mirror alone is no proof of completeness: every copy must be readable and fit together first.
    const first = await diagnoseAttemptJournal();
    if (!first.complete) return { readable: false, unresolved: false };
    const second = await diagnoseAttemptJournal();
    if (!second.complete || (second.snapshotRecords ?? 0) < (first.snapshotRecords ?? 0)) {
      return { readable: false, unresolved: false };
    }
    // Check synchronous copies again after the last IndexedDB read. Even a same-size
    // replacement may have lost a payment from the first complete union.
    const unresolved = readAttempts().some((attempt) => attempt.kind === 'payment') || second.activePayment === true;
    if (first.activePayment && !unresolved) return { readable: false, unresolved: false };
    return { readable: true, unresolved };
  } catch {
    return { readable: false, unresolved: false };
  }
}

/**
 * The same read-only summary for this browser's sweep journal: takes no lock, writes and repairs nothing. Unresolved
 * means a submitted or unknown-after-handoff lock in any copy: the database snapshot, the mirror or the legacy tab copy.
 * Any unreadable copy makes the journal unreadable. The snapshot is read first, so a lock committed meanwhile shows in
 * the mirror.
 */
export async function readSweepJournalState(): Promise<PaymentJournalState> {
  try {
    const storage = browserSweepStorage();
    if (storage === undefined) return { readable: true, unresolved: false };
    const { snapshot } = await readJournalCopies('sweep-attempts');
    // A stored null is invalid data. Only a missing row is empty.
    if (snapshot === null) return { readable: false, unresolved: false };
    const copies: unknown[] = [snapshot ?? null, storage.getItem(SWEEP_JOURNAL_KEY), legacySweepStorage()?.getItem(SWEEP_JOURNAL_KEY) ?? null];
    // Re-read IndexedDB after synchronous copies so a lock committed between IDB and mirror publish cannot be missed.
    const second = await readJournalCopies('sweep-attempts');
    if (second.snapshot === null) return { readable: false, unresolved: false };
    copies.push(second.snapshot ?? null);
    let unresolved = false;
    for (const copy of copies) {
      const inspection = inspectSweepJournalText(copy);
      if (inspection.status === 'corrupt') return { readable: false, unresolved: false };
      if (inspection.status === 'valid' && inspection.unresolvedCount > 0) unresolved = true;
    }
    return { readable: true, unresolved };
  } catch {
    return { readable: false, unresolved: false };
  }
}

async function journalState(probe: PaymentJournalProbe): Promise<PaymentJournalState> {
  try { return await probe(); } catch { return { readable: false, unresolved: false }; }
}

async function requireClear(signal: AbortSignal, probe: PaymentJournalProbe, key: 'backupInventory.journalRequired' | 'backupInventory.sweepJournalRequired'): Promise<void> {
  signal.throwIfAborted();
  const state = await journalState(probe);
  signal.throwIfAborted();
  if (!state.readable || state.unresolved) throw new UserFacingError({ key });
}

/** A temporary profile without an exported journal must still be clear when its download is ready. */
export function requireClearPaymentJournal(signal: AbortSignal, probe: PaymentJournalProbe = readPaymentJournalState): Promise<void> {
  return requireClear(signal, probe, 'backupInventory.journalRequired');
}

/** Likewise for pending sweeps when no sweep record file is in the selection. */
export function requireClearSweepJournal(signal: AbortSignal, probe: PaymentJournalProbe = readSweepJournalState): Promise<void> {
  return requireClear(signal, probe, 'backupInventory.sweepJournalRequired');
}

/** Inventory entries omit the invoice signer and history's seller key ID. Check those public
 * headers against each other and the session on both paths. This never proves key ownership. */
function sellerFileScope() {
  const sellers = new Set<string>();
  const signers = new Set<string>();
  function includeSession(session: SessionPublic | undefined): void {
    if (!session) return;
    sellers.add(checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey));
    signers.add(session.signerPublicKey);
  }
  function includeAddress(metaAddress: string): void {
    const { spendingPublicKey, viewingPublicKey } = decodeMetaAddress(metaAddress);
    sellers.add(checkpointKeyId(bytesToHex(spendingPublicKey), bytesToHex(viewingPublicKey)));
  }
  function inspect(kind: BackupInventoryEntry['kind'], bytes: Uint8Array): Pick<BackupInventoryEntry, 'kind' | 'metaAddress' | 'chainId'> {
    if (kind === 'payment-journal-v1') {
      // The inventory authenticates the label, not the contents. Require a journal envelope
      // before counting this file towards unresolved attempts. Only a restore opens the records.
      if (bytes.length > MAX_ATTEMPT_JOURNAL_FILE_BYTES) tooLarge();
      inspectJournalBackup(decoder.decode(bytes), MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES);
      return { kind };
    }
    if (kind === 'sweep-journal-v1') {
      if (bytes.length > MAX_SWEEP_BACKUP_FILE_BYTES) tooLarge();
      inspectSweepBackup(decoder.decode(bytes));
      return { kind };
    }
    if (kind === 'stealth-keypair-v1') return { kind, chainId: inspectPaymentKeys(decoder.decode(bytes)).chainId };
    if (kind === 'stealth-public-v1') return { kind, chainId: parsePublicRecord(decoder.decode(bytes)).chainId };
    if (kind === 'reconciliation-vault-v1') {
      const { chainId, sellerKeyId } = inspectReconciliationEnvelope(decoder.decode(bytes));
      sellers.add(sellerKeyId);
      return { kind, chainId };
    }
    let metaAddress: string;
    if (kind === 'seller-keystore-v1') {
      // Interpret the selected file under spec 18b. Spec 19 binds the original bytes.
      if (bytes.length > MAX_KEYSTORE_BYTES) tooLarge();
      const { meta } = validateKeystoreEnvelope(keystoreTextFromRecoveryFile(decoder.decode(bytes)));
      signers.add(meta.signer);
      metaAddress = meta.metaAddress;
    } else if (kind === 'stealth-master-v1') {
      metaAddress = inspectMasterBackup(decoder.decode(bytes)).metaAddress;
    } else return { kind };
    includeAddress(metaAddress);
    return { kind, metaAddress };
  }
  return { inspect, includeSession, includeAddress, conflicts: () => sellers.size > 1 || signers.size > 1 };
}

/**
 * Bind locally saved files to a new inventory, without opening any encrypted payload or altering custody.
 * Check each original export's structure before assigning a kind. Reject ambiguous seller sets even in a fresh profile.
 */
export async function createSavedInventory(
  files: readonly File[], sessionProfile: BackupSessionProfile, passphrase: string, signal: AbortSignal,
  journal: PaymentJournalProbe = readPaymentJournalState, sweeps: PaymentJournalProbe = readSweepJournalState,
): Promise<string> {
  return (await sealSelection(files, sessionProfile, passphrase, signal, 'standalone', journal, sweeps)).backupInventoryText;
}

/** A new bundle must use the same journal names as its inventory, in journal selection order. */
export function createPortableInventory(
  files: readonly File[], sessionProfile: BackupSessionProfile, passphrase: string, signal: AbortSignal,
) {
  return sealSelection(files, sessionProfile, passphrase, signal, 'portable', readPaymentJournalState, readSweepJournalState);
}

async function sealSelection(
  files: readonly File[], sessionProfile: BackupSessionProfile, passphrase: string, signal: AbortSignal,
  target: 'standalone' | 'portable', journal: PaymentJournalProbe, sweeps: PaymentJournalProbe,
) {
  if (!files.length || files.length > limits.maxEntries) invalid();
  const numberJournals = target === 'portable' && files.filter(file => file.name === WALLET_JOURNAL).length > 1;
  const journalFilenames: string[] = [];
  const scope = sellerFileScope();
  scope.includeSession(getSessionPublic());
  const entries: BackupInventoryEntry[] = [];
  for (const file of files) {
    const filename = file.name;
    const maximum = filename === SELLER_KEYSTORE ? MAX_KEYSTORE_BYTES : limits.maxArtifactBytes;
    const entry = await readFile(file, maximum, signal, (bytes) => {
      const base = { id: String(entries.length + 1).padStart(3, '0'), filename, bytes };
      switch (filename) {
        case SELLER_KEYSTORE:
          return buildInventoryEntry({ ...base, ...scope.inspect('seller-keystore-v1', bytes) });
        case STEALTH_EXPORT_FILENAMES.master:
          return buildInventoryEntry({ ...base, ...scope.inspect('stealth-master-v1', bytes) });
        case STEALTH_EXPORT_FILENAMES.keypair:
        case STEALTH_EXPORT_FILENAMES.keypairs:
          return buildInventoryEntry({ ...base, ...scope.inspect('stealth-keypair-v1', bytes) });
        case STEALTH_EXPORT_FILENAMES.public:
          return buildInventoryEntry({ ...base, ...scope.inspect('stealth-public-v1', bytes) });
        case 'ghostpay-reconciliation-encrypted.json':
          return buildInventoryEntry({ ...base, ...scope.inspect('reconciliation-vault-v1', bytes) });
        case WALLET_JOURNAL: {
          // Only original downloads reach this branch. Match the bundle codec's default names before binding.
          const name = numberJournals ? `ghostpay-wallet-attempts-${journalFilenames.length + 1}.txt` : filename;
          const bound = buildInventoryEntry({ ...base, filename: name, ...scope.inspect('payment-journal-v1', bytes) });
          // Numbering must not hide a duplicate from the inventory's (filename, digest) check.
          if (numberJournals && entries.some(other => other.kind === bound.kind && other.sha256 === bound.sha256)) invalid();
          journalFilenames.push(bound.filename);
          return bound;
        }
        case SWEEP_BACKUP_FILENAME:
          return buildInventoryEntry({ ...base, ...scope.inspect('sweep-journal-v1', bytes) });
        case 'ghostpay-tags.gpa':
          inspectTagArchiveHeader(bytes);
          return buildInventoryEntry({ ...base, kind: 'tag-archive-v1' });
        default:
          return invalid();
      }
    });
    if (scope.conflicts()) invalid();
    entries.push(entry);
  }
  signal.throwIfAborted();
  const checkPayments = sessionProfile === 'tor-ephemeral' && !entries.some((entry) => entry.kind === 'payment-journal-v1');
  // A portable bundle cannot carry a sweep record file, so refusing there would be a dead end. Its panel warns instead.
  const checkSweeps = target === 'standalone' && sessionProfile === 'tor-ephemeral' &&
    !entries.some((entry) => entry.kind === 'sweep-journal-v1');
  if (checkPayments) await requireClearPaymentJournal(signal, journal);
  if (checkSweeps) await requireClearSweepJournal(signal, sweeps);
  const doc = createBackupInventory({ entries, sessionProfile, createdAt: new Date() });
  // The codec rejects duplicate copies and requires a key backup for the temporary profile.
  if (!verifyBackupInventoryDigests(doc, entries).ok) invalid();
  const sealed = await sealBackupInventory(doc, { passphrase });
  signal.throwIfAborted();
  if (checkPayments) await requireClearPaymentJournal(signal, journal);
  if (checkSweeps) await requireClearSweepJournal(signal, sweeps);
  return { backupInventoryText: sealed, journalFilenames };
}

/* Only a bounded inventory envelope can request a passphrase. The authenticated open rechecks the whole file. */
export async function inspectSavedInventory(file: File, signal: AbortSignal): Promise<void> {
  await readFile(file, limits.maxFileBytes, signal, (bytes) => inspectBackupInventoryHeader(decoder.decode(bytes)));
}

/** The inventory failed to open with this key, so the user sees the reason and not only the generic text. */
export function inspectFailureMessage(error: unknown): MessageDescriptor {
  const key = error instanceof PortableVaultError ? error.translation.key : undefined;
  if (key === 'error.stealthExport.unsupportedVersion' || key === 'error.stealthExport.tooLarge') return { key };
  return { key: 'backupInventory.invalidHeader' };
}

/** Only the journal refusals are specific. Any other failure keeps the generic text, which never echoes a file or an error. */
export function createFailureMessage(error: unknown): MessageDescriptor {
  const key = error instanceof UserFacingError ? error.translation?.key : undefined;
  if (key === 'backupInventory.journalRequired' || key === 'backupInventory.sweepJournalRequired') return { key };
  return { key: 'backupInventory.createFailed' };
}

/** One reason a check does not pass. Codec blockers, plus what the codec leaves to its caller. */
export type BackupCheckBlocker = BackupInventoryBlocker
  | 'journal-unreadable' | 'sweep-journal-unreadable' | 'missing-file' | 'extra-file';

/** Public outcome of a check: no file names, digests or notes. A match never grants permission to wipe. */
export interface BackupCheckResult {
  readonly ok: boolean;
  readonly status: BackupInventoryVerificationStatus;
  readonly blockers: readonly BackupCheckBlocker[];
  readonly counts: { readonly matched: number; readonly missing: number; readonly tampered: number; readonly extra: number };
}

/** Hash one file at a time, including repeated fixed export names. A match never grants permission to wipe. */
export async function compareBackupFiles(
  inventory: File, files: readonly File[], passphrase: string, signal: AbortSignal,
  journal: PaymentJournalProbe = readPaymentJournalState, sweeps: PaymentJournalProbe = readSweepJournalState,
): Promise<BackupCheckResult> {
  if (!files.length || files.length > limits.maxVerifyFiles) invalid();
  const text = await readFile(inventory, limits.maxFileBytes, signal, (bytes) => decoder.decode(bytes));
  const { document } = await openBackupInventory(text, passphrase);
  const scope = sellerFileScope();
  // Seller identity is shared across the inventory. Each history can be for a different chain.
  for (const entry of document.entries) {
    if (entry.metaAddress !== undefined) scope.includeAddress(entry.metaAddress);
  }
  let chainMismatch = false;
  const digests: BackupInventoryFileDigest[] = [];
  for (const file of files) {
    digests.push(await readFile(file, limits.maxArtifactBytes, signal, (bytes) => {
      const digest = { filename: file.name, byteLength: bytes.length, sha256: sha256Hex(bytes) };
      // Only parse authenticated matches. Changed or extra files retain their original diagnostics.
      const matched = document.entries.find(entry => entry.filename === digest.filename &&
        entry.byteLength === digest.byteLength && entry.sha256 === digest.sha256);
      if (matched) {
        const actual = scope.inspect(matched.kind, bytes);
        if (matched.chainId !== undefined && actual.chainId !== undefined && matched.chainId !== actual.chainId) chainMismatch = true;
      }
      return digest;
    }));
  }
  const state = await journalState(journal);
  const sweepState = await journalState(sweeps);
  signal.throwIfAborted();
  const session = getSessionPublic();
  scope.includeSession(session);
  const result = verifyBackupInventoryDigests(document, digests, {
    expectedMetaAddress: session?.metaAddress,
    hasUnresolvedPayments: state.readable && state.unresolved,
    hasUnresolvedSweeps: sweepState.readable && sweepState.unresolved,
  });
  const named: BackupCheckBlocker[] = [...result.blockers];
  if (scope.conflicts() && !named.includes('meta-address-mismatch')) named.push('meta-address-mismatch');
  if (chainMismatch && !named.includes('chain-mismatch')) named.push('chain-mismatch');
  if (!state.readable) named.push('journal-unreadable');
  if (!sweepState.readable) named.push('sweep-journal-unreadable');
  if (result.missing.some((entry) => !entry.required)) named.push('missing-file');
  if (result.extra.length > 0) named.push('extra-file');
  const ok = result.ok && named.length === 0;
  let status = result.status;
  if (status !== 'tampered' && (named.includes('meta-address-mismatch') || named.includes('chain-mismatch'))) status = 'mismatched';
  if (status === 'complete' && !ok) status = 'incomplete';
  return {
    ok, status,
    blockers: named,
    counts: { matched: result.matched.length, missing: result.missing.length, tampered: result.tampered.length, extra: result.extra.length },
  };
}
