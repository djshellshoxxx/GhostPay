// Dedicated module worker: runs snarkjs groth16.fullProve off the main thread. The main thread hands it the circuit
// inputs and the hash-checked wasm/zkey the wallet already loaded; the engine still verifies the returned proof on
// the main thread (Prover.verifyRailgunProof) before anything is populated. Synthetic keys only (harness).
import * as snarkjs from 'snarkjs';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

self.onmessage = async (event) => {
  const { id, input, wasm, zkey } = event.data;
  const t0 = performance.now();
  try {
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, wasm, zkey, quiet);
    self.postMessage({ id, ok: true, proof, publicSignals, workerMs: performance.now() - t0 });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.stack ?? err?.message ?? err).slice(0, 2000) });
  }
};
