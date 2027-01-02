import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createReconciledClient,
  withSignal,
  createClient,
  requestWithFallbackCheck,
} from '../packages/chain-adapters/dist/rpc.js';
import { findChain } from '../packages/chain-adapters/dist/config/chains.js';

const chain = findChain(11155111);
const correct = '0xaa36a7';
function fixture(host = 'one.invalid') {
  const state = { identity: correct, height: '0x80', offline: false, calls: [], now: 0 };
  const transport = {
    async send(_, body) {
      const { id, method } = JSON.parse(body);
      state.calls.push(method);
      if (state.offline) throw Error('interrupted');
      const result = method === 'eth_chainId' ? state.identity : state.height;
      return JSON.stringify({
        jsonrpc: '2.0',
        id,
        ...(result === false ? { error: { code: -32601, message: 'unavailable' } } : { result }),
      });
    },
  };
  state.connect = () =>
    createClient(chain, 'https://' + host, { transport, retries: 0, now: () => state.now });
  return state;
}
for (const [label, identity] of [
  ['wrong', '0x1'],
  ['missing', undefined],
  ['null', null],
  ['malformed', '11155111'],
  ['rejected', false],
]) {
  test(label + ' identity stops connection before any data request', async () => {
    const endpoint = fixture();
    endpoint.identity = identity;
    await assert.rejects(endpoint.connect(), { code: label === 'wrong' ? 'CHAIN_MISMATCH' : 'RPC_FAILURE' });
    assert.deepEqual(endpoint.calls, ['eth_chainId']);
  });
}
for (const mode of ['expired check', 'interruption']) {
  test(mode + ' forces a fresh identity before next head read', async () => {
    const endpoint = fixture();
    const client = await endpoint.connect();
    assert.equal(await client.blockNumber(), 128n);
    if (mode === 'interruption') {
      endpoint.offline = true;
      await assert.rejects(client.blockNumber());
      endpoint.offline = false;
    } else endpoint.now += 60_000; // existing createClient default
    endpoint.calls.length = 0;
    endpoint.identity = '0x1';
    await assert.rejects(client.blockNumber(), { code: 'CHAIN_MISMATCH' });
    assert.deepEqual(endpoint.calls, ['eth_chainId']);
  });
}
test('paired read accepts agreement, refuses a stale answer or lost witness', async () => {
  const first = fixture(),
    second = fixture('two.invalid');
  const a = await first.connect(),
    b = await second.connect();
  const read = () => requestWithFallbackCheck(a, b, 'eth_blockNumber', []);
  assert.equal(await read(), '0x80');
  second.height = '0x7f';
  await assert.rejects(read(), /providers disagree/);
  second.offline = true;
  await assert.rejects(read());
});
test('no finality anchor can be inferred from an absent or incomplete block', async () => {
  const endpoint = fixture();
  const client = await endpoint.connect();
  endpoint.height = null;
  assert.equal(await client.getBlock(128n), null);
  endpoint.height = { number: '0x80' };
  await assert.rejects(client.getBlock(128n), { code: 'RPC_FAILURE' });
});
test('refuse shared clients, views and composite sources before reads', async () => {
  const endpoint = fixture();
  const a = await endpoint.connect();
  const b = await fixture('two.invalid').connect();
  const signal = new AbortController().signal;
  const pair = createReconciledClient(a, b);
  const before = endpoint.calls.length;
  for (const other of [a, { ...a }, withSignal(a, signal), pair, withSignal(pair, signal)]) {
    await assert.rejects(requestWithFallbackCheck(a, other, 'eth_blockNumber', [], signal), /independent/);
    assert.throws(() => createReconciledClient(a, other), /independent/);
  }
  assert.equal(endpoint.calls.length, before);
  assert.equal(await requestWithFallbackCheck(a, b, 'eth_blockNumber', [], signal), '0x80');
});
