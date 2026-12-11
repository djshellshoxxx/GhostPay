import { describe, expect, it, vi } from 'vitest';
import { ProverError, type ProveRequest, type WorkerRequest } from './prover.js';
import { proveInWorker, type ProverWorker } from './workerClient.js';

const baseRequest = (over: Partial<ProveRequest> = {}): ProveRequest => ({
  kind: 'withdraw',
  chainId: 31337,
  inputs: { noteSecret: '42' },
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
}

async function codeOf(pending: Promise<unknown>): Promise<string> {
  try {
    await pending;
    return 'NO_THROW';
  } catch (err) {
    if (err instanceof ProverError) return err.code;
    throw err;
  }
}

describe('proveInWorker request snapshotting and boundary hardening', () => {
  it('rejects SharedArrayBuffer inside inputs before constructing a worker', async () => {
    const sab = new SharedArrayBuffer(16);
    const factory = vi.fn(() => new FakeWorker());
    const req = baseRequest({ inputs: { view: new Uint8Array(sab) } });
    expect(await codeOf(proveInWorker(req, { workerFactory: factory }))).toBe('BAD_REQUEST');
    expect(factory).not.toHaveBeenCalled();
  });

  it('rejects Proxy, class instance, and non-plain witness objects before workerFactory', async () => {
    class CustomBox { public readonly secret = '1'; }
    for (const badInput of [
      new Proxy({ a: '1' }, {}),
      new CustomBox(),
      new Map([['k', 'v']]),
      { nested: () => 'fn' },
    ]) {
      const factory = vi.fn(() => new FakeWorker());
      expect(await codeOf(proveInWorker(baseRequest({ inputs: badInput as never }), { workerFactory: factory }))).toBe('BAD_REQUEST');
      expect(factory).not.toHaveBeenCalled();
    }
  });

  it('reads request properties once so getters cannot mutate kind, inputs, or expectedSignals between validation and worker.postMessage', async () => {
    let kindReads = 0;
    const req = baseRequest();
    Object.defineProperty(req, 'kind', {
      enumerable: true,
      get() {
        kindReads += 1;
        return kindReads === 1 ? 'withdraw' : 'commitment';
      },
    });
    const worker = new FakeWorker();
    const factory = vi.fn(() => worker);
    const pending = proveInWorker(req, { workerFactory: factory });
    const sent = worker.postMessage.mock.calls[0]?.[0];
    expect(sent?.req.kind).toBe('withdraw');
    expect(kindReads).toBe(1);
    worker.onmessage?.({
      data: {
        id: sent?.id,
        ok: true,
        result: {
          proof: { pi_a: ['1', '2', '1'], pi_b: [['3', '4'], ['5', '6'], ['1', '0']], pi_c: ['7', '8', '1'], protocol: 'groth16', curve: 'bn128' },
          publicSignals: ['0', '1', '2', '3', '4', '5', '6', '7', '8'],
        },
      },
    });
    await expect(pending).resolves.toMatchObject({ publicSignals: ['0', '1', '2', '3', '4', '5', '6', '7', '8'] });
  });

  it('clones inputs and expectedSignals into an owned snapshot before postMessage', async () => {
    const req = baseRequest({ expectedSignals: ['1', '2'] });
    const mutableExpected = req.expectedSignals as string[];
    const worker = new FakeWorker();
    const pending = proveInWorker(req, { workerFactory: () => worker });
    mutableExpected[0] = '999';
    (req.inputs as { extra?: string }).extra = 'after-call';
    const sent = worker.postMessage.mock.calls[0]?.[0];
    expect(sent?.req.expectedSignals).toEqual(['1', '2']);
    expect(sent?.req.inputs).toEqual({ noteSecret: '42' });
    worker.terminate();
    worker.onerror?.({ preventDefault: () => undefined });
    await expect(pending).rejects.toThrow(/WORKER_FAILED/);
  });

  it('validates direct ArrayBuffers, nested arrays, sparse arrays, throwing getters, and malformed expectedSignals', async () => {
    const factory = vi.fn(() => new FakeWorker());
    expect(await codeOf(proveInWorker(baseRequest({ inputs: { arr: ['1', '2'] } }), { workerFactory: () => {
      const w = new FakeWorker();
      queueMicrotask(() => w.onerror?.({ preventDefault: () => undefined }));
      return w;
    } }))).toBe('WORKER_FAILED');

    const sparse: unknown[] = [];
    sparse.length = 2;
    sparse[1] = '1';
    const cyc: Record<string, unknown> = {};
    cyc['self'] = cyc;
    const getterThrows = baseRequest();
    Object.defineProperty(getterThrows, 'artifacts', { enumerable: true, get() { throw new Error('boom'); } });
    const evilExpected = Object.assign(['1'], { map: () => [new SharedArrayBuffer(8)] });
    class ArrSub extends Array<string> {}
    const subExpected = new ArrSub('1');
    const getterExpected = ['1'];
    Object.defineProperty(getterExpected, '0', { enumerable: true, get() { return '1'; } });
    const revInput = Proxy.revocable({ noteSecret: '42' }, {});
    revInput.revoke();

    for (const badReq of [
      baseRequest({ inputs: { buf: new ArrayBuffer(8) } }),
      baseRequest({ inputs: { buf: new SharedArrayBuffer(8) } }),
      baseRequest({ inputs: { sparse } }),
      baseRequest({ inputs: cyc }),
      baseRequest({ inputs: revInput.proxy }),
      baseRequest({ expectedSignals: [123 as never] }),
      baseRequest({ expectedSignals: sparse as never }),
      baseRequest({ expectedSignals: evilExpected }),
      baseRequest({ expectedSignals: subExpected }),
      baseRequest({ expectedSignals: new Proxy(['1'], {}) }),
      baseRequest({ expectedSignals: getterExpected }),
      getterThrows,
    ]) {
      expect(await codeOf(proveInWorker(badReq, { workerFactory: factory }))).toBe('BAD_REQUEST');
    }
    expect(await codeOf(proveInWorker(baseRequest(), null as never))).toBe('BAD_REQUEST');
    expect(factory).not.toHaveBeenCalled();
  });
});
