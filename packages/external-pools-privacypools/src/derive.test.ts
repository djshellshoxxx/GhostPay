import { describe, expect, it } from 'vitest';
import { makeSeed } from '@ghostpay/external-pools';
import type { SecretBox } from '@ghostpay/secret-box';
import { PP_HKDF_INFO, withEntropy, withEntropyAsync } from './derive.js';

describe('derive entropy lifecycle and zeroization hardening', () => {
  it('rejects async / thenable callbacks in withEntropy and still wipes the entropy buffer without unhandled rejections', async () => {
    const seed = makeSeed(11);
    const leaked: Uint8Array[] = [];
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      expect(() =>
        withEntropy(seed, (e) => {
          leaked.push(e);
          return Promise.reject(new Error('late async failure'));
        }),
      ).toThrow(/promise|async/i);

      expect(leaked[0]).toEqual(new Uint8Array(16));

      // Custom throwing thenable must also fail closed and wipe buffer
      const weirdThenable = {
        then: (): never => {
          throw new Error('throwing then');
        },
      };
      expect(() =>
        withEntropy(seed, (e) => {
          leaked.push(e);
          return weirdThenable;
        }),
      ).toThrow(/promise|async/i);
      expect(leaked[1]).toEqual(new Uint8Array(16));

      await new Promise((r) => setTimeout(r, 20));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('withEntropyAsync preserves distinct non-zero entropy across awaits and wipes on both resolve and reject', async () => {
    const seed = makeSeed(14);
    let captured: Uint8Array | undefined;
    const out = await withEntropyAsync(seed, async (e) => {
      captured = e;
      await new Promise((r) => setTimeout(r, 5));
      expect(e.some((b) => b !== 0)).toBe(true);
      return Buffer.from(e).toString('hex');
    });
    expect(out).toMatch(/^[0-9a-f]{32}$/);
    expect(captured).toEqual(new Uint8Array(16));

    let capturedErr: Uint8Array | undefined;
    await expect(
      withEntropyAsync(seed, async (e) => {
        capturedErr = e;
        await Promise.resolve();
        throw new Error('async boom');
      }),
    ).rejects.toThrow('async boom');
    expect(capturedErr).toEqual(new Uint8Array(16));
  });

  it('wipes derived entropy via intrinsic TypedArray.prototype.fill even if callback overrides e.fill', () => {
    const seed = makeSeed(12);
    let captured: Uint8Array | undefined;
    withEntropy(seed, (e) => {
      captured = e;
      Object.defineProperty(e, 'fill', { value: () => e });
    });
    expect(captured).toEqual(new Uint8Array(16));
  });

  it('rejects malformed seeds, SharedArrayBuffer-backed seeds, and empty or non-string HKDF info', () => {
    const seed = makeSeed(13);
    expect(() => withEntropy(seed, () => 1, '')).toThrow(/info/i);
    expect(() => withEntropy(seed, () => 1, 123 as unknown as string)).toThrow(/info/i);
    expect(() => withEntropy(null as unknown as SecretBox, () => 1)).toThrow(/SecretBox|seed/i);

    const sab = new SharedArrayBuffer(32);
    const sabView = new Uint8Array(sab).fill(7);
    const fakeSabSeed = {
      use: (fn: (s: Uint8Array) => unknown) => fn(sabView),
    } as unknown as SecretBox;
    expect(() => withEntropy(fakeSabSeed, () => 1)).toThrow(/SharedArrayBuffer/i);

    const fakeEmptySeed = {
      use: (fn: (s: Uint8Array) => unknown) => fn(new Uint8Array(0)),
    } as unknown as SecretBox;
    expect(() => withEntropy(fakeEmptySeed, () => 1)).toThrow(/non-empty|seed/i);

    expect(PP_HKDF_INFO).toBe('ghostpay/ext-pools/privacy-pools/v1');
  });
});
