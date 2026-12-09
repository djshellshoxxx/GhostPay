import { assertDecimals, formatUnits } from './amount.js';
import {
  ChunkWriter,
  validateInvalidTextPolicy,
  validateOptionalBoolean,
  type ExportOptions,
} from './encoder.js';
import { ExportError } from './errors.js';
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
  if (
    rows === null ||
    (typeof rows !== 'object' && typeof rows !== 'string') ||
    typeof rows[Symbol.iterator] !== 'function'
  ) {
    throw new ExportError('INVALID_OPTION', 'rows must be iterable');
  }
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ExportError('INVALID_OPTION', 'options must be an object');
  }
  let periodRaw: unknown;
  let statusesRaw: unknown;
  let fromMsRaw: unknown;
  let toMsRaw: unknown;
  try {
    periodRaw = options.period;
    statusesRaw = options.statuses;
    fromMsRaw = options.fromMs;
    toMsRaw = options.toMs;
  } catch {
    throw new ExportError('INVALID_OPTION', 'invalid summary options');
  }
  assertPeriod(periodRaw);
  const statusList = statusesRaw === undefined ? ['confirmed'] : statusesRaw;
  if (!Array.isArray(statusList)) {
    throw new ExportError('INVALID_OPTION', 'statuses must be an array');
  }
  const statusSet = new Set<LedgerStatus>();
  for (let idx = 0; idx < statusList.length; idx++) {
    let s: unknown;
    try {
      s = statusList[idx];
    } catch {
      throw new ExportError('INVALID_OPTION', 'unknown status filter');
    }
    if (typeof s !== 'string' || !isStatus(s)) {
      throw new ExportError('INVALID_OPTION', 'unknown status filter');
    }
    statusSet.add(s);
  }
  const fromMs = fromMsRaw as number | undefined;
  const toMs = toMsRaw as number | undefined;
  if (fromMs !== undefined) assertTimestamp(fromMs);
  if (toMs !== undefined) assertTimestamp(toMs);
  const buckets = new Map<string, Acc>();
  const assetDecimals = new Map<string, number>();
  let i = 0;
  for (const rawRow of rows) {
    i++;
    const r = snapshotRow(rawRow, i);
    if (!statusSet.has(r.status)) continue;
    if (fromMs !== undefined && r.timestampMs < fromMs) continue;
    if (toMs !== undefined && r.timestampMs >= toMs) continue;
    const known = assetDecimals.get(r.asset);
    if (known !== undefined && known !== r.decimals) {
      throw new ExportError('SUMMARY_MISMATCH', 'same asset appears with different decimals', i);
    }
    assetDecimals.set(r.asset, r.decimals);
    const period = periodKey(r.timestampMs, periodRaw);
    const key = `${period}\u0000${r.asset}`;
    let a = buckets.get(key);
    if (a === undefined) {
      a = { period, asset: r.asset, decimals: r.decimals, count: 0, received: 0n, sent: 0n, fees: 0n };
      buckets.set(key, a);
    }
    a.count++;
    if (r.direction === 'in') a.received += r.amount;
    else a.sent += r.amount;
    a.fees += r.fee;
  }
  return [...buckets.values()]
    .sort((x, y) => cmp(x.period, y.period) || cmp(x.asset, y.asset))
    .map((a) => ({ ...a, net: a.received - a.sent - a.fees }));
}

function snapshotSummaryLine(l: SummaryLine, index: number): SummaryLine {
  const bad = (m: string): never => {
    throw new ExportError('INVALID_ROW', m, index);
  };
  if (typeof l !== 'object' || l === null || Array.isArray(l)) {
    bad('summary line must be an object');
  }
  let period: unknown;
  let asset: unknown;
  let decimals: unknown;
  let count: unknown;
  let received: unknown;
  let sent: unknown;
  let fees: unknown;
  let net: unknown;
  try {
    period = l.period;
    asset = l.asset;
    decimals = l.decimals;
    count = l.count;
    received = l.received;
    sent = l.sent;
    fees = l.fees;
    net = l.net;
  } catch {
    bad('summary line property access failed');
  }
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
  return {
    period: period as string,
    asset: asset as string,
    decimals: decimals as number,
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
  const m = new Map<string, SummaryLine>();
  for (let i = 0; i < lines.length; i++) {
    let raw: SummaryLine;
    try {
      raw = lines[i] as SummaryLine;
    } catch {
      throw new ExportError('INVALID_ROW', 'summary line access failed', i + 1);
    }
    const l = snapshotSummaryLine(raw, i + 1);
    const p = m.get(l.asset);
    if (p === undefined) {
      m.set(l.asset, {
        period: 'TOTAL',
        asset: l.asset,
        decimals: l.decimals,
        count: l.count,
        received: l.received,
        sent: l.sent,
        fees: l.fees,
        net: l.net,
      });
      continue;
    }
    if (p.decimals !== l.decimals) {
      throw new ExportError('SUMMARY_MISMATCH', 'same asset appears with different decimals', i + 1);
    }
    const received = p.received + l.received;
    const sent = p.sent + l.sent;
    const fees = p.fees + l.fees;
    m.set(l.asset, {
      period: 'TOTAL',
      asset: p.asset,
      decimals: p.decimals,
      count: p.count + l.count,
      received,
      sent,
      fees,
      net: received - sent - fees,
    });
  }
  return [...m.values()].sort((a, b) => cmp(a.asset, b.asset));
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
  const w = new ChunkWriter(options);
  let policyRaw: unknown;
  let trimRaw: unknown;
  try {
    policyRaw = options.invalidText;
    trimRaw = options.trimZeros;
  } catch {
    throw new ExportError('INVALID_OPTION', 'invalid export options');
  }
  const policy = validateInvalidTextPolicy(policyRaw);
  const trim = validateOptionalBoolean(trimRaw, 'trimZeros');
  let out = w.header([...SUMMARY_HEADERS]) ?? '';
  let n = 1;
  for (let i = 0; i < lines.length; i++) {
    n++;
    let raw: SummaryLine;
    try {
      raw = lines[i] as SummaryLine;
    } catch {
      throw new ExportError('INVALID_ROW', 'summary line access failed', i + 1);
    }
    const l = snapshotSummaryLine(raw, i + 1);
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
