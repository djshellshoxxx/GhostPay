// Deterministic 10,000-case fuzz suite for @ghostpay/ops-monitor.
// Seed base: 202612090 (distinct per-class seeds: 202612091..202612096).
// Total runs: 2,000 + 1,500 + 2,000 + 1,500 + 1,500 + 1,500 = 10,000 cases.
import { ChainAdapterError, loadDeployment, manifestDigest, type RpcClient, type RpcLog } from '@ghostpay/chain-adapters';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keccak256 } from 'viem';
import {
  MAX_DEDUPE_ENTRIES,
  MAX_METRICS_BYTES,
  MonitorError,
  createDedupeState,
  createW2Probe,
  createW4Probe,
  createW5Probe,
  createW6Probe,
  extractRelayerChainMetrics,
  parseArgs,
  parseOpsConfig,
  parsePrometheusText,
  parseSha256Sums,
  runCli,
  runOnce,
  toPrometheus,
  toWebhook,
  w1Probe,
  w3Probe,
  type CliDeps,
  type Finding,
  type ProbeId,
  type Severity,
  type W4Inputs,
} from './index.js';
import { fetchBytes, sha256Hex } from './fetcher.js';
import { A, CODE, FakeRpc, healthy, manifest, numWord } from './fixtures.testutil.js';

const SEED_BASE = 202_612_090;
const PROTO_BASELINE = Object.getOwnPropertyNames(Object.prototype).sort();
const SECRET_CANARY = 'https://user:top-secret-canary@rpc.invalid/key-12345';

function assertPrototypeClean(): void {
  expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(PROTO_BASELINE);
  expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();
}

const TEST_SK = new Uint8Array(32).fill(7);
const TEST_KEY = Array.from(secp256k1.getPublicKey(TEST_SK, true), (b) => b.toString(16).padStart(2, '0')).join('');
let SIGNED_MANIFEST = '';

beforeAll(() => {
  const raw = JSON.stringify({
    chainId: 84532,
    announcer: A.announcer,
    router: A.router,
    sweepRelayer: A.sweep,
    feeRecipient: A.fee,
    feeBps: 25,
    deployTx: { router: `0x${'ab'.repeat(32)}`, sweepRelayer: `0x${'ab'.repeat(32)}` },
    solcVersion: '0.8.28',
    commit: 'a'.repeat(40),
    bytecodeHashes: { router: keccak256(CODE.router), sweepRelayer: keccak256(CODE.sweep) },
    date: '2026-10-21T00:00:00Z',
  });
  const m = loadDeployment(raw, 84532);
  const digest = Uint8Array.from(manifestDigest(m).slice(2).match(/../g) ?? [], (h) => parseInt(h, 16));
  const sig = `0x${Array.from(secp256k1.sign(digest, TEST_SK, { prehash: false, lowS: true }), (b) => b.toString(16).padStart(2, '0')).join('')}`;
  SIGNED_MANIFEST = JSON.stringify({ ...(JSON.parse(raw) as Record<string, unknown>), signature: sig });
});

afterAll(() => {
  assertPrototypeClean();
});

describe('@ghostpay/ops-monitor seeded 10,000-case fuzz suite', () => {
  it('class 1 (2,000 runs, seed 202612091): Prometheus parser, relayer extraction, and toPrometheus rendering invariants', () => {
    const arbUint = fc.bigInt({ min: 0n, max: (1n << 200n) - 1n });
    const arbToken = fc.constantFrom(
      'relayer_breaker_state{chain_id="1"} 0\n',
      'relayer_loss_wei_total{chain_id="1"} ',
      'NaN',
      '+Inf',
      '-Inf',
      '-1',
      '-0',
      '1e+99',
      '1.5',
      '0x10',
      '__proto__',
      '\\x',
      '"',
      '\r',
      '\x00',
      '{',
      '}',
      '\n',
    );
    const arbHostileProm = fc.oneof(
      fc.string({ maxLength: 300 }),
      fc.array(arbToken, { minLength: 1, maxLength: 24 }).map((parts) => parts.join('')),
    );
    const arbFinding = fc.record({
      id: fc.constantFrom<ProbeId>('W1', 'W2', 'W3', 'W4', 'W5', 'W6'),
      severity: fc.oneof(fc.constantFrom<Severity>('info', 'warn', 'page'), fc.constant('toString' as Severity)),
      chainId: fc.oneof(fc.constant(undefined), fc.integer({ min: -5, max: 100_000 }), fc.constant(Number.NaN)),
      subject: fc.string({ maxLength: 80 }),
      detail: fc.string({ maxLength: 120 }),
    });

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.constantFrom<0 | 1 | 2>(0, 1, 2),
        arbUint,
        arbUint,
        fc.option(arbUint, { nil: undefined }),
        fc.option(arbUint, { nil: undefined }),
        arbHostileProm,
        fc.array(arbFinding, { maxLength: 10 }),
        (chainId, breaker, usedWei, remWei, lossWei, deniedCount, hostileText, findings) => {
          // Valid relayer Prometheus text always round-trips exact values without fabricating absent counters
          const lines = [
            '# TYPE relayer_breaker_state gauge',
            `relayer_breaker_state{chain_id="${String(chainId)}"} ${String(breaker)}`,
            '# TYPE relayer_daily_budget_used_wei gauge',
            `relayer_daily_budget_used_wei{chain_id="${String(chainId)}"} ${usedWei.toString()}`,
            '# TYPE relayer_daily_budget_remaining_wei gauge',
            `relayer_daily_budget_remaining_wei{chain_id="${String(chainId)}"} ${remWei.toString()}`,
          ];
          if (lossWei !== undefined) {
            lines.push('# TYPE relayer_loss_wei_total counter', `relayer_loss_wei_total{chain_id="${String(chainId)}"} ${lossWei.toString()}`);
          }
          if (deniedCount !== undefined) {
            lines.push('# TYPE relayer_loss_budget_denied_total counter', `relayer_loss_budget_denied_total{chain_id="${String(chainId)}"} ${deniedCount.toString()}`);
          }
          const parsed = parsePrometheusText(`${lines.join('\n')}\n`);
          const extracted = extractRelayerChainMetrics(parsed, chainId);
          expect(extracted.breakerState).toBe(breaker);
          expect(extracted.dailyBudgetUsedWei).toBe(usedWei);
          expect(extracted.dailyBudgetRemainingWei).toBe(remWei);
          expect(extracted.lossWeiTotal).toBe(lossWei);
          expect(extracted.lossBudgetDeniedTotal).toBe(deniedCount);
          expect(extracted.minedRevertsTotal).toBeUndefined();

          // Hostile Prometheus input either parses safely (finite >= 0) or throws MonitorError('FETCH_FAILED')
          try {
            const p = parsePrometheusText(hostileText);
            for (const s of p.samples) {
              expect(Number.isFinite(s.numericValue) && s.numericValue >= 0).toBe(true);
            }
          } catch (e) {
            expect(e).toBeInstanceOf(MonitorError);
            expect((e as MonitorError).code).toBe('FETCH_FAILED');
          }

          // toPrometheus never emits NaN, CR, or NUL
          const rendered = toPrometheus(findings as Finding[]);
          expect(rendered.endsWith('\n')).toBe(true);
          expect(rendered).not.toContain('NaN');
          expect(rendered).not.toContain('\r');
          expect(rendered).not.toContain('\x00');
          assertPrototypeClean();
        },
      ),
      { seed: SEED_BASE + 1, numRuns: 2000 },
    );
  });

  it('class 2 (1,500 runs, seed 202612092): toWebhook dedupe, clock skew, state capacity, and JSON serialization', () => {
    const arbBatch = fc.array(
      fc.record({
        id: fc.constantFrom<ProbeId>('W1', 'W2', 'W3', 'W4', 'W5', 'W6'),
        severity: fc.constantFrom<Severity>('info', 'warn', 'page'),
        chainId: fc.option(fc.integer({ min: 1, max: 100 }), { nil: undefined }),
        subject: fc.oneof(fc.constant('s|1'), fc.constant('https://m.example'), fc.string({ maxLength: 32 })),
        detail: fc.string({ maxLength: 40 }),
      }),
      { maxLength: 16 },
    );

    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            arbBatch,
            fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 600_000 }), fc.constant(-1), fc.constant(Number.NaN)),
            fc.oneof(fc.integer({ min: 0, max: 2_000_000_000 }), fc.constant(-5), fc.constant(Number.POSITIVE_INFINITY)),
          ),
          { minLength: 1, maxLength: 8 },
        ),
        (steps) => {
          const state = createDedupeState();
          // Seed a poisoned far-future entry occasionally
          state.set('poisoned', 9_999_999_999_999);
          for (const [rawFindings, win, now] of steps) {
            const findings: Finding[] = rawFindings.map((f) =>
              f.chainId === undefined ? { id: f.id, severity: f.severity, subject: f.subject, detail: f.detail } : (f as Finding),
            );
            if (!Number.isFinite(win) || win < 0 || !Number.isFinite(now) || now < 0) {
              expect(() => toWebhook(findings, win, state, now)).toThrow(MonitorError);
              continue;
            }
            const payload = toWebhook(findings, win, state, now);
            expect(state.size).toBeLessThanOrEqual(MAX_DEDUPE_ENTRIES);
            for (const [, ts] of state) {
              expect(Number.isFinite(ts) && ts >= 0).toBe(true);
            }
            if (payload !== null) {
              expect(payload.version).toBe(1);
              expect(payload.generatedAt).toBe(now);
              expect(payload.findings.every((f) => f.severity === 'warn' || f.severity === 'page')).toBe(true);
              expect(() => JSON.stringify(payload)).not.toThrow();
            }
            if (win === 0) {
              expect(state.size).toBe(0);
              const alerts = findings.filter((f) => f.severity !== 'info');
              if (alerts.length > 0) expect(payload).not.toBeNull();
            }
          }
          assertPrototypeClean();
        },
      ),
      { seed: SEED_BASE + 2, numRuns: 1500 },
    );
  });

  it('class 3a (1,500 runs, seed 202612093): parseOpsConfig and parseArgs validation invariants', () => {
    const validBase = () => ({
      chains: [{ chainId: 84532, rpcUrlEnvs: ['RPC_A', 'RPC_B'], manifestFile: '/m/84532.json', tokens: [A.pToken] }],
      release: { mirrors: ['https://pay.example.org'], sha256sumsFile: '/SHA256SUMS', files: ['index.html'] },
      relayer: { chainId: 84532, address: A.hot, balanceFloorWei: '10', maxNonceGap: 2, dailyUnreimbursedCapWei: '100', metricsUrlEnv: 'M_URL' },
      announcements: { baselinePerBlock: 0.5, windowBlocks: 10 },
      output: { prometheusFile: '/p.prom', webhookUrlEnv: 'HOOK', dedupeMinutes: 5, stateFile: '/st.json' },
    });

    const badMirror = fc.constantFrom(
      'http://pay.example.org',
      'https://u:p@pay.example.org',
      'https://:p@pay.example.org',
      'https://169.254.169.254',
      'https://127.0.0.1',
      'https://[::ffff:127.0.0.1]',
      'https://[::127.0.0.1]',
      'https://[::ffff:0:127.0.0.1]',
      'https://localhost../',
      'https://metadata.google.internal../',
      'https://pay.example.org?q=1',
      'https://internal.corp',
      'not-a-url',
    );
    const badFile = fc.constantFrom('../etc/passwd', '%2e%2e/etc/passwd', '/abs', 'a\\b', 'a?b', 'a#b', 'a\x00b', '');

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 9 }),
        badMirror,
        badFile,
        fc.string({ maxLength: 24 }),
        fc.array(fc.string({ maxLength: 16 }), { maxLength: 5 }),
        (mode, mirror, file, secretNoise, argv) => {
          const parsedArgs = parseArgs(argv);
          if (parsedArgs !== undefined) {
            expect(parsedArgs.config.length).toBeGreaterThan(0);
            expect(parsedArgs.config.startsWith('--')).toBe(false);
          }

          const cfg: Record<string, unknown> = validBase();
          if (mode === 0) cfg['__proto__'] = { polluted: true };
          else if (mode === 1) (cfg['release'] as Record<string, unknown>)['mirrors'] = [mirror];
          else if (mode === 2) (cfg['release'] as Record<string, unknown>)['files'] = [file];
          else if (mode === 3) (cfg['relayer'] as Record<string, unknown>)['address'] = `BAD-${secretNoise}`;
          else if (mode === 4) {
            delete (cfg['relayer'] as Record<string, unknown>)['metricsUrlEnv'];
            (cfg['relayer'] as Record<string, unknown>)['metricsTokenEnv'] = 'TOK';
          } else if (mode === 5) (cfg['output'] as Record<string, unknown>)['dedupeMinutes'] = -1;
          else if (mode === 6) delete (cfg['output'] as Record<string, unknown>)['stateFile'];
          else if (mode === 7) ((cfg['chains'] as Record<string, unknown>[])[0] as Record<string, unknown>)['tokens'] = [A.pToken, A.pToken];
          else if (mode === 8) cfg['unknownKey'] = secretNoise;

          if (mode === 9) {
            const parsed = parseOpsConfig(cfg);
            expect(parsed.chains).toHaveLength(1);
          } else {
            try {
              parseOpsConfig(cfg);
              expect.unreachable('expected parseOpsConfig to reject mutated config');
            } catch (e) {
              expect(e).toBeInstanceOf(MonitorError);
              expect((e as MonitorError).code).toBe('INVALID_CONFIG');
              if (secretNoise.length >= 6) expect((e as Error).message).not.toContain(secretNoise);
            }
          }
          assertPrototypeClean();
        },
      ),
      { seed: SEED_BASE + 3, numRuns: 1500 },
    );
  });

  it('class 3b (500 runs, seed 202612120): runCli stateFile persistence and prototype isolation', async () => {
    const stateNoise = fc.oneof(
      fc.string({ maxLength: 160 }),
      fc.constant('{"__proto__":1e20,"constructor":9999999999999}'),
      fc.constant('[1,2,3]'),
      fc.dictionary(fc.constantFrom('k1', '__proto__', 'constructor', 'W1|84532|x|page'), fc.oneof(fc.integer({ min: -100, max: 9_999_999_999_999 }), fc.constant(null), fc.string({ maxLength: 10 })), { maxKeys: 5 }).map((d) => JSON.stringify(d)),
    );
    await fc.assert(
      fc.asyncProperty(stateNoise, async (stText) => {
        const files = new Map<string, string>([
          ['/m/84532.json', SIGNED_MANIFEST],
          ['/cfg.json', JSON.stringify({
            chains: [{ chainId: 84532, rpcUrlEnvs: ['RPC_A'], manifestFile: '/m/84532.json' }],
            output: { webhookUrlEnv: 'HOOK', stateFile: '/st.json', dedupeMinutes: 60 },
          })],
          ['/st.json', stText],
        ]);
        const posts: string[] = [];
        const deps: Partial<CliDeps> = {
          readText: (p) => (files.has(p) ? Promise.resolve(files.get(p) as string) : Promise.reject(new Error('ENOENT'))),
          writeAtomic: (p, t) => { files.set(p, t); return Promise.resolve(); },
          createRpc: (chainId) => Promise.resolve(new FakeRpc({
            chainId,
            handler: (m, p) => (m === 'eth_chainId' ? '0x14a34' : healthy({ codes: { [A.router]: '0x6000' } })(m, p)),
            head: 1000n,
            blockHash: () => `0x${'01'.repeat(32)}`,
          })),
          postJson: (_u, body) => { posts.push(body); return Promise.resolve(true); },
          now: () => 1_900_000_000_000,
          stdout: () => undefined,
          stderr: () => undefined,
          releaseKeys: [TEST_KEY],
        };
        const code = await runCli(['--config', '/cfg.json'], {
          RPC_A: 'https://rpc-a.example/k1',
          HOOK: 'https://hooks.example/alert',
        }, deps);
        expect([0, 1, 2, 3]).toContain(code);
        expect(code).toBe(2);
        const saved = files.get('/st.json') ?? '{}';
        expect(saved).not.toContain('"__proto__"');
        assertPrototypeClean();
      }),
      { seed: SEED_BASE + 30, numRuns: 500 },
    );
  });

  it('class 4 (1,500 runs, seed 202612094): W1 and W2 RPC response parsing, revert vs transport classification, and secret isolation', async () => {
    const arbCallOutcome = fc.constantFrom<
      'zero' | 'one' | 'two' | 'empty' | 'badHex' | 'execRevert' | 'halted' | 'transport' | 'rawErr'
    >('zero', 'one', 'two', 'empty', 'badHex', 'execRevert', 'halted', 'transport', 'rawErr');
    const arbCodeOutcome = fc.constantFrom<'match' | 'drift' | 'empty' | 'badHex' | 'throwSecret'>(
      'match', 'drift', 'empty', 'badHex', 'throwSecret',
    );

    await fc.assert(
      fc.asyncProperty(arbCodeOutcome, arbCallOutcome, arbCallOutcome, async (codeOut, tokOut, nativeOut) => {
        const base = healthy({});
        const rpc = new FakeRpc({
          head: 10n,
          handler: (m, params) => {
            if (m === 'eth_getCode') {
              if (codeOut === 'match') return base(m, params);
              if (codeOut === 'drift') return '0x6000';
              if (codeOut === 'empty') return '0x';
              if (codeOut === 'badHex') return 'not-hex';
              throw new Error(SECRET_CANARY);
            }
            const c = (params as { to: string; data?: string }[])[0];
            if (c?.to === A.pToken) {
              if (tokOut === 'zero') return numWord(0n);
              if (tokOut === 'one') return numWord(1n);
              if (tokOut === 'two') return numWord(2n);
              if (tokOut === 'empty') return '0x';
              if (tokOut === 'badHex') return 'oops';
              if (tokOut === 'execRevert') throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32000', { reverted: true, executionReverted: true });
              if (tokOut === 'halted') throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32000', { reverted: true, executionReverted: false });
              if (tokOut === 'transport') throw new ChainAdapterError('RPC_FAILURE', 'transport failure');
              throw new Error(SECRET_CANARY);
            }
            if (c?.to === A.fee && c?.data === undefined) {
              if (nativeOut === 'empty' || nativeOut === 'zero') return '0x';
              if (nativeOut === 'badHex') return 'bad';
              if (nativeOut === 'execRevert' || nativeOut === 'halted') {
                throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32000', { reverted: true, executionReverted: nativeOut === 'execRevert' });
              }
              if (nativeOut === 'transport') throw new ChainAdapterError('RPC_FAILURE', 'transport failure');
              throw new Error(SECRET_CANARY);
            }
            return base(m, params);
          },
        });
        const f = await runOnce([w1Probe, createW2Probe({ tokensByChain: { 1: [A.pToken] } })], {
          rpcs: [rpc],
          manifests: [manifest()],
          now: 0,
        });
        expect(f.length).toBeGreaterThanOrEqual(2);
        const w2 = f.filter((x) => x.id === 'W2');
        if (tokOut === 'halted' || tokOut === 'transport' || tokOut === 'rawErr' || tokOut === 'two' || tokOut === 'empty' || tokOut === 'badHex') {
          expect(w2.some((x) => x.severity === 'warn')).toBe(true);
          expect(w2.some((x) => x.severity === 'info')).toBe(false);
        }
        expect(JSON.stringify(f)).not.toContain('top-secret-canary');
      }),
      { seed: SEED_BASE + 4, numRuns: 1500 },
    );
  });

  it('class 5 (1,500 runs, seed 202612095): W3 parseSha256Sums, w3Probe, and fetchBytes boundary inputs', async () => {
    const arbMax = fc.oneof(
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
      fc.integer({ min: -5, max: 32 }),
      fc.constant(1.5),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.string({ maxLength: 160 }),
        fc.constantFrom('a.js', './a.js', '../a.js', '/a.js', 'a\x00b'),
        fc.string({ maxLength: 48 }),
        arbMax,
        fc.boolean(),
        async (noiseSums, filePath, payload, maxBytes, useCredMirror) => {
          const validHash = sha256Hex(payload);
          const candidateSums = `${validHash}  a.js\n${noiseSums}`;
          try {
            const parsed = parseSha256Sums(candidateSums);
            for (const [k, v] of parsed) {
              expect(k).not.toContain('..');
              expect(k.startsWith('/')).toBe(false);
              expect(v).toMatch(/^[0-9a-f]{64}$/);
            }
          } catch (e) {
            expect(e).toBeInstanceOf(MonitorError);
          }

          if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
            await expect(
              fetchBytes({ mirrors: [], sha256sums: '', files: [], maxBytes }, 'https://m.example', 'a.js'),
            ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
            return;
          }

          const mirror = useCredMirror ? 'https://user:secret-fuzz@m.example' : 'https://m.example';
          const f = await w3Probe.run({
            rpcs: [],
            manifests: [],
            now: 0,
            release: {
              mirrors: [mirror],
              sha256sums: `${validHash}  a.js\n`,
              files: [filePath],
              maxBytes,
              fetch: () => Promise.resolve({
                ok: true,
                status: 200,
                arrayBuffer: () => Promise.resolve(new TextEncoder().encode(payload).buffer),
              }),
            },
          });
          expect(f.length).toBeGreaterThanOrEqual(1);
          expect(JSON.stringify(f)).not.toContain('secret-fuzz');
          if (useCredMirror || filePath !== 'a.js' || Buffer.byteLength(payload) > maxBytes) {
            expect(f.every((x) => x.severity === 'warn')).toBe(true);
          }
          expect(MAX_METRICS_BYTES).toBe(1024 * 1024);
        },
      ),
      { seed: SEED_BASE + 5, numRuns: 1500 },
    );
  });

  it('class 6 (1,500 runs, seed 202612096): W4, W5, and W6 boundary inputs and RPC responses', async () => {
    const GOOD = `0x${'aa'.repeat(32)}`;
    const UPPER = `0x${'AA'.repeat(32)}`;
    const ALT = `0x${'bb'.repeat(32)}`;

    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: -2n, max: 1000n }),
        fc.integer({ min: -1, max: 20 }),
        fc.integer({ min: -1, max: 20 }),
        fc.oneof(fc.constant(Number.NaN), fc.constant(-0.2), fc.constant(0.2), fc.constant(1.5)),
        fc.oneof(fc.constant(Number.NaN), fc.constant(1.5), fc.integer({ min: -1, max: 12 })),
        fc.constantFrom<unknown>('0x1', '0x2', SECRET_CANARY, 123, null),
        fc.constantFrom<string | null>(GOOD, UPPER, ALT, null, 'bad-hash'),
        async (bal, latestN, pendingN, minFeeShare, conf, chainIdResp, blockHash) => {
          // W4
          const w4 = createW4Probe((): W4Inputs => ({
            chainId: 1,
            address: A.hot,
            balanceWei: bal,
            balanceFloorWei: 100n,
            latestNonce: latestN,
            pendingNonce: pendingN,
            maxNonceGap: 2,
            dailyUnreimbursedCapWei: 100n,
            metricsError: 'FETCH_FAILED',
          }));
          if (bal < 0n || latestN < 0 || pendingN < latestN) {
            await expect(w4.run({ rpcs: [], manifests: [], now: 0 })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
          } else {
            const out4 = await w4.run({ rpcs: [], manifests: [], now: 0 });
            expect(out4.some((x) => x.severity === 'warn')).toBe(true);
            if (bal < 100n) expect(out4.some((x) => x.severity === 'page')).toBe(true);
          }

          // W5
          if (!Number.isFinite(minFeeShare) || minFeeShare < 0 || minFeeShare > 1) {
            expect(() => createW5Probe({ baselinePerBlock: 1, minFeeShare })).toThrow(MonitorError);
          } else {
            const w5 = createW5Probe({ baselinePerBlock: 1, windowBlocks: 10, minFeeShare });
            const r5 = new FakeRpc({ head: 50n, handler: () => null, logs: () => [{ removed: true } as RpcLog] });
            const out5 = await w5.run({ rpcs: [r5], manifests: [manifest()], now: 0 });
            expect(out5[0]?.severity).toBe('info');
          }

          // W6
          if (!Number.isSafeInteger(conf) || conf < 0 || conf > 1000) {
            expect(() => createW6Probe({ confirmations: conf })).toThrow(MonitorError);
          } else {
            const w6 = createW6Probe({ confirmations: conf });
            const rA: RpcClient = new FakeRpc({ head: 100n, blockHash: () => GOOD, handler: () => '0x1' });
            const rB: RpcClient = new FakeRpc({
              head: 100n,
              blockHash: blockHash === null ? () => null : () => blockHash,
              handler: () => chainIdResp,
            });
            const out6 = await w6.run({ rpcs: [rA, rB], manifests: [manifest()], now: 0 });
            expect(JSON.stringify(out6)).not.toContain('top-secret-canary');
            if (chainIdResp === '0x1' && (blockHash === GOOD || blockHash === UPPER)) {
              expect(out6).toEqual([expect.objectContaining({ severity: 'info' })]);
            }
          }
        },
      ),
      { seed: SEED_BASE + 6, numRuns: 1500 },
    );
  });
});
