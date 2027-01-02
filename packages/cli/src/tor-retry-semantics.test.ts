import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CHAINS, ChainAdapterError, type RpcTransport } from '@ghostpay/chain-adapters';
import { startHttpEcho, startSocks5Server, type Running, type Socks5Server } from '@ghostpay/net-harness';
import { createTorTransportFactory, parseTorConfig, type TorTransportFactory } from '@ghostpay/net-transport';
import { parseArgs } from './args.js';
import { diagnosticsRpcCommands } from './commands/chain.js';
import { Ctx } from './ctx.js';
import { G, makeIo, stdoutJson, type TestIo } from './fixtures.testutil.js';
import { resolveCliTorConfig, rpcSession } from './payment-context.js';
import { PIN, paymentWorld } from './payment-fixtures.testutil.js';
import { run } from './run.js';

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const SECRET_PATH = '/secret-rpc-token-4f7a';
const DEFAULT_RETRIES = 3;

const toClose: Running[] = [];
afterEach(async () => {
  while (toClose.length > 0) await toClose.pop()?.close();
});
function track<T extends Running>(r: T): T {
  toClose.push(r);
  return r;
}

/** Plain-http JSON-RPC upstream (reached through the stub proxy as a v3 onion name) that counts every request. */
async function startUpstream(initialStatus = 200): Promise<Running & { readonly hits: () => number; readonly setStatus: (s: number) => void }> {
  let hits = 0;
  let status = initialStatus;
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      hits++;
      const { id, method } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string };
      const result: unknown =
        method === 'eth_chainId'
          ? '0xaa36a7'
          : method === 'eth_getBlockByNumber'
            ? { number: '0xc8', hash: `0x${'ab'.repeat(32)}`, parentHash: `0x${'11'.repeat(32)}`, timestamp: '0x69000000' }
            : '0xc8';
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(status === 200 ? JSON.stringify({ jsonrpc: '2.0', id, result }) : 'busy');
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as AddressInfo).port;
  const running = {
    host: '127.0.0.1',
    port,
    hits: () => hits,
    setStatus: (s: number) => {
      status = s;
    },
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  };
  return track(running);
}

interface Setup {
  readonly io: TestIo;
  readonly direct: { calls: number };
}

function torIo(files: Record<string, string>, env: Record<string, string>): Setup {
  const direct = { calls: 0 };
  const io = Object.assign(makeIo(files), {
    env,
    rpcTransport: {
      send: () => {
        direct.calls++;
        return Promise.reject(new Error('clearnet transport must NEVER be called when Tor is enabled'));
      },
    },
    createTorTransport: (cfg: Parameters<typeof createTorTransportFactory>[0]) => createTorTransportFactory(cfg),
  });
  return { io, direct };
}

function rpcArgs(proxy: Socks5Server, files: readonly string[]): string[] {
  const [primary, secondary] = files;
  return [
    'diagnostics', 'rpc', '--chain', '11155111', '--online', '--rpc-file', primary as string,
    ...(secondary === undefined ? [] : ['--secondary-rpc-file', secondary]),
    '--tor', '--tor-proxy', `socks5h://127.0.0.1:${String(proxy.port)}`, '--tor-timeout-ms', '10000', '--json',
  ];
}

const FAST = { GHOSTPAY_TOR_BASE_DELAY_MS: '1' } as const;

function expectNoEcho(io: TestIo, ...extra: string[]): void {
  const all = io.out.join('') + io.err.join('');
  for (const secret of [SECRET_PATH, DDG, ...extra]) expect(all).not.toContain(secret);
}

describe('CLI over Tor uses the resilient transport (TOR-WP2)', () => {
  describe('config plumbing', () => {
    const cfgFor = (env: Record<string, string>, argv: string[] = ['--tor']) => {
      const io = makeIo();
      Object.assign(io, { env });
      const cmd = diagnosticsRpcCommands.find((c) => c.path.join(' ') === 'diagnostics rpc');
      return resolveCliTorConfig(new Ctx(io, true), parseArgs(argv, (cmd as NonNullable<typeof cmd>).opts));
    };

    it('keeps the defaults (retries 3, baseDelayMs 500) and carries GHOSTPAY_TOR_RETRIES / GHOSTPAY_TOR_BASE_DELAY_MS into the TorConfig', () => {
      expect(cfgFor({})).toMatchObject({ enabled: true, retries: 3, baseDelayMs: 500 });
      expect(cfgFor({ GHOSTPAY_TOR_RETRIES: '0' })).toMatchObject({ retries: 0, baseDelayMs: 500 });
      expect(cfgFor({ GHOSTPAY_TOR_RETRIES: '5', GHOSTPAY_TOR_BASE_DELAY_MS: '40' })).toMatchObject({ retries: 5, baseDelayMs: 40 });
    });

    it('rejects out-of-range values instead of silently ignoring them', () => {
      expect(() => cfgFor({ GHOSTPAY_TOR_RETRIES: '6' })).toThrow(/INVALID_CONFIG|out of range/);
      expect(() => cfgFor({ GHOSTPAY_TOR_BASE_DELAY_MS: '0' })).toThrow(/INVALID_CONFIG|out of range/);
    });

    it.each([
      ['GHOSTPAY_TOR_ISOLATE', 'per-request'],
      ['GHOSTPAY_TOR_CONNECT_TIMEOUT_MS', '5000'],
      ['GHOSTPAY_TOR_REQUEST_TIMEOUT_MS', '15000'],
      ['GHOSTPAY_TOR_RETRIES', '2'],
      ['GHOSTPAY_TOR_BASE_DELAY_MS', '250'],
      ['GHOSTPAY_TOR_ALLOW_ONION', '1'],
      ['GHOSTPAY_TOR_ALLOW_NON_LOOPBACK_PROXY', '1'],
    ] as const)('C5R2-TOR-1: refuses %s when Tor is off instead of connecting directly', (name, value) => {
      expect(() => cfgFor({ [name]: value }, [])).toThrow(/refusing a direct connection/);
      expect(() => cfgFor({ GHOSTPAY_TOR_ENABLED: '0', [name]: value }, [])).toThrow(/refusing a direct connection/);
      expect(cfgFor({ [name]: '   ' }, []).enabled).toBe(false);
    });
  });

  describe('GHOSTPAY_TOR_STRICT with Tor flags', () => {
    const cmd = diagnosticsRpcCommands.find((c) => c.path.join(' ') === 'diagnostics rpc') as NonNullable<ReturnType<typeof diagnosticsRpcCommands.find>>;
    const resolve = (env: Record<string, string>, argv: string[], force = false) => {
      const io = makeIo();
      Object.assign(io, { env });
      return resolveCliTorConfig(new Ctx(io, true), parseArgs(argv, cmd.opts), force);
    };

    it('the --tor flag, --tor-proxy and forced diagnostics mode win over GHOSTPAY_TOR_STRICT=1 (no INVALID_CONFIG)', () => {
      for (const strictValue of ['1', 'true']) {
        const env = { GHOSTPAY_TOR_STRICT: strictValue };
        expect(resolve(env, ['--tor'])).toMatchObject({ enabled: true, strict: true });
        expect(resolve(env, ['--tor-proxy', 'socks5h://127.0.0.1:9050'])).toMatchObject({ enabled: true, strict: true });
        expect(resolve(env, [], true)).toMatchObject({ enabled: true, strict: true });
        expect(resolve({ ...env, GHOSTPAY_TOR_ENABLED: '0' }, ['--tor'])).toMatchObject({ enabled: true, strict: true });
      }
      expect(resolve({ GHOSTPAY_TOR_STRICT: '0' }, ['--tor'])).toMatchObject({ enabled: true, strict: false });
    });

    it('GHOSTPAY_TOR_STRICT=1 with Tor otherwise disabled is still refused', () => {
      expect(() => resolve({ GHOSTPAY_TOR_STRICT: '1' }, [])).toThrow(/strict tor mode requires tor/);
      expect(() => resolve({ GHOSTPAY_TOR_STRICT: '1', GHOSTPAY_TOR_ENABLED: '0' }, [])).toThrow(/strict tor mode requires tor/);
    });

    it('end to end: `diagnostics tor` and `diagnostics rpc --tor` succeed with GHOSTPAY_TOR_STRICT=1; without Tor the command is refused', async () => {
      const up = await startUpstream();
      const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
      const url = `socks5h://127.0.0.1:${String(proxy.port)}`;

      const tor = torIo({ 'rpc.txt': `http://${DDG}:${String(up.port)}${SECRET_PATH}` }, { GHOSTPAY_TOR_STRICT: '1' });
      expect(await run(['diagnostics', 'tor', '--online', '--tor-proxy', url, '--json'], tor.io)).toBe(0);
      expect(stdoutJson(tor.io)).toMatchObject({ ok: true, strict: true, proxyReachable: true });

      const rpc = torIo({ 'rpc.txt': `http://${DDG}:${String(up.port)}${SECRET_PATH}` }, { GHOSTPAY_TOR_STRICT: '1' });
      expect(await run(rpcArgs(proxy, ['rpc.txt']), rpc.io)).toBe(0);
      expect(stdoutJson(rpc.io)).toMatchObject({ ok: true, reachable: true });
      expect(rpc.direct.calls).toBe(0);

      const off = torIo({ 'rpc.txt': 'https://rpc.example.test' }, { GHOSTPAY_TOR_STRICT: '1' });
      const code = await run(['diagnostics', 'rpc', '--chain', '11155111', '--online', '--rpc-file', 'rpc.txt', '--json'], off.io);
      expect(code).toBe(6);
      expect(JSON.parse(off.io.err.join(''))).toMatchObject({ ok: false, error: { code: 'INVALID_CONFIG' } });
      expect(off.direct.calls).toBe(0);
    });
  });

  describe('upstream 5xx: 1 + GHOSTPAY_TOR_RETRIES attempts on rotated circuits', () => {
    it.each([
      [undefined, 1 + DEFAULT_RETRIES],
      ['0', 1],
      ['1', 2],
      ['5', 6],
    ] as const)('GHOSTPAY_TOR_RETRIES=%s -> %i upstream hits on the primary provider', async (retries, expected) => {
      const up = await startUpstream(503);
      const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
      const { io, direct } = torIo(
        { 'rpc.txt': `http://${DDG}:${String(up.port)}${SECRET_PATH}` },
        { ...FAST, ...(retries === undefined ? {} : { GHOSTPAY_TOR_RETRIES: retries }) },
      );
      const code = await run(rpcArgs(proxy, ['rpc.txt']), io);
      expect(code).not.toBe(0);
      expect(up.hits()).toBe(expected);
      expect(proxy.records).toHaveLength(expected);
      expect(direct.calls).toBe(0);
      // Every attempt after the first dialed on a fresh circuit (health purpose is session-scoped, so only rotation changes it).
      const names = proxy.records.map((r) => r.username);
      expect(names.every((n) => n?.startsWith('gp1-health-') === true)).toBe(true);
      expect(new Set(names).size).toBe(expected);
      expectNoEcho(io, String(up.port));
    });

    it('the secondary provider (independent Tor factory) is resilient and rotates on its own', async () => {
      const good = await startUpstream(200);
      const bad = await startUpstream(503);
      const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
      const { io, direct } = torIo(
        { 'primary.txt': `http://${DDG}:${String(good.port)}/p`, 'secondary.txt': `http://${DDG}:${String(bad.port)}/s` },
        { ...FAST },
      );
      expect(await run(rpcArgs(proxy, ['primary.txt', 'secondary.txt']), io)).not.toBe(0);
      expect(good.hits()).toBe(1);
      expect(bad.hits()).toBe(1 + DEFAULT_RETRIES);
      const secondaryNames = proxy.records.filter((r) => r.port === bad.port).map((r) => r.username);
      const primaryNames = proxy.records.filter((r) => r.port === good.port).map((r) => r.username);
      expect(new Set(secondaryNames).size).toBe(1 + DEFAULT_RETRIES);
      for (const n of secondaryNames) expect(primaryNames).not.toContain(n);
      expect(direct.calls).toBe(0);
    });

    it('counts one logical call against the command RPC budget however many attempts it took', async () => {
      const up = await startUpstream(200);
      const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
      const { io } = torIo({ 'rpc.txt': `http://${DDG}:${String(up.port)}/rpc` }, { ...FAST });
      const cmd = diagnosticsRpcCommands.find((c) => c.path.join(' ') === 'diagnostics rpc') as NonNullable<ReturnType<typeof diagnosticsRpcCommands.find>>;
      const session = await rpcSession(new Ctx(io, true), parseArgs(rpcArgs(proxy, ['rpc.txt']).slice(2).filter((x) => x !== '--json'), cmd.opts), CHAINS[0] as (typeof CHAINS)[number], 'health');
      const callsAfterInit = session.stats.calls;
      const hitsAfterInit = up.hits();
      // The upstream turns bad after initialization: one logical read = 1 + retries attempts but ONE budget call.
      up.setStatus(503);
      await expect(session.client.blockNumber()).rejects.toThrow();
      expect(up.hits() - hitsAfterInit).toBe(1 + DEFAULT_RETRIES);
      expect(session.stats.calls - callsAfterInit).toBe(1);
      expect(session.stats.transportFailures).toBe(1);
    });
  });

  describe('SOCKS replies over `diagnostics rpc` and `scan run`', () => {
    it.each([0x04, 0x01, 0xf3])('transient SOCKS reply 0x%s -> 1 + retries CONNECTs, each with a rotated username (health)', async (reply) => {
      const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' }, forceReply: reply }));
      const { io, direct } = torIo({ 'rpc.txt': `http://${DDG}/rpc${SECRET_PATH}` }, { ...FAST });
      expect(await run(rpcArgs(proxy, ['rpc.txt']), io)).not.toBe(0);
      expect(proxy.records).toHaveLength(1 + DEFAULT_RETRIES);
      expect(proxy.records.every((r) => r.reply === reply && r.username?.startsWith('gp1-health-') === true)).toBe(true);
      expect(new Set(proxy.records.map((r) => r.username)).size).toBe(1 + DEFAULT_RETRIES);
      expect(direct.calls).toBe(0);
      expectNoEcho(io);
    });

    it.each([0x02, 0x07, 0x08, 0xf1, 0xf4, 0xf5, 0xf6])('permanent SOCKS reply 0x%s -> exactly 1 CONNECT', async (reply) => {
      const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' }, forceReply: reply }));
      const { io, direct } = torIo({ 'rpc.txt': `http://${DDG}/rpc${SECRET_PATH}` }, { ...FAST });
      expect(await run(rpcArgs(proxy, ['rpc.txt']), io)).not.toBe(0);
      expect(proxy.records).toHaveLength(1);
      expect(direct.calls).toBe(0);
      expectNoEcho(io);
    });

    it.each([301, 302, 307, 308])('redirect %i is never followed or retried: exactly 1 upstream hit, canary untouched', async (status) => {
      const canary = track(await startHttpEcho({ responseBody: 'CANARY' }));
      const redirector = track(
        await startHttpEcho({ status, responseBody: '', responseHeaders: { location: `http://127.0.0.1:${String(canary.port)}/leak` } }),
      );
      const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
      const { io, direct } = torIo({ 'rpc.txt': `http://${DDG}:${String(redirector.port)}${SECRET_PATH}` }, { ...FAST });
      expect(await run(rpcArgs(proxy, ['rpc.txt']), io)).not.toBe(0);
      expect(redirector.records).toHaveLength(1);
      expect(proxy.records).toHaveLength(1);
      expect(canary.records).toHaveLength(0);
      expect(direct.calls).toBe(0);
    });

    it('scan run (purpose scan-bulk) retries a transient SOCKS reply on a rotated scan-bulk username, and a permanent one exactly once', async () => {
      const scanArgs = (proxy: Socks5Server): string[] => [
        'scan', 'run', '--chain', '11155111', '--from-block', '100', '--to-block', '105', '--manifest', 'manifest.json',
        '--manifest-digest', PIN, '--online', '--rpc-file', 'rpc.txt', '--view-key-file', 'view.key', '--spend-public-file', 'spend.pub',
        '--out', 'scan.json', '--tor', '--tor-proxy', `socks5h://127.0.0.1:${String(proxy.port)}`, '--json',
      ];
      const attempt = async (reply: number): Promise<{ proxy: Socks5Server; code: number; world: ReturnType<typeof paymentWorld> }> => {
        const world = paymentWorld();
        const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' }, forceReply: reply }));
        Object.assign(world.io, {
          env: { ...FAST },
          createTorTransport: (cfg: Parameters<typeof createTorTransportFactory>[0]) => createTorTransportFactory(cfg),
        });
        world.io.files.set('rpc.txt', `http://${DDG}/rpc${SECRET_PATH}`);
        world.io.files.set('view.key', `${'00'.repeat(31)}02`);
        world.io.files.set('spend.pub', G);
        const code = await run(scanArgs(proxy), world.io);
        return { proxy, code, world };
      };

      const transient = await attempt(0x04);
      expect(transient.code).not.toBe(0);
      expect(transient.proxy.records).toHaveLength(1 + DEFAULT_RETRIES);
      expect(transient.proxy.records.every((r) => r.username?.startsWith('gp1-scan-bulk-') === true)).toBe(true);
      expect(new Set(transient.proxy.records.map((r) => r.username)).size).toBe(1 + DEFAULT_RETRIES);
      expect(transient.world.calls).toHaveLength(0); // direct fixture transport never used

      const permanent = await attempt(0x02);
      expect(permanent.code).not.toBe(0);
      expect(permanent.proxy.records).toHaveLength(1);
      expect(permanent.world.calls).toHaveLength(0);
      expectNoEcho(permanent.world.io);
    });
  });

  describe('backoff', () => {
    it('GHOSTPAY_TOR_BASE_DELAY_MS reaches the transport: one retry waits at least half the configured base delay', async () => {
      const up = await startUpstream(503);
      const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
      const { io } = torIo(
        { 'rpc.txt': `http://${DDG}:${String(up.port)}/rpc` },
        { GHOSTPAY_TOR_RETRIES: '1', GHOSTPAY_TOR_BASE_DELAY_MS: '600' },
      );
      const t0 = Date.now();
      expect(await run(rpcArgs(proxy, ['rpc.txt']), io)).not.toBe(0);
      expect(up.hits()).toBe(2);
      // backoff = round(600 * (0.5 + 0.5 * jitter)) >= 300 ms (small slack for timer granularity)
      expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
    });
  });

  describe('the command session deadline is a hard limit (HD-1)', () => {
    // max(60 s, 6 x --tor-timeout-ms) with --tor-timeout-ms 45000. The CLI clock (io.now) counts whole seconds.
    const SESSION_S = 270;
    const PROXY = 'socks5h://127.0.0.1:9050';
    const RPC_ARGV = ['--chain', '11155111', '--online', '--rpc-file', 'rpc.txt', '--tor', '--tor-proxy', PROXY, '--tor-timeout-ms', '45000'];

    interface Attempt {
      readonly method: string;
      readonly atS: number;
      readonly timeoutMs: number;
    }

    /**
     * Tor factory stub on the fake `io.now` clock. The first request (the chain-id check at client creation)
     * takes `firstRequestSeconds` and answers; later `eth_chainId` re-checks answer at once; every other
     * request hangs for its whole per-attempt limit and then fails with the transport timeout, like the
     * real Tor transport does.
     */
    function hangingTor(io: TestIo, firstRequestSeconds: number): { readonly factory: TorTransportFactory; readonly attempts: Attempt[] } {
      const attempts: Attempt[] = [];
      const inner: RpcTransport = {
        send(_url, body, init) {
          const { id, method } = JSON.parse(body) as { id: number; method: string };
          attempts.push({ method, atS: io.now, timeoutMs: init.timeoutMs });
          if (method === 'eth_chainId') {
            if (attempts.length === 1) io.now += firstRequestSeconds;
            return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id, result: '0xaa36a7' }));
          }
          io.now += Math.ceil(init.timeoutMs / 1000);
          return Promise.reject(new ChainAdapterError('RPC_FAILURE', 'transport timeout'));
        },
      };
      const factory: TorTransportFactory = {
        config: parseTorConfig({ enabled: true, strict: true, proxyUrl: PROXY }),
        isBlocked: () => false,
        selfTest: () => Promise.resolve({ ok: true, checks: [] }),
        rotateCircuit: () => undefined,
        rpcTransport: () => inner,
        fetch: () => {
          throw new Error('unused');
        },
      };
      return { factory, attempts };
    }

    function stubbedIo(firstRequestSeconds: number): { readonly io: TestIo; readonly attempts: Attempt[] } {
      const io = makeIo({ 'rpc.txt': 'https://rpc.example.test/rpc-secret-token' });
      const tor = hangingTor(io, firstRequestSeconds);
      Object.assign(io, { env: { ...FAST }, createTorTransport: () => tor.factory });
      return { io, attempts: tor.attempts };
    }

    function expectWithinSession(io: TestIo, attempts: readonly Attempt[], startS: number): void {
      expect(io.now).toBeLessThanOrEqual(startS + SESSION_S);
      for (const a of attempts) {
        expect(a.atS).toBeLessThan(startS + SESSION_S);
        expect(a.atS + a.timeoutMs / 1000).toBeLessThanOrEqual(startS + SESSION_S);
      }
    }

    it('a read started at 200 s of the 270 s session, with every attempt hanging, ends by 270 s and starts no attempt after it', async () => {
      const { io, attempts } = stubbedIo(0);
      const cmd = diagnosticsRpcCommands.find((c) => c.path.join(' ') === 'diagnostics rpc') as NonNullable<ReturnType<typeof diagnosticsRpcCommands.find>>;
      const startS = io.now;
      const session = await rpcSession(new Ctx(io, true), parseArgs(RPC_ARGV, cmd.opts), CHAINS[0] as (typeof CHAINS)[number], 'health');
      io.now = startS + 200;
      const before = attempts.length;
      await expect(session.client.blockNumber()).rejects.toThrow();
      const late = attempts.slice(before).filter((a) => a.method !== 'eth_chainId');
      // It did retry (the budget is shared, not skipped), but only inside what was left of the session.
      expect(late.length).toBeGreaterThanOrEqual(2);
      expectWithinSession(io, late, startS);
    });

    it('a command whose first read is slow and whose later reads all hang stops at the session deadline (exit non-zero, no endpoint echoed)', async () => {
      const { io, attempts } = stubbedIo(150);
      const startS = io.now;
      const code = await run(['diagnostics', 'rpc', ...RPC_ARGV, '--json'], io);
      expect(code).not.toBe(0);
      expect(attempts.filter((a) => a.method !== 'eth_chainId').length).toBeGreaterThanOrEqual(2);
      expectWithinSession(io, attempts, startS);
      expectNoEcho(io, 'rpc.example.test', 'rpc-secret-token');
    });

    it('a session that is already over starts no attempt at all (the call-entry check is unchanged)', async () => {
      const { io, attempts } = stubbedIo(0);
      const cmd = diagnosticsRpcCommands.find((c) => c.path.join(' ') === 'diagnostics rpc') as NonNullable<ReturnType<typeof diagnosticsRpcCommands.find>>;
      const session = await rpcSession(new Ctx(io, true), parseArgs(RPC_ARGV, cmd.opts), CHAINS[0] as (typeof CHAINS)[number], 'health');
      io.now += SESSION_S;
      const before = attempts.length;
      await expect(session.client.blockNumber()).rejects.toThrow();
      expect(attempts).toHaveLength(before);
    });
  });

  describe('diagnostics tor probe time limit (HD-2)', () => {
    it('`diagnostics tor --tor-timeout-ms 1000` against a hanging RPC fails its probe in about 1 to 2 s, not 30 s, and echoes no endpoint detail', async () => {
      const hang = track(await startHttpEcho({ hang: true }));
      const proxy = track(await startSocks5Server({ auth: 'userpass', hosts: { [DDG]: '127.0.0.1' } }));
      const { io, direct } = torIo({ 'rpc.txt': `http://${DDG}:${String(hang.port)}${SECRET_PATH}` }, {});
      const t0 = Date.now();
      const code = await run(
        [
          'diagnostics', 'tor', '--online', '--tor-proxy', `socks5h://127.0.0.1:${String(proxy.port)}`, '--tor-timeout-ms', '1000',
          '--chain', '11155111', '--rpc-file', 'rpc.txt', '--json',
        ],
        io,
      );
      const elapsed = Date.now() - t0;
      expect(code).toBe(1);
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(3_500);
      expect(stdoutJson(io)).toMatchObject({ ok: false, proxyReachable: true, rpcChecked: true, rpcChainMatches: false });
      expect(direct.calls).toBe(0);
      expectNoEcho(io, String(hang.port));
    }, 40_000);
  });

  describe('non-Tor path is unchanged', () => {
    it('without Tor the direct transport is used with the same call pattern and no Tor factory is created', async () => {
      const world = paymentWorld();
      let created = 0;
      Object.assign(world.io, {
        createTorTransport: (cfg: Parameters<typeof createTorTransportFactory>[0]) => {
          created++;
          return createTorTransportFactory(cfg);
        },
      });
      const code = await run(
        ['diagnostics', 'rpc', '--chain', '11155111', '--online', '--rpc-file', 'rpc.txt', '--json'],
        world.io,
      );
      expect(code).toBe(0);
      expect(created).toBe(0);
      expect(world.calls.length).toBeGreaterThan(0);
    });
  });
});
