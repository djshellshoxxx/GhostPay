import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseCompressedPoint } from '@ghostpay/core-crypto';
import { LIMITS } from './roles.js';
import { REFUSAL_CODES } from './result.js';
import {
  describeKey,
  describeSessionPublic,
  parseDescriptor,
  serializeDescriptor,
  validateDescriptor,
  validateDescriptorSet,
  verifyDescriptorKey,
  type KeyDescriptorV1,
} from './descriptor.js';

const ser = (d: KeyDescriptorV1): string => {
  const r = serializeDescriptor(d);
  if (!r.ok) throw new Error(r.code);
  return r.value;
};

const vectors = JSON.parse(
  readFileSync(new URL('../../../test-vectors/scheme1.json', import.meta.url), 'utf8'),
) as { vectors: Record<string, unknown>[] };

function collectKeys(): string[] {
  const found = new Set<string>();
  for (const v of vectors.vectors) {
    for (const val of Object.values(v)) {
      if (typeof val === 'string' && /^0x0[23][0-9a-f]{64}$/.test(val)) found.add(val.slice(2));
    }
  }
  return [...found];
}

export const POOL = collectKeys();
const [K1, K2, K3] = POOL as [string, string, string];
const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function desc(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    keyId: 'spend-1',
    role: 'spend',
    profileScope: 'default',
    publicFingerprint: `secp256k1:${K1}`,
    epoch: '1',
    ...over,
  };
}

function expectRefusal(r: unknown, code: string): void {
  const x = r as { ok: boolean; code?: string };
  expect(x.ok).toBe(false);
  expect(x.code).toBe(code);
  expect(Object.keys(r as object).sort()).toEqual(['code', 'ok', 'retryable']);
}

function offCurveX(): string {
  for (let i = 1; i < 1000; i++) {
    const hex = `02${i.toString(16).padStart(64, '0')}`;
    try {
      parseCompressedPoint(fromHex(hex));
    } catch {
      return hex;
    }
  }
  throw new Error('no off-curve x found');
}

describe('test pool', () => {
  it('has at least three distinct valid keys', () => {
    expect(POOL.length).toBeGreaterThanOrEqual(3);
    for (const k of POOL) expect(() => parseCompressedPoint(fromHex(k))).not.toThrow();
  });
});

describe('describeKey', () => {
  const base = { role: 'spend', publicKey: fromHex(K1), keyId: 'spend-1', profileScope: 'default', epoch: 1n };

  it('builds a frozen descriptor', () => {
    const r = describeKey(base);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({
      version: 1,
      keyId: 'spend-1',
      role: 'spend',
      profileScope: 'default',
      publicFingerprint: `secp256k1:${K1}`,
      epoch: '1',
    });
    expect(Object.isFrozen(r.value)).toBe(true);
    expect('personaScope' in r.value).toBe(false);
  });

  it('includes personaScope when given', () => {
    const r = describeKey({ ...base, personaScope: 'alice' });
    expect(r.ok && r.value.personaScope).toBe('alice');
    const u = describeKey({ ...base, personaScope: undefined } as never);
    expect(u.ok && 'personaScope' in u.value).toBe(false);
  });

  it('accepts number and bigint epochs', () => {
    const n = describeKey({ ...base, epoch: 7 });
    expect(n.ok && n.value.epoch).toBe('7');
    const m = describeKey({ ...base, epoch: 2n ** 64n - 1n });
    expect(m.ok && m.value.epoch).toBe('18446744073709551615');
    const z = describeKey({ ...base, epoch: 0 });
    expect(z.ok && z.value.epoch).toBe('0');
  });

  it('refuses bad epochs', () => {
    for (const epoch of [-1, 1.5, NaN, Infinity, 2 ** 53, -1n, 2n ** 64n]) {
      expectRefusal(describeKey({ ...base, epoch }), 'INVALID_DESCRIPTOR');
    }
    expectRefusal(describeKey({ ...base, epoch: '1' as unknown as number }), 'INVALID_INPUT');
  });

  it('refuses reserved, unknown and non-string roles', () => {
    for (const role of ['identity-sign', 'device-auth', 'service-authorize']) {
      expectRefusal(describeKey({ ...base, role }), 'ROLE_UNAVAILABLE');
    }
    for (const role of ['SPEND', ' spend', 'admin', 'constructor', 5, null, undefined]) {
      expectRefusal(describeKey({ ...base, role }), 'ROLE_UNKNOWN');
    }
  });

  it('refuses bad scope ids', () => {
    expectRefusal(describeKey({ ...base, keyId: 'Spend' }), 'INVALID_DESCRIPTOR');
    expectRefusal(describeKey({ ...base, keyId: '' }), 'INVALID_DESCRIPTOR');
    expectRefusal(describeKey({ ...base, profileScope: '-x' }), 'INVALID_DESCRIPTOR');
    expectRefusal(describeKey({ ...base, personaScope: 'A B' }), 'INVALID_DESCRIPTOR');
    expectRefusal(describeKey({ ...base, personaScope: 5 as unknown as string }), 'INVALID_DESCRIPTOR');
    expectRefusal(describeKey({ ...base, keyId: 'a'.repeat(65) }), 'INVALID_DESCRIPTOR');
  });

  it('refuses invalid points and non-bytes', () => {
    const bad: unknown[] = [
      fromHex(offCurveX()),
      new Uint8Array(33),
      new Uint8Array(65).fill(4),
      fromHex(K1).slice(0, 32),
      fromHex(`04${K1.slice(2)}`),
      'abc',
      null,
      [1, 2, 3],
    ];
    for (const publicKey of bad) {
      expectRefusal(describeKey({ ...base, publicKey: publicKey as Uint8Array }), 'INVALID_DESCRIPTOR');
    }
  });

  it('refuses hostile input objects without throwing', () => {
    const hostile = {
      get role(): string {
        throw new Error('boom');
      },
    };
    expectRefusal(describeKey(hostile as never), 'INVALID_INPUT');
    expectRefusal(describeKey(null as never), 'INVALID_INPUT');
  });

  it('does not alias the caller key buffer', () => {
    const key = fromHex(K1);
    const r = describeKey({ ...base, publicKey: key });
    key.fill(0);
    expect(r.ok && r.value.publicFingerprint).toBe(`secp256k1:${K1}`);
  });
});

describe('validateDescriptor', () => {
  it('accepts valid with and without personaScope and returns a frozen copy', () => {
    const input = desc();
    const r = validateDescriptor(input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).not.toBe(input);
    expect(Object.isFrozen(r.value)).toBe(true);
    const p = validateDescriptor(desc({ personaScope: 'p1' }));
    expect(p.ok && p.value.personaScope).toBe('p1');
  });

  it('accepts null-prototype records', () => {
    const o = Object.assign(Object.create(null) as object, desc());
    expect(validateDescriptor(o).ok).toBe(true);
  });

  it('does not mutate input', () => {
    const input = desc();
    const before = JSON.stringify(input);
    validateDescriptor(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  it('wrong versions', () => {
    expectRefusal(validateDescriptor(desc({ version: 2 })), 'UNSUPPORTED_VERSION');
    expectRefusal(validateDescriptor(desc({ version: 0 })), 'UNSUPPORTED_VERSION');
    expectRefusal(validateDescriptor(desc({ version: '1' })), 'INVALID_DESCRIPTOR');
    expectRefusal(validateDescriptor(desc({ version: 1.5 })), 'INVALID_DESCRIPTOR');
    expectRefusal(validateDescriptor(desc({ version: undefined })), 'INVALID_DESCRIPTOR');
  });

  it('unknown, extra and missing keys', () => {
    expectRefusal(validateDescriptor({ ...desc(), extra: 1 }), 'INVALID_DESCRIPTOR');
    const noEpoch = desc();
    delete noEpoch.epoch;
    expectRefusal(validateDescriptor(noEpoch), 'INVALID_DESCRIPTOR');
    const noKey = desc();
    delete noKey.keyId;
    expectRefusal(validateDescriptor({ ...noKey, personaScope: 'x' }), 'INVALID_DESCRIPTOR');
    expectRefusal(validateDescriptor({}), 'INVALID_DESCRIPTOR');
  });

  it('non-object inputs', () => {
    for (const v of [null, undefined, 1, 'x', true, [], [desc()], () => 1, Symbol('s'), 10n]) {
      expectRefusal(validateDescriptor(v), 'INVALID_DESCRIPTOR');
    }
  });

  it('accessors, proxies and non-plain prototypes', () => {
    const acc = desc();
    Object.defineProperty(acc, 'epoch', { get: () => '1', enumerable: true });
    expectRefusal(validateDescriptor(acc), 'INVALID_DESCRIPTOR');
    const thrower = new Proxy(desc(), {
      ownKeys() {
        throw new Error('x');
      },
    });
    expectRefusal(validateDescriptor(thrower), 'INVALID_DESCRIPTOR');
    const sym = desc();
    (sym as Record<symbol, unknown>)[Symbol('s')] = 1;
    expectRefusal(validateDescriptor(sym), 'INVALID_DESCRIPTOR');
    class D {
      version = 1;
    }
    expectRefusal(validateDescriptor(Object.assign(new D(), desc())), 'INVALID_DESCRIPTOR');
    expectRefusal(validateDescriptor(Object.assign(Object.create({ inherited: 1 }) as object, desc())), 'INVALID_DESCRIPTOR');
  });

  it('role errors', () => {
    expectRefusal(validateDescriptor(desc({ role: 'identity-sign' })), 'ROLE_UNAVAILABLE');
    expectRefusal(validateDescriptor(desc({ role: 'Spend' })), 'ROLE_UNKNOWN');
    expectRefusal(validateDescriptor(desc({ role: 3 })), 'ROLE_UNKNOWN');
  });

  it('scope ids', () => {
    expectRefusal(validateDescriptor(desc({ keyId: 'UP' })), 'INVALID_DESCRIPTOR');
    expectRefusal(validateDescriptor(desc({ profileScope: 5 })), 'INVALID_DESCRIPTOR');
    expectRefusal(validateDescriptor(desc({ personaScope: '' })), 'INVALID_DESCRIPTOR');
  });

  it('fingerprints', () => {
    const bad = [
      K1,
      `secp256k1:${K1.toUpperCase()}`,
      `SECP256K1:${K1}`,
      `secp256k1:0x${K1}`,
      `secp256k1:${K1.slice(2)}`,
      `secp256k1:${K1}00`,
      `secp256k1:04${K1.slice(2)}${K1.slice(2)}`.slice(0, 76),
      `secp256k1:${'00'.repeat(33)}`,
      `secp256k1:${offCurveX()}`,
      `ed25519:${K1}`,
      5,
      undefined,
      ` secp256k1:${K1}`,
    ];
    for (const publicFingerprint of bad) {
      expectRefusal(validateDescriptor(desc({ publicFingerprint })), 'INVALID_DESCRIPTOR');
    }
  });

  it('uppercase hex in the key portion is rejected even when only one digit differs', () => {
    const k = K1.replace(/[a-f]/, (c) => c.toUpperCase());
    if (k !== K1) expectRefusal(validateDescriptor(desc({ publicFingerprint: `secp256k1:${k}` })), 'INVALID_DESCRIPTOR');
  });

  it('epochs', () => {
    for (const epoch of ['', '01', '-1', '1.0', '1e3', ' 1', '1 ', '+1', '0x1', '18446744073709551616', '99999999999999999999', 1, 1n, null]) {
      expectRefusal(validateDescriptor(desc({ epoch })), 'INVALID_DESCRIPTOR');
    }
    for (const epoch of ['0', '1', '18446744073709551615', '9007199254740993']) {
      expect(validateDescriptor(desc({ epoch })).ok).toBe(true);
    }
  });
});

describe('serialize / parse', () => {
  it('is canonical (sorted keys, no whitespace) and round-trips', () => {
    const v = validateDescriptor(desc({ personaScope: 'p1' }));
    if (!v.ok) throw new Error('setup');
    const s = ser(v.value);
    expect(s).toBe(
      `{"epoch":"1","keyId":"spend-1","personaScope":"p1","profileScope":"default","publicFingerprint":"secp256k1:${K1}","role":"spend","version":1}`,
    );
    const p = parseDescriptor(s);
    expect(p.ok && p.value).toEqual(v.value);
    expect(p.ok && ser(p.value)).toBe(s);
  });

  it('parses non-canonical but valid JSON (whitespace/ordering) and re-serializes canonically', () => {
    const text = ` { "version" : 1, "role":"view","keyId":"view-2","profileScope":"default","publicFingerprint":"secp256k1:${K2}","epoch":"2" }\n`;
    const p = parseDescriptor(text);
    expect(p.ok).toBe(true);
    if (p.ok) expect(ser(p.value)).toBe(JSON.stringify(Object.fromEntries(Object.entries(p.value).sort(([a], [b]) => (a < b ? -1 : 1)))));
  });

  it('non-string -> INVALID_INPUT', () => {
    for (const v of [null, undefined, 1, {}, [], new Uint8Array(3)]) expectRefusal(parseDescriptor(v), 'INVALID_INPUT');
  });

  it('malformed -> INVALID_DESCRIPTOR', () => {
    for (const t of ['', 'null', '[]', '1', '{', '{"version":1}', 'not json', '{"a":1.5}', '﻿{}']) {
      expectRefusal(parseDescriptor(t), 'INVALID_DESCRIPTOR');
    }
  });

  it('duplicate keys and forbidden keys are rejected', () => {
    const s = ser(validateDescriptor(desc()).ok ? (validateDescriptor(desc()) as { value: KeyDescriptorV1 }).value : (null as never));
    // Insert members right after the top-level opening brace (explicit slice, not a string replace).
    expect(s.startsWith('{')).toBe(true);
    const withLeading = (members: string): string => `{${members},${s.slice(1)}`;
    expectRefusal(parseDescriptor(withLeading('"epoch":"2"')), 'INVALID_DESCRIPTOR');
    expectRefusal(parseDescriptor(withLeading('"__proto__":{}')), 'INVALID_DESCRIPTOR');
    expectRefusal(parseDescriptor(withLeading('"constructor":1')), 'INVALID_DESCRIPTOR');
    expectRefusal(parseDescriptor(withLeading('"personaScope":"a","personaScope":"b"')), 'INVALID_DESCRIPTOR');
  });

  it('propagates validation codes', () => {
    expectRefusal(parseDescriptor(JSON.stringify(desc({ version: 3 }))), 'UNSUPPORTED_VERSION');
    expectRefusal(parseDescriptor(JSON.stringify(desc({ role: 'device-auth' }))), 'ROLE_UNAVAILABLE');
  });

  it('checks size before parsing, in UTF-8 bytes', () => {
    const max = LIMITS.maxDescriptorBytes;
    expectRefusal(parseDescriptor('x'.repeat(max + 1)), 'OVERSIZED');
    expectRefusal(parseDescriptor('{'.repeat(max + 1)), 'OVERSIZED');
    // exactly at limit is parsed (and fails as malformed, not oversized)
    expectRefusal(parseDescriptor('x'.repeat(max)), 'INVALID_DESCRIPTOR');
    // multi-byte boundary: 2730 * 3 bytes = 8190 (<= max), +1 two-byte char = 8192 (== max), +1 more byte is over
    const e = '€'; // 3 bytes
    expectRefusal(parseDescriptor(e.repeat(2730) + 'é'), 'INVALID_DESCRIPTOR');
    expectRefusal(parseDescriptor(e.repeat(2730) + 'é' + 'x'), 'OVERSIZED');
    // fewer than max code units but more than max bytes
    expectRefusal(parseDescriptor(e.repeat(2731)), 'OVERSIZED');
    // astral pairs
    expectRefusal(parseDescriptor('\u{1F600}'.repeat(2049)), 'OVERSIZED');
  });
});

describe('verifyDescriptorKey', () => {
  const d = validateDescriptor(desc()) as { ok: true; value: KeyDescriptorV1 };

  it('accepts the matching key', () => {
    const r = verifyDescriptorKey(d.value, fromHex(K1));
    expect(r).toEqual({ ok: true, value: true });
  });

  it('rejects mismatched identity and mutates nothing', () => {
    const before = ser(d.value);
    expectRefusal(verifyDescriptorKey(d.value, fromHex(K2)), 'KEY_MISMATCH');
    expect(ser(d.value)).toBe(before);
  });

  it('rejects invalid keys with INVALID_INPUT', () => {
    for (const k of [new Uint8Array(33), new Uint8Array(0), fromHex(offCurveX()), 'x', null, undefined]) {
      expectRefusal(verifyDescriptorKey(d.value, k as Uint8Array), 'INVALID_INPUT');
    }
  });

  it('rejects an invalid descriptor argument', () => {
    expectRefusal(verifyDescriptorKey({ ...d.value, epoch: '01' }, fromHex(K1)), 'INVALID_DESCRIPTOR');
    expectRefusal(verifyDescriptorKey(null as never, fromHex(K1)), 'INVALID_DESCRIPTOR');
  });
});

describe('validateDescriptorSet', () => {
  const mk = (role: string, key: string, id: string, extra: Record<string, unknown> = {}) =>
    desc({ role, keyId: id, publicFingerprint: `secp256k1:${key}`, ...extra });

  it('accepts a valid triple and returns frozen copies', () => {
    const input = [mk('spend', K1, 'spend-1'), mk('view', K2, 'view-1'), mk('invoice-sign', K3, 'invoice-sign-1')];
    const r = validateDescriptorSet(input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toHaveLength(3);
    expect(Object.isFrozen(r.value)).toBe(true);
    expect(Object.isFrozen(r.value[0])).toBe(true);
  });

  it('accepts empty set and same key in same role across epochs', () => {
    expect(validateDescriptorSet([]).ok).toBe(true);
    expect(validateDescriptorSet([mk('spend', K1, 'spend-1'), mk('spend', K1, 'spend-2', { epoch: '2' })]).ok).toBe(true);
  });

  it('refuses non-arrays and exotic arrays', () => {
    for (const v of [null, undefined, {}, 'x', 1, new Set()]) expectRefusal(validateDescriptorSet(v), 'INVALID_INPUT');
    const sparse = new Array(2);
    sparse[0] = mk('spend', K1, 'spend-1');
    expectRefusal(validateDescriptorSet(sparse), 'INVALID_INPUT');
    const extra = Object.assign([mk('spend', K1, 'spend-1')], { x: 1 });
    expectRefusal(validateDescriptorSet(extra), 'INVALID_INPUT');
    const acc: unknown[] = [];
    Object.defineProperty(acc, '0', { get: () => mk('spend', K1, 'spend-1'), enumerable: true });
    expectRefusal(validateDescriptorSet(acc), 'INVALID_INPUT');
    class A extends Array {}
    expectRefusal(validateDescriptorSet(A.from([mk('spend', K1, 'spend-1')])), 'INVALID_INPUT');
    const proxy = new Proxy([mk('spend', K1, 'spend-1')], {
      getOwnPropertyDescriptor() {
        throw new Error('x');
      },
    });
    expectRefusal(validateDescriptorSet(proxy), 'INVALID_INPUT');
    const revocable = Proxy.revocable([], {});
    revocable.revoke();
    expectRefusal(validateDescriptorSet(revocable.proxy), 'INVALID_INPUT');
  });

  it('enforces the size limit before inspecting elements', () => {
    const many = Array.from({ length: LIMITS.maxProfileDescriptors + 1 }, () => 'garbage');
    expectRefusal(validateDescriptorSet(many), 'OVERSIZED');
    const exact = Array.from({ length: LIMITS.maxProfileDescriptors }, (_, i) =>
      mk('spend', K1, `spend-${i}`, { epoch: String(i) }),
    );
    expect(validateDescriptorSet(exact).ok).toBe(true);
  });

  it('propagates element refusals', () => {
    expectRefusal(validateDescriptorSet([mk('spend', K1, 'spend-1'), { nope: 1 }]), 'INVALID_DESCRIPTOR');
    expectRefusal(validateDescriptorSet([desc({ version: 2 })]), 'UNSUPPORTED_VERSION');
  });

  it('refuses mixed profiles', () => {
    expectRefusal(
      validateDescriptorSet([mk('spend', K1, 'spend-1'), mk('view', K2, 'view-1', { profileScope: 'other' })]),
      'PROFILE_MISMATCH',
    );
  });

  it('refuses duplicate key ids', () => {
    expectRefusal(validateDescriptorSet([mk('spend', K1, 'dup'), mk('view', K2, 'dup')]), 'INVALID_DESCRIPTOR');
  });

  it('refuses cross-role key reuse', () => {
    expectRefusal(validateDescriptorSet([mk('spend', K1, 'spend-1'), mk('view', K1, 'view-1')]), 'ROLE_KEY_REUSE');
    expectRefusal(validateDescriptorSet([mk('view', K1, 'v'), mk('invoice-sign', K2, 'i'), mk('spend', K1, 's')]), 'ROLE_KEY_REUSE');
  });
});

describe('describeSessionPublic', () => {
  // Real session-format strings: spending/viewing are bare lowercase hex (toHex), signer is bytesToHex output.
  const summary = { spendingPublicKey: K1, viewingPublicKey: K2, signerPublicKey: K3 };
  const opts = { profileScope: 'default', epoch: 3 };

  it('returns spend/view/invoice-sign descriptors', () => {
    const r = describeSessionPublic(summary, opts);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.map((d) => [d.role, d.keyId, d.publicFingerprint, d.epoch])).toEqual([
      ['spend', 'spend', `secp256k1:${K1}`, '3'],
      ['view', 'view', `secp256k1:${K2}`, '3'],
      ['invoice-sign', 'invoice-sign', `secp256k1:${K3}`, '3'],
    ]);
    expect(validateDescriptorSet(r.value).ok).toBe(true);
  });

  it('accepts optional 0x prefix and extra SessionPublic fields', () => {
    const r = describeSessionPublic(
      { spendingPublicKey: `0x${K1}`, viewingPublicKey: K2, signerPublicKey: `0x${K3}`, metaAddress: 'st:eth:0xabc' } as never,
      { profileScope: 'default', epoch: 0n },
    );
    expect(r.ok).toBe(true);
  });

  it('refuses malformed keys', () => {
    const bads = [
      K1.toUpperCase(),
      `0X${K1}`,
      K1.slice(2),
      `${K1}00`,
      '',
      offCurveX(),
      `04${K1.slice(2)}`,
      `00${K1.slice(2)}`,
      ` ${K1}`,
      5,
      undefined,
    ];
    for (const bad of bads) {
      for (const field of ['spendingPublicKey', 'viewingPublicKey', 'signerPublicKey']) {
        expectRefusal(describeSessionPublic({ ...summary, [field]: bad }, opts), 'INVALID_INPUT');
      }
    }
  });

  it('refuses hostile summaries', () => {
    expectRefusal(describeSessionPublic(null as never, opts), 'INVALID_INPUT');
    expectRefusal(describeSessionPublic([] as never, opts), 'INVALID_INPUT');
    const acc = { ...summary };
    Object.defineProperty(acc, 'viewingPublicKey', {
      get() {
        throw new Error('x');
      },
      enumerable: true,
    });
    expectRefusal(describeSessionPublic(acc, opts), 'INVALID_INPUT');
    const missing = { spendingPublicKey: K1, viewingPublicKey: K2 };
    expectRefusal(describeSessionPublic(missing as never, opts), 'INVALID_INPUT');
    expectRefusal(describeSessionPublic(new Proxy({}, { getPrototypeOf() { throw new Error('x'); } }) as never, opts), 'INVALID_INPUT');
  });

  it('refuses bad options', () => {
    expectRefusal(describeSessionPublic(summary, { profileScope: 'Bad', epoch: 1 }), 'INVALID_DESCRIPTOR');
    expectRefusal(describeSessionPublic(summary, { profileScope: 'default', epoch: -1 }), 'INVALID_DESCRIPTOR');
    expectRefusal(describeSessionPublic(summary, null as never), 'INVALID_INPUT');
    const throwing = { get profileScope(): string { throw new Error('x'); }, epoch: 1 };
    expectRefusal(describeSessionPublic(summary, throwing), 'INVALID_INPUT');
  });

  it('refuses any two equal keys across roles', () => {
    expectRefusal(describeSessionPublic({ ...summary, viewingPublicKey: K1 }, opts), 'ROLE_KEY_REUSE');
    expectRefusal(describeSessionPublic({ ...summary, signerPublicKey: K1 }, opts), 'ROLE_KEY_REUSE');
    expectRefusal(describeSessionPublic({ ...summary, signerPublicKey: `0x${K2}` }, opts), 'ROLE_KEY_REUSE');
  });

  it('works for max epoch (key id stays a valid scope id)', () => {
    const r = describeSessionPublic(summary, { profileScope: 'default', epoch: 2n ** 64n - 1n });
    expect(r.ok).toBe(true);
  });
});

describe('refusal shape', () => {
  it('only exposes ok, code, retryable and never echoes input', () => {
    const secretish = 'SENTINEL-INPUT-TEXT';
    const results = [
      parseDescriptor(secretish),
      validateDescriptor({ keyId: secretish }),
      validateDescriptor(desc({ keyId: secretish })),
      describeKey({ role: secretish, publicKey: fromHex(K1), keyId: 'a', profileScope: 'b', epoch: 1 }),
      describeSessionPublic({ spendingPublicKey: secretish, viewingPublicKey: K1, signerPublicKey: K2 }, { profileScope: 'p', epoch: 1 }),
      validateDescriptorSet([secretish]),
    ];
    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(Object.keys(r).sort()).toEqual(['code', 'ok', 'retryable']);
      expect(REFUSAL_CODES).toContain((r as { code: string }).code);
      expect(JSON.stringify(r)).not.toContain(secretish);
    }
  });

  it('descriptor contains only public data (fingerprint equals public key hex)', () => {
    const r = describeKey({ role: 'view', publicKey: fromHex(K2), keyId: 'view-1', profileScope: 'default', epoch: 1 });
    expect(r.ok && toHex(fromHex(r.value.publicFingerprint.slice('secp256k1:'.length))) === K2).toBe(true);
  });
});
