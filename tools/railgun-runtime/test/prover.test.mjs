// The proof check of the worker, without a browser. Real proofs: runtime.e2e.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CACHE } from '../fetch-artifacts.mjs';

const key = JSON.parse(readFileSync(join(CACHE, '01x02', 'vkey.json'), 'utf8'));
const proof = JSON.stringify({ protocol: 'groth16', curve: 'bn128', pi_a: ['1', '2', '1'], pi_b: [['0', '0'], ['0', '0'], ['1', '0']], pi_c: ['1', '2', '1'] });

test('WP2-V07 prover: a key for another curve or protocol is not valid, and snarkjs does not build that curve', () => {
  const vkeys = [{ curve: 'bls12381' }, { curve: 'BLS12-381' }, { curve: 'bn254' }, { curve: undefined }, { curve: null }, { curve: ['bn128'] }, { protocol: 'plonk' }, { protocol: undefined }].map((o) => JSON.stringify({ ...key, ...o }));
  // In a process of its own: when snarkjs gets such a key, it starts worker threads and may never come back.
  const code = `import { verifyProof } from ${JSON.stringify(join(import.meta.dirname, '../src/prover.mjs'))};
    const { vkeys, publicSignals, proof } = ${JSON.stringify({ vkeys: [...vkeys, 'null', '[]', '1', '{}', 'x', ''], publicSignals: Array.from({ length: key.nPublic }, () => '1'), proof })};
    const valid = [];
    for (const vkey of vkeys) valid.push(await verifyProof({ vkey, publicSignals, proof }));
    console.log(JSON.stringify({ valid, curves: [globalThis.curve_bn128 ?? null, globalThis.curve_bls12381 ?? null].map((c) => c !== null) }));`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' });
  assert.equal(run.signal, null, 'it did not end');
  assert.equal(run.stderr, '');
  assert.deepEqual(JSON.parse(run.stdout), { valid: Array.from({ length: 14 }, () => false), curves: [false, false] });
});
