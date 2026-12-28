import type { Hex } from '@ghostpay/chain-adapters';
import type { SweepLock } from './sweep';
import {
  encodeSweepJournal, isUnresolvedSweepLock, MAX_OTHER_HASHES, MAX_SWEEP_ATTEMPTS, parseSweepJournal, sameSweepAttempt, sweepAttemptKey,
  SweepJournalUnavailableError,
} from './sweepAttemptJournal';

/** Larger than the journal cap on purpose: an oversized journal is salvaged, never trusted whole. */
const MAX_SALVAGE_BYTES = 1_000_000;

/**
 * The raw text of each element of a top-level JSON array, split by structure alone (strings, escapes, bracket stack).
 * One record that the strict JSON parser refuses (a fraction, a repeated key, ...) must cost only itself, never the
 * readable locks beside it, so the text is not parsed whole. Every piece is still judged by the journal's strict
 * decoder. A damaged final object cannot revoke earlier, fully delimited records.
 */
function splitArrayItems(text: string): readonly string[] | undefined {
  const open = text.search(/[^ \t\n\r]/);
  const close = text.lastIndexOf(']');
  if (open < 0 || text[open] !== '[' || close <= open || !/^[ \t\n\r]*$/.test(text.slice(close + 1))) return undefined;
  const items: string[] = [];
  let from = open + 1;
  const stack: ('{' | '[')[] = [];
  let openObjects = 0;
  let openArrays = 0;
  let inString = false;
  let escaped = false;
  for (let i = from; i < close; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') { stack.push(c); openObjects++; }
    else if (c === '[') { stack.push(c); openArrays++; }
    else if (c === '}') {
      if (openObjects === 0) return undefined;
      while (stack.length > 0) {
        const top = stack.pop();
        if (top === '{') { openObjects--; break; }
        if (top === '[') openArrays--;
      }
    } else if (c === ']' && stack.length > 0) {
      // Never pop an enclosing '{' for a stray ']' (avoids leaking nested values as siblings).
      if (openArrays > 0) {
        while (stack.length > 0) {
          const top = stack.pop();
          if (top === '[') { openArrays--; break; }
          if (top === '{') openObjects--;
        }
      }
    } else if (c === ']') {
      return undefined; // The outer array ended before the last bracket.
    } else if (c === ',' && stack.length === 0) { items.push(text.slice(from, i)); from = i + 1; }
  }
  // Keep only the prefix already separated at top-level commas if the last object never closed.
  if (inString || openArrays > 0) return undefined;
  if (stack.length === 0) items.push(text.slice(from, close));
  return items;
}

/** The lock one raw record decodes to, judged by the journal's own strict reader; undefined when it is unreadable. */
function decodeOne(record: string): SweepLock | undefined {
  const trimmed = record.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    return parseSweepJournal(`[${trimmed}]`)[0];
  } catch {
    return undefined;
  }
}

/** Combine evidence only where resolving one lock necessarily settles both attempts. */
function combinePending(first: SweepLock, next: SweepLock): SweepLock {
  // A submitted transaction cannot be offered for a new replacement after recovery.
  const [primary, secondary] = first.status !== 'submitted' && next.status === 'submitted' ? [next, first] : [first, next];
  if (primary.nonce === undefined || secondary.nonce === undefined) {
    // A legacy hash-only lock or a relayed order has no replacement list. Keep a returned hash on the same order.
    if (!sameSweepAttempt(primary, secondary)) throw new SweepJournalUnavailableError();
    if (secondary.expectedHash === undefined || primary.expectedHash?.toLowerCase() === secondary.expectedHash.toLowerCase()) return primary;
    if (primary.expectedHash !== undefined) throw new SweepJournalUnavailableError();
    return { ...primary, expectedHash: secondary.expectedHash.toLowerCase() as Hex };
  }
  if (primary.nonce !== secondary.nonce || primary.expectedHash === undefined || secondary.expectedHash === undefined) {
    throw new SweepJournalUnavailableError();
  }
  const primaryHash = primary.expectedHash.toLowerCase() as Hex;
  const hashes = new Set<Hex>([
    ...(primary.otherHashes ?? []).map((h) => h.toLowerCase() as Hex),
    secondary.expectedHash.toLowerCase() as Hex,
    ...(secondary.otherHashes ?? []).map((h) => h.toLowerCase() as Hex),
  ]);
  hashes.delete(primaryHash);
  if (hashes.size > MAX_OTHER_HASHES) throw new SweepJournalUnavailableError();
  return hashes.size === 0 ? primary : { ...primary, otherHashes: [...hashes] };
}

/**
 * Recovery after explicit review applies the journal's strict decoder separately to each readable record.
 * An unreadable array has no separable records. If a copy exceeds the inspection bound or pending attempts
 * cannot share a lock, refuse the write so the authoritative, mirror and legacy copies all remain available.
 */
export function salvageSweepJournal(...copies: readonly (string | null)[]): readonly SweepLock[] {
  const kept = new Map<string, SweepLock>();
  for (const raw of copies) {
    if (raw === null) continue;
    if (raw.length > MAX_SALVAGE_BYTES) throw new SweepJournalUnavailableError();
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
