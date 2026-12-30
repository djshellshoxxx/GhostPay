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

/**
 * Same code as the prover, so it is no independent check. Malformed input counts as not valid. A key for another curve
 * must not reach snarkjs: it would build that curve with workers, and the guards would end the runtime.
 */
export async function verifyProof({ vkey, publicSignals, proof }) {
  try {
    const key = JSON.parse(vkey);
    if (key.protocol !== 'groth16' || key.curve !== 'bn128') return false;
    return await snarkjs.groth16.verify(key, publicSignals, JSON.parse(proof)) === true;
  } catch {
    return false;
  }
}
