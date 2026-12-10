import { ChainAdapterError, createClient, findChain } from '@ghostpay/chain-adapters';
import { describe, expect, it } from 'vitest';
import { A, FakeRpc, addrWord, manifest, numWord } from './fixtures.testutil.js';
import { createW2Probe } from './w2.js';
import { selector } from './util.js';
import type { MonitorContext } from './types.js';

const ctx = (rpcs: FakeRpc[]): MonitorContext => ({ rpcs, manifests: [manifest()], now: 0 });
const probe = createW2Probe({ tokensByChain: { 1: [A.pToken] } });
const black = `${A.pToken}${selector('isBlacklisted(address)')}${addrWord(A.fee).slice(2)}`;
const paused = `${A.pToken}${selector('paused()')}`;

function rpc(opts: { calls?: Record<string, string>; native?: 'ok' | 'revert'; head?: bigint | undefined } = {}): FakeRpc {
  return new FakeRpc({
    head: 'head' in opts ? opts.head : 1n,
    handler: (m, p) => {
      expect(m).toBe('eth_call');
      const c = (p as { to: string; data?: string }[])[0];
      if (c?.data === undefined) {
        if (opts.native === 'revert') {
          throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32000', { reverted: true, executionReverted: true });
        }
        return '0x';
      }
      const v = opts.calls?.[`${c.to}${c.data}`];
      if (v === undefined) {
        throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32000', { reverted: true, executionReverted: true });
      }
      return v;
    },
  });
}

describe('W2', () => {
  it('healthy and tokens without getters', async () => {
    const f = await probe.run(ctx([rpc()]));
    expect(f).toEqual([expect.objectContaining({ severity: 'info', subject: A.fee })]);
  });
  it('blacklisted recipient and paused token are pages', async () => {
    const f = await probe.run(ctx([rpc({ calls: { [black]: numWord(1n), [paused]: numWord(1n) } })]));
    expect(f.map((x) => [x.severity, x.subject])).toEqual([['page', A.pToken], ['page', A.pToken]]);
  });
  it('false flags are fine', async () => {
    const f = await probe.run(ctx([rpc({ calls: { [black]: numWord(0n), [paused]: numWord(0n) } })]));
    expect(f[0]?.severity).toBe('info');
  });
  it('native send revert is a page', async () => {
    const f = await probe.run(ctx([rpc({ native: 'revert' })]));
    expect(f).toEqual([expect.objectContaining({ severity: 'page', subject: A.fee })]);
  });
  it('unreachable endpoint warns; no client warns', async () => {
    expect((await probe.run(ctx([rpc({ head: undefined })])))[0]?.severity).toBe('warn');
    expect((await probe.run(ctx([])))[0]?.severity).toBe('warn');
  });
  it('chains without a token list only test native', async () => {
    const f = await createW2Probe({ tokensByChain: {} }).run(ctx([rpc()]));
    expect(f).toHaveLength(1);
  });

  it('distinguishes genuine RPC/timeout/halt/malformed failures from unsupported token getters (fail-closed warn)', async () => {
    // Transport/timeout error on isBlacklisted -> must NOT be swallowed as "not exposed"
    const transportErr = new FakeRpc({
      head: 1n,
      handler: (_m, p) => {
        const c = (p as { to: string; data?: string }[])[0];
        if (c?.data !== undefined) throw new ChainAdapterError('RPC_FAILURE', 'transport failure');
        return '0x';
      },
    });
    const f1 = await probe.run(ctx([transportErr]));
    expect(f1.some((x) => x.severity === 'warn' && x.subject === A.pToken)).toBe(true);
    expect(f1.some((x) => x.severity === 'info')).toBe(false);

    // Out-of-gas / halt (reverted: true, executionReverted: false) -> must warn, NOT skip
    const halted = new FakeRpc({
      head: 1n,
      handler: (_m, p) => {
        const c = (p as { to: string; data?: string }[])[0];
        if (c?.data !== undefined) throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32000', { reverted: true, executionReverted: false });
        return '0x';
      },
    });
    const f2 = await probe.run(ctx([halted]));
    expect(f2.some((x) => x.severity === 'warn' && x.subject === A.pToken)).toBe(true);

    // Raw generic Error (not ChainAdapterError) -> must also fail closed as warn
    const rawErr = new FakeRpc({
      head: 1n,
      handler: (_m, p) => {
        const c = (p as { to: string; data?: string }[])[0];
        if (c?.data !== undefined) throw new Error('no such function');
        return '0x';
      },
    });
    expect((await probe.run(ctx([rawErr]))).every((x) => x.severity === 'warn')).toBe(true);

    // Empty '0x' or non-boolean word (2n) from token getter -> must warn, NOT treat as false
    const emptyRet = await probe.run(ctx([rpc({ calls: { [black]: '0x', [paused]: numWord(2n) } })]));
    expect(emptyRet.filter((x) => x.severity === 'warn' && x.subject === A.pToken)).toHaveLength(2);
    expect(emptyRet.some((x) => x.severity === 'info')).toBe(false);

    // Native zero-value send failing with transport error (not reverted) -> warn, NOT false page
    const nativeTransport = new FakeRpc({
      head: 1n,
      handler: (_m, p) => {
        const c = (p as { to: string; data?: string }[])[0];
        if (c?.data === undefined) throw new ChainAdapterError('RPC_FAILURE', 'transport failure');
        return numWord(0n);
      },
    });
    const f3 = await probe.run(ctx([nativeTransport]));
    expect(f3).toEqual([expect.objectContaining({ severity: 'warn', subject: A.fee })]);
  });

  it('checks all providers for the chain so a lying first provider cannot hide blacklisting', async () => {
    const liar = rpc({ calls: { [black]: numWord(0n), [paused]: numWord(0n) } });
    const honest = rpc({ calls: { [black]: numWord(1n), [paused]: numWord(0n) } });
    const f = await probe.run(ctx([liar, honest]));
    expect(f).toEqual([expect.objectContaining({ severity: 'page', subject: A.pToken })]);
  });

  it.each([
    [{ code: -32000, message: 'execution reverted' }, 'info'],
    [{ code: 3, message: 'execution reverted', data: '0x' }, 'info'],
    [{ code: -32015, message: 'VM execution error.', data: 'Reverted 0x' }, 'info'],
    [{ code: -32000, message: 'out of gas' }, 'warn'],
    [{ code: -32003, message: 'EVM error: InvalidFEOpcode' }, 'warn'],
    [{ code: 3 }, 'warn'],
    [{ code: -32601, message: 'the method eth_call does not exist' }, 'warn'],
  ] as const)('integrates with real createClient JSON-RPC error classification: %j -> %s', async (rpcError, expectedSeverity) => {
    const sepolia = findChain(11155111);
    expect(sepolia).toBeDefined();
    if (sepolia === undefined) return;
    const client = await createClient(sepolia, 'https://rpc.example/key', {
      retries: 0,
      transport: {
        send: (_url, body) => {
          const req = JSON.parse(body) as { id: number; method: string; params: readonly unknown[] };
          if (req.method === 'eth_chainId') return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0xaa36a7' }));
          if (req.method === 'eth_blockNumber') return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0x1' }));
          const call = req.params[0] as { to?: string; data?: string } | undefined;
          if (call?.data === undefined) return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0x' }));
          return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: rpcError }));
        },
      },
    });
    const out = await createW2Probe({ tokensByChain: { 11155111: [A.pToken] } }).run({
      rpcs: [client],
      manifests: [manifest({ chainId: 11155111 })],
      now: 0,
    });
    expect(out.every((x) => x.severity === expectedSeverity)).toBe(true);
  });
});


