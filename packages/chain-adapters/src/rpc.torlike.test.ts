// W4 / B4.1: the real fetch transport against loopback servers that behave the way a Tor circuit does under stress:
// seconds of latency (scaled down), stalled and dropped connections, a refused port, rate limiting with Retry-After,
// oversized and garbage answers, and an interrupted transaction submission. The request counts asserted here are the
// "requests per action" figures quoted in docs/qualification/tor/NETWORK_RELIABILITY.md.
//
// NOT Tor evidence: this is Node on loopback, with no Tor circuit, no Tor Browser and no real latency model. It
// proves the client's policy (timeouts, retries, waits, cancellation, no second submission), not Tor behaviour.
import { startHttpEcho, type Running } from '@ghostpay/net-harness';
import { afterEach, describe, expect, it } from 'vitest';
import { ChainAdapterError } from './errors.js';
import { SEPOLIA } from './fixtures.testutil.js';
import { createClient, isRpcCancelled, type ClientOptions } from './rpc.js';
import { startScriptedRpc, type ScriptedRpc, type Reply, type ScriptedCall } from './rpc.harness.testutil.js';
import { noSleep } from './rpc.testutil.js';

const toClose: Running[] = [];
const scripted: ScriptedRpc[] = [];
afterEach(async () => {
  while (toClose.length > 0) await toClose.pop()?.close();
  while (scripted.length > 0) await scripted.pop()?.close();
});
const node = async (script: (c: ScriptedCall) => Reply | undefined = () => undefined): Promise<ScriptedRpc> => {
  const n = await startScriptedRpc(script);
  scripted.push(n);
  return n;
};
const local = { allowInsecureLocalhost: true, random: () => 0.5, chainRecheckMs: 0 } satisfies ClientOptions;
const methods = (n: ScriptedRpc): string[] => n.calls.map((c) => c.method);
const failureOf = (e: unknown): NonNullable<ChainAdapterError['failure']> => {
  expect(e).toBeInstanceOf(ChainAdapterError);
  const f = (e as ChainAdapterError).failure;
  expect(f).toBeDefined();
  return f as NonNullable<ChainAdapterError['failure']>;
};

describe('latency and stalls (real fetch transport, loopback)', () => {
  it('a slow but live node works while the answer arrives before the deadline', async () => {
    const n = await node((c) => (c.method === 'eth_chainId' ? undefined : { kind: 'result', result: '0x10', delayMs: 250 }));
    const c = await createClient(SEPOLIA, n.url, { ...local, sleep: noSleep, timeoutMs: 2000 });
    expect(await c.blockNumber()).toBe(16n);
    expect(methods(n)).toEqual(['eth_chainId', 'eth_blockNumber']);
  });

  it('an answer later than the deadline is a timeout, retried within the bound, never beyond it', async () => {
    const n = await node(() => ({ kind: 'result', result: '0xaa36a7', delayMs: 400 }));
    const t0 = Date.now();
    const err: unknown = await createClient(SEPOLIA, n.url, { ...local, sleep: noSleep, timeoutMs: 80, retries: 2 }).catch((e: unknown) => e);
    expect(failureOf(err)).toMatchObject({ kind: 'timeout', attempts: 3, outcomeUnknown: false });
    expect(n.calls).toHaveLength(3);
    expect(Date.now() - t0).toBeLessThan(2000); // 3 x 80 ms, not an open-ended wait
  });

  it('a node that never answers is reported as a timeout and the person is not left waiting past the bound', async () => {
    const hang = await startHttpEcho({ hang: true });
    toClose.push(hang);
    const err: unknown = await createClient(SEPOLIA, hang.baseUrl, { ...local, sleep: noSleep, timeoutMs: 60, retries: 1 }).catch((e: unknown) => e);
    expect(failureOf(err)).toMatchObject({ kind: 'timeout', attempts: 2 });
    expect(hang.records).toHaveLength(2);
  });

  it('a larger deadline passed for one request rescues a slow answer that the default would have cut off', async () => {
    const n = await node((c) => (c.method === 'eth_getLogs' ? { kind: 'result', result: [], delayMs: 300 } : undefined));
    const c = await createClient(SEPOLIA, n.url, { ...local, sleep: noSleep, timeoutMs: 100, retries: 0 });
    await expect(c.request('eth_getLogs', [{}])).rejects.toMatchObject({ failure: { kind: 'timeout' } });
    await expect(c.request('eth_getLogs', [{}], { timeoutMs: 2000 })).resolves.toEqual([]);
  });
});

describe('dropped and refused connections', () => {
  it('a dropped connection is retried once the chain id is verified again, and the action then succeeds', async () => {
    const n = await node((c) => (c.method === 'eth_blockNumber' && c.n === 2 ? { kind: 'drop' } : undefined));
    const c = await createClient(SEPOLIA, n.url, { ...local, sleep: noSleep });
    expect(await c.blockNumber()).toBe(16n);
    // 1 connect check + 1 dropped attempt + 1 re-check after the failure + 1 retry: 4 requests for one action.
    expect(methods(n)).toEqual(['eth_chainId', 'eth_blockNumber', 'eth_chainId', 'eth_blockNumber']);
  });

  it('a refused port is a network failure (a browser cannot tell DNS, refusal or proxy apart) and is bounded', async () => {
    const dead = await node();
    const url = dead.url;
    await dead.close();
    const err: unknown = await createClient(SEPOLIA, url, { ...local, sleep: noSleep, retries: 2 }).catch((e: unknown) => e);
    expect(failureOf(err)).toMatchObject({ kind: 'network', attempts: 3 });
    expect((err as Error).message).not.toContain('127.0.0.1');
  });

  it('a node that goes away after connecting costs 1 + 3 requests per action, then fails', async () => {
    let up = true;
    const n = await node(() => (up ? undefined : { kind: 'drop' }));
    const c = await createClient(SEPOLIA, n.url, { ...local, sleep: noSleep, retries: 2 });
    up = false;
    const before = n.calls.length;
    const err: unknown = await c.blockNumber().catch((e: unknown) => e);
    expect(failureOf(err).kind).toBe('network');
    // The failed attempt, then the chain re-check with its own 3 attempts: no more, however long the outage lasts.
    expect(n.calls.length - before).toBe(4);
  });
});

describe('rate limiting', () => {
  it('honours Retry-After on every retry and stops at the retry bound', async () => {
    const limiter = await startHttpEcho({ status: 429, responseHeaders: { 'retry-after': '2' } });
    toClose.push(limiter);
    const sleeps: number[] = [];
    const err: unknown = await createClient(SEPOLIA, limiter.baseUrl, { ...local, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); }, retries: 2 }).catch((e: unknown) => e);
    expect(failureOf(err)).toMatchObject({ kind: 'rate-limited', httpStatus: 429, retryAfterMs: 2000, attempts: 3 });
    expect(sleeps).toHaveLength(2);
    for (const s of sleeps) expect(s).toBeGreaterThanOrEqual(2000);
    expect(limiter.records).toHaveLength(3);
  });

  it('a long Retry-After costs exactly one request and tells the caller how long to wait', async () => {
    const limiter = await startHttpEcho({ status: 429, responseHeaders: { 'retry-after': '3600' } });
    toClose.push(limiter);
    const sleeps: number[] = [];
    const err: unknown = await createClient(SEPOLIA, limiter.baseUrl, { ...local, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } }).catch((e: unknown) => e);
    expect(failureOf(err)).toMatchObject({ kind: 'rate-limited', retryAfterMs: 3_600_000, attempts: 1 });
    expect(sleeps).toEqual([]);
    expect(limiter.records).toHaveLength(1);
  });

  it('a provider-style JSON-RPC rate limit is retried with back-off and recovers', async () => {
    const n = await node((c) => (c.method === 'eth_blockNumber' && c.n <= 3 ? { kind: 'rpc-error', code: -32005 } : undefined));
    const sleeps: number[] = [];
    const c = await createClient(SEPOLIA, n.url, { ...local, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); }, retries: 3, baseDelayMs: 100 });
    expect(await c.blockNumber()).toBe(16n);
    expect(sleeps).toEqual([50, 100]);
    // A JSON-RPC error object proves the same node answered: no chain re-check was needed.
    expect(methods(n)).toEqual(['eth_chainId', 'eth_blockNumber', 'eth_blockNumber', 'eth_blockNumber']);
  });
});

describe('hostile or broken answers', () => {
  it('an oversized answer is cut off at the cap, not retried, and reported as an invalid response', async () => {
    const big = await startHttpEcho({ bigBody: 3 * 1024 * 1024 });
    toClose.push(big);
    const err: unknown = await createClient(SEPOLIA, big.baseUrl, { ...local, sleep: noSleep }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
    expect(failureOf(err).kind).toBe('invalid-response');
    expect(big.records).toHaveLength(1);
  });

  it('a proxy error page is an invalid response, not retried', async () => {
    const n = await node(() => ({ kind: 'garbage' }));
    const err: unknown = await createClient(SEPOLIA, n.url, { ...local, sleep: noSleep }).catch((e: unknown) => e);
    expect(failureOf(err)).toMatchObject({ kind: 'invalid-response', attempts: 1 });
    expect(n.calls).toHaveLength(1);
  });
});

describe('an interrupted transaction submission is sent once and ends as unknown', () => {
  const RAW = '0x02f8aabbcc';

  it('the node accepts it but answers after the deadline: one send, outcome unknown, then a lookup by hash works', async () => {
    const HASH = `0x${'ab'.repeat(32)}`;
    const n = await node((c) => {
      if (c.method === 'eth_sendRawTransaction') return { kind: 'result', result: HASH, delayMs: 300 };
      if (c.method === 'eth_getTransactionByHash') return { kind: 'result', result: { hash: HASH } };
      return undefined;
    });
    const c = await createClient(SEPOLIA, n.url, { ...local, sleep: noSleep, timeoutMs: 100, retries: 5 });
    const err: unknown = await c.request('eth_sendRawTransaction', [RAW]).catch((e: unknown) => e);
    expect(failureOf(err)).toMatchObject({ kind: 'timeout', attempts: 1, outcomeUnknown: true });
    await new Promise((r) => setTimeout(r, 450)); // the node finishes after the client has given up
    expect(methods(n).filter((m) => m === 'eth_sendRawTransaction')).toHaveLength(1);
    // The safe next step is a read by hash, which the client does retry and which sees the accepted transaction.
    expect(await c.request('eth_getTransactionByHash', [HASH], { timeoutMs: 2000 })).toEqual({ hash: HASH });
  });

  it('a dropped connection, a 502 and a 429 each produce exactly one send', async () => {
    for (const reply of [{ kind: 'drop' }, { kind: 'status', status: 502 }, { kind: 'status', status: 429, headers: { 'retry-after': '1' } }] as const) {
      const n = await node((c) => (c.method === 'eth_sendRawTransaction' ? reply : undefined));
      const c = await createClient(SEPOLIA, n.url, { ...local, sleep: noSleep, retries: 5 });
      const err: unknown = await c.request('eth_sendRawTransaction', [RAW]).catch((e: unknown) => e);
      expect(failureOf(err).outcomeUnknown, reply.kind).toBe(true);
      expect(methods(n).filter((m) => m === 'eth_sendRawTransaction'), reply.kind).toHaveLength(1);
    }
  });

  it('cancelling a submission in flight (page closing, user leaving) does not resend and reports unknown', async () => {
    const n = await node((c) => (c.method === 'eth_sendRawTransaction' ? { kind: 'hang' } : undefined));
    const c = await createClient(SEPOLIA, n.url, { ...local, sleep: noSleep, retries: 5 });
    const ctl = new AbortController();
    const pending = c.request('eth_sendRawTransaction', [RAW], { signal: ctl.signal }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 60));
    ctl.abort();
    const err = await pending;
    expect(isRpcCancelled(err)).toBe(true);
    expect(failureOf(err)).toMatchObject({ kind: 'cancelled', outcomeUnknown: true });
    expect(methods(n).filter((m) => m === 'eth_sendRawTransaction')).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(n.closedEarly()).toBe(1); // the browser really closed the connection
  });
});

describe('cancellation of reads', () => {
  it('aborting a stalled read returns at once, closes the connection and sends nothing more', async () => {
    const n = await node((c) => (c.method === 'eth_blockNumber' ? { kind: 'hang' } : undefined));
    const c = await createClient(SEPOLIA, n.url, { ...local, sleep: noSleep, timeoutMs: 30_000, retries: 3 });
    const ctl = new AbortController();
    const t0 = Date.now();
    const pending = c.blockNumber({ signal: ctl.signal }).catch((e: unknown) => e);
    setTimeout(() => { ctl.abort(); }, 50);
    const err = await pending;
    expect(isRpcCancelled(err)).toBe(true);
    expect(failureOf(err).outcomeUnknown).toBe(false); // a read has no outcome to be unsure about
    expect(Date.now() - t0).toBeLessThan(1500);
    await new Promise((r) => setTimeout(r, 60));
    expect(methods(n)).toEqual(['eth_chainId', 'eth_blockNumber']);
    expect(n.closedEarly()).toBe(1);
    // No reconnect re-check is owed after a person's own cancel.
    expect(await c.request('eth_gasPrice', [])).toBe('0x10');
    expect(methods(n).slice(2)).toEqual(['eth_gasPrice']);
  });
});
