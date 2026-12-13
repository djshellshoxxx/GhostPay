import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { createHttpLink, validateServerPair, type PirHttpTransport } from './client.js';
import { PirError } from './errors.js';
import { createPirHttpServer } from './http.js';
import { packPages } from './pages.js';
import { PirServer } from './server.js';
import { fakeAnn } from './testutil.js';

const SHARD = { chainId: 31337, fromBlock: 100n, toBlock: 120n, headHash: `0x${'cd'.repeat(32)}` };
const { pages, manifest } = packPages([fakeAnn(100, 0, 40)], SHARD, 256);
const srv = new PirServer(pages, manifest);
const dummyTransport: PirHttpTransport = {
  request: () => Promise.resolve({ status: 200, body: new Uint8Array(0) }),
};

function sendRawHttp(port: number, raw: string, abortAfterMs?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock.write(raw);
      if (abortAfterMs !== undefined) {
        timer = setTimeout(() => {
          sock.destroy();
          resolve('ABORTED_CLIENT');
        }, abortAfterMs);
      }
    });
    const chunks: Buffer[] = [];
    sock.on('data', (d) => chunks.push(d));
    sock.on('end', () => {
      if (timer !== undefined) clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    sock.on('error', (err) => {
      if (timer !== undefined) clearTimeout(timer);
      reject(err);
    });
  });
}

describe('pir-two-server audit regressions (AUD-P2-08)', () => {
  it('AUD-P2-08a: validateServerPair normalizes trailing dots and rejects empty dot-only hosts', () => {
    expect(() => validateServerPair('https://a.example.org', 'https://a.example.org.')).toThrow(PirError);
    expect(() => validateServerPair('https://pir1.example.org', 'https://pir2.example.org.')).toThrow(PirError);
    expect(() => validateServerPair('https://.', 'https://b.example.net')).toThrow(PirError);
  });

  it('AUD-P2-08b: createHttpLink rejects baseUrl containing credentials, authority @, query strings or fragments (including empty ?, #, :@)', () => {
    for (const bad of [
      'https://user:pass@pir.example.org',
      'https://user@pir.example.org',
      'https://:@pir.example.org',
      'https://pir.example.org?token=secret',
      'https://pir.example.org?',
      'https://pir.example.org/#fragment',
      'https://pir.example.org#',
      'https://.',
    ]) {
      expect(() => createHttpLink(bad, 31337, dummyTransport)).toThrow(PirError);
    }
  });

  it('AUD-P2-08c: createPirHttpServer returns HTTP 400 on malformed request URLs instead of crashing', async () => {
    const httpSrv = await createPirHttpServer(srv, { host: '127.0.0.1', port: 0 });
    try {
      const response = await sendRawHttp(httpSrv.port, 'GET http://[::1/bad HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      expect(response).toMatch(/^HTTP\/1\.1 400 /);
    } finally {
      await httpSrv.close();
    }
  });

  it('AUD-P2-08d: createPirHttpServer handles prematurely aborted POST body cleanly without server error or stall', async () => {
    const httpSrv = await createPirHttpServer(srv, { host: '127.0.0.1', port: 0 });
    const uncaught: unknown[] = [];
    const onUnhandled = (err: unknown): void => {
      uncaught.push(err);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const len = srv.queryLength;
      const out = await sendRawHttp(
        httpSrv.port,
        `POST /v1/pir HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${String(len)}\r\n\r\n`,
        15,
      );
      expect(out).toBe('ABORTED_CLIENT');
      const ok = await fetch(`http://127.0.0.1:${String(httpSrv.port)}/v1/manifest?chainId=31337`);
      expect(ok.status).toBe(200);
      expect(uncaught).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await httpSrv.close();
    }
  });
});
