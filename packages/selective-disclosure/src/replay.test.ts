import { describe, expect, it } from 'vitest';
import { MemoryReplayStore, replayKey } from './replay.js';
import { taggedSha256, toHex } from './encoding.js';
import { CHALLENGE } from './testutil/fixtures.testutil.js';
import type { HexString } from './types.js';

const k = (n: number): HexString => `0x${n.toString(16).padStart(64, '0')}`;

describe('replayKey', () => {
  it('matches the specified construction and separates inputs', () => {
    const expected = toHex(
      taggedSha256(
        'GhostPay/sd/replay/v1\0',
        new TextEncoder().encode('ghostpay.sd.key-possession'),
        new Uint8Array([0]),
        new Uint8Array(32).fill(0xab),
        new TextEncoder().encode('aud'),
      ),
    );
    expect(replayKey('ghostpay.sd.key-possession', CHALLENGE, 'aud')).toBe(expected);
    expect(replayKey('ghostpay.sd.invoice-fields', CHALLENGE, 'aud')).not.toBe(expected);
    expect(replayKey('ghostpay.sd.key-possession', CHALLENGE, 'aud2')).not.toBe(expected);
    expect(replayKey('ghostpay.sd.key-possession', `0x${'cd'.repeat(32)}`, 'aud')).not.toBe(expected);
  });
});

describe('MemoryReplayStore', () => {
  it('consumes once', async () => {
    const s = new MemoryReplayStore(() => 100);
    expect(await s.consume(k(1), 200)).toBe('consumed');
    expect(await s.consume(k(1), 200)).toBe('already-consumed');
    expect(s.size).toBe(1);
  });
  it('is atomic under concurrency', async () => {
    const s = new MemoryReplayStore(() => 100);
    const r = await Promise.all([s.consume(k(1), 200), s.consume(k(1), 200)]);
    expect(r.filter((x) => x === 'consumed')).toHaveLength(1);
  });
  it('reports unavailable when full of unexpired keys and never evicts', async () => {
    const s = new MemoryReplayStore(() => 100, 2);
    await s.consume(k(1), 200);
    await s.consume(k(2), 200);
    expect(await s.consume(k(3), 200)).toBe('unavailable');
    expect(await s.consume(k(1), 200)).toBe('already-consumed');
  });
  it('prunes expired entries to make room and allows re-consume after expiry', async () => {
    let now = 100;
    const s = new MemoryReplayStore(() => now, 2);
    await s.consume(k(1), 150);
    await s.consume(k(2), 300);
    now = 150;
    expect(await s.consume(k(3), 300)).toBe('consumed');
    expect(await s.consume(k(2), 300)).toBe('already-consumed');
    expect(await s.consume(k(1), 400)).toBe('unavailable');
    now = 300;
    expect(await s.consume(k(1), 400)).toBe('consumed');
  });
  it('rejects bad capacity', () => {
    expect(() => new MemoryReplayStore(() => 0, 0)).toThrow(RangeError);
    expect(() => new MemoryReplayStore(() => 0, 1.5)).toThrow(RangeError);
  });
});

describe('MemoryReplayStore fail-closed (R5)', () => {
  it('expiresAtSec <= clock() -> unavailable and nothing stored', async () => {
    const s = new MemoryReplayStore(() => 100);
    expect(await s.consume(k(1), 100)).toBe('unavailable');
    expect(await s.consume(k(1), 99)).toBe('unavailable');
    expect(s.size).toBe(0);
  });
  it('millisecond clock vs seconds expiry -> unavailable', async () => {
    const s = new MemoryReplayStore(() => 1_800_000_000_000);
    expect(await s.consume(k(1), 1_800_000_600)).toBe('unavailable');
    expect(await s.consume(k(1), 1_800_000_600)).toBe('unavailable');
  });
  it.each([Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, 2 ** 53])('bad clock output %s -> unavailable', async (v) => {
    const s = new MemoryReplayStore(() => v);
    expect(await s.consume(k(1), 200)).toBe('unavailable');
    expect(s.size).toBe(0);
  });
  it('throwing clock -> unavailable', async () => {
    const s = new MemoryReplayStore(() => {
      throw new Error('x');
    });
    expect(await s.consume(k(1), 200)).toBe('unavailable');
  });
});
