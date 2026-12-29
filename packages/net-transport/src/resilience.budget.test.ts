import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChainAdapterError, RpcHttpError } from '@ghostpay/chain-adapters';
import { NetTransportError } from './errors.js';
import { createResilientTorFetch } from './resilience.js';
import { DEFAULT_TOR_CONFIG, type TorConfig } from './torConfig.js';
import type { TorFetchDefaults, TorTransportFactory } from './torFactory.js';

const TEST_URL = 'https://rpc.example.invalid/health';

function makeFactory(
  handler: (
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    attemptBudgetMs: number | undefined,
  ) => Promise<Response>,
  requestTimeoutMs = 500,
) {
  const timeouts: Array<number | undefined> = [];
  const attemptBudgets: Array<number | undefined> = [];
  let rotations = 0;
  let innerCalls = 0;
  const config: TorConfig = { ...DEFAULT_TOR_CONFIG, enabled: true, strict: true, requestTimeoutMs };
  const factory: TorTransportFactory = {
    config,
    isBlocked: () => false,
    selfTest: () => Promise.resolve({ ok: true, checks: [] }),
    rotateCircuit: () => {
      rotations++;
    },
    rpcTransport: () => {
      throw new Error('unexpected rpcTransport call');
    },
    fetch: (_purpose, defaults?: TorFetchDefaults): typeof fetch => {
      const budget = defaults?.timeoutMs;
      timeouts.push(budget);
      return (input, init) => {
        innerCalls++;
        attemptBudgets.push(budget);
        return handler(input, init, budget);
      };
    },
  };
  return {
    factory,
    timeouts,
    attemptBudgets,
    get rotations() {
      return rotations;
    },
    get innerCalls() {
      return innerCalls;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createResilientTorFetch total deadline budget', () => {
  it('validates timeoutMs bounds (1..2_147_483_647 integer) for both opts and factory config', () => {
    const mock = makeFactory(() => Promise.resolve(new Response('ok', { status: 200 })), 500);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() => createResilientTorFetch(mock.factory, 'health', { timeoutMs: bad })).toThrow(NetTransportError);
    }

    const badFactory = makeFactory(() => Promise.resolve(new Response('ok', { status: 200 })), 2_147_483_648);
    expect(() => createResilientTorFetch(badFactory.factory, 'health')).toThrow(NetTransportError);
    expect(mock.innerCalls).toBe(0);
    expect(badFactory.innerCalls).toBe(0);
  });

  it('enforces a single total elapsed deadline budget across retries (fake timers)', async () => {
    vi.useFakeTimers();
    const signals: Array<AbortSignal | null | undefined> = [];
    const mock = makeFactory((_input, init) => {
      signals.push(init?.signal);
      if (signals.length === 1) {
        return new Promise<Response>((resolve) => {
          setTimeout(() => resolve(new Response('busy', { status: 503 })), 300);
        });
      }
      // Second attempt ignores abort and hangs past the remaining 190ms budget.
      return new Promise<Response>(() => undefined);
    }, 500);

    const torFetch = createResilientTorFetch(mock.factory, 'health', {
      maxRetries: 2,
      baseDelayMs: 10,
      maxDelayMs: 10,
      jitter: () => 1,
    });

    const pending = torFetch(TEST_URL, { method: 'GET' });
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'ChainAdapterError',
      code: 'RPC_FAILURE',
      message: 'RPC_FAILURE: transport timeout',
    });

    // Attempt 0 finishes at t=300 (503), sleeps 10ms until t=310, attempt 1 gets remaining=190ms and times out at t=500.
    await vi.advanceTimersByTimeAsync(500);
    await assertion;

    expect(mock.innerCalls).toBe(2);
    expect(mock.rotations).toBe(1);
    expect(mock.attemptBudgets).toEqual([500, 190]);
    expect(signals[0]?.aborted).toBe(false);
    expect(signals[1]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('enforces total elapsed budget on real timers even when an inner fetch ignores AbortSignal', async () => {
    const uncaught: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      uncaught.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectLate: ((err: Error) => void) | undefined;
      let calls = 0;
      const mock = makeFactory(() => {
        calls++;
        if (calls === 1) {
          return new Promise<Response>((resolve) => {
            setTimeout(() => resolve(new Response('busy', { status: 503 })), 250);
          });
        }
        return new Promise<Response>((_resolve, reject) => {
          rejectLate = reject;
        });
      }, 500);

      const torFetch = createResilientTorFetch(mock.factory, 'health', {
        maxRetries: 2,
        baseDelayMs: 10,
        maxDelayMs: 10,
        jitter: () => 1,
      });

      const started = Date.now();
      await expect(torFetch(TEST_URL, { method: 'GET' })).rejects.toMatchObject({
        name: 'ChainAdapterError',
        code: 'RPC_FAILURE',
        message: 'RPC_FAILURE: transport timeout',
      });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(650);
      expect(mock.innerCalls).toBe(2);
      expect(mock.rotations).toBe(1);

      rejectLate?.(new Error('late rejection after timeout'));
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(uncaught).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('skips retry when backoff delay equals or exceeds remaining budget (HTTP status and retryable error)', async () => {
    let clock = 1_000;
    let sleepCalls = 0;

    // 1) Retryable HTTP 503: delay (100) === remaining (100) -> returns 503 without sleeping or retrying.
    const statusMock = makeFactory(() => {
      clock += 400;
      return Promise.resolve(new Response('busy', { status: 503 }));
    }, 500);
    const statusFetch = createResilientTorFetch(statusMock.factory, 'health', {
      maxRetries: 2,
      baseDelayMs: 100,
      maxDelayMs: 100,
      jitter: () => 1,
      now: () => clock,
      sleep: () => {
        sleepCalls++;
        return Promise.resolve();
      },
    });
    const res = await statusFetch(TEST_URL, { method: 'GET' });
    expect(res.status).toBe(503);
    expect(statusMock.innerCalls).toBe(1);
    expect(statusMock.rotations).toBe(0);
    expect(sleepCalls).toBe(0);

    // 2) Retryable NetTransportError: delay (100) > remaining (80) -> rethrows original error cleanly.
    clock = 2_000;
    const errMock = makeFactory(() => {
      clock += 420;
      return Promise.reject(new NetTransportError('PROXY_CONNECT', 'proxy down'));
    }, 500);
    const errFetch = createResilientTorFetch(errMock.factory, 'health', {
      maxRetries: 2,
      baseDelayMs: 100,
      maxDelayMs: 100,
      jitter: () => 1,
      now: () => clock,
      sleep: () => {
        sleepCalls++;
        return Promise.resolve();
      },
    });
    await expect(errFetch(TEST_URL, { method: 'GET' })).rejects.toMatchObject({
      name: 'NetTransportError',
      code: 'PROXY_CONNECT',
    });
    expect(errMock.innerCalls).toBe(1);
    expect(errMock.rotations).toBe(0);
    expect(sleepCalls).toBe(0);
  });

  it('handles deadline exhaustion before attempt 0, after sleep overshoot, backward clock jumps, and fractional clocks', async () => {
    // 1) Clock already past deadline before attempt 0 -> timeout error with zero attempts.
    let calls = 0;
    const preExpired = makeFactory(() => Promise.resolve(new Response('ok', { status: 200 })), 100);
    const preExpiredFetch = createResilientTorFetch(preExpired.factory, 'health', {
      now: () => {
        calls++;
        return calls === 1 ? 0 : 100;
      },
    });
    await expect(preExpiredFetch(TEST_URL, { method: 'GET' })).rejects.toMatchObject({
      name: 'ChainAdapterError',
      code: 'RPC_FAILURE',
      message: 'RPC_FAILURE: transport timeout',
    });
    expect(preExpired.innerCalls).toBe(0);

    // 2) Sleep overshoots deadline after a 503 Response -> returns that 503 Response without another attempt.
    let clock = 0;
    const statusOvershoot = makeFactory(() => Promise.resolve(new Response('busy', { status: 503 })), 100);
    const statusOvershootFetch = createResilientTorFetch(statusOvershoot.factory, 'health', {
      maxRetries: 2,
      baseDelayMs: 10,
      maxDelayMs: 10,
      jitter: () => 1,
      now: () => clock,
      sleep: () => {
        clock += 150;
        return Promise.resolve();
      },
    });
    expect((await statusOvershootFetch(TEST_URL, { method: 'GET' })).status).toBe(503);
    expect(statusOvershoot.innerCalls).toBe(1);

    // 3) Sleep overshoots deadline after PROXY_CONNECT -> rethrows PROXY_CONNECT without another attempt.
    clock = 0;
    const errOvershoot = makeFactory(() => Promise.reject(new NetTransportError('PROXY_CONNECT', 'proxy down')), 100);
    const errOvershootFetch = createResilientTorFetch(errOvershoot.factory, 'health', {
      maxRetries: 2,
      baseDelayMs: 10,
      maxDelayMs: 10,
      jitter: () => 1,
      now: () => clock,
      sleep: () => {
        clock += 150;
        return Promise.resolve();
      },
    });
    await expect(errOvershootFetch(TEST_URL, { method: 'GET' })).rejects.toMatchObject({
      name: 'NetTransportError',
      code: 'PROXY_CONNECT',
    });
    expect(errOvershoot.innerCalls).toBe(1);

    // 4) Backward clock jump does not inflate remaining budget above timeoutMs; fractional remaining < 1 stops cleanly.
    clock = 500;
    let backwardCalls = 0;
    const backward = makeFactory(() => {
      backwardCalls++;
      if (backwardCalls === 1) {
        clock = 100; // jumped backward
        return Promise.reject(new NetTransportError('PROXY_CONNECT', 'proxy down'));
      }
      return Promise.resolve(new Response('ok', { status: 200 }));
    }, 300);
    const backwardFetch = createResilientTorFetch(backward.factory, 'health', {
      maxRetries: 2,
      baseDelayMs: 10,
      maxDelayMs: 10,
      jitter: () => 1,
      now: () => clock,
      sleep: () => Promise.resolve(),
    });
    expect((await backwardFetch(TEST_URL, { method: 'GET' })).status).toBe(200);
    expect(backward.attemptBudgets).toEqual([300, 300]);

    let fracCalls = 0;
    const fractional = makeFactory(() => Promise.resolve(new Response('ok', { status: 200 })), 100);
    const fractionalFetch = createResilientTorFetch(fractional.factory, 'health', {
      now: () => {
        fracCalls++;
        return fracCalls === 1 ? 0 : 99.4; // remaining 0.6ms -> floors to 0
      },
    });
    await expect(fractionalFetch(TEST_URL, { method: 'GET' })).rejects.toBeInstanceOf(ChainAdapterError);
    expect(fractional.innerCalls).toBe(0);
  });

  it('aborts immediately on caller signal (including Request.signal and already-aborted) without dangling timers or listeners', async () => {
    vi.useFakeTimers();

    // 1) Already-aborted signal makes zero attempts.
    const preAborted = new AbortController();
    preAborted.abort();
    const zeroMock = makeFactory(() => Promise.resolve(new Response('ok', { status: 200 })), 500);
    const zeroFetch = createResilientTorFetch(zeroMock.factory, 'health', { maxRetries: 2, baseDelayMs: 10 });
    await expect(zeroFetch(TEST_URL, { method: 'GET', signal: preAborted.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(zeroMock.innerCalls).toBe(0);
    expect(zeroMock.rotations).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // 2) Abort during in-flight hanging inner fetch rejects immediately, aborts attempt signal, clears timer and listener.
    const ctl = new AbortController();
    const addSpy = vi.spyOn(ctl.signal, 'addEventListener');
    const remSpy = vi.spyOn(ctl.signal, 'removeEventListener');
    let observedSignal: AbortSignal | null | undefined;
    const hangMock = makeFactory((_input, init) => {
      observedSignal = init?.signal;
      return new Promise<Response>(() => undefined);
    }, 30_000);
    const hangFetch = createResilientTorFetch(hangMock.factory, 'health', { maxRetries: 2, baseDelayMs: 10 });

    const pending = hangFetch(TEST_URL, { method: 'GET', signal: ctl.signal });
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    ctl.abort();
    await assertion;

    expect(observedSignal?.aborted).toBe(true);
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(remSpy).toHaveBeenCalledTimes(1);
    expect(hangMock.innerCalls).toBe(1);
    expect(hangMock.rotations).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // 3) Abort via Request.signal when init is omitted.
    const reqCtl = new AbortController();
    const reqAdd = vi.spyOn(reqCtl.signal, 'addEventListener');
    const reqRem = vi.spyOn(reqCtl.signal, 'removeEventListener');
    const reqFetch = createResilientTorFetch(hangMock.factory, 'health', { maxRetries: 2, baseDelayMs: 10 });
    const reqPending = reqFetch(new Request(TEST_URL, { method: 'GET', signal: reqCtl.signal }));
    const reqAssertion = expect(reqPending).rejects.toMatchObject({ name: 'AbortError' });
    reqCtl.abort();
    await reqAssertion;
    expect(reqAdd).toHaveBeenCalledTimes(1);
    expect(reqRem).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // 4) Retryable error racing with caller abort maps to AbortError and never retries.
    const raceCtl = new AbortController();
    const raceMock = makeFactory(() => {
      raceCtl.abort();
      return Promise.reject(new NetTransportError('PROXY_CONNECT', 'interrupted'));
    }, 500);
    const raceFetch = createResilientTorFetch(raceMock.factory, 'health', { maxRetries: 2, baseDelayMs: 10 });
    await expect(raceFetch(TEST_URL, { method: 'GET', signal: raceCtl.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(raceMock.innerCalls).toBe(1);
    expect(raceMock.rotations).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // 5) Abort during retry sleep after 503 rejects immediately with AbortError.
    const sleepCtl = new AbortController();
    const sleepMock = makeFactory(() => Promise.resolve(new Response('busy', { status: 503 })), 500);
    const sleepFetch = createResilientTorFetch(sleepMock.factory, 'health', {
      maxRetries: 2,
      baseDelayMs: 100,
      maxDelayMs: 100,
      jitter: () => 1,
    });
    const sleepPending = sleepFetch(TEST_URL, { method: 'GET', signal: sleepCtl.signal });
    const sleepAssertion = expect(sleepPending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(20);
    sleepCtl.abort();
    await sleepAssertion;
    expect(sleepMock.innerCalls).toBe(1);
    expect(sleepMock.rotations).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('succeeds on retry within budget with decreasing attempt budgets, cleans up timers/listeners, and preserves non-retryable behavior', async () => {
    vi.useFakeTimers();
    let clock = 10_000;
    const ctl = new AbortController();
    const addSpy = vi.spyOn(ctl.signal, 'addEventListener');
    const remSpy = vi.spyOn(ctl.signal, 'removeEventListener');
    let calls = 0;

    const mock = makeFactory((_input, _init, budget) => {
      calls++;
      if (calls === 1) {
        expect(budget).toBe(500);
        clock += 200;
        return Promise.reject(new NetTransportError('SOCKS_REPLY', 'circuit dropped'));
      }
      expect(budget).toBe(250);
      return Promise.resolve(new Response('{"jsonrpc":"2.0","id":1,"result":"0x1"}', { status: 200 }));
    }, 500);

    const torFetch = createResilientTorFetch(mock.factory, 'scan-bulk', {
      maxRetries: 2,
      baseDelayMs: 50,
      maxDelayMs: 50,
      jitter: () => 1,
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
    });

    const okRes = await torFetch(TEST_URL, {
      method: 'POST',
      body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
      signal: ctl.signal,
    });
    expect(okRes.status).toBe(200);
    expect(mock.innerCalls).toBe(2);
    expect(mock.rotations).toBe(1);
    expect(mock.attemptBudgets).toEqual([500, 250]);
    expect(addSpy).toHaveBeenCalledTimes(2);
    expect(remSpy).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);

    // Synchronous throw and non-retryable RpcHttpError(400) clean up timer/listener and execute strictly once.
    const syncCtl = new AbortController();
    const syncAdd = vi.spyOn(syncCtl.signal, 'addEventListener');
    const syncRem = vi.spyOn(syncCtl.signal, 'removeEventListener');
    const syncMock = makeFactory(() => {
      throw new RpcHttpError(400);
    }, 500);
    const syncFetch = createResilientTorFetch(syncMock.factory, 'health', { maxRetries: 2, baseDelayMs: 10 });
    await expect(syncFetch(TEST_URL, { method: 'GET', signal: syncCtl.signal })).rejects.toBeInstanceOf(RpcHttpError);
    expect(syncMock.innerCalls).toBe(1);
    expect(syncMock.rotations).toBe(0);
    expect(syncAdd).toHaveBeenCalledTimes(1);
    expect(syncRem).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // Synchronous abort during fetchImpl with a hanging promise rejects immediately without waiting for timeout.
    const syncAbortCtl = new AbortController();
    const syncAbortAdd = vi.spyOn(syncAbortCtl.signal, 'addEventListener');
    const syncAbortRem = vi.spyOn(syncAbortCtl.signal, 'removeEventListener');
    const syncAbortMock = makeFactory(() => {
      syncAbortCtl.abort();
      return new Promise<Response>(() => undefined);
    }, 30_000);
    const syncAbortFetch = createResilientTorFetch(syncAbortMock.factory, 'health', { maxRetries: 2, baseDelayMs: 10 });
    await expect(syncAbortFetch(TEST_URL, { method: 'GET', signal: syncAbortCtl.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(syncAbortMock.innerCalls).toBe(1);
    expect(syncAbortAdd).toHaveBeenCalledTimes(1);
    expect(syncAbortRem).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
