// Circuit files for the SDK prover. They come from the own runtime folder and every use is checked by SHA-256.
import { RuntimeError } from './protocol.mjs';

const FILES = Object.freeze({ wasm: 'wasm', zkey: 'zkey', vkey: 'vkey.json' });
const two = (n) => String(n).padStart(2, '0');
export const shapeOf = (nullifiers, commitments) => `${two(nullifiers)}x${two(commitments)}`;
const sha256 = async (b) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', b)), (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * `getter` replaces the artifact getter of the SDK prover, so the SDK never downloads anything and the recorded
 * digests are of the very bytes the prover gets.
 * @param {{base: string, pins: Record<string, {wasm: string, zkey: string, vkey: string}>, fetch: typeof fetch, onFailure: (code: string) => void}} o
 */
export function createArtifactSource({ base, pins, fetch, onFailure }) {
  const files = new Map();
  let refusal = null;
  /** Digests of the last load since markProof(), or null. */
  let latest = null;
  const refuse = (code, detail) => {
    refusal = code;
    if (code === 'artifact-mismatch') onFailure(code);
    return new RuntimeError(code, detail);
  };
  const known = (shape) => {
    if (!Object.hasOwn(pins, shape)) throw refuse('shape-unsupported', shape);
    return pins[shape];
  };

  async function load(shape) {
    const pin = known(shape);
    if (!files.has(shape)) {
      const got = await Promise.all(Object.entries(FILES).map(async ([kind, name]) => {
        const r = await fetch(`${base}artifacts/${shape}/${name}`, { cache: 'no-store' });
        if (!r.ok) throw refuse('artifact-mismatch', `${shape} ${name}`);
        return [kind, new Uint8Array(await r.arrayBuffer())];
      }));
      files.set(shape, Object.fromEntries(got));
    }
    const held = files.get(shape);
    for (const kind of Object.keys(FILES)) {
      if (await sha256(held[kind]) !== pin[kind]) {
        files.delete(shape);
        throw refuse('artifact-mismatch', `${shape} ${kind}`);
      }
    }
    return { ...held, vkeyText: new TextDecoder().decode(held.vkey) };
  }

  return {
    shapes: Object.keys(pins).sort(),
    getter: {
      assertArtifactExists(nullifiers, commitments) { known(shapeOf(nullifiers, commitments)); },
      async getArtifacts(publicInputs) {
        const shape = shapeOf(publicInputs.nullifiers.length, publicInputs.commitmentsOut.length);
        const { wasm, zkey, vkeyText } = await load(shape);
        latest = { shape, value: { vkey: vkeyText, zkeySha256: pins[shape].zkey, wasmSha256: pins[shape].wasm } };
        return { wasm, zkey, dat: undefined, vkey: JSON.parse(vkeyText) };
      },
      async getArtifactsPOI() { throw refuse('poi-unavailable'); },
    },
    /** Call when a proof starts: only loads after it count. */
    markProof() { latest = null; },
    /** Files the latest proof used. Refuses when that proof did not load this shape. */
    attest(nullifiers, commitments) {
      const shape = shapeOf(nullifiers, commitments);
      known(shape);
      if (latest?.shape !== shape) throw new RuntimeError('artifact-mismatch', 'no load recorded for the latest proof');
      return { ...latest.value };
    },
    /** Code of the last refusal, once. The SDK wraps errors, so the code is kept here. */
    takeRefusal() {
      const code = refusal;
      refusal = null;
      return code;
    },
  };
}
