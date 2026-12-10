import { assertDecimals, formatUnits } from './amount.js';
import {
  ChunkWriter,
  validateInvalidTextPolicy,
  validateOptionalBoolean,
  type ExportOptions,
} from './encoder.js';
import { ExportError } from './errors.js';
import { assertPlainObject, readOwn, readOwnSlot } from './guards.js';
import { cleanText, neutralizeFormula } from './text.js';
import { assertTimestamp } from './time.js';
import { isStatus, snapshotRow, type LedgerRow, type LedgerStatus } from './types.js';

/** Aggregation bucket size (all UTC). `all` yields one bucket per asset. */
export type SummaryPeriod = 'day' | 'month' | 'quarter' | 'year' | 'all';

function assertPeriod(period: unknown): asserts period is SummaryPeriod {
  if (
    period !== 'day' &&
    period !== 'month' &&
    period !== 'quarter' &&
    period !== 'year' &&
    period !== 'all'
  ) {
    throw new ExportError('INVALID_OPTION', 'unknown summary period');
  }
}

export interface SummaryOptions {
  readonly period: SummaryPeriod;
  /** Statuses to include (default `['confirmed']`). */
  readonly statuses?: readonly LedgerStatus[];
  /** Inclusive lower bound, epoch ms. */
  readonly fromMs?: number;
  /** Exclusive upper bound, epoch ms. */
  readonly toMs?: number;
}

/** Totals for one (period, asset) bucket, all in base units. */
export interface SummaryLine {
  readonly period: string;
  readonly asset: string;
  readonly decimals: number;
  readonly count: number;
  /** Sum of `amount` for direction `in`. */
  readonly received: bigint;
  /** Sum of `amount` for direction `out`. */
  readonly sent: bigint;
  /** Sum of `fee` over all included rows. */
  readonly fees: bigint;
  /** received - sent - fees. May be negative. */
  readonly net: bigint;
}

/** UTC period label for an instant. */
export function periodKey(ms: number, period: SummaryPeriod): string {
  assertTimestamp(ms);
  assertPeriod(period);
  if (period === 'all') return 'ALL';
  const d = new Date(ms);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = d.getUTCMonth();
  if (period === 'year') return y;
  if (period === 'quarter') return `${y}-Q${Math.floor(m / 3) + 1}`;
  const mm = String(m + 1).padStart(2, '0');
  if (period === 'month') return `${y}-${mm}`;
  return `${y}-${mm}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Acc {
  period: string;
  asset: string;
  decimals: number;
  count: number;
  received: bigint;
  sent: bigint;
  fees: bigint;
}

/**
 * Tax-report style totals per (period, asset) using bigint only.
 * Output is sorted by period then asset (code-unit order) so it is deterministic.
 *
 * @security Rows of the same asset with different `decimals` are rejected
 * (`SUMMARY_MISMATCH`) rather than silently mis-scaled and summed.
 */
export function summarize(rows: Iterable<LedgerRow>, options: SummaryOptions): SummaryLine[] {
  if (rows === null || (typeof rows !== 'object' && typeof rows !== 'string')) {
    throw new ExportError('INVALID_OPTION', 'rows must be iterable');
  }
  let iterFn: unknown;
  try {
    iterFn = rows[Symbol.iterator];
  } catch {
    throw new ExportError('INVALID_OPTION', 'rows must be iterable');
  }
  if (typeof iterFn !== 'function') {
    throw new ExportError('INVALID_OPTION', 'rows must be iterable');
  }
  assertPlainObject(options, 'INVALID_OPTION', 'options must be an object');
  const periodRaw = readOwn(options, 'period', 'INVALID_OPTION', 'invalid summary options');
  const statusesRaw = readOwn(options, 'statuses', 'INVALID_OPTION', 'invalid summary options');
  const fromMsRaw = readOwn(options, 'fromMs', 'INVALID_OPTION', 'invalid summary options');
  const toMsRaw = readOwn(options, 'toMs', 'INVALID_OPTION', 'invalid summary options');
  assertPeriod(periodRaw);

  const statusList = statusesRaw === undefined ? ['confirmed'] : statusesRaw;
  if (!Array.isArray(statusList)) {
    throw new ExportError('INVALID_OPTION', 'statuses must be an array');
  }
  let statusLen: number;
  try {
    statusLen = statusList.length;
  } catch {
    throw new ExportError('INVALID_OPTION', 'statuses must be an array');
  }
  const statusSet = Object.create(null) as Record<string, true>;
  for (let idx = 0; idx < statusLen; idx++) {
    const s = readOwnSlot(statusList, idx, 'INVALID_OPTION', 'unknown status filter');
    if (typeof s !== 'string' || !isStatus(s)) {
      throw new ExportError('INVALID_OPTION', 'unknown status filter');
    }
    statusSet[s] = true;
  }
  const fromMs = fromMsRaw as number | undefined;
  const toMs = toMsRaw as number | undefined;
  if (fromMs !== undefined) assertTimestamp(fromMs);
  if (toMs !== undefined) assertTimestamp(toMs);
  const buckets = Object.create(null) as Record<string, Acc>;
  const assetDecimals = Object.create(null) as Record<string, number>;
  let i = 0;
  for (const rawRow of rows) {
    i++;
    const r = snapshotRow(rawRow, i);
    if (!Object.hasOwn(statusSet, r.status)) continue;
    if (fromMs !== undefined && r.timestampMs < fromMs) continue;
    if (toMs !== undefined && r.timestampMs >= toMs) continue;
    if (Object.hasOwn(assetDecimals, r.asset)) {
      if (assetDecimals[r.asset] !== r.decimals) {
        throw new ExportError('SUMMARY_MISMATCH', 'same asset appears with different decimals', i);
      }
    } else {
      assetDecimals[r.asset] = r.decimals;
    }
    const period = periodKey(r.timestampMs, periodRaw);
    const key = `${period}\u0000${r.asset}`;
    let a = Object.hasOwn(buckets, key) ? buckets[key] : undefined;
    if (a === undefined) {
      a = { period, asset: r.asset, decimals: r.decimals, count: 0, received: 0n, sent: 0n, fees: 0n };
      buckets[key] = a;
    }
    a.count++;
    if (r.direction === 'in') a.received += r.amount;
    else a.sent += r.amount;
    a.fees += r.fee;
  }
  return Object.values(buckets)
    .sort((x, y) => cmp(x.period, y.period) || cmp(x.asset, y.asset))
    .map((a) => ({ ...a, net: a.received - a.sent - a.fees }));
}

function snapshotSummaryLine(l: SummaryLine, index: number): SummaryLine {
  const bad = (m: string): never => {
    throw new ExportError('INVALID_ROW', m, index);
  };
  assertPlainObject(l, 'INVALID_ROW', 'summary line must be an object', index);
  const period = readOwn(l, 'period', 'INVALID_ROW', 'summary line property access failed', index);
  const asset = readOwn(l, 'asset', 'INVALID_ROW', 'summary line property access failed', index);
  const decimals = readOwn(l, 'decimals', 'INVALID_ROW', 'summary line property access failed', index);
  const count = readOwn(l, 'count', 'INVALID_ROW', 'summary line property access failed', index);
  const received = readOwn(l, 'received', 'INVALID_ROW', 'summary line property access failed', index);
  const sent = readOwn(l, 'sent', 'INVALID_ROW', 'summary line property access failed', index);
  const fees = readOwn(l, 'fees', 'INVALID_ROW', 'summary line property access failed', index);
  const net = readOwn(l, 'net', 'INVALID_ROW', 'summary line property access failed', index);

  if (typeof period !== 'string' || period === '') bad('period must be a non-empty string');
  if (typeof asset !== 'string' || asset === '') bad('asset must be a non-empty string');
  try {
    assertDecimals(decimals as number);
  } catch {
    bad('invalid decimals');
  }
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    bad('count must be a non-negative integer');
  }
  if (typeof received !== 'bigint' || received < 0n) bad('received must be a non-negative bigint');
  if (typeof sent !== 'bigint' || sent < 0n) bad('sent must be a non-negative bigint');
  if (typeof fees !== 'bigint' || fees < 0n) bad('fees must be a non-negative bigint');
  if (typeof net !== 'bigint') bad('net must be a bigint');
  const rec = received as bigint;
  const snt = sent as bigint;
  const fee = fees as bigint;
  const nt = net as bigint;
  if (nt !== rec - snt - fee) {
    throw new ExportError('SUMMARY_MISMATCH', 'summary line net does not match received - sent - fees', index);
  }
  const cnt = count as number;
  const dec = decimals as number;
  return {
    period: period as string,
    asset: asset as string,
    decimals: dec === 0 ? 0 : dec,
    count: cnt === 0 ? 0 : cnt,
    received: rec,
    sent: snt,
    fees: fee,
    net: nt,
  };
}

/** Collapses period lines into one grand-total line per asset. */
export function totalsPerAsset(lines: readonly SummaryLine[]): SummaryLine[] {
  if (!Array.isArray(lines)) {
    throw new ExportError('INVALID_ROW', 'lines must be an array');
  }
  let len: number;
  try {
    len = lines.length;
  } catch {
    throw new ExportError('INVALID_ROW', 'lines must be an array');
  }
  const m = Object.create(null) as Record<string, SummaryLine>;
  for (let i = 0; i < len; i++) {
    const raw = readOwnSlot(lines, i, 'INVALID_ROW', 'summary line access failed', i + 1);
    const l = snapshotSummaryLine(raw as SummaryLine, i + 1);
    if (!Object.hasOwn(m, l.asset)) {
      m[l.asset] = {
        period: 'TOTAL',
        asset: l.asset,
        decimals: l.decimals,
        count: l.count,
        received: l.received,
        sent: l.sent,
        fees: l.fees,
        net: l.net,
      };
      continue;
    }
    const p = m[l.asset]!;
    if (p.decimals !== l.decimals) {
      throw new ExportError('SUMMARY_MISMATCH', 'same asset appears with different decimals', i + 1);
    }
    const count = p.count + l.count;
    if (!Number.isSafeInteger(count)) {
      throw new ExportError('INVALID_ROW', 'count exceeds safe integer range', i + 1);
    }
    const received = p.received + l.received;
    const sent = p.sent + l.sent;
    const fees = p.fees + l.fees;
    m[l.asset] = {
      period: 'TOTAL',
      asset: p.asset,
      decimals: p.decimals,
      count,
      received,
      sent,
      fees,
      net: received - sent - fees,
    };
  }
  return Object.values(m).sort((a, b) => cmp(a.asset, b.asset));
}

const SUMMARY_HEADERS = ['period', 'asset', 'decimals', 'count', 'received', 'sent', 'fees', 'net'] as const;

/**
 * Renders summary lines as CSV using the same quoting/neutralisation/limits as
 * ledger export. Only `bom`, `eol`, `trimZeros`, limits and `invalidText` apply.
 */
export function summaryToCsv(lines: readonly SummaryLine[], options: ExportOptions = {}): string {
  if (!Array.isArray(lines)) {
    throw new ExportError('INVALID_ROW', 'lines must be an array');
  }
  let len: number;
  try {
    len = lines.length;
  } catch {
    throw new ExportError('INVALID_ROW', 'lines must be an array');
  }
  assertPlainObject(options, 'INVALID_OPTION', 'options must be an object');
  const policyRaw = readOwn(options, 'invalidText', 'INVALID_OPTION', 'invalid export options');
  const trimRaw = readOwn(options, 'trimZeros', 'INVALID_OPTION', 'invalid export options');
  const maxRowsRaw = readOwn(options, 'maxRows', 'INVALID_OPTION', 'invalid export options');
  const maxBytesRaw = readOwn(options, 'maxBytes', 'INVALID_OPTION', 'invalid export options');
  const chunkCharsRaw = readOwn(options, 'chunkChars', 'INVALID_OPTION', 'invalid export options');
  const bomRaw = readOwn(options, 'bom', 'INVALID_OPTION', 'invalid export options');
  const eolRaw = readOwn(options, 'eol', 'INVALID_OPTION', 'invalid export options');

  const w = new ChunkWriter({
    ...(maxRowsRaw !== undefined ? { maxRows: maxRowsRaw as number } : {}),
    ...(maxBytesRaw !== undefined ? { maxBytes: maxBytesRaw as number } : {}),
    ...(chunkCharsRaw !== undefined ? { chunkChars: chunkCharsRaw as number } : {}),
    ...(bomRaw !== undefined ? { bom: bomRaw as boolean } : {}),
    ...(eolRaw !== undefined ? { eol: eolRaw as 'crlf' | 'lf' } : {}),
  });
  const policy = validateInvalidTextPolicy(policyRaw);
  const trim = validateOptionalBoolean(trimRaw, 'trimZeros');
  let out = w.header([...SUMMARY_HEADERS]) ?? '';
  let n = 1;
  for (let i = 0; i < len; i++) {
    n++;
    const raw = readOwnSlot(lines, i, 'INVALID_ROW', 'summary line access failed', i + 1);
    const l = snapshotSummaryLine(raw as SummaryLine, i + 1);
    const f = [
      neutralizeFormula(cleanText(l.period, policy, n, 1)),
      neutralizeFormula(cleanText(l.asset, policy, n, 2)),
      String(l.decimals),
      String(l.count),
      formatUnits(l.received, l.decimals, trim),
      formatUnits(l.sent, l.decimals, trim),
      formatUnits(l.fees, l.decimals, trim),
      formatUnits(l.net, l.decimals, trim),
    ];
    out += w.row(f) ?? '';
  }
  return out + w.flush();
}
