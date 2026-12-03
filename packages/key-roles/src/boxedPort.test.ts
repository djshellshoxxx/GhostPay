import { describe, expect, it } from 'vitest';
import { createBoxedKeyMaterial } from './boxedPort.js';
import { SECRET_ROLES } from './roles.js';
import { SCOPE, SIGN, SPEND, VIEW, allZero, boxed, fill } from './provider.testutil.js';

const input = (over: Record<string, unknown> = {}): never =>
  ({ spendingSecret: fill(0x11), viewingSecret: fill(0x22), signingSecret: fill(0x33), profileScope: SCOPE, ...over }) as never;

describe('boxed key material port', () => {
  it('validates scalars, scope and distinctness with fixed codes', () => {
    const code = (o: Record<string, unknown>): unknown => {
      const r = createBoxedKeyMaterial(input(o));
      return r.ok ? 'ok' : r.code;
    };
    expect(code({ spendingSecret: new Uint8Array(32) })).toBe('INVALID_INPUT');
    expect(code({ viewingSecret: new Uint8Array(31).fill(1) })).toBe('INVALID_INPUT');
    expect(code({ signingSecret: 'x' })).toBe('INVALID_INPUT');
    expect(code({ profileScope: 'Bad Scope' })).toBe('INVALID_INPUT');
    expect(code({ viewingSecret: fill(0x11) })).toBe('ROLE_KEY_REUSE');
    expect(code({ signingSecret: fill(0x22) })).toBe('ROLE_KEY_REUSE');
    expect(code({ signingSecret: fill(0x11) })).toBe('ROLE_KEY_REUSE');
    expect(createBoxedKeyMaterial(null as never)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(code({})).toBe('ok');
  });

  it('does not wipe caller-owned inputs and exposes copies of public keys', () => {
    const s = fill(0x11);
    const r = createBoxedKeyMaterial(input({ spendingSecret: s }));
    expect(r.ok).toBe(true);
    expect(s.every((b) => b === 0x11)).toBe(true);
    const port = boxed();
    const a = port.publicKey('spend') as Uint8Array;
    a.fill(0);
    expect(port.publicKey('spend')?.[0]).toBe(0x03);
    expect(port.publicKey('spend')).toHaveLength(33);
    expect(port.publicKey('identity-sign' as never)).toBeUndefined();
    expect(port.profileScope).toBe(SCOPE);
  });

  it('lends only the requested roles and wipes every temporary', () => {
    const port = boxed();
    let seen: Record<string, Uint8Array> = {};
    port.lend(['view'], (s) => {
      seen = { ...s };
      expect(Object.keys(s)).toEqual(['view']);
      expect(Array.from(s.view ?? [])).toEqual(Array.from(VIEW));
    });
    expect(allZero(seen.view as Uint8Array)).toBe(true);
    let both: Record<string, Uint8Array> = {};
    expect(() =>
      port.lend(['spend', 'invoice-sign'], (s) => {
        both = { ...s };
        expect(Array.from(s.spend ?? [])).toEqual(Array.from(SPEND));
        expect(Array.from(s['invoice-sign'] ?? [])).toEqual(Array.from(SIGN));
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(Object.values(both).every(allZero)).toBe(true);
  });

  it('rejects unknown, duplicate and non-array role requests', () => {
    const port = boxed();
    expect(() => port.lend(['view', 'view'], () => 1)).toThrow();
    expect(() => port.lend(['identity-sign' as never], () => 1)).toThrow();
    expect(() => port.lend('view' as never, () => 1)).toThrow();
  });

  it('keeps a monotonic epoch and bumps it on replace, lock and clear', () => {
    const port = boxed();
    expect(port.epoch()).toBe(1);
    expect(port.replace(input({ spendingSecret: fill(0x44) }))).toMatchObject({ ok: true });
    expect(port.epoch()).toBe(2);
    port.lock();
    expect(port.epoch()).toBe(3);
    port.clear();
    expect(port.epoch()).toBe(4);
  });

  it('refuses lend and public keys after lock/clear, and can be reinstalled by replace', () => {
    const port = boxed();
    port.lock();
    expect(() => port.lend(['view'], () => 1)).toThrow();
    for (const role of SECRET_ROLES) expect(port.publicKey(role)).toBeUndefined();
    port.lock();
    expect(port.replace(input())).toMatchObject({ ok: true });
    expect(port.lend(['view'], () => 7)).toBe(7);
  });

  it('replace is atomic: a bad replacement keeps the old keys usable and the epoch unchanged', () => {
    const port = boxed();
    const before = port.publicKey('spend');
    expect(port.replace(input({ signingSecret: new Uint8Array(32) }))).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(port.replace(input({ viewingSecret: fill(0x11) }))).toMatchObject({ ok: false, code: 'ROLE_KEY_REUSE' });
    expect(port.replace(input({ profileScope: 'other-scope' }))).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(port.epoch()).toBe(1);
    expect(port.publicKey('spend')).toEqual(before);
    expect(port.lend(['spend'], (s) => (s.spend as Uint8Array)[0])).toBe(0x11);
  });
});
