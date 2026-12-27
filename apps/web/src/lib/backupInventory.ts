import { decodeMetaAddress } from '@ghostpay/core-crypto';
import {
  BACKUP_INVENTORY_LIMITS as limits, buildInventoryEntry, checkpointKeyId, createBackupInventory,
  createReconciliationApi, inspectBackupInventoryHeader, inspectTagArchiveHeader, openBackupInventory, PortableVaultError,
  sealBackupInventory, sha256Hex, verifyBackupInventoryDigests,
  type BackupInventoryBlocker, type BackupInventoryEntry, type BackupInventoryFileDigest, type BackupInventoryVerificationStatus,
  type BackupSessionProfile,
} from '@ghostpay/ux-vault/portable';
import { bytesToHex } from '@noble/hashes/utils.js';
import { inspectJournalBackup } from './attemptJournalPortable';
import { readJournalCopies } from './attemptJournalStorage';
import { browserAttemptStorage, diagnoseAttemptJournal, MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES, readAttempts } from './duplicateAttemptJournal';
import { UserFacingError, type MessageDescriptor } from './errors';
import { MAX_KEYSTORE_BYTES, validateKeystoreEnvelope } from './keystore';
import { getSessionPublic } from './session';
import { inspectMasterBackup, inspectPaymentKeys, parsePublicRecord, STEALTH_EXPORT_FILENAMES } from './stealthExport';

const { inspectReconciliationEnvelope } = createReconciliationApi();
const SELLER_KEYSTORE = 'ghostpay-keystore.json';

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
 * Whether the committed database snapshot, the authoritative copy, holds an active payment attempt. The mirror can be
 * absent or empty while the snapshot is not. Throws when the snapshot is not a journal list, so the caller fails closed.
 */
async function snapshotHoldsPayment(previousCount: number): Promise<boolean> {
  const { snapshot } = await readJournalCopies();
  if (snapshot !== undefined && typeof snapshot !== 'string') return invalid();
  // This copy may have changed after the diagnostic. Reuse the bounded journal reader so
  // malformed entries cannot be mistaken for an empty list of pending payments.
  const attempts = readAttempts({ getItem: () => snapshot ?? null, setItem: invalid });
  // A shorter or missing snapshot cannot account for payments seen during the diagnostic.
  if (attempts.length < previousCount) return invalid();
  return attempts.some(attempt => attempt.kind === 'payment');
}

/**
 * Read-only: takes no lock and writes nothing. Outside a browser there is no journal, so nothing is unresolved.
 * Unresolved means an active payment attempt in any copy: the database snapshot, the mirror, the legacy tab copy or
 * a returned hash not yet saved. Dismissed payments are not active, as the journal itself defines.
 */
export async function readPaymentJournalState(): Promise<PaymentJournalState> {
  try {
    if (browserAttemptStorage() === undefined) return { readable: true, unresolved: false };
    // The mirror alone is no proof of completeness: every copy must be readable and fit together first.
    const diagnostic = await diagnoseAttemptJournal();
    if (!diagnostic.complete) return { readable: false, unresolved: false };
    const unresolved = readAttempts().some((attempt) => attempt.kind === 'payment') ||
      await snapshotHoldsPayment(diagnostic.snapshotRecords ?? 0);
    return { readable: true, unresolved };
  } catch {
    return { readable: false, unresolved: false };
  }
}

async function journalState(probe: PaymentJournalProbe): Promise<PaymentJournalState> {
  try { return await probe(); } catch { return { readable: false, unresolved: false }; }
}

/**
 * Bind locally saved files to a new inventory, without opening any encrypted payload or altering custody.
 * Check each original export's structure before assigning a kind. Reject ambiguous seller sets even in a fresh profile.
 */
export async function createSavedInventory(
  files: readonly File[], sessionProfile: BackupSessionProfile, passphrase: string, signal: AbortSignal,
  journal: PaymentJournalProbe = readPaymentJournalState,
): Promise<string> {
  if (!files.length || files.length > limits.maxEntries) invalid();
  const session = getSessionPublic();
  const sellers = new Set<string>();
  const signers = new Set<string>();
  if (session) {
    sellers.add(checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey));
    signers.add(session.signerPublicKey);
  }
  const entries: BackupInventoryEntry[] = [];
  for (const file of files) {
    const filename = file.name;
    const maximum = filename === SELLER_KEYSTORE ? MAX_KEYSTORE_BYTES : limits.maxArtifactBytes;
    const entry = await readFile(file, maximum, signal, (bytes) => {
      const base = { id: String(entries.length + 1).padStart(3, '0'), filename, bytes };
      switch (filename) {
        case SELLER_KEYSTORE: {
          // Spec 18 permits one leading BOM when reading a seller keystore. Spec 19 binds the original bytes.
          const text = decoder.decode(bytes);
          const { meta } = validateKeystoreEnvelope(text.startsWith('\uFEFF') ? text.slice(1) : text);
          signers.add(meta.signer);
          return buildInventoryEntry({ ...base, kind: 'seller-keystore-v1', metaAddress: meta.metaAddress });
        }
        case STEALTH_EXPORT_FILENAMES.master: {
          const { metaAddress } = inspectMasterBackup(decoder.decode(bytes));
          return buildInventoryEntry({ ...base, kind: 'stealth-master-v1', metaAddress });
        }
        case STEALTH_EXPORT_FILENAMES.keypair:
        case STEALTH_EXPORT_FILENAMES.keypairs: {
          const { chainId } = inspectPaymentKeys(decoder.decode(bytes));
          return buildInventoryEntry({ ...base, kind: 'stealth-keypair-v1', chainId });
        }
        case STEALTH_EXPORT_FILENAMES.public: {
          const { chainId } = parsePublicRecord(decoder.decode(bytes));
          return buildInventoryEntry({ ...base, kind: 'stealth-public-v1', chainId });
        }
        case 'ghostpay-reconciliation-encrypted.json': {
          const { chainId, sellerKeyId } = inspectReconciliationEnvelope(decoder.decode(bytes));
          sellers.add(sellerKeyId);
          return buildInventoryEntry({ ...base, kind: 'reconciliation-vault-v1', chainId });
        }
        case 'ghostpay-wallet-attempts.txt':
          inspectJournalBackup(decoder.decode(bytes), MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES);
          return buildInventoryEntry({ ...base, kind: 'payment-journal-v1' });
        case 'ghostpay-tags.gpa':
          inspectTagArchiveHeader(bytes);
          return buildInventoryEntry({ ...base, kind: 'tag-archive-v1' });
        default:
          return invalid();
      }
    });
    if (entry.metaAddress !== undefined) {
      const { spendingPublicKey, viewingPublicKey } = decodeMetaAddress(entry.metaAddress);
      sellers.add(checkpointKeyId(bytesToHex(spendingPublicKey), bytesToHex(viewingPublicKey)));
    }
    if (sellers.size > 1 || signers.size > 1) invalid();
    entries.push(entry);
  }
  signal.throwIfAborted();
  // A temporary session loses its journal when it closes: refuse unless the saved journal file is part of the inventory.
  if (sessionProfile === 'tor-ephemeral' && !entries.some((entry) => entry.kind === 'payment-journal-v1')) {
    const state = await journalState(journal);
    signal.throwIfAborted();
    if (!state.readable || state.unresolved) throw new UserFacingError({ key: 'backupInventory.journalRequired' });
  }
  const doc = createBackupInventory({ entries, sessionProfile, createdAt: new Date() });
  // The codec rejects duplicate copies and requires a key backup for the temporary profile.
  if (!verifyBackupInventoryDigests(doc, entries).ok) invalid();
  return sealBackupInventory(doc, { passphrase });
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

/** Only the journal refusal is specific. Any other failure keeps the generic text, which never echoes a file or an error. */
export function createFailureMessage(error: unknown): MessageDescriptor {
  if (error instanceof UserFacingError && error.translation?.key === 'backupInventory.journalRequired') {
    return { key: 'backupInventory.journalRequired' };
  }
  return { key: 'backupInventory.createFailed' };
}

/**
 * One reason a check does not pass. Codec blockers, plus what the codec leaves to its caller. A sweep journal blocker
 * is not requested: no sweep export exists, so it can never apply.
 */
export type BackupCheckBlocker = Exclude<BackupInventoryBlocker, 'missing-sweep-journal'>
  | 'journal-unreadable' | 'missing-file' | 'extra-file';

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
  journal: PaymentJournalProbe = readPaymentJournalState,
): Promise<BackupCheckResult> {
  if (!files.length || files.length > limits.maxVerifyFiles) invalid();
  const text = await readFile(inventory, limits.maxFileBytes, signal, (bytes) => decoder.decode(bytes));
  const { document } = await openBackupInventory(text, passphrase);
  const digests: BackupInventoryFileDigest[] = [];
  for (const file of files) {
    digests.push(await readFile(file, limits.maxArtifactBytes, signal, (bytes) =>
      ({ filename: file.name, byteLength: bytes.length, sha256: sha256Hex(bytes) })));
  }
  const state = await journalState(journal);
  signal.throwIfAborted();
  const result = verifyBackupInventoryDigests(document, digests, {
    expectedMetaAddress: getSessionPublic()?.metaAddress,
    hasUnresolvedPayments: state.readable && state.unresolved,
  });
  // The codec never reports a sweep blocker unless asked to, and it is not. Any blocker left unnamed still fails the check.
  const blockers = result.blockers.filter((blocker): blocker is Exclude<BackupInventoryBlocker, 'missing-sweep-journal'> =>
    blocker !== 'missing-sweep-journal');
  const named: BackupCheckBlocker[] = [...blockers];
  if (!state.readable) named.push('journal-unreadable');
  if (result.missing.some((entry) => !entry.required)) named.push('missing-file');
  if (result.extra.length > 0) named.push('extra-file');
  const ok = result.ok && named.length === 0;
  return {
    ok,
    status: ok || result.status !== 'complete' ? result.status : 'incomplete',
    blockers: named,
    counts: { matched: result.matched.length, missing: result.missing.length, tampered: result.tampered.length, extra: result.extra.length },
  };
}
