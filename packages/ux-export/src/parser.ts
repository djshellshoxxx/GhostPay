import { ExportError } from './errors.js';
import { assertPlainObject, readOwn, readOwnSlot } from './guards.js';
import { indexOfInvalidText, utf8Length } from './text.js';

/** Hard limits for untrusted CSV input. */
export interface ParseLimits {
  /** Maximum input size in UTF-8 bytes (default 16 MiB). */
  readonly maxBytes?: number;
  /** Maximum records including the header (default 100,001). */
  readonly maxRows?: number;
  /** Maximum fields per record (default 64). */
  readonly maxFields?: number;
  /** Maximum UTF-16 length of any single field (default 8,192). */
  readonly maxFieldChars?: number;
}

export const PARSE_DEFAULTS = {
  maxBytes: 16 * 1024 * 1024,
  maxRows: 100_001,
  maxFields: 64,
  maxFieldChars: 8192,
} as const;

function lim(v: number | undefined, def: number, name: string): number {
  const n = v ?? def;
  if (!Number.isSafeInteger(n) || n < 1)
    throw new ExportError('INVALID_OPTION', `${name} must be a positive integer`);
  return n;
}

/**
 * Strict RFC 4180 parser.
 *
 * Accepted: optional leading BOM, CRLF or LF record separators, optional final
 * separator, quoted fields with `""` escapes and embedded separators/newlines.
 * Rejected (never "repaired"): bare CR, quotes inside unquoted fields, text
 * after a closing quote, unterminated quotes, blank lines, ragged rows,
 * control characters / lone surrogates, and anything over the limits.
 *
 * @security Linear time and memory in the (bounded) input; limits are checked
 * up front (size) and while scanning (rows, fields, field length), so hostile
 * input cannot cause quadratic work or unbounded allocation. No formula
 * evaluation or un-neutralising happens here.
 */
export function parseCsv(text: string, limits: ParseLimits = {}): string[][] {
  assertPlainObject(limits, 'INVALID_OPTION', 'limits must be an object');
  const maxBytesRaw = readOwn(limits, 'maxBytes', 'INVALID_OPTION', 'invalid parse limits');
  const maxRowsRaw = readOwn(limits, 'maxRows', 'INVALID_OPTION', 'invalid parse limits');
  const maxFieldsRaw = readOwn(limits, 'maxFields', 'INVALID_OPTION', 'invalid parse limits');
  const maxFieldCharsRaw = readOwn(limits, 'maxFieldChars', 'INVALID_OPTION', 'invalid parse limits');
  const maxBytes = lim(maxBytesRaw as number | undefined, PARSE_DEFAULTS.maxBytes, 'maxBytes');
  const maxRows = lim(maxRowsRaw as number | undefined, PARSE_DEFAULTS.maxRows, 'maxRows');
  const maxFields = lim(maxFieldsRaw as number | undefined, PARSE_DEFAULTS.maxFields, 'maxFields');
  const maxChars = lim(maxFieldCharsRaw as number | undefined, PARSE_DEFAULTS.maxFieldChars, 'maxFieldChars');

  if (typeof text !== 'string') {
    throw new ExportError('PARSE_SYNTAX', 'CSV input must be a string');
  }

  // Cheap pre-check (length <= utf8Length) avoids scanning absurdly large strings.
  if (text.length > maxBytes || utf8Length(text) > maxBytes) {
    throw new ExportError('LIMIT_BYTES', 'input exceeds maxBytes');
  }
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  // U+FEFF is not matched by invalid-text patterns, so scanning `text` avoids copying up to 16 MiB.
  const bad = indexOfInvalidText(text);
  if (bad !== -1) throw new ExportError('PARSE_SYNTAX', 'control character or unpaired surrogate in input');

  const rows: string[][] = [];
  if (i >= text.length) return rows;
  const unquoted = /[^",\r\n]*/y;
  let row: string[] = [];
  const rowNo = (): number => rows.length + 1;
  const syntax = (m: string, pushed = false): never => {
    throw new ExportError('PARSE_SYNTAX', m, rowNo(), row.length + (pushed ? 0 : 1));
  };

  for (;;) {
    // ---- one field ----
    let value: string;
    let quotedLast: boolean;
    if (text[i] === '"') {
      quotedLast = true;
      i++;
      value = '';
      for (;;) {
        const q = text.indexOf('"', i);
        if (q === -1) syntax('unterminated quoted field');
        if (value.length + (q - i) > maxChars)
          throw new ExportError('LIMIT_FIELD_LENGTH', 'field too long', rowNo(), row.length + 1);
        value += text.slice(i, q);
        if (text[q + 1] === '"') {
          if (value.length + 1 > maxChars && text.indexOf('"', q + 2) !== -1) {
            throw new ExportError('LIMIT_FIELD_LENGTH', 'field too long', rowNo(), row.length + 1);
          }
          value += '"';
          i = q + 2;
        } else {
          i = q + 1;
          break;
        }
      }
    } else {
      quotedLast = false;
      unquoted.lastIndex = i;
      const m = unquoted.exec(text);
      value = m === null ? '' : m[0];
      i += value.length;
      if (value.length > maxChars)
        throw new ExportError('LIMIT_FIELD_LENGTH', 'field too long', rowNo(), row.length + 1);
      if (text[i] === '"') syntax('quote inside unquoted field');
    }
    row.push(value);
    if (row.length > maxFields) throw new ExportError('LIMIT_FIELDS', 'too many fields', rowNo());

    // ---- terminator ----
    const c = text[i];
    if (c === ',') {
      i++;
      continue;
    }
    if (c !== undefined && c !== '\n' && c !== '\r') syntax('unexpected character after closing quote', true);
    if (c === '\r') {
      if (text[i + 1] !== '\n') syntax('bare CR', true);
      i += 2;
    } else if (c === '\n') i++;
    // blank line = a lone unquoted empty field
    if (row.length === 1 && value === '' && !quotedLast) syntax('blank line', true);
    rows.push(row);
    if (rows.length > maxRows) throw new ExportError('LIMIT_ROWS', 'too many rows', rows.length);
    row = [];
    if (c === undefined || i >= text.length) {
      assertRectangular(rows);
      return rows;
    }
  }
}

/** Throws PARSE_RAGGED unless every record is an array with the same field count. */
export function assertRectangular(rows: readonly (readonly string[])[]): void {
  if (!Array.isArray(rows)) {
    throw new ExportError('PARSE_RAGGED', 'rows must be an array');
  }
  const list: readonly unknown[] = rows;
  let len: number;
  try {
    len = list.length;
  } catch {
    throw new ExportError('PARSE_RAGGED', 'rows must be an array');
  }
  if (len === 0) return;
  const first = readOwnSlot(list, 0, 'PARSE_RAGGED', 'record must be an array', 1);
  if (!Array.isArray(first)) {
    throw new ExportError('PARSE_RAGGED', 'record must be an array', 1);
  }
  let w: number;
  try {
    w = first.length;
  } catch {
    throw new ExportError('PARSE_RAGGED', 'record must be an array', 1);
  }
  for (let idx = 0; idx < len; idx++) {
    const r = readOwnSlot(list, idx, 'PARSE_RAGGED', 'record has a different field count than the header', idx + 1);
    if (!Array.isArray(r)) {
      throw new ExportError('PARSE_RAGGED', 'record has a different field count than the header', idx + 1);
    }
    let rLen: number;
    try {
      rLen = r.length;
    } catch {
      throw new ExportError('PARSE_RAGGED', 'record has a different field count than the header', idx + 1);
    }
    if (rLen !== w) {
      throw new ExportError('PARSE_RAGGED', 'record has a different field count than the header', idx + 1);
    }
  }
}
