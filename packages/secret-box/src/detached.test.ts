import { describe, expect, it } from 'vitest';
import { SecretBox, wipe } from './secretBox.js';
import { withScope } from './scope.js';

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
});
