import { describe, expect, it } from 'vitest';
import {
  SNARK_SCALAR_FIELD,
  VALUE_LIMIT,
  commitment,
  nullifierHash,
  precommitment,
} from '../src/index.js';
import { HAVE_WASM, art, witness } from './circuit.testutil.js';

function nextField(state: { s: bigint }): bigint {
  let acc = 0n;
  for (let i = 0; i < 4; i++) {
    state.s = (state.s + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn;
    let z = state.s;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
    z ^= z >> 31n;
    acc = (acc << 64n) | z;
  }
  return acc % SNARK_SCALAR_FIELD;
}

describe.skipIf(!HAVE_WASM)('ZK02 CommitmentHasher witness parity and boundaries', () => {
  it('matches TS Poseidon across 100 seeded inputs plus boundary scalars in real CommitmentHasher', async () => {
    const prng = { s: 0x0badc0deface1234n };
    const cases: { value: bigint; label: bigint; nullifier: bigint; secret: bigint }[] = [
      { value: 0n, label: 0n, nullifier: 1n, secret: 1n },
      { value: 1n, label: SNARK_SCALAR_FIELD - 1n, nullifier: SNARK_SCALAR_FIELD - 1n, secret: 2n },
      { value: VALUE_LIMIT, label: 42n, nullifier: 123n, secret: 456n },
    ];
    for (let i = 0; i < 100; i++) {
      cases.push({
        value: nextField(prng) & VALUE_LIMIT,
        label: nextField(prng),
        nullifier: nextField(prng) || 1n,
        secret: nextField(prng) || 1n,
      });
    }

    for (const c of cases) {
      const pre = precommitment(c.nullifier, c.secret);
      const expectedComm = commitment(c.value, c.label, pre);
      const expectedNull = nullifierHash(c.nullifier);

      const exported = await witness(art.ragequitWasm, {
        value: c.value.toString(),
        label: c.label.toString(),
        nullifier: c.nullifier.toString(),
        secret: c.secret.toString(),
      });
      // Witness layout: [0]=1, [1]=commitment, [2]=nullifierHash, [3]=value, [4]=label
      expect(exported[1]).toBe(expectedComm);
      expect(exported[2]).toBe(expectedNull);
      expect(exported[3]).toBe(c.value);
      expect(exported[4]).toBe(c.label);
    }
  }, 60_000);
});
