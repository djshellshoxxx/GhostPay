import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { PoolSdkError } from './errors.js';
import { MAX_TREE_DEPTH, SNARK_SCALAR_FIELD } from './field.js';
import { buildAspTree, verifyAspSet } from './asp.js';
import { poseidonT3 } from './poseidon.js';
import { PoolTree } from './tree.js';
import { POOL } from './fixtures.testutil.js';

describe('ZK03 Merkle membership, empty-sibling bit canonicalization, and ASP root checks', () => {
  it('propagates unbalanced rightmost leaf cleanly and canonicalizes empty-sibling index bit to 0', () => {
    const t = new PoolTree();
    // 3 leaves -> depth 2: left subtree hash(L0, L1), right subtree propagates L2 directly up
    t.insert(10n);
    t.insert(20n);
    t.insert(30n);
    expect(t.depth()).toBe(2);
    const p2 = t.proof(2);
    expect(p2.siblings).toEqual([0n, poseidonT3(10n, 20n), ...Array<bigint>(MAX_TREE_DEPTH - 2).fill(0n)]);
    // Level 0 has empty sibling=0 so bit 0 of leafIndex is 0; zk-kit compressed pathIndex is 1 (left sibling at active level 1)
    expect(p2.leafIndex).toBe(2);
    expect(p2.leafIndex & 1).toBe(0);
    expect(p2.pathIndex).toBe(1);

    // Independent root reconstruction along non-zero siblings
    let node = 30n;
    for (let l = 0; l < p2.siblings.length; l++) {
      const sib = p2.siblings[l]!;
      if (sib !== 0n) {
        node = (p2.leafIndex >> l) & 1 ? poseidonT3(sib, node) : poseidonT3(node, sib);
      }
    }
    expect(node).toBe(t.root());

    // Tree depth never exceeds MAX_TREE_DEPTH (32) and rejects out-of-range proof indices / non-field leaves
    expect(MAX_TREE_DEPTH).toBe(32);
    expect(() => t.insert(0n)).toThrow(PoolSdkError);
    expect(() => t.insert(SNARK_SCALAR_FIELD)).toThrow(PoolSdkError);
    expect(() => t.insert(-1n)).toThrow(PoolSdkError);
    expect(() => t.proof(-1)).toThrow(PoolSdkError);
    expect(() => t.proof(3)).toThrow(PoolSdkError);
  });

  it('recomputes ASP tree root, detects tampered root/version/chain/labels, and enforces field validity on labels', () => {
    const labels = [101n, 202n, 303n];
    const aspTree = buildAspTree(labels);
    const aspRoot = aspTree.root();
    expect(aspRoot).toBeGreaterThan(0n);

    const payload = {
      version: 1,
      pool: getAddress(POOL).toLowerCase(),
      chainId: 31337,
      labels: labels.map((l) => l.toString()),
      policy: 'allowlist',
      generatedAtBlock: 10,
    };

    const verified = verifyAspSet(JSON.stringify(payload), aspRoot);
    expect(verified.labels).toEqual(labels);
    expect(verified.set.pool).toBe(POOL);
    expect(verified.tree.root()).toBe(aspRoot);

    // Tampered expected root -> ASP_SET_MISMATCH
    expect(() => verifyAspSet(JSON.stringify(payload), aspRoot + 1n)).toThrowError(
      expect.objectContaining({ code: 'ASP_SET_MISMATCH' }),
    );

    // Non-JSON / wrong version / out-of-field label fail closed with ASP_SET_MISMATCH; non-testnet chainId throws WRONG_CHAIN
    expect(() => verifyAspSet('{bad json', aspRoot)).toThrowError(
      expect.objectContaining({ code: 'ASP_SET_MISMATCH' }),
    );
    expect(() =>
      verifyAspSet(JSON.stringify({ ...payload, version: 2 }), aspRoot),
    ).toThrowError(expect.objectContaining({ code: 'ASP_SET_MISMATCH' }));
    expect(() =>
      verifyAspSet(
        JSON.stringify({ ...payload, labels: [SNARK_SCALAR_FIELD.toString()] }),
        aspRoot,
      ),
    ).toThrowError(expect.objectContaining({ code: 'ASP_SET_MISMATCH' }));
    expect(() =>
      verifyAspSet(JSON.stringify({ ...payload, chainId: 1 }), aspRoot),
    ).toThrowError(expect.objectContaining({ code: 'WRONG_CHAIN' }));
  });
});
