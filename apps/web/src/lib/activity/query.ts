/**
 * Filter, search and sort over already-mapped {@link ActivityRow}s. Pure and deterministic: same rows and query in any
 * input order give the same output order. It never invents or hides a row silently: rows a filter cannot place (unknown
 * time, unrecorded asset, the other clock) are excluded AND counted, and truncation is reported.
 *
 * Invalid or oversized queries fail closed: no rows, an `issue` code, and no `emptyKind`, so a UI shows the problem
 * rather than "no activity".
 */
import { MAX_ACTIVITY_ROWS, type ActivityDirection, type ActivityPrivacyMode, type ActivityRow, type ActivityStatus } from './types';

/** Longest search text (UTF-16 code units): a 0x-prefixed 32-byte hash is 66; this leaves room for two pasted refs. */
export const MAX_QUERY_TEXT = 130;
/** Longest filter value list. */
export const MAX_FILTER_VALUES = 64;
/** Rows beyond this are refused outright (a result is also capped at {@link MAX_ACTIVITY_ROWS} by default). */
export const MAX_INPUT_ROWS = 100_000;

export interface ActivityQuery {
  readonly directions?: readonly ActivityDirection[];
  /** `native` or lowercase 0x ERC-20 addresses (case-insensitive). Rows with no recorded asset never match. */
  readonly assets?: readonly string[];
  readonly chainIds?: readonly number[];
  readonly statuses?: readonly ActivityStatus[];
  readonly privacyModes?: readonly ActivityPrivacyMode[];
  /** Inclusive unix seconds. Rows with unknown time are excluded and counted. */
  readonly dateRange?: { readonly fromSeconds?: number; readonly toSeconds?: number };
  /** Transaction reference or invoice digest: case-insensitive substring of the hex, optional `0x`. Nothing else. */
  readonly text?: string;
}

export interface QueryOptions {
  /** Default {@link MAX_ACTIVITY_ROWS}. */
  readonly maxRows?: number;
  readonly order?: 'newest-first' | 'oldest-first';
  /** Which clock a date range applies to; `any` (default) uses whichever time the row has. */
  readonly dateClock?: 'any' | 'block' | 'recorded';
}

export type QueryIssue = 'invalid-query' | 'text-too-long' | 'invalid-date-range' | 'invalid-options' | 'invalid-rows' | 'input-too-large';

export interface QueryResult {
  readonly rows: readonly ActivityRow[];
  /** Rows given. */
  readonly totalCount: number;
  /** Rows that matched, before truncation. */
  readonly matchedCount: number;
  /** Why the list is empty; `null` when it is not, or when `issue` explains it. */
  readonly emptyKind: 'empty-history' | 'no-matches' | null;
  /** Matched everything else but have no time, so a date range could not place them. */
  readonly excludedUnknownTime: number;
  /** Matched everything else but have no recorded asset, so an asset filter could not match them. */
  readonly excludedUnknownAsset: number;
  /** Matched everything else but are on the other clock than `dateClock`. */
  readonly excludedOtherClock: number;
  readonly truncated: boolean;
  readonly truncatedCount: number;
  readonly issue: QueryIssue | null;
}

interface Normalized {
  readonly directions: ReadonlySet<string> | undefined;
  readonly assets: ReadonlySet<string> | undefined;
  readonly chainIds: ReadonlySet<number> | undefined;
  readonly statuses: ReadonlySet<string> | undefined;
  readonly privacyModes: ReadonlySet<string> | undefined;
  readonly from: number | undefined;
  readonly to: number | undefined;
  readonly needle: string;
}

type Parsed = { readonly ok: true; readonly query: Normalized } | { readonly ok: false; readonly issue: QueryIssue };

const isArray = (value: unknown): boolean => Array.isArray(value);
const INVALID: Parsed = { ok: false, issue: 'invalid-query' };

/** `undefined` for an absent or empty list (no filter); `null` for a malformed one. */
function list<T>(value: unknown, isItem: (item: unknown) => item is T): readonly T[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_FILTER_VALUES || !value.every(isItem)) return null;
  return value.length === 0 ? undefined : value;
}
const isString = (item: unknown): item is string => typeof item === 'string';
const isNumber = (item: unknown): item is number => typeof item === 'number';
const isBound = (item: unknown): item is number | undefined => item === undefined || (typeof item === 'number' && Number.isFinite(item));

function parseQuery(query: unknown): Parsed {
  try {
    if (query === undefined) return parseQuery({});
    if (typeof query !== 'object' || query === null || Array.isArray(query)) return INVALID;
    const q = query as Record<string, unknown>;
    const directions = list(q['directions'], isString);
    const assets = list(q['assets'], isString);
    const chainIds = list(q['chainIds'], isNumber);
    const statuses = list(q['statuses'], isString);
    const privacyModes = list(q['privacyModes'], isString);
    const text = q['text'];
    const range = q['dateRange'];
    if (directions === null || assets === null || chainIds === null || statuses === null || privacyModes === null) return INVALID;
    if (text !== undefined && typeof text !== 'string') return INVALID;
    if (text !== undefined && text.length > MAX_QUERY_TEXT) return { ok: false, issue: 'text-too-long' };
    let from: number | undefined;
    let to: number | undefined;
    if (range !== undefined) {
      if (typeof range !== 'object' || range === null || Array.isArray(range)) return { ok: false, issue: 'invalid-date-range' };
      const bounds = range as Record<string, unknown>;
      const lo = bounds['fromSeconds'];
      const hi = bounds['toSeconds'];
      if (!isBound(lo) || !isBound(hi) || (lo !== undefined && hi !== undefined && lo > hi)) return { ok: false, issue: 'invalid-date-range' };
      from = lo;
      to = hi;
    }
    const lowered = (text ?? '').trim().toLowerCase();
    return {
      ok: true,
      query: {
        directions: directions === undefined ? undefined : new Set(directions), chainIds: chainIds === undefined ? undefined : new Set(chainIds),
        assets: assets === undefined ? undefined : new Set(assets.map((a) => a.toLowerCase())),
        statuses: statuses === undefined ? undefined : new Set(statuses), privacyModes: privacyModes === undefined ? undefined : new Set(privacyModes),
        from, to, needle: lowered.startsWith('0x') ? lowered.slice(2) : lowered,
      },
    };
  } catch {
    return INVALID;
  }
}

/** Seconds on the unix axis, or `undefined` when the row has no usable time. Block and recorded times share the axis. */
function secondsOf(time: ActivityRow['time']): number | undefined {
  const seconds = time.kind === 'block' ? time.seconds : time.kind === 'recorded' ? Math.floor(time.ms / 1000) : undefined;
  return seconds !== undefined && Number.isFinite(seconds) ? seconds : undefined;
}

const cmp = <T extends string | number>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);
/** Defined before undefined. */
function cmpOptional<T extends string | number>(a: T | undefined, b: T | undefined): number {
  if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? 1 : -1;
  return cmp(a, b);
}

function fingerprint(row: ActivityRow): string {
  const amount = row.amount.kind === 'unknown' ? '-' : row.amount.minorUnits.toString();
  return [row.direction, row.kind, row.status, row.assetKey ?? '', row.amount.kind, amount, row.invoiceRef ?? '', row.privacyMode, row.verification, row.scopeKey].join('|');
}

/**
 * Total order: time (known before unknown; newest first by default), then chain id, transaction reference (absent last),
 * ordinal (absent last), id, and finally the displayed content, so rows that share an id still order the same way
 * whatever order they arrive in.
 */
export function compareActivityRows(a: ActivityRow, b: ActivityRow, order: 'newest-first' | 'oldest-first' = 'newest-first'): number {
  const ta = secondsOf(a.time);
  const tb = secondsOf(b.time);
  if (ta !== tb) {
    if (ta === undefined) return 1;
    if (tb === undefined) return -1;
    return order === 'newest-first' ? cmp(tb, ta) : cmp(ta, tb);
  }
  return cmp(a.chainId, b.chainId) || cmpOptional(a.txRef, b.txRef) || cmpOptional(a.ordinal, b.ordinal) || cmp(a.id, b.id) || cmp(fingerprint(a), fingerprint(b));
}

function refused(issue: QueryIssue, totalCount: number): QueryResult {
  return {
    rows: [], totalCount, matchedCount: 0, emptyKind: null, excludedUnknownTime: 0, excludedUnknownAsset: 0, excludedOtherClock: 0,
    truncated: false, truncatedCount: 0, issue,
  };
}

function matchesText(row: ActivityRow, needle: string): boolean {
  return (row.txRef !== undefined && row.txRef.slice(2).includes(needle)) || (row.invoiceRef !== undefined && row.invoiceRef.slice(2).includes(needle));
}

/**
 * Filters, searches and sorts `rows`. Never mutates its inputs. The query is treated as untrusted.
 *
 * A row is counted in at most one `excluded*` bucket, and only when it passed every other filter, so each count says how
 * many more rows the user would see if that one limitation did not exist. An empty list for a filter means no filter.
 */
export function applyActivityQuery(rows: readonly ActivityRow[], query: ActivityQuery, options: QueryOptions = {}): QueryResult {
  // Callers may pass anything at runtime; the helper keeps `rows` typed afterwards.
  if (!isArray(rows)) return refused('invalid-rows', 0);
  const totalCount = rows.length;
  const { maxRows = MAX_ACTIVITY_ROWS, order = 'newest-first', dateClock = 'any' } = options;
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > MAX_ACTIVITY_ROWS || (order !== 'newest-first' && order !== 'oldest-first') ||
      (dateClock !== 'any' && dateClock !== 'block' && dateClock !== 'recorded')) return refused('invalid-options', totalCount);
  const parsed = parseQuery(query);
  if (!parsed.ok) return refused(parsed.issue, totalCount);
  if (totalCount > MAX_INPUT_ROWS) return refused('input-too-large', totalCount);
  const q = parsed.query;
  const ranged = q.from !== undefined || q.to !== undefined;

  let excludedUnknownTime = 0;
  let excludedUnknownAsset = 0;
  let excludedOtherClock = 0;
  const matched: ActivityRow[] = [];
  for (const row of rows) {
    if (q.directions !== undefined && !q.directions.has(row.direction)) continue;
    if (q.chainIds !== undefined && !q.chainIds.has(row.chainId)) continue;
    if (q.statuses !== undefined && !q.statuses.has(row.status)) continue;
    if (q.privacyModes !== undefined && !q.privacyModes.has(row.privacyMode)) continue;
    if (q.needle !== '' && !matchesText(row, q.needle)) continue;
    if (q.assets !== undefined && (row.assetKey === undefined || !q.assets.has(row.assetKey))) {
      if (row.assetKey === undefined) excludedUnknownAsset += 1;
      continue;
    }
    if (ranged) {
      const seconds = secondsOf(row.time);
      if (seconds === undefined) { excludedUnknownTime += 1; continue; }
      if (dateClock !== 'any' && row.time.kind !== dateClock) { excludedOtherClock += 1; continue; }
      if ((q.from !== undefined && seconds < q.from) || (q.to !== undefined && seconds > q.to)) continue;
    }
    matched.push(row);
  }
  matched.sort((a, b) => compareActivityRows(a, b, order));
  const kept = matched.length > maxRows ? matched.slice(0, maxRows) : matched;
  return {
    rows: kept, totalCount, matchedCount: matched.length,
    emptyKind: totalCount === 0 ? 'empty-history' : matched.length === 0 ? 'no-matches' : null,
    excludedUnknownTime, excludedUnknownAsset, excludedOtherClock,
    truncated: kept.length < matched.length, truncatedCount: matched.length - kept.length, issue: null,
  };
}
