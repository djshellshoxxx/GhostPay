/**
 * Tests for the in-memory SecretHandle registry.
 * Licence: UNLICENSED (GhostPay).
 */
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { createHandleRegistry } from './handles.js';

describe('createHandleRegistry', () => {
  it('rejects invalid maxLive', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, Infinity]) {
      expect(() => createHandleRegistry(bad)).toThrow(RangeError);
    }
    expect(() => createHandleRegistry('3' as unknown as number)).toThrow(RangeError);
  });

  it('issues and resolves by identity and kind', () => {
    const r = createHandleRegistry(4);
    const secret = { s: 1 };
    const h = r.issue('artifact', secret);
    expect(h).toBeDefined();
    expect(r.size).toBe(1);
    expect(r.resolve<typeof secret>(h, 'artifact')).toBe(secret);
    expect(r.resolve(h, 'grant')).toBeUndefined();
  });

  it('resolves nothing for non-objects, forged objects and foreign registries', () => {
    const r1 = createHandleRegistry(2);
    const r2 = createHandleRegistry(2);
    const h = r1.issue('grant', 'x');
    for (const v of [undefined, null, 1, 'x', true, Symbol('s'), {}, [], () => 1, Object.create(null)]) {
      expect(r1.resolve(v, 'grant')).toBeUndefined();
      expect(r1.dispose(v)).toBe(false);
    }
    expect(r2.resolve(h, 'grant')).toBeUndefined();
    expect(r2.dispose(h)).toBe(false);
    expect(r1.resolve(h, 'grant')).toBe('x');
  });

  it('is not serializable or coercible', () => {
    const r = createHandleRegistry(2);
    const h = r.issue('passphrase', 'topsecret')!;
    expect(() => JSON.stringify(h)).toThrow(TypeError);
    expect(() => JSON.stringify({ h })).toThrow('SecretHandle is not serializable');
    expect(() => String(h as unknown)).toThrow(TypeError);
    expect(() => `${h as unknown as string}`).toThrow('SecretHandle is not serializable');
    expect(() => Number(h)).toThrow(TypeError);
  });

  it('is frozen, null-prototype, and exposes no keys', () => {
    const r = createHandleRegistry(2);
    const h = r.issue('artifact', 'v')! as unknown as object;
    expect(Object.isFrozen(h)).toBe(true);
    expect(Object.getPrototypeOf(h)).toBeNull();
    expect(Object.keys(h)).toEqual([]);
    expect(Object.getOwnPropertyNames(h)).toEqual(['toJSON']);
    const d = Object.getOwnPropertyDescriptor(h, 'toJSON')!;
    expect(d.enumerable).toBe(false);
    expect(d.writable).toBe(false);
    expect(d.configurable).toBe(false);
  });

  it('structuredClone yields an object that does not resolve', () => {
    const r = createHandleRegistry(2);
    const h = r.issue('artifact', 'v')!;
    const clone = structuredClone(h);
    expect(r.resolve(clone, 'artifact')).toBeUndefined();
    expect(r.dispose(clone)).toBe(false);
    expect(r.size).toBe(1);
  });

  it('inspect output contains no value', () => {
    const r = createHandleRegistry(2);
    const h = r.issue('passphrase', 'hunter2-secret')!;
    const out = inspect(h, { showHidden: true, depth: 5 });
    expect(out).toBe('SecretHandle {}');
    expect(out).not.toContain('hunter2');
  });

  it('dispose is idempotent and runs onDispose exactly once', () => {
    const r = createHandleRegistry(2);
    const cb = vi.fn();
    const v = { k: 1 };
    const h = r.issue('signing-key', v, cb)!;
    expect(r.dispose(h)).toBe(true);
    expect(r.dispose(h)).toBe(false);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(v);
    expect(r.resolve(h, 'signing-key')).toBeUndefined();
    expect(r.size).toBe(0);
  });

  it('swallows onDispose exceptions and still removes the entry', () => {
    const r = createHandleRegistry(2);
    const h = r.issue('artifact', 1, () => {
      throw new Error('boom');
    })!;
    expect(r.dispose(h)).toBe(true);
    expect(r.size).toBe(0);
    expect(r.resolve(h, 'artifact')).toBeUndefined();
  });

  it('disposeWhere and disposeAll return counts', () => {
    const r = createHandleRegistry(8);
    const cb = vi.fn();
    const a = r.issue('artifact', 1, cb)!;
    r.issue('artifact', 2, cb);
    r.issue('grant', 3, cb);
    r.issue('passphrase', 4);
    expect(r.disposeWhere((k, v) => k === 'artifact' && v === 2)).toBe(1);
    expect(r.size).toBe(3);
    expect(r.disposeWhere((k) => k === 'artifact')).toBe(1);
    expect(r.resolve(a, 'artifact')).toBeUndefined();
    expect(r.disposeWhere(() => false)).toBe(0);
    expect(r.disposeAll()).toBe(2);
    expect(r.size).toBe(0);
    expect(r.disposeAll()).toBe(0);
    expect(cb).toHaveBeenCalledTimes(3);
  });

  it('enforces maxLive and recovers after dispose', () => {
    const r = createHandleRegistry(2);
    const a = r.issue('artifact', 1)!;
    expect(r.issue('artifact', 2)).toBeDefined();
    expect(r.issue('artifact', 3)).toBeUndefined();
    expect(r.size).toBe(2);
    r.dispose(a);
    expect(r.issue('artifact', 4)).toBeDefined();
    expect(r.issue('artifact', 5)).toBeUndefined();
  });

  it('distinct handles for the same value', () => {
    const r = createHandleRegistry(3);
    const v = {};
    const a = r.issue('artifact', v);
    const b = r.issue('artifact', v);
    expect(a).not.toBe(b);
    r.dispose(a);
    expect(r.resolve(b, 'artifact')).toBe(v);
  });
});

describe('review packet 7: re-entrant disposal', () => {
  it('disposeWhere skips entries a predicate already disposed, so onDispose runs once', () => {
    const r = createHandleRegistry(8);
    const disposed: string[] = [];
    const a = r.issue('grant', 'a', (v) => disposed.push(v));
    const b = r.issue('grant', 'b', (v) => disposed.push(v));
    expect(a && b).toBeTruthy();
    const n = r.disposeWhere((_kind, value) => {
      if (value === 'a') r.dispose(b);
      return true;
    });
    expect(disposed.sort()).toEqual(['a', 'b']);
    expect(n).toBe(1);
    expect(r.size).toBe(0);
  });
});

describe('review packet 8: self-disposing predicate', () => {
  it('disposeWhere runs onDispose once when the predicate disposes the entry it is evaluating', () => {
    const r = createHandleRegistry(4);
    const onDispose = vi.fn();
    const a = r.issue('grant', 'a', onDispose);
    const n = r.disposeWhere(() => {
      r.dispose(a);
      return true;
    });
    expect(onDispose).toHaveBeenCalledTimes(1);
    expect(n).toBe(0);
    expect(r.resolve(a, 'grant')).toBeUndefined();
  });
});
