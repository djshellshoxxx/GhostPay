// JSON-RPC of the worker over the guarded fetch.
import { RuntimeError } from './protocol.mjs';

/** Any failure is `rpc`. The text of the node is dropped. */
export function createRpc(url) {
  let calls = 0;
  return async (method, params = []) => {
    calls += 1;
    const id = calls;
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), cache: 'no-store' });
      const body = r.ok ? await r.json() : null;
      if (body !== null && body.jsonrpc === '2.0' && body.id === id && body.error === undefined && body.result !== undefined) return body.result;
    } catch {
      // reported below
    }
    throw new RuntimeError('rpc', method);
  };
}
