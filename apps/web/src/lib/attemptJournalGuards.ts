// Compact stored form of dismissed payment guards (format 2). Encoding only: the journal validates every decoded record.
//
// A guard keeps each field a later read needs. `key` refuses a second payment. `id`, `chainId`, `account` and
// `createdAt` identify the record when a late hash, another copy or an import is merged into it. `hash`, `txDigest`,
// `nonce` and `replacements` are what a receipt is matched against. Only `kind` (always `payment`) and `status`
// (`submitted` exactly when there is a hash) are implied.
//
// The row is `{"version":2,"guards":[[id,key,chainId,account,createdAt,txDigest,hash,nonce,replacements], ...]}` with
// absent trailing members omitted and `null` for an absent member before a present one. An empty list stays `[]`.
// Builds that predate this format accept only an array of full records, so they refuse the whole journal operation
// instead of admitting a payment without seeing its guard. That holds only while a non-empty list is never an array.
import type { WalletAttempt } from './duplicateAttemptJournal';

const REQUIRED = 5;
const MEMBERS = 9;

export function encodeGuards(records: readonly WalletAttempt[]): string {
  if (records.length === 0) return '[]';
  const guards = records.map((a) => {
    const row = [a.id, a.key, a.chainId, a.account, a.createdAt, a.txDigest, a.hash, a.nonce, a.replacements];
    while (row.length > REQUIRED && row[row.length - 1] === undefined) row.pop();
    return row; // JSON writes the remaining `undefined` members as `null`.
  });
  return JSON.stringify({ version: 2, guards });
}

/** Candidate records of a parsed format 2 row, not yet validated; `undefined` when the shape is not exactly that. */
export function decodeGuards(data: unknown): unknown[] | undefined {
  if (typeof data !== 'object' || data === null || Object.keys(data).length !== 2) return undefined;
  const { version, guards } = data as { readonly version?: unknown; readonly guards?: unknown };
  if (version !== 2 || !Array.isArray(guards)) return undefined;
  const records: unknown[] = [];
  for (const row of guards as readonly unknown[]) {
    if (!Array.isArray(row) || row.length < REQUIRED || row.length > MEMBERS || (row.length > REQUIRED && row[row.length - 1] === null)) {
      return undefined;
    }
    const [id, key, chainId, account, createdAt, txDigest, hash, nonce, replacements] = row as readonly unknown[];
    const optional = Object.fromEntries(Object.entries({ hash, txDigest, nonce, replacements })
      .filter(([, value]) => value !== undefined && value !== null));
    records.push({
      id, key, chainId, account, kind: 'payment', createdAt, status: 'hash' in optional ? 'submitted' : 'unknown', ...optional,
    });
  }
  return records;
}
