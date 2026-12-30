// JSON-RPC client of the worker.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRpc } from '../src/rpc.mjs';

const real = globalThis.fetch;
afterEach(() => { globalThis.fetch = real; });
const answer = (f) => { globalThis.fetch = async (url, init) => f(JSON.parse(init.body), url, init); };
const json = (body, ok = true) => ({ ok, json: async () => body });

test('rpc: overlapping calls each get their own answer', async () => {
  const waiting = [];
  answer((call) => new Promise((resolve) => { waiting.push(() => resolve(json({ jsonrpc: '2.0', id: call.id, result: call.method }))); }));
  const rpc = createRpc('http://127.0.0.1:1/rpc');
  const both = Promise.all([rpc('eth_chainId'), rpc('eth_blockNumber')]);
  await new Promise((r) => { setImmediate(r); });
  for (const go of waiting.reverse()) go();
  assert.deepEqual(await both, ['eth_chainId', 'eth_blockNumber']);
});

test('rpc: any other answer is `rpc` and carries no text of the node', async () => {
  const rpc = createRpc('http://127.0.0.1:1/rpc');
  const bad = [
    (c) => json({ jsonrpc: '2.0', id: c.id + 1, result: 'x' }), (c) => json({ jsonrpc: '1.0', id: c.id, result: 'x' }), (c) => json({ jsonrpc: '2.0', id: c.id }),
    (c) => json({ jsonrpc: '2.0', id: c.id, error: { message: 'secret text' }, result: 'x' }), (c) => json({ jsonrpc: '2.0', id: c.id, result: 'x' }, false),
    () => json(null), () => { throw new TypeError('secret text'); },
  ];
  for (const f of bad) {
    answer(f);
    await assert.rejects(rpc('eth_call', []), (e) => e.code === 'rpc' && !e.message.includes('secret'));
  }
});
