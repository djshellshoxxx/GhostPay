import { ExportError } from './errors.js';
import { MAX_AMOUNT, assertDecimals } from './amount.js';
import { assertPlainObject, readOwn, readOwnSlot } from './guards.js';
import { assertTimestamp } from './time.js';

/** Settlement status of a ledger row. */
export type LedgerStatus = 'pending' | 'confirmed' | 'failed';
/** Direction relative to the user's wallet. */
export type LedgerDirection = 'in' | 'out';

/**
 * One payment-history row. Amounts are unsigned bigint base units; sign is
 * carried by `direction`. All data is local; nothing here is fetched.
 */
export interface LedgerRow {
  readonly id: string;
  /** Epoch milliseconds (UTC). */
  readonly timestampMs: number;
  readonly direction: LedgerDirection;
  readonly chain: string;
  readonly asset: string;
  readonly decimals: number;
  readonly amount: bigint;
  readonly fee: bigint;
  readonly counterparty: string;
  readonly txHash: string;
  readonly memo: string;
  readonly status: LedgerStatus;
}

/** Column identifiers (CSV header defaults are the snake_case names). */
export type ColumnKey =
  | 'id'
  | 'timestamp'
  | 'direction'
  | 'chain'
  | 'asset'
  | 'decimals'
  | 'amount'
  | 'signed_amount'
  | 'fee'
  | 'counterparty'
  | 'tx_hash'
  | 'memo'
  | 'status';

/** A column key, or a key with a custom header label. */
export type ColumnSpec = ColumnKey | { readonly key: ColumnKey; readonly header: string };

export const ALL_COLUMNS: readonly ColumnKey[] = [
  'id',
  'timestamp',
  'direction',
  'chain',
  'asset',
  'decimals',
  'amount',
  'signed_amount',
  'fee',
  'counterparty',
  'tx_hash',
  'memo',
  'status',
];

/** Default export/import column set (round-trips every LedgerRow field). */
export const DEFAULT_COLUMNS: readonly ColumnSpec[] = [
  'id',
  'timestamp',
  'direction',
  'chain',
  'asset',
  'decimals',
  'amount',
  'fee',
  'counterparty',
  'tx_hash',
  'memo',
  'status',
];

/** Columns generated from validated numbers/bigints; exempt from formula guard. */
export const NUMERIC_COLUMNS: ReadonlySet<ColumnKey> = new Set<ColumnKey>([
  'timestamp',
  'decimals',
  'amount',
  'signed_amount',
  'fee',
]);

export interface ResolvedColumn {
  readonly key: ColumnKey;
  readonly header: string;
}

/** Validates a column list: known keys, no duplicate keys or headers, non-empty. */
export function resolveColumns(specs: readonly ColumnSpec[]): ResolvedColumn[] {
  if (!Array.isArray(specs)) {
    throw new ExportError('INVALID_OPTION', 'columns must contain 1..13 entries');
  }
  let len: number;
  try {
    len = specs.length;
  } catch {
    throw new ExportError('INVALID_OPTION', 'columns must contain 1..13 entries');
  }
  if (len === 0 || len > ALL_COLUMNS.length) {
    throw new ExportError('INVALID_OPTION', 'columns must contain 1..13 entries');
  }
  const keys = Object.create(null) as Record<string, true>;
  const headers = Object.create(null) as Record<string, true>;
  const out: ResolvedColumn[] = [];
  for (let i = 0; i < len; i++) {
    const s = readOwnSlot(specs, i, 'INVALID_OPTION', 'invalid column descriptor');
    let key: unknown;
    let header: unknown;
    if (typeof s === 'string') {
      key = s;
      header = s;
    } else {
      assertPlainObject(s, 'INVALID_OPTION', 'invalid column descriptor');
      key = readOwn(s, 'key', 'INVALID_OPTION', 'invalid column descriptor');
      header = readOwn(s, 'header', 'INVALID_OPTION', 'invalid column descriptor');
    }
    if (typeof key !== 'string' || !(ALL_COLUMNS as readonly string[]).includes(key))
      throw new ExportError('INVALID_OPTION', 'unknown column key');
    if (typeof header !== 'string' || header.length === 0 || header.length > 64)
      throw new ExportError('INVALID_OPTION', 'header must be 1..64 chars');
    if (Object.hasOwn(keys, key) || Object.hasOwn(headers, header))
      throw new ExportError('INVALID_OPTION', 'duplicate column');
    keys[key] = true;
    headers[header] = true;
    out.push({ key: key as ColumnKey, header });
  }
  return out;
}

const DIRECTIONS: readonly string[] = ['in', 'out'];
const STATUSES: readonly string[] = ['pending', 'confirmed', 'failed'];

export function isDirection(v: string): v is LedgerDirection {
  return DIRECTIONS.includes(v);
}
export function isStatus(v: string): v is LedgerStatus {
  return STATUSES.includes(v);
}

/** Validates and snapshots a row once so hostile getters cannot mutate values after checks. */
export function snapshotRow(r: LedgerRow, index: number): LedgerRow {
  const bad = (m: string): never => {
    throw new ExportError('INVALID_ROW', m, index);
  };
  assertPlainObject(r, 'INVALID_ROW', 'row must be an object', index);
  const id = readOwn(r, 'id', 'INVALID_ROW', 'row property access failed', index);
  const timestampMs = readOwn(r, 'timestampMs', 'INVALID_ROW', 'row property access failed', index);
  const direction = readOwn(r, 'direction', 'INVALID_ROW', 'row property access failed', index);
  const chain = readOwn(r, 'chain', 'INVALID_ROW', 'row property access failed', index);
  const asset = readOwn(r, 'asset', 'INVALID_ROW', 'row property access failed', index);
  const decimals = readOwn(r, 'decimals', 'INVALID_ROW', 'row property access failed', index);
  const amount = readOwn(r, 'amount', 'INVALID_ROW', 'row property access failed', index);
  const fee = readOwn(r, 'fee', 'INVALID_ROW', 'row property access failed', index);
  const counterparty = readOwn(r, 'counterparty', 'INVALID_ROW', 'row property access failed', index);
  const txHash = readOwn(r, 'txHash', 'INVALID_ROW', 'row property access failed', index);
  const memo = readOwn(r, 'memo', 'INVALID_ROW', 'row property access failed', index);
  const status = readOwn(r, 'status', 'INVALID_ROW', 'row property access failed', index);

  if (typeof id !== 'string') bad('field id must be a string');
  if (typeof chain !== 'string') bad('field chain must be a string');
  if (typeof asset !== 'string') bad('field asset must be a string');
  if (typeof counterparty !== 'string') bad('field counterparty must be a string');
  if (typeof txHash !== 'string') bad('field txHash must be a string');
  if (typeof memo !== 'string') bad('field memo must be a string');
  const idStr = id as string;
  const assetStr = asset as string;
  if (idStr === '' || assetStr === '') bad('id and asset must be non-empty');
  if (typeof direction !== 'string' || !isDirection(direction)) bad('invalid direction');
  if (typeof status !== 'string' || !isStatus(status)) bad('invalid status');
  if (typeof amount !== 'bigint' || amount < 0n || amount > MAX_AMOUNT)
    bad('amount must be bigint in 0..2^256-1');
  if (typeof fee !== 'bigint' || fee < 0n || fee > MAX_AMOUNT) bad('fee must be bigint in 0..2^256-1');
  try {
    assertDecimals(decimals as number);
    assertTimestamp(timestampMs as number);
  } catch {
    bad('invalid decimals or timestamp');
  }
  const ts = timestampMs as number;
  const dec = decimals as number;
  return {
    id: idStr,
    timestampMs: ts === 0 ? 0 : ts,
    direction: direction as LedgerDirection,
    chain: chain as string,
    asset: assetStr,
    decimals: dec === 0 ? 0 : dec,
    amount: amount as bigint,
    fee: fee as bigint,
    counterparty: counterparty as string,
    txHash: txHash as string,
    memo: memo as string,
    status: status as LedgerStatus,
  };
}

/** Runtime validation of a row (inputs may come from untyped storage). */
export function validateRow(r: LedgerRow, index: number): void {
  snapshotRow(r, index);
}
