import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSnarkjsEngine, snarkjsEngine, terminateProver } from './prover.js';

const gCurve = globalThis as { curve_bn128?: { terminate?: () => Promise<void> } | null };

const mocks = vi.hoisted(() => ({
  failLoad: false,
  fullProve: vi.fn().mockResolvedValue({ proof: {}, publicSignals: [] }),
  verify: vi.fn().mockResolvedValue(true),
  getCurveFromName: vi.fn(async () => {
    await new Promise((r) => setTimeout(r, 10));
    const inst = {
      terminate: vi.fn(() => {
        gCurve.curve_bn128 = null;
        return Promise.resolve();
      }),
    };
    gCurve.curve_bn128 = inst;
    return inst;
  }),
}));
vi.mock('snarkjs', () => {
  if (mocks.failLoad) throw new Error('snarkjs-load-fail');
  return { groth16: mocks, curves: { getCurveFromName: mocks.getCurveFromName } };
});

afterEach(() => {
  vi.clearAllMocks();
  gCurve.curve_bn128 = null;
});

describe('pinned snarkjs thread selection', () => {
  const input = { synthetic: '1' };
  const wasm = new Uint8Array([1]);
  const zkey = new Uint8Array([2]);

  it('passes singleThread in the sixth argument for the browser worker engine without initializing multi-thread pool', async () => {
    await createSnarkjsEngine(true).fullProve(input, wasm, zkey);
    expect(mocks.getCurveFromName).not.toHaveBeenCalled();
    expect(mocks.fullProve).toHaveBeenLastCalledWith(
      input, { type: 'mem', data: wasm }, { type: 'mem', data: zkey },
      undefined, undefined, { singleThread: true },
    );
  });

  it('preserves default native proving and independent verification', async () => {
    await snarkjsEngine.fullProve(input, wasm, zkey);
    expect(mocks.fullProve).toHaveBeenLastCalledWith(
      input, { type: 'mem', data: wasm }, { type: 'mem', data: zkey },
      undefined, undefined, undefined,
    );
    await expect(snarkjsEngine.verify({}, [], {})).resolves.toBe(true);
    expect(mocks.verify).toHaveBeenLastCalledWith({}, [], {});
  });

  it('serializes cold-start BN128 pool initialization across concurrent calls and drains in terminateProver', async () => {
    gCurve.curve_bn128 = null;
    await Promise.all([
      snarkjsEngine.fullProve(input, wasm, zkey),
      snarkjsEngine.fullProve(input, wasm, zkey),
      snarkjsEngine.verify({}, [], {}),
      snarkjsEngine.verify({}, [], {}),
    ]);
    expect(mocks.getCurveFromName).toHaveBeenCalledTimes(1);
    expect(mocks.getCurveFromName).toHaveBeenCalledWith('bn128');
    const created = gCurve.curve_bn128 as unknown as { terminate: ReturnType<typeof vi.fn> };
    await terminateProver();
    expect(created.terminate).toHaveBeenCalledTimes(1);

    // Calling terminateProver while an init is still in flight awaits it and terminates the pool
    gCurve.curve_bn128 = null;
    const inflight = snarkjsEngine.fullProve(input, wasm, zkey);
    await terminateProver();
    await inflight;
    expect(mocks.getCurveFromName).toHaveBeenCalledTimes(2);
  });

  it('BH-03 serializes concurrent terminateProver calls, re-drains after inflight settles, and handles pool/terminate failures', async () => {
    const firstTerm = vi.fn(() => {
      gCurve.curve_bn128 = null;
      return Promise.resolve();
    });
    gCurve.curve_bn128 = { terminate: firstTerm };
    await Promise.all([terminateProver(), terminateProver()]);
    expect(firstTerm).toHaveBeenCalledTimes(1);
    expect(gCurve.curve_bn128).toBeNull();

    // Post-abort re-drain: terminateProver during inflight still drains curve recreated before completion
    const lateTerm = vi.fn(() => {
      gCurve.curve_bn128 = null;
      return Promise.resolve();
    });
    mocks.fullProve.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 15));
      gCurve.curve_bn128 = { terminate: lateTerm };
      return { proof: {}, publicSignals: [] };
    });
    const op = snarkjsEngine.fullProve(input, wasm, zkey);
    await terminateProver();
    await op;
    expect(lateTerm).toHaveBeenCalledTimes(1);
    expect(gCurve.curve_bn128).toBeNull();

    // getCurveFromName rejection during concurrent terminateProver does not stick lock
    mocks.getCurveFromName.mockRejectedValueOnce(new Error('pool-fail'));
    const failedOp = snarkjsEngine.fullProve(input, wasm, zkey);
    const termWhileInitFails = terminateProver();
    await expect(failedOp).rejects.toThrow('pool-fail');
    await expect(termWhileInitFails).resolves.toBeUndefined();

    // terminate rejection does not break subsequent ensureBn128Pool or fail runTracked post-op drain
    gCurve.curve_bn128 = {
      terminate: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 10));
        gCurve.curve_bn128 = null;
        throw new Error('term-fail');
      }),
    };
    const termReject = terminateProver();
    const waitTermOp = snarkjsEngine.fullProve(input, wasm, zkey);
    await expect(termReject).rejects.toThrow('term-fail');
    await expect(waitTermOp).resolves.toEqual({ proof: {}, publicSignals: [] });

    mocks.fullProve.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 15));
      gCurve.curve_bn128 = {
        terminate: vi.fn(() => {
          gCurve.curve_bn128 = null;
          return Promise.reject(new Error('drain-fail'));
        }),
      };
      return { proof: {}, publicSignals: [] };
    });
    const opDrainFail = snarkjsEngine.fullProve(input, wasm, zkey);
    await terminateProver();
    await expect(opDrainFail).resolves.toEqual({ proof: {}, publicSignals: [] });
  });

  it('BH-02 retries dynamic snarkjs import after a transient import failure', async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.failLoad = true;
    vi.doMock('snarkjs', () => {
      if (mocks.failLoad) throw new Error('snarkjs-load-fail');
      return { groth16: mocks, curves: { getCurveFromName: mocks.getCurveFromName } };
    });
    try {
      const fresh = await import('./prover.js');
      await expect(fresh.snarkjsEngine.verify({}, [], {})).rejects.toThrow();
      expect(mocks.verify).not.toHaveBeenCalled();
      mocks.failLoad = false;
      await expect(fresh.snarkjsEngine.verify({}, [], {})).resolves.toBe(true);
      expect(mocks.verify).toHaveBeenCalledTimes(1);
      await fresh.terminateProver();
    } finally {
      mocks.failLoad = false;
      vi.doUnmock('snarkjs');
    }
  });
});
