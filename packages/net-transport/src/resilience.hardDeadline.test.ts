import { describe, expect, it } from 'vitest';
import { ChainAdapterError, RpcHttpError, type RpcTransport } from '@ghostpay/chain-adapters';
import type { Purpose } from './credentials.js';
import { createResilientTorFetch, createResilientTorTransport, type TorResilienceOptions } from './resilience.js';
import { parseTorConfig } from './torConfig.js';
import type { TorTransportFactory } from './torFactory.js';

/**
 * HD-1: an optional hard wall-clock cap (`deadlineAtMs`, same clock as the `now` option) on one `send`.
 * Per-attempt time limits alone let a retry that starts late finish long after the caller's session budget
 * (a request started at 200 s of a 270 s budget ended at 380 s). Everything runs on a fake clock and a stub
 * inner transport: no real timers, no sockets.
 */

const READ = '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}';
const SEND = '{"jsonrpc":"2.0","id":1,"method":"eth_sendRawTransaction","params":["0x01"]}';
const URL_ = 'https://rpc.example.org/';
const ATTEMPT_MS = 45_000;
const SESSION_MS = 270_000;
const MAX_BYTES = 4096;
const BASE = 500;
const MAX_DELAY = 5_000;
const T0 = 1_000_000;

type Step =
  | { readonly kind: 'ok' }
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

const OK: Step = { kind: 'ok' };
const HANG: Step = { kind: 'hang' };

function timeoutError(): ChainAdapterError {
  return new ChainAdapterError('RPC_FAILURE', 'transport timeout');
}

function factoryFor(inner: RpcTransport, rotations: Purpose[] = []): TorTransportFactory {
  return {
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
}

/**
 * Stub inner transport driven by a script (the last step repeats). `hang` models the real transport: the
 * attempt takes exactly its own `timeoutMs` on the fake clock, then rejects with the `transport timeout`
 * error. A backoff sleep advances the same clock by what was asked plus `sleepOverrunMs`.
 */
function rig(script: readonly Step[], opts: TorResilienceOptions = {}, startAt = T0, sleepOverrunMs = 0): Rig {
  const clock = { now: startAt };
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const rotations: Purpose[] = [];
  const inner: RpcTransport = {
    send(_url, _body, init) {
      const step = script[Math.min(calls.length, script.length - 1)] as Step;
      calls.push({ timeoutMs: init.timeoutMs, at: clock.now });
      switch (step.kind) {
        case 'ok':
          return Promise.resolve('{"jsonrpc":"2.0","id":1,"result":"0x1"}');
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
  const transport = createResilientTorTransport(factoryFor(inner, rotations), 'read-address', {
    maxRetries: 3,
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

const init = { timeoutMs: ATTEMPT_MS, maxBytes: MAX_BYTES };
const TIMEOUT_ERROR = { code: 'RPC_FAILURE', message: expect.stringContaining('transport timeout') as unknown };

describe('createResilientTorTransport hard deadline (HD-1)', () => {
  it('the peer-review case: a request started at 200 s of a 270 s deadline with 45 s attempts ends at or before 270 s', async () => {
    const sessionStart = T0;
    const deadlineAtMs = sessionStart + SESSION_MS;
    const r = rig([HANG], { deadlineAtMs }, sessionStart + 200_000);
    await expect(r.transport.send(URL_, READ, init)).rejects.toMatchObject(TIMEOUT_ERROR);
    expect(r.clock.now).toBeLessThanOrEqual(deadlineAtMs);
    expect(r.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of r.calls) {
      expect(call.at).toBeLessThan(deadlineAtMs);
      expect(call.timeoutMs).toBeGreaterThan(0);
      expect(call.timeoutMs).toBeLessThanOrEqual(ATTEMPT_MS);
      expect(call.at + call.timeoutMs).toBeLessThanOrEqual(deadlineAtMs);
    }
  });

  it('the first attempt is clamped to what is left of the deadline', async () => {
    const r = rig([HANG], { deadlineAtMs: T0 + 12_345 });
    await expect(r.transport.send(URL_, READ, init)).rejects.toMatchObject(TIMEOUT_ERROR);
    expect(r.calls[0]).toEqual({ at: T0, timeoutMs: 12_345 });
    expect(r.calls).toHaveLength(1);
    expect(r.clock.now).toBeLessThanOrEqual(T0 + 12_345);
  });

  it('a retry is clamped to the time left and no attempt starts once nothing is left', async () => {
    // 45 s attempt, 0.5 s backoff (jitter 1, base 500), then 24.5 s for the second attempt: it ends exactly at the deadline.
    const deadlineAtMs = T0 + 70_000;
    const r = rig([HANG], { deadlineAtMs });
    await expect(r.transport.send(URL_, READ, init)).rejects.toMatchObject(TIMEOUT_ERROR);
    expect(r.calls.map((c) => c.timeoutMs)).toEqual([45_000, 24_500]);
    expect(r.clock.now).toBe(deadlineAtMs);
  });

  it('an overrunning sleep (stalled event loop) cannot start an attempt after the deadline', async () => {
    const deadlineAtMs = T0 + ATTEMPT_MS + 5_000;
    const r = rig([HANG], { deadlineAtMs }, T0, 20_000);
    await expect(r.transport.send(URL_, READ, init)).rejects.toMatchObject(TIMEOUT_ERROR);
    expect(r.calls).toHaveLength(1);
    expect(r.clock.now - T0).toBeLessThanOrEqual(ATTEMPT_MS + 20_000 + BASE);
  });

  it('a deadline already passed at entry makes no attempt and fails as a transport timeout', async () => {
    for (const deadlineAtMs of [T0, T0 - 1, T0 - 1_000_000]) {
      const r = rig([OK], { deadlineAtMs });
      await expect(r.transport.send(URL_, READ, init)).rejects.toMatchObject(TIMEOUT_ERROR);
      expect(r.calls).toHaveLength(0);
      expect(r.sleeps).toHaveLength(0);
      expect(r.rotations).toHaveLength(0);
    }
  });

  it('a backoff that would run past the deadline is not slept: the last error is thrown, no further attempt, no rotation', async () => {
    const error = new RpcHttpError(503);
    // Backoff after attempt 0 is 500 ms; only 400 ms are left after the instant failure.
    const r = rig([{ kind: 'fail', error }, OK], { deadlineAtMs: T0 + 400 });
    await expect(r.transport.send(URL_, READ, init)).rejects.toBe(error);
    expect(r.calls).toHaveLength(1);
    expect(r.sleeps).toHaveLength(0);
    expect(r.rotations).toHaveLength(0);
  });

  it('a backoff that ends exactly at the deadline is not slept either (nothing would be left to attempt)', async () => {
    const error = new RpcHttpError(503);
    const r = rig([{ kind: 'fail', error }, OK], { deadlineAtMs: T0 + BASE });
    await expect(r.transport.send(URL_, READ, init)).rejects.toBe(error);
    expect(r.calls).toHaveLength(1);
    expect(r.sleeps).toHaveLength(0);
  });

  it('a backoff that fits inside the deadline is still slept and the retry succeeds', async () => {
    const r = rig([{ kind: 'fail', error: new RpcHttpError(503) }, OK], { deadlineAtMs: T0 + 10_000 });
    await expect(r.transport.send(URL_, READ, init)).resolves.toContain('0x1');
    expect(r.calls).toHaveLength(2);
    expect(r.sleeps).toEqual([BASE]);
    expect(r.calls[1]?.timeoutMs).toBe(10_000 - BASE);
  });

  it('after a timed-out attempt with no time left the last error (not a fresh one) is thrown', async () => {
    const r = rig([HANG], { deadlineAtMs: T0 + ATTEMPT_MS });
    const err = await r.transport.send(URL_, READ, init).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChainAdapterError);
    expect(err).toMatchObject(TIMEOUT_ERROR);
    expect(r.calls).toHaveLength(1);
    expect(r.sleeps).toHaveLength(0);
  });

  it('a non-idempotent body is one attempt, still clamped to the deadline', async () => {
    const r = rig([HANG, OK], { deadlineAtMs: T0 + 7_000 });
    await expect(r.transport.send(URL_, SEND, init)).rejects.toMatchObject(TIMEOUT_ERROR);
    expect(r.calls).toEqual([{ at: T0, timeoutMs: 7_000 }]);
    expect(r.sleeps).toHaveLength(0);
  });

  it('a permanent failure is thrown at once, deadline or not', async () => {
    const error = new RpcHttpError(401);
    const r = rig([{ kind: 'fail', error }, OK], { deadlineAtMs: T0 + SESSION_MS });
    await expect(r.transport.send(URL_, READ, init)).rejects.toBe(error);
    expect(r.calls).toHaveLength(1);
  });

  describe('abort behaviour is unchanged with a deadline', () => {
    it('a caller abort mid-attempt rejects at once with AbortError: no retry, no backoff, no rotation', async () => {
      const r = rig([{ kind: 'hangUntilAbort' }], { deadlineAtMs: T0 + SESSION_MS });
      const ctl = new AbortController();
      const pending = r.transport.send(URL_, READ, { ...init, signal: ctl.signal });
      await Promise.resolve();
      ctl.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(r.calls).toHaveLength(1);
      expect(r.sleeps).toHaveLength(0);
      expect(r.rotations).toHaveLength(0);
    });

    it('an already-aborted signal makes no attempt, even when the deadline has passed too', async () => {
      const r = rig([OK], { deadlineAtMs: T0 - 1 });
      const ctl = new AbortController();
      ctl.abort();
      await expect(r.transport.send(URL_, READ, { ...init, signal: ctl.signal })).rejects.toMatchObject({ name: 'AbortError' });
      expect(r.calls).toHaveLength(0);
    });

    it('forwards the caller signal and maxBytes to every clamped attempt', async () => {
      const seen: Array<{ maxBytes: number; signal: AbortSignal | undefined; timeoutMs: number }> = [];
      const ctl = new AbortController();
      const inner: RpcTransport = {
        send(_u, _b, i) {
          seen.push({ maxBytes: i.maxBytes, signal: i.signal, timeoutMs: i.timeoutMs });
          return seen.length === 1 ? Promise.reject(timeoutError()) : Promise.resolve('ok');
        },
      };
      const t = createResilientTorTransport(factoryFor(inner), 'read-address', {
        maxRetries: 1,
        sleep: () => Promise.resolve(),
        now: () => T0,
        deadlineAtMs: T0 + 9_000,
      });
      await expect(t.send(URL_, READ, { ...init, signal: ctl.signal })).resolves.toBe('ok');
      expect(seen).toEqual([
        { maxBytes: MAX_BYTES, signal: ctl.signal, timeoutMs: 9_000 },
        { maxBytes: MAX_BYTES, signal: ctl.signal, timeoutMs: 9_000 },
      ]);
    });
  });

  describe('no deadline keeps the per-attempt behaviour of every existing caller', () => {
    it.each([
      ['undefined', undefined],
      ['Infinity', Number.POSITIVE_INFINITY],
    ])('deadlineAtMs %s: every attempt keeps its full limit and the call is bounded only by attempts and backoff', async (_name, deadlineAtMs) => {
      const r = rig([HANG], deadlineAtMs === undefined ? {} : { deadlineAtMs });
      await expect(r.transport.send(URL_, READ, init)).rejects.toMatchObject(TIMEOUT_ERROR);
      expect(r.calls.map((c) => c.timeoutMs)).toEqual([ATTEMPT_MS, ATTEMPT_MS, ATTEMPT_MS, ATTEMPT_MS]);
      expect(r.sleeps).toHaveLength(3);
      // 4 attempts of 45 s plus the backoffs (500, 1000, 2000 at jitter 1): well past a 270 s-style cap is possible.
      expect(r.clock.now - T0).toBe(4 * ATTEMPT_MS + 500 + 1_000 + 2_000);
    });

    it('a request started late runs on past the would-be deadline when none is set (documents the unchanged default)', async () => {
      const r = rig([HANG], {}, T0 + 200_000);
      await expect(r.transport.send(URL_, READ, init)).rejects.toMatchObject(TIMEOUT_ERROR);
      expect(r.clock.now).toBeGreaterThan(T0 + SESSION_MS);
    });
  });

  it('rejects a NaN deadline as a configuration error', () => {
    const inner: RpcTransport = { send: () => Promise.resolve('ok') };
    expect(() => createResilientTorTransport(factoryFor(inner), 'read-address', { deadlineAtMs: Number.NaN })).toThrow(/deadlineAtMs/);
  });

  it('createResilientTorFetch refuses the option instead of silently ignoring a deadline it cannot enforce', () => {
    const inner: RpcTransport = { send: () => Promise.resolve('ok') };
    const factory = { ...factoryFor(inner), fetch: () => fetch };
    expect(() => createResilientTorFetch(factory, 'read-address', { deadlineAtMs: T0 })).toThrow(/deadlineAtMs/);
  });
});
