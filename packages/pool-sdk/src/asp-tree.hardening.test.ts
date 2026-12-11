import { describe, expect, it } from 'vitest';
import { buildAspTree, PoolSdkError, PoolTree, verifyAspSet } from './index.js';

const POOL = '0x1111111111111111111111111111111111111111';

function sdkCode(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (err) {
    if (err instanceof PoolSdkError) return err.code;
    throw err;
  }
}

describe('verifyAspSet and PoolTree hardening', () => {
  const validLabels = [101n, 202n];
  const validRoot = buildAspTree(validLabels).root();

  it('rejects duplicate labels, non-integer/negative generatedAtBlock, and __proto__/constructor keys in verifyAspSet', () => {
    const dupJson = JSON.stringify({
      version: 1,
      pool: POOL,
      chainId: 31337,
      labels: ['101', '101'],
      policy: 'strict',
      generatedAtBlock: 10,
    });
    expect(sdkCode(() => verifyAspSet(dupJson, validRoot))).toBe('ASP_SET_MISMATCH');

    for (const badBlock of [-1, -0, 1.5, Number.MAX_SAFE_INTEGER + 1, null, '10']) {
      const json = JSON.stringify({
        version: 1,
        pool: POOL,
        chainId: 31337,
        labels: ['101', '202'],
        policy: 'strict',
        generatedAtBlock: Object.is(badBlock, -0) ? 0 : badBlock,
      }).replace('"generatedAtBlock":0', '"generatedAtBlock":-0');
      const rawJson = Object.is(badBlock, -0)
        ? `{"version":1,"pool":"${POOL}","chainId":31337,"labels":["101","202"],"policy":"strict","generatedAtBlock":-0}`
        : json;
      expect(sdkCode(() => verifyAspSet(rawJson, validRoot))).toBe('ASP_SET_MISMATCH');
    }

    expect(sdkCode(() => verifyAspSet(JSON.stringify({
      version: 1,
      pool: '0x0000000000000000000000000000000000000000',
      chainId: 31337,
      labels: ['101', '202'],
      policy: 'strict',
      generatedAtBlock: 10,
    }), validRoot))).toBe('ASP_SET_MISMATCH');

    for (const badJson of [
      `{"version":1,"pool":"${POOL}","chainId":31337,"labels":["101","202"],"policy":"strict","generatedAtBlock":10,"__proto__":{"polluted":true}}`,
      `{"version":1,"pool":"${POOL}","chainId":31337,"labels":["101","202"],"policy":"strict","generatedAtBlock":10,"constructor":{"prototype":{"x":1}}}`,
      `{"version":1,"pool":"${POOL}","chainId":31337,"labels":["101","202"],"policy":"strict","generatedAtBlock":NaN}`,
    ]) {
      expect(sdkCode(() => verifyAspSet(badJson, validRoot))).toBe('ASP_SET_MISMATCH');
    }
  });

  it('rejects duplicate label insertions in buildAspTree while keeping PoolTree.insert compatible', () => {
    expect(sdkCode(() => buildAspTree([12345n, 12345n]))).toBe('INVALID_INPUT');
    const tree = new PoolTree();
    tree.insert(12345n);
    tree.insert(12345n);
    expect(tree.size).toBe(2);
  });

  it('rejects adversarial JSON mutations in verifyAspSet across 500 seeded cases', () => {
    const base = verifyAspSet(
      JSON.stringify({ version: 1, pool: POOL, chainId: 31337, labels: ['101', '202'], policy: 'p', generatedAtBlock: 5 }),
      validRoot,
    );
    expect(base.labels).toEqual([101n, 202n]);
    for (let i = 0; i < 500; i++) {
      const mutated =
        i % 5 === 0
          ? JSON.stringify({ version: 1, pool: POOL, chainId: 31337, labels: ['101', '202', '101'], policy: 'p', generatedAtBlock: i })
          : i % 5 === 1
            ? JSON.stringify({ version: 1, pool: POOL, chainId: 31337, labels: ['0'], policy: 'p', generatedAtBlock: i })
            : i % 5 === 2
              ? JSON.stringify({ version: 1, pool: POOL, chainId: 31337, labels: ['101', '202'], policy: 'p', generatedAtBlock: -i - 1 })
              : i % 5 === 3
                ? JSON.stringify({ version: 1, pool: POOL, chainId: 31337, labels: ['101', '202'], policy: 'p', generatedAtBlock: i + 0.25 })
                : '{"version":1,"__proto__":1}';
      expect(sdkCode(() => verifyAspSet(mutated, validRoot))).toBe('ASP_SET_MISMATCH');
    }
  });
});
