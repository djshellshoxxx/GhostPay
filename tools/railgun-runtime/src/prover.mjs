// Groth16 with snarkjs in this thread only. The curve is preset, so snarkjs never starts workers.
import * as snarkjs from 'snarkjs';

const SINGLE = Object.freeze({ singleThread: true });

/** Points the SDK prover to snarkjs and to the checked circuit files. */
export async function installProver(prover, source) {
  globalThis.curve_bn128 = await snarkjs.curves.getCurveFromName('bn128', SINGLE);
  prover.setSnarkJSGroth16({
    fullProve: (input, wasm, zkey) => snarkjs.groth16.fullProve(input, wasm, zkey, undefined, SINGLE),
    verify: (vkey, signals, proof) => snarkjs.groth16.verify(vkey, signals, proof),
  });
  prover.artifactGetter = source.getter;
}

/** Same code as the prover, so it is no independent check. Malformed input counts as not valid. */
export async function verifyProof({ vkey, publicSignals, proof }) {
  try {
    return await snarkjs.groth16.verify(JSON.parse(vkey), publicSignals, JSON.parse(proof)) === true;
  } catch {
    return false;
  }
}
