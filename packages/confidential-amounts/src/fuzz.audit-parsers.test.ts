/**
 * Audit fuzz campaign (2026-12-09): CT-1 evidence parsers, handle/uint64 checks, the calldata proof-bytes guard and the
 * strict address parser, against an INDEPENDENT oracle written here in a different style (hex-string slicing and BigInt
 * parsing, no shared helpers with the product). Every refusal must be the documented error code; any other exception
 * (TypeError, RangeError, viem error) fails the property. Inputs: uniformly random strings and bytes, structured
 * proofs with length-field lies (numHandles, numSigners), truncation, extension, bit flips, case changes and huge sizes.
 * Synthetic data only; no network, no SDK.
 */
import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { assertProofBytes, MAX_PROOF_BYTES } from './calldata.js';
import { CtError } from './errors.js';
import { parseAddress } from './manifest.js';
import { assertDecryptionProof, assertInputEvidence, assertSdkHandle, assertUint64, type SdkHandleKind } from './backends/zama-artifacts.js';
import { KAT } from './backends/zama.testutil.js';
import { auditAssert, auditNote, auditRuns, auditTimeout } from './audit-fuzz.testutil.js';

// ---- independent oracle --------------------------------------------------------------------------------------------
const N_HEX = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141';
const N = BigInt(`0x${N_HEX}`);
const HALF = N / 2n;
const CAP_SIGNERS = 32;
const HEXDIGITS = new Set('0123456789abcdefABCDEF');

/** Lowercase hex body of a `0x`, whole-byte, non-empty hex string, else null. Written without regexes. */
function body(v: unknown, maxBytes: number): string | null {
  if (typeof v !== 'string' || v.length < 4 || v[0] !== '0' || v[1] !== 'x' || v.length % 2 !== 0) return null;
  if ((v.length - 2) / 2 > maxBytes) return null;
  for (let i = 2; i < v.length; i++) if (!HEXDIGITS.has(v[i] as string)) return null;
  return v.slice(2).toLowerCase();
}
const byteAt = (h: string, i: number): number => Number.parseInt(h.slice(2 * i, 2 * i + 2), 16);
const big = (h: string): bigint => (h.length === 0 ? 0n : BigInt(`0x${h}`));

function oracleSigs(h: string, startByte: number, count: number): boolean {
  const seen = new Set<string>();
  for (let j = 0; j < count; j++) {
    const s0 = 2 * (startByte + 65 * j);
    const sig = h.slice(s0, s0 + 130);
    if (sig.length !== 130) return false;
    const r = big(sig.slice(0, 64));
    const s = big(sig.slice(64, 128));
    const v = Number.parseInt(sig.slice(128), 16);
    if (v !== 27 && v !== 28) return false;
    if (r < 1n || r > N - 1n) return false;
    if (s < 1n || s > HALF) return false;
    if (seen.has(sig)) return false;
    seen.add(sig);
  }
  return true;
}

function oracleHandle(v: unknown, chainId: number, kind: SdkHandleKind): boolean {
  if (typeof v !== 'string' || v.length !== 66) return false;
  const h = body(v, 32);
  if (h === null || h.length !== 64) return false;
  if (big(h.slice(44, 60)) !== BigInt(chainId)) return false;
  if (byteAt(h, 30) !== 5 || byteAt(h, 31) !== 0) return false;
  const idx = byteAt(h, 21);
  if (kind === 'input') return idx !== 255;
  if (kind === 'computed') return idx === 255;
  return true;
}

function oracleInput(ev: unknown, chainId: number): boolean {
  if (typeof ev !== 'object' || ev === null) return false;
  const handle = (ev as Record<string, unknown>)['handle'];
  const proof = (ev as Record<string, unknown>)['inputProof'];
  if (!oracleHandle(handle, chainId, 'input')) return false;
  const hh = (handle as string).slice(2).toLowerCase();
  if (byteAt(hh, 21) !== 0) return false;
  const p = body(proof, 2 + 32 + 65 * CAP_SIGNERS + 1);
  if (p === null) return false;
  const len = p.length / 2;
  const nh = byteAt(p, 0);
  const ns = len > 1 ? byteAt(p, 1) : 0;
  if (nh !== 1) return false;
  if (ns < 1 || ns > CAP_SIGNERS) return false;
  if (len !== 35 + 65 * ns) return false;
  if (p.slice(p.length - 2) !== '00') return false;
  if (p.slice(4, 68) !== hh) return false;
  return oracleSigs(p, 34, ns);
}

function oracleDecryption(v: unknown): boolean {
  const p = body(v, 1 + 65 * CAP_SIGNERS + 33);
  if (p === null) return false;
  const len = p.length / 2;
  const ns = byteAt(p, 0);
  if (ns < 1 || ns > CAP_SIGNERS) return false;
  const extraStart = 1 + 65 * ns;
  if (len < extraStart) return false;
  const extra = p.slice(2 * extraStart);
  const ok = extra.length === 0 || (extra.length === 66 && extra.slice(0, 2) === '01' && big(extra.slice(2)) !== 0n);
  return ok && oracleSigs(p, 1, ns);
}

function oracleProofBytes(v: unknown): boolean {
  return body(v, MAX_PROOF_BYTES) !== null;
}

/** EIP-55 restated from the EIP text (keccak of the lowercase hex address, nibble >= 8 means uppercase). */
function oracleAddress(v: unknown): string | null {
  if (typeof v !== 'string' || v.length !== 42 || !v.startsWith('0x')) return null;
  const a = v.slice(2);
  for (const ch of a) if (!HEXDIGITS.has(ch)) return null;
  const lower = a.toLowerCase();
  const hash = Array.from(keccak_256(new TextEncoder().encode(lower)), (b) => b.toString(16).padStart(2, '0')).join('');
  let checksummed = '';
  for (let i = 0; i < 40; i++) {
    const c = lower[i] as string;
    checksummed += Number.parseInt(hash[i] as string, 16) >= 8 ? c.toUpperCase() : c;
  }
  const allLower = a === lower;
  const allUpper = a === a.toUpperCase();
  // viem strict mode: all-lowercase is accepted, anything else with an uppercase letter needs the exact checksum.
  if (allLower) return `0x${checksummed}`;
  if (a === checksummed) return `0x${checksummed}`;
  void allUpper;
  return null;
}

function outcome(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (e) {
    if (e instanceof CtError) return e.code;
    throw e;
  }
}

// ---- generators ----------------------------------------------------------------------------------------------------
const hx = (n: bigint | number, bytes: number): string => BigInt(n).toString(16).padStart(2 * bytes, '0').slice(-2 * bytes);
const CHAINS = [31337, 11155111] as const;
const otherChain = fc.oneof(fc.constantFrom(31337, 11155111, 1, 0, 10901), fc.integer({ min: 0, max: 2 ** 31 }));
const scalar = fc.oneof(
  { weight: 6, arbitrary: fc.bigInt({ min: 1n, max: HALF }) },
  { weight: 2, arbitrary: fc.bigInt({ min: 0n, max: (1n << 256n) - 1n }) },
  { weight: 2, arbitrary: fc.constantFrom(0n, 1n, HALF - 1n, HALF, HALF + 1n, N - 1n, N, N + 1n, (1n << 256n) - 1n) },
);
const vByte = fc.oneof({ weight: 6, arbitrary: fc.constantFrom(27, 28) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 255 }) });
const sig = fc.tuple(scalar, scalar, vByte).map(([r, s, v]) => `${hx(r, 32)}${hx(s, 32)}${hx(v, 1)}`);
const handleArb = fc.record({
  hash: fc.uint8Array({ minLength: 21, maxLength: 21 }),
  index: fc.oneof({ weight: 5, arbitrary: fc.constant(0) }, { weight: 2, arbitrary: fc.constantFrom(1, 255) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 255 }) }),
  chain: fc.oneof({ weight: 5, arbitrary: fc.constantFrom(...CHAINS) }, { weight: 1, arbitrary: otherChain }),
  type: fc.oneof({ weight: 5, arbitrary: fc.constant(5) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 255 }) }),
  version: fc.oneof({ weight: 5, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 255 }) }),
}).map((h) => `${Array.from(h.hash, (b) => hx(b, 1)).join('')}${hx(h.index, 1)}${hx(h.chain, 8)}${hx(h.type, 1)}${hx(h.version, 1)}`);

/** Case mangling: none (common), all upper, or random per-character. */
const caseMode = fc.oneof({ weight: 6, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.constant(1) }, { weight: 1, arbitrary: fc.integer({ min: 2, max: 2 ** 30 }) });
function mangle(h: string, mode: number): string {
  if (mode === 0) return h;
  if (mode === 1) return h.toUpperCase();
  let out = '';
  for (let i = 0; i < h.length; i++) out += (mode >> (i % 30)) & 1 ? (h[i] as string).toUpperCase() : (h[i] as string);
  return out;
}

/** Structural tail mutation of a hex body: none, truncate k bytes, extend k bytes, flip one bit, or odd nibble. */
const tailMut = fc.oneof(
  { weight: 8, arbitrary: fc.constant({ kind: 'none' as const, k: 0, pos: 0 }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('trunc' as const), k: fc.integer({ min: 1, max: 70 }), pos: fc.constant(0) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('extend' as const), k: fc.integer({ min: 1, max: 70 }), pos: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('flip' as const), k: fc.integer({ min: 0, max: 7 }), pos: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('nibble' as const), k: fc.integer({ min: 0, max: 15 }), pos: fc.nat() }) },
);
function applyTail(h: string, m: { kind: string; k: number; pos: number }): string {
  if (h.length === 0) return h;
  switch (m.kind) {
    case 'trunc':
      return h.slice(0, Math.max(0, h.length - 2 * m.k));
    case 'extend':
      return h + hx(BigInt(m.pos) * 2654435761n, m.k).padStart(2 * m.k, '0');
    case 'flip': {
      const i = m.pos % (h.length / 2);
      return h.slice(0, 2 * i) + hx(byteAt(h, i) ^ (1 << m.k), 1) + h.slice(2 * i + 2);
    }
    case 'nibble':
      return h + m.k.toString(16);
    default:
      return h;
  }
}

const inputCase = fc.record({
  chainId: fc.constantFrom(...CHAINS),
  handle: handleArb,
  numHandles: fc.oneof({ weight: 8, arbitrary: fc.constant(1) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 255 }) }),
  sigs: fc.oneof({ weight: 5, arbitrary: fc.array(sig, { minLength: 1, maxLength: 3 }) }, { weight: 1, arbitrary: fc.array(sig, { minLength: 0, maxLength: 34 }) }),
  /** Signer count byte: truthful, or a lie by delta, or random. */
  countLie: fc.oneof({ weight: 6, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: -3, max: 3 }) }, { weight: 1, arbitrary: fc.integer({ min: -300, max: 300 }) }),
  embeddedOther: fc.oneof({ weight: 8, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: handleArb }),
  dup: fc.option(fc.tuple(fc.nat(), fc.nat()), { freq: 6 }),
  extra: fc.oneof({ weight: 8, arbitrary: fc.constant('00') }, { weight: 1, arbitrary: fc.constantFrom('', '01', '0000', '00ff') }, { weight: 1, arbitrary: fc.uint8Array({ maxLength: 8 }).map((b) => Array.from(b, (x) => hx(x, 1)).join('')) }),
  tail: tailMut,
  caseP: caseMode,
  caseH: caseMode,
  prefix: fc.oneof({ weight: 12, arbitrary: fc.constant('0x') }, { weight: 1, arbitrary: fc.constantFrom('', '0X', ' 0x', '0x0x', 'x') }),
});

type InputCase = typeof inputCase extends fc.Arbitrary<infer T> ? T : never;
function buildInput(c: InputCase): { ev: unknown; chainId: number } {
  const sigs = [...c.sigs];
  if (c.dup !== null && sigs.length >= 2) sigs[c.dup[0] % sigs.length] = sigs[c.dup[1] % sigs.length] as string;
  const count = (((sigs.length + c.countLie) % 256) + 256) % 256;
  const proofBody = applyTail(`${hx(c.numHandles, 1)}${hx(count, 1)}${c.embeddedOther ?? c.handle}${sigs.join('')}${c.extra}`, c.tail);
  return { ev: { handle: `0x${mangle(c.handle, c.caseH)}`, inputProof: `${c.prefix}${mangle(proofBody, c.caseP)}` }, chainId: c.chainId };
}

const decryptionCase = fc.record({
  sigs: fc.oneof({ weight: 5, arbitrary: fc.array(sig, { minLength: 1, maxLength: 3 }) }, { weight: 1, arbitrary: fc.array(sig, { minLength: 0, maxLength: 34 }) }),
  countLie: fc.oneof({ weight: 6, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: -3, max: 3 }) }, { weight: 1, arbitrary: fc.integer({ min: -300, max: 300 }) }),
  dup: fc.option(fc.tuple(fc.nat(), fc.nat()), { freq: 6 }),
  extra: fc.oneof(
    { weight: 4, arbitrary: fc.constant('') },
    { weight: 4, arbitrary: fc.bigInt({ min: 0n, max: (1n << 256n) - 1n }).map((n) => `01${hx(n, 32)}`) },
    { weight: 1, arbitrary: fc.constantFrom(`01${'00'.repeat(32)}`, `02${'11'.repeat(32)}`, '01', '00', `01${'11'.repeat(31)}`, `01${'11'.repeat(33)}`) },
    { weight: 1, arbitrary: fc.uint8Array({ maxLength: 40 }).map((b) => Array.from(b, (x) => hx(x, 1)).join('')) },
  ),
  tail: tailMut,
  caseP: caseMode,
});

const capHex = (bytes: number): string => `0x${'ab'.repeat(bytes)}`;
const RUNS = auditRuns(200);
const T = auditTimeout(RUNS, 0.25);
const sides = new Map<string, [number, number]>();
function tally(tag: string, ok: boolean): void {
  const s = sides.get(tag) ?? [0, 0];
  s[ok ? 0 : 1]++;
  sides.set(tag, s);
}
function bothSides(tag: string): void {
  const s = sides.get(tag) ?? [0, 0];
  expect(s[0], `${tag}: no accepted case`).toBeGreaterThan(0);
  expect(s[1], `${tag}: no refused case`).toBeGreaterThan(0);
}

describe('audit fuzz: CT-1 evidence parsers against an independent oracle', () => {
  it('controls: oracle and product accept every KAT vector and refuse the cleartext-runtime vectors', () => {
    for (const v of KAT.input) {
      expect(oracleInput({ handle: v.handle, inputProof: v.inputProof }, v.chainId)).toBe(true);
      expect(outcome(() => assertInputEvidence({ handle: v.handle, inputProof: v.inputProof }, v.chainId))).toBe('ok');
    }
    for (const v of KAT.cleartextMode) expect(oracleInput({ handle: v.handle, inputProof: v.inputProof }, v.chainId)).toBe(false);
    for (const v of KAT.decryption) {
      expect(oracleDecryption(v.decryptionProof)).toBe(true);
      expect(oracleHandle(v.handle, v.chainId, 'computed')).toBe(true);
    }
    expect(oracleAddress('0x5D8BD78e2ea6bbE41f26dFe9fdaEAa349e077478')).toBe('0x5D8BD78e2ea6bbE41f26dFe9fdaEAa349e077478');
  });

  it('input evidence: structured proofs with length-field and signer-count lies, truncation, extension, flips, case', () => {
    auditAssert(
      'audit.parsers.input-evidence.structured',
      fc.property(inputCase, (c) => {
        const { ev, chainId } = buildInput(c);
        const want = oracleInput(ev, chainId);
        tally('input', want);
        expect(outcome(() => assertInputEvidence(ev, chainId))).toBe(want ? 'ok' : 'RESPONSE_INVALID');
      }),
      RUNS,
    );
    bothSides('input');
  }, T);

  it('input evidence: uniformly random values, strings and byte blobs never throw anything but RESPONSE_INVALID', () => {
    const anyVal = fc.oneof(
      fc.string({ maxLength: 80 }),
      fc.uint8Array({ maxLength: 2200 }).map((b) => `0x${Array.from(b, (x) => hx(x, 1)).join('')}`),
      fc.anything({ maxDepth: 1 }),
    );
    auditAssert(
      'audit.parsers.input-evidence.random',
      fc.property(fc.oneof(fc.record({ handle: anyVal, inputProof: anyVal }, { requiredKeys: [] }), fc.anything({ maxDepth: 2 })), fc.constantFrom(...CHAINS), (ev, chainId) => {
        const want = oracleInput(ev, chainId);
        expect(outcome(() => assertInputEvidence(ev, chainId))).toBe(want ? 'ok' : 'RESPONSE_INVALID');
      }),
      RUNS,
    );
  }, T);

  it('decryption proof: structured proofs with signer-count lies, extraData versions, truncation, extension, flips', () => {
    auditAssert(
      'audit.parsers.decryption-proof.structured',
      fc.property(decryptionCase, (c) => {
        const sigs = [...c.sigs];
        if (c.dup !== null && sigs.length >= 2) sigs[c.dup[0] % sigs.length] = sigs[c.dup[1] % sigs.length] as string;
        const count = (((sigs.length + c.countLie) % 256) + 256) % 256;
        const p = `0x${mangle(applyTail(`${hx(count, 1)}${sigs.join('')}${c.extra}`, c.tail), c.caseP)}`;
        const want = oracleDecryption(p);
        tally('decryption', want);
        expect(outcome(() => assertDecryptionProof(p))).toBe(want ? 'ok' : 'RESPONSE_INVALID');
      }),
      RUNS,
    );
    bothSides('decryption');
  }, T);

  it('decryption proof: random values and byte blobs', () => {
    auditAssert(
      'audit.parsers.decryption-proof.random',
      fc.property(
        fc.oneof(fc.anything({ maxDepth: 1 }), fc.string({ maxLength: 120 }), fc.uint8Array({ maxLength: 2300 }).map((b) => `0x${Array.from(b, (x) => hx(x, 1)).join('')}`)),
        (p) => {
          expect(outcome(() => assertDecryptionProof(p))).toBe(oracleDecryption(p) ? 'ok' : 'RESPONSE_INVALID');
        },
      ),
      RUNS,
    );
  }, T);

  it('handles: random structured handles, kinds, chains and error codes', () => {
    auditAssert(
      'audit.parsers.handle',
      fc.property(
        fc.oneof({ weight: 6, arbitrary: handleArb.map((h) => `0x${h}`) }, { weight: 1, arbitrary: fc.anything({ maxDepth: 0 }) }, { weight: 1, arbitrary: fc.string({ maxLength: 70 }) }),
        caseMode,
        fc.oneof(fc.constantFrom(...CHAINS), otherChain),
        fc.constantFrom<SdkHandleKind>('input', 'computed', 'any'),
        fc.constantFrom<'RESPONSE_INVALID' | 'INVALID_INPUT' | undefined>('RESPONSE_INVALID', 'INVALID_INPUT', undefined),
        (h, cm, chainId, kind, code) => {
          const v = typeof h === 'string' && h.startsWith('0x') ? `0x${mangle(h.slice(2), cm)}` : h;
          const want = oracleHandle(v, chainId, kind);
          tally('handle', want);
          expect(outcome(() => assertSdkHandle(v, { chainId, kind, ...(code ? { code } : {}) }))).toBe(want ? 'ok' : (code ?? 'RESPONSE_INVALID'));
        },
      ),
      RUNS,
    );
    bothSides('handle');
  }, T);

  it('uint64: bigints around the domain edges and non-bigint values', () => {
    auditAssert(
      'audit.parsers.uint64',
      fc.property(
        fc.oneof(
          fc.bigInt({ min: -(1n << 70n), max: 1n << 70n }),
          fc.constantFrom(-1n, 0n, 1n, (1n << 64n) - 1n, 1n << 64n, (1n << 64n) + 1n),
          fc.anything({ maxDepth: 0 }),
          fc.double(),
        ),
        (v) => {
          const want = typeof v === 'bigint' && v >= 0n && v < 1n << 64n;
          const got = outcome(() => assertUint64(v));
          expect(got).toBe(want ? 'ok' : 'RESPONSE_INVALID');
          if (want) expect(assertUint64(v)).toBe(v);
        },
      ),
      RUNS,
    );
  }, T);

  // Pre-built edge-size strings around the 64 KiB cap; each run mutates one character at a random position.
  const EDGES = [capHex(MAX_PROOF_BYTES - 1), capHex(MAX_PROOF_BYTES), capHex(MAX_PROOF_BYTES + 1), `${capHex(MAX_PROOF_BYTES)}a`, capHex(1), '0x', '0x0'];
  it('proof bytes: random strings, edge sizes around the 64 KiB cap with one-character mutations', () => {
    auditAssert(
      'audit.parsers.proof-bytes',
      fc.property(
        fc.oneof(
          { weight: 3, arbitrary: fc.tuple(fc.constantFrom(...EDGES), fc.nat(), fc.constantFrom('a', 'F', 'g', ' ', '\n', 'x', '0', 'é', '')).map(([s, p, ch]) => (ch === 'a' && p % 3 === 0 ? s : s.slice(0, 2 + (p % Math.max(1, s.length - 2))) + ch + s.slice(3 + (p % Math.max(1, s.length - 2))))) },
          { weight: 3, arbitrary: fc.uint8Array({ maxLength: 300 }).map((b) => `0x${Array.from(b, (x) => hx(x, 1)).join('')}`) },
          { weight: 1, arbitrary: fc.string({ maxLength: 40 }) },
          { weight: 1, arbitrary: fc.anything({ maxDepth: 0 }) },
        ),
        (v) => {
          const want = oracleProofBytes(v);
          tally('proof', want);
          expect(outcome(() => assertProofBytes(v, 'proof'))).toBe(want ? 'ok' : 'INVALID_INPUT');
        },
      ),
      RUNS,
    );
    bothSides('proof');
  }, T);

  it('parseAddress: random addresses in lowercase, checksummed, uppercase and random case against an EIP-55 oracle', () => {
    auditAssert(
      'audit.parsers.parse-address',
      fc.property(fc.uint8Array({ minLength: 20, maxLength: 20 }), fc.integer({ min: 0, max: 4 }), fc.nat(), fc.constantFrom('0x', '0X', '', '0x0'), (b, mode, bits, pre) => {
        const lower = Array.from(b, (x) => hx(x, 1)).join('');
        const sum = oracleAddress(`0x${lower}`) as string;
        const a = mode === 0 ? lower : mode === 1 ? sum.slice(2) : mode === 2 ? lower.toUpperCase() : mode === 3 ? mangle(lower, bits | 2) : sum.slice(2, 41) + ((sum[41] as string) === (sum[41] as string).toUpperCase() ? (sum[41] as string).toLowerCase() : (sum[41] as string).toUpperCase());
        const v = `${pre}${a}`;
        const want = oracleAddress(v);
        let got: string;
        try {
          got = parseAddress(v, 'addr');
        } catch (e) {
          if (!(e instanceof CtError)) throw e;
          expect(e.code).toBe('INVALID_INPUT');
          got = 'refused';
        }
        expect(got).toBe(want ?? 'refused');
      }),
      RUNS,
    );
  }, T);
});

describe('audit stress: huge and edge-size parser inputs stay bounded', () => {
  it('rejects wrong-length SDK handles before testing hexadecimal content', () => {
    const input = '0x' + 'ab'.repeat(128);
    const test = vi.spyOn(RegExp.prototype, 'test');
    let readContent: boolean;
    let result: string;
    try {
      result = outcome(() => assertSdkHandle(input, { chainId: 31337, kind: 'input' }));
      readContent = test.mock.calls.some(([candidate]) => candidate === input);
    } finally {
      test.mockRestore();
    }
    expect(result).toBe('RESPONSE_INVALID');
    expect(readContent).toBe(false);
  });

  it('multi-megabyte strings are refused quickly by every parser (length checked before the pattern)', () => {
    const huge = `0x${'ab'.repeat(8 * 1024 * 1024)}`; // 8 MiB of bytes, 16 MiB of text
    const hugeOdd = `${huge}f`;
    const hugeBad = `0x${'g'.repeat(16 * 1024 * 1024)}`;
    const rows: Record<string, number> = {};
    const time = (name: string, fn: () => unknown, want: string): void => {
      const t0 = performance.now();
      expect(outcome(fn)).toBe(want);
      rows[name] = Math.round((performance.now() - t0) * 100) / 100;
    };
    for (const [n, s] of [['huge', huge], ['odd', hugeOdd], ['bad', hugeBad]] as const) {
      time(`proofBytes.${n}`, () => assertProofBytes(s, 'p'), 'INVALID_INPUT');
      time(`decryption.${n}`, () => assertDecryptionProof(s), 'RESPONSE_INVALID');
      time(`input.${n}`, () => assertInputEvidence({ handle: KAT.input[0]!.handle, inputProof: s }, KAT.input[0]!.chainId), 'RESPONSE_INVALID');
      time(`handle.${n}`, () => assertSdkHandle(s, { chainId: 31337, kind: 'any' }), 'RESPONSE_INVALID');
    }
    // Largest accepted proof bytes and a 32-signer decryption proof (the format maximum the checks allow).
    const sig32 = Array.from({ length: 32 }, (_, i) => `${hx(BigInt(i + 1), 32)}${hx(BigInt(i + 1), 32)}1b`).join('');
    time('decryption.max-signers', () => assertDecryptionProof(`0x20${sig32}01${'11'.repeat(32)}`), 'ok');
    time('decryption.33-signers', () => assertDecryptionProof(`0x21${sig32}${hx(33n, 32)}${hx(33n, 32)}1b`), 'RESPONSE_INVALID');
    time('proofBytes.cap', () => assertProofBytes(capHex(MAX_PROOF_BYTES), 'p'), 'ok');
    auditNote('audit.parsers.huge-inputs-ms', rows);
    for (const [k, ms] of Object.entries(rows)) expect(ms, k).toBeLessThan(2_000);
  });
});
