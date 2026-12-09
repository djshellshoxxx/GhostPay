import { MonitorError } from './errors.js';

/** Hard byte cap for scraped relayer `/metrics` text (1 MiB). */
export const MAX_METRICS_BYTES = 1024 * 1024;
/** Maximum line count accepted in one `/metrics` scrape. */
export const MAX_METRICS_LINES = 8192;
/** Maximum character length of any single line in `/metrics`. */
export const MAX_METRICS_LINE_LEN = 2048;
/** Maximum number of distinct metric samples retained per scrape. */
export const MAX_METRICS_SERIES = 4096;

const MAX_UINT256 = (1n << 256n) - 1n;
const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]{0,127}$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const FORBIDDEN_LABEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const METRIC_TYPES = new Set<MetricType>(['counter', 'gauge', 'histogram', 'summary', 'untyped']);
const NUMBER_LITERAL = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]{1,3})?$/;
const TIMESTAMP_LITERAL = /^[0-9]{1,20}(?:\.[0-9]{1,6})?$/;
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/; // eslint-disable-line no-control-regex

/** Prometheus 0.0.4 metric type. */
export type MetricType = 'counter' | 'gauge' | 'histogram' | 'summary' | 'untyped';

/** One parsed Prometheus sample. Labels live in a Map to avoid prototype-key collisions. */
export interface PrometheusSample {
  readonly name: string;
  readonly labels: ReadonlyMap<string, string>;
  readonly rawValue: string;
  readonly numericValue: number;
}

/** Result of {@link parsePrometheusText}. */
export interface ParsedPrometheus {
  readonly types: ReadonlyMap<string, MetricType>;
  readonly samples: readonly PrometheusSample[];
}

/** Relayer metrics extracted for one configured chain id from `/metrics`. */
export interface RelayerChainMetrics {
  readonly chainId: number;
  readonly breakerState: 0 | 1 | 2 | undefined;
  readonly dailyBudgetUsedWei: bigint | undefined;
  readonly dailyBudgetRemainingWei: bigint | undefined;
  readonly hotBalanceWei: bigint | undefined;
  readonly gasSpentWeiTotal: bigint | undefined;
  readonly lossWeiTotal: bigint | undefined;
  readonly minedRevertsTotal: bigint | undefined;
  readonly lossBudgetDeniedTotal: bigint | undefined;
  readonly lossBudgetOverflowTotal: bigint | undefined;
  readonly quoteBudgetDeniedTotal: bigint | undefined;
}

function failMetrics(why: string): never {
  throw new MonitorError('FETCH_FAILED', why);
}

function parseLabels(src: string, startIdx: number): { readonly labels: Map<string, string>; readonly nextIdx: number } {
  const labels = new Map<string, string>();
  let i = startIdx + 1; // skip '{'
  const len = src.length;
  const skipWs = (): void => {
    while (i < len && (src[i] === ' ' || src[i] === '\t')) i += 1;
  };
  skipWs();
  if (i < len && src[i] === '}') return { labels, nextIdx: i + 1 };

  while (i < len) {
    skipWs();
    if (i < len && src[i] === '}') return { labels, nextIdx: i + 1 };
    const nameStart = i;
    while (i < len && src[i] !== '=' && src[i] !== ' ' && src[i] !== '\t') i += 1;
    const key = src.slice(nameStart, i);
    if (!LABEL_NAME.test(key) || FORBIDDEN_LABEL_KEYS.has(key) || labels.has(key)) {
      failMetrics('invalid prometheus label name');
    }
    skipWs();
    if (src[i] !== '=') failMetrics('expected = after prometheus label name');
    i += 1;
    skipWs();
    if (src[i] !== '"') failMetrics('expected opening quote for prometheus label value');
    i += 1;
    let val = '';
    let closed = false;
    while (i < len) {
      const ch = src[i] as string;
      if (ch === '"') {
        i += 1;
        closed = true;
        break;
      }
      if (ch === '\\') {
        i += 1;
        if (i >= len) failMetrics('unterminated escape in prometheus label');
        const esc = src[i] as string;
        if (esc === '\\') val += '\\';
        else if (esc === '"') val += '"';
        else if (esc === 'n') val += '\n';
        else failMetrics('invalid escape in prometheus label');
        i += 1;
      } else {
        val += ch;
        i += 1;
      }
      if (val.length > 512) failMetrics('prometheus label value too long');
    }
    if (!closed) failMetrics('unterminated prometheus label quote');
    if (labels.size >= 32) failMetrics('too many prometheus labels');
    labels.set(key, val);
    skipWs();
    if (i < len && src[i] === ',') {
      i += 1;
      continue;
    }
    if (i < len && src[i] === '}') return { labels, nextIdx: i + 1 };
    failMetrics('malformed prometheus label separator');
  }
  return failMetrics('unterminated prometheus label set');
}

function parseFiniteNonNegativeLiteral(raw: string): number {
  if (raw.length === 0 || raw.length > 86 || !NUMBER_LITERAL.test(raw)) {
    failMetrics('malformed prometheus metric value');
  }
  const expIdx = raw.search(/[eE]/);
  if (expIdx === -1) {
    const dotIdx = raw.indexOf('.');
    const intDigits = dotIdx === -1 ? raw.length : dotIdx;
    if (intDigits > 78) failMetrics('prometheus metric exceeds uint256 scale');
  } else {
    const exp = Number.parseInt(raw.slice(expIdx + 1), 10);
    if (!Number.isInteger(exp) || exp < -20 || exp > 77) failMetrics('prometheus metric exponent out of bounds');
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) failMetrics('non-finite or negative prometheus metric');
  return num;
}

/**
 * Parses an exact non-negative uint256 integer from a Prometheus value literal
 * (decimal integer or exact integer scientific notation such as `1e+21`).
 * Rejects fractional values, negatives, NaN, Inf, and values `>= 2^256`.
 */
export function parseUint256SampleValue(raw: string): bigint {
  parseFiniteNonNegativeLiteral(raw);
  const expSplit = raw.split(/[eE]/);
  const base = expSplit[0] ?? '';
  const exp = expSplit[1] === undefined ? 0 : Number.parseInt(expSplit[1], 10);
  const dotParts = base.split('.');
  const intPart = dotParts[0] ?? '';
  const fracPart = dotParts[1] ?? '';
  const digits = intPart + fracPart;
  const shift = exp - fracPart.length;
  let result: bigint;
  if (shift >= 0) {
    if (digits.length + shift > 78 && digits !== '0') failMetrics('prometheus integer exceeds uint256');
    result = BigInt(digits) * 10n ** BigInt(shift);
  } else {
    const cut = -shift;
    const tail = cut >= digits.length ? digits : digits.slice(digits.length - cut);
    if (/[^0]/.test(tail)) failMetrics('non-integer prometheus wei value');
    const head = cut >= digits.length ? '0' : digits.slice(0, digits.length - cut);
    result = BigInt(head === '' ? '0' : head);
  }
  if (result < 0n || result > MAX_UINT256) failMetrics('prometheus integer exceeds uint256');
  return result;
}

/**
 * Strictly parses Prometheus text exposition format (`0.0.4`) with bounded size, series count,
 * label hygiene, and fail-closed rejection of `NaN`, `+/-Inf`, negatives, oversized literals,
 * and duplicate identical series.
 */
export function parsePrometheusText(text: string): ParsedPrometheus {
  if (typeof text !== 'string') failMetrics('metrics payload not a string');
  if (text.length > MAX_METRICS_BYTES || Buffer.byteLength(text, 'utf8') > MAX_METRICS_BYTES) {
    failMetrics('metrics payload too large');
  }
  if (/\r(?!\n)/.test(text) || CONTROL_CHARS.test(text)) failMetrics('invalid control characters in metrics');

  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_METRICS_LINES) failMetrics('too many metrics lines');

  const types = new Map<string, MetricType>();
  const samples: PrometheusSample[] = [];
  const seenSeries = new Set<string>();

  for (const rawLine of lines) {
    if (rawLine.length > MAX_METRICS_LINE_LEN) failMetrics('metrics line too long');
    let lineStart = 0;
    while (lineStart < rawLine.length && (rawLine[lineStart] === ' ' || rawLine[lineStart] === '\t')) lineStart += 1;
    let lineEnd = rawLine.length;
    while (lineEnd > lineStart && (rawLine[lineEnd - 1] === ' ' || rawLine[lineEnd - 1] === '\t')) lineEnd -= 1;
    const line = rawLine.slice(lineStart, lineEnd);
    if (line === '') continue;

    if (line.startsWith('#')) {
      if (line.startsWith('# TYPE ')) {
        const rest = line.slice(7).trim();
        const parts = rest.split(/[ \t]+/);
        if (parts.length !== 2) failMetrics('malformed # TYPE line');
        const [mName, mType] = parts as [string, string];
        if (!METRIC_NAME.test(mName) || !METRIC_TYPES.has(mType as MetricType)) failMetrics('invalid # TYPE declaration');
        const prevType = types.get(mName);
        if (prevType !== undefined && prevType !== mType) failMetrics('conflicting # TYPE declaration');
        types.set(mName, mType as MetricType);
      } else if (line.startsWith('# HELP ')) {
        const rest = line.slice(7).trimStart();
        const sp = rest.search(/[ \t]/);
        const mName = sp === -1 ? rest : rest.slice(0, sp);
        if (!METRIC_NAME.test(mName)) failMetrics('invalid # HELP declaration');
      }
      continue;
    }

    let i = 0;
    while (i < line.length && line[i] !== '{' && line[i] !== ' ' && line[i] !== '\t') i += 1;
    const name = line.slice(0, i);
    if (!METRIC_NAME.test(name)) failMetrics('invalid prometheus metric name');

    let labels = new Map<string, string>();
    if (line[i] === '{') {
      const parsedLabels = parseLabels(line, i);
      labels = parsedLabels.labels;
      i = parsedLabels.nextIdx;
    }

    if (i >= line.length || (line[i] !== ' ' && line[i] !== '\t')) {
      failMetrics('missing separator before prometheus metric value');
    }
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;

    const restTokens = line.slice(i).split(/[ \t]+/);
    if (restTokens.length < 1 || restTokens.length > 2) failMetrics('malformed prometheus sample tail');
    const rawValue = restTokens[0] ?? '';
    const numericValue = parseFiniteNonNegativeLiteral(rawValue);
    if (restTokens[1] !== undefined && !TIMESTAMP_LITERAL.test(restTokens[1])) {
      failMetrics('malformed prometheus timestamp');
    }

    const sortedLabels = [...labels.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const seriesKey = JSON.stringify([name, sortedLabels]);
    if (seenSeries.has(seriesKey)) failMetrics('duplicate prometheus metric series');
    seenSeries.add(seriesKey);

    if (samples.length >= MAX_METRICS_SERIES) failMetrics('too many prometheus series');
    samples.push({ name, labels, rawValue, numericValue });
  }

  return { types, samples };
}

function assertExpectedType(parsed: ParsedPrometheus, name: string, expected: MetricType): void {
  const actual = parsed.types.get(name);
  if (actual !== undefined && actual !== expected) failMetrics(`unexpected metric type for ${name}`);
}

function singleChainSample(
  parsed: ParsedPrometheus,
  name: string,
  expectedType: MetricType,
  chainIdStr: string,
): bigint | undefined {
  assertExpectedType(parsed, name, expectedType);
  const hits = parsed.samples.filter((s) => s.name === name && s.labels.get('chain_id') === chainIdStr);
  if (hits.length === 0) return undefined;
  if (hits.length > 1) failMetrics(`ambiguous ${name} samples for chain`);
  const hit = hits[0] as PrometheusSample;
  if (hit.labels.size !== 1) failMetrics(`unexpected extra labels on ${name}`);
  return parseUint256SampleValue(hit.rawValue);
}

function singleGlobalSample(parsed: ParsedPrometheus, name: string, expectedType: MetricType): bigint | undefined {
  assertExpectedType(parsed, name, expectedType);
  const hits = parsed.samples.filter((s) => s.name === name);
  if (hits.length === 0) return undefined;
  if (hits.length > 1) failMetrics(`ambiguous ${name} samples`);
  const hit = hits[0] as PrometheusSample;
  if (hit.labels.size !== 0) failMetrics(`unexpected labels on ${name}`);
  return parseUint256SampleValue(hit.rawValue);
}

/**
 * Extracts real `apps/relayer` budget, loss, denial, and breaker metrics for `chainId` without
 * fabricating absent lazy counters. Fails closed if no relayer chain health gauge exists for `chainId`,
 * or if any watched metric has invalid type, fractional wei, or out-of-range breaker state.
 */
export function extractRelayerChainMetrics(parsed: ParsedPrometheus, chainId: number): RelayerChainMetrics {
  const chainStr = String(chainId);
  const breakerRaw = singleChainSample(parsed, 'relayer_breaker_state', 'gauge', chainStr);
  let breakerState: 0 | 1 | 2 | undefined;
  if (breakerRaw !== undefined) {
    if (breakerRaw !== 0n && breakerRaw !== 1n && breakerRaw !== 2n) failMetrics('invalid relayer_breaker_state');
    breakerState = Number(breakerRaw) as 0 | 1 | 2;
  }

  const dailyBudgetUsedWei = singleChainSample(parsed, 'relayer_daily_budget_used_wei', 'gauge', chainStr);
  const dailyBudgetRemainingWei = singleChainSample(parsed, 'relayer_daily_budget_remaining_wei', 'gauge', chainStr);

  if (breakerState === undefined && dailyBudgetUsedWei === undefined && dailyBudgetRemainingWei === undefined) {
    failMetrics('relayer chain metrics absent');
  }

  return {
    chainId,
    breakerState,
    dailyBudgetUsedWei,
    dailyBudgetRemainingWei,
    hotBalanceWei: singleChainSample(parsed, 'relayer_hot_balance_wei', 'gauge', chainStr),
    gasSpentWeiTotal: singleChainSample(parsed, 'relayer_gas_spent_wei_total', 'counter', chainStr),
    lossWeiTotal: singleChainSample(parsed, 'relayer_loss_wei_total', 'counter', chainStr),
    minedRevertsTotal: singleChainSample(parsed, 'relayer_mined_reverts_total', 'counter', chainStr),
    lossBudgetDeniedTotal: singleChainSample(parsed, 'relayer_loss_budget_denied_total', 'counter', chainStr),
    lossBudgetOverflowTotal: singleChainSample(parsed, 'relayer_loss_budget_overflow_total', 'counter', chainStr),
    quoteBudgetDeniedTotal: singleGlobalSample(parsed, 'relayer_quote_budget_denied_total', 'counter'),
  };
}
