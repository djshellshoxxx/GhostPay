/**
 * CT-1 evidence qualification at the GhostPay adapter boundary (handles, input proofs, public-decryption proofs).
 *
 * (a) known-answer vectors from src/fixtures/ct1-kat.json (scripts/gen-ct1-kat.mjs, @fhevm/sdk 0.13.2 pure functions,
 *     RFC 6979 signatures by PUBLIC test keys); (b) differential checks against the pinned SDK's own parsers;
 * (c) one minimal byte mutation per rule; (d) fast-check properties (P13_QUAL_RUNS, default 300, seed 20261203);
 * (e) wiring through ZamaBackend with fake ports returning invalid evidence.
 * Structural checks only: signatures are NOT verified by GhostPay (that stays with the coprocessors, KMSVerifier and SDK).
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { bytesToHex, decodeFunctionData, encodeFunctionData, hexToBytes, recoverTypedDataAddress, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import kat from './fixtures/ct1-kat.json' with { type: 'json' };
import { ROUTER_ABI, TOKEN_ABI } from './abi.js';
import { ZamaBackend, type ZamaSdkPort, type ZamaSession } from './backends/zama.js';
import {
  CT1_COMPUTED_HANDLE_INDEX,
  CT1_EUINT64_FHE_TYPE,
  CT1_HANDLE_VERSION,
  MAX_DECRYPTION_PROOF_SIGNERS,
  MAX_INPUT_PROOF_SIGNERS,
  assertCt1ComputedHandle,
  assertCt1DecryptionProof,
  assertCt1Handle,
  assertCt1InputEvidence,
  assertCt1InputHandle,
  assertCt1InputProof,
  assertEuint64Cleartext,
  parseCt1DecryptionProof,
  parseCt1Handle,
  parseCt1InputProof,
} from './backends/zama-proof.js';
import { MAX_PROOF_BYTES, encodeFinalizeUnwrap, encodePayConfidential } from './calldata.js';
import { findForbiddenWording } from './copy.js';
import { CtError } from './errors.js';
import { CT1_MANIFEST, type CtManifest } from './manifest.js';
import { PAYER, ROUTER, TOKEN, makeSigner, payParams } from './fixtures.testutil.js';
import * as pkg from './index.js';
import { qualAssert, qualRuns } from './qual.testutil.js';

const RUNS = qualRuns(300);
const cfg = { seed: 20261203, numRuns: RUNS };

/** secp256k1 group order (SEC 2 v2, section 2.4.1) and its half, the OZ ECDSA low-s bound (ECDSA.sol, tryRecover s check). */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = N >> 1n;
const UINT64_MAX = (1n << 64n) - 1n;

type InputVector = (typeof kat.input)[number];
type DecVector = (typeof kat.decryption)[number];
const asHex = (s: string): Hex => s as Hex;
const inputFor = (chainId: number, signers = 1): InputVector => {
  const v = kat.input.find((x) => x.chainId === chainId && x.signatures.length === signers);
  if (v === undefined) throw new Error('fixture missing');
  return v;
};
const decFor = (chainId: number, version = 0): DecVector => {
  const v = kat.decryption.find((x) => x.chainId === chainId && x.kmsExtraDataVersion === version);
  if (v === undefined) throw new Error('fixture missing');
  return v;
};

/** Returns `hex` with byte `i` replaced by `b`. */
function setByte(hex: Hex, i: number, b: number): Hex {
  const bytes = hexToBytes(hex);
  bytes[i] = b;
  return bytesToHex(bytes);
}
const big = (bytes: Uint8Array): bigint => (bytes.length === 0 ? 0n : BigInt(bytesToHex(bytes)));
const word = (n: bigint): string => n.toString(16).padStart(64, '0');
/** Returns `hex` with the 32-byte word at byte offset `off` replaced by `n`. */
function setWord(hex: Hex, off: number, n: bigint): Hex {
  return `0x${hex.slice(2, 2 + 2 * off)}${word(n)}${hex.slice(2 + 2 * (off + 32))}`;
}

/** Runs `fn`; returns 'ok', the CtError code, or rethrows any other exception (a qualification failure). */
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

// ---------- pinned @fhevm/sdk 0.13.2 reference implementations (internal CJS modules, loaded by absolute path) ----------
interface SdkHandle { bytes32Hex: string; index: number; chainId: bigint; fheTypeId: number; version: number }
interface SdkInputProof { bytesHex: string; inputHandles: readonly SdkHandle[]; coprocessorSignatures: readonly string[]; extraData: string }
interface SdkModules {
  version: string;
  inputProof: { createInputProofFromRawBytes(a: { inputProofBytes: Uint8Array }): SdkInputProof };
  handle: { handleBytes32HexToHandle(h: string): SdkHandle; bytes32HexToHandle(h: string): SdkHandle };
  zk: { zkProofToExternalEncryptedValues(a: { aclContractAddress: string; encryptionBits: number[]; ciphertextWithZkProof: Uint8Array; chainId: bigint }): Promise<SdkHandle[]> };
  kmsExtra: { createKmsExtraDataFromBytesHex(h: string): { version: number | undefined; bytesHex: string }; toKmsSignedExtraDataBytesHex(e: unknown): string };
  coTypes: Record<string, { name: string; type: string }[]>;
  kmsTypes: Record<string, { name: string; type: string }[]>;
}
function loadSdk(): SdkModules {
  const req = createRequire(import.meta.url);
  const root = dirname(req.resolve('@fhevm/sdk/package.json'));
  const r = (rel: string): unknown => req(join(root, '_cjs', rel));
  const pj = req(join(root, 'package.json')) as { version: string };
  return {
    version: pj.version,
    inputProof: r('core/coprocessor/InputProof-p.js') as SdkModules['inputProof'],
    handle: r('core/handle/FhevmHandle.js') as SdkModules['handle'],
    zk: r('core/coprocessor/ZkProof-p.js') as SdkModules['zk'],
    kmsExtra: r('core/kms/kmsExtraData-p.js') as SdkModules['kmsExtra'],
    coTypes: (r('core/coprocessor/coprocessorEip712Types.js') as { coprocessorEip712Types: SdkModules['coTypes'] }).coprocessorEip712Types,
    kmsTypes: (r('core/kms/kmsPublicDecryptEip712Types.js') as { kmsPublicDecryptEip712Types: SdkModules['kmsTypes'] }).kmsPublicDecryptEip712Types,
  };
}
const sdk = loadSdk();

// ======================================================================================================================
describe('(a) CT-1 known-answer vectors', () => {
  it('the fixture is pinned to @fhevm/sdk 0.13.2 and covers chains 31337 and 11155111', () => {
    expect(sdk.version).toBe('0.13.2');
    for (const v of [...kat.input, ...kat.cleartextMode, ...kat.decryption]) {
      expect(v.provenance.package).toBe('@fhevm/sdk');
      expect(v.provenance.version).toBe('0.13.2');
      expect(v.provenance.files.length).toBeGreaterThan(0);
      expect(v.purpose.length).toBeGreaterThan(0);
    }
    for (const list of [kat.input, kat.cleartextMode, kat.decryption]) {
      expect([...new Set(list.map((v) => v.chainId))].sort((a, b) => a - b)).toEqual([31337, 11155111]);
    }
  });

  it('pinned constants match the host-contracts sources', () => {
    expect(CT1_HANDLE_VERSION).toBe(0);
    expect(CT1_EUINT64_FHE_TYPE).toBe(5);
    expect(CT1_COMPUTED_HANDLE_INDEX).toBe(255);
    expect(MAX_INPUT_PROOF_SIGNERS).toBe(32);
    expect(MAX_DECRYPTION_PROOF_SIGNERS).toBe(32);
    expect(MAX_PROOF_BYTES).toBe(65_536);
  });

  it.each(kat.input)('input vector $chainId / $purpose is accepted with the expected fields', (v) => {
    const h = parseCt1Handle(asHex(v.handle));
    expect({ ...h, chainId: String(h.chainId) }).toEqual(v.expected);
    expect(() => assertCt1InputHandle(asHex(v.handle), v.chainId)).not.toThrow();
    expect(() => assertCt1InputProof(asHex(v.inputProof), asHex(v.handle))).not.toThrow();
    expect(assertCt1InputEvidence({ handle: asHex(v.handle), inputProof: asHex(v.inputProof) }, v.chainId)).toEqual({ handle: v.handle, inputProof: v.inputProof });
    expect(hexToBytes(asHex(v.inputProof)).length).toBe(35 + 65 * v.signatures.length);
    const p = parseCt1InputProof(asHex(v.inputProof));
    expect(p).toEqual({ numHandles: 1, numSigners: v.signatures.length, handles: [v.handle], signatures: v.signatures, extraData: '0x00' });
  });

  it.each(kat.decryption)('decryption vector $chainId / $purpose is accepted', (v) => {
    const h = parseCt1Handle(asHex(v.handle));
    expect({ ...h, chainId: String(h.chainId) }).toEqual(v.expected);
    expect(() => assertCt1ComputedHandle(asHex(v.handle), v.chainId)).not.toThrow();
    expect(() => assertCt1DecryptionProof(asHex(v.decryptionProof))).not.toThrow();
    const p = parseCt1DecryptionProof(asHex(v.decryptionProof));
    expect(p.signatures).toEqual(v.signatures);
    expect(p.extraData).toBe(v.eip712.message.extraData);
    expect(() => assertEuint64Cleartext(BigInt(v.cleartext))).not.toThrow();
  });

  it.each(kat.cleartextMode)('cleartext-runtime vector $chainId (plaintext in extraData) is refused', (v) => {
    // The vector is a well-signed proof; only its extraData carries the plaintext amount (modules/encrypt/mock.js:102-103).
    expect(v.extraData.slice(2, 66)).toBe((123456n).toString(16).padStart(64, '0'));
    expect(outcome(() => assertCt1InputProof(asHex(v.inputProof), asHex(v.handle)))).toBe('INPUT_PROOF_INVALID');
    const err = (() => {
      try {
        assertCt1InputProof(asHex(v.inputProof), asHex(v.handle));
      } catch (e) {
        return e as Error;
      }
      return undefined;
    })();
    expect(err?.message).not.toContain('1e240');
    expect(err?.message).not.toContain('123456');
  });

  it('every signature is genuine: recomputed by RFC 6979 and recovered to the recorded public test signer', async () => {
    const mnemonic = 'test test test test test test test future home engine virtual motion';
    for (const v of [...kat.input, ...kat.cleartextMode]) {
      const message = { ...v.eip712.message, ctHandles: v.eip712.message.ctHandles.map(asHex), userAddress: asHex(v.eip712.message.userAddress), contractAddress: asHex(v.eip712.message.contractAddress), contractChainId: BigInt(v.eip712.message.contractChainId), extraData: asHex(v.eip712.message.extraData) };
      const domain = { ...v.eip712.domain, verifyingContract: asHex(v.eip712.domain.verifyingContract) };
      for (const [i, sig] of v.signatures.entries()) {
        const path = v.signerPaths[i] as `m/44'/60'/${string}`;
        const again = await mnemonicToAccount(mnemonic, { path }).signTypedData({ domain, types: sdk.coTypes, primaryType: 'CiphertextVerification', message });
        expect(again).toBe(sig);
        expect(await recoverTypedDataAddress({ domain, types: sdk.coTypes, primaryType: 'CiphertextVerification', message, signature: asHex(sig) })).toBe(v.signers[i]);
      }
    }
    for (const v of kat.decryption) {
      const message = { ctHandles: v.eip712.message.ctHandles.map(asHex), decryptedResult: asHex(v.eip712.message.decryptedResult), extraData: asHex(v.eip712.message.extraData) };
      const domain = { ...v.eip712.domain, verifyingContract: asHex(v.eip712.domain.verifyingContract) };
      const signature = asHex(v.signatures[0] ?? '');
      expect(await recoverTypedDataAddress({ domain, types: sdk.kmsTypes, primaryType: 'PublicDecryptVerification', message, signature })).toBe(v.signers[0]);
    }
  });
});

// ======================================================================================================================
describe('(b) differential against the pinned @fhevm/sdk parsers', () => {
  it('the SDK re-derives every KAT input handle from the synthetic blob (no drift)', async () => {
    for (const v of [...kat.input, ...kat.cleartextMode]) {
      const hs = await sdk.zk.zkProofToExternalEncryptedValues({ aclContractAddress: v.acl, encryptionBits: [64], ciphertextWithZkProof: hexToBytes(asHex(v.blobHex)), chainId: BigInt(v.chainId) });
      expect(hs.map((h) => h.bytes32Hex)).toEqual([v.handle]);
    }
  });

  it('createInputProofFromRawBytes and parseCt1InputProof agree on every field of every vector', () => {
    for (const v of [...kat.input, ...kat.cleartextMode]) {
      const ref = sdk.inputProof.createInputProofFromRawBytes({ inputProofBytes: hexToBytes(asHex(v.inputProof)) });
      const ours = parseCt1InputProof(asHex(v.inputProof));
      expect(ours.handles).toEqual(ref.inputHandles.map((h) => h.bytes32Hex));
      expect(ours.signatures).toEqual([...ref.coprocessorSignatures]);
      expect(ours.extraData).toBe(ref.extraData);
      expect(ref.bytesHex).toBe(v.inputProof);
    }
  });

  it('FhevmHandle and parseCt1Handle agree on every vector handle', () => {
    for (const v of [...kat.input, ...kat.decryption]) {
      const ref = sdk.handle.bytes32HexToHandle(v.handle);
      const ours = parseCt1Handle(asHex(v.handle));
      expect(ours).toEqual({ index: ref.index, chainId: ref.chainId, fheType: ref.fheTypeId, version: ref.version });
    }
  });

  it('the decryption proof extraData is exactly what the SDK signs for KMS extraData v0 / v1', () => {
    for (const v of kat.decryption) {
      const ours = parseCt1DecryptionProof(asHex(v.decryptionProof));
      const parsed = sdk.kmsExtra.createKmsExtraDataFromBytesHex(ours.extraData);
      expect(parsed.version).toBe(v.kmsExtraDataVersion);
      expect(sdk.kmsExtra.toKmsSignedExtraDataBytesHex(parsed)).toBe(ours.extraData);
    }
  });

  it('property: any 32 bytes parse to the same fields as the SDK (unchecked) handle reader', () => {
    qualAssert('ct1.handle-parse.matches-sdk',
      fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), (b) => {
        const hex = bytesToHex(b);
        const ref = sdk.handle.handleBytes32HexToHandle(hex);
        expect(parseCt1Handle(hex)).toEqual({ index: ref.index, chainId: ref.chainId, fheType: ref.fheTypeId, version: ref.version });
      }),
      cfg,
    );
  });

  it('property: whenever both parsers accept a mutated proof, they agree on every field', () => {
    const v = inputFor(11155111, 2);
    const len = hexToBytes(asHex(v.inputProof)).length;
    qualAssert('ct1.input-proof.accept-agrees-with-sdk',
      fc.property(fc.integer({ min: 0, max: len - 1 }), fc.integer({ min: 0, max: 255 }), (i, b) => {
        const m = setByte(asHex(v.inputProof), i, b);
        let ref: SdkInputProof | undefined;
        try {
          ref = sdk.inputProof.createInputProofFromRawBytes({ inputProofBytes: hexToBytes(m) });
        } catch {
          ref = undefined;
        }
        let ours: ReturnType<typeof parseCt1InputProof> | undefined;
        try {
          ours = parseCt1InputProof(m);
        } catch (e) {
          expect(e).toBeInstanceOf(CtError);
          ours = undefined;
        }
        if (ref !== undefined && ours !== undefined) {
          expect(ours.handles).toEqual(ref.inputHandles.map((h) => h.bytes32Hex));
          expect(ours.signatures).toEqual([...ref.coprocessorSignatures]);
          expect(ours.extraData).toBe(ref.extraData);
        }
        // the SDK accepts every framing our parser accepts, except zero signers and handles the SDK refuses
        // (unknown type, version != 0, index 255: FhevmHandle.js:313-351, InputProof-p.js:47)
        if (ours !== undefined && ref === undefined) {
          const h = parseCt1Handle(ours.handles[0] ?? '0x');
          expect(ours.numSigners === 0 || h.version !== 0 || h.index === 255 || h.fheType > 8 || h.fheType === 1).toBe(true);
        }
      }),
      cfg,
    );
  });
});

// ======================================================================================================================
describe('(c) one minimal mutation per rule is refused', () => {
  const v = inputFor(31337, 2);
  const P = asHex(v.inputProof);
  const H = asHex(v.handle);
  const SIG0 = 34; // offset of the first signature
  const SIG1 = 34 + 65;
  const code = (proof: Hex, handle: Hex = H) => outcome(() => assertCt1InputProof(proof, handle));

  it('input handle: version, type, index, chain id', () => {
    expect(outcome(() => assertCt1InputHandle(setByte(H, 31, 1), 31337))).toBe('INPUT_PROOF_INVALID');
    expect(outcome(() => assertCt1InputHandle(setByte(H, 30, 4), 31337))).toBe('INPUT_PROOF_INVALID');
    expect(outcome(() => assertCt1InputHandle(setByte(H, 21, 1), 31337))).toBe('INPUT_PROOF_INVALID');
    expect(outcome(() => assertCt1InputHandle(setByte(H, 21, 255), 31337))).toBe('INPUT_PROOF_INVALID');
    expect(outcome(() => assertCt1InputHandle(setByte(H, 29, 0x6a), 31337))).toBe('INPUT_PROOF_INVALID');
    expect(outcome(() => assertCt1InputHandle(H, 11155111))).toBe('INPUT_PROOF_INVALID');
    expect(outcome(() => assertCt1InputHandle('0x12', 31337))).toBe('INPUT_PROOF_INVALID');
    expect(outcome(() => assertCt1InputHandle(H, 0))).toBe('INVALID_INPUT');
  });

  it('computed handle: version, type, index marker 0xff, chain id', () => {
    const C = asHex(decFor(31337).handle);
    expect(outcome(() => assertCt1ComputedHandle(C, 31337))).toBe('ok');
    expect(outcome(() => assertCt1ComputedHandle(setByte(C, 31, 1), 31337))).toBe('INVALID_INPUT');
    expect(outcome(() => assertCt1ComputedHandle(setByte(C, 30, 6), 31337))).toBe('INVALID_INPUT');
    expect(outcome(() => assertCt1ComputedHandle(setByte(C, 21, 0), 31337))).toBe('INVALID_INPUT');
    expect(outcome(() => assertCt1ComputedHandle(setByte(C, 22, 1), 31337))).toBe('INVALID_INPUT');
    expect(outcome(() => assertCt1ComputedHandle(C, 11155111))).toBe('INVALID_INPUT');
    expect(outcome(() => assertCt1ComputedHandle(H, 31337))).toBe('INVALID_INPUT');
    // any-index handle check (user decryption): input or computed, euint64, version 0, this chain
    expect(outcome(() => assertCt1Handle(C, 31337))).toBe('ok');
    expect(outcome(() => assertCt1Handle(H, 31337))).toBe('ok');
    expect(outcome(() => assertCt1Handle(setByte(C, 30, 0), 31337))).toBe('INVALID_INPUT');
    expect(outcome(() => assertCt1Handle(C, 11155111))).toBe('INVALID_INPUT');
  });

  it('framing: hex shape, header, length, extraData', () => {
    expect(code(P)).toBe('ok');
    expect(code('0x')).toBe('INPUT_PROOF_INVALID');
    expect(code(P.slice(0, -1) as Hex)).toBe('INPUT_PROOF_INVALID'); // odd length
    expect(code(`${P.slice(0, -2)}0g` as Hex)).toBe('INPUT_PROOF_INVALID'); // non-hex
    expect(code(`0X${P.slice(2)}` as Hex)).toBe('INPUT_PROOF_INVALID'); // prefix
    expect(code(setByte(P, 0, 2))).toBe('INPUT_PROOF_INVALID'); // numHandles 2
    expect(code(setByte(P, 0, 0))).toBe('INPUT_PROOF_INVALID'); // numHandles 0
    expect(code(setByte(P, 1, 0))).toBe('INPUT_PROOF_INVALID'); // numSigners 0
    expect(code(setByte(P, 1, 1))).toBe('INPUT_PROOF_INVALID'); // numSigners != length
    expect(code(P.slice(0, -4) as Hex)).toBe('INPUT_PROOF_INVALID'); // truncated
    expect(code(P.slice(0, -2) as Hex)).toBe('INPUT_PROOF_INVALID'); // extraData empty
    expect(code(setByte(P, hexToBytes(P).length - 1, 1))).toBe('INPUT_PROOF_INVALID'); // extraData 0x01
    expect(code(`${P}00` as Hex)).toBe('INPUT_PROOF_INVALID'); // extraData 0x0000
    expect(code(setByte(P, 2, hexToBytes(P)[2]! ^ 1))).toBe('INPUT_PROOF_INVALID'); // embedded handle != handle
    expect(code(P, setByte(H, 0, hexToBytes(H)[0]! ^ 1))).toBe('INPUT_PROOF_INVALID'); // handle != embedded
    expect(code(P, '0x12')).toBe('INPUT_PROOF_INVALID');
  });

  it('signer count is bounded by MAX_INPUT_PROOF_SIGNERS even when the length is consistent', () => {
    const sig = (i: number) => `${word(BigInt(i + 1))}${word(1n)}1b`;
    const mk = (n: number): Hex => `0x01${n.toString(16).padStart(2, '0')}${H.slice(2)}${Array.from({ length: n }, (_, i) => sig(i)).join('')}00`;
    expect(code(mk(32))).toBe('ok');
    expect(code(mk(33))).toBe('INPUT_PROOF_INVALID');
  });

  it('signatures: v, r, s (low-s), duplicates', () => {
    const vOff = SIG0 + 64;
    expect(code(setByte(P, vOff, 0x1d))).toBe('INPUT_PROOF_INVALID');
    expect(code(setByte(P, vOff, 0x00))).toBe('INPUT_PROOF_INVALID');
    expect(code(setByte(P, vOff, 0x01))).toBe('INPUT_PROOF_INVALID');
    expect(code(setWord(P, SIG0, 0n))).toBe('INPUT_PROOF_INVALID'); // r = 0
    expect(code(setWord(P, SIG0, N))).toBe('INPUT_PROOF_INVALID'); // r = n
    expect(code(setWord(P, SIG0 + 32, 0n))).toBe('INPUT_PROOF_INVALID'); // s = 0
    expect(code(setWord(P, SIG0 + 32, HALF_N + 1n))).toBe('INPUT_PROOF_INVALID'); // s just above n/2
    expect(code(setWord(P, SIG0 + 32, HALF_N))).toBe('ok'); // s == n/2 is low
    // the malleated twin (s' = n - s, v flipped) of a genuine signature is high-s and refused
    const s = big(hexToBytes(P).slice(SIG0 + 32, SIG0 + 64));
    const v0 = hexToBytes(P)[vOff]!;
    expect(code(setByte(setWord(P, SIG0 + 32, N - s), vOff, v0 === 27 ? 28 : 27))).toBe('INPUT_PROOF_INVALID');
    // duplicate: second signature replaced by the first
    const sig0 = P.slice(2 + 2 * SIG0, 2 + 2 * SIG1);
    const dup = `0x${P.slice(2, 2 + 2 * SIG1)}${sig0}00` as Hex;
    expect(code(dup)).toBe('INPUT_PROOF_INVALID');
  });

  it('decryption proof: header, length, extraData v0/v1 only, signatures', () => {
    const D0 = asHex(decFor(11155111, 0).decryptionProof);
    const D1 = asHex(decFor(11155111, 1).decryptionProof);
    const dcode = (p: Hex) => outcome(() => assertCt1DecryptionProof(p));
    expect(dcode(D0)).toBe('ok');
    expect(dcode(D1)).toBe('ok');
    expect(dcode('0x')).toBe('DECRYPTION_PROOF_INVALID');
    expect(dcode('0x00')).toBe('DECRYPTION_PROOF_INVALID'); // zero signers
    expect(dcode(setByte(D0, 0, 2))).toBe('DECRYPTION_PROOF_INVALID'); // truncated
    expect(dcode(D0.slice(0, -2) as Hex)).toBe('DECRYPTION_PROOF_INVALID');
    expect(dcode(`${D0}00` as Hex)).toBe('DECRYPTION_PROOF_INVALID'); // stray extraData (v0 signs empty bytes)
    expect(dcode(`${D0}01` as Hex)).toBe('DECRYPTION_PROOF_INVALID'); // v1 without context id
    const last = hexToBytes(D1).length - 1;
    expect(dcode(setByte(D1, 66, 2))).toBe('DECRYPTION_PROOF_INVALID'); // v2 (never emitted by SDK 0.13.2)
    expect(dcode(setByte(D1, 66, 0))).toBe('DECRYPTION_PROOF_INVALID'); // 33-byte v0 is not a valid encoding
    expect(dcode(`0x${D1.slice(2, 2 + 2 * 67)}${'00'.repeat(32)}` as Hex)).toBe('DECRYPTION_PROOF_INVALID'); // context id 0
    expect(dcode(D1.slice(0, 2 + 2 * last) as Hex)).toBe('DECRYPTION_PROOF_INVALID'); // v1 truncated
    expect(dcode(setByte(D0, 65, 0x1d))).toBe('DECRYPTION_PROOF_INVALID'); // v
    expect(dcode(setWord(D0, 1, 0n))).toBe('DECRYPTION_PROOF_INVALID'); // r = 0
    expect(dcode(setWord(D0, 33, HALF_N + 1n))).toBe('DECRYPTION_PROOF_INVALID'); // high s
    const sig = D0.slice(4);
    expect(dcode(`0x02${sig}${sig}` as Hex)).toBe('DECRYPTION_PROOF_INVALID'); // duplicate
    const many = (n: number): Hex => `0x${n.toString(16).padStart(2, '0')}${Array.from({ length: n }, (_, i) => `${word(BigInt(i + 1))}${word(1n)}1c`).join('')}`;
    expect(dcode(many(32))).toBe('ok');
    expect(dcode(many(33))).toBe('DECRYPTION_PROOF_INVALID');
  });

  it('euint64 cleartext range', () => {
    expect(outcome(() => assertEuint64Cleartext(0n))).toBe('ok');
    expect(outcome(() => assertEuint64Cleartext(UINT64_MAX))).toBe('ok');
    expect(outcome(() => assertEuint64Cleartext(UINT64_MAX + 1n))).toBe('DECRYPTION_PROOF_INVALID');
    expect(outcome(() => assertEuint64Cleartext(-1n))).toBe('DECRYPTION_PROOF_INVALID');
    expect(outcome(() => assertEuint64Cleartext(5 as unknown as bigint))).toBe('DECRYPTION_PROOF_INVALID');
    expect(outcome(() => assertEuint64Cleartext(UINT64_MAX + 1n, 'DECRYPT_FAILED'))).toBe('DECRYPT_FAILED');
  });

  it('non-string and hostile inputs are CtErrors, never raw TypeErrors', () => {
    for (const bad of [undefined, null, 5, 5n, {}, [], '0x', 'abc']) {
      expect(outcome(() => assertCt1InputProof(bad as Hex, H))).toBe('INPUT_PROOF_INVALID');
      expect(outcome(() => assertCt1DecryptionProof(bad as Hex))).toBe('DECRYPTION_PROOF_INVALID');
      expect(outcome(() => parseCt1Handle(bad as Hex))).toBe('INVALID_INPUT');
      expect(outcome(() => assertCt1InputEvidence(bad as never, 31337))).toBe('INPUT_PROOF_INVALID');
    }
  });

  it('error messages are fixed and pass the wording check', () => {
    const msgs = new Set<string>();
    const grab = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        msgs.add((e as Error).message);
      }
    };
    grab(() => assertCt1InputProof(setByte(P, 0, 2), H));
    grab(() => assertCt1InputProof(setWord(P, SIG0 + 32, HALF_N + 1n), H));
    grab(() => assertCt1InputProof(asHex(inputFor(31337).inputProof), setByte(H, 3, 0)));
    grab(() => assertCt1DecryptionProof('0x00'));
    grab(() => assertEuint64Cleartext(UINT64_MAX + 1n));
    grab(() => assertCt1InputHandle(H, 11155111));
    expect(msgs.size).toBe(6);
    for (const m of msgs) {
      expect(findForbiddenWording(m)).toBeNull();
      expect(m).not.toMatch(/[0-9a-f]{16}/i);
      expect(m).not.toContain(String(UINT64_MAX + 1n));
    }
  });
});

// ======================================================================================================================
describe('(d) properties', () => {
  const v = inputFor(11155111, 2);
  const P = asHex(v.inputProof);
  const H = asHex(v.handle);
  const bytes = hexToBytes(P);
  const sigStarts = [34, 34 + 65];

  /**
   * Proven property (single-byte mutation of a valid 2-signer proof P at position i to byte b != P[i]):
   * assertCt1InputProof(P', H) succeeds IFF
   *   (i is a v byte of some signature AND b in {27, 28}) OR
   *   (i lies in some signature's r||s AND the mutated r, s satisfy 0 < r < n and 0 < s <= n/2, and the two
   *    signatures stay distinct);
   * for every other position (header, embedded handle, extraData) it throws CtError INPUT_PROOF_INVALID.
   */
  function oracle(m: Uint8Array, i: number): boolean {
    for (const st of sigStarts) {
      if (i === st + 64) return m[i] === 27 || m[i] === 28;
      if (i >= st && i < st + 64) {
        const r = big(m.slice(st, st + 32));
        const s = big(m.slice(st + 32, st + 64));
        const distinct = bytesToHex(m.slice(34, 99)) !== bytesToHex(m.slice(99, 164));
        return r > 0n && r < N && s > 0n && s <= HALF_N && distinct;
      }
    }
    return false;
  }

  it('single-byte mutation: accepted exactly when the oracle says the structure is still valid', () => {
    qualAssert('ct1.input-proof.single-byte-mutation-oracle',
      fc.property(fc.integer({ min: 0, max: bytes.length - 1 }), fc.integer({ min: 0, max: 255 }), (i, b) => {
        fc.pre(b !== bytes[i]);
        const m = hexToBytes(P);
        m[i] = b;
        const got = outcome(() => assertCt1InputProof(bytesToHex(m), H));
        expect(got).toBe(oracle(m, i) ? 'ok' : 'INPUT_PROOF_INVALID');
      }),
      cfg,
    );
  });

  it('exhaustive over structural positions: every byte value except the original is refused', () => {
    const structural = [0, 1, ...Array.from({ length: 32 }, (_, k) => 2 + k), bytes.length - 1];
    for (const i of structural) {
      for (let b = 0; b < 256; b++) {
        if (b === bytes[i]) continue;
        expect(outcome(() => assertCt1InputProof(setByte(P, i, b), H))).toBe('INPUT_PROOF_INVALID');
      }
    }
  });

  it('random bytes and strings never throw a non-CtError; random proofs are refused', () => {
    qualAssert('ct1.parser-totality.random-bytes',
      fc.property(fc.uint8Array({ maxLength: 2300 }), (b) => {
        const hex = bytesToHex(b);
        const c = outcome(() => assertCt1InputProof(hex, H));
        expect(['ok', 'INPUT_PROOF_INVALID']).toContain(c);
        expect(['ok', 'DECRYPTION_PROOF_INVALID']).toContain(outcome(() => assertCt1DecryptionProof(hex)));
        expect(['ok', 'INVALID_INPUT']).toContain(outcome(() => parseCt1InputProof(hex)));
      }),
      cfg,
    );
    qualAssert('ct1.parser-totality.strings-and-anything',
      fc.property(fc.string({ maxLength: 300 }), fc.anything(), (s, a) => {
        expect(outcome(() => assertCt1InputProof(s as Hex, H))).toBe('INPUT_PROOF_INVALID');
        expect(outcome(() => assertCt1DecryptionProof(a as Hex))).toBe('DECRYPTION_PROOF_INVALID');
        expect(['INVALID_INPUT', 'ok']).toContain(outcome(() => parseCt1Handle(a as Hex)));
        expect(['INVALID_INPUT', 'ok']).toContain(outcome(() => encodeFinalizeUnwrap({ token: TOKEN, requestId: H, cleartext: 1n, decryptionProof: a as Hex })));
      }),
      cfg,
    );
  });

  it('length and size caps hold: only 35 + 65 * s bytes with 1 <= s <= 32 can pass', () => {
    qualAssert('ct1.input-proof.length-and-signer-cap',
      fc.property(fc.integer({ min: 0, max: 3000 }), (len) => {
        const b = new Uint8Array(len);
        b.fill(0x11);
        if (len > 0) b[0] = 1;
        if (len > 1) b[1] = Math.max(0, Math.min(255, Math.floor((len - 35) / 65)));
        const got = outcome(() => assertCt1InputProof(bytesToHex(b), H));
        const s = (len - 35) / 65;
        if (!(Number.isInteger(s) && s >= 1 && s <= MAX_INPUT_PROOF_SIGNERS)) expect(got).toBe('INPUT_PROOF_INVALID');
      }),
      cfg,
    );
    // backend-neutral calldata cap
    const max: Hex = `0x${'ab'.repeat(MAX_PROOF_BYTES)}`;
    expect(outcome(() => encodeFinalizeUnwrap({ token: TOKEN, requestId: H, cleartext: 1n, decryptionProof: max }))).toBe('ok');
    expect(outcome(() => encodeFinalizeUnwrap({ token: TOKEN, requestId: H, cleartext: 1n, decryptionProof: `${max}ab` as Hex }))).toBe('INVALID_INPUT');
  });

  it('decryption proofs: single-byte mutations of the v0 vector are accepted only inside a signature r||s or v', () => {
    const D = asHex(decFor(31337, 0).decryptionProof);
    const db = hexToBytes(D);
    qualAssert('ct1.decryption-proof.single-byte-mutation-oracle',
      fc.property(fc.integer({ min: 0, max: db.length - 1 }), fc.integer({ min: 0, max: 255 }), (i, b) => {
        fc.pre(b !== db[i]);
        const m = hexToBytes(D);
        m[i] = b;
        const got = outcome(() => assertCt1DecryptionProof(bytesToHex(m)));
        let ok = false;
        if (i === 65) ok = b === 27 || b === 28;
        else if (i >= 1 && i < 65) {
          const r = big(m.slice(1, 33));
          const s = big(m.slice(33, 65));
          ok = r > 0n && r < N && s > 0n && s <= HALF_N;
        }
        expect(got).toBe(ok ? 'ok' : 'DECRYPTION_PROOF_INVALID');
      }),
      cfg,
    );
  });
});

// ======================================================================================================================
describe('backend-neutral proof-bytes guard in calldata.ts', () => {
  const v = inputFor(31337);
  const enc = { handle: asHex(v.handle), inputProof: asHex(v.inputProof) };
  const C = asHex(decFor(31337).handle);

  it('refuses empty, odd, non-hex, oversize, undefined and number proofs with INVALID_INPUT (not a raw viem error)', () => {
    for (const bad of ['0x', '0x1', '0xzz', 'abcd', `0x${'00'.repeat(MAX_PROOF_BYTES + 1)}`, undefined, 7, null]) {
      expect(outcome(() => encodePayConfidential(payParams(), { ...enc, inputProof: bad as Hex }))).toBe('INVALID_INPUT');
      expect(outcome(() => encodeFinalizeUnwrap({ token: TOKEN, requestId: C, cleartext: 1n, decryptionProof: bad as Hex }))).toBe('INVALID_INPUT');
    }
  });

  it('accepts real CT-1 evidence and CT-M 32-byte keccak proofs', () => {
    const tx = encodePayConfidential(payParams(), enc);
    expect(decodeFunctionData({ abi: ROUTER_ABI, data: tx.data }).args?.[3]).toBe(v.inputProof);
    const k: Hex = `0x${'5a'.repeat(32)}`;
    expect(outcome(() => encodePayConfidential(payParams(), { ...enc, inputProof: k }))).toBe('ok');
    expect(outcome(() => encodeFinalizeUnwrap({ token: TOKEN, requestId: C, cleartext: 1n, decryptionProof: k }))).toBe('ok');
  });
});

// ======================================================================================================================
describe('(e) ZamaBackend refuses invalid CT-1 evidence and still closes the session', () => {
  const PINNED: CtManifest = {
    ...CT1_MANIFEST,
    chains: Object.fromEntries(Object.entries(CT1_MANIFEST.chains).map(([k, c]) => [k, { ...c, ghostpay: { router: ROUTER, tokens: [TOKEN] } }])),
  };
  const CHAIN = 11155111;
  const IN = inputFor(CHAIN, 2);
  const DEC = decFor(CHAIN, 1);
  const GOOD = { handle: asHex(IN.handle), inputProof: asHex(IN.inputProof) };
  const REQ = asHex(DEC.handle);

  function fakePort(over: Partial<ZamaSession> = {}) {
    const rec = { opens: 0, closed: 0 };
    const port: ZamaSdkPort = {
      open() {
        rec.opens++;
        return Promise.resolve({
          encrypt: () => Promise.resolve(GOOD),
          decryptValue: () => Promise.resolve(777n),
          decryptPublic: () => Promise.resolve({ cleartext: BigInt(DEC.cleartext), decryptionProof: asHex(DEC.decryptionProof) }),
          close: () => {
            rec.closed++;
          },
          ...over,
        });
      },
    };
    return { port, rec };
  }
  const encryptWith = async (ev: unknown) => {
    const { port, rec } = fakePort({ encrypt: () => Promise.resolve(ev as { handle: Hex; inputProof: Hex }) });
    const b = new ZamaBackend(port, PINNED);
    const enc = await outcomeAsync(b.encryptAmount({ chainId: CHAIN, contract: ROUTER, user: PAYER, amount: 5n }));
    const pay = await outcomeAsync(b.buildPayCalldata(payParams({ chainId: CHAIN })));
    return { enc, pay, rec };
  };

  it('valid evidence passes through encryptAmount and buildPayCalldata unchanged', async () => {
    const { port, rec } = fakePort();
    const b = new ZamaBackend(port, PINNED);
    expect(await b.encryptAmount({ chainId: CHAIN, contract: ROUTER, user: PAYER, amount: 5n })).toEqual(GOOD);
    const tx = await b.buildPayCalldata(payParams({ chainId: CHAIN }));
    expect(decodeFunctionData({ abi: ROUTER_ABI, data: tx.data }).args?.slice(2, 4)).toEqual([GOOD.handle, GOOD.inputProof]);
    expect(rec.closed).toBe(2);
  });

  const H = GOOD.handle;
  const P = GOOD.inputProof;
  const cleartext = kat.cleartextMode.find((x) => x.chainId === CHAIN)!;
  const wrongType = setByte(H, 30, 4);
  const cases: [string, unknown][] = [
    ['cleartext-runtime extraData with plaintext', { handle: asHex(cleartext.handle), inputProof: asHex(cleartext.inputProof) }],
    ['wrong chain (31337 evidence on Sepolia)', { handle: asHex(inputFor(31337).handle), inputProof: asHex(inputFor(31337).inputProof) }],
    ['wrong type (euint32) in handle and proof', { handle: wrongType, inputProof: `0x0102${wrongType.slice(2)}${P.slice(2 + 68)}` }],
    ['embedded handle differs from returned handle', { handle: setByte(H, 5, hexToBytes(H)[5]! ^ 0xff), inputProof: P }],
    ['high-s signature', { handle: H, inputProof: setWord(P, 34 + 32, N - big(hexToBytes(P).slice(66, 98))) }],
    ['empty proof', { handle: H, inputProof: '0x' }],
    ['oversize proof', { handle: H, inputProof: `${P}${'00'.repeat(MAX_PROOF_BYTES)}` }],
    ['undefined proof', { handle: H, inputProof: undefined }],
    ['numeric proof', { handle: H, inputProof: 12 }],
    ['missing evidence', undefined],
  ];
  it.each(cases)('encrypt evidence: %s -> INPUT_PROOF_INVALID, session closed', async (_name, ev) => {
    const { enc, pay, rec } = await encryptWith(ev);
    expect(enc).toBe('INPUT_PROOF_INVALID');
    expect(pay).toBe('INPUT_PROOF_INVALID');
    expect(rec.opens).toBe(2);
    expect(rec.closed).toBe(2);
  });

  it('finalizeUnwrap validates the request id as a computed euint64 handle of this chain before any session', async () => {
    const { port, rec } = fakePort();
    const b = new ZamaBackend(port, PINNED);
    for (const requestId of [H, setByte(REQ, 30, 4), setByte(REQ, 31, 1), asHex(decFor(31337).handle)]) {
      expect(await outcomeAsync(b.finalizeUnwrap({ chainId: CHAIN, token: TOKEN, requestId }))).toBe('INVALID_INPUT');
    }
    expect(rec.opens).toBe(0);
    const tx = await b.finalizeUnwrap({ chainId: CHAIN, token: TOKEN, requestId: REQ });
    expect(decodeFunctionData({ abi: TOKEN_ABI, data: tx.data }).args).toEqual([REQ, BigInt(DEC.cleartext), DEC.decryptionProof]);
    expect(rec.closed).toBe(1);
  });

  const D = asHex(DEC.decryptionProof);
  const decCases: [string, unknown, unknown][] = [
    ['empty decryption proof', 5n, '0x'],
    ['zero signers', 5n, '0x00'],
    ['KMS extraData v2', 5n, setByte(D, 66, 2)],
    ['high-s KMS signature', 5n, setWord(D, 33, HALF_N + 1n)],
    ['undefined decryption proof', 5n, undefined],
    ['cleartext above 2^64-1', UINT64_MAX + 1n, D],
    ['negative cleartext', -1n, D],
    ['non-bigint cleartext', 5, D],
  ];
  it.each(decCases)('finalizeUnwrap: %s -> DECRYPTION_PROOF_INVALID, session closed', async (_name, cleartextValue, proof) => {
    const { port, rec } = fakePort({ decryptPublic: () => Promise.resolve({ cleartext: cleartextValue as bigint, decryptionProof: proof as Hex }) });
    expect(await outcomeAsync(new ZamaBackend(port, PINNED).finalizeUnwrap({ chainId: CHAIN, token: TOKEN, requestId: REQ }))).toBe('DECRYPTION_PROOF_INVALID');
    expect(rec.closed).toBe(1);
  });

  it('userDecrypt validates non-zero handles before opening a session and the returned value after', async () => {
    const { port, rec } = fakePort();
    const b = new ZamaBackend(port);
    for (const handle of [setByte(REQ, 30, 4), setByte(REQ, 31, 1), asHex(decFor(31337).handle)]) {
      expect(await outcomeAsync(b.userDecrypt({ chainId: CHAIN, contract: TOKEN, handle, signer: makeSigner() }))).toBe('INVALID_INPUT');
    }
    expect(rec.opens).toBe(0);
    expect(await b.userDecrypt({ chainId: CHAIN, contract: TOKEN, handle: REQ, signer: makeSigner() })).toBe(777n);
    expect(await b.userDecrypt({ chainId: CHAIN, contract: TOKEN, handle: `0x${'00'.repeat(32)}`, signer: makeSigner() })).toBe(0n);
    expect(rec.opens).toBe(1);
    for (const value of [UINT64_MAX + 1n, -1n, 3, '3', undefined]) {
      const f = fakePort({ decryptValue: () => Promise.resolve(value as bigint) });
      expect(await outcomeAsync(new ZamaBackend(f.port).userDecrypt({ chainId: CHAIN, contract: TOKEN, handle: REQ, signer: makeSigner() }))).toBe('DECRYPT_FAILED');
      expect(f.rec.closed).toBe(1);
    }
  });

  it('the plaintext amount never appears in a refusal', async () => {
    const { port } = fakePort({ encrypt: () => Promise.resolve({ handle: asHex(cleartext.handle), inputProof: asHex(cleartext.inputProof) }) });
    const err = await new ZamaBackend(port, PINNED).encryptAmount({ chainId: CHAIN, contract: ROUTER, user: PAYER, amount: 123456n }).then(() => new Error('accepted'), (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(CtError);
    expect(err.message).not.toContain('123456');
    expect(err.message).not.toContain('1e240');
    expect(JSON.stringify(err)).not.toContain('1e240');
  });

  it('finalizeUnwrap: a missing public-decryption result -> DECRYPTION_PROOF_INVALID, session closed', async () => {
    const { port, rec } = fakePort({ decryptPublic: () => Promise.resolve(undefined as unknown as { cleartext: bigint; decryptionProof: Hex }) });
    expect(await outcomeAsync(new ZamaBackend(port, PINNED).finalizeUnwrap({ chainId: CHAIN, token: TOKEN, requestId: REQ }))).toBe('DECRYPTION_PROOF_INVALID');
    expect(rec.closed).toBe(1);
  });

  it('the framing parsers refuse empty, header-only and truncated input with INVALID_INPUT', () => {
    for (const bad of ['0x', '0x01', '0x0001', '0x0101', `0x0101${'00'.repeat(32)}`]) {
      expect(outcome(() => parseCt1InputProof(bad as Hex))).toBe('INVALID_INPUT');
    }
    for (const bad of ['0x', '0x01', `0x02${'00'.repeat(65)}`]) {
      expect(outcome(() => parseCt1DecryptionProof(bad as Hex))).toBe('INVALID_INPUT');
    }
    expect(parseCt1DecryptionProof('0x00')).toEqual({ numSigners: 0, signatures: [], extraData: '0x' });
  });

  it('the public index exports the qualification surface', () => {
    for (const name of ['parseCt1Handle', 'assertCt1InputHandle', 'assertCt1ComputedHandle', 'assertCt1InputProof', 'assertCt1DecryptionProof', 'assertEuint64Cleartext', 'MAX_INPUT_PROOF_SIGNERS', 'MAX_PROOF_BYTES']) {
      expect(name in pkg, name).toBe(true);
    }
    // keep the encoder import used for the CT-M style call
    expect(encodeFunctionData({ abi: TOKEN_ABI, functionName: 'finalizeUnwrap', args: [REQ, 1n, '0x01'] }).startsWith('0x')).toBe(true);
  });
});
