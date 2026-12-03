import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { validateGrant } from './grant.js';
import {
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
import { REFUSAL_CODES, type ModuleResult } from './result.js';
import { SECRET_ROLES } from './roles.js';

const PARAMS = { seed: 0x5eed06, numRuns: 600, endOnFailure: true } as const;

const vectors = JSON.parse(
  readFileSync(new URL('../../../test-vectors/scheme1.json', import.meta.url), 'utf8'),
) as { vectors: Record<string, unknown>[] };
const POOL = [
  ...new Set(
    vectors.vectors.flatMap((v) =>
      Object.values(v)
        .filter((x): x is string => typeof x === 'string' && /^0x0[23][0-9a-f]{64}$/.test(x))
        .map((x) => x.slice(2)),
    ),
  ),
];

function wellFormed(r: ModuleResult<unknown>): void {
  if (r.ok) {
    expect(Object.keys(r).sort()).toEqual(['ok', 'value']);
    return;
  }
  expect(Object.keys(r).sort()).toEqual(['code', 'ok', 'retryable']);
  expect(REFUSAL_CODES).toContain(r.code);
}

const scopeId = fc.stringMatching(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const epochArb = fc.oneof(
  fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }).map(String),
  fc.constantFrom('0', '1', '18446744073709551615'),
);
const descriptorArb: fc.Arbitrary<KeyDescriptorV1> = fc
  .record(
    {
      version: fc.constant(1 as const),
      keyId: scopeId,
      role: fc.constantFrom(...SECRET_ROLES),
      profileScope: scopeId,
      personaScope: scopeId,
      publicFingerprint: fc.constantFrom(...POOL).map((k) => `secp256k1:${k}`),
      epoch: epochArb,
    },
    { requiredKeys: ['version', 'keyId', 'role', 'profileScope', 'publicFingerprint', 'epoch'] },
  )
  .map((d) => d as KeyDescriptorV1);

const anything = fc.oneof(fc.anything(), fc.string(), fc.json(), fc.jsonValue(), fc.string({ unit: 'binary' }));

describe('never throws on arbitrary input', () => {
  it('validateGrant', () => {
    fc.assert(
      fc.property(anything, (v) => {
        wellFormed(validateGrant(v));
      }),
      PARAMS,
    );
  });

  it('validateDescriptor', () => {
    fc.assert(
      fc.property(anything, (v) => {
        wellFormed(validateDescriptor(v));
      }),
      PARAMS,
    );
  });

  it('parseDescriptor', () => {
    fc.assert(
      fc.property(anything, (v) => {
        wellFormed(parseDescriptor(v));
      }),
      PARAMS,
    );
  });

  it('validateDescriptorSet and verifyDescriptorKey', () => {
    fc.assert(
      fc.property(anything, fc.uint8Array({ maxLength: 70 }), (v, bytes) => {
        wellFormed(validateDescriptorSet(v));
        wellFormed(verifyDescriptorKey(v as KeyDescriptorV1, bytes));
      }),
      PARAMS,
    );
  });

  it('object-shaped near misses never throw', () => {
    const near = fc.record(
      {
        version: fc.oneof(fc.constant(1), fc.integer(), fc.string(), fc.constant(null)),
        keyId: fc.oneof(scopeId, fc.string()),
        role: fc.oneof(fc.constantFrom(...SECRET_ROLES), fc.string()),
        profileScope: fc.oneof(scopeId, fc.string()),
        publicFingerprint: fc.oneof(fc.constantFrom(...POOL).map((k) => `secp256k1:${k}`), fc.string()),
        epoch: fc.oneof(epochArb, fc.string(), fc.integer()),
        personaScope: fc.oneof(scopeId, fc.string()),
      },
      { requiredKeys: [] },
    );
    fc.assert(
      fc.property(near, (v) => {
        wellFormed(validateDescriptor(v));
        wellFormed(parseDescriptor(JSON.stringify(v)));
      }),
      PARAMS,
    );
  });
});

describe('round trip', () => {
  it('parse(serialize(d)) is identity and serialization is canonical', () => {
    fc.assert(
      fc.property(descriptorArb, (d) => {
        const v = validateDescriptor(d);
        expect(v.ok).toBe(true);
        if (!v.ok) return;
        const s = ser(v.value);
        const p = parseDescriptor(s);
        expect(p.ok).toBe(true);
        if (!p.ok) return;
        expect(p.value).toEqual(v.value);
        expect(ser(p.value)).toBe(s);
      }),
      PARAMS,
    );
  });

  it('a set of distinct-key, same-profile descriptors validates', () => {
    fc.assert(
      fc.property(scopeId, epochArb, (profileScope, epoch) => {
        const ds = SECRET_ROLES.map((role, i) => ({
          version: 1,
          keyId: `${role}-${i}`,
          role,
          profileScope,
          publicFingerprint: `secp256k1:${POOL[i] as string}`,
          epoch,
        }));
        expect(validateDescriptorSet(ds).ok).toBe(true);
      }),
      PARAMS,
    );
  });
});

describe('mutation', () => {
  it('single character flips are rejected or still canonical valid descriptors', () => {
    fc.assert(
      fc.property(descriptorArb, fc.nat(), fc.string({ minLength: 1, maxLength: 1 }), (d, pos, ch) => {
        const text = ser(d);
        const i = pos % text.length;
        const mutated = text.slice(0, i) + ch + text.slice(i + 1);
        const r = parseDescriptor(mutated);
        wellFormed(r);
        if (r.ok) {
          const again = ser(r.value);
          const re = parseDescriptor(again);
          expect(re.ok && re.value).toEqual(r.value);
          expect(ser((re as { value: KeyDescriptorV1 }).value)).toBe(again);
          expect(verifyDescriptorKey(r.value, new Uint8Array(33)).ok).toBe(false);
        }
      }),
      PARAMS,
    );
  });

  it('single character deletions and insertions never throw', () => {
    fc.assert(
      fc.property(descriptorArb, fc.nat(), fc.boolean(), (d, pos, insert) => {
        const text = ser(d);
        const i = pos % text.length;
        wellFormed(parseDescriptor(insert ? text.slice(0, i) + ' ' + text.slice(i) : text.slice(0, i) + text.slice(i + 1)));
      }),
      PARAMS,
    );
  });
});
