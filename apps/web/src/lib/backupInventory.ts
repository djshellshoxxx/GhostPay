import { decodeMetaAddress } from '@ghostpay/core-crypto';
import {
  BACKUP_INVENTORY_LIMITS as limits, buildInventoryEntry, checkpointKeyId, createBackupInventory,
  createReconciliationApi, inspectBackupInventoryHeader, inspectTagArchiveHeader, openBackupInventory, sealBackupInventory,
  sha256Hex, verifyBackupInventoryDigests,
  type BackupInventoryEntry, type BackupInventoryFileDigest, type BackupSessionProfile,
} from '@ghostpay/ux-vault/portable';
import { bytesToHex } from '@noble/hashes/utils.js';
import { inspectJournalBackup } from './attemptJournalPortable';
import { MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES } from './duplicateAttemptJournal';
import { validateKeystoreEnvelope } from './keystore';
import { getSessionPublic } from './session';
import { inspectMasterBackup, inspectPaymentKeys, parsePublicRecord, STEALTH_EXPORT_FILENAMES } from './stealthExport';

const { inspectReconciliationEnvelope } = createReconciliationApi();

// Preserve a BOM for the strict parsers. Hash the exact bytes, never a re-encoding of the decoded string.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function invalid(): never { throw new Error('Invalid backup selection'); }

async function readFile<T>(file: File, maximum: number, signal: AbortSignal, consume: (bytes: Uint8Array) => T): Promise<T> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > maximum) invalid();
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
 * Bind locally saved files to a new inventory, without opening any encrypted payload or altering custody.
 * Check each original export's structure before assigning a kind. Reject ambiguous seller sets even in a fresh profile.
 */
export async function createSavedInventory(
  files: readonly File[], sessionProfile: BackupSessionProfile, passphrase: string, signal: AbortSignal,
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
    const entry = await readFile(file, limits.maxArtifactBytes, signal, (bytes) => {
      const filename = file.name;
      const base = { id: String(entries.length + 1).padStart(3, '0'), filename, bytes };
      switch (filename) {
        case 'ghostpay-keystore.json': {
          const { meta } = validateKeystoreEnvelope(decoder.decode(bytes));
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
  const doc = createBackupInventory({ entries, sessionProfile, createdAt: new Date() });
  // The codec rejects duplicate copies and requires a key backup for the temporary profile.
  if (!verifyBackupInventoryDigests(doc, entries).ok) invalid();
  return sealBackupInventory(doc, { passphrase });
}

/* Only a bounded inventory envelope can request a passphrase. The authenticated open rechecks the whole file. */
export async function inspectSavedInventory(file: File, signal: AbortSignal): Promise<void> {
  await readFile(file, limits.maxFileBytes, signal, (bytes) => inspectBackupInventoryHeader(decoder.decode(bytes)));
}

/** Hash one file at a time, including repeated fixed export names. A match never grants permission to wipe. */
export async function compareBackupFiles(
  inventory: File, files: readonly File[], passphrase: string, signal: AbortSignal,
): Promise<boolean> {
  if (!files.length || files.length > limits.maxVerifyFiles) invalid();
  const text = await readFile(inventory, limits.maxFileBytes, signal, (bytes) => decoder.decode(bytes));
  const { document } = await openBackupInventory(text, passphrase);
  const digests: BackupInventoryFileDigest[] = [];
  for (const file of files) {
    digests.push(await readFile(file, limits.maxArtifactBytes, signal, (bytes) =>
      ({ filename: file.name, byteLength: bytes.length, sha256: sha256Hex(bytes) })));
  }
  signal.throwIfAborted();
  const result = verifyBackupInventoryDigests(document, digests, { expectedMetaAddress: getSessionPublic()?.metaAddress });
  return result.ok && result.missing.length === 0 && result.extra.length === 0;
}
