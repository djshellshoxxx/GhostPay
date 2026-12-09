// Seeded hostile-input fuzzing of the bundled manifest loader (loadBundledManifest -> loadDeployment -> signature).
// Oracle: never throws; returns absent/invalid/loaded; anything `loaded` is release-signed and semantically identical
// to the signed manifest, and its canonical form with the signature loads again; no prototype pollution; <250 ms.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonicalManifestJson, loadDeployment, manifestDigest } from '@ghostpay/chain-adapters';
import { fakeManifestJson } from '../test/fakeManifest';
import { loadBundledManifest, type ManifestState } from './manifest';

const SEED = 0x3a1f_e57d;
const CHAIN = 84532;
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
// Fixed test key (never a release key): deterministic RFC 6979 signatures keep every run identical.
const PRIVATE = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const KEY = hex(secp256k1.getPublicKey(PRIVATE, true));
const UNSIGNED = fakeManifestJson(CHAIN);
const ORIGINAL = loadDeployment(UNSIGNED, CHAIN);
const sign = (m: ReturnType<typeof loadDeployment>): string =>
  `0x${hex(secp256k1.sign(Uint8Array.from(manifestDigest(m).slice(2).match(/../g) ?? [], (p) => parseInt(p, 16)), PRIVATE, { prehash: false, lowS: true }))}`;
const SIGNATURE = sign(ORIGINAL);
const SIGNED_OBJ = { ...(JSON.parse(UNSIGNED) as Record<string, unknown>), signature: SIGNATURE };
const SIGNED = JSON.stringify(SIGNED_OBJ);

function check(text: string, chainId = CHAIN): ManifestState {
  const started = performance.now();
  let state: ManifestState | undefined;
  expect(() => { state = loadBundledManifest(chainId, { [String(chainId)]: text }, [KEY]); }).not.toThrow();
  expect(performance.now() - started).toBeLessThan(250);
  expect(Object.prototype).not.toHaveProperty('polluted');
  const s = state!;
  expect(['absent', 'invalid', 'loaded']).toContain(s.status);
  if (s.status === 'loaded') {
    expect(s.trust).toBe('signed');
    // Whatever text was accepted, it must mean exactly the signed manifest.
    expect(canonicalManifestJson(s.manifest)).toBe(canonicalManifestJson(ORIGINAL));
    const again = loadBundledManifest(CHAIN, { [String(CHAIN)]: JSON.stringify({ ...(JSON.parse(canonicalManifestJson(s.manifest)) as object), signature: SIGNATURE }) }, [KEY]);
    expect(again.status).toBe('loaded');
  } else if (s.status === 'invalid') {
    expect(typeof s.reason).toBe('string');
  }
  return s;
}

const FIELDS = Object.keys(SIGNED_OBJ);
const HOSTILE: unknown[] = [null, true, 0, -0, -1, 1.5, 2 ** 53, 1e308, '', ' ', '0x', '0X' + '11'.repeat(20), '0x' + '11'.repeat(19), '0x' + 'g1'.repeat(20),
  '0x' + '1'.repeat(41), '０x' + '11'.repeat(20), '0x' + '11'.repeat(20) + '\u200b', '\u202e', [], {}, { __proto__: { polluted: 1 } }, 'x'.repeat(100_000)];

const structural = fc.tuple(fc.constantFrom(...FIELDS, 'extra', '__proto__', 'constructor'), fc.constantFrom(...HOSTILE, undefined)).map(([field, value]) => {
  const o: Record<string, unknown> = structuredClone(SIGNED_OBJ);
  if (value === undefined) delete o[field]; else Object.defineProperty(o, field, { value, enumerable: true, configurable: true, writable: true });
  return JSON.stringify(o);
});

const ADDR = /"(router|sweepRelayer|feeRecipient|announcer)":"(0x[0-9a-fA-F]{40})"/g;
const textual = fc.tuple(fc.nat(), fc.constantFrom(
  (t: string, n: number) => t.slice(0, n % (t.length + 1)),
  (t: string) => t.replace(/^\{/, '{"__proto__":{"polluted":1},'),
  (t: string) => t.replace(/^\{/, '{"constructor":{"prototype":{"polluted":1}},'),
  (t: string) => t.replace(/^\{/, '{"feeRecipient":"0x9999999999999999999999999999999999999999",'),
  (t: string) => t.replace(/\}$/, ',"feeRecipient":"0x9999999999999999999999999999999999999999"}'),
  (t: string) => t.replace(/\}$/, `,"chainId":${CHAIN + 1}}`),
  (t: string) => t.replace(/"feeBps":\d+/, '"feeBps":25.0'),
  (t: string) => t.replace(/"feeBps":\d+/, '"feeBps":2.5e1'),
  (t: string) => t.replace(/"feeBps":\d+/, '"feeBps":-0'),
  (t: string) => t.replace(/"feeBps":\d+/, '"feeBps":NaN'),
  (t: string) => t.replace(/"chainId":\d+/, `"chainId":${CHAIN}.0`),
  (t: string) => t.replace(ADDR, (_m, k: string, a: string) => `"${k}":"${a.toLowerCase()}"`),
  (t: string) => t.replace(ADDR, (_m, k: string, a: string) => `"${k}":"${a.toUpperCase().replace('0X', '0x')}"`),
  (t: string) => t.replace(/"signature":"0x([0-9a-f]+)"/, (_m, s: string) => `"signature":"0x${s.toUpperCase()}"`),
  (t: string) => t.replace(/"signature":"0x[0-9a-f]+"/, `"signature":"0x${'00'.repeat(64)}"`),
  (t: string) => t.replace(/"signature":"0x([0-9a-f]+)"/, (_m, s: string) => `"signature":"0x${s.slice(0, 64)}${(BigInt(secp256k1.Point.CURVE().n) - BigInt('0x' + s.slice(64))).toString(16).padStart(64, '0')}"`),
  (t: string) => JSON.stringify(JSON.parse(t), null, 2),
  (t: string) => `\uFEFF${t}`,
  () => `${'['.repeat(10_000)}${']'.repeat(10_000)}`,
  (t: string) => t + ' '.repeat(2_000_000),
)).map(([n, f]) => f(SIGNED, n));

describe('bundled manifest loader under hostile input (seeded)', () => {
  it('the signed fixture loads and an unchanged re-serialisation loads again', () => {
    expect(check(SIGNED).status).toBe('loaded');
  });
  it('structural field mutations', () => {
    fc.assert(fc.property(structural, (t) => { check(t); }), { seed: SEED, numRuns: 400 });
  });
  it('raw-text mutations (duplicate keys, prototype keys, number forms, address case, high-s and zero signatures, size)', () => {
    fc.assert(fc.property(textual, (t) => { check(t); }), { seed: SEED + 1, numRuns: 400 });
  });
  it('arbitrary text and wrong chain ids', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 200 }), fc.constantFrom(CHAIN, 1, 8453, 0, -1, 2 ** 53), (t, c) => { check(t, c); }), { seed: SEED + 2, numRuns: 400 });
    expect(check(SIGNED, 8453).status).not.toBe('loaded');
  });
});
