import { formatUnits } from './amount.js';
import { ExportError } from './errors.js';
import { assertPlainObject, readOwn, readOwnSlot } from './guards.js';
import { cleanText, neutralizeFormula, quoteField, utf8Length, type InvalidTextPolicy } from './text.js';
import { assertDateFormat, formatTimestamp, type DateFormat } from './time.js';
import {
  DEFAULT_COLUMNS,
  resolveColumns,
  snapshotRow,
  type ColumnSpec,
  type LedgerRow,
  type ResolvedColumn,
} from './types.js';

/** Default hard ceilings for one export. */
export const DEFAULT_MAX_ROWS = 1_000_000;
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CHUNK_CHARS = 64 * 1024;

/** Options shared by all generators. */
export interface ExportOptions {
  /** Columns in output order (default {@link DEFAULT_COLUMNS}). */
  readonly columns?: readonly ColumnSpec[];
  /** Date format for the `timestamp` column (default `iso`, UTC). */
  readonly dateFormat?: DateFormat;
  /** Prepend a UTF-8 BOM so Excel detects the encoding (default false). */
  readonly bom?: boolean;
  /** Record separator: RFC 4180 `crlf` (default) or `lf`. */
  readonly eol?: 'crlf' | 'lf';
  /** Drop trailing fractional zeros (default false: fixed `decimals` digits). */
  readonly trimZeros?: boolean;
  /** Maximum data rows (default 1,000,000). */
  readonly maxRows?: number;
  /** Maximum output size in UTF-8 bytes including BOM (default 64 MiB). */
  readonly maxBytes?: number;
  /** Approximate chunk size in UTF-16 code units (default 65,536). */
  readonly chunkChars?: number;
  /** What to do with control chars / lone surrogates in text (default throw). */
  readonly invalidText?: InvalidTextPolicy;
}

function posInt(v: unknown, def: number, name: string): number {
  const n = v === undefined ? def : v;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) {
    throw new ExportError('INVALID_OPTION', `${name} must be a positive integer`);
  }
  return n;
}

export function validateInvalidTextPolicy(v: unknown): InvalidTextPolicy {
  const p = v === undefined ? 'throw' : v;
  if (p !== 'throw' && p !== 'replace') {
    throw new ExportError('INVALID_OPTION', 'invalidText must be throw or replace');
  }
  return p;
}

export function validateOptionalBoolean(v: unknown, name: string): boolean {
  if (v === undefined) return false;
  if (typeof v !== 'boolean') {
    throw new ExportError('INVALID_OPTION', `${name} must be a boolean`);
  }
  return v;
}

function snapshotFields(
  fields: unknown,
  expectedCount: number | undefined,
  lengthErrorCode: 'INVALID_OPTION' | 'INVALID_ROW',
  rowNo?: number,
): string[] {
  if (!Array.isArray(fields)) {
    throw new ExportError(
      lengthErrorCode,
      expectedCount === undefined
        ? 'header must contain at least one field'
        : 'record has a different field count than the header',
      rowNo,
    );
  }
  let len: number;
  try {
    len = fields.length;
  } catch {
    throw new ExportError(
      lengthErrorCode,
      expectedCount === undefined
        ? 'header must contain at least one field'
        : 'record has a different field count than the header',
      rowNo,
    );
  }
  if (expectedCount === undefined ? len === 0 : len !== expectedCount) {
    throw new ExportError(
      lengthErrorCode,
      expectedCount === undefined
        ? 'header must contain at least one field'
        : 'record has a different field count than the header',
      rowNo,
    );
  }
  const snap: string[] = [];
  for (let i = 0; i < len; i++) {
    const v = readOwnSlot(fields, i, 'INVALID_TEXT', 'expected string text', rowNo);
    if (typeof v !== 'string') {
      throw new ExportError('INVALID_TEXT', 'expected string text', rowNo, i + 1);
    }
    snap.push(v);
  }
  return snap;
}

/**
 * Low-level chunk accumulator enforcing size limits. Shared by the ledger and
 * summary generators, in sync and async flavours.
 *
 * @security Limits are checked before state is mutated or a chunk is released,
 * so a hostile or runaway source cannot make the producer emit unbounded output.
 */
export class ChunkWriter {
  private parts: string[] = [];
  private chars = 0;
  private bytes = 0;
  private rows = 0;
  private started = false;
  private fieldCount: number | undefined;
  readonly eolText: string;
  private readonly maxRows: number;
  private readonly maxBytes: number;
  private readonly chunkChars: number;
  private readonly bom: boolean;

  constructor(o: Pick<ExportOptions, 'maxRows' | 'maxBytes' | 'chunkChars' | 'bom' | 'eol'>) {
    assertPlainObject(o, 'INVALID_OPTION', 'options must be an object');
    const maxRowsRaw = readOwn(o, 'maxRows', 'INVALID_OPTION', 'invalid export options');
    const maxBytesRaw = readOwn(o, 'maxBytes', 'INVALID_OPTION', 'invalid export options');
    const chunkCharsRaw = readOwn(o, 'chunkChars', 'INVALID_OPTION', 'invalid export options');
    const bomRaw = readOwn(o, 'bom', 'INVALID_OPTION', 'invalid export options');
    const eolRaw = readOwn(o, 'eol', 'INVALID_OPTION', 'invalid export options');

    this.maxRows = posInt(maxRowsRaw, DEFAULT_MAX_ROWS, 'maxRows');
    this.maxBytes = posInt(maxBytesRaw, DEFAULT_MAX_BYTES, 'maxBytes');
    this.chunkChars = posInt(chunkCharsRaw, DEFAULT_CHUNK_CHARS, 'chunkChars');
    this.bom = validateOptionalBoolean(bomRaw, 'bom');
    if (eolRaw !== undefined && eolRaw !== 'crlf' && eolRaw !== 'lf') {
      throw new ExportError('INVALID_OPTION', 'eol must be crlf or lf');
    }
    this.eolText = eolRaw === 'lf' ? '\n' : '\r\n';
  }

  private addChecked(text: string, addBytes: number): void {
    this.bytes += addBytes;
    this.parts.push(text);
    this.chars += text.length;
  }

  private take(): string | undefined {
    if (this.chars < this.chunkChars) return undefined;
    return this.flush();
  }

  /** Writes the header record (first call only). */
  header(fields: readonly string[]): string | undefined {
    if (this.started) throw new ExportError('INVALID_OPTION', 'header already written');
    const snap = snapshotFields(fields, undefined, 'INVALID_OPTION');
    const lineText = (this.bom ? '\uFEFF' : '') + this.line(snap);
    const addBytes = utf8Length(lineText);
    if (this.bytes + addBytes > this.maxBytes) throw new ExportError('LIMIT_BYTES', 'export exceeds maxBytes');
    this.started = true;
    this.fieldCount = snap.length;
    this.addChecked(lineText, addBytes);
    return this.take();
  }

  /** Writes one data record; returns a chunk when the buffer is full. */
  row(fields: readonly string[]): string | undefined {
    if (!this.started) throw new ExportError('INVALID_OPTION', 'header must be written first');
    const snap = snapshotFields(fields, this.fieldCount, 'INVALID_ROW', this.rows + 2);
    if (this.rows + 1 > this.maxRows) throw new ExportError('LIMIT_ROWS', 'export exceeds maxRows');
    const lineText = this.line(snap);
    const addBytes = utf8Length(lineText);
    if (this.bytes + addBytes > this.maxBytes) throw new ExportError('LIMIT_BYTES', 'export exceeds maxBytes');
    this.rows++;
    this.addChecked(lineText, addBytes);
    return this.take();
  }

  /** Returns any buffered text (possibly ''). */
  flush(): string {
    const out = this.parts.join('');
    this.parts = [];
    this.chars = 0;
    return out;
  }

  private line(fields: readonly string[]): string {
    // A single empty field must be quoted or the record is indistinguishable from a blank line.
    const force = fields.length === 1 && fields[0] === '';
    const quoted: string[] = [];
    for (let i = 0; i < fields.length; i++) {
      quoted.push(quoteField(fields[i] as string, force));
    }
    return quoted.join(',') + this.eolText;
  }
}

/** Prepared, validated configuration for ledger export. */
export class LedgerEncoder {
  readonly columns: readonly ResolvedColumn[];
  readonly writer: ChunkWriter;
  private readonly dateFormat: DateFormat;
  private readonly trim: boolean;
  private readonly policy: InvalidTextPolicy;
  private n = 0;

  constructor(o: ExportOptions = {}) {
    assertPlainObject(o, 'INVALID_OPTION', 'options must be an object');
    const columnsRaw = readOwn(o, 'columns', 'INVALID_OPTION', 'invalid export options');
    const dateFormatRaw = readOwn(o, 'dateFormat', 'INVALID_OPTION', 'invalid export options');
    const trimRaw = readOwn(o, 'trimZeros', 'INVALID_OPTION', 'invalid export options');
    const policyRaw = readOwn(o, 'invalidText', 'INVALID_OPTION', 'invalid export options');
    const maxRowsRaw = readOwn(o, 'maxRows', 'INVALID_OPTION', 'invalid export options');
    const maxBytesRaw = readOwn(o, 'maxBytes', 'INVALID_OPTION', 'invalid export options');
    const chunkCharsRaw = readOwn(o, 'chunkChars', 'INVALID_OPTION', 'invalid export options');
    const bomRaw = readOwn(o, 'bom', 'INVALID_OPTION', 'invalid export options');
    const eolRaw = readOwn(o, 'eol', 'INVALID_OPTION', 'invalid export options');

    this.columns = resolveColumns((columnsRaw as readonly ColumnSpec[] | undefined) ?? DEFAULT_COLUMNS);
    this.writer = new ChunkWriter({
      ...(maxRowsRaw !== undefined ? { maxRows: maxRowsRaw as number } : {}),
      ...(maxBytesRaw !== undefined ? { maxBytes: maxBytesRaw as number } : {}),
      ...(chunkCharsRaw !== undefined ? { chunkChars: chunkCharsRaw as number } : {}),
      ...(bomRaw !== undefined ? { bom: bomRaw as boolean } : {}),
      ...(eolRaw !== undefined ? { eol: eolRaw as 'crlf' | 'lf' } : {}),
    });
    const df = dateFormatRaw === undefined ? 'iso' : dateFormatRaw;
    assertDateFormat(df);
    this.dateFormat = df;
    this.trim = validateOptionalBoolean(trimRaw, 'trimZeros');
    this.policy = validateInvalidTextPolicy(policyRaw);
  }

  private text(v: string, rowNo: number, col: number): string {
    return neutralizeFormula(cleanText(v, this.policy, rowNo, col));
  }

  headerFields(): string[] {
    const seen = Object.create(null) as Record<string, true>;
    const headers: string[] = [];
    for (let i = 0; i < this.columns.length; i++) {
      const h = this.text(this.columns[i]!.header, 1, i + 1);
      if (Object.hasOwn(seen, h)) {
        throw new ExportError('INVALID_OPTION', 'duplicate column');
      }
      seen[h] = true;
      headers.push(h);
    }
    return headers;
  }

  rowFields(r: LedgerRow): string[] {
    const rowNo = this.n + 2;
    const s = snapshotRow(r, rowNo);
    this.n++;
    return this.columns.map((c, i) => {
      const col = i + 1;
      switch (c.key) {
        case 'id':
          return this.text(s.id, rowNo, col);
        case 'timestamp':
          return formatTimestamp(s.timestampMs, this.dateFormat);
        case 'direction':
          return s.direction;
        case 'chain':
          return this.text(s.chain, rowNo, col);
        case 'asset':
          return this.text(s.asset, rowNo, col);
        case 'decimals':
          return String(s.decimals);
        case 'amount':
          return formatUnits(s.amount, s.decimals, this.trim);
        case 'signed_amount':
          return formatUnits(s.direction === 'out' ? -s.amount : s.amount, s.decimals, this.trim);
        case 'fee':
          return formatUnits(s.fee, s.decimals, this.trim);
        case 'counterparty':
          return this.text(s.counterparty, rowNo, col);
        case 'tx_hash':
          return this.text(s.txHash, rowNo, col);
        case 'memo':
          return this.text(s.memo, rowNo, col);
        case 'status':
          return s.status;
      }
    });
  }
}

function assertSyncIterable(rows: unknown): asserts rows is Iterable<LedgerRow> {
  if (rows === null || (typeof rows !== 'object' && typeof rows !== 'string')) {
    throw new ExportError('INVALID_OPTION', 'rows must be iterable');
  }
  let iter: unknown;
  try {
    iter = (rows as Iterable<LedgerRow>)[Symbol.iterator];
  } catch {
    throw new ExportError('INVALID_OPTION', 'rows must be iterable');
  }
  if (typeof iter !== 'function') {
    throw new ExportError('INVALID_OPTION', 'rows must be iterable');
  }
}

function assertAsyncOrSyncIterable(rows: unknown): asserts rows is AsyncIterable<LedgerRow> | Iterable<LedgerRow> {
  if (rows === null || (typeof rows !== 'object' && typeof rows !== 'string')) {
    throw new ExportError('INVALID_OPTION', 'rows must be iterable');
  }
  const obj = rows as { [Symbol.asyncIterator]?: unknown; [Symbol.iterator]?: unknown };
  let asyncIter: unknown;
  let syncIter: unknown;
  try {
    asyncIter = obj[Symbol.asyncIterator];
    syncIter = obj[Symbol.iterator];
  } catch {
    throw new ExportError('INVALID_OPTION', 'rows must be iterable');
  }
  if (typeof asyncIter !== 'function' && typeof syncIter !== 'function') {
    throw new ExportError('INVALID_OPTION', 'rows must be iterable');
  }
}

/**
 * Streams CSV chunks for `rows`. Memory is bounded by `chunkChars` plus one row.
 *
 * @security Every text cell is validated, formula-neutralised and RFC 4180
 * quoted; numeric cells come only from bigint/number formatting.
 */
export function csvChunks(
  rows: Iterable<LedgerRow>,
  options: ExportOptions = {},
): Generator<string, void, undefined> {
  assertSyncIterable(rows);
  const enc = new LedgerEncoder(options);
  const headers = enc.headerFields();
  return (function* (): Generator<string, void, undefined> {
    const first = enc.writer.header(headers);
    if (first !== undefined) yield first;
    for (const r of rows) {
      const c = enc.writer.row(enc.rowFields(r));
      if (c !== undefined) yield c;
    }
    const rest = enc.writer.flush();
    if (rest !== '') yield rest;
  })();
}

/** Async-iterable variant of {@link csvChunks} (e.g. paged storage reads). */
export function csvChunksAsync(
  rows: AsyncIterable<LedgerRow> | Iterable<LedgerRow>,
  options: ExportOptions = {},
): AsyncGenerator<string, void, undefined> {
  assertAsyncOrSyncIterable(rows);
  const enc = new LedgerEncoder(options);
  const headers = enc.headerFields();
  return (async function* (): AsyncGenerator<string, void, undefined> {
    const first = enc.writer.header(headers);
    if (first !== undefined) yield first;
    for await (const r of rows) {
      const c = enc.writer.row(enc.rowFields(r));
      if (c !== undefined) yield c;
    }
    const rest = enc.writer.flush();
    if (rest !== '') yield rest;
  })();
}

/** Convenience: whole CSV as one string (subject to the same limits). */
export function exportCsv(rows: Iterable<LedgerRow>, options: ExportOptions = {}): string {
  let out = '';
  for (const c of csvChunks(rows, options)) out += c;
  return out;
}
