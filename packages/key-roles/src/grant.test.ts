import { describe, expect, it } from 'vitest';
import {
  isScopeId,
  parseDecimalMs,
  SCOPE_ID_RE,
  snapshotRecord,
  snapshotStringArray,
  validateGrant,
} from './grant.js';
import { LIMITS } from './roles.js';

function grant(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    role: 'invoice-sign',
    allowedPurposes: ['invoice.sign'],
    expiresAt: '1700000000000',
    profileScope: 'default',
    ...over,
  };
}

function expectRefusal(r: unknown, code: string): void {
  const x = r as { ok: boolean; code?: string };
  expect(x.ok).toBe(false);
  expect(x.code).toBe(code);
  expect(Object.keys(r as object).sort()).toEqual(['code', 'ok', 'retryable']);
}

describe('isScopeId', () => {
  it('accepts lowercase ids up to 64 chars', () => {
    for (const v of ['a', '0', 'default', 'a.b_c-d', 'a'.repeat(64)]) expect(isScopeId(v)).toBe(true);
  });
  it('rejects everything else', () => {
    for (const v of ['', 'A', '-a', '.a', '_a', 'a b', 'a/b', 'a'.repeat(65), 'a\n', 'é', 'a\u0000', 1, null, undefined, {}, ['a']]) {
      expect(isScopeId(v)).toBe(false);
    }
    expect(SCOPE_ID_RE.test('ok')).toBe(true);
  });
});

describe('parseDecimalMs', () => {
  it('parses canonical decimals', () => {
    expect(parseDecimalMs('0')).toBe(0);
    expect(parseDecimalMs('1')).toBe(1);
    expect(parseDecimalMs('1700000000000')).toBe(1_700_000_000_000);
    expect(parseDecimalMs('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
  });
  it('rejects non-canonical and unsafe values', () => {
    for (const v of ['9007199254740992', '9999999999999999', '0123', '00', '-1', '+1', '1.0', '1e3', ' 1', '1 ', '', '0x10', '12345678901234567', 'abc', '1_0']) {
      expect(parseDecimalMs(v), v).toBeUndefined();
    }
    for (const v of [1, 0, null, undefined, 1n, {}, ['1']]) expect(parseDecimalMs(v)).toBeUndefined();
  });
});

describe('snapshotRecord', () => {
  const keys = ['a', 'b'];
  it('copies plain and null-prototype objects', () => {
    const r = snapshotRecord({ a: 1, b: 2 }, keys);
    expect(r).toEqual({ a: 1, b: 2 });
    expect(Object.getPrototypeOf(r)).toBeNull();
    expect(snapshotRecord(Object.assign(Object.create(null) as object, { a: 1, b: 2 }), keys)).toBeDefined();
  });
  it('is not affected by later mutation of the source', () => {
    const src = { a: 1, b: 2 };
    const r = snapshotRecord(src, keys)!;
    src.a = 99;
    expect(r.a).toBe(1);
  });
  it('rejects wrong shapes', () => {
    for (const v of [null, undefined, 1, 'x', [], () => 1, { a: 1 }, { a: 1, b: 2, c: 3 }, { a: 1, c: 3 }]) {
      expect(snapshotRecord(v, keys)).toBeUndefined();
    }
  });
  it('rejects accessors, symbols, class instances, inherited prototypes and throwing proxies', () => {
    const acc = { a: 1 } as Record<string, unknown>;
    Object.defineProperty(acc, 'b', { get: () => 2, enumerable: true });
    expect(snapshotRecord(acc, keys)).toBeUndefined();
    expect(snapshotRecord({ a: 1, [Symbol('b')]: 2 }, keys)).toBeUndefined();
    class C {
      a = 1;
      b = 2;
    }
    expect(snapshotRecord(new C(), keys)).toBeUndefined();
    expect(snapshotRecord(Object.assign(Object.create({}) as object, { a: 1, b: 2 }), keys)).toBeUndefined();
    expect(snapshotRecord(new Proxy({ a: 1, b: 2 }, { ownKeys() { throw new Error('x'); } }), keys)).toBeUndefined();
    expect(snapshotRecord(new Proxy({ a: 1, b: 2 }, { getPrototypeOf() { throw new Error('x'); } }), keys)).toBeUndefined();
  });
  it('treats non-enumerable own data properties as present (reads descriptors, not enumeration)', () => {
    const o = { a: 1 };
    Object.defineProperty(o, 'b', { value: 2, enumerable: false });
    expect(snapshotRecord(o, keys)).toEqual({ a: 1, b: 2 });
  });
});

describe('snapshotStringArray', () => {
  it('copies dense string arrays', () => {
    const src = ['x', 'y'];
    const out = snapshotStringArray(src, 5)!;
    expect(out).toEqual(['x', 'y']);
    expect(out).not.toBe(src);
    expect(snapshotStringArray([], 0)).toEqual([]);
  });
  it('enforces max', () => {
    expect(snapshotStringArray(['a', 'b'], 1)).toBeUndefined();
    expect(snapshotStringArray(['a', 'b'], 2)).toEqual(['a', 'b']);
  });
  it('rejects non-arrays, subclasses, non-strings, holes, extra props, accessors, proxies', () => {
    for (const v of [null, undefined, 'ab', {}, { length: 0 }, new Set(['a']), [1], [null], [['a']]]) {
      expect(snapshotStringArray(v, 5)).toBeUndefined();
    }
    class A extends Array<string> {}
    expect(snapshotStringArray(A.from(['a']), 5)).toBeUndefined();
    expect(snapshotStringArray(new Array<string>(2), 5)).toBeUndefined();
    const sparse = ['a'];
    sparse[2] = 'c';
    expect(snapshotStringArray(sparse, 5)).toBeUndefined();
    expect(snapshotStringArray(Object.assign(['a'], { extra: 'x' }), 5)).toBeUndefined();
    const acc: string[] = [];
    Object.defineProperty(acc, '0', { get: () => 'a', enumerable: true });
    expect(snapshotStringArray(acc, 5)).toBeUndefined();
    expect(snapshotStringArray(new Proxy(['a'], { getOwnPropertyDescriptor() { throw new Error('x'); } }), 5)).toBeUndefined();
    expect(snapshotStringArray(new Proxy(['a'], { getPrototypeOf() { throw new Error('x'); } }), 5)).toBeUndefined();
    const r = Proxy.revocable(['a'], {});
    r.revoke();
    expect(snapshotStringArray(r.proxy, 5)).toBeUndefined();
  });
  it('a transparent proxy over a genuine array is read once as data', () => {
    expect(snapshotStringArray(new Proxy(['a'], {}), 5)).toEqual(['a']);
  });
});

describe('validateGrant', () => {
  it('accepts valid grants for every secret role and returns a frozen copy', () => {
    const cases: [string, string[]][] = [
      ['view', ['scan.check-announcement']],
      ['spend', ['sweep.verify-control']],
      ['invoice-sign', ['invoice.sign', 'receipt.sign']],
    ];
    for (const [role, allowedPurposes] of cases) {
      const input = grant({ role, allowedPurposes });
      const r = validateGrant(input);
      expect(r.ok, role).toBe(true);
      if (!r.ok) continue;
      expect(r.value).toEqual(input);
      expect(r.value).not.toBe(input);
      expect(Object.isFrozen(r.value)).toBe(true);
      expect(Object.isFrozen(r.value.allowedPurposes)).toBe(true);
      expect(r.value.allowedPurposes).not.toBe(allowedPurposes);
    }
  });

  it('accepts expiresAt 0 and max safe integer', () => {
    expect(validateGrant(grant({ expiresAt: '0' })).ok).toBe(true);
    expect(validateGrant(grant({ expiresAt: '9007199254740991' })).ok).toBe(true);
  });

  it('rejects expiresAt formats', () => {
    for (const expiresAt of ['9007199254740992', '0123', '', '-1', '1.5', '1e9', ' 1', 1700000000000, 1n, null, undefined]) {
      expectRefusal(validateGrant(grant({ expiresAt })), 'INVALID_GRANT');
    }
  });

  it('rejects bad profile scope', () => {
    for (const profileScope of ['', 'Default', '-x', 'a b', 5, null]) expectRefusal(validateGrant(grant({ profileScope })), 'INVALID_GRANT');
  });

  it('version handling', () => {
    expectRefusal(validateGrant(grant({ version: 2 })), 'UNSUPPORTED_VERSION');
    expectRefusal(validateGrant(grant({ version: 0 })), 'UNSUPPORTED_VERSION');
    expectRefusal(validateGrant(grant({ version: -1 })), 'UNSUPPORTED_VERSION');
    expectRefusal(validateGrant(grant({ version: '1' })), 'INVALID_GRANT');
    expectRefusal(validateGrant(grant({ version: 1.5 })), 'INVALID_GRANT');
    expectRefusal(validateGrant(grant({ version: NaN })), 'INVALID_GRANT');
    expectRefusal(validateGrant(grant({ version: null })), 'INVALID_GRANT');
  });

  it('role handling', () => {
    for (const role of ['identity-sign', 'device-auth', 'service-authorize']) {
      expectRefusal(validateGrant(grant({ role, allowedPurposes: ['invoice.sign'] })), 'ROLE_UNAVAILABLE');
    }
    for (const role of ['SPEND', ' spend', 'admin', '', 'constructor', '__proto__', 5, null, undefined]) {
      expectRefusal(validateGrant(grant({ role })), 'ROLE_UNKNOWN');
    }
  });

  it('purpose handling', () => {
    expectRefusal(validateGrant(grant({ allowedPurposes: [] })), 'INVALID_GRANT');
    expectRefusal(validateGrant(grant({ allowedPurposes: ['invoice.sign', 'invoice.sign'] })), 'INVALID_GRANT');
    expectRefusal(validateGrant(grant({ allowedPurposes: ['invoice.sign', 'sweep.verify-control'] })), 'PURPOSE_DENIED');
    expectRefusal(validateGrant(grant({ allowedPurposes: ['sweep.verify-control'] })), 'PURPOSE_DENIED');
    expectRefusal(validateGrant(grant({ role: 'view', allowedPurposes: ['invoice.sign'] })), 'PURPOSE_DENIED');
    expectRefusal(validateGrant(grant({ role: 'spend', allowedPurposes: ['scan.check-announcement'] })), 'PURPOSE_DENIED');
    expectRefusal(validateGrant(grant({ allowedPurposes: ['INVOICE.SIGN'] })), 'PURPOSE_DENIED');
    expectRefusal(validateGrant(grant({ allowedPurposes: ['constructor'] })), 'PURPOSE_DENIED');
    expectRefusal(validateGrant(grant({ allowedPurposes: 'invoice.sign' })), 'INVALID_GRANT');
    expectRefusal(validateGrant(grant({ allowedPurposes: [1] })), 'INVALID_GRANT');
  });

  it('33 purposes are refused as oversized (INVALID_GRANT) and 32 are processed', () => {
    const n = LIMITS.maxPurposesPerGrant;
    const many = Array.from({ length: n + 1 }, (_, i) => `p${i}`);
    expectRefusal(validateGrant(grant({ allowedPurposes: many })), 'INVALID_GRANT');
    // 32 distinct unknown purposes pass the size gate and fail the allowlist
    expectRefusal(validateGrant(grant({ allowedPurposes: many.slice(0, n) })), 'PURPOSE_DENIED');
  });

  it('sparse arrays, arrays with extra props, proxy arrays', () => {
    expectRefusal(validateGrant(grant({ allowedPurposes: new Array(1) })), 'INVALID_GRANT');
    expectRefusal(validateGrant(grant({ allowedPurposes: Object.assign(['invoice.sign'], { x: 1 }) })), 'INVALID_GRANT');
    const thrower = new Proxy(['invoice.sign'], { getOwnPropertyDescriptor() { throw new Error('x'); } });
    expectRefusal(validateGrant(grant({ allowedPurposes: thrower })), 'INVALID_GRANT');
  });

  it('record-level hostility', () => {
    for (const v of [null, undefined, 1, 'x', [], [grant()]]) expectRefusal(validateGrant(v), 'INVALID_GRANT');
    expectRefusal(validateGrant({ ...grant(), extra: 1 }), 'INVALID_GRANT');
    const noRole = grant();
    delete noRole.role;
    expectRefusal(validateGrant(noRole), 'INVALID_GRANT');
    const acc = grant();
    Object.defineProperty(acc, 'role', { get: () => 'view', enumerable: true });
    expectRefusal(validateGrant(acc), 'INVALID_GRANT');
    expectRefusal(validateGrant(new Proxy(grant(), { ownKeys() { throw new Error('x'); } })), 'INVALID_GRANT');
  });

  it('does not echo input and does not mutate it', () => {
    const input = grant({ role: 'SENTINEL' });
    const before = JSON.stringify(input);
    const r = validateGrant(input);
    expect(JSON.stringify(r)).not.toContain('SENTINEL');
    expect(JSON.stringify(input)).toBe(before);
  });
});
