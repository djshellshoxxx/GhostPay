import vm from 'node:vm';
import { scrypt } from '@noble/hashes/scrypt.js';
import { concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  JsonParseError,
  PassphrasePolicyError,
  SchemaError,
  UnsupportedError,
  canonicalize,
  checkExpiry,
  parseStrictJson,
  type Invoice,
  type JsonValue,
} from './index.js';
import {
  SALT_BYTES,
  SCRYPT_P,
  SCRYPT_R,
  buildPassphraseAad,
  derivePassphraseKey,
  isAllowedScrypt,
  passphraseToBytes,
  type ScryptParams,
} from './passphrase.js';
import { SIGNER, sampleInvoice } from './fixtures.testutil.js';

const N15 = 1 << 15;
const PASS = 'correct horse battery staple';
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function refAad(
  chainId: number,
  signer: string,
  N: number,
  r: number,
  p: number,
  salt: Uint8Array,
): Uint8Array {
  const chain = new Uint8Array(8);
  new DataView(chain.buffer).setBigUint64(0, BigInt(chainId));
  const kdf = new Uint8Array(12);
  const dv = new DataView(kdf.buffer);
  dv.setUint32(0, N);
  dv.setUint32(4, r);
  dv.setUint32(8, p);
  return concatBytes(utf8ToBytes('GPI1-PW\0'), chain, hexToBytes(signer), kdf, salt);
}

function toNullProtoDeep(value: JsonValue): JsonValue {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(toNullProtoDeep);
  const out = Object.create(null) as { [key: string]: JsonValue };
  for (const k of Object.keys(value)) {
    out[k] = toNullProtoDeep(value[k] as JsonValue);
  }
  return out;
}

function reverseKeysAndWrapProxy(value: JsonValue): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return new Proxy(value.map(reverseKeysAndWrapProxy), {
      has: () => {
        throw new Error('array has trap must not run');
      },
      get: () => {
        throw new Error('array get trap must not run');
      },
    });
  }
  const reversed: Record<string, unknown> = {};
  for (const k of Object.keys(value).reverse()) {
    Object.defineProperty(reversed, k, {
      value: reverseKeysAndWrapProxy(value[k] as JsonValue),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return new Proxy(reversed, {
    has: () => {
      throw new Error('object has trap must not run');
    },
    get: () => {
      throw new Error('object get trap must not run');
    },
  });
}

describe('json.ts hardening regressions', () => {
  it('rejects plain object accessor properties without invoking getters', () => {
    let calls = 0;
    const obj = {
      a: 1,
      get b(): number {
        calls++;
        return 2;
      },
    };
    expect(() => canonicalize(obj)).toThrow(JsonParseError);
    expect(calls).toBe(0);

    const nestedCalls = { count: 0 };
    const parent: Record<string, unknown> = { a: null, b: 2 };
    parent['a'] = {
      get x(): number {
        nestedCalls.count++;
        parent['b'] = 999;
        return 1;
      },
    };
    expect(() => canonicalize(parent)).toThrow(JsonParseError);
    expect(nestedCalls.count).toBe(0);
    expect(parent['b']).toBe(2);
  });

  it('rejects non-enumerable and symbol properties on plain objects without invoking hidden accessors', () => {
    let calls = 0;
    const hiddenData = { a: 1 };
    Object.defineProperty(hiddenData, 'hidden', { value: 2, enumerable: false });
    expect(() => canonicalize(hiddenData)).toThrow(JsonParseError);

    const hiddenAccessor = { a: 1 };
    Object.defineProperty(hiddenAccessor, 'hidden', {
      enumerable: false,
      get: () => {
        calls++;
        return 2;
      },
    });
    expect(() => canonicalize(hiddenAccessor)).toThrow(JsonParseError);
    expect(calls).toBe(0);

    const withSymbol = { a: 1, [Symbol('secret')]: 2 };
    expect(() => canonicalize(withSymbol)).toThrow(JsonParseError);
  });

  it('canonicalizes plain-object Proxies via descriptors without invoking get/has traps or depending on ownKeys order', () => {
    const wrapped = new Proxy(
      { b: 2, a: 1 },
      {
        has: () => {
          throw new Error('object membership traps must not run');
        },
        get: () => {
          throw new Error('object value getters must not run');
        },
        ownKeys: () => ['b', 'a'],
      },
    );
    expect(canonicalize(wrapped)).toBe('{"a":1,"b":2}');
  });

  it('rejects Proxy objects with accessor descriptors, throwing traps, or revoked state as JsonParseError', () => {
    let calls = 0;
    const proxyAccessor = new Proxy(
      { a: 1 },
      {
        getOwnPropertyDescriptor: () => ({
          configurable: true,
          enumerable: true,
          get: () => {
            calls++;
            return 99;
          },
        }),
      },
    );
    expect(() => canonicalize(proxyAccessor)).toThrow(JsonParseError);
    expect(calls).toBe(0);

    const throwingOwnKeys = new Proxy(
      { a: 1 },
      {
        ownKeys: () => {
          throw new Error('ownKeys trap boom');
        },
      },
    );
    expect(() => canonicalize(throwingOwnKeys)).toThrow(JsonParseError);

    const throwingProto = new Proxy(
      { a: 1 },
      {
        getPrototypeOf: () => {
          throw new Error('getPrototypeOf trap boom');
        },
      },
    );
    expect(() => canonicalize(throwingProto)).toThrow(JsonParseError);

    const revObj = Proxy.revocable({ a: 1 }, {});
    revObj.revoke();
    expect(() => canonicalize(revObj.proxy)).toThrow(JsonParseError);

    const revArr = Proxy.revocable([1], {});
    revArr.revoke();
    expect(() => canonicalize(revArr.proxy)).toThrow(JsonParseError);

    const throwingArrayOwnKeys = new Proxy([1], {
      ownKeys: () => {
        throw new Error('array ownKeys trap boom');
      },
    });
    expect(() => canonicalize(throwingArrayOwnKeys)).toThrow(JsonParseError);
  });

  it('rejects cyclic objects and arrays with JsonParseError while preserving shared acyclic DAGs', () => {
    const cycObj: Record<string, unknown> = { a: 1 };
    cycObj['self'] = cycObj;
    expect(() => canonicalize(cycObj)).toThrow(JsonParseError);

    const cycArr: unknown[] = [1];
    cycArr.push(cycArr);
    expect(() => canonicalize(cycArr)).toThrow(JsonParseError);

    const shared = { x: 1, y: [2, 3] };
    expect(canonicalize({ b: shared, a: shared })).toBe('{"a":{"x":1,"y":[2,3]},"b":{"x":1,"y":[2,3]}}');
  });

  it('parseStrictJson rejects non-string inputs with JsonParseError', () => {
    for (const bad of [null, undefined, 123, true, {}, []]) {
      expect(() => parseStrictJson(bad as string)).toThrow(JsonParseError);
    }
  });

  it('canonicalize enforces MAX_CANONICAL_DEPTH (64) on deep acyclic nesting with JsonParseError instead of RangeError', () => {
    const nestArray = (levels: number): unknown => {
      let cur: unknown = 1;
      for (let i = 0; i < levels; i++) cur = [cur];
      return cur;
    };
    const nestObject = (levels: number): unknown => {
      let cur: unknown = 1;
      for (let i = 0; i < levels; i++) cur = { a: cur };
      return cur;
    };

    expect(canonicalize(nestArray(64))).toBe('['.repeat(64) + '1' + ']'.repeat(64));
    expect(canonicalize(nestObject(64))).toBe('{"a":'.repeat(64) + '1' + '}'.repeat(64));

    for (const deep of [
      nestArray(65),
      nestObject(65),
      nestArray(100),
      nestObject(100),
      nestArray(10_000),
      nestObject(10_000),
    ]) {
      let caught: unknown;
      try {
        canonicalize(deep);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(JsonParseError);
      expect(caught).not.toBeInstanceOf(RangeError);
    }
  });

  it('fuzz (5,000 runs): canonicalize / parseStrictJson round-trip and proxy-order invariants hold', () => {
    const safeKey = fc.string({ maxLength: 16 }).filter((k) => !FORBIDDEN_KEYS.has(k));
    const leaf = fc.oneof(
      fc.string({ maxLength: 24 }),
      fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
      fc.boolean(),
      fc.constant(null),
    );
    const jsonVal: fc.Arbitrary<JsonValue> = fc.letrec((tie) => ({
      value: fc.oneof(
        { weight: 4, arbitrary: leaf },
        { weight: 1, arbitrary: fc.array(tie('value') as fc.Arbitrary<JsonValue>, { maxLength: 5 }) },
        {
          weight: 2,
          arbitrary: fc.dictionary(safeKey, tie('value') as fc.Arbitrary<JsonValue>, { maxKeys: 5 }),
        },
      ),
    })).value;

    // Limit to depth < 8 so parseStrictJson accepts the round-trip.
    const withinDepth = (v: JsonValue, depth = 0): boolean => {
      if (depth >= 8) return false;
      if (v === null || typeof v !== 'object') return true;
      if (Array.isArray(v)) return v.every((x) => withinDepth(x, depth + 1));
      return Object.values(v).every((x) => withinDepth(x, depth + 1));
    };

    const boundedJson = jsonVal.filter((v) => withinDepth(v));
    let count = 0;
    fc.assert(
      fc.property(boundedJson, (val) => {
        count++;
        const canon = canonicalize(val);
        const parsed = parseStrictJson(canon);
        expect(canonicalize(parsed)).toBe(canon);
        expect(parsed).toEqual(toNullProtoDeep(val));
        expect(canonicalize(reverseKeysAndWrapProxy(val))).toBe(canon);
      }),
      { seed: 0x49560101, numRuns: 5_000 },
    );
    expect(count).toBe(5_000);
  });

  it('fuzz (6,000 runs): non-plain, accessor, hidden-key, Proxy-accessor, and invalid values fail closed', () => {
    const safeKey = fc.string({ minLength: 1, maxLength: 12 }).filter((k) => !FORBIDDEN_KEYS.has(k));
    let count = 0;
    fc.assert(
      fc.property(
        safeKey,
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 6 }),
        (key, num, variant) => {
          count++;
          let getterCalls = 0;
          let candidate: unknown;
          if (variant === 0) {
            const o: Record<string, unknown> = { ok: num };
            Object.defineProperty(o, key, {
              enumerable: true,
              configurable: true,
              get: () => {
                getterCalls++;
                return num;
              },
            });
            candidate = o;
          } else if (variant === 1) {
            const o: Record<string, unknown> = { ok: num };
            Object.defineProperty(o, key, { enumerable: false, value: num });
            candidate = o;
          } else if (variant === 2) {
            candidate = { ok: num, [Symbol(key)]: num };
          } else if (variant === 3) {
            candidate = new Proxy(
              { [key]: num },
              {
                getOwnPropertyDescriptor: () => ({
                  enumerable: true,
                  configurable: true,
                  get: () => {
                    getterCalls++;
                    return num;
                  },
                }),
              },
            );
          } else if (variant === 4) {
            candidate = { nested: [1, -1 - num] };
          } else if (variant === 5) {
            candidate = { nested: new Map([[key, num]]) };
          } else {
            const cyc: Record<string, unknown> = { [key]: num };
            cyc['loop'] = cyc;
            candidate = cyc;
          }
          expect(() => canonicalize(candidate)).toThrow(JsonParseError);
          expect(getterCalls).toBe(0);
        },
      ),
      { seed: 0x49560102, numRuns: 6_000 },
    );
    expect(count).toBe(6_000);
  });
});

describe('passphrase.ts hardening regressions', () => {
  it('isAllowedScrypt handles null/non-object inputs and reads getter fields only once', () => {
    for (const bad of [null, undefined, 'x', 123, []]) {
      expect(isAllowedScrypt(bad as unknown as ScryptParams)).toBe(false);
    }

    let nReads = 0;
    let rReads = 0;
    let pReads = 0;
    const tricky = {
      get N(): number {
        nReads++;
        return nReads === 1 ? N15 : 2;
      },
      get r(): number {
        rReads++;
        return rReads === 1 ? SCRYPT_R : 99;
      },
      get p(): number {
        pReads++;
        return pReads === 1 ? SCRYPT_P : 99;
      },
    };
    expect(isAllowedScrypt(tricky)).toBe(true);
    expect(nReads).toBe(1);
    expect(rReads).toBe(1);
    expect(pReads).toBe(1);
  });

  it('derivePassphraseKey snapshots scrypt params once (blocking N=2^15 -> N=2/2^30 getter-TOCTOU)', async () => {
    const pw = passphraseToBytes(PASS);
    const salt = new Uint8Array(SALT_BYTES).fill(9);
    const expected = scrypt(pw, salt, { N: N15, r: SCRYPT_R, p: SCRYPT_P, dkLen: 32 });

    let nReads = 0;
    let rReads = 0;
    let pReads = 0;
    const toctouParams = {
      get N(): number {
        nReads++;
        return nReads <= 2 ? N15 : 2;
      },
      get r(): number {
        rReads++;
        return rReads === 1 ? SCRYPT_R : 1;
      },
      get p(): number {
        pReads++;
        return pReads === 1 ? SCRYPT_P : 99;
      },
    };

    const derived = await derivePassphraseKey(pw, salt, toctouParams);
    expect(nReads).toBe(1);
    expect(rReads).toBe(1);
    expect(pReads).toBe(1);
    expect(derived).toEqual(expected);

    let dosReads = 0;
    const dosParams = {
      get N(): number {
        dosReads++;
        return dosReads <= 2 ? N15 : 1 << 30;
      },
      r: SCRYPT_R,
      p: SCRYPT_P,
    };
    const derived2 = await derivePassphraseKey(pw, salt, dosParams);
    expect(dosReads).toBe(1);
    expect(derived2).toEqual(expected);
  });

  it('derivePassphraseKey rejects null/non-object params and invalid passBytes/salt with typed errors', async () => {
    const pw = passphraseToBytes(PASS);
    const salt = new Uint8Array(SALT_BYTES).fill(3);

    for (const badParams of [null, undefined, 'bad', 123, []]) {
      await expect(derivePassphraseKey(pw, salt, badParams as unknown as ScryptParams)).rejects.toBeInstanceOf(
        UnsupportedError,
      );
    }

    const sabSalt = new Uint8Array(new SharedArrayBuffer(SALT_BYTES)).fill(3);
    const abSalt = new ArrayBuffer(SALT_BYTES);
    const detachedSalt = new Uint8Array(abSalt);
    structuredClone(abSalt, { transfer: [abSalt] });

    for (const badSalt of [null, undefined, { length: SALT_BYTES }, sabSalt, detachedSalt, new Proxy(salt, {})]) {
      await expect(
        derivePassphraseKey(pw, badSalt as unknown as Uint8Array, { N: N15, r: SCRYPT_R, p: SCRYPT_P }),
      ).rejects.toBeInstanceOf(UnsupportedError);
    }

    const sabPw = new Uint8Array(new SharedArrayBuffer(pw.length));
    sabPw.set(pw);
    const abPw = new ArrayBuffer(pw.length);
    new Uint8Array(abPw).set(pw);
    const detachedPw = new Uint8Array(abPw);
    structuredClone(abPw, { transfer: [abPw] });
    const abEmptyPw = new ArrayBuffer(0);
    const detachedEmptyPw = new Uint8Array(abEmptyPw);
    structuredClone(abEmptyPw, { transfer: [abEmptyPw] });

    for (const badPw of [
      null,
      undefined,
      'secret',
      { length: 16 },
      sabPw,
      detachedPw,
      detachedEmptyPw,
      new Proxy(pw, {}),
    ]) {
      await expect(
        derivePassphraseKey(badPw as unknown as Uint8Array, salt, { N: N15, r: SCRYPT_R, p: SCRYPT_P }),
      ).rejects.toBeInstanceOf(PassphrasePolicyError);
    }
  });

  it('isAllowedScrypt, derivePassphraseKey, and buildPassphraseAad fail closed on revoked Proxies and throwing getters', async () => {
    const pw = passphraseToBytes(PASS);
    const salt = new Uint8Array(SALT_BYTES).fill(4);
    const validParams = { N: N15, r: SCRYPT_R, p: SCRYPT_P };

    const revParams = Proxy.revocable(validParams, {});
    revParams.revoke();
    const revPw = Proxy.revocable(pw, {});
    revPw.revoke();
    const revSalt = Proxy.revocable(salt, {});
    revSalt.revoke();

    const throwingGetTrapParams = new Proxy(validParams, {
      get: () => {
        throw new Error('proxy get trap boom');
      },
    });
    const throwingN = {
      get N(): number {
        throw new Error('N getter boom');
      },
      r: SCRYPT_R,
      p: SCRYPT_P,
    };
    const throwingR = {
      N: N15,
      get r(): number {
        throw new Error('r getter boom');
      },
      p: SCRYPT_P,
    };
    const throwingP = {
      N: N15,
      r: SCRYPT_R,
      get p(): number {
        throw new Error('p getter boom');
      },
    };

    for (const badParams of [revParams.proxy, throwingGetTrapParams, throwingN, throwingR, throwingP]) {
      expect(isAllowedScrypt(badParams)).toBe(false);
      await expect(derivePassphraseKey(pw, salt, badParams)).rejects.toBeInstanceOf(UnsupportedError);
      expect(() => buildPassphraseAad(8453, SIGNER, badParams, salt)).toThrow(UnsupportedError);
    }

    await expect(derivePassphraseKey(revPw.proxy, salt, validParams)).rejects.toBeInstanceOf(PassphrasePolicyError);
    await expect(derivePassphraseKey(pw, revSalt.proxy, validParams)).rejects.toBeInstanceOf(UnsupportedError);
    expect(() => buildPassphraseAad(8453, SIGNER, validParams, revSalt.proxy)).toThrow(UnsupportedError);
  });

  it('derivePassphraseKey snapshots salt and passBytes before async scrypt so caller wipe mid-KDF cannot corrupt derivation', async () => {
    const pw = passphraseToBytes(PASS);
    const salt = new Uint8Array(SALT_BYTES).fill(7);
    const expected = scrypt(pw, salt, { N: N15, r: SCRYPT_R, p: SCRYPT_P, dkLen: 32 });

    const pending = derivePassphraseKey(pw, salt, { N: N15, r: SCRYPT_R, p: SCRYPT_P });
    salt.fill(0);
    pw.fill(0);
    const actual = await pending;
    expect(actual).toEqual(expected);
  });

  it('buildPassphraseAad validates chainId, signerHex, params (single-read), and salt (snapshot)', () => {
    const salt = new Uint8Array(SALT_BYTES).fill(5);
    const validParams = { N: N15, r: SCRYPT_R, p: SCRYPT_P };

    for (const badChain of [0, -1, 1.5, NaN, Infinity, 2 ** 53, '8453', null]) {
      expect(() => buildPassphraseAad(badChain as unknown as number, SIGNER, validParams, salt)).toThrow(
        SchemaError,
      );
    }

    for (const badSigner of [
      '',
      '02ab',
      SIGNER.toUpperCase(),
      `04${SIGNER.slice(2)}`,
      'zz'.repeat(33),
      null,
    ]) {
      expect(() => buildPassphraseAad(8453, badSigner as unknown as string, validParams, salt)).toThrow(
        SchemaError,
      );
    }

    for (const badParams of [
      null,
      undefined,
      { N: 2, r: SCRYPT_R, p: SCRYPT_P },
      { N: 2 ** 32 + N15, r: SCRYPT_R, p: SCRYPT_P },
      { N: N15, r: 1, p: SCRYPT_P },
      { N: N15, r: SCRYPT_R, p: 2 },
    ]) {
      expect(() => buildPassphraseAad(8453, SIGNER, badParams as unknown as ScryptParams, salt)).toThrow(
        UnsupportedError,
      );
    }

    const sabSalt = new Uint8Array(new SharedArrayBuffer(SALT_BYTES)).fill(5);
    const abSalt = new ArrayBuffer(SALT_BYTES);
    const detachedSalt = new Uint8Array(abSalt);
    structuredClone(abSalt, { transfer: [abSalt] });

    for (const badSalt of [null, new Uint8Array(15), new Uint8Array(17), { length: SALT_BYTES }, sabSalt, detachedSalt]) {
      expect(() => buildPassphraseAad(8453, SIGNER, validParams, badSalt as unknown as Uint8Array)).toThrow(
        UnsupportedError,
      );
    }

    let nReads = 0;
    const trickyParams = {
      get N(): number {
        nReads++;
        return nReads === 1 ? N15 : 2;
      },
      r: SCRYPT_R,
      p: SCRYPT_P,
    };
    const aad = buildPassphraseAad(8453, SIGNER, trickyParams, salt);
    expect(nReads).toBe(1);
    expect(aad).toEqual(refAad(8453, SIGNER, N15, SCRYPT_R, SCRYPT_P, salt));
  });

  it('accepts node:vm cross-realm valid Uint8Array for derivePassphraseKey and buildPassphraseAad', async () => {
    const pw = passphraseToBytes(PASS);
    const salt = new Uint8Array(SALT_BYTES).fill(6);
    const validParams = { N: N15, r: SCRYPT_R, p: SCRYPT_P };
    const expectedKey = scrypt(pw, salt, { N: N15, r: SCRYPT_R, p: SCRYPT_P, dkLen: 32 });

    const crossRealmPw = vm.runInNewContext(
      `Uint8Array.from(${JSON.stringify(Array.from(pw))})`,
    ) as Uint8Array;
    const crossRealmSalt = vm.runInNewContext(
      `(() => { const ab = new ArrayBuffer(24); const v = new Uint8Array(ab, 4, ${String(SALT_BYTES)}); v.fill(6); return v; })()`,
    ) as Uint8Array;

    expect(crossRealmPw instanceof Uint8Array).toBe(false);
    expect(crossRealmSalt instanceof Uint8Array).toBe(false);

    const derived = await derivePassphraseKey(crossRealmPw, crossRealmSalt, validParams);
    expect(derived).toEqual(expectedKey);

    const aad = buildPassphraseAad(8453, SIGNER, validParams, crossRealmSalt);
    expect(aad).toEqual(refAad(8453, SIGNER, N15, SCRYPT_R, SCRYPT_P, salt));
  });

  it('rejects node:vm cross-realm SharedArrayBuffer-backed Uint8Array cleanly without TypeError', async () => {
    const pw = passphraseToBytes(PASS);
    const salt = new Uint8Array(SALT_BYTES).fill(8);
    const validParams = { N: N15, r: SCRYPT_R, p: SCRYPT_P };

    const crossSabPw = vm.runInNewContext(
      `(() => { const b = new Uint8Array(new SharedArrayBuffer(${String(pw.length)})); b.set(${JSON.stringify(Array.from(pw))}); return b; })()`,
    ) as Uint8Array;
    const crossSabSalt = vm.runInNewContext(
      `(() => { const b = new Uint8Array(new SharedArrayBuffer(${String(SALT_BYTES)})); b.fill(8); return b; })()`,
    ) as Uint8Array;

    expect(crossSabPw instanceof Uint8Array).toBe(false);
    expect(crossSabSalt instanceof Uint8Array).toBe(false);

    await expect(derivePassphraseKey(crossSabPw, salt, validParams)).rejects.toBeInstanceOf(PassphrasePolicyError);
    await expect(derivePassphraseKey(pw, crossSabSalt, validParams)).rejects.toBeInstanceOf(UnsupportedError);
    expect(() => buildPassphraseAad(8453, SIGNER, validParams, crossSabSalt)).toThrow(UnsupportedError);
  });

  it('rejects node:vm cross-realm detached ArrayBuffer (16/32 bytes and 0-byte) cleanly without TypeError', async () => {
    const pw = passphraseToBytes(PASS);
    const salt = new Uint8Array(SALT_BYTES).fill(11);
    const validParams = { N: N15, r: SCRYPT_R, p: SCRYPT_P };

    const crossDetachedPw = vm.runInNewContext(
      `(() => { const ab = new ArrayBuffer(${String(pw.length)}); const v = new Uint8Array(ab); v.set(${JSON.stringify(Array.from(pw))}); ab.transfer(); return v; })()`,
    ) as Uint8Array;
    const crossDetachedPw32 = vm.runInNewContext(
      '(() => { const ab = new ArrayBuffer(32); const v = new Uint8Array(ab); v.fill(1); ab.transfer(); return v; })()',
    ) as Uint8Array;
    const crossDetachedSalt16 = vm.runInNewContext(
      `(() => { const ab = new ArrayBuffer(${String(SALT_BYTES)}); const v = new Uint8Array(ab); v.fill(11); ab.transfer(); return v; })()`,
    ) as Uint8Array;
    const crossDetached0 = vm.runInNewContext(
      '(() => { const ab = new ArrayBuffer(0); const v = new Uint8Array(ab); ab.transfer(); return v; })()',
    ) as Uint8Array;

    expect(crossDetachedPw instanceof Uint8Array).toBe(false);
    expect(crossDetachedPw32 instanceof Uint8Array).toBe(false);
    expect(crossDetachedSalt16 instanceof Uint8Array).toBe(false);
    expect(crossDetached0 instanceof Uint8Array).toBe(false);

    for (const badPw of [crossDetachedPw, crossDetachedPw32, crossDetached0]) {
      let caught: unknown;
      try {
        await derivePassphraseKey(badPw, salt, validParams);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PassphrasePolicyError);
      expect(caught).not.toBeInstanceOf(TypeError);
    }

    for (const badSalt of [crossDetachedSalt16, crossDetached0]) {
      let kdfCaught: unknown;
      try {
        await derivePassphraseKey(pw, badSalt, validParams);
      } catch (err) {
        kdfCaught = err;
      }
      expect(kdfCaught).toBeInstanceOf(UnsupportedError);
      expect(kdfCaught).not.toBeInstanceOf(TypeError);

      let aadCaught: unknown;
      try {
        buildPassphraseAad(8453, SIGNER, validParams, badSalt);
      } catch (err) {
        aadCaught = err;
      }
      expect(aadCaught).toBeInstanceOf(UnsupportedError);
      expect(aadCaught).not.toBeInstanceOf(TypeError);
    }
  });
});

describe('expiry.ts hardening regressions', () => {
  it('fails closed with SchemaError on null, non-object, or malformed expiresAt / quote fields', () => {
    const base = sampleInvoice();

    for (const badInvoice of [null, undefined, 'bad', 123, []]) {
      expect(() => checkExpiry(badInvoice as unknown as Invoice, 100)).toThrow(SchemaError);
    }

    for (const badExpiresAt of [undefined, null, NaN, Infinity, -1, 1.5, 2 ** 53, '1700000000']) {
      expect(() => checkExpiry({ ...base, expiresAt: badExpiresAt } as unknown as Invoice, 100)).toThrow(
        SchemaError,
      );
    }

    for (const badQuote of [null, undefined, 'bad', 123, []]) {
      expect(() => checkExpiry({ ...base, quote: badQuote } as unknown as Invoice, 100)).toThrow(SchemaError);
    }

    for (const badQuoteExpires of [undefined, null, NaN, Infinity, -1, 1.5, 2 ** 53, '1700000000']) {
      expect(() =>
        checkExpiry(
          { ...base, quote: { ...base.quote, expiresAt: badQuoteExpires } } as unknown as Invoice,
          100,
        ),
      ).toThrow(SchemaError);
    }
  });

  it('fails closed with SchemaError on revoked Proxies and throwing getters in invoice or quote', () => {
    const base = sampleInvoice();
    const revInv = Proxy.revocable(base, {});
    revInv.revoke();
    const revQuote = Proxy.revocable(base.quote, {});
    revQuote.revoke();

    const cases: Array<[unknown, string]> = [
      [revInv.proxy, '$'],
      [
        {
          ...base,
          get expiresAt(): number {
            throw new Error('expiresAt getter boom');
          },
        },
        'expiresAt',
      ],
      [
        new Proxy(base, {
          get: () => {
            throw new Error('invoice proxy get boom');
          },
        }),
        'expiresAt',
      ],
      [
        {
          ...base,
          get quote() {
            throw new Error('quote getter boom');
          },
        },
        'quote',
      ],
      [{ ...base, quote: revQuote.proxy }, 'quote'],
      [
        {
          ...base,
          quote: {
            ...base.quote,
            get expiresAt(): number {
              throw new Error('quote.expiresAt getter boom');
            },
          },
        },
        'quote.expiresAt',
      ],
      [
        {
          ...base,
          quote: new Proxy(base.quote, {
            get: () => {
              throw new Error('quote proxy get boom');
            },
          }),
        },
        'quote.expiresAt',
      ],
    ];

    for (const [bad, expectedPath] of cases) {
      let caught: unknown;
      try {
        checkExpiry(bad as Invoice, 100);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SchemaError);
      expect((caught as SchemaError).path).toBe(expectedPath);
    }
  });

  it('snapshots invoice.expiresAt, invoice.quote, and quote.expiresAt in a single read (TOCTOU guard)', () => {
    const base = sampleInvoice();
    let invExpReads = 0;
    let quoteObjReads = 0;
    let quoteExpReads = 0;
    const trickyQuote = {
      ...base.quote,
      get expiresAt(): number {
        quoteExpReads++;
        return quoteExpReads === 1 ? 150 : 50;
      },
    };
    const trickyInvoice = {
      ...base,
      get expiresAt(): number {
        invExpReads++;
        return invExpReads === 1 ? 200 : 50;
      },
      get quote() {
        quoteObjReads++;
        return trickyQuote;
      },
    } as unknown as Invoice;

    const status = checkExpiry(trickyInvoice, 100);
    expect(invExpReads).toBe(1);
    expect(quoteObjReads).toBe(1);
    expect(quoteExpReads).toBe(1);
    expect(status).toEqual({
      invoiceExpired: false,
      quoteExpired: false,
      secondsRemaining: 100,
    });
  });
});
