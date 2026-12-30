import { parseStrictJson } from '@ghostpay/invoice-schema';
import { checkpointKeyId } from '@ghostpay/ux-vault/portable';
import { inspectJournalBackup, journalFileSizeLimit, openJournalBackup, sealJournal, SWEEP_JOURNAL_DOMAIN } from './attemptJournalPortable';
import { UserFacingError } from './errors';
import type { SessionPublic } from './session';
import type { SweepLock } from './sweep';
import { encodeSweepJournal, isUnresolvedSweepLock, parseSweepJournal } from './sweepAttemptJournal';

/*
 * Encrypted file of pending and unresolved sweep locks (GP-1229-S6-SWEEPBACKUP), inventory kind `sweep-journal-v1`.
 * The wallet-attempts envelope under its own domain. The plaintext names the network and the seller session that
 * exported it, and its locks pass the stored sweep journal codec. Restoring merges under the sweep Web Lock
 * (sweepAttemptStore `restore`): the file is opened and checked before that lock is taken.
 */
export const SWEEP_BACKUP_FILENAME = 'ghostpay-sweep-attempts.txt';
const FORMAT = 'ghostpay-sweep-attempts';
const FIELDS = ['chainId', 'format', 'locks', 'seller', 'version'];
// The sweep journal's 32,000-byte cap plus room for the other fields.
const MAX_PLAINTEXT_BYTES = 32_512;
export const MAX_SWEEP_BACKUP_FILE_BYTES = journalFileSizeLimit(MAX_PLAINTEXT_BYTES, SWEEP_JOURNAL_DOMAIN);

/** The seller session and network of a file. It cannot show that each one-time address belongs to that seller. */
export interface SweepBackupScope { readonly seller: string; readonly chainId: number }

export function sweepBackupScope(session: Pick<SessionPublic, 'spendingPublicKey' | 'viewingPublicKey'>, chainId: number): SweepBackupScope {
  return { seller: checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey), chainId };
}

/** Structural check only, for the backup inventory. Opening the file still needs the passphrase. */
export function inspectSweepBackup(text: string): void {
  inspectJournalBackup(text, MAX_PLAINTEXT_BYTES, SWEEP_JOURNAL_DOMAIN);
}

const invalid = (): never => { throw new UserFacingError({ key: 'sweep.backup.invalid' }); };

/** Derives the key before reading the journal, so no sweep lock is held during the KDF. */
export function exportSweepBackup(
  passphrase: string, scope: SweepBackupScope, read: (chainId: number) => Promise<readonly SweepLock[]>,
): Promise<string> {
  return sealJournal(passphrase, async () => {
    const locks = await read(scope.chainId);
    if (locks.length === 0) throw new UserFacingError({ key: 'sweep.backup.none' });
    const stored: unknown = JSON.parse(encodeSweepJournal(locks));
    return JSON.stringify({ format: FORMAT, version: 1, chainId: scope.chainId, seller: scope.seller, locks: stored });
  }, SWEEP_JOURNAL_DOMAIN);
}

/** Returns the file's locks only when it opens, is well formed and matches `scope`. Touches no storage. */
export async function openSweepBackup(file: Blob, passphrase: string, scope: SweepBackupScope): Promise<readonly SweepLock[]> {
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_SWEEP_BACKUP_FILE_BYTES) invalid();
  let payload: unknown;
  try {
    const text = await file.text();
    if (text.length !== file.size) invalid(); // File.text() can drop a BOM from the ASCII envelope.
    payload = parseStrictJson(await openJournalBackup(text, passphrase, MAX_PLAINTEXT_BYTES, SWEEP_JOURNAL_DOMAIN));
  } catch { return invalid(); }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return invalid();
  const fields = payload as Record<string, unknown>;
  if (Object.keys(fields).sort().join() !== FIELDS.join()) invalid();
  const { format, version, chainId, seller, locks } = fields;
  if (format !== FORMAT || version !== 1 || typeof seller !== 'string' || !/^[0-9a-f]{64}$/.test(seller)) invalid();
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0 || !Array.isArray(locks)) invalid();
  let records: readonly SweepLock[] = [];
  try { records = parseSweepJournal(JSON.stringify(locks)); } catch { invalid(); }
  // An export holds only unresolved locks. A resolved record is never restored as pending.
  if (records.length === 0 || !records.every(isUnresolvedSweepLock)) invalid();
  if (seller !== scope.seller) throw new UserFacingError({ key: 'sweep.backup.otherSeller' });
  if (chainId !== scope.chainId || records.some((r) => r.chainId !== chainId)) throw new UserFacingError({ key: 'sweep.backup.otherNetwork' });
  return records;
}

// i18n-use: sweep.backup.invalid sweep.backup.none sweep.backup.otherSeller sweep.backup.otherNetwork
