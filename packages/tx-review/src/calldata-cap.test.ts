import { describe, expect, it } from 'vitest';
import { decodeTx } from './decode.js';

describe('decodeTx calldata length cap', () => {
  it('rejects oversized calldata before regex matching or ABI decode', () => {
    const oversized = `0x${'00'.repeat(65_537)}`;
    expect(oversized.length).toBeGreaterThan(131_074);
    expect(
      decodeTx({
        chainId: 11155111,
        to: '0x00000000000000000000000000000000000000aa',
        value: 0n,
        data: oversized,
      }),
    ).toEqual({ kind: 'unknown', reason: 'MALFORMED_CALLDATA' });
  });
});
