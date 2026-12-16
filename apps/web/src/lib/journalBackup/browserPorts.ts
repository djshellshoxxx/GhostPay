import { parseStrictJson } from '@ghostpay/invoice-schema';
import { openJournalBackup } from '../attemptJournalPortable';
import {
  diagnoseAttemptJournal, exportAttemptJournal, importAttemptJournal, readAttempts, readReturnedAttempts, withAttemptJournal,
  type AttemptStorage, type WalletAttempt,
} from '../duplicateAttemptJournal';
import { passphraseProblemMessage } from '../keystore';
import { unionRecords } from './records';
import type { BackupPorts, JournalHealth } from './service';

/** The journal's own `importAttemptJournal` opens a backup with this bound (2 * its byte limit + 3). */
const MAX_PAYLOAD_BYTES = 2 * 100_000 + 3;

const noWrites: AttemptStorage = { getItem: () => null, setItem: () => { throw new Error('read-only'); } };

/** Validates one list with the journal's own record validators, bounds and uniqueness rules. Throws on anything invalid. */
function validated(list: unknown, dismissed: boolean): readonly WalletAttempt[] {
  const text = JSON.stringify(list);
  const records = readAttempts({ ...noWrites, getItem: () => text });
  if (dismissed && records.some((record) => record.kind !== 'payment')) throw new Error('invalid dismissed list');
  return records;
}

function allKnown(records: readonly WalletAttempt[], returned: readonly WalletAttempt[]): readonly WalletAttempt[] {
  const union = unionRecords(records, returned);
  if (union === undefined) throw new Error('journal records conflict');
  return union;
}

export function createBrowserPorts(): BackupPorts {
  return {
    now: () => Date.now(),

    async health(): Promise<JournalHealth> {
      if (typeof window === 'undefined') return 'unavailable';
      const d = await diagnoseAttemptJournal();
      const copies = [d.mirror, d.snapshot, d.legacy];
      if (copies.includes('unavailable')) return 'unavailable';
      return d.complete && !copies.some((status) => status === 'invalid' || status === 'over-limit') ? 'readable' : 'unreadable';
    },

    // The same lock and snapshot the export and every payment admission use: records plus dismissed payments plus hashes
    // this tab received but could not yet save.
    readLive: () => withAttemptJournal((store) => allKnown(readAttempts(store), readReturnedAttempts())),

    readLivePassive: () => Promise.resolve(allKnown(readAttempts(), readReturnedAttempts())),

    // Synchronous, through the store the caller holds the journal lock with: the payment gate's second look.
    readLiveLocked: (storage) => allKnown(readAttempts(storage), readReturnedAttempts()),

    passphraseProblem: passphraseProblemMessage,
    seal: exportAttemptJournal,
    open: (text, passphrase) => openJournalBackup(text, passphrase, MAX_PAYLOAD_BYTES),

    parse(json) {
      const payload = parseStrictJson(json);
      if (!Array.isArray(payload) || payload.length !== 2 || !payload.every(Array.isArray)) throw new Error('invalid journal payload');
      return { active: validated(payload[0], false), dismissed: validated(payload[1], true) };
    },

    merge: importAttemptJournal,
    markerStorage: () => window.localStorage,
    ackStorage: () => window.sessionStorage,
  };
}
