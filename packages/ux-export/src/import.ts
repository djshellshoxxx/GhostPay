import { assertDecimals, parseUnits } from './amount.js';
import { ExportError } from './errors.js';
import { assertPlainObject, readOwn } from './guards.js';
import { assertRectangular, parseCsv, PARSE_DEFAULTS, type ParseLimits } from './parser.js';
import { unneutralizeFormula } from './text.js';
import { assertDateFormat, parseTimestamp, type DateFormat } from './time.js';
import {
  DEFAULT_COLUMNS,
  isDirection,
  isStatus,
  resolveColumns,
  validateRow,
  type ColumnKey,
  type ColumnSpec,
  type LedgerDirection,
  type LedgerRow,
} from './types.js';

export interface ImportOptions extends ParseLimits {
  /** Expected columns; the header row must match exactly (default {@link DEFAULT_COLUMNS}). */
  readonly columns?: readonly ColumnSpec[];
  /** Date format of the `timestamp` column (default `iso`). */
  readonly dateFormat?: DateFormat;
  /** Decimals per asset, used when there is no `decimals` column. */
  readonly assetDecimals?: ReadonlyMap<string, number>;
  /** Reverse the formula guard on text cells (default true). */
  readonly unneutralize?: boolean;
  /** Reject repeated `id` values (default true). */
  readonly rejectDuplicateIds?: boolean;
}

const mapEntries = Object.getOwnPropertyDescriptor(Map.prototype, 'entries')?.value as (
  this: unknown,
) => IterableIterator<[unknown, unknown]>;
const mapIterProto = Object.getPrototypeOf(new Map().entries()) as object;
const mapIterNext = Object.getOwnPropertyDescriptor(mapIterProto, 'next')?.value as (
  this: unknown,
) => IteratorResult<[unknown, unknown]>;

function snapshotAssetDecimals(raw: unknown): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  const copy = Object.create(null) as Record<string, number>;
  try {
    if (typeof raw !== 'object' || raw === null) {
      throw new ExportError('INVALID_OPTION', 'assetDecimals must be a Map');
    }
    const iter = mapEntries.call(raw);
    for (;;) {
      const step = mapIterNext.call(iter);
      if (step.done) break;
      const [assetKey, dec] = step.value;
      if (typeof assetKey !== 'string') {
        throw new ExportError('INVALID_OPTION', 'assetDecimals keys must be strings');
      }
      assertDecimals(dec as number);
      const d = dec as number;
      copy[assetKey] = d === 0 ? 0 : d;
    }
  } catch (e) {
    if (e instanceof ExportError && e.code === 'INVALID_OPTION') throw e;
    throw new ExportError('INVALID_OPTION', 'assetDecimals must be a Map');
  }
  return copy;
}

/**
 * Strictly parses CSV produced by this package back into ledger rows.
 *
 * Requirements: header equals the configured columns (order and labels);
 * columns `id`, `timestamp`, `asset` and either `amount`+`direction` or
 * `signed_amount`; amounts must fit the asset's decimals exactly.
 * If both `amount` and `signed_amount` appear they must agree.
 *
 * @security Untrusted input. Every cell is validated against a closed grammar
 * (enum, strict decimal, strict UTC date) and the result passes the same
 * `validateRow` as export. Errors carry positions, never cell contents.
 */
export function parseLedgerCsv(text: string, options: ImportOptions = {}): LedgerRow[] {
  assertPlainObject(options, 'INVALID_OPTION', 'options must be an object');
  const columnsRaw = readOwn(options, 'columns', 'INVALID_OPTION', 'invalid import options');
  const dateFormatRaw = readOwn(options, 'dateFormat', 'INVALID_OPTION', 'invalid import options');
  const assetDecimalsRaw = readOwn(options, 'assetDecimals', 'INVALID_OPTION', 'invalid import options');
  const unneutralizeRaw = readOwn(options, 'unneutralize', 'INVALID_OPTION', 'invalid import options');
  const rejectDuplicateIdsRaw = readOwn(options, 'rejectDuplicateIds', 'INVALID_OPTION', 'invalid import options');
  const maxBytesRaw = readOwn(options, 'maxBytes', 'INVALID_OPTION', 'invalid import options');
  const maxRowsRaw = readOwn(options, 'maxRows', 'INVALID_OPTION', 'invalid import options');
  const maxFieldsRaw = readOwn(options, 'maxFields', 'INVALID_OPTION', 'invalid import options');
  const maxFieldCharsRaw = readOwn(options, 'maxFieldChars', 'INVALID_OPTION', 'invalid import options');

  const cols = resolveColumns((columnsRaw as readonly ColumnSpec[] | undefined) ?? DEFAULT_COLUMNS);
  const dateFormat = dateFormatRaw === undefined ? 'iso' : dateFormatRaw;
  assertDateFormat(dateFormat);
  if (unneutralizeRaw !== undefined && typeof unneutralizeRaw !== 'boolean') {
    throw new ExportError('INVALID_OPTION', 'unneutralize must be a boolean');
  }
  if (rejectDuplicateIdsRaw !== undefined && typeof rejectDuplicateIdsRaw !== 'boolean') {
    throw new ExportError('INVALID_OPTION', 'rejectDuplicateIds must be a boolean');
  }
  const un = unneutralizeRaw !== false;
  const rejectDuplicateIds = rejectDuplicateIdsRaw !== false;

  const maxDataRows = maxRowsRaw === undefined ? PARSE_DEFAULTS.maxRows - 1 : maxRowsRaw;
  if (typeof maxDataRows !== 'number' || !Number.isSafeInteger(maxDataRows) || maxDataRows < 1) {
    throw new ExportError('INVALID_OPTION', 'maxRows must be a positive integer');
  }
  const parseMaxRows = maxDataRows === Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : maxDataRows + 1;

  const assetDecimals = snapshotAssetDecimals(assetDecimalsRaw);

  const keys = Object.create(null) as Record<string, true>;
  const colIndex = Object.create(null) as Record<string, number>;
  for (let i = 0; i < cols.length; i++) {
    const k = cols[i]!.key;
    keys[k] = true;
    colIndex[k] = i;
  }
  const hasKey = (k: ColumnKey): boolean => Object.hasOwn(keys, k);
  const need = (k: ColumnKey): void => {
    if (!hasKey(k)) throw new ExportError('INVALID_OPTION', `columns must include ${k}`);
  };
  need('id');
  need('timestamp');
  need('asset');
  if (!hasKey('signed_amount')) {
    need('amount');
    need('direction');
  }
  if (!hasKey('decimals') && assetDecimals === undefined) {
    throw new ExportError('INVALID_OPTION', 'need a decimals column or assetDecimals');
  }

  const limits: ParseLimits = {
    ...(maxBytesRaw !== undefined ? { maxBytes: maxBytesRaw as number } : {}),
    maxRows: parseMaxRows,
    ...(maxFieldsRaw !== undefined ? { maxFields: maxFieldsRaw as number } : {}),
    ...(maxFieldCharsRaw !== undefined ? { maxFieldChars: maxFieldCharsRaw as number } : {}),
  };
  const records = parseCsv(text, limits);
  if (records.length === 0) throw new ExportError('PARSE_HEADER', 'empty input; header row required');
  assertRectangular(records);
  const txt = (s: string): string => (un ? unneutralizeFormula(s) : s);

  const header = records[0] ?? [];
  for (let i = 0; i < cols.length; i++) {
    const c = cols[i]!;
    if (txt(header[i] ?? '') !== c.header)
      throw new ExportError('PARSE_HEADER', 'header does not match columns', 1, i + 1);
  }
  if (header.length !== cols.length)
    throw new ExportError('PARSE_HEADER', 'header has wrong number of columns', 1);

  const seen = Object.create(null) as Record<string, true>;
  const out: LedgerRow[] = [];
  for (let r = 1; r < records.length; r++) {
    const rec = records[r] ?? [];
    const rowNo = r + 1;
    const get = (k: ColumnKey): { v: string; col: number } | undefined => {
      if (!Object.hasOwn(colIndex, k)) return undefined;
      const idx = colIndex[k]!;
      return { v: rec[idx] ?? '', col: idx + 1 };
    };
    const wrap = <T>(k: ColumnKey, f: (v: string) => T): T => {
      const cell = get(k);
      /* c8 ignore next */
      if (cell === undefined) throw new ExportError('PARSE_VALUE', 'missing column', rowNo);
      try {
        return f(cell.v);
      } catch (e) {
        if (e instanceof ExportError) throw new ExportError('PARSE_VALUE', e.message, rowNo, cell.col);
        /* c8 ignore next */
        throw e;
      }
    };
    const fail = (k: ColumnKey, m: string): never => {
      throw new ExportError('PARSE_VALUE', m, rowNo, get(k)?.col);
    };
    const optText = (k: ColumnKey): string => {
      const c = get(k);
      return c === undefined ? '' : txt(c.v);
    };

    const asset = wrap('asset', (v) => txt(v));
    if (asset === '') fail('asset', 'asset must be non-empty');
    const id = wrap('id', (v) => txt(v));
    if (id === '') fail('id', 'id must be non-empty');
    if (rejectDuplicateIds) {
      if (Object.hasOwn(seen, id)) throw new ExportError('PARSE_DUPLICATE', 'duplicate id', rowNo, get('id')?.col);
      seen[id] = true;
    }

    let decimals: number;
    if (hasKey('decimals')) {
      decimals = wrap('decimals', (v) => {
        if (!/^(0|[1-9][0-9]?)$/.test(v))
          throw new ExportError('INVALID_AMOUNT', 'decimals not a plain integer');
        return Number(v);
      });
      const expected =
        assetDecimals !== undefined && Object.hasOwn(assetDecimals, asset) ? assetDecimals[asset] : undefined;
      if (expected !== undefined && expected !== decimals)
        fail('decimals', 'decimals disagree with assetDecimals');
    } else {
      const d =
        assetDecimals !== undefined && Object.hasOwn(assetDecimals, asset) ? assetDecimals[asset] : undefined;
      if (d === undefined) fail('asset', 'no decimals known for asset');
      decimals = d as number;
    }

    let direction: LedgerDirection | undefined;
    if (hasKey('direction')) {
      direction = wrap('direction', (v) => {
        if (!isDirection(v)) throw new ExportError('PARSE_VALUE', 'direction must be in or out');
        return v;
      });
    }
    let amount: bigint | undefined;
    if (hasKey('amount')) amount = wrap('amount', (v) => parseUnits(v, decimals));
    if (hasKey('signed_amount')) {
      const { dir, abs } = wrap('signed_amount', (v) => {
        const neg = v.startsWith('-');
        const a = parseUnits(neg ? v.slice(1) : v, decimals);
        if (neg && a === 0n) throw new ExportError('INVALID_AMOUNT', 'negative zero');
        return { dir: neg ? ('out' as const) : ('in' as const), abs: a };
      });
      // zero amounts carry no sign, so only non-zero amounts can contradict `direction`
      if (direction !== undefined && abs !== 0n && dir !== direction) {
        fail('signed_amount', 'sign disagrees with direction');
      }
      if (amount !== undefined && amount !== abs)
        fail('signed_amount', 'signed_amount disagrees with amount');
      direction ??= dir;
      amount ??= abs;
    }
    /* c8 ignore next */
    if (direction === undefined || amount === undefined)
      throw new ExportError('PARSE_VALUE', 'cannot determine amount', rowNo);

    const fee = hasKey('fee') ? wrap('fee', (v) => parseUnits(v, decimals)) : 0n;
    const timestampMs = wrap('timestamp', (v) => parseTimestamp(v, dateFormat));
    const status = hasKey('status')
      ? wrap('status', (v) => {
          if (!isStatus(v)) throw new ExportError('PARSE_VALUE', 'invalid status');
          return v;
        })
      : 'confirmed';

    const row: LedgerRow = {
      id,
      timestampMs,
      direction,
      chain: optText('chain'),
      asset,
      decimals,
      amount,
      fee,
      counterparty: optText('counterparty'),
      txHash: optText('tx_hash'),
      memo: optText('memo'),
      status,
    };
    validateRow(row, rowNo);
    out.push(row);
  }
  return out;
}
