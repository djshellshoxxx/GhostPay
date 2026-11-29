import { describe, expect, it, vi } from 'vitest';
import { createSnarkjsEngine, snarkjsEngine } from './prover.js';

const mocks = vi.hoisted(() => ({
  fullProve: vi.fn().mockResolvedValue({ proof: {}, publicSignals: [] }),
  verify: vi.fn().mockResolvedValue(true),
}));
vi.mock('snarkjs', () => ({ groth16: mocks }));

describe('pinned snarkjs thread selection', () => {
  const input = { synthetic: '1' };
  const wasm = new Uint8Array([1]);
  const zkey = new Uint8Array([2]);

  it('passes singleThread in the sixth argument for the browser worker engine', async () => {
    await createSnarkjsEngine(true).fullProve(input, wasm, zkey);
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
});
