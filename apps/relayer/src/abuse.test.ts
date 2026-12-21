import { describe, expect, it } from 'vitest';
import { FailureBudgets } from './abuse.js';
import { KeyHasher } from './limiter.js';

describe('FailureBudgets', () => {
  it('charges both owner and destination and expires strikes at the window boundary', () => {
    let now = 0;
    const hasher = new KeyHasher(10_000, () => now, (n) => Buffer.alloc(n, 1));
    const budgets = new FailureBudgets({ ownerMax: 1, destinationMax: 2, windowMs: 1_000, maxKeys: 8 }, hasher, () => now);

    expect(budgets.check('owner-a', 'dest-a')).toEqual({ ok: true });
    budgets.record('owner-a', 'dest-a');
    expect(budgets.check('owner-a', 'dest-b')).toEqual({ ok: false, retryAfterSeconds: 1 });
    expect(budgets.check('owner-b', 'dest-a')).toEqual({ ok: true });
    budgets.record('owner-b', 'dest-a');
    expect(budgets.check('owner-b', 'dest-a')).toEqual({ ok: false, retryAfterSeconds: 1 });

    now = 1_000;
    expect(budgets.check('owner-a', 'dest-a')).toEqual({ ok: true });
  });

  it('bounds owner and destination keys with LRU eviction', () => {
    const now = 0;
    const hasher = new KeyHasher(10_000, () => now, (n) => Buffer.alloc(n, 2));
    const budgets = new FailureBudgets({ ownerMax: 1, destinationMax: 1, windowMs: 1_000, maxKeys: 1 }, hasher, () => now);
    budgets.record('owner-a', 'dest-a');
    budgets.record('owner-b', 'dest-b'); // evicts both older hashed keys
    expect(budgets.check('owner-b', 'dest-b')).toEqual({ ok: false, retryAfterSeconds: 1 });
    expect(budgets.check('owner-a', 'dest-a')).toEqual({ ok: true });
  });

  it('destinationMax 0 disables the destination key (owner-only counter, spec 04)', () => {
    const now = 0;
    const hasher = new KeyHasher(10_000, () => now, (n) => Buffer.alloc(n, 3));
    const budgets = new FailureBudgets({ ownerMax: 3, destinationMax: 0, windowMs: 1_000, maxKeys: 8 }, hasher, () => now);
    for (const o of ['a', 'b', 'c', 'd']) budgets.record(`owner-${o}`, 'victim-dest');
    expect(budgets.check('owner-e', 'victim-dest')).toEqual({ ok: true });
    budgets.record('owner-a', 'x');
    budgets.record('owner-a', 'y');
    expect(budgets.check('owner-a', 'z')).toEqual({ ok: false, retryAfterSeconds: 1 });
  });

  it('drops hashed failure history when the key salt rotates', () => {
    let now = 0;
    let salt = 1;
    const hasher = new KeyHasher(100, () => now, (n) => Buffer.alloc(n, salt++));
    const budgets = new FailureBudgets({ ownerMax: 1, destinationMax: 1, windowMs: 10_000, maxKeys: 8 }, hasher, () => now);
    budgets.record('owner-a', 'dest-a');
    expect(budgets.check('owner-a', 'dest-a').ok).toBe(false);
    now = 100;
    hasher.refresh();
    expect(budgets.check('owner-a', 'dest-a')).toEqual({ ok: true });
  });

  it('clean check() lookups do not insert entries or evict struck owners from the LRU', () => {
    const now = 0;
    const hasher = new KeyHasher(10_000, () => now, (n) => Buffer.alloc(n, 4));
    const budgets = new FailureBudgets({ ownerMax: 1, destinationMax: 0, windowMs: 60_000, maxKeys: 2 }, hasher, () => now);
    budgets.record('owner-banned', 'dest-1');
    expect(budgets.check('owner-banned', 'dest-1')).toEqual({ ok: false, retryAfterSeconds: 60 });

    // Clean sweeps / checks across far more than maxKeys distinct owners must not evict the banned owner.
    for (let i = 0; i < 10; i += 1) {
      expect(budgets.check(`clean-owner-${i}`, `dest-${i}`)).toEqual({ ok: true });
    }
    expect(budgets.check('owner-banned', 'dest-1')).toEqual({ ok: false, retryAfterSeconds: 60 });
  });

  it('check() on a partially-struck owner does not promote its LRU rank to evict an older banned owner', () => {
    const now = 0;
    const hasher = new KeyHasher(10_000, () => now, (n) => Buffer.alloc(n, 5));
    const budgets = new FailureBudgets({ ownerMax: 2, destinationMax: 0, windowMs: 60_000, maxKeys: 2 }, hasher, () => now);
    budgets.record('owner-1', 'd'); // 1 strike (oldest)
    budgets.record('owner-2', 'd'); // 2 strikes -> banned (newer)
    budgets.record('owner-2', 'd');

    // Repeatedly checking owner-1 must not move owner-1 ahead of owner-2 in the LRU.
    for (let i = 0; i < 5; i += 1) {
      expect(budgets.check('owner-1', 'd')).toEqual({ ok: true });
    }
    // Recording one more struck owner should evict owner-1 (older), leaving owner-2 banned.
    budgets.record('owner-3', 'd');
    expect(budgets.check('owner-2', 'd')).toEqual({ ok: false, retryAfterSeconds: 60 });
  });

  it('expired strikes do not promote over active owners on check() and ownerMax 0 skips owner tracking', () => {
    let now = 0;
    const hasher = new KeyHasher(100_000, () => now, (n) => Buffer.alloc(n, 6));
    const budgets = new FailureBudgets({ ownerMax: 1, destinationMax: 0, windowMs: 1_000, maxKeys: 2 }, hasher, () => now);
    budgets.record('owner-expired', 'd-other');
    now = 500;
    budgets.record('owner-active', 'd-other');
    now = 1_000;
    expect(budgets.check('owner-expired', 'd-other')).toEqual({ ok: true });
    budgets.record('owner-new', 'd-other');
    expect(budgets.check('owner-active', 'd-other')).toEqual({ ok: false, retryAfterSeconds: 1 });
    expect(budgets.check('owner-new', 'd-other')).toEqual({ ok: false, retryAfterSeconds: 1 });

    const destOnly = new FailureBudgets({ ownerMax: 0, destinationMax: 1, windowMs: 1_000, maxKeys: 2 }, hasher, () => now);
    destOnly.record('owner-1', 'dest-1');
    expect(destOnly.check('owner-1', 'dest-2')).toEqual({ ok: true });
    expect(destOnly.check('owner-2', 'dest-1')).toEqual({ ok: false, retryAfterSeconds: 1 });
  });
});
