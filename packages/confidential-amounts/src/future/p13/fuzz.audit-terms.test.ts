/**
 * Audit fuzz campaign (2026-12-09): signed confidential terms at volume.
 * - sign/verify differential: the product's signature is checked by an oracle that rebuilds the signed message itself
 *   (own sorted-key JSON, own domain bytes, keccak, noble verify with low-s), and the oracle's own signature over the
 *   same message must be accepted by the product (both directions);
 * - payload validation differential: random, often invalid payloads against restated validity rules;
 * - malleability: high-s twins, wrong-domain and prehashed signatures, cross-terms field and signature swaps, case
 *   changes, extra/missing keys, chain/mode/asset edits; accepted only when the object equals an original;
 * - text mutations of the canonical file: accepted only when the parsed object equals the original (soundness), and
 *   always accepted for whitespace/key-order rewrites (completeness);
 * - `assertSettlementMode` against a restated decision table.
 * Synthetic keys (small public scalars and fast-check scalars); no network.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { P13Error } from './errors.js';
import { PRIVACY_MODE_IDS, selectableModes, type PrivacyModeId } from './modes.js';
import {
  CONFIDENTIAL_TERMS_DOMAIN,
  MAX_TERMS_JSON_BYTES,
  assertSettlementMode,
  confidentialTermsJson,
  parseConfidentialTerms,
  signConfidentialTerms,
  verifyConfidentialTerms,
  type TermsPayloadInput,
} from './terms.js';
import { auditAssert, auditRuns, auditTimeout } from '../../audit-fuzz.testutil.js';

const N = secp256k1.Point.Fn.ORDER;
const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));
const scalarBytes = (k: bigint): Uint8Array => fromHex(k.toString(16).padStart(64, '0'));

/** Oracle canonical JSON: keys sorted by UTF-16 code units, no whitespace, JSON.stringify for scalars. */
function canon(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(',')}}`;
}
const PAYLOAD_KEYS = ['asset', 'chainId', 'invoiceDigest', 'privacyMode', 'schema', 'signerPublicKey', 'version'];
function oracleMessage(t: Record<string, unknown>, domain = CONFIDENTIAL_TERMS_DOMAIN): Uint8Array {
  const payload = Object.fromEntries(PAYLOAD_KEYS.map((k) => [k, t[k]]));
  return keccak_256(new TextEncoder().encode(domain + canon(payload)));
}
function deepEqual(a: unknown, b: unknown): boolean {
  return canon(a) === canon(b) && JSON.stringify(Object.keys((a ?? {})).sort()) === JSON.stringify(Object.keys((b ?? {})).sort());
}

/** Restated payload validity (terms.ts docs + ADR-0030): returns false for anything the product must refuse. */
function oracleValidInput(p: Record<string, unknown>): boolean {
  const keys = Object.keys(p).sort().join(',');
  if (keys !== 'asset,chainId,invoiceDigest,privacyMode') return false;
  if (typeof p['invoiceDigest'] !== 'string' || !/^0x[0-9a-f]{64}$/.test(p['invoiceDigest'])) return false;
  const c = p['chainId'];
  if (typeof c !== 'number' || !Number.isSafeInteger(c) || c < 1) return false;
  const mode = p['privacyMode'];
  if (mode === 'standard') return p['asset'] === null;
  if (mode !== 'confidential-fhe' && mode !== 'shielded-zk') return false;
  const a = p['asset'];
  if (typeof a !== 'object' || a === null || Array.isArray(a)) return false;
  const ak = Object.keys(a).sort().join(',');
  if (ak !== 'manifestDigest,protocolId') return false;
  const { protocolId, manifestDigest } = a as Record<string, unknown>;
  if (typeof protocolId !== 'string' || protocolId.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(protocolId)) return false;
  if (typeof manifestDigest !== 'string' || !/^(?:sha256|keccak256):[0-9a-f]{64}$/.test(manifestDigest)) return false;
  if (mode === 'confidential-fhe') return protocolId === 'ct1-zama';
  return protocolId !== 'ct1-zama' && protocolId !== 'ctm-cleartext';
}

function code(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (e) {
    if (e instanceof P13Error) return e.code;
    throw e;
  }
}

// ---- generators ------------------------------------------------------------------------------------------------------
const hex64 = fc.uint8Array({ minLength: 32, maxLength: 32 }).map(toHex);
const validInput: fc.Arbitrary<TermsPayloadInput> = fc
  .record({
    digest: hex64,
    chainId: fc.oneof(fc.constantFrom(1, 31337, 11155111, Number.MAX_SAFE_INTEGER), fc.integer({ min: 1, max: 2 ** 40 })),
    mode: fc.constantFrom<PrivacyModeId>(...PRIVACY_MODE_IDS),
    shielded: fc.stringMatching(/^[a-z0-9]{1,8}(?:-[a-z0-9]{1,8}){0,3}$/).filter((s) => s !== 'ct1-zama' && s !== 'ctm-cleartext'),
    md: fc.tuple(fc.constantFrom('sha256', 'keccak256'), hex64).map(([a, h]) => `${a}:${h}`),
  })
  .map((r) => ({
    invoiceDigest: `0x${r.digest}`,
    chainId: r.chainId,
    privacyMode: r.mode,
    asset: r.mode === 'standard' ? null : { protocolId: r.mode === 'confidential-fhe' ? 'ct1-zama' : r.shielded, manifestDigest: r.md },
  }));
const keyArb = fc.oneof(fc.bigInt({ min: 1n, max: N - 1n }), fc.constantFrom(1n, 2n, N - 1n, N - 2n, 7n));

const HEAVY = auditRuns(100, 'heavy');
const TH = auditTimeout(HEAVY, 12);
const CHEAP = auditRuns(200);
const TC = auditTimeout(CHEAP, 0.2);

describe('audit fuzz: signed confidential terms', () => {
  it('sign/verify differential in both directions (product signature vs oracle message; oracle signature vs product)', () => {
    let fhe = 0;
    auditAssert(
      'audit.terms.sign-verify-differential',
      fc.property(validInput, keyArb, fc.nat(), (input, k, rot) => {
        const key = scalarBytes(k);
        const t = signConfidentialTerms(input, key);
        // product -> oracle
        expect(t.signerPublicKey).toBe(toHex(secp256k1.getPublicKey(key, true)));
        expect(t.signature).toMatch(/^[0-9a-f]{128}$/);
        const sig = fromHex(t.signature);
        const s = BigInt(`0x${t.signature.slice(64)}`);
        expect(s <= N / 2n && s > 0n).toBe(true);
        const msg = oracleMessage(t as unknown as Record<string, unknown>);
        expect(secp256k1.verify(sig, msg, fromHex(t.signerPublicKey), { prehash: false, lowS: true })).toBe(true);
        expect(confidentialTermsJson(t)).toBe(canon(t));
        // oracle -> product: an independently produced (random-nonce, low-s) signature over the oracle message verifies.
        const own = secp256k1.sign(msg, key, { prehash: false, lowS: true, extraEntropy: true });
        const mine: Record<string, unknown> = { ...(t as unknown as Record<string, unknown>), signature: toHex(own) };
        expect(verifyConfidentialTerms(mine)).toBe(true);
        // Any key order in the file parses to the same frozen copy.
        const keys = Object.keys(mine);
        const rotated = Object.fromEntries(keys.map((_, i) => keys[(i + rot) % keys.length] as string).map((kk) => [kk, mine[kk]]));
        const parsed = parseConfidentialTerms(JSON.stringify(rotated, null, rot % 3));
        expect(deepEqual(parsed, mine)).toBe(true);
        expect(Object.isFrozen(parsed)).toBe(true);
        if (input.privacyMode === 'confidential-fhe') fhe++;
      }),
      HEAVY,
    );
    expect(fhe).toBeGreaterThan(0);
  }, TH);

  it('payload validation: random (mostly invalid) payloads are refused exactly when the restated rules say so', () => {
    const anyField = fc.oneof(fc.anything({ maxDepth: 1 }), fc.string({ maxLength: 70 }), fc.integer());
    const mutated = fc.tuple(validInput, fc.constantFrom('invoiceDigest', 'chainId', 'privacyMode', 'asset', 'asset.protocolId', 'asset.manifestDigest', 'extra', 'drop', 'none'), anyField, fc.constantFrom(
      0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, '1', 2 ** 53, `0x${'A'.repeat(64)}`, `0x${'a'.repeat(63)}`, 'ct1-zama', 'ctm-cleartext', null, 'hybrid', 'standard', 'shielded-zk', 'confidential-fhe',
    )).map(([inp, where, any, edge]) => {
      const p: Record<string, unknown> = JSON.parse(JSON.stringify(inp)) as Record<string, unknown>;
      const v = typeof any === 'number' && any % 2 === 0 ? edge : any;
      if (where === 'extra') p['signerPublicKey'] = v;
      else if (where === 'drop') delete p['chainId'];
      else if (where.startsWith('asset.')) {
        if (p['asset'] !== null) (p['asset'] as Record<string, unknown>)[where.slice(6)] = v;
      } else if (where !== 'none') p[where] = v;
      return p;
    });
    const seen = [0, 0];
    auditAssert(
      'audit.terms.payload-validation',
      fc.property(mutated, (p) => {
        const want = oracleValidInput(p);
        seen[want ? 0 : 1]!++;
        expect(code(() => signConfidentialTerms(p as unknown as TermsPayloadInput, scalarBytes(7n)))).toBe(want ? 'ok' : 'P13_TERMS_INVALID');
      }),
      HEAVY,
    );
    expect(seen[0]).toBeGreaterThan(0);
    expect(seen[1]).toBeGreaterThan(0);
  }, TH);

  // Pool of valid terms with precomputed adversarial signatures (wrong domains, prehashed, high-s).
  const POOL = Array.from({ length: 24 }, (_, i) => {
    const key = scalarBytes(BigInt(1000 + i * 7919));
    const mode = PRIVACY_MODE_IDS[i % 3] as PrivacyModeId;
    const t = signConfidentialTerms(
      {
        invoiceDigest: `0x${toHex(keccak_256(new Uint8Array([i])))}`,
        chainId: i % 2 === 0 ? 31337 : 11155111,
        privacyMode: mode,
        asset: mode === 'standard' ? null : { protocolId: mode === 'confidential-fhe' ? 'ct1-zama' : `pool-${i}`, manifestDigest: `sha256:${toHex(keccak_256(new Uint8Array([i, i])))}` },
      },
      key,
    );
    const obj = t as unknown as Record<string, unknown>;
    const s = BigInt(`0x${t.signature.slice(64)}`);
    const adversarial = {
      highS: `${t.signature.slice(0, 64)}${(N - s).toString(16).padStart(64, '0')}`,
      receiptDomain: toHex(secp256k1.sign(oracleMessage(obj, 'GhostPay/receipt/v1\n'), key, { prehash: false, lowS: true })),
      noDomain: toHex(secp256k1.sign(oracleMessage(obj, ''), key, { prehash: false, lowS: true })),
      v2Domain: toHex(secp256k1.sign(oracleMessage(obj, 'GhostPay/confidential-terms/v2\n'), key, { prehash: false, lowS: true })),
      prehashed: toHex(secp256k1.sign(oracleMessage(obj), key, { prehash: true, lowS: true })),
      rOnly: `${t.signature.slice(0, 64)}${'0'.repeat(64)}`,
      rIsN: `${N.toString(16)}${t.signature.slice(64)}`,
    };
    return { t, adversarial };
  });
  const ORIGINALS = POOL.map((p) => canon(p.t));

  it('malleability: high-s, wrong domain, prehash, field and signature swaps, case and key edits never verify', () => {
    const fields = [...PAYLOAD_KEYS, 'signature'];
    const mutation = fc.oneof(
      fc.record({ kind: fc.constant('adv' as const), which: fc.constantFrom('highS', 'receiptDomain', 'noDomain', 'v2Domain', 'prehashed', 'rOnly', 'rIsN') }),
      fc.record({ kind: fc.constant('swap' as const), field: fc.constantFrom(...fields), other: fc.nat() }),
      fc.record({ kind: fc.constant('upper' as const), field: fc.constantFrom('invoiceDigest', 'signerPublicKey', 'signature') }),
      fc.record({ kind: fc.constant('chain' as const), delta: fc.integer({ min: -2, max: 2 }) }),
      fc.record({ kind: fc.constant('mode' as const), mode: fc.constantFrom(...PRIVACY_MODE_IDS) }),
      fc.record({ kind: fc.constant('extra' as const), key: fc.constantFrom('note', '__proto__', 'signature2', 'Signature') }),
      fc.record({ kind: fc.constant('drop' as const), field: fc.constantFrom(...fields) }),
      fc.record({ kind: fc.constant('swap2' as const), a: fc.constantFrom(...fields), b: fc.constantFrom(...fields) }),
    );
    let refused = 0;
    auditAssert(
      'audit.terms.malleability',
      fc.property(fc.nat(), mutation, (i, m) => {
        const { t, adversarial } = POOL[i % POOL.length]!;
        const o: Record<string, unknown> = JSON.parse(JSON.stringify(t)) as Record<string, unknown>;
        switch (m.kind) {
          case 'adv':
            o['signature'] = adversarial[m.which];
            break;
          case 'swap':
            o[m.field] = JSON.parse(JSON.stringify((POOL[m.other % POOL.length]!.t as unknown as Record<string, unknown>)[m.field]));
            break;
          case 'upper':
            o[m.field] = String(o[m.field]).toUpperCase();
            break;
          case 'chain':
            o['chainId'] = (o['chainId'] as number) + m.delta;
            break;
          case 'mode':
            o['privacyMode'] = m.mode;
            break;
          case 'extra':
            Object.defineProperty(o, m.key, { value: 1, enumerable: true, configurable: true, writable: true });
            break;
          case 'drop':
            delete o[m.field];
            break;
          case 'swap2': {
            const x = o[m.a];
            o[m.a] = o[m.b];
            o[m.b] = x;
            break;
          }
        }
        const want = ORIGINALS.includes(canon(o)) && Object.keys(o).length === 8;
        if (!want) refused++;
        expect(verifyConfidentialTerms(o)).toBe(want);
        expect(code(() => parseConfidentialTerms(JSON.stringify(o)))).toBe(want ? 'ok' : 'P13_TERMS_INVALID');
      }),
      HEAVY,
    );
    expect(refused).toBeGreaterThan(0);
  }, TH);

  it('text mutations of the canonical file: accepted only when equal to the original; whitespace/order rewrites accepted', () => {
    const textMut = fc.oneof(
      { weight: 3, arbitrary: fc.record({ kind: fc.constant('flip' as const), pos: fc.nat(), bit: fc.integer({ min: 0, max: 6 }) }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant('trunc' as const), pos: fc.nat(), bit: fc.constant(0) }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant('extend' as const), pos: fc.nat(), bit: fc.integer({ min: 0, max: 9 }) }) },
      { weight: 2, arbitrary: fc.record({ kind: fc.constant('ws' as const), pos: fc.nat(), bit: fc.integer({ min: 0, max: 3 }) }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant('dupkey' as const), pos: fc.nat(), bit: fc.constant(0) }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant('number' as const), pos: fc.constant(0), bit: fc.integer({ min: 0, max: 4 }) }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant('escape' as const), pos: fc.nat(), bit: fc.constant(0) }) },
    );
    let accepted = 0;
    let wsAccepted = 0;
    auditAssert(
      'audit.terms.parse-text-mutation',
      fc.property(fc.nat(), textMut, (i, m) => {
        const orig = POOL[i % POOL.length]!.t;
        const text = canon(orig);
        let out = text;
        let mustAccept = false;
        switch (m.kind) {
          case 'flip': {
            const p = m.pos % text.length;
            out = text.slice(0, p) + String.fromCharCode(text.charCodeAt(p) ^ (1 << m.bit)) + text.slice(p + 1);
            break;
          }
          case 'trunc':
            out = text.slice(0, m.pos % text.length);
            break;
          case 'extend':
            out = text + [' ', '}', ',', '\u0000', '﻿', 'x', '{}', '\n', ' \t', '0'][m.bit];
            mustAccept = m.bit === 0 || m.bit === 7 || m.bit === 8;
            break;
          case 'ws': {
            // Insert whitespace after a structural character (always legal JSON).
            const idx: number[] = [];
            let inStr = false;
            for (let j = 0; j < text.length; j++) {
              const ch = text[j];
              if (ch === '"' && text[j - 1] !== '\\') inStr = !inStr;
              else if (!inStr && (ch === '{' || ch === '}' || ch === ':' || ch === ',')) idx.push(j);
            }
            const at = (idx[m.pos % idx.length] ?? 0) + 1;
            out = text.slice(0, at) + [' ', '\n', '\t', '\r\n'][m.bit] + text.slice(at);
            mustAccept = true;
            break;
          }
          case 'dupkey':
            out = `{"chainId":${orig.chainId},${text.slice(1)}`;
            break;
          case 'number':
            out = text.replace(`"chainId":${orig.chainId}`, `"chainId":${[`${orig.chainId}.0`, `${orig.chainId}e0`, `0${orig.chainId}`, `-${orig.chainId}`, `${orig.chainId}`][m.bit]}`);
            mustAccept = m.bit === 4;
            break;
          case 'escape': {
            // Replace one string character with its \u escape: a different text for the same value.
            const p = text.indexOf('"signature":"') + 13 + (m.pos % 128);
            out = `${text.slice(0, p)}\\u00${text.charCodeAt(p).toString(16)}${text.slice(p + 1)}`;
            break;
          }
        }
        let parsedJson: unknown = undefined;
        try {
          parsedJson = JSON.parse(out);
        } catch {
          /* not JSON */
        }
        const got = code(() => parseConfidentialTerms(out));
        if (got === 'ok') {
          accepted++;
          // Soundness: what verified is exactly the original object.
          expect(parsedJson !== undefined && deepEqual(parsedJson, orig)).toBe(true);
          if (m.kind === 'ws') wsAccepted++;
        } else {
          expect(got).toBe('P13_TERMS_INVALID');
        }
        if (mustAccept) expect(got).toBe('ok');
      }),
      HEAVY,
    );
    expect(accepted).toBeGreaterThan(0);
    expect(wsAccepted).toBeGreaterThan(0);
  }, TH);

  it('size cap: text at and around 64 KiB (bytes, multi-byte characters) is refused before parsing, never a raw error', () => {
    const base = canon(POOL[0]!.t);
    const pad = (n: number, ch = ' '): string => base.slice(0, -1) + ch.repeat(n) + base.slice(-1);
    const fit = MAX_TERMS_JSON_BYTES - base.length;
    expect(code(() => parseConfidentialTerms(pad(fit)))).toBe('ok');
    expect(code(() => parseConfidentialTerms(pad(fit + 1)))).toBe('P13_TERMS_INVALID');
    // A 3-byte character counts as 3 bytes, not 1 code unit.
    expect(code(() => parseConfidentialTerms(`${base}${'€'.repeat(Math.ceil(fit / 3) + 1)}`))).toBe('P13_TERMS_INVALID');
    // Deeply nested JSON inside the cap.
    expect(code(() => parseConfidentialTerms('['.repeat(30_000) + ']'.repeat(30_000)))).toBe('P13_TERMS_INVALID');
    expect(code(() => parseConfidentialTerms('{"a":'.repeat(10_000) + '1' + '}'.repeat(10_000)))).toBe('P13_TERMS_INVALID');
    const t0 = performance.now();
    expect(code(() => parseConfidentialTerms('x'.repeat(50 * 1024 * 1024)))).toBe('P13_TERMS_INVALID');
    expect(performance.now() - t0).toBeLessThan(5_000);
  });

  it('assertSettlementMode against a restated decision table (ids, descriptors, junk lists)', () => {
    const modeLike = fc.oneof(fc.constantFrom<unknown>(...PRIVACY_MODE_IDS, 'hybrid', '', null, undefined, 'STANDARD'), fc.string({ maxLength: 12 }));
    const listItem = fc.oneof(
      modeLike,
      modeLike.map((id) => ({ id })),
      modeLike.map((id) => ({ id, selectable: true, available: true })),
      fc.anything({ maxDepth: 1 }),
    );
    const available = selectableModes(undefined).map((m) => m.id as string);
    auditAssert(
      'audit.terms.settlement-mode-table',
      fc.property(modeLike, modeLike, fc.oneof(fc.array(listItem, { maxLength: 5 }), fc.anything({ maxDepth: 1 })), (bound, offered, list) => {
        const isId = (x: unknown): boolean => typeof x === 'string' && (PRIVACY_MODE_IDS as readonly string[]).includes(x);
        let want: string;
        if (!isId(bound) || !isId(offered)) want = 'P13_UNSUPPORTED';
        else if (!Array.isArray(list)) want = 'P13_UNSUPPORTED';
        else {
          const ids = list.map((m) => (typeof m === 'string' ? m : m !== null && typeof m === 'object' ? (m as { id?: unknown }).id : undefined));
          if (!ids.includes(bound) || !available.includes(bound as string)) want = 'P13_MODE_UNAVAILABLE';
          else if (offered !== bound) want = 'P13_MODE_MISMATCH';
          else want = 'ok';
        }
        let got: string;
        try {
          got = assertSettlementMode(bound as PrivacyModeId, offered as PrivacyModeId, list as PrivacyModeId[]) === bound ? 'ok' : 'wrong-return';
        } catch (e) {
          if (!(e instanceof P13Error)) throw e;
          got = e.code;
        }
        expect(got).toBe(want);
      }),
      CHEAP,
    );
  }, TC);
});
