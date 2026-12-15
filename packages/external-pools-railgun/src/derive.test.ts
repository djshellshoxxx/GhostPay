import { ExternalPoolError, makeSeed } from '@ghostpay/external-pools';
import { SecretBox } from '@ghostpay/secret-box';
import { describe, expect, it } from 'vitest';
import { RG_HKDF_INFO, withEntropy, withEntropyAsync } from './derive.js';
import { checkedAddress, cloneRegularUint8Array, isNonZeroAddress, parsePlainJsonObject } from './validate.js';

function syncCode(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (err) {
    if (err instanceof ExternalPoolError) return err.code;
    return `RAW:${err instanceof Error ? err.name : typeof err}`;
  }
}

async function asyncCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'NO_THROW';
  } catch (err) {
    if (err instanceof ExternalPoolError) return err.code;
    return `RAW:${err instanceof Error ? err.name : typeof err}`;
  }
}

describe('railgun derive and buffer validation hardening', () => {
  it('rejects non-SecretBox/spoofed/disposed/Proxy seeds, non-function callbacks, and empty HKDF info', async () => {
    const seed = makeSeed(1);
    const disposed = makeSeed(9);
    disposed.dispose();
    const sabBox = { use: (fn: (s: Uint8Array) => unknown) => fn(new Uint8Array(new SharedArrayBuffer(32))) } as unknown as SecretBox;
    const proxiedSeed = new Proxy(seed, {});
    const throwingSeed = new Proxy(seed, { get() { throw new Error('boom'); } });

    for (const badSeed of [null as never, {} as never, sabBox, disposed, proxiedSeed, throwingSeed]) {
      expect(syncCode(() => withEntropy(badSeed, (e) => e.length))).toBe('INVALID_INPUT');
      expect(await asyncCode(() => withEntropyAsync(badSeed, (e) => Promise.resolve(e.length)))).toBe('INVALID_INPUT');
    }

    expect(syncCode(() => withEntropy(seed, null as never))).toBe('INVALID_INPUT');
    expect(await asyncCode(() => withEntropyAsync(seed, null as never))).toBe('INVALID_INPUT');
    expect(syncCode(() => withEntropy(seed, (e) => e.length, ''))).toBe('INVALID_INPUT');
    expect(await asyncCode(() => withEntropyAsync(seed, (e) => Promise.resolve(e.length), ''))).toBe('INVALID_INPUT');
  });

  it('cloneRegularUint8Array rejects SharedArrayBuffer, Proxy, revoked Proxy, detached ArrayBuffer, and non-Uint8Array values', () => {
    const ab = new ArrayBuffer(32);
    const detached = new Uint8Array(ab);
    structuredClone(ab, { transfer: [ab] });
    const rev = Proxy.revocable(new Uint8Array(16), {});
    rev.revoke();

    for (const badBuf of [
      new Uint8Array(new SharedArrayBuffer(32)),
      new Proxy(new Uint8Array(32), {}),
      rev.proxy,
      detached,
      new Int8Array(16),
      new Uint8Array(0),
    ]) {
      expect(syncCode(() => cloneRegularUint8Array(badBuf))).toBe('INVALID_INPUT');
    }
    expect(syncCode(() => checkedAddress(123, 'token'))).toBe('INVALID_INPUT');
    expect(syncCode(() => checkedAddress('not-an-addr', 'token'))).toBe('INVALID_INPUT');
    expect(syncCode(() => checkedAddress('0x036cbD53842c5426634e7929541eC2318f3dCF7e', 'token'))).toBe('INVALID_INPUT');
    expect(isNonZeroAddress(123)).toBe(false);
    expect(syncCode(() => parsePlainJsonObject('[]', ['v']))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlainJsonObject('123', ['v']))).toBe('INVALID_INPUT');
  });

  it('wipes derived entropy with intrinsic TypedArray fill even when Uint8Array.prototype.fill is poisoned', async () => {
    const originalDesc = Reflect.getOwnPropertyDescriptor(Uint8Array.prototype, 'fill');
    const seed2 = makeSeed(2);
    const seed3 = makeSeed(3);
    let leaked: Uint8Array | undefined;
    let asyncLeaked: Uint8Array | undefined;
    try {
      Reflect.defineProperty(Uint8Array.prototype, 'fill', {
        value: () => new Uint8Array(0),
        configurable: true,
        writable: true,
      });
      withEntropy(seed2, (e) => {
        leaked = e;
        expect(e.length).toBe(16);
      }, RG_HKDF_INFO);
      expect(Array.from(leaked ?? [])).toEqual(new Array(16).fill(0));

      await withEntropyAsync(seed3, (e) => {
        asyncLeaked = e;
        return Promise.resolve();
      }, RG_HKDF_INFO);
      expect(Array.from(asyncLeaked ?? [])).toEqual(new Array(16).fill(0));
    } finally {
      if (originalDesc !== undefined) Reflect.defineProperty(Uint8Array.prototype, 'fill', originalDesc);
    }
  });
});
