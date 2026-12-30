import { describe, expect, it } from 'vitest';
import { ChainAdapterError, RpcHttpError, type RpcTransport } from '@ghostpay/chain-adapters';
import type { Purpose } from './credentials.js';
import { NetTransportError } from './errors.js';
import { createResilientTorTransport, type TorResilienceOptions } from './resilience.js';
import { parseTorConfig } from './torConfig.js';
import type { TorTransportFactory } from './torFactory.js';

/**
 * TOR-T1: every attempt gets its OWN time limit (the caller's `init.timeoutMs`), not whatever is left of
 * one shared budget, so a single hung attempt no longer consumes the whole request and starves the retries.
 * Everything runs on a fake clock: no real timers, no sockets.
 */

const READ = '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}';
const SEND = '{"jsonrpc":"2.0","id":1,"method":"eth_sendRawTransaction","params":["0x01"]}';
const URL_ = 'https://rpc.example.org/';
const TIMEOUT = 10_000;
const MAX_BYTES = 4096;
const BASE = 500;
const MAX_DELAY = 5_000;

type Step =
  | { readonly kind: 'ok'; readonly text: string }
  | { readonly kind: 'hang' }
  | { readonly kind: 'hangUntilAbort' }
  | { readonly kind: 'fail'; readonly error: Error };

interface Call {
  readonly timeoutMs: number;
  readonly at: number;
}

interface Rig {
  readonly transport: RpcTransport;
  readonly calls: Call[];
  readonly sleeps: number[];
  readonly rotations: Purpose[];
  readonly clock: { now: number };
}

const STEP_OK: Step = { kind: 'ok', text: '{"jsonrpc":"2.0","id":1,"result":"0x1"}' };
const HANG: Step = { kind: 'hang' };

function timeoutError(): ChainAdapterError {
  return new ChainAdapterError('RPC_FAILURE', 'transport timeout');
}

/**
 * Stub inner transport driven by a script (the last step repeats). `hang` models the real transport: the
 * attempt takes exactly its own `timeoutMs` on the fake clock, then rejects with the `transport timeout`
 * error. `hangUntilAbort` never settles until the caller's signal fires.
 */
function rig(script: readonly Step[], opts: TorResilienceOptions = {}, sleepOverrunMs = 0): Rig {
  const clock = { now: 1_000_000 };
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const rotations: Purpose[] = [];
  const inner: RpcTransport = {
    send(_url, _body, init) {
      const step = script[Math.min(calls.length, script.length - 1)] as Step;
      calls.push({ timeoutMs: init.timeoutMs, at: clock.now });
      switch (step.kind) {
        case 'ok':
          return Promise.resolve(step.text);
        case 'fail':
          return Promise.reject(step.error);
        case 'hang':
          clock.now += init.timeoutMs;
          return Promise.reject(timeoutError());
        case 'hangUntilAbort':
          return new Promise<string>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new DOMException('request aborted', 'AbortError')), { once: true });
          });
      }
    },
  };
  const factory = {
    config: parseTorConfig({ enabled: true, strict: true, proxyUrl: 'socks5h://127.0.0.1:9050' }),
    isBlocked: () => false,
    selfTest: () => Promise.reject(new Error('unused')),
    rotateCircuit: (purpose: Purpose) => {
      rotations.push(purpose);
    },
    rpcTransport: () => inner,
    fetch: () => {
      throw new Error('unused');
    },
  } satisfies TorTransportFactory;
  const transport = createResilientTorTransport(factory, 'read-address', {
    maxRetries: 2,
    baseDelayMs: BASE,
    maxDelayMs: MAX_DELAY,
    now: () => clock.now,
    jitter: () => 1,
    sleep: (ms, signal) => {
      if (signal?.aborted === true) return Promise.reject(new DOMException('request aborted', 'AbortError'));
      sleeps.push(ms);
      clock.now += ms + sleepOverrunMs;
      return Promise.resolve();
    },
    ...opts,
  });
  return { transport, calls, sleeps, rotations, clock };
}

/** Upper bound for one `send`: every attempt at its own limit plus every backoff at its maximum. */
function totalBound(maxRetries: number, timeoutMs = TIMEOUT): number {
  let backoff = 0;
  for (let i = 0; i < maxRetries; i++) backoff += Math.min(MAX_DELAY, BASE * 2 ** i);
  return timeoutMs * (1 + maxRetries) + backoff;
}

const init = { timeoutMs: TIMEOUT, maxBytes: MAX_BYTES };
const TIMEOUT_ERROR = { code: 'RPC_FAILURE', message: expect.stringContaining('transport timeout') as unknown };

describe('createResilientTorTransport per-attempt time limit (TOR-T1)', () => {
  it('(a) a first attempt that hangs to its own timeout is retried on a fresh circuit and the second attempt succeeds', async () => {
    const r = rig([HANG, STEP_OK]);
    await expect(r.transport.send(URL_, READ, init)).resolves.toContain('0x1');
    expect(r.calls).toHaveLength(2);
    for (const call of r.calls) expect(call.timeoutMs).toBeLessThanOrEqual(init.timeoutMs);
    // The retry gets the full per-attempt limit again, not the (zero) remainder of a shared budget.
    expect(r.calls[1]?.timeoutMs).toBe(init.timeoutMs);
    expect(r.rotations).toEqual(['read-address']);
    expect(r.sleeps).toHaveLength(1);
  });

  it('(a) two hangs then a success still returns the result on the third attempt (1 + maxRetries)', async () => {
    const r = rig([HANG, HANG, STEP_OK]);
    await expect(r.transport.send(URL_, READ, init)).resolves.toContain('0x1');
    expect(r.calls).toHaveLength(3);
    expect(r.calls.map((c) => c.timeoutMs)).toEqual([TIMEOUT, TIMEOUT, TIMEOUT]);
    expect(r.rotations).toHaveLength(2);
  });

  it('(b) an endpoint that always hangs makes exactly 1 + maxRetries attempts, then throws the timeout error, bounded in total time', async () => {
    const r = rig([HANG]);
    const started = r.clock.now;
    await expect(r.transport.send(URL_, READ, init)).rejects.toMatchObject(TIMEOUT_ERROR);
    expect(r.calls).toHaveLength(3);
    for (const call of r.calls) expect(call.timeoutMs).toBeLessThanOrEqual(init.timeoutMs);
    expect(r.rotations).toHaveLength(2);
    expect(r.sleeps).toHaveLength(2);
    expect(r.clock.now - started).toBeLessThanOrEqual(totalBound(2));
  });

  it.each([0, 1, 3, 5])('(b) maxRetries=%i: attempt count and elapsed time follow the documented bound', async (maxRetries) => {
    const r = rig([HANG], { maxRetries });
    const started = r.clock.now;
    await expect(r.transport.send(URL_, READ, init)).rejects.toMatchObject(TIMEOUT_ERROR);
    expect(r.calls).toHaveLength(1 + maxRetries);
    expect(r.clock.now - started).toBeLessThanOrEqual(totalBound(maxRetries));
  });

  it('(b) a sleep that overruns cannot push the call past the overall deadline: the last attempt is clamped, then no more', async () => {
    // Each backoff takes 20 s longer than asked (stalled event loop). The overall deadline still holds.
    const r = rig([HANG], {}, 20_000);
    const started = r.clock.now;
    await expect(r.transport.send(URL_, READ, init)).rejects.toMatchObject(TIMEOUT_ERROR);
    expect(r.calls.length).toBeLessThan(3);
    for (const call of r.calls) expect(call.timeoutMs).toBeLessThanOrEqual(init.timeoutMs);
    expect(r.clock.now - started).toBeLessThanOrEqual(totalBound(2) + 20_000 * 2);
    const lastCall = r.calls.at(-1) as Call;
    expect(lastCall.at + lastCall.timeoutMs).toBeLessThanOrEqual(started + totalBound(2));
  });

  it('(c) a caller abort mid-attempt rejects at once with AbortError: no retry, no backoff, no circuit rotation', async () => {
    const r = rig([{ kind: 'hangUntilAbort' }]);
    const ctl = new AbortController();
    const pending = r.transport.send(URL_, READ, { ...init, signal: ctl.signal });
    await Promise.resolve();
    ctl.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(r.calls).toHaveLength(1);
    expect(r.sleeps).toHaveLength(0);
    expect(r.rotations).toHaveLength(0);
  });

  it('(c) an abort during the backoff sleep rejects with AbortError and starts no further attempt', async () => {
    const ctl = new AbortController();
    const r = rig([HANG, STEP_OK], {
      sleep: (_ms, signal) => {
        ctl.abort();
        return signal?.aborted === true ? Promise.reject(new DOMException('request aborted', 'AbortError')) : Promise.resolve();
      },
    });
    await expect(r.transport.send(URL_, READ, { ...init, signal: ctl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(r.calls).toHaveLength(1);
  });

  it('(c) an already-aborted signal makes no attempt at all', async () => {
    const r = rig([STEP_OK]);
    const ctl = new AbortController();
    ctl.abort();
    await expect(r.transport.send(URL_, READ, { ...init, signal: ctl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(r.calls).toHaveLength(0);
  });

  it('(d) a non-idempotent body gets exactly one attempt with its own full limit, even when it times out', async () => {
    const r = rig([HANG, STEP_OK]);
    await expect(r.transport.send(URL_, SEND, init)).rejects.toMatchObject(TIMEOUT_ERROR);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.timeoutMs).toBe(init.timeoutMs);
    expect(r.sleeps).toHaveLength(0);
    expect(r.rotations).toHaveLength(0);
  });

  it('(d) an unparseable or empty body is also a single attempt', async () => {
    for (const body of ['{not json', '']) {
      const r = rig([HANG, STEP_OK]);
      await expect(r.transport.send(URL_, body, init)).rejects.toMatchObject(TIMEOUT_ERROR);
      expect(r.calls).toHaveLength(1);
    }
  });

  it('(e) a permanent SOCKS reply (0x02 ruleset denial) is not retried', async () => {
    const r = rig([{ kind: 'fail', error: new NetTransportError('SOCKS_REPLY', 'connection not allowed by ruleset', 0x02) }, STEP_OK]);
    await expect(r.transport.send(URL_, READ, init)).rejects.toMatchObject({ code: 'SOCKS_REPLY', socksReply: 0x02 });
    expect(r.calls).toHaveLength(1);
    expect(r.sleeps).toHaveLength(0);
  });

  it('(e) a permanent SOCKS reply after a timed-out first attempt stops the retries there', async () => {
    const r = rig([HANG, { kind: 'fail', error: new NetTransportError('SOCKS_REPLY', 'connection not allowed by ruleset', 0x02) }, STEP_OK]);
    await expect(r.transport.send(URL_, READ, init)).rejects.toMatchObject({ socksReply: 0x02 });
    expect(r.calls).toHaveLength(2);
  });

  it.each([
    ['redirect (URL_REJECTED)', new NetTransportError('URL_REJECTED', 'redirect refused')],
    ['4xx', new RpcHttpError(401)],
    ['config error', new NetTransportError('INVALID_CONFIG', 'bad')],
    ['response too large', new ChainAdapterError('RESPONSE_TOO_LARGE', 'too big')],
  ])('(e) %s is not retried', async (_name, error) => {
    const r = rig([{ kind: 'fail', error }, STEP_OK]);
    await expect(r.transport.send(URL_, READ, init)).rejects.toBe(error);
    expect(r.calls).toHaveLength(1);
  });

  it('a transient 429/503 then success is still retried with the full per-attempt limit', async () => {
    const r = rig([{ kind: 'fail', error: new RpcHttpError(503) }, { kind: 'fail', error: new RpcHttpError(429) }, STEP_OK]);
    await expect(r.transport.send(URL_, READ, init)).resolves.toContain('0x1');
    expect(r.calls.map((c) => c.timeoutMs)).toEqual([TIMEOUT, TIMEOUT, TIMEOUT]);
  });

  it('a non-positive request timeout fails as a timeout without touching the network', async () => {
    const r = rig([STEP_OK]);
    await expect(r.transport.send(URL_, READ, { timeoutMs: 0, maxBytes: MAX_BYTES })).rejects.toMatchObject(TIMEOUT_ERROR);
    expect(r.calls).toHaveLength(0);
  });

  it.each([
    { timeoutMs: NaN, maxBytes: MAX_BYTES },
    { timeoutMs: Infinity, maxBytes: MAX_BYTES },
    { timeoutMs: 1.5, maxBytes: MAX_BYTES },
    { timeoutMs: 2_147_483_648, maxBytes: MAX_BYTES },
    { timeoutMs: TIMEOUT, maxBytes: 0 },
    { timeoutMs: TIMEOUT, maxBytes: -1 },
    { timeoutMs: TIMEOUT, maxBytes: NaN },
    { timeoutMs: TIMEOUT, maxBytes: 1.5 },
  ])('rejects invalid transport limits %j with INVALID_CONFIG without touching the network', async (limits) => {
    const r = rig([STEP_OK]);
    await expect(r.transport.send(URL_, READ, limits)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    expect(r.calls).toHaveLength(0);
  });

  it('forwards maxBytes and the caller signal to every attempt', async () => {
    const seen: Array<{ maxBytes: number; signal: AbortSignal | undefined }> = [];
    const ctl = new AbortController();
    const factory = {
      config: parseTorConfig({ enabled: true, strict: true, proxyUrl: 'socks5h://127.0.0.1:9050' }),
      isBlocked: () => false,
      selfTest: () => Promise.reject(new Error('unused')),
      rotateCircuit: () => undefined,
      rpcTransport: (): RpcTransport => ({
        send(_u, _b, i) {
          seen.push({ maxBytes: i.maxBytes, signal: i.signal });
          return seen.length === 1 ? Promise.reject(timeoutError()) : Promise.resolve('ok');
        },
      }),
      fetch: () => {
        throw new Error('unused');
      },
    } satisfies TorTransportFactory;
    const t = createResilientTorTransport(factory, 'read-address', { maxRetries: 1, sleep: () => Promise.resolve() });
    await expect(t.send(URL_, READ, { ...init, signal: ctl.signal })).resolves.toBe('ok');
    expect(seen).toEqual([
      { maxBytes: MAX_BYTES, signal: ctl.signal },
      { maxBytes: MAX_BYTES, signal: ctl.signal },
    ]);
  });
});
