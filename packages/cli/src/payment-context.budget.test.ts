import { describe, expect, it } from 'vitest';
import { ChainAdapterError, CHAINS, type RpcTransport } from '@ghostpay/chain-adapters';
import { NetTransportError } from '@ghostpay/net-transport';
import { parseArgs } from './args.js';
import { Ctx } from './ctx.js';
import { makeIo } from './fixtures.testutil.js';
import { ONLINE_OPTS, rpcSession } from './payment-context.js';

const SEPOLIA = CHAINS.find((c) => c.chainId === 11155111)!;

describe('rpcSession wrapTransport budget and error hygiene', () => {
  it('preserves RPC_URL_REJECTED from an injected transport and maps NetTransportError codes', async () => {
    const io = {
      ...makeIo({ 'rpc.txt': 'https://rpc.example.test' }),
      rpcTransport: {
        send() {
          return Promise.reject(new ChainAdapterError('RPC_URL_REJECTED', 'rejected url'));
        },
      },
    };
    const err = await rpcSession(
      new Ctx(io, true),
      parseArgs(['--online', '--rpc-file', 'rpc.txt'], ONLINE_OPTS),
      SEPOLIA,
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ChainAdapterError);
    expect((err as ChainAdapterError).code).toBe('RPC_URL_REJECTED');

    const io2 = {
      ...makeIo({ 'rpc.txt': 'https://rpc.example.test' }),
      rpcTransport: {
        send() {
          return Promise.reject(new NetTransportError('URL_REJECTED', 'bad target'));
        },
      },
    };
    const err2 = await rpcSession(
      new Ctx(io2, true),
      parseArgs(['--online', '--rpc-file', 'rpc.txt'], ONLINE_OPTS),
      SEPOLIA,
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err2).toBeInstanceOf(ChainAdapterError);
    expect((err2 as ChainAdapterError).code).toBe('RPC_URL_REJECTED');
  });

  it('rejects oversize string responses before incrementing stats.bytes and does not charge stats.calls on pre-dispatch budget refusal', async () => {
    let calls = 0;
    let returnHuge = false;
    const transport: RpcTransport = {
      send(_url, body) {
        calls++;
        const id = (JSON.parse(body) as { id: number }).id;
        if (body.includes('eth_chainId')) {
          return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id, result: '0xaa36a7' }));
        }
        if (returnHuge) {
          return Promise.resolve('a'.repeat(1_048_577));
        }
        return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id, result: '0x1' }));
      },
    };
    const io = { ...makeIo({ 'rpc.txt': 'https://rpc.example.test' }), rpcTransport: transport };
    const session = await rpcSession(
      new Ctx(io, true),
      parseArgs(['--online', '--rpc-file', 'rpc.txt'], ONLINE_OPTS),
      SEPOLIA,
    );
    const bytesAfterInit = session.stats.bytes;
    returnHuge = true;
    await expect(session.client.request('eth_blockNumber', [])).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
    expect(session.stats.bytes).toBe(bytesAfterInit);

    returnHuge = false;
    for (let i = session.stats.calls; i < 256; i++) {
      await session.client.request('eth_blockNumber', []);
    }
    expect(session.stats.calls).toBe(256);
    const dispatchedBeforeRefusal = calls;
    await expect(session.client.request('eth_blockNumber', [])).rejects.toMatchObject({ code: 'RPC_FAILURE' });
    expect(session.stats.calls).toBe(256);
    expect(calls).toBe(dispatchedBeforeRefusal);
  });
});
