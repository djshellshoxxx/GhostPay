// Loopback JSON-RPC fault proxy in front of the local anvil node (harness only). Forwards every request unchanged
// unless the active rule says to fail it, in which case it answers a JSON-RPC error for that request id. Used to
// interrupt engine scans mid-way and to show the adapter fails closed on RPC failure. Batches are split per item.
import { createServer } from 'node:http';

export async function startRpcFaultProxy(upstream) {
  let rule = null;
  const stats = { forwarded: {}, injected: {}, getLogsRanges: [] };
  const forward = async (req) => {
    const res = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) });
    return res.json();
  };
  const handle = async (req) => {
    if (req?.method === 'eth_getLogs') {
      const p = req.params?.[0] ?? {};
      stats.getLogsRanges.push([p.fromBlock === undefined ? null : Number(BigInt(p.fromBlock)), p.toBlock === undefined || p.toBlock === 'latest' ? p.toBlock ?? null : Number(BigInt(p.toBlock))]);
    }
    if (rule !== null && rule(req)) {
      stats.injected[req.method] = (stats.injected[req.method] ?? 0) + 1;
      return { jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'injected fault (harness RPC fault proxy)' } };
    }
    stats.forwarded[req?.method] = (stats.forwarded[req?.method] ?? 0) + 1;
    return forward(req);
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => {
      body += d;
    });
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body);
        const out = Array.isArray(parsed) ? await Promise.all(parsed.map(handle)) : await handle(parsed);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(502).end(String(e?.message ?? e).slice(0, 200));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    /** `fn(request) → true` fails that request; null forwards everything. */
    setRule: (fn) => {
      rule = fn;
    },
    stats,
    close: () => new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    }),
  };
}

/** Rule: fail eth_getLogs whose fromBlock is at or above `block` (a scan stops there and resumes later). */
export const failGetLogsFrom = (block) => (req) => req?.method === 'eth_getLogs' && req.params?.[0]?.fromBlock !== undefined && Number(BigInt(req.params[0].fromBlock)) >= block;
/** Rule: fail every eth_getLogs. */
export const failAllGetLogs = () => (req) => req?.method === 'eth_getLogs';
