import { describe, expect, it } from 'vitest';
import { formatUnits } from './amount.js';
import { ChunkWriter, csvChunks, csvChunksAsync, exportCsv } from './encoder.js';
import { ExportError } from './errors.js';
import { row } from './fixtures.testutil.js';
import { parseLedgerCsv } from './import.js';
import { assertRectangular, parseCsv } from './parser.js';
import { summarize, summaryToCsv, totalsPerAsset, type SummaryLine } from './summary.js';
import {
  cleanText,
  hasInvalidText,
  indexOfInvalidText,
  neutralizeFormula,
  quoteField,
  replaceInvalidText,
  unneutralizeFormula,
  utf8Length,
} from './text.js';
import { formatTimestamp, parseTimestamp } from './time.js';
import { resolveColumns, validateRow, type ColumnSpec, type LedgerRow } from './types.js';

const errorCode = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof ExportError ? e.code : `NON_EXPORT_ERROR:${e instanceof Error ? e.name : typeof e}`;
  }
  return undefined;
};

describe('text formula injection and invalid character hardening', () => {
  it('guards leading LF and Unicode line/paragraph separators and stays bijective', () => {
    for (const s of ['\n=cmd()', '\n', '\u2028=1', '\u2029+1', "'\n=1", "'\u2028@x"]) {
      const guarded = neutralizeFormula(s);
      expect(guarded).toBe(`'${s}`);
      expect(unneutralizeFormula(guarded)).toBe(s);
    }
  });

  it('guards formula triggers hidden behind BOM, invisible/bidi, control, or non-ASCII space prefixes', () => {
    const disguised = [
      '\uFEFF=1+1',
      '\uFEFF\uFEFF+1',
      '\uFEFF-1',
      '\uFEFF@SUM(A1)',
      '\uFEFF\t=1',
      "\uFEFF'=1",
      '\u200B=1',
      '\u2060+1',
      '\u00AD-1',
      '\u202E=1',
      '\u0000=1',
      '\u000B=1',
      '\u0085=1',
      '\u00A0=1',
      '\u3000=1',
    ];
    for (const s of disguised) {
      const guarded = neutralizeFormula(s);
      expect(guarded).toBe(`'${s}`);
      expect(unneutralizeFormula(guarded)).toBe(s);
    }
    // Preserves existing contract for ASCII space and benign BOM-prefixed headers/text.
    expect(neutralizeFormula(' =x')).toBe(' =x');
    expect(neutralizeFormula('\uFEFFAmount')).toBe('\uFEFFAmount');
    expect(unneutralizeFormula(' =x')).toBe(' =x');
    expect(unneutralizeFormula('\uFEFFAmount')).toBe('\uFEFFAmount');
  });

  it('quotes U+2028 and U+2029 so CSV line separators cannot break unquoted fields', () => {
    expect(quoteField('a\u2028b')).toBe('"a\u2028b"');
    expect(quoteField('a\u2029b')).toBe('"a\u2029b"');
    expect(parseCsv(quoteField('a\u2028=cmd()'))).toEqual([['a\u2028=cmd()']]);
    expect(parseCsv(quoteField('a\u2029b'))).toEqual([['a\u2029b']]);
  });

  it('rejects C1 controls and bidi controls in text validation and CSV parsing', () => {
    const samples = ['a\u0080b', 'a\u0085b', 'a\u009Bb', 'a\u009Fb', 'a\u061Cb', 'a\u200Eb', 'a\u200Fb', 'a\u202Ab', 'a\u202Eb', 'a\u2066b', 'a\u2069b'];
    for (const s of samples) {
      expect(hasInvalidText(s)).toBe(true);
      expect(indexOfInvalidText(s)).toBe(1);
      expect(replaceInvalidText(s)).toBe('a\uFFFDb');
      expect(errorCode(() => cleanText(s, 'throw', 1, 1))).toBe('INVALID_TEXT');
      expect(errorCode(() => exportCsv([row({ memo: s })]))).toBe('INVALID_TEXT');
      expect(errorCode(() => parseCsv(s))).toBe('PARSE_SYNTAX');
      expect(exportCsv([row({ memo: s })], { columns: ['memo'], invalidText: 'replace' })).toBe('memo\r\na\uFFFDb\r\n');
    }
  });

  it('rejects non-string runtime inputs to text helpers with INVALID_TEXT', () => {
    for (const bad of [null, undefined, 123, {}, ['a']]) {
      expect(errorCode(() => hasInvalidText(bad as never))).toBe('INVALID_TEXT');
      expect(errorCode(() => indexOfInvalidText(bad as never))).toBe('INVALID_TEXT');
      expect(errorCode(() => replaceInvalidText(bad as never))).toBe('INVALID_TEXT');
      expect(errorCode(() => neutralizeFormula(bad as never))).toBe('INVALID_TEXT');
      expect(errorCode(() => unneutralizeFormula(bad as never))).toBe('INVALID_TEXT');
      expect(errorCode(() => quoteField(bad as never))).toBe('INVALID_TEXT');
      expect(errorCode(() => utf8Length(bad as never))).toBe('INVALID_TEXT');
      expect(errorCode(() => cleanText(bad as never, 'throw', 1, 1))).toBe('INVALID_TEXT');
    }
  });
});

describe('amount and time runtime validation hardening', () => {
  it('formatUnits rejects non-bigint values with INVALID_AMOUNT', () => {
    for (const bad of [1.5, NaN, Infinity, -Infinity, -0, 0, '123', null, undefined, { toString: () => '1' }]) {
      expect(errorCode(() => formatUnits(bad as never, 6))).toBe('INVALID_AMOUNT');
    }
  });

  it('parseTimestamp rejects non-string inputs with INVALID_DATE', () => {
    expect(errorCode(() => parseTimestamp(1704164645 as never, 'unix'))).toBe('INVALID_DATE');
    expect(errorCode(() => parseTimestamp(['2024-01-01'] as never, 'date'))).toBe('INVALID_DATE');
    expect(errorCode(() => parseTimestamp({ toString: () => '2024-01-01T00:00:00Z' } as never, 'iso'))).toBe('INVALID_DATE');
    expect(errorCode(() => parseTimestamp(null as never))).toBe('INVALID_DATE');
  });

  it('formatTimestamp and parseTimestamp reject unknown date formats with INVALID_OPTION', () => {
    for (const fmt of ['local', 'ISO', '', null, 123]) {
      expect(errorCode(() => formatTimestamp(0, fmt as never))).toBe('INVALID_OPTION');
      expect(errorCode(() => parseTimestamp('1970-01-01T00:00:00Z', fmt as never))).toBe('INVALID_OPTION');
    }
  });
});

describe('row validation, TOCTOU getters, options, and ChunkWriter hardening', () => {
  it('validateRow rejects null, primitives, arrays, and throwing getters with INVALID_ROW', () => {
    for (const bad of [null, undefined, 42, 'row', []]) {
      expect(errorCode(() => validateRow(bad as never, 3))).toBe('INVALID_ROW');
    }
    const throwing = {
      ...row(),
      get memo(): string {
        throw new Error('hostile getter');
      },
    };
    expect(errorCode(() => validateRow(throwing, 2))).toBe('INVALID_ROW');
  });

  it('exportCsv and summarize read row properties once to prevent TOCTOU getter mutation', () => {
    let amountCalls = 0;
    const base = row({ amount: 100n, decimals: 6 });
    const mutating: LedgerRow = {
      ...base,
      get amount(): bigint {
        amountCalls++;
        return amountCalls === 1 ? 100n : -1n;
      },
    };
    const csv = exportCsv([mutating], { columns: ['id', 'amount'] });
    expect(csv).toBe('id,amount\r\ntx-0001,0.000100\r\n');

    let assetCalls = 0;
    const mutatingAsset: LedgerRow = {
      ...row({ asset: 'USDC', amount: 500n }),
      get asset(): string {
        assetCalls++;
        return assetCalls === 1 ? 'USDC' : 'HIJACK';
      },
    };
    const lines = summarize([mutatingAsset], { period: 'all' });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.asset).toBe('USDC');
  });

  it('resolveColumns rejects throwing getters in column descriptors with INVALID_OPTION', () => {
    const badDesc = {
      get key(): never {
        throw new Error('boom');
      },
      header: 'id',
    } as unknown as ColumnSpec;
    expect(errorCode(() => resolveColumns([badDesc]))).toBe('INVALID_OPTION');

    const sparseWithGetter = new Array<ColumnSpec>(1);
    Object.defineProperty(sparseWithGetter, 0, {
      get() {
        throw new Error('boom');
      },
    });
    expect(errorCode(() => resolveColumns(sparseWithGetter))).toBe('INVALID_OPTION');
  });

  it('rejects null/invalid export options and non-iterable rows with INVALID_OPTION', async () => {
    expect(errorCode(() => exportCsv([row()], null as never))).toBe('INVALID_OPTION');
    expect(errorCode(() => exportCsv([], { dateFormat: 'utc' as never }))).toBe('INVALID_OPTION');
    expect(errorCode(() => exportCsv([], { eol: 'cr' as never }))).toBe('INVALID_OPTION');
    expect(errorCode(() => exportCsv([], { invalidText: 'ignore' as never }))).toBe('INVALID_OPTION');
    expect(errorCode(() => exportCsv([], { bom: 'true' as never }))).toBe('INVALID_OPTION');
    expect(errorCode(() => exportCsv([], { trimZeros: 1 as never }))).toBe('INVALID_OPTION');
    expect(errorCode(() => exportCsv(null as never))).toBe('INVALID_OPTION');
    expect(errorCode(() => [...csvChunks(123 as never)])).toBe('INVALID_OPTION');
    await expect(
      (async () => {
        for await (const c of csvChunksAsync(null as never)) void c;
      })(),
    ).rejects.toMatchObject({ code: 'INVALID_OPTION' });
  });

  it('rejects duplicate headers produced by invalidText replace mode', () => {
    expect(
      errorCode(() =>
        exportCsv([], {
          columns: [
            { key: 'id', header: 'dup\u0001' },
            { key: 'memo', header: 'dup\u0002' },
          ],
          invalidText: 'replace',
        }),
      ),
    ).toBe('INVALID_OPTION');
  });

  it('ChunkWriter validates fields and stays atomic when limits trip', () => {
    const wEmpty = new ChunkWriter({});
    expect(errorCode(() => wEmpty.header([]))).toBe('INVALID_OPTION');

    const wRagged = new ChunkWriter({});
    wRagged.header(['a', 'b']);
    expect(errorCode(() => wRagged.row(['1']))).toBe('INVALID_ROW');
    expect(errorCode(() => wRagged.row(['1', null as never]))).toBe('INVALID_TEXT');

    const wBom = new ChunkWriter({ bom: true, maxBytes: 2 });
    expect(errorCode(() => wBom.header(['a']))).toBe('LIMIT_BYTES');
    expect(wBom.flush()).toBe('');

    const wRowLimit = new ChunkWriter({ maxRows: 1, eol: 'lf' });
    wRowLimit.header(['id']);
    wRowLimit.row(['1']);
    expect(errorCode(() => wRowLimit.row(['2']))).toBe('LIMIT_ROWS');
    expect(wRowLimit.flush()).toBe('id\n1\n');
  });
});

describe('parser and importer security hardening', () => {
  it('parseCsv rejects non-string input and invalid limits objects safely', () => {
    for (const bad of [null, undefined, 123, ['a,b'], { toString: () => 'a,b' }]) {
      expect(errorCode(() => parseCsv(bad as never))).toBe('PARSE_SYNTAX');
    }
    expect(errorCode(() => parseCsv('a', null as never))).toBe('INVALID_OPTION');
    expect(errorCode(() => parseCsv('a', [] as never))).toBe('INVALID_OPTION');
  });

  it('assertRectangular rejects sparse and malformed row arrays', () => {
    const sparse = new Array<string[]>(2);
    sparse[0] = ['a'];
    expect(errorCode(() => assertRectangular(sparse))).toBe('PARSE_RAGGED');
    expect(errorCode(() => assertRectangular([['a'], null as never]))).toBe('PARSE_RAGGED');
    expect(errorCode(() => assertRectangular(null as never))).toBe('PARSE_RAGGED');
  });

  it('parseLedgerCsv rejects maxRows: 0 and invalid options even on header-only CSV', () => {
    const headerOnly = exportCsv([]);
    expect(errorCode(() => parseLedgerCsv(headerOnly, { maxRows: 0 }))).toBe('INVALID_OPTION');
    expect(errorCode(() => parseLedgerCsv(exportCsv([row()]), { maxRows: 0 }))).toBe('INVALID_OPTION');
    expect(parseLedgerCsv(headerOnly, { maxRows: Number.MAX_SAFE_INTEGER })).toEqual([]);
    expect(errorCode(() => parseLedgerCsv(headerOnly, null as never))).toBe('INVALID_OPTION');
    expect(errorCode(() => parseLedgerCsv(headerOnly, { dateFormat: 'bad' as never }))).toBe('INVALID_OPTION');
    expect(errorCode(() => parseLedgerCsv(headerOnly, { unneutralize: 'false' as never }))).toBe('INVALID_OPTION');
    expect(errorCode(() => parseLedgerCsv(headerOnly, { rejectDuplicateIds: 0 as never }))).toBe('INVALID_OPTION');
    expect(errorCode(() => parseLedgerCsv(headerOnly, { assetDecimals: { USDC: 6 } as never }))).toBe('INVALID_OPTION');
    expect(errorCode(() => parseLedgerCsv(headerOnly, { assetDecimals: new Map([['USDC', 99]]) }))).toBe('INVALID_OPTION');
    expect(errorCode(() => parseLedgerCsv(headerOnly, { assetDecimals: new Map([['USDC', NaN]]) }))).toBe('INVALID_OPTION');
  });

  it('parseLedgerCsv snapshots assetDecimals and resists prototype-pollution payloads', () => {
    const columns = ['id', 'timestamp', 'asset', 'amount', 'direction'] as const;
    const r = row({
      id: '__proto__',
      asset: 'constructor',
      chain: 'prototype',
      memo: '{"__proto__":{"polluted":true}}',
    });
    const csv = exportCsv([r], { columns });
    const map = new Map<string, number>([['constructor', 6]]);
    const back = parseLedgerCsv(csv, { columns, assetDecimals: map });
    expect(back[0]?.id).toBe('__proto__');
    expect(back[0]?.asset).toBe('constructor');
    expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});

describe('summary hardening', () => {
  it('summarize rejects null options, non-array statuses, and non-iterable rows', () => {
    expect(errorCode(() => summarize([], null as never))).toBe('INVALID_OPTION');
    expect(errorCode(() => summarize([], { period: 'all', statuses: 'confirmed' as never }))).toBe('INVALID_OPTION');
    expect(errorCode(() => summarize([], { period: 'all', statuses: 123 as never }))).toBe('INVALID_OPTION');
    expect(errorCode(() => summarize(null as never, { period: 'all' }))).toBe('INVALID_OPTION');
  });

  it('totalsPerAsset validates inputs, enforces net conservation, and drops extra properties', () => {
    expect(errorCode(() => totalsPerAsset(null as never))).toBe('INVALID_ROW');
    const sparse = new Array<SummaryLine>(1);
    expect(errorCode(() => totalsPerAsset(sparse))).toBe('INVALID_ROW');

    const badCount: SummaryLine = {
      period: '2024',
      asset: 'USDC',
      decimals: 6,
      count: -1,
      received: 0n,
      sent: 0n,
      fees: 0n,
      net: 0n,
    };
    expect(errorCode(() => totalsPerAsset([badCount]))).toBe('INVALID_ROW');

    const badNet: SummaryLine = {
      period: '2024',
      asset: 'USDC',
      decimals: 6,
      count: 1,
      received: 10n,
      sent: 2n,
      fees: 1n,
      net: 999n,
    };
    expect(errorCode(() => totalsPerAsset([badNet]))).toBe('SUMMARY_MISMATCH');

    const polluted = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    Object.assign(polluted, {
      period: '2024',
      asset: 'USDC',
      decimals: 6,
      count: 1,
      received: 10n,
      sent: 2n,
      fees: 1n,
      net: 7n,
      extra: 'leak',
    });
    const out = totalsPerAsset([polluted as unknown as SummaryLine]);
    expect(Object.keys(out[0] ?? {})).toEqual(['period', 'asset', 'decimals', 'count', 'received', 'sent', 'fees', 'net']);
    expect((out[0] as unknown as Record<string, unknown>)['extra']).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('summaryToCsv rejects invalid lines, formula-injected count, and invalid options', () => {
    expect(errorCode(() => summaryToCsv(null as never))).toBe('INVALID_ROW');
    expect(errorCode(() => summaryToCsv([], null as never))).toBe('INVALID_OPTION');
    expect(errorCode(() => summaryToCsv([], { eol: 'cr' as never }))).toBe('INVALID_OPTION');
    const formulaCount = {
      period: '2024',
      asset: 'USDC',
      decimals: 6,
      count: '=HYPERLINK("x")' as unknown as number,
      received: 0n,
      sent: 0n,
      fees: 0n,
      net: 0n,
    };
    expect(errorCode(() => summaryToCsv([formulaCount]))).toBe('INVALID_ROW');
    const badNet: SummaryLine = {
      period: '2024',
      asset: 'USDC',
      decimals: 6,
      count: 1,
      received: 10n,
      sent: 0n,
      fees: 0n,
      net: 5n,
    };
    expect(errorCode(() => summaryToCsv([badNet]))).toBe('SUMMARY_MISMATCH');
  });

  it('handles hostile throwing getters and invalid policies/boundaries across all entry points', async () => {
    const throwingObj = <T>(prop: string): T =>
      ({
        get [prop](): never {
          throw new Error('hostile');
        },
      }) as T;

    expect(errorCode(() => cleanText('abc', 'ignore' as never, 1, 1))).toBe('INVALID_OPTION');
    expect(errorCode(() => new ChunkWriter(throwingObj('maxRows')))).toBe('INVALID_OPTION');
    expect(errorCode(() => exportCsv([], throwingObj('columns')))).toBe('INVALID_OPTION');
    expect(
      errorCode(() => csvChunksAsync({} as never)),
    ).toBe('INVALID_OPTION');
    await expect(
      (async () => {
        for await (const c of csvChunksAsync([])) void c;
      })(),
    ).resolves.toBeUndefined();

    expect(errorCode(() => parseCsv('a', throwingObj('maxBytes')))).toBe('INVALID_OPTION');
    expect(errorCode(() => parseCsv('"ab""c"', { maxFieldChars: 3 }))).toBe('LIMIT_FIELD_LENGTH');
    expect(errorCode(() => assertRectangular([123 as never]))).toBe('PARSE_RAGGED');

    const headerOnly = exportCsv([]);
    expect(errorCode(() => parseLedgerCsv(headerOnly, throwingObj('columns')))).toBe('INVALID_OPTION');
    const badAssetMap = {
      get: () => 6,
      forEach: () => {
        throw new Error('bad map');
      },
    } as unknown as ReadonlyMap<string, number>;
    expect(errorCode(() => parseLedgerCsv(headerOnly, { assetDecimals: badAssetMap }))).toBe('INVALID_OPTION');

    expect(errorCode(() => summarize([], throwingObj('period')))).toBe('INVALID_OPTION');
    const throwingStatuses = new Array<never>(1);
    Object.defineProperty(throwingStatuses, 0, {
      get() {
        throw new Error('bad status');
      },
    });
    expect(errorCode(() => summarize([], { period: 'all', statuses: throwingStatuses }))).toBe('INVALID_OPTION');

    const throwingLine = throwingObj<SummaryLine>('period');
    expect(errorCode(() => totalsPerAsset([throwingLine]))).toBe('INVALID_ROW');
    expect(errorCode(() => summaryToCsv([throwingLine]))).toBe('INVALID_ROW');
    expect(errorCode(() => summaryToCsv([], throwingObj('invalidText')))).toBe('INVALID_OPTION');

    const throwingArr = new Array<SummaryLine>(1);
    Object.defineProperty(throwingArr, 0, {
      get() {
        throw new Error('bad slot');
      },
    });
    expect(errorCode(() => totalsPerAsset(throwingArr))).toBe('INVALID_ROW');
    expect(errorCode(() => summaryToCsv(throwingArr))).toBe('INVALID_ROW');

    const badDecimalLine: SummaryLine = {
      period: '2024',
      asset: 'USDC',
      decimals: 99,
      count: 0,
      received: 0n,
      sent: 0n,
      fees: 0n,
      net: 0n,
    };
    expect(errorCode(() => totalsPerAsset([badDecimalLine]))).toBe('INVALID_ROW');
  });
});

