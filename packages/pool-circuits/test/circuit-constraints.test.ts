import * as snarkjs from 'snarkjs';
import { describe, expect, it } from 'vitest';
import {
  LeanImt,
  MAX_TREE_DEPTH,
  SNARK_SCALAR_FIELD,
  VALUE_LIMIT,
  commitment,
  precommitment,
} from '../src/index.js';
import { HAVE_WASM, HAVE_ZKEY, art, loadJson, rejects, witness } from './circuit.testutil.js';

function pad32(siblings: readonly bigint[]): string[] {
  const out = siblings.map((s) => s.toString());
  while (out.length < MAX_TREE_DEPTH) out.push('0');
  return out;
}

function makeWithdrawInput(opts: {
  existingValue: bigint;
  withdrawnValue: bigint;
  label?: bigint;
  existingNullifier?: bigint;
  existingSecret?: bigint;
  newNullifier?: bigint;
  newSecret?: bigint;
  context?: bigint;
  aspEnabled?: bigint;
  extraSiblingsZero?: boolean;
} ): Record<string, unknown> {
  const label = opts.label ?? 777n;
  const existingNullifier = opts.existingNullifier ?? 1001n;
  const existingSecret = opts.existingSecret ?? 1002n;
  const newNullifier = opts.newNullifier ?? 2001n;
  const newSecret = opts.newSecret ?? 2002n;
  const existingPre = precommitment(existingNullifier, existingSecret);
  const existingComm = commitment(opts.existingValue, label, existingPre);

  const stateTree = new LeanImt();
  stateTree.insert(existingComm);
  stateTree.insert(commitment(50n, 888n, precommitment(3001n, 3002n)));
  const sp = stateTree.path(0);

  const aspEnabled = opts.aspEnabled ?? 0n;
  let aspRoot = 0n;
  let aspDepth = 0;
  let aspSiblings = Array<string>(MAX_TREE_DEPTH).fill('0');
  let aspIndex = 0n;
  if (aspEnabled === 1n) {
    const aspTree = new LeanImt();
    aspTree.insert(label);
    aspTree.insert(888n);
    const ap = aspTree.path(0);
    aspRoot = aspTree.root();
    aspDepth = aspTree.depth;
    aspSiblings = pad32(ap.siblings);
    aspIndex = BigInt(ap.index);
  }

  return {
    withdrawnValue: opts.withdrawnValue.toString(),
    stateRoot: stateTree.root().toString(),
    stateTreeDepth: stateTree.depth.toString(),
    aspEnabled: aspEnabled.toString(),
    ASPRoot: aspRoot.toString(),
    ASPTreeDepth: aspDepth.toString(),
    context: (opts.context ?? 424242n).toString(),
    label: label.toString(),
    existingValue: opts.existingValue.toString(),
    existingNullifier: existingNullifier.toString(),
    existingSecret: existingSecret.toString(),
    newNullifier: newNullifier.toString(),
    newSecret: newSecret.toString(),
    stateSiblings: pad32(sp.siblings),
    stateIndex: sp.index.toString(),
    ASPSiblings: aspSiblings,
    ASPIndex: aspIndex.toString(),
  };
}

describe.skipIf(!HAVE_WASM)('ZK04 Withdraw(32) value conservation, range checks, and signal constraints', () => {
  const MAX_VAL = VALUE_LIMIT - 1n;

  it('rejects value-conservation wrap-around and >= 2^128 overflows in witness generation', async () => {
    // Underflow wrap: existingValue=100, withdrawnValue=101 -> remainder wraps mod P (~P-1 >= 2^128)
    expect(await rejects(art.withdrawWasm, makeWithdrawInput({ existingValue: 100n, withdrawnValue: 101n }))).toBe(true);
    expect(await rejects(art.withdrawWasm, makeWithdrawInput({ existingValue: 1n, withdrawnValue: MAX_VAL }))).toBe(true);

    // withdrawnValue = 2^128 rejected even if existingValue == 2^128 (Num2Bits(128) on withdrawnValue)
    expect(
      await rejects(art.withdrawWasm, makeWithdrawInput({ existingValue: VALUE_LIMIT, withdrawnValue: VALUE_LIMIT })),
    ).toBe(true);

    // existingValue = 2^128 rejected even when remaining value fits in 128 bits
    expect(
      await rejects(art.withdrawWasm, makeWithdrawInput({ existingValue: VALUE_LIMIT, withdrawnValue: 1n })),
    ).toBe(true);

    // Reused nullifier rejected
    expect(
      await rejects(
        art.withdrawWasm,
        makeWithdrawInput({
          existingValue: 100n,
          withdrawnValue: 40n,
          existingNullifier: 5555n,
          newNullifier: 5555n,
        }),
      ),
    ).toBe(true);

    // Non-boolean aspEnabled=2 rejected
    expect(
      await rejects(art.withdrawWasm, {
        ...makeWithdrawInput({ existingValue: 100n, withdrawnValue: 40n }),
        aspEnabled: '2',
      }),
    ).toBe(true);

    // Wrong label breaks commitment preimage
    expect(
      await rejects(art.withdrawWasm, {
        ...makeWithdrawInput({ existingValue: 100n, withdrawnValue: 40n }),
        label: '999',
      }),
    ).toBe(true);

    // Invalid state sibling / wrong stateRoot rejected
    const badSib = makeWithdrawInput({ existingValue: 100n, withdrawnValue: 40n });
    (badSib['stateSiblings'] as string[])[0] = '12345';
    expect(await rejects(art.withdrawWasm, badSib)).toBe(true);

    // Valid exact 2^128 - 1 partial witness succeeds and computes exact remainder commitment
    const maxInput = makeWithdrawInput({ existingValue: MAX_VAL, withdrawnValue: 1n });
    const w = await witness(art.withdrawWasm, maxInput);
    const expectedChange = commitment(MAX_VAL - 1n, 777n, precommitment(2001n, 2002n));
    expect(w[1]).toBe(expectedChange);
    expect(w[3]).toBe(1n);
  });

  it('rejects non-canonical aspEnabled=0 ASP mutations and binds real Groth16 proof signals strictly', async () => {
    if (!HAVE_ZKEY) return;
    const vk = loadJson(art.withdrawVkey);

    // 1. Prove exact max boundary (2^128 - 1 partial withdraw leaving 2^128 - 2)
    const maxIn = makeWithdrawInput({ existingValue: MAX_VAL, withdrawnValue: 1n, context: 111n });
    const p1 = await snarkjs.groth16.fullProve(maxIn, art.withdrawWasm, art.withdrawZkey);
    expect(await snarkjs.groth16.verify(vk, p1.publicSignals, p1.proof)).toBe(true);

    // 2. Prove different context on a second note and verify splicing fails
    const otherIn = makeWithdrawInput({ existingValue: 500n, withdrawnValue: 200n, context: 222n, existingNullifier: 9001n });
    const p2 = await snarkjs.groth16.fullProve(otherIn, art.withdrawWasm, art.withdrawZkey);
    expect(await snarkjs.groth16.verify(vk, p2.publicSignals, p2.proof)).toBe(true);

    for (const part of ['pi_a', 'pi_b', 'pi_c'] as const) {
      const spliced = { ...p1.proof, [part]: p2.proof[part] };
      expect(await snarkjs.groth16.verify(vk, p1.publicSignals, spliced)).toBe(false);
    }

    // 3. Reject every non-canonical >= P public signal replacement (must not accept aliased mod P signal)
    for (let idx = 0; idx < p1.publicSignals.length; idx++) {
      const aliased = [...p1.publicSignals];
      aliased[idx] = (BigInt(aliased[idx]!) + SNARK_SCALAR_FIELD).toString();
      expect(await snarkjs.groth16.verify(vk, aliased, p1.proof)).toBe(false);

      const atModulus = [...p1.publicSignals];
      atModulus[idx] = SNARK_SCALAR_FIELD.toString();
      expect(await snarkjs.groth16.verify(vk, atModulus, p1.proof)).toBe(false);
    }

    // 4. Reject stray non-zero ASPRoot / ASPTreeDepth when aspEnabled = 0
    for (const signalIndex of [6, 7]) {
      const stray = [...p1.publicSignals];
      stray[signalIndex] = '1';
      expect(await snarkjs.groth16.verify(vk, stray, p1.proof)).toBe(false);
    }
  }, 60_000);
});
