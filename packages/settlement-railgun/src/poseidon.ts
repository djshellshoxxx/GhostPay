import { poseidon2 } from 'poseidon-lite/poseidon2';
import { poseidon3 } from 'poseidon-lite/poseidon3';
import { rgFail } from './errors.js';
import { SNARK_SCALAR_FIELD } from './util.js';

/**
 * Known-answer vectors. `t3`/`t4` are the circomlib vectors (also the outputs of the PoseidonT3/PoseidonT4 contracts
 * the harness deployed, `tools/railgun-qualification/evidence/local-e2e.json` `deployment.poseidonKnownAnswer`).
 * `engine*` were produced by the upstream RAILGUN engine 9.9.1 (`TransactNote.getNotePublicKey` / `getHash`) in
 * `scripts/capture-fixtures.mjs` and are re-derived from that fixture in `poseidon.test.ts`.
 */
export const POSEIDON_VECTORS = Object.freeze({
  t3: { in: [1n, 2n] as const, out: 0x115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189an },
  t4: { in: [1n, 2n, 3n] as const, out: 0x0e7732d89e6939c0ff03d5e58dab6302f3230e269dc5b968f725df34ab36d732n },
  engineNpk: {
    in: [0x0a68ef14d98010f70c5e8369c2ae8933975535a97c53f8f1aff9d7b953bc945dn, 0x40484b937bc7374a6cda4c32ddd8b11bn] as const,
    out: 0x0dde4e9310f6aae3a317c7c9b48a23e7d8a428902b08f041cea2ca5a0df337a9n,
  },
  engineCommitment: {
    in: [0x0dde4e9310f6aae3a317c7c9b48a23e7d8a428902b08f041cea2ca5a0df337a9n, 0x9a9f2ccfde556a7e9ff0848998aa4a0cfd8863aen, 250000n] as const,
    out: 0x00a2e5f6ed35d335d8e7b7609c5405dbc7f4b87df1b390bfab6348c394dda037n,
  },
});

let checked = false;

/** Fail closed if the library does not reproduce the vectors (a mismatch would make every commitment check wrong). */
export function assertPoseidonVectors(force = false): void {
  if (checked && !force) return;
  checked = false;
  const v = POSEIDON_VECTORS;
  if (poseidon2([...v.t3.in]) !== v.t3.out || poseidon3([...v.t4.in]) !== v.t4.out ||
    poseidon2([...v.engineNpk.in]) !== v.engineNpk.out || poseidon3([...v.engineCommitment.in]) !== v.engineCommitment.out) {
    rgFail('POSEIDON_VECTOR_MISMATCH', 'poseidon library does not match the known-answer vectors');
  }
  checked = true;
}

const field = (x: bigint): bigint => (typeof x === 'bigint' && x >= 0n && x < SNARK_SCALAR_FIELD ? x : rgFail('PORT_OUTPUT_INVALID', 'poseidon input is not a field element'));

/** Note public key: `Poseidon(masterPublicKey, random)` (engine `TransactNote.getNotePublicKey`). */
export function notePublicKey(masterPublicKey: bigint, random: bigint): bigint {
  assertPoseidonVectors();
  return poseidon2([field(masterPublicKey), field(random)]);
}

/**
 * Commitment: `Poseidon(npk, tokenId, value)` (engine `TransactNote.getHash`, contract `RailgunLogic.hashCommitment`).
 * For ERC-20 the token id is the address as a number (`RailgunLogic.getTokenID`).
 */
export function noteCommitment(npk: bigint, tokenId: bigint, value: bigint): bigint {
  assertPoseidonVectors();
  return poseidon3([field(npk), field(tokenId), field(value)]);
}
