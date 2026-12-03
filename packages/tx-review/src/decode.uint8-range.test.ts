import { ghostPayRouterAbi } from '@ghostpay/chain-adapters';
import { decodeFunctionData } from 'viem';
import { describe, expect, it } from 'vitest';
import { buildTx, routerPayment } from './build.testutil.js';
import { decodeTx } from './decode.js';
import type { Hex } from './types.js';

/** Replaces head word `index` (0-based, after the 4-byte selector) of `data` with `word`. */
function setHeadWord(data: string, index: number, word: bigint): Hex {
  const start = 10 + index * 64;
  return `${data.slice(0, start)}${word.toString(16).padStart(64, '0')}${data.slice(start + 64)}` as Hex;
}

describe('decodeTx: out-of-range uint8 `v` in payERC20WithPermit', () => {
  const base = buildTx(routerPayment({ method: 'payERC20WithPermit' }));
  // payERC20WithPermit(token, stealth, gross, minNet, deadline, ephemeralKey, metadata, v, r, s): v is head word 7.
  const V_WORD = 7;

  it('the fixture puts v at head word 7', () => {
    const d = decodeFunctionData({ abi: ghostPayRouterAbi, data: base.data as Hex });
    expect(d.functionName).toBe('payERC20WithPermit');
    expect(BigInt(`0x${base.data.slice(10 + V_WORD * 64, 10 + (V_WORD + 1) * 64)}`)).toBe(BigInt(d.args?.[7] as number));
  });

  it.each([256n, 0x1bn | (1n << 8n), (1n << 53n) - 1n])('v word %s is non-canonical, not a throw', (v) => {
    const data = setHeadWord(base.data, V_WORD, v);
    let result: unknown;
    expect(() => {
      result = decodeTx({ ...base, data });
    }).not.toThrow();
    expect(result).toEqual({ kind: 'unknown', reason: 'NON_CANONICAL_CALLDATA' });
  });
});
