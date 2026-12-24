import { describe, expect, it } from 'vitest';
import { CHAINS } from './config/chains.js';
import { createClient, createReconciledClient, type RpcTransport } from './rpc.js';

const chain = CHAINS.find((c) => c.chainId === 84532)!;

/** A provider that answers the chain id check and then hangs every other request until the request's own signal aborts. */
function hangingProvider() {
  const stats = { hung: 0, cancelled: 0 };
  const transport: RpcTransport = {
    send(_url, body, init) {
      const req = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      if (req.method === 'eth_chainId') return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0x14a34' }));
      stats.hung++;
      return new Promise<string>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => { stats.cancelled++; reject(new Error('aborted')); }, { once: true });
      });
    },
  };
  return { transport, stats };
}

/**
 * `withSignal` is the contract that lets a caller cancel a request already in flight. A reconciled client exposes it
 * (it is built by `clientFromRequest`), so it must scope BOTH inner providers to the signal; a client that advertises
 * the method but ignores the signal is worse than one without it, because callers rely on the `?.withSignal` check.
 */
describe('createReconciledClient: withSignal cancels the in-flight reads of both providers', () => {
  it('rejects within 2 s of the abort and cancels the primary and the secondary request', async () => {
    const a = hangingProvider();
    const b = hangingProvider();
    const primary = await createClient(chain, 'https://primary.example.test', { transport: a.transport, sleep: () => Promise.resolve() });
    const secondary = await createClient(chain, 'https://secondary.example.test', { transport: b.transport, sleep: () => Promise.resolve() });
    const rc = createReconciledClient(primary, secondary, { sleep: () => Promise.resolve() });
    expect(typeof rc.withSignal).toBe('function');
    const ctl = new AbortController();
    const scoped = rc.withSignal?.(ctl.signal);
    if (scoped === undefined) throw new Error('withSignal');
    const read = scoped.getBlock(10n);
    const settled = read.then(() => 'resolved' as const, () => 'rejected' as const);
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    expect(a.stats.hung).toBe(1);
    expect(b.stats.hung).toBe(1);
    ctl.abort();
    const outcome = await Promise.race([settled, new Promise<'hung'>((resolve) => { setTimeout(() => { resolve('hung'); }, 2000); })]);
    expect(outcome, 'the read must reject within 2 s of the abort').toBe('rejected');
    expect(a.stats.cancelled).toBe(1);
    expect(b.stats.cancelled).toBe(1);
  }, 8000);
});
