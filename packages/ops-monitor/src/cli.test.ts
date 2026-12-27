import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalManifestJson, loadDeployment, manifestDigest, manifestSigningBytes, verifyTextManifestSignature, type ReleaseKey, type RpcClient } from '@ghostpay/chain-adapters';
import { keccak256, toBytes } from 'viem';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultDeps, parseArgs, runCli, type CliDeps } from './cli.js';
import type { FetchLike } from './types.js';
import { A, CODE, FakeRpc, healthy } from './fixtures.testutil.js';

const CHAIN = 84532;
const z = `0x${'ab'.repeat(32)}`;
const MANIFEST = JSON.stringify({
  chainId: CHAIN,
  announcer: A.announcer,
  router: A.router,
  sweepRelayer: A.sweep,
  feeRecipient: A.fee,
  feeBps: 25,
  deployTx: { router: z, sweepRelayer: z },
  solcVersion: '0.8.28',
  commit: 'a'.repeat(40),
  bytecodeHashes: { router: keccak256(CODE.router), sweepRelayer: keccak256(CODE.sweep) },
  date: '2026-10-21T00:00:00Z',
});
const TEST_SK = new Uint8Array(32).fill(7);
const TEST_KEY = Array.from(secp256k1.getPublicKey(TEST_SK, true), (byte) => byte.toString(16).padStart(2, '0')).join('');
function signManifest(text: string, privateKey = TEST_SK): string {
  const manifestChain = JSON.parse(text) as { chainId: number };
  const manifest = loadDeployment(text, manifestChain.chainId);
  const digest = Uint8Array.from(manifestDigest(manifest).slice(2).match(/../g) ?? [], (byte) => parseInt(byte, 16));
  const signature = `0x${Array.from(secp256k1.sign(digest, privateKey, { prehash: false, lowS: true }), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  return JSON.stringify({ ...(JSON.parse(text) as Record<string, unknown>), signature });
}
const SIGNED_MANIFEST = signManifest(MANIFEST);
const CONFIG = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    chains: [{ chainId: CHAIN, rpcUrlEnvs: ['RPC_A', 'RPC_B'], manifestFile: '/m/84532.json' }],
    output: { prometheusFile: '/out/ops.prom' },
    ...over,
  });
const ENV = { RPC_A: 'https://rpc-a.example/key-a', RPC_B: 'https://rpc-b.example/key-b', HOOK: 'https://hooks.example/secret-path' };
const hash = (n: bigint): string => `0x${n.toString(16).padStart(64, '0')}`;

interface Rig {
  readonly deps: Partial<CliDeps>;
  readonly files: Map<string, string>;
  readonly out: string[];
  readonly err: string[];
  readonly posts: { url: string; body: string }[];
  now: number;
}

function rig(opts: { files?: Record<string, string>; handler?: ReturnType<typeof healthy>; post?: boolean; lie?: boolean } = {}): Rig {
  const files = new Map<string, string>(Object.entries({ '/m/84532.json': SIGNED_MANIFEST, '/cfg.json': CONFIG(), ...opts.files }));
  const r: Rig = { files, out: [], err: [], posts: [], now: 1_900_000_000_000, deps: {} };
  let n = 0;
  (r as { deps: Partial<CliDeps> }).deps = {
    readText: (p) => (files.has(p) ? Promise.resolve(files.get(p) as string) : Promise.reject(new Error('ENOENT'))),
    writeAtomic: (p, t) => {
      files.set(p, t);
      return Promise.resolve();
    },
    createRpc: (chainId): Promise<RpcClient> => {
      n += 1;
      const liar = opts.lie === true && n === 2;
      return Promise.resolve(new FakeRpc({ chainId, handler: (m, p) => (m === 'eth_chainId' ? '0x14a34' : (opts.handler ?? healthy({}))(m, p)), head: 1000n, blockHash: () => (liar ? hash(999n) : hash(1n)) }));
    },
    postJson: (url, body) => {
      r.posts.push({ url, body });
      return Promise.resolve(opts.post !== false);
    },
    now: () => r.now,
    stdout: (l) => r.out.push(l),
    stderr: (l) => r.err.push(l),
    releaseKeys: [TEST_KEY],
  };
  return r;
}

describe('parseArgs', () => {
  it('requires --config and rejects unknown flags', () => {
    expect(parseArgs(['--config', 'a.json'])).toEqual({ config: 'a.json', dryRun: false, print: false });
    expect(parseArgs(['--config', 'a.json', '--dry-run', '--print'])).toEqual({ config: 'a.json', dryRun: true, print: true });
    expect(parseArgs([])).toBeUndefined();
    expect(parseArgs(['--config'])).toBeUndefined();
    expect(parseArgs(['--config', '--dry-run'])).toBeUndefined();
    expect(parseArgs(['--config', 'a.json', '--exec', 'rm'])).toBeUndefined();
    expect(parseArgs(['--config', ''])).toBeUndefined();
    expect(parseArgs(['--config', 'a.json', '--config', 'b.json'])).toBeUndefined();
  });
});

describe('runCli', () => {
  it('prints usage and exits 3 on bad arguments', async () => {
    const r = rig();
    expect(await runCli([], ENV, r.deps)).toBe(3);
    expect(r.err.join('\n')).toContain('usage:');
  });

  it('healthy chain: exit 0, writes the Prometheus file, sends no webhook', async () => {
    const r = rig();
    const code0 = await runCli(['--config', '/cfg.json'], ENV, r.deps);
    expect(code0).toBe(0);
    expect(r.files.get('/out/ops.prom')).toContain('ghostpay_ops_check_severity{check="W1"} 0');
    expect(r.posts).toHaveLength(0);
    expect(r.out.join('\n')).toMatch(/^info W1 chain=84532 /m);
  });

  it('a single provider is a warn (exit 1); a lying provider is a page (exit 2)', async () => {
    const single = rig({ files: { '/cfg.json': CONFIG({ chains: [{ chainId: CHAIN, rpcUrlEnvs: ['RPC_A'], manifestFile: '/m/84532.json' }] }) } });
    expect(await runCli(['--config', '/cfg.json'], ENV, single.deps)).toBe(1);
    const lie = rig({ lie: true });
    expect(await runCli(['--config', '/cfg.json'], ENV, lie.deps)).toBe(2);
  });

  it('detects on-chain code drift (page) and never prints RPC URLs or keys', async () => {
    const r = rig({ handler: healthy({ codes: { [A.router]: '0x6000' } }) });
    expect(await runCli(['--config', '/cfg.json'], ENV, r.deps)).toBe(2);
    const text = [...r.out, ...r.err, r.files.get('/out/ops.prom') ?? ''].join('\n');
    expect(text).not.toContain('key-a');
    expect(text).not.toContain('rpc-a.example');
  });

  it('--dry-run writes and sends nothing; --print shows the Prometheus text', async () => {
    const r = rig({ files: { '/cfg.json': CONFIG({ output: { prometheusFile: '/out/ops.prom', webhookUrlEnv: 'HOOK', stateFile: '/st.json' } }) }, handler: healthy({ codes: { [A.router]: '0x6000' } }) });
    expect(await runCli(['--config', '/cfg.json', '--dry-run', '--print'], ENV, r.deps)).toBe(2);
    expect(r.files.has('/out/ops.prom')).toBe(false);
    expect(r.posts).toHaveLength(0);
    expect(r.out.join('\n')).toContain('# TYPE ghostpay_ops_finding_severity gauge');
  });

  it('posts new warn/page findings once, remembering them across runs', async () => {
    const files = { '/cfg.json': CONFIG({ output: { webhookUrlEnv: 'HOOK', stateFile: '/st.json', dedupeMinutes: 60 } }) };
    const r = rig({ files, handler: healthy({ codes: { [A.router]: '0x6000' } }) });
    expect(await runCli(['--config', '/cfg.json'], ENV, r.deps)).toBe(2);
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0]?.url).toBe('https://hooks.example/secret-path');
    expect(JSON.parse(r.posts[0]?.body ?? '{}')).toMatchObject({ version: 1, findings: [expect.objectContaining({ id: 'W1', severity: 'page' })] });
    expect(JSON.parse(r.files.get('/st.json') ?? '{}')).toBeTypeOf('object');
    // second run in a new process: same state file, nothing new inside the window
    r.now += 60_000;
    expect(await runCli(['--config', '/cfg.json'], ENV, r.deps)).toBe(2);
    expect(r.posts).toHaveLength(1);
    // after the window the alert repeats
    r.now += 61 * 60_000;
    await runCli(['--config', '/cfg.json'], ENV, r.deps);
    expect(r.posts).toHaveLength(2);
  });

  it('does not remember an alert whose delivery failed, and exits 3', async () => {
    const files = { '/cfg.json': CONFIG({ output: { webhookUrlEnv: 'HOOK', stateFile: '/st.json' } }) };
    const r = rig({ files, handler: healthy({ codes: { [A.router]: '0x6000' } }), post: false });
    expect(await runCli(['--config', '/cfg.json'], ENV, r.deps)).toBe(3);
    expect(r.files.has('/st.json')).toBe(false);
    expect(r.err.join('\n')).toContain('webhook delivery failed');
  });

  it('refuses a webhook env var that is not a public https URL without credentials', async () => {
    const files = { '/cfg.json': CONFIG({ output: { webhookUrlEnv: 'HOOK', stateFile: '/st.json' } }) };
    for (const bad of [
      undefined,
      'http://hooks.example/x',
      'https://u:p@hooks.example/x',
      'not a url',
      'https://169.254.169.254/latest',
      'https://127.0.0.1/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://localhost/hook',
      'https://localhost../hook',
      'https://metadata.google.internal../hook',
      'https://metadata.google.internal./hook',
      'https://.example.com/hook',
      'https://a..example.com/hook',
      'https://[::127.0.0.1]/hook',
      'https://[::169.254.169.254]/hook',
      'https://[::ffff:0:127.0.0.1]/hook',
      'https://[2001:10::1]/hook',
      'https://[2001:2::1]/hook',
      'https://[3fff::1]/hook',
      'https://[5f00::1]/hook',
      'https://internal.corp/hook',
    ]) {
      const r = rig({ files });
      expect(await runCli(['--config', '/cfg.json'], { ...ENV, HOOK: bad }, r.deps)).toBe(3);
      expect(r.posts).toHaveLength(0);
    }
  });

  it('refuses duplicate normalized RPC URLs on the same chain', async () => {
    const r = rig();
    expect(await runCli(['--config', '/cfg.json'], { ...ENV, RPC_B: ENV.RPC_A }, r.deps)).toBe(3);
  });

  it('tolerates a corrupt, prototype-polluting, or future-skewed state file and reports an unwritable output as exit 3', async () => {
    const files = { '/cfg.json': CONFIG({ output: { webhookUrlEnv: 'HOOK', stateFile: '/st.json' } }), '/st.json': '{not json' };
    const r = rig({ files, handler: healthy({ codes: { [A.router]: '0x6000' } }) });
    expect(await runCli(['--config', '/cfg.json'], ENV, r.deps)).toBe(2);
    const w = rig({ handler: healthy({ codes: { [A.router]: '0x6000' } }) });
    expect(await runCli(['--config', '/cfg.json'], ENV, { ...w.deps, writeAtomic: () => Promise.reject(new Error('EROFS')) })).toBe(3);
    const arrayState = rig({ files: { ...files, '/st.json': '[1]' } });
    expect(await runCli(['--config', '/cfg.json'], ENV, arrayState.deps)).toBe(0);
    const poisoned = rig({
      files: { ...files, '/st.json': '{"__proto__": 1900000000000, "W1|84532|0x2222222222222222222222222222222222222222|page": 9999999999999}' },
      handler: healthy({ codes: { [A.router]: '0x6000' } }),
    });
    expect(await runCli(['--config', '/cfg.json'], ENV, poisoned.deps)).toBe(2);
    expect(poisoned.posts).toHaveLength(1);
    expect(poisoned.files.get('/st.json')).not.toContain('__proto__');
  });

  it('exits 3 for a missing config, bad JSON, a missing RPC variable and a wrong-chain manifest', async () => {
    expect(await runCli(['--config', '/nope.json'], ENV, rig().deps)).toBe(3);
    expect(await runCli(['--config', '/cfg.json'], ENV, rig({ files: { '/cfg.json': '{oops' } }).deps)).toBe(3);
    const noEnv = rig();
    expect(await runCli(['--config', '/cfg.json'], { RPC_A: ENV.RPC_A }, noEnv.deps)).toBe(3);
    expect(noEnv.err.join('\n')).toContain('rpc env var not set');
    const plain = rig();
    expect(await runCli(['--config', '/cfg.json'], { RPC_A: 'http://rpc.example', RPC_B: ENV.RPC_B }, plain.deps)).toBe(3);
    const wrong = rig({ files: { '/m/84532.json': MANIFEST.replace('84532', '1') } });
    expect(await runCli(['--config', '/cfg.json'], ENV, wrong.deps)).toBe(3);
    expect(wrong.err.join('\n')).not.toContain('key-a');
  });

  it('authenticates structured manifest digests with configured release keys and fails closed', async () => {
    const unsigned = rig({ files: { '/m/84532.json': MANIFEST } });
    expect(await runCli(['--config', '/cfg.json'], ENV, { ...unsigned.deps, releaseKeys: [TEST_KEY] })).toBe(3);
    expect(unsigned.err.join('\n')).toContain('signature');
    const forged = rig({ files: { '/m/84532.json': signManifest(MANIFEST, new Uint8Array(32).fill(9)) } });
    expect(await runCli(['--config', '/cfg.json'], ENV, { ...forged.deps, releaseKeys: [TEST_KEY] })).toBe(3);
    const legacySk = new Uint8Array(32).fill(12);
    const legacyPk = Array.from(secp256k1.getPublicKey(legacySk, true), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const legacyKey: ReleaseKey = { alg: 'secp256k1', publicKey: `0x${legacyPk}` };
    const legacySignature = `0x${Array.from(secp256k1.sign(sha256(manifestSigningBytes(MANIFEST)), legacySk, { prehash: false, lowS: true }), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    const legacyText = JSON.stringify({ ...(JSON.parse(MANIFEST) as Record<string, unknown>), signature: legacySignature });
    expect(verifyTextManifestSignature(legacyText, { testnet: true, key: legacyKey }).trust).toBe('signed');
    const legacy = rig({ files: { '/m/84532.json': legacyText } });
    expect(await runCli(['--config', '/cfg.json'], ENV, { ...legacy.deps, releaseKeys: [TEST_KEY] })).toBe(3);
    // properly signed manifest is accepted
    const ok = rig({ files: { '/m/84532.json': SIGNED_MANIFEST } });
    expect(await runCli(['--config', '/cfg.json', '--dry-run'], ENV, { ...ok.deps, releaseKeys: [TEST_KEY] })).toBe(0);
    // mainnet manifest with no release key pinned: refused
    const main = rig({
      files: {
        '/cfg.json': CONFIG({ chains: [{ chainId: 1, rpcUrlEnvs: ['RPC_A'], manifestFile: '/m/1.json' }] }),
        '/m/1.json': signManifest(MANIFEST.replace('84532', '1')),
      },
    });
    expect(await runCli(['--config', '/cfg.json'], ENV, { ...main.deps, releaseKeys: [] })).toBe(3);
    expect(main.err.join('\n')).toContain('signature');
  });

  it.each(['', 'GhostPay/receipt/v1\n'])('refuses a structured manifest signed with foreign domain %j before ops probes', async (domain) => {
    const manifest = loadDeployment(MANIFEST, CHAIN);
    const digest = keccak256(toBytes(domain + canonicalManifestJson(manifest)));
    const bytes = Uint8Array.from(digest.slice(2).match(/../g) ?? [], (h) => parseInt(h, 16));
    const signature = `0x${Array.from(secp256k1.sign(bytes, TEST_SK, { prehash: false, lowS: true }), (b) => b.toString(16).padStart(2, '0')).join('')}`;
    const wrong = rig({ files: { '/m/84532.json': JSON.stringify({ ...(JSON.parse(MANIFEST) as Record<string, unknown>), signature }) } });
    let rpcCalls = 0;
    expect(await runCli(['--config', '/cfg.json', '--dry-run'], ENV, {
      ...wrong.deps,
      releaseKeys: [TEST_KEY],
      createRpc: () => { rpcCalls += 1; throw new Error('a refused manifest must not reach RPC'); },
    })).toBe(3);
    expect(wrong.err.join('\n')).toContain('signature');
    expect(rpcCalls).toBe(0);
    const accepted = rig();
    expect(await runCli(['--config', '/cfg.json', '--dry-run'], ENV, { ...accepted.deps, releaseKeys: [TEST_KEY] })).toBe(0);
  });
  it('parses only bounded compressed release keys from the environment', async () => {
    const invalid = rig();
    const fromEnv = await runCli(['--config', '/cfg.json', '--dry-run'], { ...ENV, GHOSTPAY_RELEASE_PUBKEYS: TEST_KEY }, { ...invalid.deps, releaseKeys: undefined });
    expect(fromEnv, invalid.err.join('\n')).toBe(0);
    expect(await runCli(['--config', '/cfg.json'], { ...ENV, GHOSTPAY_RELEASE_PUBKEYS: 'bad' }, { ...invalid.deps, releaseKeys: undefined })).toBe(3);
    expect(invalid.err.join('\n')).toContain('GHOSTPAY_RELEASE_PUBKEYS');
  });

  it('checks release files against SHA256SUMS through the injected fetch', async () => {
    const index = 'hello';
    const sum = createHash('sha256').update(index).digest('hex');
    const files = { '/cfg.json': CONFIG({ release: { mirrors: ['https://pay.example.org'], sha256sumsFile: '/SHA256SUMS', files: ['index.html'] } }), '/SHA256SUMS': `${sum}  index.html\n` };
    const ok = rig({ files });
    const fetchOk = (body: string): FetchLike => (url) => Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new TextEncoder().encode(url.includes('deployments') ? SIGNED_MANIFEST : body).buffer) });
    expect(await runCli(['--config', '/cfg.json'], ENV, { ...ok.deps, fetchFile: fetchOk(index)  })).toBe(0);
    const tampered = rig({ files });
    expect(await runCli(['--config', '/cfg.json'], ENV, { ...tampered.deps, fetchFile: fetchOk('evil')  })).toBe(2);
    expect(tampered.out.join('\n')).toContain('W3');
  });

  it('wires W4 and W5 when configured (balance below the floor pages)', async () => {
    const base = healthy({});
    const handler: ReturnType<typeof healthy> = (m, p) => {
      if (m === 'eth_getBalance') return '0x1';
      if (m === 'eth_getTransactionCount') return (p as string[])[1] === 'pending' ? '0x5' : '0x5';
      if (m === 'eth_getLogs') return [];
      return base(m, p);
    };
    const files = {
      '/cfg.json': CONFIG({
        relayer: { chainId: CHAIN, address: A.hot, balanceFloorWei: '1000', maxNonceGap: 2, dailyUnreimbursedCapWei: '10' },
        announcements: { baselinePerBlock: 1, windowBlocks: 10 },
      }),
    };
    const r = rig({ files, handler });
    expect(await runCli(['--config', '/cfg.json'], ENV, r.deps)).toBe(2);
    expect(r.out.join('\n')).toMatch(/page W4 chain=84532 0x8888/);
    const bad = rig({ files, handler: (m, p) => (m === 'eth_getBalance' ? 'oops' : base(m, p)) });
    await runCli(['--config', '/cfg.json'], ENV, bad.deps);
    expect(bad.out.join('\n')).toMatch(/warn W4 .*monitor|warn W4/);
  });

  it('scrapes real relayer /metrics for W4 loss/budget/denial/breaker reporting without fabricating absent counters', async () => {
    const base = healthy({});
    const healthyRpc: ReturnType<typeof healthy> = (m, p) => {
      if (m === 'eth_getBalance') return '0xde0b6b3a7640000'; // 1 ETH
      if (m === 'eth_getTransactionCount') return '0x5';
      return base(m, p);
    };
    const relCfg = {
      chainId: CHAIN,
      address: A.hot,
      balanceFloorWei: '1000',
      maxNonceGap: 2,
      dailyUnreimbursedCapWei: '100',
      metricsUrlEnv: 'METRICS_URL',
      metricsTokenEnv: 'METRICS_TOKEN',
    };
    const cfgFiles = { '/cfg.json': CONFIG({ relayer: relCfg }) };
    const envWithMetrics = { ...ENV, METRICS_URL: 'http://127.0.0.1:9464/metrics', METRICS_TOKEN: 't'.repeat(32) };

    // 1. Live healthy relayer with no reverts yet (relayer_loss_wei_total absent, gauges present) -> exit 0
    const seenAuth: (string | undefined)[] = [];
    const liveHealthy = rig({ files: cfgFiles, handler: healthyRpc });
    const codeHealthy = await runCli(['--config', '/cfg.json'], envWithMetrics, {
      ...liveHealthy.deps,
      fetchMetrics: (_u, tok) => {
        seenAuth.push(tok);
        return Promise.resolve([
          '# TYPE relayer_breaker_state gauge',
          'relayer_breaker_state{chain_id="84532"} 0',
          '# TYPE relayer_daily_budget_used_wei gauge',
          'relayer_daily_budget_used_wei{chain_id="84532"} 0',
          '# TYPE relayer_daily_budget_remaining_wei gauge',
          'relayer_daily_budget_remaining_wei{chain_id="84532"} 500',
        ].join('\n'));
      },
    });
    expect(codeHealthy).toBe(0);
    expect(seenAuth).toEqual(['t'.repeat(32)]);
    expect(liveHealthy.out.join('\n')).toContain('loss counter absent');

    // 2. Relayer loss reaches cap + loss budget denied -> exit 2 (page) and warn
    const capHit = rig({ files: cfgFiles, handler: healthyRpc });
    const codeCap = await runCli(['--config', '/cfg.json'], envWithMetrics, {
      ...capHit.deps,
      fetchMetrics: () =>
        Promise.resolve([
          'relayer_breaker_state{chain_id="84532"} 0',
          'relayer_daily_budget_remaining_wei{chain_id="84532"} 100',
          'relayer_loss_wei_total{chain_id="84532"} 100',
          'relayer_loss_budget_denied_total{chain_id="84532"} 2',
        ].join('\n')),
    });
    expect(codeCap).toBe(2);
    expect(capHit.out.join('\n')).toContain('reached daily cap');
    expect(capHit.out.join('\n')).toContain('loss budget denials observed (2)');

    // 3. Malformed / NaN / negative / oversized / empty metrics fail closed (warn), preserving low-balance page
    for (const badBody of [
      'relayer_breaker_state{chain_id="84532"} NaN\n',
      'relayer_loss_wei_total{chain_id="84532"} -1\nrelayer_breaker_state{chain_id="84532"} 0\n',
      'relayer_loss_wei_total{chain_id="84532"} 1e+99\nrelayer_breaker_state{chain_id="84532"} 0\n',
      '# empty',
    ]) {
      const lowBal = rig({
        files: cfgFiles,
        handler: (m, p) => (m === 'eth_getBalance' ? '0x1' : healthyRpc(m, p)),
      });
      const codeBad = await runCli(['--config', '/cfg.json'], envWithMetrics, {
        ...lowBal.deps,
        fetchMetrics: () => Promise.resolve(badBody),
      });
      expect(codeBad).toBe(2); // low balance page is NOT masked
      expect(lowBal.out.join('\n')).toContain('relayer metrics unavailable');
    }

    // 4. Rejects non-loopback http metrics URL or missing/invalid metrics token before probes run
    expect(await runCli(['--config', '/cfg.json'], { ...envWithMetrics, METRICS_URL: 'http://remote.example/metrics' }, rig({ files: cfgFiles }).deps)).toBe(3);
    expect(await runCli(['--config', '/cfg.json'], { ...envWithMetrics, METRICS_TOKEN: 'bad\ntoken' }, rig({ files: cfgFiles }).deps)).toBe(3);
  });
});

describe('default dependencies (real file system and network)', () => {
  it('writes atomically with mode 600 using a unique temp path and reads back, ignoring predictable .pid.tmp', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp-ops-'));
    const f = join(dir, 'x.prom');
    const decoy = `${f}.${String(process.pid)}.tmp`;
    writeFileSync(decoy, 'decoy');
    for (const text of ['one', 'two']) {
      await defaultDeps.writeAtomic(f, text);
      if (process.platform !== 'win32') expect(statSync(f).mode & 0o777).toBe(0o600);
    }
    expect(await defaultDeps.readText(f)).toBe('two');
    expect(readFileSync(decoy, 'utf8')).toBe('decoy');
    expect(readdirSync(dir).sort()).toEqual(['x.prom', `x.prom.${String(process.pid)}.tmp`].sort());
    expect(readFileSync(f, 'utf8')).toBe('two');
    await expect(defaultDeps.readText(join(dir, 'missing'))).rejects.toThrow();

    const bigManifest = join(dir, 'big.json');
    writeFileSync(bigManifest, 'x'.repeat(1024 * 1024 + 1));
    await expect(defaultDeps.readText(bigManifest, 1024 * 1024)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    const bigManifestRig = rig({ files: { '/m/84532.json': 'x'.repeat(1024 * 1024 + 1) } });
    expect(await runCli(['--config', '/cfg.json'], ENV, bigManifestRig.deps)).toBe(3);
  });

  it('posts JSON without following redirects, cancels response body, and fetches metrics with bearer token and byte cap', async () => {
    const seen: string[] = [];
    const srv = createServer((req, res) => {
      let b = '';
      req.on('data', (c: Buffer) => (b += c.toString()));
      req.on('end', () => {
        seen.push(`${req.headers['content-type'] ?? ''}|${b}`);
        if (req.url === '/redirect') res.writeHead(302, { location: '/ok' }).end();
        else if (req.url === '/metrics') {
          if (req.headers.authorization !== 'Bearer tok123') res.writeHead(401).end();
          else res.writeHead(200).end('relayer_breaker_state{chain_id="1"} 0\n');
        } else res.writeHead(req.url === '/fail' ? 500 : 200).end('{}');
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${String((srv.address() as AddressInfo).port)}`;
    expect(await defaultDeps.postJson(`${base}/ok`, '{"a":1}')).toBe(true);
    expect(seen[0]).toBe('application/json|{"a":1}');
    expect(await defaultDeps.postJson(`${base}/fail`, '{}')).toBe(false);
    await expect(defaultDeps.postJson(`${base}/redirect`, '{}')).rejects.toThrow();
    expect(await defaultDeps.fetchMetrics?.(`${base}/metrics`, 'tok123')).toContain('relayer_breaker_state');
    await expect(defaultDeps.fetchMetrics?.(`${base}/metrics`, 'wrong')).rejects.toMatchObject({ code: 'FETCH_FAILED' });

    const postCancelSpy = vi.fn(() => Promise.resolve());
    const postMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 500,
      body: { cancel: postCancelSpy },
    } as unknown as Response);
    try {
      expect(await defaultDeps.postJson('https://hooks.example/x', '{}')).toBe(false);
      expect(postCancelSpy).toHaveBeenCalledOnce();
    } finally {
      postMock.mockRestore();
    }

    const invalidUtf8 = createServer((_req, res) => {
      res.writeHead(200).end(Buffer.from([0xff, 0xfe, 0xfd]));
    });
    await new Promise<void>((r) => invalidUtf8.listen(0, '127.0.0.1', r));
    const badBase = `http://127.0.0.1:${String((invalidUtf8.address() as AddressInfo).port)}`;
    await expect(defaultDeps.fetchMetrics?.(`${badBase}/metrics`)).rejects.toMatchObject({ code: 'FETCH_FAILED' });
    await new Promise<void>((r) => invalidUtf8.close(() => r()));
    await new Promise<void>((r) => srv.close(() => r()));
  });

  it('refuses a chain the adapters do not know, constructs known RPCs, cleans failed writeAtomic, and skips oversized stateFile', async () => {
    await expect(defaultDeps.createRpc(999_999, 'https://rpc.example')).rejects.toThrow();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x14a34' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    try {
      const knownRpc = await defaultDeps.createRpc(84532, 'https://rpc.example');
      expect(knownRpc.chainId).toBe(84532);
    } finally {
      fetchSpy.mockRestore();
    }
    await expect(defaultDeps.writeAtomic('/nonexistent-dir-gp-ops-test/out.prom', 'x')).rejects.toThrow();
    expect(defaultDeps.now()).toBeGreaterThan(1_700_000_000_000);
    defaultDeps.stdout('');
    defaultDeps.stderr('');

    const hugeStateRig = rig({
      files: {
        '/cfg.json': CONFIG({ output: { prometheusFile: '/out.prom', stateFile: '/state.json' } }),
        '/state.json': 'x'.repeat(1024 * 1024 + 50),
      },
    });
    expect(await runCli(['--config', '/cfg.json'], ENV, hugeStateRig.deps)).toBe(0);
  });
});
