import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  GhostPayCryptoError,
  NATIVE_TOKEN_ADDRESS,
  buildErc20Metadata,
  buildNativeMetadata,
  isZeroized,
  parseMetadata,
  secretScalarFromBytes,
  unsafeRevealSecret,
  zeroize,
} from './index.js';
import { assertAddress, strictHexToBytes } from './hex.js';
import { copyCanonicalBytes, isByteArray } from './secret.js';
import { numberToBytesBE } from '@noble/curves/utils.js';

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

function cryptoErrorCode(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (error) {
    return error instanceof GhostPayCryptoError
      ? error.code
      : `NON_CRYPTO:${error instanceof Error ? error.name : typeof error}`;
  }
}

describe('core-crypto hardening regressions', () => {
  it('parseMetadata rejects wrong-length strings in O(1) before hex regex scanning or slice allocation', () => {
    const cases = [
      '0x' + 'aa'.repeat(10_000_000),
      '0x' + 'zz'.repeat(1_000_000),
      '0x' + 'aa'.repeat(56),
      '0x' + 'aa'.repeat(58),
      '0x' + 'a'.repeat(113),
      '0x',
      '',
    ];

    for (const input of cases) {
      const sliceSpy = vi.spyOn(String.prototype, 'slice');
      const regexSpy = vi.spyOn(RegExp.prototype, 'test');
      let caught: unknown;
      let sliceCalls: number;
      let regexCalls: number;
      try {
        parseMetadata(input);
      } catch (error) {
        caught = error;
      } finally {
        sliceCalls = sliceSpy.mock.calls.length;
        regexCalls = regexSpy.mock.calls.length;
        sliceSpy.mockRestore();
        regexSpy.mockRestore();
      }
      expect(caught).toBeInstanceOf(GhostPayCryptoError);
      expect((caught as GhostPayCryptoError).code).toBe('INVALID_METADATA');
      expect(sliceCalls).toBe(0);
      expect(regexCalls).toBe(0);
    }

    const valid = buildNativeMetadata(0x42, 999n);
    const hex = `0x${Buffer.from(valid).toString('hex')}`;
    expect(parseMetadata(hex)).toEqual({
      viewTag: 0x42,
      kind: 'native',
      token: NATIVE_TOKEN_ADDRESS,
      netAmount: 999n,
    });
  });

  it('assertAddress and strictHexToBytes reject wrong-length or odd-length strings in O(1) before regex/cache allocation', () => {
    const hugeAddress = '0x' + 'aa'.repeat(1_000_000);
    const hugeOddHex = '0x' + 'a'.repeat(1_000_001);

    const addrRegexSpy = vi.spyOn(RegExp.prototype, 'test');
    let addrCaught: unknown;
    let addrRegexCalls: number;
    try {
      buildErc20Metadata(1, hugeAddress, 1n);
    } catch (error) {
      addrCaught = error;
    } finally {
      addrRegexCalls = addrRegexSpy.mock.calls.length;
      addrRegexSpy.mockRestore();
    }
    expect(addrCaught).toBeInstanceOf(GhostPayCryptoError);
    expect((addrCaught as GhostPayCryptoError).code).toBe('INVALID_ADDRESS');
    expect(addrRegexCalls).toBe(0);

    expect(cryptoErrorCode(() => assertAddress(hugeAddress, 'INVALID_ADDRESS'))).toBe('INVALID_ADDRESS');
    expect(cryptoErrorCode(() => assertAddress(null, 'INVALID_ADDRESS'))).toBe('INVALID_ADDRESS');

    const hexSliceSpy = vi.spyOn(String.prototype, 'slice');
    const hexRegexSpy = vi.spyOn(RegExp.prototype, 'test');
    let hexCaught: unknown;
    let hexSliceCalls: number;
    let hexRegexCalls: number;
    try {
      strictHexToBytes(hugeOddHex, 'INVALID_METADATA');
    } catch (error) {
      hexCaught = error;
    } finally {
      hexSliceCalls = hexSliceSpy.mock.calls.length;
      hexRegexCalls = hexRegexSpy.mock.calls.length;
      hexSliceSpy.mockRestore();
      hexRegexSpy.mockRestore();
    }
    expect(hexCaught).toBeInstanceOf(GhostPayCryptoError);
    expect((hexCaught as GhostPayCryptoError).code).toBe('INVALID_METADATA');
    expect(hexSliceCalls).toBe(0);
    expect(hexRegexCalls).toBe(0);
  });

  it('buildErc20Metadata and buildNativeMetadata isolate caller viewTag buffers from post-build mutation', () => {
    const tag = Uint8Array.of(0x7f);
    const erc20 = buildErc20Metadata(tag, USDC, 42n);
    const native = buildNativeMetadata(tag, 42n);
    tag[0] = 0x00;
    expect(erc20[0]).toBe(0x7f);
    expect(native[0]).toBe(0x7f);
  });

  it('isByteArray, copyCanonicalBytes, and secretScalarFromBytes fail closed on detached ArrayBuffer and revoked Proxy', () => {
    const ab32 = new ArrayBuffer(32);
    new Uint8Array(ab32).set(numberToBytesBE(42n, 32));
    const detached32 = new Uint8Array(ab32);
    structuredClone(ab32, { transfer: [ab32] });

    const ab0 = new ArrayBuffer(0);
    const detached0 = new Uint8Array(ab0);
    structuredClone(ab0, { transfer: [ab0] });

    const revBytes = Proxy.revocable(new Uint8Array(32).fill(1), {});
    revBytes.revoke();
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();

    expect(isByteArray(detached32)).toBe(false);
    expect(isByteArray(detached0)).toBe(false);
    expect(isByteArray(revBytes.proxy)).toBe(false);
    expect(isByteArray(revObj.proxy)).toBe(false);

    expect(copyCanonicalBytes(detached32, 32)).toBeNull();
    expect(copyCanonicalBytes(detached32, 0)).toBeNull();
    expect(copyCanonicalBytes(detached0, 0)).toBeNull();
    expect(copyCanonicalBytes(revBytes.proxy, 32)).toBeNull();

    for (const bad of [detached32, detached0, revBytes.proxy, revObj.proxy]) {
      expect(cryptoErrorCode(() => secretScalarFromBytes(bad as Uint8Array))).toBe('INVALID_SCALAR');
    }
  });

  it('zeroize resists detached buffers, revoked Proxies, non-Uint8Array values, and poisoned fill methods without skipping later secrets', () => {
    const ab = new ArrayBuffer(32);
    new Uint8Array(ab).fill(0xaa);
    const detached = new Uint8Array(ab);
    structuredClone(ab, { transfer: [ab] });

    const revBytes = Proxy.revocable(new Uint8Array(32).fill(0xbb), {});
    revBytes.revoke();
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();

    const poisoned = new Uint8Array(16).fill(0x55);
    Object.defineProperty(poisoned, 'fill', {
      configurable: true,
      value: () => {
        throw new Error('poisoned fill must not run');
      },
    });

    const sabView = new Uint8Array(new SharedArrayBuffer(8)).fill(0x33);
    const plainBytes = new Uint8Array(16).fill(0x77);
    const secret = secretScalarFromBytes(numberToBytesBE(123456789n, 32));
    const fakeWithThrow = {
      fill: () => {
        throw new Error('fake fill must not run');
      },
    };
    const int8 = new Int8Array(8).fill(9);

    expect(() =>
      zeroize(
        detached,
        revBytes.proxy,
        revObj.proxy as unknown as Uint8Array,
        null as unknown as Uint8Array,
        undefined as unknown as Uint8Array,
        fakeWithThrow as unknown as Uint8Array,
        int8 as unknown as Uint8Array,
        poisoned,
        sabView,
        plainBytes,
        secret,
      ),
    ).not.toThrow();

    expect(Array.from(poisoned).every((b) => b === 0)).toBe(true);
    expect(Array.from(sabView).every((b) => b === 0)).toBe(true);
    expect(Array.from(plainBytes).every((b) => b === 0)).toBe(true);
    expect(isZeroized(secret)).toBe(true);
    expect(cryptoErrorCode(() => unsafeRevealSecret(secret))).toBe('INVALID_SCALAR');
  });

  it('node:vm cross-realm 0-byte and non-empty detached ArrayBuffer views fail closed and zeroize safely', () => {
    const crossDetached0 = vm.runInNewContext(
      '(() => { const ab = new ArrayBuffer(0); const v = new Uint8Array(ab); ab.transfer(); return v; })()',
    ) as Uint8Array;
    const crossDetached32 = vm.runInNewContext(
      '(() => { const ab = new ArrayBuffer(32); const v = new Uint8Array(ab); v[31] = 42; ab.transfer(); return v; })()',
    ) as Uint8Array;
    const crossDetached16 = vm.runInNewContext(
      '(() => { const ab = new ArrayBuffer(16); const v = new Uint8Array(ab); v.fill(9); ab.transfer(); return v; })()',
    ) as Uint8Array;

    expect(crossDetached0 instanceof Uint8Array).toBe(false);
    expect(crossDetached32 instanceof Uint8Array).toBe(false);
    expect(crossDetached16 instanceof Uint8Array).toBe(false);

    for (const bad of [crossDetached0, crossDetached32, crossDetached16]) {
      expect(isByteArray(bad)).toBe(false);
      expect(isZeroized(bad)).toBe(false);
      expect(copyCanonicalBytes(bad, 0)).toBeNull();
      expect(copyCanonicalBytes(bad, 32)).toBeNull();
      expect(copyCanonicalBytes(bad, 16)).toBeNull();
      expect(() => secretScalarFromBytes(bad)).toThrow(GhostPayCryptoError);
      expect(cryptoErrorCode(() => secretScalarFromBytes(bad))).toBe('INVALID_SCALAR');
    }

    const plainBytes = new Uint8Array(16).fill(0x77);
    const secret = secretScalarFromBytes(numberToBytesBE(123456789n, 32));
    expect(() => zeroize(crossDetached0, crossDetached32, crossDetached16, plainBytes, secret)).not.toThrow();
    expect(Array.from(plainBytes).every((b) => b === 0)).toBe(true);
    expect(isZeroized(secret)).toBe(true);
    expect(cryptoErrorCode(() => unsafeRevealSecret(secret))).toBe('INVALID_SCALAR');
  });
});
