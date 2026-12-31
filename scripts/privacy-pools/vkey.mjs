// Ties a Groth16 verification key to a deployed snarkjs verifier: the Solidity verifier stores every field
// element of the key as a PUSH constant, so a key the contract does not embed cannot be the one it verifies.

const PUSH1 = 0x60;
const PUSH32 = 0x7f;

/** Immediates of every PUSH1..PUSH32 instruction. Walking the opcodes keeps immediate bytes from being re-read. */
export function pushConstants(code) {
  const bytes = Buffer.from(code.replace(/^0x/, ''), 'hex');
  const found = new Set();
  for (let i = 0; i < bytes.length; i += 1) {
    const op = bytes[i];
    if (op < PUSH1 || op > PUSH32) continue;
    const length = op - PUSH1 + 1;
    found.add(BigInt(`0x${bytes.subarray(i + 1, i + 1 + length).toString('hex') || '0'}`));
    i += length;
  }
  return found;
}

/** The affine coordinates of a snarkjs groth16 key: alpha (G1), beta, gamma, delta (G2) and the IC points. */
export function vkeyElements(vkey) {
  const g1 = (point) => [point[0], point[1]];
  const g2 = (point) => [...point[0], ...point[1]];
  return [
    ...g1(vkey.vk_alpha_1),
    ...[vkey.vk_beta_2, vkey.vk_gamma_2, vkey.vk_delta_2].flatMap(g2),
    ...vkey.IC.flatMap(g1),
  ].map(BigInt);
}

/** `{ ok, detail }`: the key has the expected shape and all of it is embedded in the verifier's code. */
export function checkVkey(vkey, code, nPublic) {
  if (
    vkey.protocol !== 'groth16' ||
    vkey.curve !== 'bn128' ||
    vkey.nPublic !== nPublic ||
    vkey.IC?.length !== nPublic + 1
  ) {
    return { ok: false, detail: `expected groth16 bn128 with ${nPublic} public signals` };
  }
  const constants = pushConstants(code);
  const elements = vkeyElements(vkey);
  const missing = elements.filter((element) => !constants.has(element)).length;
  return { ok: missing === 0, detail: `${elements.length - missing} of ${elements.length} elements found` };
}
