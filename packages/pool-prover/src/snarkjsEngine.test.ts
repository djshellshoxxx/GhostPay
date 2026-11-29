import { describe, expect, it, vi } from 'vitest';
import { groth16 } from 'snarkjs';
import { createSnarkjsEngine, snarkjsEngine } from './prover.js';

vi.mock('snarkjs', () => ({
  groth16: {
    fullProve: vi.fn().mockResolvedValue({ proof: {}, publicSignals: [] }),
    verify: vi.fn().mockResolvedValue(true),
  },
}));

describe('pinned snarkjs thread selection', () => {
  const input = { synthetic: '1' };
  const wasm = new Uint8Array([1]);
  const zkey = new Uint8Array([2]);

  it('passes singleThread in the sixth argument for the browser worker engine', async () => {
    await createSnarkjsEngine(true).fullProve(input, wasm, zkey);
    expect(groth16.fullProve).toHaveBeenLastCalledWith(
      input, { type: 'mem', data: wasm }, { type: 'mem', data: zkey },
      undefined, undefined, { singleThread: true },
    );
  });

  it('preserves default native proving and independent verification', async () => {
    await snarkjsEngine.fullProve(input, wasm, zkey);
    expect(groth16.fullProve).toHaveBeenLastCalledWith(
      input, { type: 'mem', data: wasm }, { type: 'mem', data: zkey },
      undefined, undefined, undefined,
    );
    await expect(snarkjsEngine.verify({}, [], {})).resolves.toBe(true);
    expect(groth16.verify).toHaveBeenLastCalledWith({}, [], {});
  });
});
