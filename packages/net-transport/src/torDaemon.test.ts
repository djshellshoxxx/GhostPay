import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ChainAdapterError } from '@ghostpay/chain-adapters';
import { installPoisonedResolver } from '@ghostpay/net-harness';
import { NetTransportError, createTorTransportFactory, parseTorConfig } from './index.js';

const HAS_TOR = spawnSync('tor', ['--version'], { stdio: 'ignore' }).status === 0;
const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';

async function reserveLoopbackPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', () => res()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((res) => srv.close(() => res()));
  return port;
}

describe.skipIf(!HAS_TOR)('M5: real local Tor daemon integration (tor binary on PATH)', () => {
  const tmpDirs: string[] = [];
  const procs: ChildProcess[] = [];

  afterAll(async () => {
    for (const p of procs) {
      if (!p.killed && p.exitCode === null) {
        p.kill('SIGTERM');
        await new Promise<void>((res) => {
          const t = setTimeout(() => {
            p.kill('SIGKILL');
            res();
          }, 3000);
          p.once('exit', () => {
            clearTimeout(t);
            res();
          });
        });
      }
    }
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  });

  it('validates all GhostPay deploy/tor/torrc.*.example templates via `tor --verify-config`', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp-tor-cfg-'));
    tmpDirs.push(dir);
    const dataDir = join(dir, 'data');
    const hsDir = join(dir, 'hs');
    mkdirSync(dataDir, { mode: 0o700 });
    mkdirSync(hsDir, { mode: 0o700 });

    for (const rel of [
      'deploy/tor/torrc.client.example',
      'deploy/tor/torrc.relayer-egress.example',
      'deploy/tor/torrc.relayer-onion.example',
      'deploy/tor/torrc.indexer-onion.example',
    ]) {
      const raw = readFileSync(join(REPO_ROOT, rel), 'utf8');
      const rewritten = raw
        .replace(/^DataDirectory .+$/m, `DataDirectory ${dataDir}`)
        .replace(/^HiddenServiceDir .+$/m, `HiddenServiceDir ${hsDir}`);
      const cfgFile = join(dir, rel.replace(/\//g, '_'));
      writeFileSync(cfgFile, rewritten, { mode: 0o600 });
      const res = spawnSync('tor', ['--verify-config', '-f', cfgFile], { encoding: 'utf8' });
      expect(res.status, `${rel}: ${res.stdout}\n${res.stderr}`).toBe(0);
      expect(res.stdout).toContain('Configuration was valid');
    }
  });

  it('passes RFC 1928/1929 selfTest and safe ATYP 0x03 remote-DNS checks against a real local Tor daemon (offline ReachableAddresses, SafeSocks 1, TestSocks 1)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp-tor-live-'));
    tmpDirs.push(dir);
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { mode: 0o700 });
    const socksPort = await reserveLoopbackPort();
    const torrcPath = join(dir, 'torrc');
    writeFileSync(
      torrcPath,
      [
        `DataDirectory ${dataDir}`,
        'Log notice stdout',
        'RunAsDaemon 0',
        'AvoidDiskWrites 1',
        'ReachableAddresses reject *:*',
        'ClientUseIPv6 0',
        `SocksPort 127.0.0.1:${String(socksPort)} IsolateSOCKSAuth`,
        'SafeSocks 1',
        'TestSocks 1',
        'ControlPort 0',
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    const logs: string[] = [];
    const child = spawn('tor', ['-f', torrcPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(child);
    await new Promise<void>((resolveReady, rejectReady) => {
      const timeout = setTimeout(() => rejectReady(new Error(`tor failed to start event loop: ${logs.join('')}`)), 15_000);
      const onChunk = (chunk: Buffer): void => {
        const text = chunk.toString('utf8');
        logs.push(text);
        const joined = logs.join('');
        // Wait until Tor finishes geoip parsing and enters its libevent loop servicing SocksPort
        if (joined.includes('Opened Socks listener connection (ready)') && joined.includes('Bootstrapped 0%')) {
          clearTimeout(timeout);
          resolveReady();
        }
      };
      child.stdout.on('data', onChunk);
      child.stderr.on('data', onChunk);
      child.once('exit', (code) => {
        clearTimeout(timeout);
        rejectReady(new Error(`tor exited early (${String(code)}): ${logs.join('')}`));
      });
    });

    const poisoned = installPoisonedResolver();
    try {
      const tor = createTorTransportFactory(
        parseTorConfig({
          enabled: true,
          proxyUrl: `socks5h://127.0.0.1:${String(socksPort)}`,
          isolate: 'per-purpose',
          connectTimeoutMs: 5_000,
          requestTimeoutMs: 5_000,
        }),
      );

      // 1) Real Tor daemon accepts GhostPay's RFC 1928 + RFC 1929 IsolateSOCKSAuth handshake
      const st = await tor.selfTest();
      expect(st.ok, JSON.stringify(st.checks)).toBe(true);
      expect(tor.isBlocked()).toBe(false);

      // 2) Hostname & v3 onion requests send ATYP 0x03 (never IP literal); offline Tor holds or refuses without circuit
      const expectOfflineTorReject = async (p: Promise<unknown>): Promise<void> => {
        try {
          await p;
          throw new Error('expected offline Tor rejection');
        } catch (err) {
          const ok =
            err instanceof NetTransportError ||
            (err instanceof ChainAdapterError && err.code === 'RPC_FAILURE');
          expect(ok, `unexpected error: ${String(err)}`).toBe(true);
        }
      };

      await expectOfflineTorReject(tor.fetch('health', { timeoutMs: 600 })(`http://${DDG}/health`));
      await expectOfflineTorReject(
        tor.rpcTransport('read-address').send('https://rpc.example.test/v1', '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', {
          timeoutMs: 600,
          maxBytes: 4096,
        }),
      );

      expect(poisoned.calls).toEqual([]);
    } finally {
      poisoned.restore();
    }

    // Wait briefly for Tor's TestSocks log lines to flush
    await new Promise((r) => setTimeout(r, 150));
    const fullLog = logs.join('');
    // SafeSocks 1 + TestSocks 1 must confirm remote DNS for both port 80 (.onion) and port 443 (HTTPS) with zero unsafe warnings
    expect(fullLog).not.toMatch(/unsafe socks|only gave Tor an IP address/i);
    expect(fullLog).toMatch(/using socks5 to port 80\) instructed Tor to take care of the DNS resolution itself/);
    expect(fullLog).toMatch(/using socks5 to port 443\) instructed Tor to take care of the DNS resolution itself/);
  });
});
