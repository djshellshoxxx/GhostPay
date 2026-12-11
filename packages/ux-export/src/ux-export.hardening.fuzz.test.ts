import { describe, expect, it } from 'vitest';
import { MAX_AMOUNT, MAX_DECIMALS, formatUnits, parseUnits } from './amount.js';
import { ChunkWriter, csvChunks, csvChunksAsync, exportCsv } from './encoder.js';
import { ExportError } from './errors.js';
import { parseLedgerCsv } from './import.js';
import { assertRectangular, parseCsv } from './parser.js';
import { periodKey, summarize, summaryToCsv, totalsPerAsset, type SummaryPeriod } from './summary.js';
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
import { MAX_TIMESTAMP_MS, formatTimestamp, parseTimestamp, type DateFormat } from './time.js';
import {
  ALL_COLUMNS,
  resolveColumns,
  validateRow,
  type ColumnKey,
  type ColumnSpec,
  type LedgerDirection,
  type LedgerRow,
  type LedgerStatus,
} from './types.js';

export const FUZZ_SEED = 20_261_209;
const CANARY_SECRET = 'CANARY_PRIVATE_MEMO_DO_NOT_LEAK_9f3a';
const PROTO_BASELINE = Object.getOwnPropertyNames(Object.prototype).sort();

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Rng = () => number;

const randInt = (rng: Rng, min: number, max: number): number => min + Math.floor(rng() * (max - min + 1));
const pick = <T>(rng: Rng, items: readonly T[]): T => items[randInt(rng, 0, items.length - 1)] as T;

function randBigInt(rng: Rng, maxBits: number): bigint {
  const bits = randInt(rng, 0, maxBits);
  let out = 0n;
  for (let i = 0; i < bits; i++) {
    out = (out << 1n) | (rng() < 0.5 ? 1n : 0n);
  }
  return out;
}

function shuffle<T>(rng: Rng, xs: readonly T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randInt(rng, 0, i);
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}

function assertPrototypeClean(): void {
  expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(PROTO_BASELINE);
  expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();
}

const VALID_TEXT_ATOMS: readonly string[] = [
  'a',
  '0',
  ',',
  '"',
  "'",
  '=',
  '+',
  '-',
  '@',
  '\t',
  '\r',
  '\n',
  '\u2028',
  '\u2029',
  '\uFEFF',
  ' ',
  '\u00A0',
  '\u3000',
  'é',
  '€',
  '\u{1F600}',
  '__proto__',
  'constructor',
  'prototype',
];

const INVALID_CHAR_ATOMS: readonly string[] = [
  '\u0000',
  '\u0001',
  '\u0007',
  '\u0008',
  '\u000B',
  '\u000C',
  '\u001B',
  '\u001F',
  '\u007F',
  '\u0080',
  '\u0085',
  '\u009B',
  '\u009F',
  '\u061C',
  '\u200E',
  '\u200F',
  '\u202A',
  '\u202E',
  '\u2066',
  '\u2069',
  '\uD800',
  '\uDBFF',
  '\uDC00',
  '\uDFFF',
];

const FORMULA_TRIGGER_CHARS = new Set(['=', '+', '-', '@', '\t', '\r', '\n', '\u2028', '\u2029']);
const SKIPPED_PREFIX_CHARS = new Set([
  '\uFEFF',
  '\u00AD',
  '\u061C',
  '\u00A0',
  '\u1680',
  '\u202F',
  '\u205F',
  '\u3000',
]);

function exposesFormulaTrigger(cell: string): boolean {
  for (let i = 0; i < cell.length; i++) {
    const ch = cell.charAt(i);
    if (FORMULA_TRIGGER_CHARS.has(ch)) return true;
    if (SKIPPED_PREFIX_CHARS.has(ch)) continue;
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) continue;
    if ((code >= 0x2000 && code <= 0x200f) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2060 && code <= 0x2069)) {
      continue;
    }
    return false;
  }
  return false;
}

function genValidText(rng: Rng, minLen = 0, maxLen = 10): string {
  const n = randInt(rng, minLen, maxLen);
  let out = '';
  for (let i = 0; i < n; i++) out += pick(rng, VALID_TEXT_ATOMS);
  return out;
}

const BOUNDARY_TIMESTAMPS: readonly number[] = [
  0,
  1,
  86_399_999,
  86_400_000,
  Date.UTC(1999, 11, 31, 23, 59, 59, 999),
  Date.UTC(2000, 0, 1, 0, 0, 0, 0),
  Date.UTC(2024, 1, 29, 12, 30, 45, 500),
  Date.UTC(2024, 2, 31, 23, 59, 59, 999),
  Date.UTC(2024, 3, 1, 0, 0, 0, 0),
  MAX_TIMESTAMP_MS,
];

function genRow(rng: Rng, idx: number, fixedAssetDecimals?: Map<string, number>): LedgerRow {
  const asset = pick(rng, [
    'USDC',
    'ETH',
    'WBTC',
    '=EVIL',
    '-X',
    '+Y',
    '\nZ',
    '\uFEFFTOK',
    '__proto__',
    'constructor',
  ]);
  let decimals: number;
  if (fixedAssetDecimals !== undefined) {
    const existing = fixedAssetDecimals.get(asset);
    if (existing !== undefined) {
      decimals = existing;
    } else {
      decimals = randInt(rng, 0, MAX_DECIMALS);
      fixedAssetDecimals.set(asset, decimals);
    }
  } else {
    decimals = randInt(rng, 0, MAX_DECIMALS);
  }
  const amount =
    rng() < 0.15 ? 0n : rng() < 0.15 ? MAX_AMOUNT : randBigInt(rng, 256);
  const fee = rng() < 0.2 ? 0n : rng() < 0.1 ? MAX_AMOUNT : randBigInt(rng, 256);
  const timestampMs =
    rng() < 0.35 ? pick(rng, BOUNDARY_TIMESTAMPS) : randInt(rng, 0, MAX_TIMESTAMP_MS);
  const direction: LedgerDirection = rng() < 0.5 ? 'in' : 'out';
  const status: LedgerStatus = pick(rng, ['pending', 'confirmed', 'failed']);
  const idPrefix = genValidText(rng, 0, 3);
  const id = `${idPrefix}${idx}`;
  return {
    id,
    timestampMs,
    direction,
    chain: genValidText(rng, 0, 6),
    asset,
    decimals,
    amount,
    fee,
    counterparty: genValidText(rng, 0, 8),
    txHash: genValidText(rng, 0, 8),
    memo: rng() < 0.15 ? '{"__proto__":{"polluted":true}}' : genValidText(rng, 0, 10),
    status,
  };
}

function oracleFormatUnits(value: bigint, decimals: number, trim: boolean): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const intPart = (abs / scale).toString();
  let fracPart = decimals === 0 ? '' : (abs % scale).toString().padStart(decimals, '0');
  if (trim && fracPart !== '') {
    fracPart = fracPart.replace(/0+$/, '');
  }
  const body = fracPart === '' ? intPart : `${intPart}.${fracPart}`;
  return neg ? `-${body}` : body;
}

function oraclePeriodKey(ms: number, period: SummaryPeriod): string {
  if (period === 'all') return 'ALL';
  const d = new Date(ms);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  if (period === 'year') return y;
  if (period === 'quarter') return `${y}-Q${Math.ceil(m / 3)}`;
  const mm = String(m).padStart(2, '0');
  if (period === 'month') return `${y}-${mm}`;
  return `${y}-${mm}-${String(day).padStart(2, '0')}`;
}

const TEXT_COLUMNS = new Set<ColumnKey>(['id', 'chain', 'asset', 'counterparty', 'tx_hash', 'memo']);

describe('ux-export deterministic 10,000-case hardening fuzz suite', () => {
  it(`seed ${FUZZ_SEED}: runs 10,000 deterministic fuzz cases across all pipeline invariants`, async () => {
    const rng = createRng(FUZZ_SEED);
    let executedCases = 0;

    // ------------------------------------------------------------------
    // Class 1 (2,500 cases): CSV export / chunks / parse / strict import
    // ------------------------------------------------------------------
    for (let c = 0; c < 2500; c++) {
      executedCases++;
      const rowCount = randInt(rng, 0, 5);
      const assetMap = new Map<string, number>();
      const rows: LedgerRow[] = [];
      for (let r = 0; r < rowCount; r++) {
        rows.push(genRow(rng, r, assetMap));
      }
      const dateFormat: DateFormat = pick(rng, ['iso', 'date', 'unix']);
      const includeDecimalsCol = rng() < 0.7;
      const useSignedOnly = rng() < 0.35;
      const optionalPool = shuffle(
        rng,
        ALL_COLUMNS.filter(
          (k) =>
            k !== 'id' &&
            k !== 'timestamp' &&
            k !== 'asset' &&
            k !== 'decimals' &&
            k !== 'amount' &&
            k !== 'direction' &&
            k !== 'signed_amount',
        ),
      ).slice(0, randInt(rng, 0, 6));
      const baseKeys: ColumnKey[] = ['id', 'timestamp', 'asset'];
      if (includeDecimalsCol) baseKeys.push('decimals');
      if (useSignedOnly) {
        baseKeys.push('signed_amount');
      } else {
        baseKeys.push('amount', 'direction');
        if (rng() < 0.4) baseKeys.push('signed_amount');
      }
      const selectedKeys = shuffle(rng, [...baseKeys, ...optionalPool]);
      const columns: ColumnSpec[] = selectedKeys.map((k, idx) =>
        rng() < 0.3 ? { key: k, header: `${pick(rng, ['=', '+', '-', '@', '\n', '\uFEFF', 'H'])}${k}_${idx}` } : k,
      );
      const bom = rng() < 0.4;
      const eol = rng() < 0.5 ? 'crlf' : 'lf';
      const trimZeros = rng() < 0.5;
      const chunkChars = pick(rng, [1, 17, 128, 4096]);

      const opts = { columns, dateFormat, bom, eol, trimZeros, chunkChars } as const;
      const csv = exportCsv(rows, opts);
      const syncJoined = [...csvChunks(rows, opts)].join('');
      expect(syncJoined).toBe(csv);

      if (c % 25 === 0) {
        let asyncJoined = '';
        for await (const chunk of csvChunksAsync(rows, opts)) asyncJoined += chunk;
        expect(asyncJoined).toBe(csv);
      }

      const rawTable = parseCsv(csv);
      expect(rawTable).toHaveLength(rows.length + 1);
      const resolved = resolveColumns(columns);
      for (let rIdx = 0; rIdx < rawTable.length; rIdx++) {
        const rec = rawTable[rIdx]!;
        expect(rec).toHaveLength(resolved.length);
        for (let colIdx = 0; colIdx < resolved.length; colIdx++) {
          const cell = rec[colIdx]!;
          if (rIdx === 0 || TEXT_COLUMNS.has(resolved[colIdx]!.key)) {
            expect(exposesFormulaTrigger(cell)).toBe(false);
          }
        }
      }

      const imported = parseLedgerCsv(csv, {
        columns,
        dateFormat,
        ...(includeDecimalsCol ? {} : { assetDecimals: assetMap }),
      });
      expect(imported).toHaveLength(rows.length);
      const keySet = new Set(selectedKeys);
      for (let i = 0; i < rows.length; i++) {
        const src = rows[i]!;
        const got = imported[i]!;
        expect(got.id).toBe(src.id);
        expect(got.asset).toBe(src.asset);
        expect(got.decimals).toBe(src.decimals);
        expect(got.amount).toBe(src.amount);
        const expectedDir =
          useSignedOnly && src.amount === 0n ? 'in' : src.direction;
        expect(got.direction).toBe(expectedDir);
        const expectedTs =
          dateFormat === 'iso'
            ? src.timestampMs
            : dateFormat === 'unix'
              ? Math.floor(src.timestampMs / 1000) * 1000
              : Date.UTC(
                  new Date(src.timestampMs).getUTCFullYear(),
                  new Date(src.timestampMs).getUTCMonth(),
                  new Date(src.timestampMs).getUTCDate(),
                );
        expect(got.timestampMs).toBe(expectedTs);
        expect(got.chain).toBe(keySet.has('chain') ? src.chain : '');
        expect(got.fee).toBe(keySet.has('fee') ? src.fee : 0n);
        expect(got.counterparty).toBe(keySet.has('counterparty') ? src.counterparty : '');
        expect(got.txHash).toBe(keySet.has('tx_hash') ? src.txHash : '');
        expect(got.memo).toBe(keySet.has('memo') ? src.memo : '');
        expect(got.status).toBe(keySet.has('status') ? src.status : 'confirmed');
      }
    }

    // ------------------------------------------------------------------
    // Class 2 (2,000 cases): Formula-guard bijection & invalid-text rejection
    // ------------------------------------------------------------------
    const validTextAtoms: readonly string[] = [
      '=',
      '+',
      '-',
      '@',
      '\t',
      '\r',
      '\n',
      '\u2028',
      '\u2029',
      '\uFEFF',
      '\u200B',
      '\u2060',
      '\u00AD',
      '\u00A0',
      '\u3000',
      "'",
      ' ',
      'a',
      '"',
      ',',
      'é',
      '\u{1F600}',
    ];
    for (let c = 0; c < 1000; c++) {
      executedCases++;
      const n = randInt(rng, 0, 12);
      let s = '';
      for (let i = 0; i < n; i++) s += pick(rng, validTextAtoms);
      const guarded = neutralizeFormula(s);
      expect(exposesFormulaTrigger(guarded)).toBe(false);
      expect(unneutralizeFormula(guarded)).toBe(s);
      const q = quoteField(s, s === '');
      expect(parseCsv(q + '\r\n')).toEqual([[s]]);
      expect(utf8Length(s)).toBe(new TextEncoder().encode(s).length);
    }
    for (let c = 0; c < 1000; c++) {
      executedCases++;
      const prefix = genValidText(rng, 0, 4);
      const bad = pick(rng, INVALID_CHAR_ATOMS);
      const suffix = genValidText(rng, 0, 4);
      const dirty = `${prefix}${bad}${suffix}`;
      expect(hasInvalidText(dirty)).toBe(true);
      expect(indexOfInvalidText(dirty)).toBeGreaterThanOrEqual(0);
      expect(() => cleanText(dirty, 'throw', 1, 1)).toThrow(ExportError);
      const replaced = cleanText(dirty, 'replace', 1, 1);
      expect(replaced).toBe(replaceInvalidText(dirty));
      expect(hasInvalidText(replaced)).toBe(false);
      expect(() => parseCsv(dirty)).toThrow(ExportError);
    }

    // ------------------------------------------------------------------
    // Class 3 (2,000 cases): Exact bigint amount & timestamp arithmetic
    // ------------------------------------------------------------------
    for (let c = 0; c < 1000; c++) {
      executedCases++;
      const dec = randInt(rng, 0, MAX_DECIMALS);
      const trim = rng() < 0.5;
      const isNegative = rng() < 0.3;
      const mag = rng() < 0.1 ? MAX_AMOUNT : randBigInt(rng, isNegative ? 260 : 256);
      const val = isNegative && mag > 0n ? -mag : mag;
      const formatted = formatUnits(val, dec, trim);
      expect(formatted).toBe(oracleFormatUnits(val, dec, trim));
      if (val >= 0n && val <= MAX_AMOUNT) {
        expect(parseUnits(formatted, dec)).toBe(val);
      } else {
        expect(() => parseUnits(formatted, dec)).toThrow(ExportError);
      }
      // Malformed amount strings always fail closed.
      const badAmount = pick(rng, [
        '',
        '-1',
        '+1',
        '-0',
        '01',
        '1e4',
        ' 1',
        '1 ',
        '1.',
        '.5',
        'NaN',
        'Infinity',
        `0.${'0'.repeat(dec + 1)}`,
        (MAX_AMOUNT + 1n).toString(),
        '1'.repeat(121),
      ]);
      expect(() => parseUnits(badAmount, dec)).toThrow(ExportError);
    }
    for (let c = 0; c < 1000; c++) {
      executedCases++;
      const ms = rng() < 0.3 ? pick(rng, BOUNDARY_TIMESTAMPS) : randInt(rng, 0, MAX_TIMESTAMP_MS);
      const iso = formatTimestamp(ms, 'iso');
      const d = new Date(ms);
      const expectedIso = `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}T${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}.${String(d.getUTCMilliseconds()).padStart(3, '0')}Z`;
      expect(iso).toBe(expectedIso);
      expect(parseTimestamp(iso, 'iso')).toBe(ms);
      const dayStr = formatTimestamp(ms, 'date');
      expect(dayStr).toBe(expectedIso.slice(0, 10));
      expect(parseTimestamp(dayStr, 'date')).toBe(
        Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
      );
      const unixStr = formatTimestamp(ms, 'unix');
      expect(unixStr).toBe(String(Math.floor(ms / 1000)));
      expect(parseTimestamp(unixStr, 'unix')).toBe(Math.floor(ms / 1000) * 1000);
    }

    // ------------------------------------------------------------------
    // Class 4 (1,500 cases): Summary arithmetic conservation & permutation
    // ------------------------------------------------------------------
    const periods: readonly SummaryPeriod[] = ['day', 'month', 'quarter', 'year', 'all'];
    for (let c = 0; c < 1500; c++) {
      executedCases++;
      const rowCount = randInt(rng, 0, 10);
      const assetMap = new Map<string, number>();
      const rows: LedgerRow[] = [];
      for (let r = 0; r < rowCount; r++) rows.push(genRow(rng, r, assetMap));
      const period = pick(rng, periods);
      const statuses: LedgerStatus[] = shuffle<LedgerStatus>(rng, ['pending', 'confirmed', 'failed']).slice(
        0,
        randInt(rng, 0, 3),
      );
      const useRange = rng() < 0.6;
      const tA = pick(rng, BOUNDARY_TIMESTAMPS);
      const tB = pick(rng, BOUNDARY_TIMESTAMPS);
      const fromMs = useRange ? (rng() < 0.2 ? Math.max(tA, tB) : Math.min(tA, tB)) : undefined;
      const toMs = useRange ? (rng() < 0.2 ? Math.min(tA, tB) : Math.max(tA, tB)) : undefined;

      const opts = {
        period,
        statuses,
        ...(fromMs !== undefined ? { fromMs } : {}),
        ...(toMs !== undefined ? { toMs } : {}),
      };
      const got = summarize(rows, opts);
      const shuffled = summarize(shuffle(rng, rows), opts);
      expect(got).toEqual(shuffled);

      // Independent oracle verification
      const oracleBuckets = new Map<
        string,
        { period: string; asset: string; decimals: number; count: number; received: bigint; sent: bigint; fees: bigint }
      >();
      const oracleTotals = new Map<
        string,
        { asset: string; decimals: number; count: number; received: bigint; sent: bigint; fees: bigint }
      >();
      for (const r of rows) {
        if (!statuses.includes(r.status)) continue;
        if (fromMs !== undefined && r.timestampMs < fromMs) continue;
        if (toMs !== undefined && r.timestampMs >= toMs) continue;
        const p = oraclePeriodKey(r.timestampMs, period);
        expect(periodKey(r.timestampMs, period)).toBe(p);
        const k = `${p}\u0000${r.asset}`;
        const cur = oracleBuckets.get(k) ?? {
          period: p,
          asset: r.asset,
          decimals: r.decimals,
          count: 0,
          received: 0n,
          sent: 0n,
          fees: 0n,
        };
        cur.count++;
        if (r.direction === 'in') cur.received += r.amount;
        else cur.sent += r.amount;
        cur.fees += r.fee;
        oracleBuckets.set(k, cur);

        const tot = oracleTotals.get(r.asset) ?? {
          asset: r.asset,
          decimals: r.decimals,
          count: 0,
          received: 0n,
          sent: 0n,
          fees: 0n,
        };
        tot.count++;
        if (r.direction === 'in') tot.received += r.amount;
        else tot.sent += r.amount;
        tot.fees += r.fee;
        oracleTotals.set(r.asset, tot);
      }

      const expectedLines = [...oracleBuckets.values()]
        .sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0))
        .map((b) => ({ ...b, net: b.received - b.sent - b.fees }));
      expect(got).toEqual(expectedLines);
      for (const line of got) {
        expect(line.net).toBe(line.received - line.sent - line.fees);
      }

      const totals = totalsPerAsset(got);
      const expectedTotals = [...oracleTotals.values()]
        .sort((a, b) => (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0))
        .map((t) => ({ period: 'TOTAL', ...t, net: t.received - t.sent - t.fees }));
      expect(totals).toEqual(expectedTotals);

      const summaryCsv = summaryToCsv(got, { trimZeros: rng() < 0.5, bom: rng() < 0.5 });
      const parsedSummary = parseCsv(summaryCsv);
      expect(parsedSummary).toHaveLength(got.length + 1);
      for (let i = 1; i < parsedSummary.length; i++) {
        expect(exposesFormulaTrigger(parsedSummary[i]![1]!)).toBe(false);
      }
    }

    // ------------------------------------------------------------------
    // Class 5 (2,000 cases): Hostile CSV / parser / runtime chaos & leaks
    // ------------------------------------------------------------------
    const baseValid = exportCsv([genRow(rng, 0), genRow(rng, 1)]);
    for (let c = 0; c < 2000; c++) {
      executedCases++;
      const kind = c % 5;
      if (kind === 0) {
        // Hostile syntax / boundary strings containing CANARY_SECRET
        const payload = pick(rng, [
          `"${CANARY_SECRET}`,
          `${CANARY_SECRET}"x`,
          `"${CANARY_SECRET}"trailing`,
          `${CANARY_SECRET}\rnext`,
          `${CANARY_SECRET}\n\nnext`,
          `a,b\n${CANARY_SECRET}`,
          `${CANARY_SECRET}\u0000`,
          `${CANARY_SECRET}\u0085`,
          `${CANARY_SECRET}\u202E`,
          `${CANARY_SECRET}\uD800`,
          '{"__proto__":{"polluted":true}}',
          `id,timestamp,asset,decimals,direction,amount\r\n__proto__,2024-01-01T00:00:00Z,${CANARY_SECRET},6,in,bad`,
        ]);
        try {
          const parsed = parseCsv(payload, { maxBytes: 4096, maxRows: 10, maxFields: 16, maxFieldChars: 128 });
          assertRectangular(parsed);
        } catch (err) {
          expect(err).toBeInstanceOf(ExportError);
          expect((err as ExportError).message).not.toContain(CANARY_SECRET);
        }
        try {
          parseLedgerCsv(payload, { maxBytes: 4096, maxRows: 10, maxFields: 16, maxFieldChars: 128 });
        } catch (err) {
          expect(err).toBeInstanceOf(ExportError);
          expect((err as ExportError).message).not.toContain(CANARY_SECRET);
        }
      } else if (kind === 1) {
        // Random single-point corruption of a valid CSV
        const pos = randInt(rng, 0, Math.max(0, baseValid.length - 1));
        const corrupt = pick(rng, ['"', ',', '\r', '\n', '\u0000', '\u202E', '\uD800', CANARY_SECRET, '-0', '9999-99-99']);
        const mutated = baseValid.slice(0, pos) + corrupt + baseValid.slice(pos + 1);
        try {
          const rows = parseLedgerCsv(mutated);
          for (const r of rows) validateRow(r, 1);
        } catch (err) {
          expect(err).toBeInstanceOf(ExportError);
          expect((err as ExportError).message).not.toContain(CANARY_SECRET);
        }
      } else if (kind === 2) {
        // Limit & option boundaries
        const maxRows = pick(rng, [0, -1, 1.5, NaN, 1, 2]);
        const maxBytes = pick(rng, [0, 1, 10, 64]);
        try {
          parseLedgerCsv(baseValid, { maxRows, maxBytes });
        } catch (err) {
          expect(err).toBeInstanceOf(ExportError);
        }
        try {
          const w = new ChunkWriter({ maxRows: pick(rng, [0, 1, 2]), maxBytes: pick(rng, [1, 8, 64]), bom: rng() < 0.5 });
          w.header(['id', 'memo']);
          w.row(['1', genValidText(rng, 0, 10)]);
          w.row(['2', genValidText(rng, 0, 10)]);
        } catch (err) {
          expect(err).toBeInstanceOf(ExportError);
        }
      } else if (kind === 3) {
        // Untyped runtime inputs across exported functions
        const badVal: unknown = pick(rng, [
          null,
          undefined,
          42,
          NaN,
          Infinity,
          -0,
          'not-valid',
          [],
          {},
          { toString: () => CANARY_SECRET },
        ]);
        for (const fn of [
          () => formatUnits(badVal as never, 6),
          () => parseUnits(badVal as never, 6),
          () => formatTimestamp(badVal as never, 'iso'),
          () => parseTimestamp(badVal as never, 'iso'),
          () => parseCsv(badVal as never),
          () => parseLedgerCsv(badVal as never),
          () => validateRow(badVal as never, 1),
          () => resolveColumns(badVal as never),
          () => summarize(badVal as never, { period: 'all' }),
          () => totalsPerAsset(badVal as never),
          () => summaryToCsv(badVal as never),
        ]) {
          try {
            fn();
          } catch (err) {
            expect(err).toBeInstanceOf(ExportError);
            expect((err as ExportError).message).not.toContain(CANARY_SECRET);
          }
        }
      } else {
        // JSON-like & prototype-pollution strings round-trip safely through CSV without prototype side effects
        const r = genRow(rng, 0);
        const poisonedRow: LedgerRow = {
          ...r,
          id: pick(rng, ['__proto__', 'constructor', 'prototype']),
          asset: pick(rng, ['__proto__', 'constructor', 'prototype']),
          memo: `{"__proto__":{"polluted":true},"k":"${genValidText(rng, 0, 5)}"}`,
        };
        const csv = exportCsv([poisonedRow]);
        const back = parseLedgerCsv(csv);
        expect(back).toEqual([poisonedRow]);
      }
      if (c % 200 === 0) assertPrototypeClean();
    }

    assertPrototypeClean();
    expect(executedCases).toBe(10_000);
  });
});
