import { describe, expect, it } from 'vitest';
import { parseArgs } from './args.js';
import { Ctx } from './ctx.js';
import { paymentWorld } from './payment-fixtures.testutil.js';
import { ONLINE_OPTS, configuredChain, rpcSession } from './payment-context.js';

describe('rpcSession request-budget wrapper', () => {
  it('forwards the caller AbortSignal so an abort stops the in-flight request', async () => {
    const { io } = paymentWorld();
    const args = parseArgs(['--chain', '11155111', '--online', '--rpc-file', 'rpc.txt'], { chain: 'value', ...ONLINE_OPTS });
    const session = await rpcSession(new Ctx(io, true), args, configuredChain(args, true));

    let seen: AbortSignal | undefined;
    let stopped = false;
    io.rpcTransport.send = (_url, _body, init) => new Promise<string>((_resolve, reject) => {
      seen = init.signal;
      init.signal?.addEventListener('abort', () => { stopped = true; reject(new Error('inner aborted')); }, { once: true });
    });

    const ctl = new AbortController();
    const pending = session.client.request('eth_blockNumber', [], ctl.signal);
    const settled = pending.then(() => 'ok', (e: unknown) => e);
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toBeDefined();
    ctl.abort();
    const outcome = await settled;
    expect(stopped).toBe(true);
    expect(outcome).toBeInstanceOf(Error);
  });
});
