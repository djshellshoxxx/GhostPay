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

/**
 * The raw text of each element of a top-level JSON array, split by structure alone (strings, escapes, bracket depth).
 * One record that the strict JSON parser refuses (a fraction, a repeated key, ...) must cost only itself, never the
 * readable locks beside it, so the text is not parsed whole. Every piece is still judged by the journal's strict
 * decoder. Undefined when the text is not one well-formed array.
 */
function splitArrayItems(text: string): readonly string[] | undefined {
  const open = text.search(/[^ \t\n\r]/);
  if (open < 0 || text[open] !== '[') return undefined;
  const items: string[] = [];
  let from = open + 1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === '}') { if (--depth < 0) return undefined; }
    else if (c === ']' && depth > 0) depth--;
    else if (c === ']') {
      items.push(text.slice(from, i));
      return /^[ \t\n\r]*$/.test(text.slice(i + 1)) ? items : undefined;
    } else if (c === ',' && depth === 0) { items.push(text.slice(from, i)); from = i + 1; }
  }
  return undefined;
}

/** The lock one raw record decodes to, judged by the journal's own strict reader; undefined when it is unreadable. */
function decodeOne(record: string): SweepLock | undefined {
  const probe = memoryStorage();
  try {
    probe.setItem(SWEEP_JOURNAL_KEY, `[${record}]`);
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
  const records = splitArrayItems(raw);
  if (records === undefined) return [];
  const kept = new Map<string, SweepLock>();
  for (const record of records) {
    const lock = decodeOne(record);
    if (lock === undefined) continue;
    const key = `${String(lock.chainId)}:${lock.owner.toLowerCase()}`;
    const have = kept.get(key);
    if (have === undefined || (!isUnresolved(have) && isUnresolved(lock))) kept.set(key, lock);
  }
  // Over the journal cap, the oldest resolved locks make room: they guard nothing. An unresolved lock is never dropped
  // to fit; when the pending ones alone exceed the cap, the writer refuses them and the discard fails closed.
  const all = [...kept.values()];
  let excess = all.length - MAX_SWEEP_ATTEMPTS;
  return all.filter((lock) => {
    if (excess <= 0 || isUnresolved(lock)) return true;
    excess--;
    return false;
  });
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
