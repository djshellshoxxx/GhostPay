/**
 * P13-21 qualification properties for the CT-1 evidence checks (P13-15/16) and the backend-neutral proof-bytes guard
 * (P13-17). Every property compares the production check with an INDEPENDENT reference oracle written here from the
 * documented layouts, so a property fails when the two disagree in either direction (an accepted invalid input or a
 * refused valid one), and every non-acceptance must be a `CtError` with the documented code, never a raw error.
 *
 * Run counts come from `qualRuns` (small CI defaults; `scripts/p13-qual-fuzz.mjs` sets `P13_QUAL_RUNS` and reads the
 * ledger). Inputs start from the known-answer vectors in `backends/fixtures/ct1-kat.json` (public test keys) and from
 * synthetic structures; no network, no SDK, no signature recovery (the checks are structural only).
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { bytesToHex, decodeFunctionData, hexToBytes, type Hex } from 'viem';
import { TOKEN_ABI } from './abi.js';
import { assertProofBytes, MAX_PROOF_BYTES } from './calldata.js';
import { CtError } from './errors.js';
import { CT1_MANIFEST, type CtManifest } from './manifest.js';
import { PAYER, ROUTER, TOKEN } from './fixtures.testutil.js';
import { ZamaBackend, type ZamaSdkPort } from './backends/zama.js';
import { assertDecryptionProof, assertInputEvidence, assertSdkHandle, assertUint64, type SdkHandleKind } from './backends/zama-artifacts.js';
import { KAT } from './backends/zama.testutil.js';
import { QUAL_SEED, qualAssert, qualAssertAsync, qualRuns } from './qual.testutil.js';

// ---- independent reference oracle (restated from the documented layouts, not imported) ----------------------------
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = N >> 1n;
const UINT64_MAX = 0xffffffffffffffffn;
const SIGNER_CAP = 32;
const INPUT_MAX = 2 + 32 + 65 * SIGNER_CAP + 1;
const DECRYPTION_MAX = 1 + 65 * SIGNER_CAP + 33;
const CHAINS = [31337, 11155111] as const;

const be = (b: Uint8Array): bigint => b.reduce((a, x) => (a << 8n) | BigInt(x), 0n);
const word = (n: bigint): Uint8Array => hexToBytes(`0x${n.toString(16).padStart(64, '0')}`);

function refBytes(v: unknown, max: number): Uint8Array | null {
  if (typeof v !== 'string' || v.length > 2 + 2 * max || !/^0x(?:[0-9a-fA-F]{2})+$/.test(v)) return null;
  return hexToBytes(v as Hex);
}

function refSignatures(b: Uint8Array, start: number, count: number): boolean {
  const seen = new Set<string>();
  for (let j = 0; j < count; j++) {
    const sig = b.slice(start + 65 * j, start + 65 * (j + 1));
    const r = be(sig.slice(0, 32));
    const s = be(sig.slice(32, 64));
    if (sig[64] !== 27 && sig[64] !== 28) return false;
    if (!(r > 0n && r < N) || !(s > 0n && s <= HALF_N)) return false;
    const k = bytesToHex(sig);
    if (seen.has(k)) return false;
    seen.add(k);
  }
  return true;
}

function refHandle(h: unknown, chainId: number, kind: SdkHandleKind): boolean {
  if (typeof h !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(h)) return false;
  const b = hexToBytes(h as Hex);
  if (be(b.slice(22, 30)) !== BigInt(chainId) || b[30] !== 5 || b[31] !== 0) return false;
  if (kind === 'input') return b[21] !== 0xff;
  if (kind === 'computed') return b[21] === 0xff;
  return true;
}

function refInput(ev: unknown, chainId: number): boolean {
  if (typeof ev !== 'object' || ev === null) return false;
  const { handle, inputProof } = ev as { handle?: unknown; inputProof?: unknown };
  if (!refHandle(handle, chainId, 'input')) return false;
  const hb = hexToBytes(handle as Hex);
  if (hb[21] !== 0) return false;
  const b = refBytes(inputProof, INPUT_MAX);
  if (b === null || b[0] !== 1) return false;
  const s = b[1] ?? 0;
  if (s < 1 || s > SIGNER_CAP || b.length !== 35 + 65 * s || b[b.length - 1] !== 0) return false;
  if (bytesToHex(b.slice(2, 34)) !== bytesToHex(hb)) return false;
  return refSignatures(b, 34, s);
}

function refDecryption(p: unknown): boolean {
  const b = refBytes(p, DECRYPTION_MAX);
  if (b === null) return false;
  const s = b[0] ?? 0;
  if (s < 1 || s > SIGNER_CAP || b.length < 1 + 65 * s) return false;
  const extra = b.slice(1 + 65 * s);
  const v0 = extra.length === 0;
  const v1 = extra.length === 33 && extra[0] === 1 && be(extra.slice(1)) !== 0n;
  return (v0 || v1) && refSignatures(b, 1, s);
}

const refUint64 = (v: unknown): boolean => typeof v === 'bigint' && v >= 0n && v <= UINT64_MAX;
const refProofBytes = (v: unknown): boolean => typeof v === 'string' && v.length <= 2 + 2 * MAX_PROOF_BYTES && /^0x(?:[0-9a-fA-F]{2})+$/.test(v);

/** 'ok' or the CtError code; any other exception fails the property. */
function outcome(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (e) {
    if (e instanceof CtError) return e.code;
    throw e;
  }
}
async function outcomeAsync(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof CtError) return e.code;
    throw e;
  }
}

// ---- generators ------------------------------------------------------------------------------------------------------
const byteMuts = fc.array(fc.record({ pos: fc.nat(), val: fc.integer({ min: 0, max: 255 }) }), { minLength: 1, maxLength: 3 });
const resize = fc.constantFrom(0, 0, 0, 0, -1, 1, -33, 33, -65, 65);
const caseFlip = fc.boolean();
/** `arb` in about one case of `1 + rest`, otherwise `undefined` (fc.option's `freq` is the inverse: the nil frequency). */
const rarely = <T>(arb: fc.Arbitrary<T>, rest = 6): fc.Arbitrary<T | undefined> =>
  fc.oneof({ weight: rest, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: arb });
/** `arb` in about `often` cases of `often + 1`, otherwise `undefined`. */
const mostly = <T>(arb: fc.Arbitrary<T>, often = 3): fc.Arbitrary<T | undefined> =>
  fc.oneof({ weight: 1, arbitrary: fc.constant(undefined) }, { weight: often, arbitrary: arb });

function applyMuts(b: Uint8Array, muts: readonly { pos: number; val: number }[], lo = 0, hi = b.length): Uint8Array {
  const out = b.slice();
  for (const m of muts) out[lo + (m.pos % (hi - lo))] = m.val;
  return out;
}
function resized(b: Uint8Array, by: number): Uint8Array {
  if (by >= 0) {
    const out = new Uint8Array(b.length + by);
    out.set(b);
    return out;
  }
  return b.slice(0, Math.max(0, b.length + by));
}
const hexOf = (b: Uint8Array, upper: boolean): string => (upper ? `0x${bytesToHex(b).slice(2).toUpperCase()}` : bytesToHex(b));

/** secp256k1-shaped signature with boundary-biased r, s and v. */
const sigArb = fc.record({
  r: fc.oneof({ weight: 4, arbitrary: fc.bigInt({ min: 1n, max: N - 1n }) }, { weight: 1, arbitrary: fc.constantFrom(0n, 1n, N - 1n, N, N + 1n, (1n << 256n) - 1n) }),
  s: fc.oneof({ weight: 4, arbitrary: fc.bigInt({ min: 1n, max: HALF_N }) }, { weight: 1, arbitrary: fc.constantFrom(0n, 1n, HALF_N, HALF_N + 1n, N - 1n, N) }),
  v: fc.oneof({ weight: 4, arbitrary: fc.constantFrom(27, 28) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 255 }) }),
});
const sigBytes = (x: { r: bigint; s: bigint; v: number }): Uint8Array => Uint8Array.from([...word(x.r), ...word(x.s), x.v]);
const signerCount = fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 1, max: 3 }) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 40 }) });
/** Signatures, sometimes with one repeated byte for byte (on-chain a repeat is not counted). */
const sigsArb = signerCount.chain((n) =>
  fc.tuple(fc.array(sigArb, { minLength: n, maxLength: n }), rarely(fc.tuple(fc.nat(), fc.nat()))).map(([sigs, dup]) => {
    const out = sigs.map(sigBytes);
    if (dup !== undefined && out.length >= 2) out[dup[0] % out.length] = out[dup[1] % out.length] as Uint8Array;
    return out;
  }),
);

const PINNED: CtManifest = {
  ...CT1_MANIFEST,
  chains: Object.fromEntries(Object.entries(CT1_MANIFEST.chains).map(([k, c]) => [k, { ...c, ghostpay: { router: ROUTER, tokens: [TOKEN] } }])),
};
/** Accepted and refused counts per property: a property that never saw both sides proves nothing about one of them. */
const sides = new Map<string, { ok: number; refused: number }>();
function agree(tag: string, want: boolean, got: string, refusal: string): void {
  const s = sides.get(tag) ?? { ok: 0, refused: 0 };
  sides.set(tag, s);
  if (want) s.ok++;
  else s.refused++;
  expect(got).toBe(want ? 'ok' : refusal);
}
function bothSides(...tags: string[]): void {
  for (const tag of tags) {
    const s = sides.get(tag);
    expect(s?.ok ?? 0, `${tag}: no accepted case`).toBeGreaterThan(0);
    expect(s?.refused ?? 0, `${tag}: no refused case`).toBeGreaterThan(0);
  }
}

const RUNS = qualRuns(250);
const cfg = { seed: QUAL_SEED, numRuns: RUNS };

describe('P13-21 CT-1 evidence: qualification properties against an independent oracle', () => {
  it('controls: every KAT vector satisfies the oracle and the production checks; the cleartext-runtime vectors do not', () => {
    for (const v of KAT.input) {
      expect(refInput({ handle: v.handle, inputProof: v.inputProof }, v.chainId)).toBe(true);
      expect(outcome(() => assertInputEvidence({ handle: v.handle, inputProof: v.inputProof }, v.chainId))).toBe('ok');
    }
    for (const v of KAT.cleartextMode) {
      expect(refInput({ handle: v.handle, inputProof: v.inputProof }, v.chainId)).toBe(false);
      expect(outcome(() => assertInputEvidence({ handle: v.handle, inputProof: v.inputProof }, v.chainId))).toBe('RESPONSE_INVALID');
    }
    for (const v of KAT.decryption) {
      expect(refDecryption(v.decryptionProof)).toBe(true);
      expect(refHandle(v.handle, v.chainId, 'computed')).toBe(true);
      expect(outcome(() => assertDecryptionProof(v.decryptionProof))).toBe('ok');
    }
  });

  it('input evidence: byte mutations of handle, proof or both agree with the oracle', () => {
    qualAssert(
      'ct1.input-evidence.mutation-oracle',
      fc.property(
        fc.integer({ min: 0, max: KAT.input.length - 1 }),
        fc.constantFrom('proof', 'handle', 'both', 'none'),
        byteMuts,
        resize,
        caseFlip,
        fc.boolean(),
        (i, target, muts, by, upper, crossChain) => {
          const v = KAT.input[i]!;
          const chainId = crossChain ? CHAINS.find((c) => c !== v.chainId)! : v.chainId;
          let h = hexToBytes(v.handle as Hex);
          let p = hexToBytes(v.inputProof as Hex);
          if (target === 'handle' || target === 'both') h = applyMuts(h, muts);
          if (target === 'proof') p = applyMuts(p, muts);
          if (target === 'both') p.set(h, 2); // the embedded copy changes with the handle: the field rules decide alone
          p = resized(p, by);
          const ev = { handle: hexOf(h, upper), inputProof: hexOf(p, upper) };
          const want = refInput(ev, chainId);
          agree('input-mut', want, outcome(() => assertInputEvidence(ev, chainId)), 'RESPONSE_INVALID');
          if (want) expect(assertInputEvidence(ev, chainId)).toEqual(ev);
        },
      ),
      cfg,
    );
    bothSides('input-mut');
  });

  it('decryption proof: byte mutations and resizing of the KMS vectors (v0 and v1) agree with the oracle', () => {
    qualAssert(
      'ct1.decryption-proof.mutation-oracle',
      fc.property(fc.integer({ min: 0, max: KAT.decryption.length - 1 }), mostly(byteMuts, 7), resize, caseFlip, (i, muts, by, upper) => {
        let p = hexToBytes(KAT.decryption[i]!.decryptionProof as Hex);
        if (muts !== undefined) p = applyMuts(p, muts);
        const proof = hexOf(resized(p, by), upper);
        agree('dec-mut', refDecryption(proof), outcome(() => assertDecryptionProof(proof)), 'RESPONSE_INVALID');
      }),
      cfg,
    );
    bothSides('dec-mut');
  });

  it('synthetic input proofs: signer count, cap, declared count, extraData, embedded handle and signature rules', () => {
    qualAssert(
      'ct1.input-proof.synthetic-structure-oracle',
      fc.property(
        fc.constantFrom(...CHAINS),
        sigsArb,
        rarely(fc.integer({ min: 0, max: 255 }), 4),
        rarely(fc.integer({ min: 0, max: 255 }), 7),
        fc.oneof({ weight: 6, arbitrary: fc.constant(Uint8Array.of(0)) }, { weight: 1, arbitrary: fc.uint8Array({ maxLength: 3 }) }),
        rarely(fc.nat(31), 7),
        (chainId, sigs, declared, numHandles, extra, embeddedFlip) => {
          const v = KAT.input.find((x) => x.chainId === chainId)!;
          const h = hexToBytes(v.handle as Hex);
          const embedded = h.slice();
          if (embeddedFlip !== undefined) embedded[embeddedFlip] = (embedded[embeddedFlip]! + 1) & 0xff;
          const body = [numHandles ?? 1, declared ?? (sigs.length & 0xff), ...embedded, ...sigs.flatMap((s) => [...s]), ...extra];
          const ev = { handle: v.handle, inputProof: bytesToHex(Uint8Array.from(body)) };
          agree('input-syn', refInput(ev, chainId), outcome(() => assertInputEvidence(ev, chainId)), 'RESPONSE_INVALID');
        },
      ),
      cfg,
    );
    bothSides('input-syn');
  });

  it('synthetic KMS proofs: signer count, cap, truncation, extraData v0 / v1 (context id) / other, signature rules', () => {
    const extraArb = fc.oneof(
      fc.constant(new Uint8Array(0)),
      fc.tuple(fc.constantFrom(1, 1, 1, 0, 2), fc.oneof(fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.constant(new Uint8Array(32)))).map(([ver, ctx]) => Uint8Array.from([ver, ...ctx])),
      fc.uint8Array({ maxLength: 40 }),
    );
    qualAssert(
      'ct1.decryption-proof.synthetic-structure-oracle',
      fc.property(sigsArb, rarely(fc.integer({ min: 0, max: 255 }), 4), extraArb, rarely(fc.integer({ min: 1, max: 70 }), 7), (sigs, declared, extra, cut) => {
        let b = Uint8Array.from([declared ?? (sigs.length & 0xff), ...sigs.flatMap((s) => [...s]), ...extra]);
        if (cut !== undefined) b = b.slice(0, Math.max(0, b.length - cut));
        const proof = bytesToHex(b);
        agree('dec-syn', refDecryption(proof), outcome(() => assertDecryptionProof(proof)), 'RESPONSE_INVALID');
      }),
      cfg,
    );
    bothSides('dec-syn');
  });

  it('handles: chain, type, version and index kind agree with the oracle for every kind and error code', () => {
    const field = <T>(usual: fc.Arbitrary<T>, other: fc.Arbitrary<T>) => fc.oneof({ weight: 3, arbitrary: usual }, { weight: 1, arbitrary: other });
    qualAssert(
      'ct1.handle.kind-oracle',
      fc.property(
        fc.uint8Array({ minLength: 21, maxLength: 21 }),
        field(fc.constantFrom(0, 0xff), fc.integer({ min: 0, max: 255 })),
        field(fc.constantFrom(31337n, 11155111n), fc.oneof(fc.constantFrom(0n, 1n, 31338n, 11155112n, (1n << 64n) - 1n), fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }))),
        field(fc.constant(5), fc.integer({ min: 0, max: 255 })),
        field(fc.constant(0), fc.integer({ min: 0, max: 255 })),
        fc.constantFrom<SdkHandleKind>('input', 'computed', 'any'),
        fc.constantFrom(...CHAINS),
        fc.option(fc.constantFrom<'RESPONSE_INVALID' | 'INVALID_INPUT'>('RESPONSE_INVALID', 'INVALID_INPUT'), { nil: undefined }),
        caseFlip,
        (hash21, index, chain, type, version, kind, chainId, code, upper) => {
          const chainBytes = hexToBytes(`0x${chain.toString(16).padStart(16, '0')}`);
          const h = hexOf(Uint8Array.from([...hash21, index, ...chainBytes, type, version]), upper);
          const o = code === undefined ? { chainId, kind } : { chainId, kind, code };
          agree(`handle-${kind}`, refHandle(h, chainId, kind), outcome(() => assertSdkHandle(h, o)), code ?? 'RESPONSE_INVALID');
        },
      ),
      cfg,
    );
    bothSides('handle-input', 'handle-computed', 'handle-any');
  });

  it('totality over random bytes: only the documented refusal, and the oracle decides', () => {
    qualAssert(
      'ct1.parser-totality.random-bytes',
      fc.property(fc.uint8Array({ maxLength: 2300 }), fc.constantFrom(...CHAINS), (b, chainId) => {
        const hex = bytesToHex(b);
        const handle = KAT.input.find((x) => x.chainId === chainId)!.handle;
        expect(outcome(() => assertInputEvidence({ handle, inputProof: hex }, chainId))).toBe(refInput({ handle, inputProof: hex }, chainId) ? 'ok' : 'RESPONSE_INVALID');
        expect(outcome(() => assertDecryptionProof(hex))).toBe(refDecryption(hex) ? 'ok' : 'RESPONSE_INVALID');
        if (b.length === 32) expect(outcome(() => assertSdkHandle(hex, { chainId, kind: 'any' }))).toBe(refHandle(hex, chainId, 'any') ? 'ok' : 'RESPONSE_INVALID');
      }),
      cfg,
    );
  });

  it('totality over strings and any value: CtError with the documented code, never a raw error', () => {
    const any = fc.oneof(fc.string({ maxLength: 300 }), fc.anything({ withBigInt: true, withNullPrototype: true, withTypedArray: true }));
    qualAssert(
      'ct1.parser-totality.strings-and-anything',
      fc.property(any, any, fc.constantFrom(...CHAINS), (a, b, chainId) => {
        expect(outcome(() => assertInputEvidence(a, chainId))).toBe(refInput(a, chainId) ? 'ok' : 'RESPONSE_INVALID');
        expect(outcome(() => assertInputEvidence({ handle: a, inputProof: b }, chainId))).toBe(refInput({ handle: a, inputProof: b }, chainId) ? 'ok' : 'RESPONSE_INVALID');
        expect(outcome(() => assertDecryptionProof(a))).toBe(refDecryption(a) ? 'ok' : 'RESPONSE_INVALID');
        expect(outcome(() => assertSdkHandle(a, { chainId, kind: 'any', code: 'INVALID_INPUT' }))).toBe(refHandle(a, chainId, 'any') ? 'ok' : 'INVALID_INPUT');
        expect(outcome(() => assertUint64(a))).toBe(refUint64(a) ? 'ok' : 'RESPONSE_INVALID');
        expect(outcome(() => assertProofBytes(a, 'proof'))).toBe(refProofBytes(a) ? 'ok' : 'INVALID_INPUT');
      }),
      cfg,
    );
  });

  it('euint64 cleartext range: [0, 2^64 - 1] only, returned unchanged', () => {
    qualAssert(
      'ct1.uint64-range',
      fc.property(
        fc.oneof(
          fc.constantFrom(-1n, 0n, 1n, UINT64_MAX - 1n, UINT64_MAX, UINT64_MAX + 1n, -(1n << 64n)),
          fc.bigInt({ min: -(1n << 70n), max: 1n << 70n }),
          fc.bigInt({ min: UINT64_MAX - 1000n, max: UINT64_MAX + 1000n }),
          fc.oneof(fc.integer(), fc.double(), fc.string(), fc.constantFrom(undefined, null)),
        ),
        (v) => {
          agree('uint64', refUint64(v), outcome(() => assertUint64(v)), 'RESPONSE_INVALID');
          if (refUint64(v)) expect(assertUint64(v)).toBe(v);
        },
      ),
      cfg,
    );
    bothSides('uint64');
  });
});

describe('P13-21 proof-bytes guard (P13-17): qualification property', () => {
  // Pre-built strings around the 64 KiB cap (whole bytes, a dangling nibble), reused so a run stays cheap.
  const nearCap = [-1, 0, 1].flatMap((d) => {
    const body = 'ab'.repeat(MAX_PROOF_BYTES + d);
    return [`0x${body}`, `0x${body}c`];
  });
  const proofLike = fc.oneof(
    fc.tuple(fc.uint8Array({ maxLength: 64 }), caseFlip, fc.boolean(), fc.constantFrom('0x', '0X', '', 'x')).map(([b, upper, nibble, prefix]) => `${prefix}${hexOf(b, upper).slice(2)}${nibble ? 'f' : ''}`),
    fc.constantFrom(...nearCap),
    fc.string({ maxLength: 40 }),
    fc.anything({ withBigInt: true }),
  );

  it('accepts exactly non-empty whole-byte 0x hex of at most 64 KiB; refuses everything else as INVALID_INPUT without echoing it', () => {
    qualAssert(
      'calldata.assert-proof-bytes-format-and-cap',
      fc.property(proofLike, (v) => {
        let err: unknown;
        try {
          assertProofBytes(v, 'inputProof');
        } catch (e) {
          err = e;
        }
        agree('proof-bytes', refProofBytes(v), err === undefined ? 'ok' : err instanceof CtError ? err.code : 'raw', 'INVALID_INPUT');
        if (refProofBytes(v)) return;
        expect(err).toBeInstanceOf(CtError);
        expect((err as CtError).code).toBe('INVALID_INPUT');
        // Long values only: a short string can occur in the fixed message text by chance ("ength").
        if (typeof v === 'string' && v.length >= 12) expect((err as CtError).message).not.toContain(v);
      }),
      cfg,
    );
    bothSides('proof-bytes');
  });
});

describe('P13-21 ZamaBackend wiring: evidence reaches calldata only when the oracle accepts it', () => {
  it('encryptAmount and finalizeUnwrap pass exactly the evidence the oracle accepts, and always close the session', async () => {
    await qualAssertAsync(
      'ct1.backend.evidence-gate',
      fc.asyncProperty(
        fc.integer({ min: 0, max: KAT.input.length - 1 }),
        mostly(byteMuts, 1),
        fc.integer({ min: 0, max: KAT.decryption.length - 1 }),
        mostly(byteMuts, 1),
        fc.oneof({ weight: 4, arbitrary: fc.constant<unknown>('kat') }, { weight: 1, arbitrary: fc.constantFrom<unknown>(0n, UINT64_MAX, UINT64_MAX + 1n, -1n, 5, '5', undefined) }),
        async (ii, inMuts, di, decMuts, clear) => {
          const iv = KAT.input[ii]!;
          const dv = KAT.decryption.find((x) => x.chainId === iv.chainId && x.kmsExtraDataVersion === di % 2)!;
          const chainId = iv.chainId;
          const proof = inMuts === undefined ? (iv.inputProof as Hex) : bytesToHex(applyMuts(hexToBytes(iv.inputProof as Hex), inMuts));
          const decryptionProof = decMuts === undefined ? (dv.decryptionProof as Hex) : bytesToHex(applyMuts(hexToBytes(dv.decryptionProof as Hex), decMuts));
          const cleartext = clear === 'kat' ? BigInt(dv.cleartext) : clear;
          const ev = { handle: iv.handle as Hex, inputProof: proof };
          let opens = 0;
          let closes = 0;
          const port: ZamaSdkPort = {
            open: () => {
              opens++;
              return Promise.resolve({
                encrypt: () => Promise.resolve(ev),
                decryptValue: () => Promise.resolve(0n),
                decryptPublic: () => Promise.resolve({ cleartext: cleartext as bigint, decryptionProof }),
                close: () => {
                  closes++;
                },
              });
            },
          };
          const b = new ZamaBackend(port, PINNED);
          const enc = await outcomeAsync(b.encryptAmount({ chainId, contract: ROUTER, user: PAYER, amount: 5n }));
          agree('backend-enc', refInput(ev, chainId), enc, 'RESPONSE_INVALID');
          const requestId = dv.handle as Hex;
          let tx: { data: Hex } | undefined;
          const fin = await outcomeAsync(b.finalizeUnwrap({ chainId, token: TOKEN, requestId }).then((t) => (tx = t)));
          agree('backend-fin', refDecryption(decryptionProof) && refUint64(cleartext), fin, 'RESPONSE_INVALID');
          if (fin === 'ok') expect(decodeFunctionData({ abi: TOKEN_ABI, data: tx!.data }).args).toEqual([requestId, cleartext, decryptionProof]);
          expect({ opens, closes }).toEqual({ opens: 2, closes: 2 });
        },
      ),
      { seed: QUAL_SEED, numRuns: qualRuns(150) },
    );
    bothSides('backend-enc', 'backend-fin');
  });
});
