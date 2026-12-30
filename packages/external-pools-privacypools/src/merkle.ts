import { fail } from '@ghostpay/external-pools';
import { poseidonPerm } from '@zk-kit/poseidon-cipher';
import { assertFieldElement } from './validate.js';

/** @returns circomlib `Poseidon(2)`, the node hash of the pool's state tree and of the association set tree. */
export function poseidon2(a: bigint, b: bigint): bigint {
  assertFieldElement(a, 'poseidon2 left');
  assertFieldElement(b, 'poseidon2 right');
  const out = poseidonPerm([0n, a, b])[0];
  if (out === undefined) return fail('INVALID_INPUT', 'poseidon returned no output');
  return out;
}

/**
 * Root of a lean incremental Merkle tree (zk-kit `LeanIMT`, as `State.sol` and the circuits use it): a node without a
 * right sibling moves up unchanged. Zero for no leaves. Lets a leaf list from an untrusted source be compared with a
 * root read from chain without loading the SDK.
 */
export function leanImtRoot(leaves: readonly bigint[]): bigint {
  let level = leaves.map((l) => assertFieldElement(l, 'leaf'));
  while (level.length > 1) {
    const next: bigint[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const right = level[i + 1];
      next.push(right === undefined ? level[i]! : poseidon2(level[i]!, right));
    }
    level = next;
  }
  return level[0] ?? 0n;
}
