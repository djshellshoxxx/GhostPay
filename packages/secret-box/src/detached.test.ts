import { describe, expect, it } from 'vitest';
import { SecretBox, wipe } from './secretBox.js';
import { withScope } from './scope.js';
import { SecretBoxError } from './secretBox.js';

const KEY = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);

/** Moves `b` out the way take()'s JSDoc recommends: a transfer detaches the sender's view. */
function transfer(b: Uint8Array): void {
  const { port1, port2 } = new MessageChannel();
  port1.postMessage(b, [b.buffer]);
  port1.close();
  port2.close();
}

describe('detached (transferred) buffers (R2-1)', () => {
  it('wipe() tolerates a transferred view and still zeroes every later buffer', () => {
    const sent = SecretBox.copyOf(KEY.slice()).take();
    transfer(sent);
    expect(sent.byteLength).toBe(0);
    const other = Uint8Array.of(9, 9, 9);
    expect(() => wipe(sent, other)).not.toThrow();
    expect(Array.from(other)).toEqual([0, 0, 0]);
  });

  it('wipe() zeroes buffers on both sides of a detached one', () => {
    const before = Uint8Array.of(1, 2);
    const sent = SecretBox.copyOf(KEY.slice()).take();
    transfer(sent);
    const after = Uint8Array.of(3, 4);
    wipe(before, sent, after);
    expect([...before, ...after]).toEqual([0, 0, 0, 0]);
  });

  it('withScope returns its result after track(take()) + transfer', () => {
    const box = SecretBox.copyOf(KEY.slice());
    const result = withScope((s) => {
      const b = s.track(box.take());
      transfer(b);
      return 'sent';
    });
    expect(result).toBe('sent');
  });

  it("use(fn) returns fn's value when fn transfers the lent copy", () => {
    const box = SecretBox.copyOf(KEY.slice());
    const result = box.use((k) => {
      transfer(k);
      return 'sent';
    });
    expect(result).toBe('sent');
  });

  it('seeded property: wipe zeroes every live buffer whatever positions are detached', () => {
    let s = 12345;
    const rnd = (): number => {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      return s >>> 16;
    };
    for (let round = 0; round < 40; round++) {
      const n = 1 + (rnd() % 6);
      const bufs = Array.from({ length: n }, () => Uint8Array.from({ length: 1 + (rnd() % 8) }, () => 1 + (rnd() % 255)));
      const live: Uint8Array[] = [];
      for (const b of bufs) {
        if (rnd() % 2 === 0) transfer(b);
        else live.push(b);
      }
      wipe(...bufs);
      for (const b of live) expect(b.every((x) => x === 0)).toBe(true);
    }
  });

  it('does NOT skip an out-of-bounds view of an attached resizable buffer (#2)', () => {
    // ES2024 resizable buffers are not in the ES2022 lib this workspace compiles against.
    const RabCtor = ArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => ArrayBuffer & { resize(n: number): void };
    const rab = new RabCtor(32, { maxByteLength: 64 });
    const v = new Uint8Array(rab, 0, 32).fill(0xab);
    rab.resize(16); // v is now out of bounds: byteLength reads 0 but the buffer is NOT detached
    const z = Uint8Array.of(2, 2, 2);
    expect(() => wipe(v, z)).toThrow(TypeError);
    expect([...z]).toEqual([0, 0, 0]);
    let err: unknown;
    try {
      withScope((sc) => {
        sc.track(v);
        return 'ok';
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SecretBoxError);
    expect((err as SecretBoxError).code).toBe('INVALID_INPUT');
  });

  it('zeroes a SharedArrayBuffer-backed view (#2)', () => {
    const v = new Uint8Array(new SharedArrayBuffer(4)).fill(7);
    wipe(v);
    expect([...v]).toEqual([0, 0, 0, 0]);
  });

  it('keeps zeroing after several bad entries and rethrows the first error (#4)', () => {
    const a = Uint8Array.of(1, 2);
    const z = Uint8Array.of(2, 2, 2);
    expect(() =>
      wipe(a, {} as unknown as Uint8Array, new Proxy(Uint8Array.of(5), {}) as unknown as Uint8Array, z),
    ).toThrow(TypeError);
    expect([...a]).toEqual([0, 0]);
    expect([...z]).toEqual([0, 0, 0]);
  });
});
