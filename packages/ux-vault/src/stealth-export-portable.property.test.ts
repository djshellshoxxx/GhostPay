import { readFileSync } from 'node:fs';
import { addressOfSecret } from '@ghostpay/chain-adapters';
import { CURVE_ORDER, deriveStealthPayment, encodeMetaAddress, generateKeySet, parseCompressedPoint, secretScalarFromBytes, unsafeRevealSecret, type SecretScalar } from '@ghostpay/core-crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createStealthExportApi, PortableVaultError, type StealthPublicRecord, type VerifiedStealthPayment } from './portable.js';

interface Vectors {
  readonly passphrase: string;
  readonly files: { readonly public: { readonly text: string }; readonly archive: { readonly text: string }; readonly master: { readonly text: string } };
}
const V = JSON.parse(readFileSync(new URL('../../../test-vectors/stealth-export.json', import.meta.url), 'utf8')) as Vectors;
const api = createStealthExportApi();

const hex = (bytes: Uint8Array): string => `0x${bytesToHex(bytes)}`;
const scalarBytes = (k: bigint): Uint8Array => hexToBytes(k.toString(16).padStart(64, '0'));
const reveal = (s: SecretScalar): string => hex(unsafeRevealSecret(s));

const arbScalar = fc.bigInt({ min: 1n, max: CURVE_ORDER - 1n });
const arbBytes = (n: number): fc.Arbitrary<string> => fc.uint8Array({ minLength: n, maxLength: n }).map(hex);
/** Whole seconds in years 0000-9999, the RFC 3339 range the formats accept. */
const arbTime = fc.integer({ min: -62_167_219_200, max: 253_402_300_799 }).map((s) => `${new Date(s * 1000).toISOString().slice(0, 19)}Z`);

const arbRecord: fc.Arbitrary<{ record: StealthPublicRecord; key: string }> = fc.record({
  k: arbScalar, eph: arbScalar, chainId: fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }), tag: arbBytes(1), blockHash: arbBytes(32),
  blockNumber: fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }), logIndex: fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
  tx: fc.option(arbBytes(32), { nil: undefined }), exportedAt: arbTime,
}).map(({ k, eph, chainId, tag, blockHash, blockNumber, logIndex, tx, exportedAt }) => {
  const secret = secretScalarFromBytes(scalarBytes(k));
  const record: StealthPublicRecord = {
    format: 'ghostpay-stealth-public-v1', version: 1, schemeId: 1, chainId,
    // The address comes from viem (via chain-adapters), the codec's EIP-55 and decompression are checked against it.
    stealthAddress: addressOfSecret(secret),
    publicKey: { encoding: 'secp256k1-compressed', value: hex(secp256k1.getPublicKey(scalarBytes(k), true)) },
    ephemeralPublicKey: hex(secp256k1.getPublicKey(scalarBytes(eph), true)),
    viewTag: tag,
    announcement: { blockHash, blockNumber: blockNumber.toString(), logIndex, ...(tx === undefined ? {} : { transactionHash: tx }) },
    exportedAt,
  };
  return { record, key: reveal(secret) };
});

/** One random edit: replace, insert or delete a character, drawn from ASCII, whitespace and a few non-ASCII units. */
const arbMutation = fc.record({
  kind: fc.constantFrom('replace', 'insert', 'delete'),
  at: fc.nat(),
  ch: fc.oneof(fc.integer({ min: 0x20, max: 0x7e }).map((c) => String.fromCharCode(c)), fc.constantFrom('\n', '\t', '\r', '\u0000', '\u00e9', '\u2028', '"', '\\')),
});
function mutate(text: string, m: { kind: string; at: number; ch: string }): string {
  const at = m.at % text.length;
  if (m.kind === 'delete') return text.slice(0, at) + text.slice(at + 1);
  if (m.kind === 'insert') return text.slice(0, at) + m.ch + text.slice(at);
  return text.slice(0, at) + m.ch + text.slice(at + 1);
}

/** Either the mutated text is refused with a public diagnostic, or it decodes to exactly the original content. */
async function refusedOrIdentical<T>(run: () => Promise<T> | T, original: T): Promise<void> {
  let out: T;
  try {
    out = await run();
  } catch (error) {
    expect(error).toBeInstanceOf(PortableVaultError);
    return;
  }
  expect(out).toEqual(original);
}

describe('stealth export properties', () => {
  it('parse(serialize(record)) is the identity, and the text never holds the key', () => {
    fc.assert(fc.property(arbRecord, ({ record, key }) => {
      const text = api.serializePublicRecord(record);
      expect(api.parsePublicRecord(text)).toEqual(record);
      expect(text.length).toBeLessThanOrEqual(api.STEALTH_EXPORT_LIMITS.publicRecordBytes);
      expect(text).not.toContain(key.slice(2));
      expect(api.detectStealthExportFormat(text)).toBe('public');
    }), { numRuns: 300 });
  });

  it('refuses a record whose public key belongs to any other scalar', () => {
    fc.assert(fc.property(arbRecord, arbScalar, ({ record, key }, other) => {
      fc.pre(BigInt(key) !== other);
      const value = hex(secp256k1.getPublicKey(scalarBytes(other), true));
      const xy = secp256k1.Point.fromBytes(hexToBytes(value.slice(2))).toBytes(false).subarray(1);
      expect(`0x${bytesToHex(keccak_256(xy).subarray(12))}`).not.toBe(record.stealthAddress.toLowerCase());
      expect(() => api.serializePublicRecord({ ...record, publicKey: { encoding: 'secp256k1-compressed', value } })).toThrow(PortableVaultError);
    }), { numRuns: 200 });
  });

  it('a random edit of a public record never yields a different key binding', async () => {
    // A public-only record is not authenticated (it carries no secret and no MAC), so other public fields may change;
    // what the parser guarantees is that the one-time public key and the address stay bound to each other.
    const original = api.parsePublicRecord(V.files.public.text);
    await fc.assert(fc.asyncProperty(arbMutation, async (m) => {
      await refusedOrIdentical(() => {
        const parsed = api.parsePublicRecord(mutate(V.files.public.text, m));
        expect(api.parsePublicRecord(api.serializePublicRecord(parsed))).toEqual(parsed);
        return { stealthAddress: parsed.stealthAddress, publicKey: parsed.publicKey };
      }, { stealthAddress: original.stealthAddress, publicKey: original.publicKey });
    }), { numRuns: 3000 });
  });

  it('a random edit of an encrypted archive never yields different content or keys', async () => {
    const decrypted = await api.decryptPaymentKeys(V.files.archive.text, V.passphrase);
    const original = { header: decrypted.header, keys: decrypted.payments.map((p) => reveal(p.secret)) };
    await fc.assert(fc.asyncProperty(arbMutation, async (m) => {
      const text = mutate(V.files.archive.text, m);
      await refusedOrIdentical(async () => {
        const out = await api.decryptPaymentKeys(text, V.passphrase);
        return { header: out.header, keys: out.payments.map((p) => reveal(p.secret)) };
      }, original);
    }), { numRuns: 60 });
  });

  it('a random edit of a master backup never yields different content or keys', async () => {
    const decrypted = await api.decryptMasterBackup(V.files.master.text, V.passphrase);
    const original = { header: decrypted.header, spend: reveal(decrypted.spendingSecret), view: reveal(decrypted.viewingSecret) };
    await fc.assert(fc.asyncProperty(arbMutation, async (m) => {
      const text = mutate(V.files.master.text, m);
      await refusedOrIdentical(async () => {
        const out = await api.decryptMasterBackup(text, V.passphrase);
        return { header: out.header, spend: reveal(out.spendingSecret), view: reveal(out.viewingSecret) };
      }, original);
    }), { numRuns: 40 });
  });

  it('format detection and every parser refuse arbitrary text with a public diagnostic only', () => {
    fc.assert(fc.property(fc.oneof(fc.string(), fc.json(), fc.jsonValue().map((v) => JSON.stringify({ format: 'ghostpay-stealth-keypair-v1', v }))), (text) => {
      expect(() => api.detectStealthExportFormat(text)).not.toThrow();
      expect(() => api.isUnsupportedStealthExportVersion(text)).not.toThrow();
      for (const run of [() => api.parsePublicRecord(text), () => api.inspectPaymentKeys(text), () => api.inspectMasterBackup(text)]) {
        try { run(); } catch (error) { expect(error).toBeInstanceOf(PortableVaultError); }
      }
    }), { numRuns: 500 });
  });

  it('every derived payment of a random seller is exportable, deep scan included, and the key controls the address', () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 64, maxLength: 64 }), fc.boolean(), (seed, wrongTag) => {
      let i = 0;
      const rng = { getRandomValues: <A extends ArrayBufferView | null>(out: A): A => {
        if (out !== null) { const view = new Uint8Array(out.buffer, out.byteOffset, out.byteLength); for (let j = 0; j < view.length; j++) view[j] = (seed[(i++) % 64] ?? 0) ^ (i >> 6); }
        return out;
      } };
      const keys = generateKeySet(rng);
      const meta = encodeMetaAddress({ spendingPublicKey: keys.spendingPublicKey, viewingPublicKey: keys.viewingPublicKey });
      const payment = deriveStealthPayment(meta);
      const tag = (payment.viewTag[0] ?? 0) ^ (wrongTag ? 0xff : 0);
      const { record, secret } = api.buildVerifiedPayment({
        chainId: 84532,
        announcement: { schemeId: 1n, stealthAddress: payment.stealthAddress, ephemeralPublicKey: hex(payment.ephemeralPublicKey), metadata: `0x${tag.toString(16).padStart(2, '0')}`, blockHash: `0x${'11'.repeat(32)}`, blockNumber: 1n, logIndex: 0 },
        keys,
        exportedAt: new Date(0),
      });
      expect(record.stealthAddress).toBe(payment.stealthAddress);
      expect(addressOfSecret(secret)).toBe(payment.stealthAddress);
      expect(parseCompressedPoint(hexToBytes(record.publicKey.value.slice(2)))).toEqual(secp256k1.getPublicKey(unsafeRevealSecret(secret), true));
      expect(record.viewTag).toBe(`0x${tag.toString(16).padStart(2, '0')}`);
    }), { numRuns: 40 });
  });
});

/**
 * Type-contract-violating JS values (PR #919 review): sparse and nullish lists, throwing getters and Proxy traps,
 * inherited format/version/keys, and secrets whose reported length differs from their bytes. Seeded, so every run is the
 * same 2000+ cases; each must end in one named public diagnostic, never a raw exception, and never reach the KDF.
 */
describe('stealth export hostile JS inputs (seeded)', () => {
  const SEED = 9_192_026;
  const N = 1 << 14;
  const LEAK = 'LEAK-5d2c80';
  const boom = (): never => { throw new Error(LEAK); };
  const trapped = <T extends object>(target: T): T => new Proxy(target, { get: boom, has: boom, ownKeys: boom, getOwnPropertyDescriptor: boom, getPrototypeOf: boom });
  const revoked = <T extends object>(target: T): T => { const r = Proxy.revocable(target, {}); r.revoke(); return r.proxy; };
  const getterOn = (base: object, key: string): object => Object.defineProperty({ ...base }, key, { get: boom, enumerable: true, configurable: true });
  /** The bytes of `bytes` with a `length` that claims something else (what a Uint8Array subclass with `get length()` shows a reader). */
  const lying = (bytes: Uint8Array, claimed: number): unknown => Object.defineProperty(Uint8Array.from(bytes), 'length', { get: () => claimed });
  const omit = (record: object, key: string): object => Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

  const POOL: VerifiedStealthPayment[] = [1n, 2n, 3n, 4n].map((i) => {
    const secret = secretScalarFromBytes(scalarBytes(0x2000n + i));
    const record: StealthPublicRecord = {
      format: 'ghostpay-stealth-public-v1', version: 1, schemeId: 1, chainId: 84532,
      stealthAddress: addressOfSecret(secret),
      publicKey: { encoding: 'secp256k1-compressed', value: hex(secp256k1.getPublicKey(scalarBytes(0x2000n + i), true)) },
      ephemeralPublicKey: hex(secp256k1.getPublicKey(scalarBytes(0x3000n + i), true)),
      viewTag: '0x7f', announcement: { blockHash: `0x${'cd'.repeat(32)}`, blockNumber: String(100n + i), logIndex: Number(i) }, exportedAt: '2026-01-01T00:00:00Z',
    };
    return { record, secret };
  });
  const keyOf = (p: VerifiedStealthPayment): Uint8Array => unsafeRevealSecret(p.secret);
  const RECORD_KEYS = ['format', 'version', 'schemeId', 'chainId', 'stealthAddress', 'publicKey', 'ephemeralPublicKey', 'viewTag', 'announcement', 'exportedAt'];
  /** Never a safe integer or a family identifier, so a member holding one is invalid rather than an unsupported version. */
  const JUNK: unknown[] = [undefined, null, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '', 'x', true, false, [], {}, Symbol('junk'), 10n, () => 0];
  /** Neither a string (which would reach the KDF as a passphrase) nor undefined (which means "not set"). */
  const NOT_STRING = JUNK.filter((j) => typeof j !== 'string' && j !== undefined);
  const BAD_N: unknown[] = [0, 1000, 3 << 14, 1 << 19, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, '16384', '', true, 10n, {}, [], Symbol('n'), () => 0];

  const importKey = vi.spyOn(globalThis.crypto.subtle, 'importKey');
  beforeAll(() => { importKey.mockClear(); });
  afterAll(() => { importKey.mockRestore(); });

  // family: the hostile class a case belongs to, counted to prove each class was really drawn.
  const RECORD_FAULTS: Record<string, { family: string; make: (r: StealthPublicRecord, key: string, junk: unknown) => unknown }> = {
    junk: { family: 'nullish', make: (_r, _k, junk) => junk },
    junkMember: { family: 'nullish', make: (r, key, junk) => ({ ...r, [key]: junk }) },
    inheritedAll: { family: 'inherited', make: (r) => Object.create(r) as object },
    inheritedLater: { family: 'inherited', make: (r) => Object.assign(Object.create({ format: 'ghostpay-stealth-public-v2', version: 2 }) as object, omit(omit(r, 'format'), 'version')) },
    inheritedSame: { family: 'inherited', make: (r) => Object.assign(Object.create({ format: 'ghostpay-stealth-public-v1', version: 1 }) as object, omit(omit(r, 'format'), 'version')) },
    inheritedNested: { family: 'inherited', make: (r) => ({ ...r, announcement: Object.create(r.announcement) as object }) },
    missingMember: { family: 'shape', make: (r, key) => omit(r, key) },
    extraMember: { family: 'shape', make: (r, key) => ({ ...r, [`${key}X`]: 1 }) },
    getterMember: { family: 'getter', make: (r, key) => getterOn(r, key) },
    getterNested: { family: 'getter', make: (r) => ({ ...r, publicKey: getterOn(r.publicKey, 'value') }) },
    trapped: { family: 'proxy', make: (r) => trapped({ ...r }) },
    revoked: { family: 'proxy', make: (r) => revoked({ ...r }) },
  };
  const RECORD_FAULT_NAMES = Object.keys(RECORD_FAULTS);

  const SECRET_FAULTS: Record<string, { family: string; make: (p: VerifiedStealthPayment, other: VerifiedStealthPayment, junk: unknown, n: number) => unknown }> = {
    junk: { family: 'nullish', make: (_p, _o, junk) => junk },
    otherKey: { family: 'mismatch', make: (_p, o) => o.secret },
    zeroKey: { family: 'mismatch', make: () => new Uint8Array(32) },
    longer: { family: 'spoofed-length', make: (p, _o, _j, n) => { const b = new Uint8Array(33 + (n % 8)); b.set(keyOf(p)); return lying(b, 32); } },
    shorter: { family: 'spoofed-length', make: (p, _o, _j, n) => lying(keyOf(p).slice(0, n % 31), 32) },
    liesAboutReal: { family: 'spoofed-length', make: (p, _o, _j, n) => lying(keyOf(p), [0, 1, 31, 33, 64, 2 ** 32][n % 6] as number) },
    forged: { family: 'proxy', make: () => Object.create(Uint8Array.prototype) as object },
    proxied: { family: 'proxy', make: (p) => new Proxy(Uint8Array.from(keyOf(p)), {}) },
    trapped: { family: 'proxy', make: (p) => trapped(Uint8Array.from(keyOf(p))) },
    revoked: { family: 'proxy', make: (p) => revoked(Uint8Array.from(keyOf(p))) },
  };
  const SECRET_FAULT_NAMES = Object.keys(SECRET_FAULTS);

  interface Hostile { readonly family: string; readonly code: string; readonly items: unknown; readonly options: unknown }
  const GOOD_OPTIONS = { scope: 'selected', passphrase: V.passphrase, N };
  const KNOBS = fc.record({ kind: fc.nat(13), count: fc.integer({ min: 1, max: POOL.length }), at: fc.nat(3), a: fc.nat(1000), b: fc.nat(1000) });

  function build({ kind, count, at, a, b }: { kind: number; count: number; at: number; a: number; b: number }): Hostile {
    const entries: { record: unknown; secret: unknown }[] = POOL.slice(0, count).map((p) => ({ record: structuredClone(p.record), secret: p.secret }));
    const index = at % count;
    const junk = JUNK[a % JUNK.length];
    const key = RECORD_KEYS[b % RECORD_KEYS.length] as string;
    const invalidRecord = 'error.stealthExport.invalidRecord';
    const withItems = (items: unknown, family: string, code = invalidRecord, options: unknown = GOOD_OPTIONS): Hostile => ({ family, code, items, options });
    const withOptions = (options: unknown, family: string, code: string): Hostile => ({ family, code, items: entries, options });
    switch (kind) {
      case 0: case 1: case 2: {
        const name = RECORD_FAULT_NAMES[a % RECORD_FAULT_NAMES.length] as string;
        const fault = RECORD_FAULTS[name] as (typeof RECORD_FAULTS)[string];
        entries[index] = { record: fault.make(entries[index]?.record as StealthPublicRecord, key, junk), secret: POOL[index]?.secret };
        return withItems(entries, fault.family);
      }
      case 3: case 4: {
        const name = SECRET_FAULT_NAMES[a % SECRET_FAULT_NAMES.length] as string;
        const fault = SECRET_FAULTS[name] as (typeof SECRET_FAULTS)[string];
        entries[index] = { record: entries[index]?.record, secret: fault.make(POOL[index] as VerifiedStealthPayment, POOL[(index + 1) % POOL.length] as VerifiedStealthPayment, junk, b) };
        return withItems(entries, fault.family, 'error.stealthExport.keyDoesNotMatch');
      }
      case 5: { const items: unknown[] = entries; items[index] = junk; return withItems(items, 'nullish'); }
      case 6: { const items: unknown[] = entries; items[index] = b % 2 === 0 ? { get record(): never { return boom(); }, secret: POOL[index]?.secret } : { record: entries[index]?.record, get secret(): never { return boom(); } }; return withItems(items, 'getter'); }
      case 7: { const items: unknown[] = entries; Reflect.deleteProperty(items, index); return withItems(items, 'sparse'); }
      case 8: { const items: unknown[] = entries; items.length = count + 1 + (b % 4); return withItems(items, 'sparse'); }
      case 9: { const items: unknown[] = entries; items.length = 2 ** 32 - 1; return withItems(items, 'sparse'); }
      case 10: return withItems([trapped(entries), revoked(entries), new Proxy(entries, { get: boom })][b % 3], 'proxy');
      case 11: return withItems([junk, { length: 1, 0: entries[0] }, new Set(entries), 'x', {}][a % 5], 'notArray', 'error.stealthExport.scopeMismatch');
      case 12: {
        const options = [
          { family: 'nullish', code: 'error.keystore.passphraseShort', value: junk }, { family: 'proxy', code: 'error.keystore.passphraseShort', value: [trapped({}), revoked({})][b % 2] },
          { family: 'getter', code: 'error.keystore.passphraseShort', value: getterOn(GOOD_OPTIONS, 'passphrase') },
          { family: 'getter', code: 'error.stealthExport.invalidScryptCost', value: getterOn(GOOD_OPTIONS, 'N') },
          { family: 'getter', code: 'error.stealthExport.scopeMismatch', value: getterOn(GOOD_OPTIONS, 'scope') },
        ][a % 5] as { family: string; code: string; value: unknown };
        return withOptions(options.value, options.family, options.code);
      }
      default: {
        const member = [
          { code: 'error.keystore.passphraseShort', value: { ...GOOD_OPTIONS, passphrase: [undefined, null, 7, {}, [], Symbol('p'), () => 0][b % 7] } },
          { code: 'error.stealthExport.invalidScryptCost', value: { ...GOOD_OPTIONS, N: BAD_N[b % BAD_N.length] } },
          { code: 'error.stealthExport.scopeMismatch', value: { ...GOOD_OPTIONS, scope: [undefined, null, 'x', 'ALL', ['single'], 7, {}][b % 7] } },
        ][a % 3] as { code: string; value: unknown };
        return withOptions(member.value, 'nullish', member.code);
      }
    }
  }

  async function refusal(run: () => unknown): Promise<string> {
    try {
      await run();
    } catch (error) {
      expect(error).toBeInstanceOf(PortableVaultError);
      const e = error as PortableVaultError;
      expect(e.message).toBe(e.code);
      expect(`${String(error)} ${JSON.stringify(error)} ${e.stack ?? ''}`).not.toContain(LEAK);
      return e.code;
    }
    throw new Error('expected a refusal');
  }

  it('hostile payment lists, records, secrets and options are refused with one public diagnostic before any KDF work', async () => {
    const seen = new Map<string, number>();
    importKey.mockClear();
    await fc.assert(fc.asyncProperty(KNOBS, async (knobs) => {
      const hostile = build(knobs);
      seen.set(hostile.family, (seen.get(hostile.family) ?? 0) + 1);
      expect(await refusal(() => api.encryptPaymentKeys(hostile.items as never, hostile.options as never)), hostile.family).toBe(hostile.code);
    }), { seed: SEED, numRuns: 2500 });
    expect(importKey).not.toHaveBeenCalled();
    for (const family of ['sparse', 'nullish', 'getter', 'inherited', 'spoofed-length', 'proxy', 'shape', 'mismatch', 'notArray']) expect(seen.get(family) ?? 0, family).toBeGreaterThanOrEqual(25);
    expect([...seen.values()].reduce((a, b) => a + b, 0)).toBe(2500);
  });

  it('a hostile record or key is refused by the record codecs, with or without a polluted Object.prototype', async () => {
    const polluted = <T,>(on: boolean, body: () => T): T => {
      if (!on) return body();
      for (const [k, v] of [['format', 'ghostpay-stealth-public-v2'], ['version', 2]] as const) Object.defineProperty(Object.prototype, k, { value: v, configurable: true, writable: true, enumerable: false });
      try {
        return body();
      } finally {
        for (const k of ['format', 'version']) Reflect.deleteProperty(Object.prototype, k);
      }
    };
    await fc.assert(fc.asyncProperty(fc.record({ pick: fc.nat(3), a: fc.nat(1000), b: fc.nat(1000), pollute: fc.boolean(), secretFault: fc.boolean() }), async ({ pick, a, b, pollute, secretFault }) => {
      const p = POOL[pick] as VerifiedStealthPayment;
      const junk = JUNK[a % JUNK.length];
      const key = RECORD_KEYS[b % RECORD_KEYS.length] as string;
      if (secretFault) {
        const fault = SECRET_FAULTS[SECRET_FAULT_NAMES[a % SECRET_FAULT_NAMES.length] as string] as (typeof SECRET_FAULTS)[string];
        const secret = fault.make(p, POOL[(pick + 1) % POOL.length] as VerifiedStealthPayment, junk, b);
        expect(await refusal(() => polluted(pollute, () => api.formatRawPrivateKey(structuredClone(p.record), secret as never)))).toBe('error.stealthExport.keyDoesNotMatch');
        return;
      }
      const fault = RECORD_FAULTS[RECORD_FAULT_NAMES[a % RECORD_FAULT_NAMES.length] as string] as (typeof RECORD_FAULTS)[string];
      const record = fault.make(structuredClone(p.record), key, junk);
      expect(await refusal(() => polluted(pollute, () => api.serializePublicRecord(record as never)))).toBe('error.stealthExport.invalidRecord');
      expect(await refusal(() => polluted(pollute, () => api.formatRawPrivateKey(record as never, p.secret)))).toBe('error.stealthExport.invalidRecord');
    }), { seed: SEED + 1, numRuns: 2000 });
    // The same record codecs still accept every genuine record.
    for (const p of POOL) expect(api.parsePublicRecord(api.serializePublicRecord(p.record))).toEqual(p.record);
  });

  it('hostile master keys and options, open options and non-string inputs are refused with one public diagnostic', async () => {
    const master = { passphrase: V.passphrase, exportedAt: new Date(0), N };
    const goodSecret = (POOL[0] as VerifiedStealthPayment).secret;
    importKey.mockClear();
    await fc.assert(fc.asyncProperty(fc.record({ kind: fc.nat(6), a: fc.nat(1000), b: fc.nat(1000) }), async ({ kind, a, b }) => {
      const junk = JUNK[a % JUNK.length];
      const fault = SECRET_FAULTS[SECRET_FAULT_NAMES[a % SECRET_FAULT_NAMES.length] as string] as (typeof SECRET_FAULTS)[string];
      const bad = fault.make(POOL[0] as VerifiedStealthPayment, POOL[1] as VerifiedStealthPayment, junk, b);
      const pair = b % 2 === 0 ? { spendingSecret: bad, viewingSecret: goodSecret } : { spendingSecret: goodSecret, viewingSecret: bad };
      const keys: unknown = [pair, junk, trapped({}), revoked({}), getterOn(pair, b % 2 === 0 ? 'spendingSecret' : 'viewingSecret')][b % 5];
      const text = [junk, trapped({}), revoked({}), Symbol('t'), 10n][a % 5];
      switch (kind) {
        case 0:
          // `otherKey` is a genuine second scalar, so a pair holding it is a valid backup, not a hostile input.
          if (bad === (POOL[1] as VerifiedStealthPayment).secret && keys === pair) return;
          expect(await refusal(() => api.encryptMasterBackup(keys as never, master))).toBe('error.stealthExport.masterKeysDoNotMatch');
          return;
        case 1: expect(await refusal(() => api.encryptMasterBackup({ spendingSecret: goodSecret, viewingSecret: (POOL[1] as VerifiedStealthPayment).secret }, [junk, trapped({}), revoked({})][b % 3] as never))).toBe('error.keystore.passphraseShort'); return;
        case 2: expect(await refusal(() => api.encryptMasterBackup({ spendingSecret: goodSecret, viewingSecret: (POOL[1] as VerifiedStealthPayment).secret }, getterOn(master, ['passphrase', 'N', 'exportedAt'][b % 3] as string) as never))).toBe(['error.keystore.passphraseShort', 'error.stealthExport.invalidScryptCost', 'error.stealthExport.invalidTime'][b % 3]); return;
        case 3: expect(await refusal(() => api.encryptMasterBackup({ spendingSecret: goodSecret, viewingSecret: (POOL[1] as VerifiedStealthPayment).secret }, { ...master, exportedAt: [junk, 0, '2020-01-01T00:00:00Z', new Date(Number.NaN), {}][b % 5] } as never))).toBe('error.stealthExport.invalidTime'); return;
        case 4: expect(await refusal(() => api.decryptPaymentKeys(V.files.archive.text, 'p', [null, trapped({}), revoked({}), getterOn({}, 'expectedChainId'), { expectedChainId: NOT_STRING[a % NOT_STRING.length] }][b % 5] as never))).toBe('error.stealthExport.invalidChain'); return;
        case 5:
          for (const run of [() => api.decryptPaymentKeys(text as never, 'p'), () => api.decryptMasterBackup(text as never, 'p'), () => api.inspectPaymentKeys(text as never), () => api.inspectMasterBackup(text as never), () => api.parsePublicRecord(text as never)]) expect(await refusal(run)).toBe('error.stealthExport.invalidFile');
          expect(api.detectStealthExportFormat(text)).toBeUndefined();
          expect(api.isUnsupportedStealthExportVersion(text)).toBe(false);
          return;
        default:
          for (const run of [() => api.decryptPaymentKeys(V.files.archive.text, NOT_STRING[a % NOT_STRING.length] as never), () => api.decryptMasterBackup(V.files.master.text, NOT_STRING[a % NOT_STRING.length] as never)]) expect(await refusal(run)).toBe('error.stealthExport.wrongPassphraseOrModified');
      }
    }), { seed: SEED + 2, numRuns: 1500 });
    expect(importKey).not.toHaveBeenCalled();
  });

  it('a secret that changes between reads is refused or exported whole: never a file whose key does not control its header', async () => {
    const [P, Q, R] = POOL as [VerifiedStealthPayment, VerifiedStealthPayment, VerifiedStealthPayment];
    const master = { passphrase: V.passphrase, exportedAt: new Date(0), N };
    /** Each class shows `a` first and `b` from read/call `swapAt` on (1-based), through a different hook. */
    const SWAPS: Record<string, (a: Uint8Array, b: Uint8Array, swapAt: number) => unknown> = {
      lengthGetter: (a, b, swapAt) => {
        const u = Uint8Array.from(a);
        let reads = 0;
        return Object.defineProperty(u, 'length', { get: () => { reads += 1; if (reads === swapAt) u.set(b); return 32; } });
      },
      forgedIterator: (a, b, swapAt) => {
        let calls = 0;
        return Object.setPrototypeOf({ length: 32, *[Symbol.iterator]() { calls += 1; yield* calls < swapAt ? a : b; } }, Uint8Array.prototype) as object;
      },
      iteratorTrap: (a, b, swapAt) => {
        let calls = 0;
        return new Proxy(Uint8Array.from(a), {
          get: (t, p) => {
            if (p === Symbol.iterator) return () => { calls += 1; return (calls < swapAt ? a : b)[Symbol.iterator](); };
            return p === 'length' ? 32 : Reflect.get(t, p) as unknown;
          },
        });
      },
    };
    const NAMES = Object.keys(SWAPS);
    const seen = new Map<string, number>();
    /** Either `exportFile` refuses with `refusal`, or what it wrote opens (and so its key controls its header). */
    async function refusedOrWhole(name: string, refusal: string, exportFile: () => Promise<string> | string, check: (out: string) => Promise<void> | void): Promise<void> {
      let out: string;
      try {
        out = await exportFile();
      } catch (error) {
        expect(error, name).toBeInstanceOf(PortableVaultError);
        expect((error as PortableVaultError).code, name).toBe(refusal);
        return;
      }
      await check(out);
    }
    await fc.assert(fc.asyncProperty(fc.record({ cls: fc.nat(NAMES.length - 1), target: fc.nat(3), swapAt: fc.integer({ min: 1, max: 4 }) }), async ({ cls, target, swapAt }) => {
      const name = NAMES[cls] as string;
      seen.set(name, (seen.get(name) ?? 0) + 1);
      const swap = (): unknown => (SWAPS[name] as (typeof SWAPS)[string])(keyOf(P), keyOf(Q), swapAt);
      const opts = { passphrase: V.passphrase, N };
      switch (target) {
        case 0:
          await refusedOrWhole(name, 'error.stealthExport.keyDoesNotMatch', () => api.encryptPaymentKeys([{ record: P.record, secret: swap() }] as never, { ...opts, scope: 'single' }), async (t) => { expect((await api.decryptPaymentKeys(t, V.passphrase)).payments).toHaveLength(1); });
          return;
        case 1:
          await refusedOrWhole(name, 'error.stealthExport.keyDoesNotMatch', () => api.encryptPaymentKeys([R, { record: P.record, secret: swap() }] as never, { ...opts, scope: 'selected' }), async (t) => { expect((await api.decryptPaymentKeys(t, V.passphrase)).payments).toHaveLength(2); });
          return;
        case 2:
          await refusedOrWhole(name, 'error.stealthExport.keyDoesNotMatch', () => api.formatRawPrivateKey(P.record, swap() as never), (text) => {
            const printed = /Private key: (0x[0-9a-f]{64})\n/.exec(text)?.[1] as string;
            expect(addressOfSecret(secretScalarFromBytes(hexToBytes(printed.slice(2))))).toBe(P.record.stealthAddress);
          });
          return;
        default:
          await refusedOrWhole(name, 'error.stealthExport.masterKeysDoNotMatch', () => api.encryptMasterBackup((swapAt % 2 === 0 ? { spendingSecret: swap(), viewingSecret: R.secret } : { spendingSecret: R.secret, viewingSecret: swap() }) as never, master), async (t) => {
            const opened = await api.decryptMasterBackup(t, V.passphrase);
            expect(opened.header).toEqual(api.inspectMasterBackup(t));
          });
      }
    }), { seed: SEED + 3, numRuns: 120 });
    for (const name of NAMES) expect(seen.get(name) ?? 0, name).toBeGreaterThanOrEqual(25);
  });
});
