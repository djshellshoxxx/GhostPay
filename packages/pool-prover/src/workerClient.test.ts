import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProverError, type Groth16Proof, type ProveRequest, type ProveResult, type WorkerRequest } from './prover.js';
import { createProverWorker, DEFAULT_PROVER_TIMEOUT_MS, proveInWorker, type ProverWorker } from './workerClient.js';

const SECRET = 'synthetic-witness-do-not-include-in-errors';
const signals = (count = 9): string[] => Array.from({ length: count }, (_, i) => String(i));
const proof = (): Groth16Proof => ({
  pi_a: ['1', '2', '1'],
  pi_b: [['3', '4'], ['5', '6'], ['1', '0']],
  pi_c: ['7', '8', '1'],
  protocol: 'groth16',
  curve: 'bn128',
});
const result = (count = 9): ProveResult => ({ proof: proof(), publicSignals: signals(count) });
const request = (over: Partial<ProveRequest> = {}): ProveRequest => ({
  kind: 'withdraw',
  chainId: 31337,
  inputs: { noteSecret: SECRET },
  artifacts: {
    wasmUrl: 'https://example.invalid/withdraw.wasm',
    zkeyUrl: 'https://example.invalid/withdraw.zkey',
    sha256: { wasm: 'a'.repeat(64), zkey: 'b'.repeat(64) },
    label: 'INSECURE-LOCAL',
  },
  ...over,
});

class FakeWorker implements ProverWorker {
  public onmessage: ProverWorker['onmessage'] = null;
  public onerror: ProverWorker['onerror'] = null;
  public onmessageerror: ProverWorker['onmessageerror'] = null;
  public postMessage = vi.fn<(message: WorkerRequest) => void>();
  public terminate = vi.fn<() => void>();

  public sent(): WorkerRequest {
    const message = this.postMessage.mock.calls[0]?.[0];
    if (message === undefined) throw new Error('test expected one worker request');
    return message;
  }

  public reply(data: unknown): void {
    this.onmessage?.({ data });
  }

  public succeed(value: unknown = result()): void {
    this.reply({ id: this.sent().id, ok: true, result: value });
  }
}

function expectDisposed(worker: FakeWorker): void {
  expect(worker.terminate).toHaveBeenCalledTimes(1);
  expect(worker.onmessage).toBeNull();
  expect(worker.onerror).toBeNull();
  expect(worker.onmessageerror).toBeNull();
}

async function errorOf(pending: Promise<unknown>): Promise<ProverError> {
  try {
    await pending;
  } catch (error) {
    expect(error).toBeInstanceOf(ProverError);
    if (error instanceof ProverError) return error;
    throw error;
  }
  throw new Error('test expected a prover rejection');
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('proveInWorker request boundary', () => {
  it.each([null, undefined, 'request'])('rejects malformed request %s before constructing a worker', async (req) => {
    const factory = vi.fn(() => new FakeWorker());
    expect((await errorOf(proveInWorker(req as unknown as ProveRequest, { workerFactory: factory }))).code).toBe('BAD_REQUEST');
    expect(factory).not.toHaveBeenCalled();
  });

  it.each([1, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 31337.5])('rejects chain %s before constructing a worker', async (chainId) => {
    const factory = vi.fn(() => new FakeWorker());
    expect((await errorOf(proveInWorker(request({ chainId }), { workerFactory: factory }))).code).toBe('WRONG_CHAIN');
    expect(factory).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects an unsupported circuit before constructing a worker', async () => {
    const factory = vi.fn(() => new FakeWorker());
    expect((await errorOf(proveInWorker(request({ kind: 'unknown' as never }), { workerFactory: factory }))).code).toBe('BAD_REQUEST');
    expect(factory).not.toHaveBeenCalled();
  });

  it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])('rejects timeout %s before constructing a worker', async (timeoutMs) => {
    const factory = vi.fn(() => new FakeWorker());
    expect((await errorOf(proveInWorker(request(), { timeoutMs, workerFactory: factory }))).code).toBe('BAD_REQUEST');
    expect(factory).not.toHaveBeenCalled();
  });

  it('does not create a worker or send secrets when already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error(SECRET));
    const factory = vi.fn(() => new FakeWorker());
    const error = await errorOf(proveInWorker(request(), { signal: controller.signal, workerFactory: factory }));
    expect(error.code).toBe('ABORTED');
    expect(error.message).not.toContain(SECRET);
    expect(factory).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports worker construction failures without forwarding the exception', async () => {
    const error = await errorOf(proveInWorker(request(), { workerFactory: () => { throw new Error(SECRET); } }));
    expect(error.code).toBe('WORKER_UNAVAILABLE');
    expect(error.message).not.toContain(SECRET);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('proveInWorker success and isolation', () => {
  it.each([
    { kind: 'withdraw' as const, chainId: 31337, count: 9 },
    { kind: 'commitment' as const, chainId: 11155111, count: 4 },
    { kind: 'withdraw' as const, chainId: 84532, count: 9 },
  ])('returns $kind proof on testnet $chainId and disposes the worker', async ({ kind, chainId, count }) => {
    const worker = new FakeWorker();
    const req = request({ kind, chainId, expectedSignals: signals(count) });
    const pending = proveInWorker(req, { workerFactory: () => worker });
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(worker.sent().req).toEqual(req);
    expect(Number.isSafeInteger(worker.sent().id)).toBe(true);
    worker.succeed(result(count));
    await expect(pending).resolves.toEqual(result(count));
    expectDisposed(worker);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns only the public result fields and copies returned arrays', async () => {
    const worker = new FakeWorker();
    const source = { proof: { ...proof(), noteSecret: SECRET }, publicSignals: signals(), witness: SECRET };
    const pending = proveInWorker(request(), { workerFactory: () => worker });
    worker.succeed(source);
    const accepted = await pending;
    expect(accepted).toEqual(result());
    expect(JSON.stringify(accepted)).not.toContain(SECRET);
    source.proof.pi_a[0] = '99';
    source.proof.pi_b[0]![0] = '99';
    source.proof.pi_c[0] = '99';
    source.publicSignals[0] = '99';
    expect(accepted).toEqual(result());
    expectDisposed(worker);
  });

  it('accepts the optional proof metadata being absent', async () => {
    const worker = new FakeWorker();
    const plainProof = { pi_a: ['0', '2', '1'], pi_b: [['3', '4'], ['5', '6'], ['1', '0']], pi_c: ['7', '8', '1'] };
    const pending = proveInWorker(request(), { workerFactory: () => worker });
    worker.succeed({ proof: plainProof, publicSignals: signals() });
    await expect(pending).resolves.toEqual({ proof: plainProof, publicSignals: signals() });
    expectDisposed(worker);
  });

  it('snapshots expected signals before the caller can mutate them', async () => {
    const worker = new FakeWorker();
    const expectedSignals = signals();
    const pending = errorOf(proveInWorker(request({ expectedSignals }), { workerFactory: () => worker }));
    expectedSignals[0] = '99';
    const changed = signals();
    changed[0] = '99';
    worker.succeed({ proof: proof(), publicSignals: changed });
    expect((await pending).code).toBe('BAD_PROOF');
    expectDisposed(worker);
  });

  it('uses separate workers so cancelling one proof does not cancel another', async () => {
    const workers = [new FakeWorker(), new FakeWorker()];
    let next = 0;
    const factory = vi.fn(() => workers[next++]!);
    const controller = new AbortController();
    const cancelled = errorOf(proveInWorker(request(), { signal: controller.signal, workerFactory: factory }));
    const successful = proveInWorker(request({ kind: 'commitment' }), { workerFactory: factory });
    controller.abort();
    expect((await cancelled).code).toBe('ABORTED');
    expectDisposed(workers[0]!);
    expect(workers[1]!.terminate).not.toHaveBeenCalled();
    workers[1]!.succeed(result(4));
    await expect(successful).resolves.toEqual(result(4));
    expectDisposed(workers[1]!);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('proveInWorker cancellation and failure cleanup', () => {
  it('terminates an in-progress proof on abort and removes its listener', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request(), { signal: controller.signal, workerFactory: () => worker }));
    const listener = add.mock.calls.find(([type]) => type === 'abort')?.[1];
    expect(listener).toBeDefined();
    controller.abort(new Error(SECRET));
    const error = await pending;
    expect(error.code).toBe('ABORTED');
    expect(error.message).not.toContain(SECRET);
    expect(remove.mock.calls.some(([type, callback]) => type === 'abort' && callback === listener)).toBe(true);
    expectDisposed(worker);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not post witness inputs if the signal aborts during worker construction', async () => {
    const worker = new FakeWorker();
    const controller = new AbortController();
    const pending = errorOf(proveInWorker(request(), {
      signal: controller.signal,
      workerFactory: () => { controller.abort(); return worker; },
    }));
    expect((await pending).code).toBe('ABORTED');
    expect(worker.postMessage).not.toHaveBeenCalled();
    expectDisposed(worker);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([1, 250, DEFAULT_PROVER_TIMEOUT_MS])('terminates at the configured %s ms deadline', async (timeoutMs) => {
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request(), { timeoutMs, workerFactory: () => worker }));
    await vi.advanceTimersByTimeAsync(timeoutMs - 1);
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).code).toBe('TIMEOUT');
    expectDisposed(worker);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the bounded default deadline when no timeout is supplied', async () => {
    expect(DEFAULT_PROVER_TIMEOUT_MS).toBe(120_000);
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request(), { workerFactory: () => worker }));
    await vi.advanceTimersByTimeAsync(DEFAULT_PROVER_TIMEOUT_MS);
    expect((await pending).code).toBe('TIMEOUT');
    expectDisposed(worker);
  });

  it('accepts the maximum platform timeout without overflowing it', async () => {
    const worker = new FakeWorker();
    const pending = proveInWorker(request(), { timeoutMs: 2_147_483_647, workerFactory: () => worker });
    await vi.advanceTimersByTimeAsync(10);
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.succeed();
    await expect(pending).resolves.toEqual(result());
    expectDisposed(worker);
  });

  it('sanitizes synchronous postMessage failures and disposes the worker', async () => {
    const worker = new FakeWorker();
    worker.postMessage.mockImplementation(() => { throw new Error(SECRET); });
    const error = await errorOf(proveInWorker(request(), { workerFactory: () => worker }));
    expect(error.code).toBe('WORKER_FAILED');
    expect(error.message).not.toContain(SECRET);
    expectDisposed(worker);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles even if a custom worker throws during termination', async () => {
    const worker = new FakeWorker();
    worker.terminate.mockImplementation(() => { throw new Error(SECRET); });
    const pending = proveInWorker(request(), { workerFactory: () => worker });
    worker.succeed();
    await expect(pending).resolves.toEqual(result());
    expectDisposed(worker);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles once when an injected port replies synchronously during postMessage', async () => {
    const worker = new FakeWorker();
    worker.postMessage.mockImplementation((message) => {
      worker.reply({ id: message.id, ok: true, result: result() });
      throw new Error(SECRET);
    });
    await expect(proveInWorker(request(), { workerFactory: () => worker })).resolves.toEqual(result());
    expectDisposed(worker);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('suppresses the worker error event and returns a sanitized crash error', async () => {
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request(), { workerFactory: () => worker }));
    const preventDefault = vi.fn<() => void>();
    const event = { preventDefault, message: SECRET, error: new Error(SECRET) };
    worker.onerror?.(event);
    const error = await pending;
    expect(error.code).toBe('WORKER_FAILED');
    expect(error.message).not.toContain(SECRET);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expectDisposed(worker);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails closed on message deserialization failure', async () => {
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request(), { workerFactory: () => worker }));
    worker.onmessageerror?.();
    expect((await pending).code).toBe('WORKER_FAILED');
    expectDisposed(worker);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores queued success after cancellation and does not dispose twice', async () => {
    const controller = new AbortController();
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request(), { signal: controller.signal, workerFactory: () => worker }));
    const queuedReply = worker.onmessage;
    const id = worker.sent().id;
    controller.abort();
    queuedReply?.({ data: { id, ok: true, result: result() } });
    await vi.advanceTimersByTimeAsync(DEFAULT_PROVER_TIMEOUT_MS);
    expect((await pending).code).toBe('ABORTED');
    expectDisposed(worker);
  });

  it('removes the abort listener after success and ignores subsequent aborts', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const worker = new FakeWorker();
    const pending = proveInWorker(request(), { signal: controller.signal, workerFactory: () => worker });
    const listener = add.mock.calls.find(([type]) => type === 'abort')?.[1];
    worker.succeed();
    await expect(pending).resolves.toEqual(result());
    controller.abort();
    await vi.advanceTimersByTimeAsync(DEFAULT_PROVER_TIMEOUT_MS);
    expect(remove.mock.calls.some(([type, callback]) => type === 'abort' && callback === listener)).toBe(true);
    expectDisposed(worker);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('proveInWorker untrusted reply boundary', () => {
  it.each([
    null, undefined, 'not a response', 3, [], {},
    { id: 'wrong', ok: true, result: result() },
    { id: -1, ok: true, result: result() },
  ].map((reply) => ({ reply })))('rejects malformed or unrelated response %#', async ({ reply }) => {
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request(), { workerFactory: () => worker }));
    worker.reply(reply);
    expect((await pending).code).toBe('BAD_PROOF');
    expectDisposed(worker);
  });

  it.each([undefined, null, 0, 'true'])('requires a boolean success discriminator (%s)', async (ok) => {
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request(), { workerFactory: () => worker }));
    worker.reply({ id: worker.sent().id, ok, result: result() });
    expect((await pending).code).toBe('BAD_PROOF');
    expectDisposed(worker);
  });

  it.each([
    null, {}, { proof: proof() }, { publicSignals: signals() },
    { proof: null, publicSignals: signals() },
    { proof: { ...proof(), pi_a: ['1', '2'] }, publicSignals: signals() },
    { proof: { ...proof(), pi_c: ['1', '2', '1', '1'] }, publicSignals: signals() },
    { proof: { ...proof(), pi_b: [['1', '2'], ['3', '4']] }, publicSignals: signals() },
    { proof: { ...proof(), pi_b: [['1', '2'], ['3'], ['1', '0']] }, publicSignals: signals() },
    { proof: { ...proof(), protocol: 'plonk' }, publicSignals: signals() },
    { proof: { ...proof(), curve: 'bls12-381' }, publicSignals: signals() },
    { proof: proof(), publicSignals: signals(8) },
    { proof: proof(), publicSignals: '012345678' },
  ])('rejects malformed proof output %#', async (value) => {
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request(), { workerFactory: () => worker }));
    worker.succeed(value);
    expect((await pending).code).toBe('BAD_PROOF');
    expectDisposed(worker);
  });

  it.each(['pi_a', 'pi_b', 'publicSignals'])('rejects sparse %s arrays', async (field) => {
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request(), { workerFactory: () => worker }));
    const value = field === 'publicSignals'
      ? { proof: proof(), publicSignals: new Array<string>(9) }
      : { proof: { ...proof(), [field]: new Array<string>(3) }, publicSignals: signals() };
    worker.succeed(value);
    expect((await pending).code).toBe('BAD_PROOF');
    expectDisposed(worker);
  });

  it.each(['', '00', '01', '-1', '1.0', '1e6', '0x01', ' 1', '9'.repeat(79), 1, null])('rejects noncanonical proof coordinates and signals (%s)', async (invalid) => {
    for (const field of ['coordinate', 'signal'] as const) {
      const worker = new FakeWorker();
      const pending = errorOf(proveInWorker(request(), { workerFactory: () => worker }));
      const value = field === 'coordinate'
        ? { proof: { ...proof(), pi_a: [invalid, '2', '1'] }, publicSignals: signals() }
        : { proof: proof(), publicSignals: [invalid, ...signals().slice(1)] };
      worker.succeed(value);
      expect((await pending).code).toBe('BAD_PROOF');
      expectDisposed(worker);
    }
  });

  it.each([{ expectedSignals: signals(8) }, { expectedSignals: [...signals(8), '99'] }])('rejects output that differs from expected public signals %#', async ({ expectedSignals }) => {
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request({ expectedSignals }), { workerFactory: () => worker }));
    worker.succeed();
    expect((await pending).code).toBe('BAD_PROOF');
    expectDisposed(worker);
  });

  it.each(['WRONG_CHAIN', 'ARTIFACT_HASH', 'ARTIFACT_LABEL', 'ARTIFACT_LOAD', 'PROVE_FAILED', 'BAD_PROOF', 'BAD_REQUEST', 'ABORTED', 'TIMEOUT', 'WORKER_UNAVAILABLE', 'WORKER_FAILED'])('preserves known error code %s without forwarding details', async (code) => {
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request(), { workerFactory: () => worker }));
    worker.reply({ id: worker.sent().id, ok: false, code, message: SECRET, witness: SECRET });
    const error = await pending;
    expect(error.code).toBe(code);
    expect(error.message).not.toContain(SECRET);
    expectDisposed(worker);
  });

  it.each(['UNKNOWN', 'UNRECOGNIZED', undefined, null, 7, '__proto__', 'constructor'])('normalizes unknown worker error code %s', async (code) => {
    const worker = new FakeWorker();
    const pending = errorOf(proveInWorker(request(), { workerFactory: () => worker }));
    worker.reply({ id: worker.sent().id, ok: false, code, message: SECRET });
    const error = await pending;
    expect(error.code).toBe('WORKER_FAILED');
    expect(error.message).not.toContain(SECRET);
    expectDisposed(worker);
  });
});

describe('createProverWorker', () => {
  it('creates the package worker as an ES module', () => {
    const worker = new FakeWorker();
    const constructor = vi.fn(function (url: URL, options?: WorkerOptions): ProverWorker {
      expect(url).toBeInstanceOf(URL);
      expect(options).toMatchObject({ type: 'module' });
      return worker;
    });
    vi.stubGlobal('Worker', constructor);
    expect(createProverWorker()).toBe(worker);
    expect(constructor).toHaveBeenCalledTimes(1);
    const [url, options] = constructor.mock.calls[0]!;
    expect(url).toBeInstanceOf(URL);
    expect(url.pathname.endsWith('/worker.js')).toBe(true);
    expect(options).toMatchObject({ type: 'module' });
  });

  it('uses the default factory when no factory option is supplied', async () => {
    const worker = new FakeWorker();
    vi.stubGlobal('Worker', vi.fn(function (): ProverWorker { return worker; }));
    const pending = proveInWorker(request());
    worker.succeed();
    await expect(pending).resolves.toEqual(result());
    expectDisposed(worker);
  });

  it('fails with a typed error when workers are unavailable', async () => {
    vi.stubGlobal('Worker', undefined);
    const error = await errorOf(proveInWorker(request()));
    expect(error.code).toBe('WORKER_UNAVAILABLE');
    expect(vi.getTimerCount()).toBe(0);
  });
});
