// Test-only: a loopback JSON-RPC node whose behaviour is scripted per request, to reproduce Tor-like network faults
// (delay, hang, dropped connection, rate limiting, garbage) against the real `fetchTransport`. Complements the fixed
// modes of `startHttpEcho` in @ghostpay/net-harness. Loopback only; never imported by production code.
import http from 'node:http';
import type { Socket } from 'node:net';
import { assertLoopback } from '@ghostpay/net-harness';

export type Reply =
  | { readonly kind: 'result'; readonly result: unknown; readonly delayMs?: number }
  | { readonly kind: 'rpc-error'; readonly code: number }
  | { readonly kind: 'status'; readonly status: number; readonly headers?: Readonly<Record<string, string>> }
  /** Close the TCP connection without any answer (a circuit that died, a proxy reset). */
  | { readonly kind: 'drop' }
  /** Accept the request and never answer. */
  | { readonly kind: 'hang' }
  | { readonly kind: 'garbage' };

export interface ScriptedCall {
  /** 1-based count of requests this server has received. */
  readonly n: number;
  readonly method: string;
  readonly id: number;
  readonly params: readonly unknown[];
}

export interface ScriptedRpc {
  /** `http://127.0.0.1:port/` (use with `allowInsecureLocalhost`). */
  readonly url: string;
  /** Every request received, in order. */
  readonly calls: readonly ScriptedCall[];
  /** Requests whose client went away before an answer was written. */
  readonly closedEarly: () => number;
  close(): Promise<void>;
}

/**
 * Starts the node. `script` may return `undefined` for the well-behaved answer (`eth_chainId` of Sepolia, `0x10` for
 * everything else).
 */
export async function startScriptedRpc(script: (call: ScriptedCall) => Reply | undefined, host = '127.0.0.1'): Promise<ScriptedRpc> {
  assertLoopback(host, 'bind host');
  const calls: ScriptedCall[] = [];
  const sockets = new Set<Socket>();
  const timers = new Set<NodeJS.Timeout>();
  let early = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params: unknown[] };
      const call: ScriptedCall = { n: calls.length + 1, method: body.method, id: body.id, params: body.params };
      calls.push(call);
      res.on('close', () => { if (!res.writableEnded) early++; });
      const reply: Reply = script(call) ?? { kind: 'result', result: body.method === 'eth_chainId' ? '0xaa36a7' : '0x10' };
      const finish = (): void => {
        switch (reply.kind) {
          case 'result':
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: reply.result }));
            return;
          case 'rpc-error':
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: reply.code, message: 'x' } }));
            return;
          case 'status':
            res.writeHead(reply.status, reply.headers ?? {});
            res.end('no');
            return;
          case 'drop':
            req.socket.destroy();
            return;
          case 'hang':
            return;
          case 'garbage':
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('<html>proxy error</html>');
        }
      };
      if (reply.kind === 'result' && reply.delayMs !== undefined) {
        const t = setTimeout(() => { timers.delete(t); finish(); }, reply.delayMs);
        timers.add(t);
      } else finish();
    });
  });
  server.on('connection', (s: Socket) => { sockets.add(s); s.once('close', () => sockets.delete(s)); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => { server.off('error', reject); resolve(); });
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no address');
  let closed = false;
  return {
    url: `http://${host}:${String(addr.port)}/`,
    calls,
    closedEarly: () => early,
    async close() {
      if (closed) return;
      closed = true;
      for (const t of timers) clearTimeout(t);
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    },
  };
}
