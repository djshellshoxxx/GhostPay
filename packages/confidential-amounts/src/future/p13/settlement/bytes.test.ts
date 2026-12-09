import { describe, expect, it } from 'vitest';
import { copyUint8, intrinsicUint8Length } from './bytes.js';

const code = (fn: () => unknown): string => {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? `raw:${(e as Error).name}`;
  }
};

describe('intrinsic Uint8Array reads', () => {
  it('reads the internal length of genuine Uint8Arrays, including subclasses and subarrays', () => {
    class Liar extends Uint8Array {
      public override get length(): number {
        return 1;
      }
    }
    expect(intrinsicUint8Length(new Uint8Array(7))).toBe(7);
    expect(intrinsicUint8Length(new Liar(9))).toBe(9);
    expect(intrinsicUint8Length(new Uint8Array(10).subarray(2, 5))).toBe(3);
    expect(intrinsicUint8Length(Buffer.from([1, 2, 3]))).toBe(3);
  });

  it('refuses everything that is not a genuine Uint8Array', () => {
    const reproto = Object.setPrototypeOf(new BigInt64Array(3), Uint8Array.prototype) as unknown;
    const floats = Object.setPrototypeOf(new Float64Array(2), Uint8Array.prototype) as unknown;
    const fake = Object.create(Uint8Array.prototype) as unknown;
    const proxy = new Proxy(new Uint8Array(4), {});
    for (const v of [reproto, floats, fake, proxy, new Uint16Array(2), new DataView(new ArrayBuffer(2)), [1, 2], null, 'ab', 3, undefined]) {
      expect(intrinsicUint8Length(v)).toBe(-1);
    }
  });

  it('copies through the typed-array path and bounds the length first', () => {
    let iterated = 0;
    class Spy extends Uint8Array {
      public override [Symbol.iterator](): ArrayIterator<number> {
        iterated += 1;
        return super[Symbol.iterator]();
      }
    }
    const src = new Spy([1, 2, 3]);
    const out = copyUint8(src, 1, 8, 'P13_RECORD_INVALID');
    expect([...out]).toEqual([1, 2, 3]);
    expect(out).not.toBe(src);
    expect(Object.getPrototypeOf(out)).toBe(Uint8Array.prototype);
    expect(iterated).toBe(0);
    expect(code(() => copyUint8(new Uint8Array(9), 1, 8, 'P13_RECORD_LIMIT'))).toBe('P13_RECORD_LIMIT');
    expect(code(() => copyUint8(new Uint8Array(0), 1, 8, 'P13_RECORD_INVALID'))).toBe('P13_RECORD_INVALID');
    expect(code(() => copyUint8(Object.setPrototypeOf(new BigInt64Array(1), Uint8Array.prototype), 1, 8, 'P13_INTERNAL'))).toBe('P13_INTERNAL');
  });

  it('treats a detached buffer as empty', () => {
    const a = new Uint8Array(4);
    structuredClone(a.buffer, { transfer: [a.buffer] });
    expect(intrinsicUint8Length(a)).toBe(0);
    expect(code(() => copyUint8(a, 1, 8, 'P13_RECORD_INVALID'))).toBe('P13_RECORD_INVALID');
  });
});
