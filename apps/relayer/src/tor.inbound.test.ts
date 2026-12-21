import http from 'node:http';
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { buildSweepTypedData } from '@ghostpay/chain-adapters';
import { parseConfig, type ConfigContext } from './config.js';
import { checkConfig, runOps } from './ops.js';
import {
  CHAIN_ID,
  DEST,
  FEE_TO,
  FakeChain,
  HOT_ADDRESS,
  NOW_MS,
  OWNER,
  OWNER_KEY,
  SWEEP_CONTRACT,
  USDC,
  call,
  startHarness,
  testConfig,
} from './harness.testutil.js';
import { buildRelayer } from './runtime.js';
import { nullLogger } from './log.js';
import { MemoryStateBackend, StateJournal } from './stateStore.js';

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const V2_ONION = 'propub3r6espa33w.onion';
const BAD_ONION = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion';
const HOT_KEY = new Uint8Array(32).fill(0x11);
const QUOTE_SECRET = new Uint8Array(32).fill(0x22);

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function mkTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gp-tor-hs-'));
  cleanupDirs.push(dir);
  return dir;
}

function baseRawConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    allowedOrigins: ['https://pay.example'],
    state: { ephemeral: true },
    chains: [
      {
        chainId: CHAIN_ID,
        rpcUrl: 'https://rpc.example.test/v1',
        sweepRelayer: SWEEP_CONTRACT,
        feeTo: FEE_TO,
        tokens: [{ address: USDC, usdStable: true }],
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

function cfgCtx(): ConfigContext {
  return { env: { NODE_ENV: 'test' }, hotKeyAddress: HOT_ADDRESS, readManifest: () => undefined };
}

function unixRequest(
  socketPath: string,
  path: string,
  opts: { method?: 'GET' | 'POST' | 'OPTIONS'; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path,
        method: opts.method ?? 'GET',
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.once('error', reject);
    if (opts.body !== undefined) req.end(opts.body);
    else req.end();
  });
}

describe('relayer inbound Tor hidden service support (M4)', () => {
  it('validates allowOnionOrigins, listen.unix, and rateLimit.bucketBy strictly', () => {
    // Default rejects http://*.onion
    expect(() => parseConfig(baseRawConfig({ allowedOrigins: [`http://${DDG}`] }), cfgCtx())).toThrow(/allowedOrigins/);

    // allowOnionOrigins: true accepts canonical v3 http/https .onion origins
    const okOnion = parseConfig(
      baseRawConfig({
        allowOnionOrigins: true,
        allowedOrigins: [`http://${DDG}`, `https://${DDG}`, `http://${DDG}:8080`],
      }),
      cfgCtx(),
    );
    expect(okOnion.allowOnionOrigins).toBe(true);
    expect(okOnion.allowedOrigins).toEqual([`http://${DDG}`, `https://${DDG}`, `http://${DDG}:8080`]);

    // Still rejects v2, bad checksum, trailing dot, clearnet http, uppercase even with allowOnionOrigins: true
    for (const badOrigin of [
      `http://${V2_ONION}`,
      `https://${V2_ONION}`,
      `http://${BAD_ONION}`,
      `http://${DDG}.`,
      'http://clearnet.example',
      `http://${DDG.toUpperCase()}`,
    ]) {
      expect(
        () => parseConfig(baseRawConfig({ allowOnionOrigins: true, allowedOrigins: [badOrigin] }), cfgCtx()),
        badOrigin,
      ).toThrow(/allowedOrigins/);
    }

    // listen.unix validation
    const sockPath = '/tmp/ghostpay-test-relayer.sock';
    const unixCfg = parseConfig(baseRawConfig({ listen: { unix: sockPath } }), cfgCtx());
    expect(unixCfg.listenUnix).toBe(sockPath);
    // Unix socket defaults bucketBy to owner+global
    expect(unixCfg.rateLimit.bucketBy).toBe('owner+global');

    // Mutual exclusivity & validation errors
    expect(() => parseConfig(baseRawConfig({ listen: { unix: sockPath, port: 8787 } }), cfgCtx())).toThrow(/listen\.unix/);
    expect(() => parseConfig(baseRawConfig({ listen: { unix: sockPath, host: '127.0.0.1' } }), cfgCtx())).toThrow(/listen\.unix/);
    expect(() => parseConfig(baseRawConfig({ listen: { unix: 'relative.sock' } }), cfgCtx())).toThrow(/listen\.unix/);
    expect(() => parseConfig(baseRawConfig({ listen: { unix: '/tmp/dir/' } }), cfgCtx())).toThrow(/listen\.unix/);
    expect(() => parseConfig(baseRawConfig({ listen: { unix: `/${'a'.repeat(110)}.sock` } }), cfgCtx())).toThrow(/listen\.unix/);
    expect(() => parseConfig(baseRawConfig({ listen: { unix: sockPath }, rateLimit: { bucketBy: 'ip' } }), cfgCtx())).toThrow(/bucketBy/);
    expect(() => parseConfig(baseRawConfig({ rateLimit: { bucketBy: 'magic' } }), cfgCtx())).toThrow(/bucketBy/);

    // TCP defaults to bucketBy: 'ip' and allows explicit 'owner+global'
    expect(parseConfig(baseRawConfig(), cfgCtx()).rateLimit.bucketBy).toBe('ip');
    expect(parseConfig(baseRawConfig({ rateLimit: { bucketBy: 'owner+global' } }), cfgCtx()).rateLimit.bucketBy).toBe('owner+global');
  });

  it('binds a mode-0600 Unix domain socket, serves /healthz, /v1/info, CORS onion origin, /v1/quote and /v1/sweep, and cleans up on close()', async () => {
    const dir = mkTmp();
    const sockPath = join(dir, 'relayer.sock');

    // Refuses to overwrite a non-socket regular file or a symlink
    const regularFile = join(dir, 'not-a-socket');
    writeFileSync(regularFile, 'precious', { mode: 0o600 });
    const symlinkTarget = join(dir, 'link.sock');
    symlinkSync(regularFile, symlinkTarget);
    for (const badPath of [regularFile, symlinkTarget]) {
      const badRelayer = await buildRelayer({
        config: testConfig({
          listenUnix: badPath,
          allowOnionOrigins: true,
          allowedOrigins: [`http://${DDG}`],
          rateLimit: { ...testConfig().rateLimit, bucketBy: 'owner+global' },
        }),
        hotKey: HOT_KEY,
        quoteSecret: QUOTE_SECRET,
        logger: nullLogger,
        clients: new Map([[CHAIN_ID, new FakeChain()]]),
        now: () => NOW_MS,
        journal: new StateJournal(new MemoryStateBackend(), () => NOW_MS),
      });
      await expect(badRelayer.server.listen()).rejects.toThrow(/not a socket/);
      badRelayer.dispose();
    }

    // ops checkConfig prints `listen: unix:<path>`
    const cfgPath = join(dir, 'relayer.json');
    const hotKeyPath = join(dir, 'hot.key');
    const quoteSecretPath = join(dir, 'quote.secret');
    writeFileSync(hotKeyPath, `0x${Buffer.from(HOT_KEY).toString('hex')}`, { mode: 0o600 });
    writeFileSync(quoteSecretPath, `0x${Buffer.from(QUOTE_SECRET).toString('hex')}`, { mode: 0o600 });
    writeFileSync(cfgPath, JSON.stringify(baseRawConfig({ listen: { unix: sockPath } })));
    const out: string[] = [];
    const err: string[] = [];
    const code = checkConfig({
      env: {
        NODE_ENV: 'test',
        RELAYER_CONFIG: cfgPath,
        DEPLOYMENTS_DIR: join(dir, 'empty-deployments'),
        RELAYER_KEY_FILE: hotKeyPath,
        QUOTE_SECRET_FILE: quoteSecretPath,
      },
      out: (s) => { out.push(s); },
      err: (s) => { err.push(s); },
      fetch: () => Promise.reject(new Error('no network')),
      chain: () => { throw new Error('no chain'); },
      stateBackend: () => new MemoryStateBackend(),
      now: () => NOW_MS,
    });
    expect(err).toEqual([]);
    expect(code).toBe(0);
    expect(out.some((l) => l === `listen: unix:${sockPath}`)).toBe(true);

    const chain = new FakeChain();
    const config = testConfig({
      listenUnix: sockPath,
      allowOnionOrigins: true,
      allowedOrigins: [`http://${DDG}`],
      rateLimit: { ...testConfig().rateLimit, bucketBy: 'owner+global' },
    });
    const relayer = await buildRelayer({
      config,
      hotKey: HOT_KEY,
      quoteSecret: QUOTE_SECRET,
      logger: nullLogger,
      clients: new Map([[CHAIN_ID, chain]]),
      now: () => NOW_MS,
      journal: new StateJournal(new MemoryStateBackend(), () => NOW_MS),
    });
    try {
      const bound = await relayer.server.listen();
      expect(bound.address).toBe(sockPath);
      expect(statSync(sockPath).mode & 0o777).toBe(0o600);

      // /healthz + ops health --unix & RELAYER_HEALTH_UNIX + /v1/info
      const h = await unixRequest(sockPath, '/healthz');
      expect(h.status).toBe(200);
      expect(JSON.parse(h.body)).toMatchObject({ status: 'ok' });

      const opsOut: string[] = [];
      const opsErr: string[] = [];
      const opsDeps = {
        env: {} as Record<string, string | undefined>,
        out: (s: string) => { opsOut.push(s); },
        err: (s: string) => { opsErr.push(s); },
        fetch: () => Promise.reject(new Error('should not call fetch for --unix')),
        chain: () => { throw new Error('no chain'); },
        stateBackend: () => new MemoryStateBackend(),
        now: () => NOW_MS,
      };
      expect(await runOps(['health', '--unix', sockPath], opsDeps)).toBe(0);
      expect(opsOut).toEqual(['http 200 status ok']);
      expect(opsErr).toEqual([]);

      opsOut.length = 0;
      expect(await runOps(['health'], { ...opsDeps, env: { RELAYER_HEALTH_UNIX: sockPath } })).toBe(0);
      expect(opsOut).toEqual(['http 200 status ok']);

      // Mutual exclusivity & path validation
      expect(await runOps(['health', '--unix', sockPath, '--url', 'http://127.0.0.1:8787'], opsDeps)).toBe(2);
      expect(await runOps(['health', '--unix', sockPath, '--tor-proxy', 'socks5h://127.0.0.1:9050'], opsDeps)).toBe(2);
      expect(await runOps(['health', '--unix', 'relative.sock'], opsDeps)).toBe(2);
      expect(await runOps(['health', '--unix', join(dir, 'missing.sock')], opsDeps)).toBe(1);

      const info = await unixRequest(sockPath, '/v1/info', { headers: { Origin: `http://${DDG}` } });
      expect(info.status).toBe(200);
      expect(info.headers['access-control-allow-origin']).toBe(`http://${DDG}`);

      // Disallowed origin still gets 403
      const badOrigin = await unixRequest(sockPath, '/v1/info', { headers: { Origin: 'https://evil.example' } });
      expect(badOrigin.status).toBe(403);

      // /v1/quote works over Unix socket (remoteAddress === undefined) without 400 invalid_client_address!
      const quoteReq = { chainId: CHAIN_ID, token: USDC, owner: OWNER, destination: DEST, amount: '100000000' };
      const qRes = await unixRequest(sockPath, '/v1/quote', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://${DDG}` },
        body: JSON.stringify(quoteReq),
      });
      expect(qRes.status).toBe(200);
      const quote = JSON.parse(qRes.body) as { fee: string; feeTo: string; quoteToken: string };

      // /v1/sweep works over Unix socket
      const deadline = BigInt(Math.floor(NOW_MS / 1000) + 600);
      const order = {
        token: USDC,
        owner: OWNER,
        destination: DEST,
        feeTo: FEE_TO,
        amount: 100_000_000n,
        fee: BigInt(quote.fee),
        deadline,
        nonce: 1n,
      };
      const td = buildSweepTypedData(CHAIN_ID, SWEEP_CONTRACT, order);
      const sweepSig = await privateKeyToAccount(OWNER_KEY).signTypedData({
        domain: td.domain,
        types: td.types,
        primaryType: td.primaryType,
        message: td.message,
      });
      const sRes = await unixRequest(sockPath, '/v1/sweep', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://${DDG}` },
        body: JSON.stringify({
          chainId: CHAIN_ID,
          sweep: {
            ...order,
            amount: order.amount.toString(),
            fee: order.fee.toString(),
            deadline: order.deadline.toString(),
            nonce: order.nonce.toString(),
          },
          sweepSig,
          quoteToken: quote.quoteToken,
        }),
      });
      expect(sRes.status).toBe(200);
      const sweepBody = JSON.parse(sRes.body) as { txHash: string };
      expect(sweepBody.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    } finally {
      await relayer.server.close();
      relayer.dispose();
    }
    expect(existsSync(sockPath)).toBe(false);
  });

  it('in owner+global mode over loopback TCP, distinct users behind Tor loopback are NOT collapsed into one IP bucket while global quote budget still caps floods', async () => {
    const h = await startHarness({
      config: {
        rateLimit: {
          ...testConfig().rateLimit,
          bucketBy: 'owner+global',
          ipPerMinute: 1,
          ipBurst: 1, // would block 2nd request if IP bucketing ran!
          quoteGlobalPerMinute: 60,
          quoteGlobalBurst: 3, // allows 3 quotes, blocks 4th globally
        },
      },
    });
    try {
      const mkQuote = (ownerSuffix: string) =>
        call(h, 'POST', '/v1/quote', {
          chainId: CHAIN_ID,
          token: USDC,
          owner: `0x00000000000000000000000000000000000000${ownerSuffix}`,
          destination: DEST,
          amount: '100000000',
        });
      // 3 distinct owners behind 127.0.0.1 ALL succeed even though ipBurst=1!
      expect((await mkQuote('11')).status).toBe(200);
      expect((await mkQuote('22')).status).toBe(200);
      expect((await mkQuote('33')).status).toBe(200);
      // 4th hits global quote budget (429 rate_limited_global), NOT rate_limited_ip
      const fourth = await mkQuote('44');
      expect(fourth.status).toBe(429);
      expect(fourth.json).toEqual({ error: { code: 'rate_limited_global' } });
    } finally {
      await h.stop();
    }
  });
});
