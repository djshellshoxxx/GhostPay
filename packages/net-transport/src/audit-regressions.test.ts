import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { createDirectProfile } from './profiles.js';
import { postOverTunnel } from './request.js';
import { validateRpcMode } from './settings.js';
import { parseTargetUrl } from './url.js';

function genCert(san: string): { key: string; cert: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghostpay-tls-'));
  try {
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-subj',
        '/CN=ip-literal-test',
        '-addext',
        `subjectAltName=${san}`,
      ],
      { stdio: 'ignore' },
    );
    return {
      key: fs.readFileSync(keyPath, 'utf8'),
      cert: fs.readFileSync(certPath, 'utf8'),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function dialRaw(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    s.setTimeout(timeoutMs, () => s.destroy(new Error('timeout')));
    s.once('connect', () => resolve(s));
    s.once('error', reject);
  });
}

describe('net-transport audit regressions (AUD-P1-08, AUD-P3-04)', () => {
  it('AUD-P1-08a: postOverTunnel passes bare IP as tls host so IP-SAN certificates verify properly and wrong SANs reject', async () => {
    const good = genCert('IP:127.0.0.1');
    const srvGood = https.createServer({ key: good.key, cert: good.cert }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":1,"result":"0x7a69"}');
    });
    const localhostOnly = genCert('DNS:localhost');
    const srvLocalhost = https.createServer({ key: localhostOnly.key, cert: localhostOnly.cert }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":1,"result":"0x7a69"}');
    });
    const wrongIp = genCert('IP:127.0.0.2');
    const srvWrongIp = https.createServer({ key: wrongIp.key, cert: wrongIp.cert }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":1,"result":"0x7a69"}');
    });
    await Promise.all([
      new Promise<void>((res) => srvGood.listen(0, '127.0.0.1', () => res())),
      new Promise<void>((res) => srvLocalhost.listen(0, '127.0.0.1', () => res())),
      new Promise<void>((res) => srvWrongIp.listen(0, '127.0.0.1', () => res())),
    ]);
    try {
      const addrGood = srvGood.address() as net.AddressInfo;
      const body = await postOverTunnel(
        parseTargetUrl(`https://127.0.0.1:${String(addrGood.port)}/`),
        '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
        { timeoutMs: 3000, maxBytes: 4096 },
        dialRaw,
        { ca: good.cert },
      );
      expect(body).toContain('0x7a69');

      const addrLocal = srvLocalhost.address() as net.AddressInfo;
      await expect(
        postOverTunnel(
          parseTargetUrl(`https://127.0.0.1:${String(addrLocal.port)}/`),
          '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
          { timeoutMs: 3000, maxBytes: 4096 },
          dialRaw,
          { ca: localhostOnly.cert },
        ),
      ).rejects.toThrow();

      const addrWrongIp = srvWrongIp.address() as net.AddressInfo;
      await expect(
        postOverTunnel(
          parseTargetUrl(`https://127.0.0.1:${String(addrWrongIp.port)}/`),
          '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
          { timeoutMs: 3000, maxBytes: 4096 },
          dialRaw,
          { ca: wrongIp.cert },
        ),
      ).rejects.toThrow();
    } finally {
      await Promise.all([
        new Promise<void>((res) => srvGood.close(() => res())),
        new Promise<void>((res) => srvLocalhost.close(() => res())),
        new Promise<void>((res) => srvWrongIp.close(() => res())),
      ]);
    }
  });

  it('AUD-P1-08a-v6: postOverTunnel strips IPv6 brackets and passes bare host without SNI servername', async () => {
    const fakeSock = new net.Socket();
    const connectOpts: tls.ConnectionOptions[] = [];
    const spy = vi.spyOn(tls, 'connect').mockImplementation(((opts: tls.ConnectionOptions) => {
      connectOpts.push(opts);
      queueMicrotask(() => fakeSock.destroy(new Error('mock stop')));
      return fakeSock as unknown as tls.TLSSocket;
    }) as typeof tls.connect);
    try {
      const target = parseTargetUrl('https://[::1]:8545/rpc');
      await expect(
        postOverTunnel(target, '{}', { timeoutMs: 500, maxBytes: 1024 }, () => Promise.resolve(fakeSock)),
      ).rejects.toThrow();
      expect(connectOpts).toHaveLength(1);
      expect(connectOpts[0]?.host).toBe('::1');
      expect('servername' in (connectOpts[0] ?? {})).toBe(false);
    } finally {
      spy.mockRestore();
      fakeSock.destroy();
    }
  });

  it('AUD-P1-08b: validateRpcMode quorum rejects duplicate hosts across >=3 URLs or trailing dots', () => {
    const netRef = { kind: 'evm', chainId: 11155111 } as const;
    expect(() =>
      validateRpcMode('quorum', ['https://a.example/1', 'https://a.example/2', 'https://b.example/1'], { network: netRef }),
    ).toThrow(/distinct hosts/);
    expect(() =>
      validateRpcMode('quorum', ['https://a.example', 'https://a.example.'], { network: netRef }),
    ).toThrow(/distinct hosts/);

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            host: fc.constantFrom('rpc-a.example', 'RPC-A.EXAMPLE.', 'rpc-b.example', 'rpc-c.example.'),
            path: fc.constantFrom('', '/v1', '/v2'),
          }),
          { minLength: 2, maxLength: 6 },
        ),
        (entries) => {
          const urls = entries.map((e) => `https://${e.host}${e.path}`);
          const canonical = entries.map((e) => e.host.toLowerCase().replace(/\.+$/, ''));
          const allDistinct = new Set(canonical).size === canonical.length;
          if (allDistinct) {
            expect(validateRpcMode('quorum', urls, { network: netRef })).toHaveLength(urls.length);
          } else {
            expect(() => validateRpcMode('quorum', urls, { network: netRef })).toThrow(/distinct hosts/);
          }
        },
      ),
      { seed: 0x4e5401, numRuns: 50 },
    );
  });

  it('AUD-P3-04: selfTest probe settles immediately on abort without unhandled rejections or leaked listeners', async () => {
    let rejectLate: ((e: Error) => void) | undefined;
    const delayedReject = (): Promise<Response> =>
      new Promise<Response>((_res, rej) => {
        rejectLate = rej;
      });
    const uncaught: unknown[] = [];
    const onUnhandled = (err: unknown): void => {
      uncaught.push(err);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const p1 = createDirectProfile({ id: 'direct', network: { kind: 'evm', chainId: 31337 }, fetchImpl: delayedReject });
      const ctl1 = new AbortController();
      const removeSpy1 = vi.spyOn(ctl1.signal, 'removeEventListener');
      const started = Date.now();
      const resPromise = p1.selfTest({
        signal: ctl1.signal,
        probe: { url: 'https://rpc.example.test', expectedChainId: 31337 },
      });
      setTimeout(() => ctl1.abort(), 15);
      const res1 = await resPromise;
      expect(Date.now() - started).toBeLessThan(500);
      expect(res1.ok).toBe(false);
      expect(res1.checks.at(-1)).toEqual({ id: 'probe-chain-id', ok: false, detail: 'aborted' });
      expect(removeSpy1).toHaveBeenCalledTimes(1);

      rejectLate?.(new Error('late transport failure'));
      await new Promise((r) => setTimeout(r, 25));
      expect(uncaught).toHaveLength(0);

      const ctlSync = new AbortController();
      const pSync = createDirectProfile({
        id: 'direct',
        network: { kind: 'evm', chainId: 31337 },
        fetchImpl: () => {
          ctlSync.abort();
          return new Promise<Response>(() => undefined);
        },
      });
      const resSync = await pSync.selfTest({
        signal: ctlSync.signal,
        probe: { url: 'https://rpc.example.test', expectedChainId: 31337 },
      });
      expect(resSync.ok).toBe(false);
      expect(resSync.checks.at(-1)).toEqual({ id: 'probe-chain-id', ok: false, detail: 'aborted' });

      const ctlOk = new AbortController();
      const removeSpyOk = vi.spyOn(ctlOk.signal, 'removeEventListener');
      const pOk = createDirectProfile({
        id: 'direct',
        network: { kind: 'evm', chainId: 31337 },
        fetchImpl: () => Promise.resolve(new Response('{"jsonrpc":"2.0","id":1,"result":"0x7a69"}', { status: 200 })),
      });
      const resOk = await pOk.selfTest({
        signal: ctlOk.signal,
        probe: { url: 'https://rpc.example.test', expectedChainId: 31337 },
      });
      expect(resOk.ok).toBe(true);
      expect(removeSpyOk).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
