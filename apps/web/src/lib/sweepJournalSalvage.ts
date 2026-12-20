import type { SweepLock } from './sweep';
import {
  encodeSweepJournal, isUnresolvedSweepLock, MAX_OTHER_HASHES, MAX_SWEEP_ATTEMPTS, parseSweepJournal, sweepAttemptKey,
  SweepJournalUnavailableError,
} from './sweepAttemptJournal';

/** Larger than the journal cap on purpose: an oversized journal is salvaged, never trusted whole. */
const MAX_SALVAGE_BYTES = 1_000_000;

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
  if (!record.trimStart().startsWith('{')) return undefined;
  try {
    return parseSweepJournal(`[${record}]`)[0];
  } catch {
    return undefined;
  }
}

/** A single direct nonce can track several signed transactions. Only one can settle that nonce. */
function combinePending(first: SweepLock, next: SweepLock): SweepLock {
  if (first.nonce === undefined || first.nonce !== next.nonce) return first;
  // The strict decoder requires hashes on direct locks. Do not offer a replacement for a submitted transaction.
  const [primary, secondary] = first.status !== 'submitted' && next.status === 'submitted' ? [next, first] : [first, next];
  if (primary.expectedHash === undefined || secondary.expectedHash === undefined) throw new SweepJournalUnavailableError();
  const hashes = new Set([...(primary.otherHashes ?? []), secondary.expectedHash, ...(secondary.otherHashes ?? [])]);
  hashes.delete(primary.expectedHash);
  if (hashes.size > MAX_OTHER_HASHES) throw new SweepJournalUnavailableError();
  return hashes.size === 0 ? primary : { ...primary, otherHashes: [...hashes] };
}

/**
 * Recovery after explicit review applies the journal's strict decoder separately to each readable record.
 * The normal read path still fails closed. A broken array or oversized copy has no separable records to keep.
 * Retain one pending lock per address and chain, combining same-nonce direct hashes.
 * Different nonces and relayed orders cannot share a lock, so only the first pending lock survives explicit review.
 */
export function salvageSweepJournal(...copies: readonly (string | null)[]): readonly SweepLock[] {
  const kept = new Map<string, SweepLock>();
  for (const raw of copies) {
    if (raw === null || raw.length > MAX_SALVAGE_BYTES) continue;
    for (const record of splitArrayItems(raw) ?? []) {
      const lock = decodeOne(record);
      if (lock === undefined) continue;
      const key = sweepAttemptKey(lock.chainId, lock.owner);
      const have = kept.get(key);
      if (have === undefined || (!isUnresolvedSweepLock(have) && isUnresolvedSweepLock(lock))) kept.set(key, lock);
      else if (isUnresolvedSweepLock(have) && isUnresolvedSweepLock(lock)) kept.set(key, combinePending(have, lock));
    }
  }
  // Over the journal cap, the oldest resolved locks make room: they guard nothing. An unresolved lock is never dropped
  // to fit; when the pending ones alone exceed the cap, the writer refuses them and the discard fails closed.
  const all = [...kept.values()];
  let excess = all.length - MAX_SWEEP_ATTEMPTS;
  return all.filter((lock) => {
    if (excess <= 0 || isUnresolvedSweepLock(lock)) return true;
    excess--;
    return false;
  });
}

/** Encoding uses the same caps and pending-lock protections as the durable journal. */
export const encodeSalvagedJournal = encodeSweepJournal;
