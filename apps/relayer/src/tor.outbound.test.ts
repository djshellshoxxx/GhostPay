import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TEST_TLS_CERT,
  TEST_TLS_HOSTNAMES,
  TEST_TLS_KEY,
  installPoisonedResolver,
  startHttpEcho,
  startSocks5Server,
  type Running,
} from '@ghostpay/net-harness';
import { createTorTransportFactory } from '@ghostpay/net-transport';
import { parseConfig, type ConfigContext } from './config.js';
import { buildChainClients, buildRelayer, buildSourceClients } from './runtime.js';
import { SendOutcomeUnknown } from './errors.js';
import { nullLogger } from './log.js';
import { runOps, type OpsDeps } from './ops.js';
import { MemoryStateBackend, StateJournal } from './stateStore.js';

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const RPC_HOST = TEST_TLS_HOSTNAMES[0] ?? 'rpc.example.test';
const HOT_KEY = new Uint8Array(32).fill(0x11);
const HOT_ADDR = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A' as const;
const FEE_TO = '0x2222222222222222222222222222222222222222' as const;
const RELAYER_CONTRACT = '0x3333333333333333333333333333333333333333' as const;
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
const OWNER = '0x4444444444444444444444444444444444444444' as const;
const DEST = '0x5555555555555555555555555555555555555555' as const;
const QUOTE_SECRET = new Uint8Array(32).fill(0x22);

const toClose: Running[] = [];
afterEach(async () => {
  while (toClose.length > 0) await toClose.pop()?.close();
});
function track<T extends Running>(r: T): T {
  toClose.push(r);
  return r;
}

async function startRpc(
  handler: (body: { id: number; method: string; params?: unknown[] }) => { result?: unknown; error?: { code: number; message: string } },
  tls = false,
): Promise<Running & { readonly methods: string[] }> {
  const methods: string[] = [];
  const listener: http.RequestListener = (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] };
      methods.push(parsed.method);
      const reply = handler(parsed);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, ...reply }));
    });
  };
  const srv = tls ? https.createServer({ cert: TEST_TLS_CERT, key: TEST_TLS_KEY }, listener) : http.createServer(listener);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as AddressInfo;
  return track({
    host: '127.0.0.1',
    port: addr.port,
    methods,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  });
}

function baseRawConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    allowedOrigins: ['https://pay.example'],
    state: { ephemeral: true },
    chains: [
      {
        chainId: 84532,
        rpcUrl: `https://${RPC_HOST}/rpc`,
        sweepRelayer: RELAYER_CONTRACT,
        feeTo: FEE_TO,
        tokens: [{ address: TOKEN, usdStable: true }],
        nativeUsdPrice: '2500',
        gasUnits: { sweep: '120000', sweepWithPermit: '180000' },
        maxGasLimit: '250000',
        maxGasPriceWei: '50000000000',
        dailyBudgetWei: '1000000000000000000',
        minBalanceWei: '10000000000000000',
      },
    ],
    ...overrides,
  };
}

function ctx(env: Record<string, string | undefined> = {}): ConfigContext {
  return {
    env: { NODE_ENV: 'test', ...env },
    hotKeyAddress: HOT_ADDR,
    readManifest: () => undefined,
  };
}

describe('relayer outbound Tor routing, private submit, alerts, ops, and idempotency (M3b)', () => {
  it('parses upstream.transport (socks5h / direct / GHOSTPAY_TOR_* env), validates v3 .onion URLs, and rejects local-DNS socks5://', () => {
    // Default is direct
    const def = parseConfig(baseRawConfig(), ctx());
    expect(def.upstreamTransport).toEqual({ type: 'direct' });

    // Rejects .onion RPC in direct mode
    expect(() =>
      parseConfig(
        baseRawConfig({
          chains: [{ ...(baseRawConfig()['chains'] as Record<string, unknown>[])[0], rpcUrl: `http://${DDG}/rpc` }],
        }),
        ctx(),
      ),
    ).toThrow(/rpcUrl/);

    // Rejects socks5:// (local DNS)
    expect(() =>
      parseConfig(
        baseRawConfig({ upstream: { transport: { type: 'socks5h', url: 'socks5://127.0.0.1:9050' } } }),
        ctx(),
      ),
    ).toThrow(/PROXY_LOCAL_DNS|local DNS/i);

    // Accepts socks5h with v3 .onion RPC, secondary RPC, private submit endpoint, and onion alert webhook
    const cfg = parseConfig(
      baseRawConfig({
        upstream: {
          transport: {
            type: 'socks5h',
            urlEnv: 'TOR_PROXY_URL',
            isolate: 'per-purpose',
            connectTimeoutMs: 5_000,
            requestTimeoutMs: 20_000,
            retries: 2,
            baseDelayMs: 250,
            allowOnion: true,
          },
        },
        alertWebhookUrlEnv: 'HOOK_URL',
        chains: [
          {
            ...(baseRawConfig()['chains'] as Record<string, unknown>[])[0],
            rpcUrl: `http://${DDG}:8545/rpc`,
            secondaryRpcUrl: `https://${RPC_HOST}:8545/rpc2`,
            submit: { privateEndpoint: `http://${DDG}:8546/submit`, fallbackPublic: false },
          },
        ],
      }),
      ctx({
        TOR_PROXY_URL: 'socks5h://127.0.0.1:9050',
        HOOK_URL: `http://${DDG}/alerts`,
        ALERT_WEBHOOK_ALLOWED_HOSTS: DDG,
        ALERT_WEBHOOK_SECRET: 's'.repeat(40),
      }),
    );
    expect(cfg.upstreamTransport.type).toBe('socks5h');
    if (cfg.upstreamTransport.type !== 'socks5h') throw new Error('expected socks5h');
    expect(cfg.upstreamTransport.tor.proxyUrl).toBe('socks5h://127.0.0.1:9050');
    expect(cfg.upstreamTransport.retries).toBe(2);
    expect(cfg.chains[0]?.rpcUrl).toBe(`http://${DDG}:8545/rpc`);
    expect(cfg.chains[0]?.submit).toEqual({ privateEndpoint: `http://${DDG}:8546/submit`, fallbackPublic: false });
    expect(cfg.alertWebhookUrl).toBe(`http://${DDG}/alerts`);

    // GHOSTPAY_TOR_ENABLED=1 env fallback when upstream omitted
    const envCfg = parseConfig(
      baseRawConfig(),
      ctx({ GHOSTPAY_TOR_ENABLED: '1', GHOSTPAY_TOR_PROXY: 'socks5h://127.0.0.1:9150' }),
    );
    expect(envCfg.upstreamTransport.type).toBe('socks5h');
  });

  it('refuses to start (fail closed) when Tor SOCKS5h proxy is unreachable, with zero clearnet requests', async () => {
    const dead = await startHttpEcho();
    const deadPort = dead.port;
    await dead.close();
    const cfg = parseConfig(
      baseRawConfig({
        upstream: {
          transport: {
            type: 'socks5h',
            url: `socks5h://127.0.0.1:${String(deadPort)}`,
            connectTimeoutMs: 1_000,
            requestTimeoutMs: 2_000,
          },
        },
      }),
      ctx(),
    );
    const poisoned = installPoisonedResolver();
    try {
      await expect(buildChainClients(cfg, HOT_KEY)).rejects.toMatchObject({
        name: 'NetTransportError',
        code: 'PROFILE_SELFTEST',
      });
      expect(poisoned.calls).toEqual([]);
    } finally {
      poisoned.restore();
    }
  });

  it('routes RPC reads, private submit, source checks, and alert webhooks over Tor with zero local DNS, retries reads on fresh circuit, and NEVER retries eth_sendRawTransaction', async () => {
    const publicRpc = await startRpc((req) => {
      if (req.method === 'eth_chainId') return { result: '0x14a34' };
      if (req.method === 'eth_gasPrice') return { result: '0x3b9aca00' };
      if (req.method === 'eth_getBalance') return { result: '0xde0b6b3a7640000' };
      if (req.method === 'eth_getTransactionCount') return { result: '0x5' };
      return { error: { code: -32601, message: 'unsupported' } };
    }, true);
    const secondaryRpc = await startRpc((req) => {
      if (req.method === 'eth_chainId') return { result: '0x14a34' };
      if (req.method === 'eth_blockNumber') return { result: '0x64' };
      return { result: null };
    });
    const privateSubmitRpc = await startRpc((req) => {
      if (req.method === 'eth_chainId') return { result: '0x14a34' };
      return { result: `0x${'ab'.repeat(32)}` };
    });
    const webhookEcho = track(await startHttpEcho({ responseBody: 'ok' }));

    let dropGasOnce = true;
    let dropSubmit = false;
    let submitBroadcastAttempts = 0;
    const proxy = track(
      await startSocks5Server({
        auth: 'userpass',
        hosts: { [RPC_HOST]: '127.0.0.1', [DDG]: '127.0.0.1' },
        forceReply: (req) => {
          if (req.port === publicRpc.port && req.username?.includes('-read-address-') && dropGasOnce) {
            dropGasOnce = false;
            return 0x04; // transient Tor drop on first read-address call -> must recover on fresh circuit
          }
          if (req.port === privateSubmitRpc.port && dropSubmit) {
            submitBroadcastAttempts++;
            return 0x04;
          }
          return 0;
        },
      }),
    );

    const cfg = parseConfig(
      baseRawConfig({
        upstream: {
          transport: {
            type: 'socks5h',
            url: `socks5h://127.0.0.1:${String(proxy.port)}`,
            isolate: 'per-purpose',
            connectTimeoutMs: 3_000,
            requestTimeoutMs: 5_000,
            retries: 2,
            baseDelayMs: 20,
            allowOnion: true,
          },
        },
        alertWebhookUrlEnv: 'HOOK_URL',
        chains: [
          {
            ...(baseRawConfig()['chains'] as Record<string, unknown>[])[0],
            rpcUrl: `https://${RPC_HOST}:${String(publicRpc.port)}/rpc`,
            secondaryRpcUrl: `http://${DDG}:${String(secondaryRpc.port)}/rpc2`,
            submit: { privateEndpoint: `http://${DDG}:${String(privateSubmitRpc.port)}/private-submit`, fallbackPublic: false },
          },
        ],
      }),
      ctx({
        HOOK_URL: `http://${DDG}:${String(webhookEcho.port)}/hook`,
        ALERT_WEBHOOK_ALLOWED_HOSTS: DDG,
        ALERT_WEBHOOK_SECRET: 's'.repeat(40),
      }),
    );
    if (cfg.upstreamTransport.type !== 'socks5h') throw new Error('expected socks5h');
    const torFactory = createTorTransportFactory(cfg.upstreamTransport.tor, { tlsCa: TEST_TLS_CERT });

    const poisoned = installPoisonedResolver();
    try {
      // 1) buildChainClients + read recovery across transient Tor drop
      const clients = await buildChainClients(cfg, HOT_KEY, undefined, Date.now, torFactory);
      const client = clients.get(84532)!;
      expect(await client.getGasPrice()).toBe(1_000_000_000n);
      expect(dropGasOnce).toBe(false);

      // 2) sendSweep routes strictly to submit.privateEndpoint, NEVER retries on Tor drop, and throws SendOutcomeUnknown
      const signedHashes: string[] = [];
      await expect(
        client.sendSweep(
          {
            sweepRelayer: RELAYER_CONTRACT,
            sweep: {
              token: TOKEN,
              owner: OWNER,
              destination: DEST,
              feeTo: FEE_TO,
              amount: 1000n,
              fee: 10n,
              deadline: 1_900_000_000n,
              nonce: 0n,
            },
            sweepSig: `0x${'11'.repeat(65)}`,
            permit: undefined,
          },
          {
            nonce: 5,
            gas: 120_000n,
            gasPrice: 1_000_000_000n,
            onSigned: (h) => {
              signedHashes.push(h);
              // Drop Tor circuit right after signing, right before eth_sendRawTransaction dispatches
              dropSubmit = true;
            },
          },
        ),
      ).rejects.toBeInstanceOf(SendOutcomeUnknown);
      expect(signedHashes).toHaveLength(1);
      // Exactly 1 broadcast attempt to private submit endpoint — zero retries, zero fallback to publicRpc!
      expect(submitBroadcastAttempts).toBe(1);
      expect(publicRpc.methods).not.toContain('eth_sendRawTransaction');

      // 3) buildSourceClients routes primary & secondary over isolated Tor circuits
      const sources = await buildSourceClients(cfg, torFactory);
      expect(sources.get(84532)?.secondary).toBeDefined();

      // 4) buildRelayer wires Tor-backed alert sink to .onion webhook with zero local DNS
      const relayer = await buildRelayer({
        config: cfg,
        hotKey: HOT_KEY,
        quoteSecret: QUOTE_SECRET,
        logger: nullLogger,
        clients,
        sourceClients: sources,
        journal: new StateJournal(new MemoryStateBackend(), Date.now),
        torFactory,
      });
      try {
        expect(relayer.service.health().status).toBe('ok');
      } finally {
        relayer.dispose();
      }

      // Zero local DNS calls across the entire test!
      expect(poisoned.calls).toEqual([]);
      // Every SOCKS request used ATYP 3 (remote DNS)
      expect(proxy.records.length).toBeGreaterThan(0);
      expect(proxy.records.every((r) => r.atyp === 3)).toBe(true);
      // Submit circuit uses -submit- purpose distinct from -read-address-
      expect(proxy.records.some((r) => r.username?.includes('-submit-'))).toBe(true);
      expect(proxy.records.some((r) => r.username?.includes('-read-address-'))).toBe(true);
    } finally {
      poisoned.restore();
    }
  });

  it('ops health routes over --tor-proxy to a v3 .onion relayer with zero local DNS and fails closed if proxy is down', async () => {
    const onionHealth = track(await startHttpEcho({ responseBody: JSON.stringify({ status: 'ok' }) }));
    const dead = await startHttpEcho();
    const deadPort = dead.port;
    await dead.close();
    const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
    const out: string[] = [];
    const err: string[] = [];
    const deps: OpsDeps = {
      env: {},
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      now: Date.now,
      fetch: () => Promise.reject(new Error('direct fetch must NOT be called when --tor-proxy is set')),
      chain: () => {
        throw new Error('unused');
      },
      stateBackend: () => new MemoryStateBackend(),
    };
    const poisoned = installPoisonedResolver();
    try {
      const code = await runOps(
        ['health', '--url', `http://${DDG}:${String(onionHealth.port)}`, '--tor-proxy', `socks5h://127.0.0.1:${String(proxy.port)}`],
        deps,
      );
      expect(code).toBe(0);
      expect(out[0]).toBe('http 200 status ok');
      expect(poisoned.calls).toEqual([]);
      expect(proxy.records[0]).toMatchObject({ atyp: 3, host: DDG });

      // Rejects socks5:// (local DNS)
      err.length = 0;
      const badCode = await runOps(['health', '--url', `http://${DDG}`, '--tor-proxy', 'socks5://127.0.0.1:9050'], deps);
      expect(badCode).toBe(1);
      expect(err[0]).toMatch(/local DNS|socks5h/i);

      // Dead proxy fails closed without calling direct fetch
      err.length = 0;
      const deadCode = await runOps(
        ['health', '--url', `http://${DDG}`, '--tor-proxy', `socks5h://127.0.0.1:${String(deadPort)}`],
        { ...deps, env: { GHOSTPAY_TOR_CONNECT_TIMEOUT_MS: '1000' } },
      );
      expect(deadCode).toBe(1);
      expect(err[0]).toContain('Tor SOCKS5h proxy self-test failed');
    } finally {
      poisoned.restore();
    }
  });

  it('delivers signed .onion webhook alerts, supports fallbackPublic only on explicit refusal, and routes viemReadOnlyChain over Tor', async () => {
    const { createWebhookAlerts, validateWebhookUrl } = await import('./alerts.js');
    const { viemReadOnlyChain } = await import('./ops.js');
    const { SendRefused } = await import('./errors.js');
    const webhookEcho = track(await startHttpEcho({ responseBody: 'accepted' }));
    const refusedRpc = await startRpc((req) => {
      if (req.method === 'eth_chainId') return { result: '0x14a34' };
      return { error: { code: -32000, message: 'transaction underpriced' } };
    });
    const publicRpc = await startRpc((req) => {
      if (req.method === 'eth_chainId') return { result: '0x14a34' };
      if (req.method === 'eth_getTransactionCount') return { result: '0x7' };
      if (req.method === 'eth_getTransactionReceipt') return { result: null };
      if (req.method === 'eth_sendRawTransaction') return { result: '0xdead' }; // wrong hash -> SendOutcomeUnknown or valid below
      return { result: null };
    });
    const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));

    // Negative config branches
    expect(() => parseConfig(baseRawConfig({ upstream: { transport: { type: 'direct', url: 'socks5h://127.0.0.1:9050' } } }), ctx())).toThrow(/not allowed/);
    expect(() => parseConfig(baseRawConfig({ upstream: { transport: { type: 'http' } } }), ctx())).toThrow(/direct or socks5h/);
    expect(() => parseConfig(baseRawConfig({ upstream: { transport: { type: 'socks5h', url: 'socks5h://127.0.0.1:9050', urlEnv: 'X' } } }), ctx())).toThrow(/at most one/);
    expect(() => parseConfig(baseRawConfig({ upstream: { transport: { type: 'socks5h', urlEnv: 'MISSING_TOR_ENV' } } }), ctx())).toThrow(/unset/);
    expect(() => parseConfig(baseRawConfig({ upstream: { transport: { type: 'socks5h', urlEnv: 'bad-env' } } }), ctx())).toThrow(/env var name/);
    expect(() => parseConfig(baseRawConfig({ upstream: { transport: { type: 'socks5h', url: '' } } }), ctx())).toThrow(/non-empty/);
    expect(() => parseConfig(baseRawConfig(), ctx({ GHOSTPAY_TOR_ENABLED: '1', GHOSTPAY_TOR_PROXY: 'socks5://127.0.0.1:9050' }))).toThrow(/PROXY_LOCAL_DNS/);
    expect(parseConfig(baseRawConfig({ upstream: { transport: { type: 'direct' } } }), ctx()).upstreamTransport).toEqual({ type: 'direct' });
    expect(() =>
      parseConfig(
        baseRawConfig({ chains: [{ ...(baseRawConfig()['chains'] as Record<string, unknown>[])[0], submit: {} }] }),
        ctx(),
      ),
    ).toThrow(/exactly one/);
    expect(() =>
      parseConfig(
        baseRawConfig({ chains: [{ ...(baseRawConfig()['chains'] as Record<string, unknown>[])[0], submit: { privateEndpointEnv: 'bad-name' } }] }),
        ctx(),
      ),
    ).toThrow(/env var name/);
    expect(() =>
      parseConfig(
        baseRawConfig({ chains: [{ ...(baseRawConfig()['chains'] as Record<string, unknown>[])[0], submit: { privateEndpoint: 'wss://bad.example' } }] }),
        ctx(),
      ),
    ).toThrow(/http\(s\)/);
    expect(() => validateWebhookUrl(`http://${DDG}/hook`, [DDG], { allowOnionHttp: false })).toThrow(/https/);
    expect(() => validateWebhookUrl('http://propub3r6espa33w.onion/hook', ['propub3r6espa33w.onion'], { allowOnionHttp: true })).toThrow(/invalid v3 onion/);
    expect(() => validateWebhookUrl(`http://${DDG}/hook`, ['other.example'], { allowOnionHttp: true })).toThrow(/allowlisted/);
    expect(() =>
      createWebhookAlerts({
        url: `http://${DDG}/hook`,
        secret: 's'.repeat(40),
        allowedHosts: [DDG],
        now: Date.now,
        allowOnionHttp: true,
      }),
    ).toThrow(/fetchImpl/);

    const cfg = parseConfig(
      baseRawConfig({
        upstream: {
          transport: {
            type: 'socks5h',
            url: `socks5h://127.0.0.1:${String(proxy.port)}`,
            connectTimeoutMs: 3_000,
            requestTimeoutMs: 5_000,
            allowOnion: true,
          },
        },
        chains: [
          {
            ...(baseRawConfig()['chains'] as Record<string, unknown>[])[0],
            rpcUrl: `http://${DDG}:${String(publicRpc.port)}/rpc`,
            submit: { privateEndpoint: `http://${DDG}:${String(refusedRpc.port)}/private`, fallbackPublic: true },
          },
        ],
      }),
      ctx(),
    );
    if (cfg.upstreamTransport.type !== 'socks5h') throw new Error('expected socks5h');
    const tor = createTorTransportFactory(cfg.upstreamTransport.tor);

    const poisoned = installPoisonedResolver();
    try {
      // 1) Onion webhook delivery over Tor SOCKS5h with zero local DNS
      const sink = createWebhookAlerts({
        url: `http://${DDG}:${String(webhookEcho.port)}/alerts`,
        secret: 's'.repeat(40),
        allowedHosts: [DDG],
        now: Date.now,
        allowOnionHttp: true,
        torTransport: true,
        timeoutMs: 5_000,
        fetchImpl: tor.fetch('health', { timeoutMs: 5_000 }),
      });
      sink.send({ kind: 'breaker_open', chainId: 84532 });
      await new Promise((r) => setTimeout(r, 120));
      sink.close?.();
      expect(webhookEcho.records).toHaveLength(1);
      expect(webhookEcho.records[0]?.headers['x-gp-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);

      // 2) viemReadOnlyChain routes over Tor
      const ro = viemReadOnlyChain(cfg.chains[0]!, cfg.upstreamTransport);
      expect(await ro.getPendingNonce(HOT_ADDR)).toBe(7);
      expect(await ro.getReceipt(`0x${'ab'.repeat(32)}`)).toBeNull();

      // 3) fallbackPublic: true falls back ONLY when privateEndpoint explicitly refuses (nodeRefused)
      const clients = await buildChainClients(cfg, HOT_KEY, undefined, Date.now, tor);
      const client = clients.get(84532)!;
      // publicRpc returns wrong txHash -> SendOutcomeUnknown proves fallbackWalletClient WAS invoked after refusedRpc's explicit refusal
      await expect(
        client.sendSweep(
          {
            sweepRelayer: RELAYER_CONTRACT,
            sweep: { token: TOKEN, owner: OWNER, destination: DEST, feeTo: FEE_TO, amount: 1000n, fee: 10n, deadline: 1_900_000_000n, nonce: 0n },
            sweepSig: `0x${'11'.repeat(65)}`,
            permit: undefined,
          },
          { nonce: 7, gas: 120_000n, gasPrice: 1_000_000_000n },
        ),
      ).rejects.toBeInstanceOf(SendOutcomeUnknown);
      expect(publicRpc.methods).toContain('eth_sendRawTransaction');
      expect(SendRefused).toBeDefined();
      expect(poisoned.calls).toEqual([]);
    } finally {
      poisoned.restore();
    }
  });
});
