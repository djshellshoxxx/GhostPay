import fc from 'fast-check';
import * as snarkjs from 'snarkjs';
import { describe, expect, it } from 'vitest';
import {
  LeanImt,
  MAX_TREE_DEPTH,
  SNARK_SCALAR_FIELD,
  VALUE_LIMIT,
  commitment,
  nullifierHash,
  precommitment,
} from '../src/index.js';
import { HAVE_WASM, HAVE_ZKEY, art, loadJson, rejects, witness } from './circuit.testutil.js';

function pad32(siblings: readonly bigint[]): string[] {
  const out = siblings.map((s) => s.toString());
  while (out.length < MAX_TREE_DEPTH) out.push('0');
  return out;
}

const valArb = fc.bigInt({ min: 1n, max: VALUE_LIMIT - 1n });
const scalarArb = fc.bigInt({ min: 1n, max: SNARK_SCALAR_FIELD - 1n });

describe.skipIf(!HAVE_WASM || !HAVE_ZKEY)('ZK16 deterministic circuit fuzz campaigns', () => {
  it('Property 1 [seed=2026120831, numRuns=30]: random Withdraw(32) valid witnesses pass and single-invariant mutations reject', async () => {
    await fc.assert(
      fc.asyncProperty(
        valArb,
        valArb,
        scalarArb,
        scalarArb,
        scalarArb,
        scalarArb,
        scalarArb,
        fc.integer({ min: 1, max: 6 }),
        fc.boolean(),
        async (existingValue, wRaw, label, eNull, eSec, nNull, nSec, treeLen, useAsp) => {
          fc.pre(eNull !== nNull);
          const withdrawnValue = (wRaw % existingValue) + 1n;
          const remainingValue = existingValue - withdrawnValue;

          const ePre = precommitment(eNull, eSec);
          const eComm = commitment(existingValue, label, ePre);
          const stateTree = new LeanImt();
          for (let i = 0; i < treeLen - 1; i++) {
            stateTree.insert(commitment(BigInt(i + 1), BigInt(i + 10), BigInt(i + 100)));
          }
          const leafIdx = stateTree.size;
          stateTree.insert(eComm);
          const sp = stateTree.path(leafIdx);

          let aspRoot = 0n;
          let aspDepth = 0;
          let aspIdx = 0;
          let aspSibs: bigint[] = [];
          if (useAsp) {
            const aspTree = new LeanImt();
            aspTree.insert(label + 1n === SNARK_SCALAR_FIELD ? 1n : label + 1n);
            aspTree.insert(label);
            aspRoot = aspTree.root();
            const ap = aspTree.path(1);
            aspDepth = aspTree.depth;
            aspIdx = ap.index;
            aspSibs = [...ap.siblings];
          }

          const newPre = precommitment(nNull, nSec);
          const newComm = commitment(remainingValue, label, newPre);
          const context = (label ^ existingValue ^ withdrawnValue) % SNARK_SCALAR_FIELD;

          const input = {
            withdrawnValue: withdrawnValue.toString(),
            stateRoot: stateTree.root().toString(),
            stateTreeDepth: stateTree.depth.toString(),
            ASPRoot: aspRoot.toString(),
            ASPTreeDepth: aspDepth.toString(),
            aspEnabled: useAsp ? '1' : '0',
            context: context.toString(),
            label: label.toString(),
            existingValue: existingValue.toString(),
            existingNullifier: eNull.toString(),
            existingSecret: eSec.toString(),
            newNullifier: nNull.toString(),
            newSecret: nSec.toString(),
            stateSiblings: pad32(sp.siblings),
            stateIndex: sp.index.toString(),
            ASPSiblings: pad32(aspSibs),
            ASPIndex: aspIdx.toString(),
          };

          const w = await witness(art.withdrawWasm, input);
          // Public signals order: [newCommitment, existingNullifierHash, withdrawnValue, stateRoot, stateTreeDepth, aspEnabled, ASPRoot, ASPTreeDepth, context]
          expect(w[1]).toBe(newComm);
          expect(w[2]).toBe(nullifierHash(eNull));

          // Single-invariant violations must all fail witness generation
          expect(await rejects(art.withdrawWasm, { ...input, withdrawnValue: (existingValue + 1n).toString() })).toBe(true);
          expect(await rejects(art.withdrawWasm, { ...input, newNullifier: eNull.toString() })).toBe(true);
          expect(await rejects(art.withdrawWasm, { ...input, stateRoot: ((stateTree.root() + 1n) % SNARK_SCALAR_FIELD).toString() })).toBe(true);
          if (useAsp) {
            expect(await rejects(art.withdrawWasm, { ...input, ASPRoot: ((aspRoot + 1n) % SNARK_SCALAR_FIELD).toString() })).toBe(true);
          }
        },
      ),
      { seed: 2026120831, numRuns: 30 },
    );
  }, 180_000);

  it('Property 2 [seed=2026120832]: mutated public signals on a real Groth16 proof always fail snarkjs.groth16.verify', async () => {
    const vkey = loadJson(art.withdrawVkey);
    const stateTree = new LeanImt();
    const label = 777n;
    const ePre = precommitment(1001n, 1002n);
    stateTree.insert(commitment(1000n, label, ePre));
    const sp = stateTree.path(0);
    const input = {
      withdrawnValue: '400',
      stateRoot: stateTree.root().toString(),
      stateTreeDepth: stateTree.depth.toString(),
      ASPRoot: '0',
      ASPTreeDepth: '0',
      aspEnabled: '0',
      context: '99',
      label: label.toString(),
      existingValue: '1000',
      existingNullifier: '1001',
      existingSecret: '1002',
      newNullifier: '2001',
      newSecret: '2002',
      stateSiblings: pad32(sp.siblings),
      stateIndex: sp.index.toString(),
      ASPSiblings: pad32([]),
      ASPIndex: '0',
    };
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, art.withdrawWasm, art.withdrawZkey);
    expect(await snarkjs.groth16.verify(vkey, publicSignals, proof)).toBe(true);

    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 8 }), fc.bigInt({ min: 1n, max: 1000n }), async (idx, delta) => {
        const mutated = [...publicSignals];
        const orig = BigInt(mutated[idx]!);
        mutated[idx] = ((orig + delta) % SNARK_SCALAR_FIELD).toString();
        expect(await snarkjs.groth16.verify(vkey, mutated, proof)).toBe(false);
      }),
      { seed: 2026120832, numRuns: 30 },
    );
  }, 60_000);
});
