import { sha256 } from '@noble/hashes/sha2.js';
import type { WalletAttempt } from '../duplicateAttemptJournal';

/**
 * Pure record logic for the payer-journal backup layer. It mirrors the merge rules of `duplicateAttemptJournal`
 * (which owns them and keeps them private) so a restore can be previewed without touching storage. The journal's own
 * import stays the authority; `records.differential.test.ts` fails when the two drift apart.
 *
 * What a backup can prove is only what its decrypted records say. The v1 portable format has no revision, manifest or
 * inventory: nothing here can show that the backup is complete against state this browser no longer holds.
 */

/** Mirrors the journal's per-record and per-journal bounds. */
export const MAX_RECORDS = 128;
export const MAX_JOURNAL_BYTES = 100_000;
const MAX_REPLACEMENTS = 8;
const FIELDS = ['id', 'key', 'chainId', 'account', 'kind', 'createdAt', 'status', 'hash', 'txDigest', 'nonce', 'replacements'] as const;

export type RecordRelation = 'new' | 'identical' | 'upgrade' | 'kept-existing' | 'merge' | 'conflict';

function canonicalRecord(record: WalletAttempt): string {
  const source = record as unknown as Record<string, unknown>;
  const values = FIELDS.map((field) => {
    const value = source[field];
    return field === 'replacements' && Array.isArray(value) ? [...(value as string[])].sort() : value ?? null;
  });
  return JSON.stringify(values);
}

const sameAction = (a: WalletAttempt, b: WalletAttempt): boolean =>
  a.key === b.key && a.chainId === b.chainId && a.account === b.account && a.kind === b.kind && a.createdAt === b.createdAt;

/** The record a journal merge would keep, or `undefined` when the journal would refuse the pair. */
export function mergeAttempts(current: WalletAttempt, record: WalletAttempt): WalletAttempt | undefined {
  if (canonicalRecord(current) === canonicalRecord(record)) return current;
  if (!sameAction(current, record) || (current.txDigest !== undefined && record.txDigest !== undefined && current.txDigest !== record.txDigest)) return undefined;
  const txDigest = current.txDigest ?? record.txDigest;
  const digestFields = txDigest === undefined ? {} : { txDigest };
  if (record.status === 'unknown') return current.txDigest === undefined && txDigest !== undefined ? { ...current, ...digestFields } : current;
  if (current.status === 'submitted' && record.status === 'submitted' && current.hash === record.hash) {
    if (current.nonce !== undefined && record.nonce !== undefined && current.nonce !== record.nonce) return undefined;
    const nonce = current.nonce ?? record.nonce;
    const replacements = [...new Set([...(current.replacements ?? []), ...(record.replacements ?? [])])];
    if (replacements.length > MAX_REPLACEMENTS) return undefined;
    return {
      ...current,
      ...digestFields,
      ...(nonce === undefined ? {} : { nonce }),
      ...(replacements.length === 0 ? {} : { replacements }),
    };
  }
  if (current.status === 'unknown' && record.status === 'submitted') {
    return record.txDigest === undefined && txDigest !== undefined ? { ...record, ...digestFields } : record;
  }
  return undefined;
}

/** How importing `incoming` into a journal that holds `existing` (or nothing) would change that record. */
export function relateRecords(existing: WalletAttempt | undefined, incoming: WalletAttempt): RecordRelation {
  if (existing === undefined) return 'new';
  const merged = mergeAttempts(existing, incoming);
  if (merged === undefined) return 'conflict';
  const result = canonicalRecord(merged);
  if (result === canonicalRecord(existing)) return canonicalRecord(incoming) === result ? 'identical' : 'kept-existing';
  return result === canonicalRecord(incoming) ? 'upgrade' : 'merge';
}

/** Union by id; `undefined` when any two records for one id conflict. */
export function unionRecords(...lists: readonly (readonly WalletAttempt[])[]): readonly WalletAttempt[] | undefined {
  const byId = new Map<string, WalletAttempt>();
  for (const list of lists) {
    for (const record of list) {
      const current = byId.get(record.id);
      if (current === undefined) { byId.set(record.id, record); continue; }
      const merged = mergeAttempts(current, record);
      if (merged === undefined) return undefined;
      byId.set(record.id, merged);
    }
  }
  return [...byId.values()];
}

export interface MergePreview {
  readonly incoming: number;
  readonly added: number;
  readonly identical: number;
  /** Backup holds evidence the journal lacks (for example a returned hash). */
  readonly upgraded: number;
  /** Journal already holds equal or newer evidence: the backup never overwrites it. */
  readonly keptExisting: number;
  readonly merged: number;
  readonly conflicts: number;
  readonly resultCount: number;
  /** False on a conflict or when the merged journal would exceed the record or byte bound. */
  readonly withinLimits: boolean;
}

/** Predicts, without any storage access, what the journal's own import would do. */
export function previewMerge(live: readonly WalletAttempt[], incoming: readonly WalletAttempt[]): MergePreview {
  const existing = new Map(live.map((record) => [record.id, record]));
  const tally = { added: 0, identical: 0, upgraded: 0, keptExisting: 0, merged: 0, conflicts: 0 };
  for (const record of incoming) {
    switch (relateRecords(existing.get(record.id), record)) {
      case 'new': tally.added += 1; break;
      case 'identical': tally.identical += 1; break;
      case 'upgrade': tally.upgraded += 1; break;
      case 'kept-existing': tally.keptExisting += 1; break;
      case 'merge': tally.merged += 1; break;
      case 'conflict': tally.conflicts += 1; break;
    }
  }
  const result = tally.conflicts === 0 ? unionRecords(live, incoming) : undefined;
  const resultCount = result?.length ?? live.length + tally.added;
  const withinLimits = result !== undefined && result.length <= MAX_RECORDS && JSON.stringify(result).length <= MAX_JOURNAL_BYTES;
  return { incoming: incoming.length, ...tally, resultCount, withinLimits };
}

export interface JournalInventory {
  readonly count: number;
  readonly submitted: number;
  readonly unknown: number;
  /** Largest `createdAt` among the records. The format has no revision counter; this is the only ordering it carries. */
  readonly maxCreatedAt: number;
}

export function inventory(records: readonly WalletAttempt[]): JournalInventory {
  const submitted = records.filter((record) => record.status === 'submitted').length;
  return {
    count: records.length,
    submitted,
    unknown: records.length - submitted,
    maxCreatedAt: records.reduce((max, record) => Math.max(max, record.createdAt), 0),
  };
}

const canonicalBytes = (records: readonly WalletAttempt[]): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(JSON.stringify([...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(canonicalRecord)));
const toHex = (digest: Uint8Array): string => Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** SHA-256 over the canonical, id-sorted evidence. Local comparison only; never transmitted or shown as an identifier. */
export async function fingerprint(records: readonly WalletAttempt[]): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', canonicalBytes(records))));
}

/**
 * The same value as {@link fingerprint}, computed synchronously with the app's existing SHA-256 (`@noble/hashes`). The
 * payment gate re-checks inside the journal lock, where only a synchronous step may run. `records.test.ts` pins that
 * the two never disagree. No new primitive: the digest is the one the asynchronous path already uses.
 */
export function fingerprintSync(records: readonly WalletAttempt[]): string {
  return toHex(sha256(canonicalBytes(records)));
}

export type LiveComparison = 'equal' | 'backup-behind' | 'backup-ahead' | 'diverged';

const covers = (carrier: WalletAttempt | undefined, wanted: WalletAttempt): boolean => {
  if (carrier === undefined) return false;
  const merged = mergeAttempts(carrier, wanted);
  return merged !== undefined && canonicalRecord(merged) === canonicalRecord(carrier);
};

/**
 * Relation of a decrypted backup to the live journal. `equal` is the only result that supports `verified`;
 * `backup-behind` means the journal changed after the backup was taken.
 */
export function compareToLive(live: readonly WalletAttempt[], backup: readonly WalletAttempt[]): LiveComparison {
  const liveById = new Map(live.map((record) => [record.id, record]));
  const backupById = new Map(backup.map((record) => [record.id, record]));
  const backupCoversLive = live.every((record) => covers(backupById.get(record.id), record));
  const liveCoversBackup = backup.every((record) => covers(liveById.get(record.id), record));
  if (backupCoversLive && liveCoversBackup) return 'equal';
  if (backupCoversLive) return 'backup-ahead';
  if (liveCoversBackup) return 'backup-behind';
  return 'diverged';
}
