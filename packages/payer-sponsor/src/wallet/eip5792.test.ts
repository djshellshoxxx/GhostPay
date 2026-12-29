import { createWalletClient, custom } from 'viem';
import { sendCalls } from 'viem/actions';
import { sepolia } from 'viem/chains';
import { describe, expect, it } from 'vitest';
import { EIP5792_VERSION, buildSendCallsRequest, notSentReason, parseSendCallsResult } from './index.js';
import { ACCOUNT, REVIEWED, SEPOLIA, rpcError } from './wallet.testutil.js';

/** What viem 2.57.13 `sendCalls` passes to an EIP-1193 provider. */
async function viemParams(args: Parameters<typeof sendCalls>[1]): Promise<unknown> {
  let captured: unknown;
  const client = createWalletClient({
    chain: sepolia,
    transport: custom({
      request: async ({ method, params }: { method: string; params?: unknown }) => {
        if (method !== 'wallet_sendCalls') throw rpcError(-32601);
        captured = params;
        return await Promise.resolve({ id: '0x01' });
      },
    }),
  });
  await sendCalls(client, args);
  return JSON.parse(JSON.stringify(captured)) as unknown;
}

describe('EIP-5792 request shape (differential against viem sendCalls)', () => {
  const paymaster = { url: 'https://paymaster.example/rpc', context: { policyId: 'p' } };
  const id = `0x${'5a'.repeat(32)}`;

  it('sponsored multi-call batch equals viem output', async () => {
    const ours = buildSendCallsRequest({ chainId: SEPOLIA, from: ACCOUNT, calls: REVIEWED, id, paymaster });
    const theirs = await viemParams({
      account: ACCOUNT,
      calls: REVIEWED.map((c) => ({ to: c.to, data: c.data, value: c.value })),
      capabilities: { paymasterService: paymaster },
      forceAtomic: true,
      id,
    });
    expect(theirs).toEqual([JSON.parse(JSON.stringify(ours))]);
    expect(ours.version).toBe(EIP5792_VERSION);
  });

  it('unsponsored single native call equals viem output', async () => {
    const calls = [{ to: ACCOUNT, data: '0x1234' as const, value: 5n }];
    const ours = buildSendCallsRequest({ chainId: SEPOLIA, from: ACCOUNT, calls, id });
    const theirs = await viemParams({ account: ACCOUNT, calls, forceAtomic: false, id });
    expect(theirs).toEqual([JSON.parse(JSON.stringify(ours))]);
  });

  it('rejects a malformed sender or batch id', () => {
    expect(() => buildSendCallsRequest({ chainId: SEPOLIA, from: '0x01', calls: REVIEWED, id })).toThrow(/from/);
    for (const bad of ['', 'a b', 'x'.repeat(8195)]) {
      expect(() => buildSendCallsRequest({ chainId: SEPOLIA, from: ACCOUNT, calls: REVIEWED, id: bad })).toThrow(/batch id/);
    }
  });

  it('reads the batch id from the object or legacy string result', () => {
    expect(parseSendCallsResult({ id: 'batch-1' })).toBe('batch-1');
    expect(parseSendCallsResult('batch-2')).toBe('batch-2');
    expect(parseSendCallsResult({ id: 7 })).toBeUndefined();
    expect(parseSendCallsResult(null)).toBeUndefined();
  });

  it('only the documented pre-submission codes count as not sent', () => {
    expect(notSentReason(rpcError(5700))).toBe('PAYMASTER_UNSUPPORTED');
    expect(notSentReason(rpcError(5720))).toBeUndefined();
    expect(notSentReason(Object.assign(new Error('x'), { code: 4001.5 }))).toBeUndefined();
    expect(notSentReason(undefined)).toBeUndefined();
  });
});
