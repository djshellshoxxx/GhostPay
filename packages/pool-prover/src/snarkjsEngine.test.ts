import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSnarkjsEngine, snarkjsEngine, terminateProver } from './prover.js';

const gCurve = globalThis as { curve_bn128?: { terminate?: () => Promise<void> } | null };

const mocks = vi.hoisted(() => ({
  fullProve: vi.fn().mockResolvedValue({ proof: {}, publicSignals: [] }),
  verify: vi.fn().mockResolvedValue(true),
  getCurveFromName: vi.fn(async () => {
    await new Promise((r) => setTimeout(r, 10));
    const inst = { terminate: vi.fn().mockResolvedValue(undefined) };
    (globalThis as { curve_bn128?: unknown }).curve_bn128 = inst;
    return inst;
  }),
}));
vi.mock('snarkjs', () => ({ groth16: mocks, curves: { getCurveFromName: mocks.getCurveFromName } }));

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
});
