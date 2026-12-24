import { describe, expect, it } from 'vitest';
import { MonitorError } from './errors.js';
import {
  MAX_METRICS_BYTES,
  MAX_METRICS_SERIES,
  extractRelayerChainMetrics,
  parsePrometheusText,
  parseUint256SampleValue,
} from './metrics.js';

describe('parsePrometheusText', () => {
  it('parses real apps/relayer Prometheus exposition output including exact >53-bit integers and histograms', () => {
    const bigGas = ((1n << 100n) + 1n).toString();
    const bigLoss = '90000000000000';
    const text = [
      '# TYPE relayer_loss_budget_denied_total counter',
      'relayer_loss_budget_denied_total{chain_id="84532"} 2',
      '# TYPE relayer_quote_budget_denied_total counter',
      'relayer_quote_budget_denied_total 1',
      '# TYPE relayer_gas_spent_wei_total counter',
      `relayer_gas_spent_wei_total{chain_id="84532"} ${bigGas}`,
      '# TYPE relayer_loss_wei_total counter',
      `relayer_loss_wei_total{chain_id="84532"} ${bigLoss}`,
      '# TYPE relayer_rpc_latency_seconds histogram',
      'relayer_rpc_latency_seconds_bucket{chain_id="84532",le="0.01"} 0',
      'relayer_rpc_latency_seconds_bucket{chain_id="84532",le="+Inf"} 2',
      'relayer_rpc_latency_seconds_sum{chain_id="84532"} 0.35',
      'relayer_rpc_latency_seconds_count{chain_id="84532"} 2',
      '# HELP relayer_breaker_state Circuit breaker per chain: 0 closed, 1 half_open, 2 open.',
      '# TYPE relayer_breaker_state gauge',
      'relayer_breaker_state{chain_id="84532"} 0',
      '# HELP relayer_daily_budget_used_wei Gas budget reserved today per chain, wei (float64).',
      '# TYPE relayer_daily_budget_used_wei gauge',
      'relayer_daily_budget_used_wei{chain_id="84532"} 1e+21',
      '# HELP relayer_daily_budget_remaining_wei Gas budget left today per chain, wei (float64).',
      '# TYPE relayer_daily_budget_remaining_wei gauge',
      'relayer_daily_budget_remaining_wei{chain_id="84532"} 500000000000000',
      '',
    ].join('\n');

    const parsed = parsePrometheusText(text);
    const chain = extractRelayerChainMetrics(parsed, 84532);
    expect(chain).toEqual({
      chainId: 84532,
      breakerState: 0,
      dailyBudgetUsedWei: 1_000_000_000_000_000_000_000n,
      dailyBudgetRemainingWei: 500_000_000_000_000n,
      hotBalanceWei: undefined,
      gasSpentWeiTotal: BigInt(bigGas),
      lossWeiTotal: BigInt(bigLoss),
      minedRevertsTotal: undefined,
      lossBudgetDeniedTotal: 2n,
      lossBudgetOverflowTotal: undefined,
      quoteBudgetDeniedTotal: 1n,
    });
  });

  it('does not fabricate absent lazy counters when healthy gauges are present', () => {
    const text = [
      '# HELP relayer_breaker_state Circuit breaker per chain: 0 closed, 1 half_open, 2 open.',
      '# TYPE relayer_breaker_state gauge',
      'relayer_breaker_state{chain_id="84532"} 0',
      '# HELP relayer_daily_budget_used_wei Gas budget reserved today per chain, wei (float64).',
      '# TYPE relayer_daily_budget_used_wei gauge',
      'relayer_daily_budget_used_wei{chain_id="84532"} 0',
    ].join('\n');
    const chain = extractRelayerChainMetrics(parsePrometheusText(text), 84532);
    expect(chain.breakerState).toBe(0);
    expect(chain.dailyBudgetUsedWei).toBe(0n);
    expect(chain.lossWeiTotal).toBeUndefined();
    expect(chain.lossBudgetDeniedTotal).toBeUndefined();
    expect(chain.minedRevertsTotal).toBeUndefined();
  });

  it.each([
    ['NaN', 'relayer_loss_wei_total{chain_id="1"} NaN\n'],
    ['+Inf', 'relayer_loss_wei_total{chain_id="1"} +Inf\n'],
    ['-Inf', 'relayer_loss_wei_total{chain_id="1"} -Inf\n'],
    ['Infinity', 'relayer_loss_wei_total{chain_id="1"} Infinity\n'],
    ['negative integer', 'relayer_loss_wei_total{chain_id="1"} -1\n'],
    ['negative zero', 'relayer_loss_wei_total{chain_id="1"} -0\n'],
    ['hex value', 'relayer_loss_wei_total{chain_id="1"} 0x10\n'],
    ['oversized exponent', 'relayer_loss_wei_total{chain_id="1"} 1e+99\n'],
    ['oversized integer (> uint256)', `relayer_loss_wei_total{chain_id="1"} ${'9'.repeat(80)}\n`],
    ['duplicate identical series', 'relayer_loss_wei_total{chain_id="1"} 100\nrelayer_loss_wei_total{chain_id="1"} 0\n'],
    ['prototype label key __proto__', 'relayer_breaker_state{__proto__="1",chain_id="1"} 0\n'],
    ['unterminated label quotes', 'relayer_breaker_state{chain_id="1} 0\n'],
    ['unknown escape sequence', 'relayer_breaker_state{chain_id="1\\x"} 0\n'],
    ['trailing garbage after value', 'relayer_breaker_state{chain_id="1"} 0 123 456\n'],
    ['NUL byte', 'relayer_breaker_state{chain_id="1"} 0\x00\n'],
    ['standalone CR', 'relayer_breaker_state{chain_id="1"} 0\rrelayer_breaker_state{chain_id="2"} 0\n'],
    ['conflicting # TYPE', '# TYPE relayer_loss_wei_total counter\n# TYPE relayer_loss_wei_total gauge\n'],
  ])('fails closed on %s', (_name, raw) => {
    expect(() => parsePrometheusText(raw)).toThrow(MonitorError);
  });

  it('rejects oversized metrics text and too many series', () => {
    expect(() => parsePrometheusText('a 1\n'.repeat(MAX_METRICS_SERIES + 1))).toThrow(MonitorError);
    expect(() => parsePrometheusText('# '.padEnd(MAX_METRICS_BYTES + 10, 'x'))).toThrow(MonitorError);
  });

  it('fails closed in extractRelayerChainMetrics on fractional wei, invalid breaker, wrong type, or missing chain gauges', () => {
    expect(() => parseUint256SampleValue('1.5')).toThrow(MonitorError);
    expect(() => parseUint256SampleValue('1e-3')).toThrow(MonitorError);
    expect(() => parseUint256SampleValue(((1n << 256n)).toString())).toThrow(MonitorError);

    const fractionalLoss = parsePrometheusText('relayer_breaker_state{chain_id="1"} 0\nrelayer_loss_wei_total{chain_id="1"} 1.5\n');
    expect(() => extractRelayerChainMetrics(fractionalLoss, 1)).toThrow(MonitorError);

    const badBreaker = parsePrometheusText('relayer_breaker_state{chain_id="1"} 3\n');
    expect(() => extractRelayerChainMetrics(badBreaker, 1)).toThrow(MonitorError);

    const wrongType = parsePrometheusText('# TYPE relayer_loss_wei_total gauge\nrelayer_breaker_state{chain_id="1"} 0\nrelayer_loss_wei_total{chain_id="1"} 1\n');
    expect(() => extractRelayerChainMetrics(wrongType, 1)).toThrow(MonitorError);

    const wrongChain = parsePrometheusText('relayer_breaker_state{chain_id="10"} 0\n');
    expect(() => extractRelayerChainMetrics(wrongChain, 1)).toThrow(MonitorError);

    const extraLabels = parsePrometheusText('relayer_breaker_state{chain_id="1",env="prod"} 0\n');
    expect(() => extractRelayerChainMetrics(extraLabels, 1)).toThrow(MonitorError);

    const globalWithLabel = parsePrometheusText('relayer_breaker_state{chain_id="1"} 0\nrelayer_quote_budget_denied_total{chain_id="1"} 1\n');
    expect(() => extractRelayerChainMetrics(globalWithLabel, 1)).toThrow(MonitorError);
  });

  it('handles valid Prometheus label escapes, empty braces, timestamps, and rejects malformed label/line edge cases', () => {
    const valid = parsePrometheusText([
      '# HELP m_ok Valid metric help text',
      'm_empty{} 1 1700000000',
      'm_escaped{a="x\\\\y\\"z\\nw",b="2"} 2.0 1700000000.125',
    ].join('\n'));
    expect(valid.samples).toHaveLength(2);
    expect(valid.samples[1]?.labels.get('a')).toBe('x\\y"z\nw');
    expect(parseUint256SampleValue('10.0')).toBe(10n);
    expect(parseUint256SampleValue('1e+2')).toBe(100n);
    expect(() => parseUint256SampleValue('0.01')).toThrow(MonitorError);
    expect(() => parseUint256SampleValue('0.5')).toThrow(MonitorError);

    const manyLabels = Array.from({ length: 33 }, (_, idx) => `k${String(idx)}="v"`).join(',');
    for (const bad of [
      'm_a{k="\\"} 1\n', // unterminated escape
      'm_a{k "v"} 1\n', // missing '='
      'm_a{k=v} 1\n', // missing opening quote
      `m_a{k="${'x'.repeat(513)}"} 1\n`, // label value too long
      `m_a{${manyLabels}} 1\n`, // > 32 labels
      'm_a{k="v" x="y"} 1\n', // missing comma separator
      'm_a{k="v"\n', // unterminated brace
      'm_a{k="v",k="v2"} 1\n', // duplicate label key
      'm_a 1 bad_ts\n', // invalid timestamp literal
      'm_a{k="v"}1\n', // missing space before value
      `# ${'x'.repeat(2050)}\n`, // line too long
      '# TYPE a counter extra\n', // malformed # TYPE
      '# HELP bad-name desc\n', // invalid # HELP
      'a 1\n'.repeat(8193), // too many lines
    ]) {
      expect(() => parsePrometheusText(bad)).toThrow(MonitorError);
    }

    const padded = `${' '.repeat(1000)}m_trim 42${'\t'.repeat(1000)}\n`;
    const parsedPadded = parsePrometheusText(padded);
    expect(parsedPadded.samples[0]?.numericValue).toBe(42);
  });
});
