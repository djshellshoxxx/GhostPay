import { parseStrictJson } from '@ghostpay/invoice-schema';
import type { SweepLock } from './sweep';
import {
  MAX_SWEEP_ATTEMPTS, readSweepAttempts, SWEEP_JOURNAL_KEY, SweepJournalUnavailableError, writeSweepAttempt,
  type SweepJournalStorage,
} from './sweepAttemptJournal';

/** Larger than the journal cap on purpose: an oversized journal is salvaged, never trusted whole. */
const MAX_SALVAGE_BYTES = 1_000_000;

const memoryStorage = (): SweepJournalStorage => {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } };
};

/** The lock one raw record decodes to, judged by the journal's own strict reader; undefined when it is unreadable. */
function decodeOne(item: unknown): SweepLock | undefined {
  const probe = memoryStorage();
  try {
    probe.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([item]));
    return readSweepAttempts(probe)[0];
  } catch {
    return undefined;
  }
}

const isUnresolved = (a: SweepLock): boolean => a.status === 'submitted' || a.status === 'unknown-after-handoff';

/**
 * What an explicit "discard the unreadable record" may keep: every record that still passes the journal's strict
 * decoder. Only the unreadable parts go, so the second-sweep guard of every other address survives. Never used on the
 * normal read path (that stays fail closed). Text that is not JSON, not an array or too large to bound has nothing
 * separable to keep. Two records for one address keep the unresolved one (the first when both are), never both.
 */
export function salvageSweepJournal(raw: string | null): readonly SweepLock[] {
  if (raw === null || raw.length > MAX_SALVAGE_BYTES) return [];
  let data: unknown;
  try { data = parseStrictJson(raw); } catch { return []; }
  if (!Array.isArray(data)) return [];
  const kept = new Map<string, SweepLock>();
  for (const item of data) {
    const lock = decodeOne(item);
    if (lock === undefined) continue;
    const key = `${String(lock.chainId)}:${lock.owner.toLowerCase()}`;
    const have = kept.get(key);
    if (have === undefined || (!isUnresolved(have) && isUnresolved(lock))) kept.set(key, lock);
  }
  return [...kept.values()].slice(0, MAX_SWEEP_ATTEMPTS);
}

/**
 * The journal text that holds exactly `locks`, built through the journal's own writer so its size and count rules
 * apply. Throws {@link SweepJournalUnavailableError} when the locks cannot be held (for example, too many unresolved).
 */
export function encodeSalvagedJournal(locks: readonly SweepLock[]): string {
  const probe = memoryStorage();
  for (const lock of locks) writeSweepAttempt(lock, probe);
  const text = probe.getItem(SWEEP_JOURNAL_KEY);
  if (text === null) throw new SweepJournalUnavailableError();
  return text;
}
