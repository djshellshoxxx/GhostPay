import { describe, expect, it } from 'vitest';
import { A, FakeRpc, healthy, manifest } from './fixtures.testutil.js';
import { createDedupeState, toPrometheus, toWebhook } from './output.js';
import { runOnce } from './run.js';
import { createW2Probe } from './w2.js';
import { createW4Probe, type W4Inputs } from './w4.js';
import { createW6Probe } from './w6.js';
import { w1Probe } from './w1.js';
import { w3Probe } from './w3.js';
import { MonitorError } from './errors.js';
import { W4_CONDITION, type Finding, type MonitorContext, type Probe } from './types.js';

const F = (o: Partial<Finding>): Finding => ({ id: 'W1', severity: 'info', subject: 'x', detail: 'd', ...o });

describe('toPrometheus', () => {
  it('matches the golden output', () => {
    const text = toPrometheus([
      F({ id: 'W1', severity: 'info', chainId: 1, subject: A.router }),
      F({ id: 'W1', severity: 'page', chainId: 1, subject: A.router }),
      F({ id: 'W3', severity: 'warn', subject: 'https://m.example/a"b\\c\nd' }),
    ]);
    expect(text).toBe(
      [
        '# HELP ghostpay_ops_finding_severity Severity of a finding (0 info, 1 warn, 2 page).',
        '# TYPE ghostpay_ops_finding_severity gauge',
        `ghostpay_ops_finding_severity{check="W1",chain_id="1",subject="${A.router}"} 2`,
        'ghostpay_ops_finding_severity{check="W3",subject="https://m.example/a\\"b\\\\c\\nd"} 1',
        '# HELP ghostpay_ops_check_severity Worst severity per check (0 info, 1 warn, 2 page).',
        '# TYPE ghostpay_ops_check_severity gauge',
        'ghostpay_ops_check_severity{check="W1"} 2',
        'ghostpay_ops_check_severity{check="W3"} 1',
        '',
      ].join('\n'),
    );
  });
  it('renders headers for no findings', () => {
    expect(toPrometheus([])).toContain('# TYPE ghostpay_ops_check_severity gauge\n');
  });
});

describe('toWebhook', () => {
  const snapshot: W4Inputs = {
    chainId: 84532, address: A.hot, balanceWei: 200n, balanceFloorWei: 100n,
    latestNonce: 0, pendingNonce: 0, maxNonceGap: 1,
    dailyUnreimbursedCapWei: 100n, unreimbursedGasWeiToday: 0n,
  };
  const metrics: NonNullable<W4Inputs['relayerMetrics']> = {
    chainId: snapshot.chainId, breakerState: 2, dailyBudgetRemainingWei: 1n, dailyBudgetUsedWei: undefined,
    hotBalanceWei: undefined, gasSpentWeiTotal: undefined, lossWeiTotal: undefined, minedRevertsTotal: undefined,
    lossBudgetDeniedTotal: undefined, lossBudgetOverflowTotal: undefined, quoteBudgetDeniedTotal: undefined,
  };
  const w4 = (input: Partial<W4Inputs>): Promise<Finding[]> =>
    runOnce([createW4Probe(() => ({ ...snapshot, ...input }))], { now: 0, manifests: [], rpcs: [] });

  it('keeps simultaneous W4 pages distinct without adding fields to the webhook', async () => {
    const alerts = await w4({ balanceWei: 5n, relayerMetrics: metrics });
    const state = createDedupeState();
    const payload = toWebhook([...alerts, ...alerts], 0, state, 10);
    const base = { id: 'W4', severity: 'page', chainId: 84532, subject: A.hot };
    expect(JSON.parse(JSON.stringify(payload))).toEqual({ version: 1, generatedAt: 10, findings: [
      { ...base, detail: 'balance 5 wei below floor 100' },
      { ...base, detail: 'relayer circuit breaker is open' },
    ] });
    expect(state.size).toBe(0);
    expect(toPrometheus(alerts)).toEqual(toPrometheus(alerts.slice(0, 1)));
  });

  it('sends a new W4 condition during suppression and expires each condition independently', async () => {
    const state = createDedupeState();
    const first = await w4({ balanceWei: 5n });
    const both = await w4({ balanceWei: 6n, relayerMetrics: metrics });
    expect(toWebhook(first, 1000, state, 10)?.findings).toEqual(first);
    expect(toWebhook(both, 1000, state, 50)?.findings).toEqual([both[1]]);
    expect(toWebhook(both, 1000, state, 60)).toBeNull();
    expect(toWebhook(both, 1000, state, 1010)?.findings).toEqual([both[0]]);
    expect(toWebhook(both, 1000, state, 1050)?.findings).toEqual([both[1]]);
  });

  it('separates W4 warnings, ignores moving counters and re-alerts on escalation', async () => {
    const state = createDedupeState();
    const warn = (count: bigint) => w4({
      balanceWei: 110n, pendingNonce: 2, unreimbursedGasWeiToday: 81n,
      relayerMetrics: { ...metrics, breakerState: 1, lossBudgetDeniedTotal: count, lossBudgetOverflowTotal: count, quoteBudgetDeniedTotal: count },
    });
    const warnings = await warn(12345n);
    expect(warnings).toHaveLength(7);
    expect(toWebhook(warnings, 1000, state, 10)?.findings).toEqual(warnings);
    expect(toWebhook(await warn(54321n), 1000, state, 20)).toBeNull();
    expect(JSON.stringify([...state.keys()])).not.toContain('12345');
    const pages = await w4({ balanceWei: 1n, pendingNonce: 3, unreimbursedGasWeiToday: 100n,
      relayerMetrics: { ...metrics, dailyBudgetRemainingWei: 0n } });
    expect(pages).toHaveLength(5);
    expect(toWebhook(pages, 1000, state, 30)?.findings).toEqual(pages);
  });

  it('separates W4 measurement faults without retaining error details or trusting an ambiguous old key', async () => {
    const state = createDedupeState();
    state.set(JSON.stringify(['W4', snapshot.chainId, snapshot.address, 'warn']), 0);
    const missing = await w4({ unreimbursedGasWeiToday: undefined });
    const reverts = await w4({ unreimbursedGasWeiToday: undefined,
      relayerMetrics: { ...metrics, breakerState: 0, minedRevertsTotal: 1n } });
    const alerts = [...missing, ...reverts, ...(await w4({ metricsError: 'OFFLINE_ONE' }))];
    expect(alerts).toHaveLength(3);
    expect(toWebhook(alerts, 1000, state, 10)?.findings).toEqual(alerts);
    expect(toWebhook(await w4({ metricsError: 'OFFLINE_TWO' }), 1000, state, 11)).toBeNull();
    expect(JSON.stringify([...state.keys()])).not.toContain('OFFLINE');
  });

  it('keeps the existing key for untagged findings, including generic W4 faults', () => {
    const state = createDedupeState();
    const generic = [F({ severity: 'warn' }), F({ id: 'W4', severity: 'warn', subject: 'monitor' })];
    expect(toWebhook(generic, 1000, state, 10)?.findings).toEqual(generic);
    expect([...state.keys()]).toEqual([JSON.stringify(['W1', null, 'x', 'warn']), JSON.stringify(['W4', null, 'monitor', 'warn'])]);
    expect(toWebhook(generic.map((f) => ({ ...f, detail: 'changed' })), 1000, state, 11)).toBeNull();
    const unrecognized = generic.map((f) => Object.assign({}, f, { [W4_CONDITION]: f.id === 'W4' ? 'arbitrary' : 'balance' }));
    expect(toWebhook(unrecognized, 1000, state, 12)).toBeNull();
    expect(state.size).toBe(2);
  });

  it('null when nothing, info only, or invalid window rejected', () => {
    const s = createDedupeState();
    expect(toWebhook([], 1000, s, 0)).toBeNull();
    expect(toWebhook([F({})], 1000, s, 0)).toBeNull();
    expect(() => toWebhook([], -1, s, 0)).toThrow(MonitorError);
    expect(() => toWebhook([], Number.NaN, s, 0)).toThrow(MonitorError);
  });
  it('dedupes within the window, re-alerts after, and on escalation', () => {
    const s = createDedupeState();
    const w = F({ severity: 'warn', chainId: 1, subject: A.router });
    const p = toWebhook([w, F({})], 1000, s, 10);
    expect(p).toEqual({ version: 1, generatedAt: 10, findings: [w] });
    expect(toWebhook([w], 1000, s, 500)).toBeNull();
    const esc = { ...w, severity: 'page' as const };
    expect(toWebhook([w, esc], 1000, s, 600)?.findings).toEqual([esc]);
    expect(toWebhook([w], 1000, s, 1010)?.findings).toEqual([w]);
    expect(toWebhook([w], 0, s, 1010)?.findings).toEqual([w]);
  });

  it('rejects invalid now and prevents backward clock skew or poisoned state from suppressing alerts', () => {
    const s = createDedupeState();
    expect(() => toWebhook([], 1000, s, Number.NaN)).toThrow(MonitorError);
    expect(() => toWebhook([], 1000, s, -1)).toThrow(MonitorError);

    const w = F({ severity: 'page', chainId: 1, subject: A.router });
    // dedupeWindowMs === 0 must NEVER suppress even if clock steps backwards
    s.set(JSON.stringify(['W1', 1, A.router, 'page']), 5_000);
    s.set(`W1|1|${A.router}|page`, 5_000);
    expect(toWebhook([w], 0, s, 1_000)?.findings).toEqual([w]);

    // Far-future poisoned timestamp in state must be pruned so alerts are not silenced forever
    const s2 = createDedupeState();
    s2.set(`W1|1|${A.router}|page`, 9_999_999_999_999);
    s2.set(JSON.stringify(['W1', 1, A.router, 'page']), 9_999_999_999_999);
    expect(toWebhook([w], 60_000, s2, 2_000_000_000)?.findings).toEqual([w]);
  });

  it('guards toPrometheus against prototype-property severities, NaN chainId, and CR injection', () => {
    const bad = [{ id: 'W1', severity: 'toString', chainId: Number.NaN, subject: 'x\ry', detail: 'd' }] as unknown as Finding[];
    const prom = toPrometheus(bad);
    expect(prom).not.toContain('NaN');
    expect(prom).not.toContain('\r');
  });
});

describe('runOnce', () => {
  const ctx: MonitorContext = { rpcs: [], manifests: [], now: 0 };
  it('turns throwing and malformed probes into warns', async () => {
    const boom: Probe = { id: 'W4', run: () => Promise.reject(new Error('https://k.example/secret')) };
    const bad: Probe = { id: 'W5', run: () => Promise.resolve(null as unknown as Finding[]) };
    const ok: Probe = { id: 'W6', run: () => Promise.resolve([F({ id: 'W6' })]) };
    const f = await runOnce([boom, bad, ok], ctx);
    expect(f.map((x) => [x.id, x.severity])).toEqual([['W4', 'warn'], ['W5', 'warn'], ['W6', 'info']]);
    expect(JSON.stringify(f)).not.toContain('secret');
  });
  it('tags adapter error codes only', async () => {
    const { ChainAdapterError } = await import('@ghostpay/chain-adapters');
    const p: Probe = { id: 'W1', run: () => Promise.reject(new ChainAdapterError('RPC_FAILURE', 'http://u')) };
    expect((await runOnce([p], ctx))[0]?.detail).toContain('RPC_FAILURE');
  });
});

describe('privacy: subjects are configured addresses or URLs only', () => {
  it('all probes against a hostile chain emit only configured subjects', async () => {
    const user = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    const m = manifest({ policy: true });
    const hostile = new FakeRpc({
      head: 50n,
      blockHash: () => `0x${'cc'.repeat(32)}`,
      logs: () => [{ address: user, topics: [], data: user, blockNumber: '0x1', blockHash: '0x', logIndex: '0x0' }],
      handler: (method, params) => (method === 'eth_chainId' ? '0x1' : healthy({ codes: { [A.router]: user } }, true)(method, params)),
    });
    const configured = new Set<string>([
      m.router, m.sweepRelayer, m.announcer, m.feeRecipient, m.policy?.implementation ?? '', m.policy?.factory ?? '',
      A.pToken, A.hot, 'https://mirror.example', 'monitor',
    ]);
    const ctx: MonitorContext = {
      rpcs: [hostile, hostile],
      manifests: [m],
      now: 0,
      release: {
        mirrors: ['https://mirror.example'],
        sha256sums: '',
        files: ['index.html'],
        manifestCopies: { 1: 'x' },
        fetch: () => Promise.reject(new Error(user)),
      },
    };
    const { createW5Probe } = await import('./w5.js');
    const findings = await runOnce(
      [
        w1Probe,
        createW2Probe({ tokensByChain: { 1: [A.pToken] } }),
        w3Probe,
        createW4Probe(() => ({
          chainId: 1, address: A.hot, balanceWei: 0n, balanceFloorWei: 1n, latestNonce: 0, pendingNonce: 0,
          maxNonceGap: 1, unreimbursedGasWeiToday: 0n, dailyUnreimbursedCapWei: 1n,
        })),
        createW5Probe({ baselinePerBlock: 0.001, windowBlocks: 10 }),
        createW6Probe(),
      ],
      ctx,
    );
    expect(findings.length).toBeGreaterThan(5);
    for (const f of findings) {
      expect(configured.has(f.subject)).toBe(true);
      expect(f.detail.toLowerCase()).not.toContain(user);
    }
  });

  it('wordToBigint returns null for non-hex 66-character strings instead of throwing SyntaxError', async () => {
    const { wordToBigint } = await import('./util.js');
    expect(wordToBigint(`0x${'g'.repeat(64)}`)).toBeNull();
    expect(wordToBigint(`0x${'0'.repeat(63)}1`)).toBe(1n);
  });

  it('bounds DedupeState to MAX_DEDUPE_ENTRIES by evicting oldest keys and validates malformed URLs', async () => {
    const { MAX_DEDUPE_ENTRIES } = await import('./output.js');
    const { hasUnsafeCredentialsOrInvalidUrl, validateFetchUrl } = await import('./url.js');
    const st = createDedupeState();
    for (let i = 0; i < MAX_DEDUPE_ENTRIES; i += 1) {
      st.set(`old-${String(i)}`, 1_000);
    }
    const payload = toWebhook([F({ id: 'W1', severity: 'page', subject: '0x1' })], 60_000, st, 2_000);
    expect(payload?.findings).toHaveLength(1);
    expect(st.size).toBe(MAX_DEDUPE_ENTRIES);
    expect(st.has('old-0')).toBe(false);

    expect(() => validateFetchUrl('http://[::1', 'testUrl')).toThrow();
    expect(hasUnsafeCredentialsOrInvalidUrl('http://[::1')).toBe(true);
  });

  it('rejects IPv4-compat, SIIT, and reserved IPv6 CIDRs in isPublicIp and redacts password-only credentials in sanitizeMonitorText', async () => {
    const { isPublicIp, sanitizeMonitorText, validateFetchUrl, validatePublicHttpsUrl } = await import('./url.js');
    for (const badIp of [
      '127.0.0.1',
      '10.0.0.1',
      '169.254.169.254',
      '::7f00:1',
      '::127.0.0.1',
      '::169.254.169.254',
      '::ffff:0:127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:8.8.8.8',
      '2001:10::1',
      '2001:2::1',
      '3fff::1',
      '5f00::1',
    ]) {
      expect(isPublicIp(badIp), badIp).toBe(false);
    }
    expect(isPublicIp('1.1.1.1')).toBe(true);
    expect(isPublicIp('8.8.8.8')).toBe(true);
    expect(isPublicIp('2606:4700:4700::1111')).toBe(true);
    expect(validatePublicHttpsUrl('https://1.1.1.1/hook', 'webhook').hostname).toBe('1.1.1.1');
    expect(() => validateFetchUrl('http://localhost../metrics', 'm')).toThrow();
    expect(() => validateFetchUrl('https://metadata.google.internal../metrics', 'm')).toThrow();

    expect(sanitizeMonitorText('boom https://:secret@example.com/path')).toBe('boom https://[REDACTED]@example.com/path');
    expect(sanitizeMonitorText('boom wss://:tok@example.com/ws')).toBe('boom wss://[REDACTED]@example.com/ws');
    expect(sanitizeMonitorText('boom https://u:p@example.com/a')).toBe('boom https://[REDACTED]@example.com/a');
  });
});
