/**
 * CT-1 evidence structure (P13-15/16): handles, coprocessor input proofs and KMS public-decryption proofs, checked by
 * `zama-artifacts.ts` and applied by `ZamaBackend` on every port.
 *
 * (a) known-answer vectors (`fixtures/ct1-kat.json`, pinned `@fhevm/sdk` 0.13.2, signatures by PUBLIC test keys);
 * (c) one minimal mutation per rule; (d) fast-check properties (fixed seed); (e) wiring through `ZamaBackend`.
 * Structural only: GhostPay does not verify the signatures (the coprocessors, `KMSVerifier` and the SDK do).
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { bytesToHex, decodeFunctionData, hexToBytes, recoverTypedDataAddress, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { ROUTER_ABI, TOKEN_ABI } from '../abi.js';
import { encodeFinalizeUnwrap } from '../calldata.js';
import { findForbiddenWording } from '../copy.js';
import { CtError } from '../errors.js';
import { CT1_MANIFEST, type CtManifest } from '../manifest.js';
import { PAYER, ROUTER, TOKEN, makeSigner, payParams } from '../fixtures.testutil.js';
import { ZamaBackend, type ZamaSdkPort, type ZamaSession } from './zama.js';
import {
  assertDecryptionProof,
  assertInputEvidence,
  assertSdkHandle,
  assertUint64,
  FHE_COMPUTED_HANDLE_INDEX,
  FHE_HANDLE_VERSION,
  FHE_TYPE_EUINT64,
  MAX_DECRYPTION_PROOF_SIGNERS,
  MAX_INPUT_PROOF_SIGNERS,
} from './zama-artifacts.js';
import { asHex, decryptionVector, inputVector, KAT, setByte, setWord } from './zama.testutil.js';

const cfg = { seed: 20261203, numRuns: 300 };
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = N >> 1n;
const UINT64_MAX = (1n << 64n) - 1n;
const big = (bytes: Uint8Array): bigint => (bytes.length === 0 ? 0n : BigInt(bytesToHex(bytes)));
const word = (n: bigint): string => n.toString(16).padStart(64, '0');

/** EIP-712 types copied from `@fhevm/sdk` 0.13.2 `coprocessorEip712Types.js` and `kmsPublicDecryptEip712Types.js`. */
const CO_TYPES = {
  CiphertextVerification: [
    { name: 'ctHandles', type: 'bytes32[]' },
    { name: 'userAddress', type: 'address' },
    { name: 'contractAddress', type: 'address' },
    { name: 'contractChainId', type: 'uint256' },
    { name: 'extraData', type: 'bytes' },
  ],
} as const;
const KMS_TYPES = {
  PublicDecryptVerification: [
    { name: 'ctHandles', type: 'bytes32[]' },
    { name: 'decryptedResult', type: 'bytes' },
    { name: 'extraData', type: 'bytes' },
  ],
} as const;

/** Runs `fn`; returns 'ok', the CtError code, or rethrows any other exception. */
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
const inputCode = (proof: unknown, handle: Hex, chainId: number): string => outcome(() => assertInputEvidence({ handle, inputProof: proof }, chainId));
const decCode = (proof: unknown): string => outcome(() => assertDecryptionProof(proof));

describe('(a) CT-1 known-answer vectors', () => {
  it('the fixture is pinned to @fhevm/sdk 0.13.2, covers both chains, and its EIP-712 domains are the manifest gateway contracts', () => {
    for (const v of [...KAT.input, ...KAT.cleartextMode, ...KAT.decryption]) {
      expect(v.provenance.package).toBe('@fhevm/sdk');
      expect(v.provenance.version).toBe('0.13.2');
    }
    for (const list of [KAT.input, KAT.cleartextMode, KAT.decryption]) {
      expect([...new Set(list.map((v) => v.chainId))].sort((a, b) => a - b)).toEqual([31337, 11155111]);
    }
    for (const v of [...KAT.input, ...KAT.cleartextMode]) {
      expect(v.eip712.domain.verifyingContract).toBe(CT1_MANIFEST.chains[String(v.chainId)]?.gateway.inputVerification);
      expect(v.eip712.domain.chainId).toBe(CT1_MANIFEST.chains[String(v.chainId)]?.gatewayChainId);
    }
    for (const v of KAT.decryption) {
      expect(v.eip712.domain.verifyingContract).toBe(CT1_MANIFEST.chains[String(v.chainId)]?.gateway.decryption);
    }
  });

  it('pinned constants match the host-contracts sources', () => {
    expect([FHE_HANDLE_VERSION, FHE_TYPE_EUINT64, FHE_COMPUTED_HANDLE_INDEX]).toEqual([0, 5, 255]);
    expect([MAX_INPUT_PROOF_SIGNERS, MAX_DECRYPTION_PROOF_SIGNERS]).toEqual([32, 32]);
  });

  it.each(KAT.input)('input vector $chainId / $purpose is accepted and returned unchanged', (v) => {
    const ev = { handle: asHex(v.handle), inputProof: asHex(v.inputProof) };
    expect(assertInputEvidence(ev, v.chainId)).toEqual(ev);
    expect(hexToBytes(ev.inputProof).length).toBe(35 + 65 * v.signatures.length);
    expect(() => assertSdkHandle(ev.handle, { chainId: v.chainId, kind: 'input' })).not.toThrow();
    expect(() => assertSdkHandle(ev.handle, { chainId: v.chainId, kind: 'computed' })).toThrow(CtError);
  });

  it.each(KAT.decryption)('decryption vector $chainId / $purpose is accepted', (v) => {
    expect(() => assertSdkHandle(v.handle, { chainId: v.chainId, kind: 'computed' })).not.toThrow();
    expect(() => assertDecryptionProof(v.decryptionProof)).not.toThrow();
    expect(assertUint64(BigInt(v.cleartext))).toBe(BigInt(v.cleartext));
  });

  it.each(KAT.cleartextMode)('cleartext-runtime vector $chainId (plaintext in extraData) is refused without echoing it', (v) => {
    expect(v.extraData.slice(2, 66)).toBe((123456n).toString(16).padStart(64, '0'));
    let err: unknown;
    try {
      assertInputEvidence({ handle: v.handle, inputProof: v.inputProof }, v.chainId);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CtError);
    expect((err as CtError).code).toBe('RESPONSE_INVALID');
    expect((err as Error).message).not.toContain('1e240');
    expect((err as Error).message).not.toContain('123456');
  });

  it('every signature recovers to the recorded public test signer and is RFC 6979 reproducible', async () => {
    const mnemonic = 'test test test test test test test future home engine virtual motion';
    for (const v of [...KAT.input, ...KAT.cleartextMode]) {
      const m = v.eip712.message;
      const message = {
        ctHandles: m.ctHandles.map(asHex), userAddress: asHex(m.userAddress), contractAddress: asHex(m.contractAddress),
        contractChainId: BigInt(m.contractChainId), extraData: asHex(m.extraData),
      };
      const domain = { ...v.eip712.domain, verifyingContract: asHex(v.eip712.domain.verifyingContract) };
      for (const [i, sig] of v.signatures.entries()) {
        const path = v.signerPaths[i] as `m/44'/60'/${string}`;
        expect(await mnemonicToAccount(mnemonic, { path }).signTypedData({ domain, types: CO_TYPES, primaryType: 'CiphertextVerification', message })).toBe(sig);
        expect(await recoverTypedDataAddress({ domain, types: CO_TYPES, primaryType: 'CiphertextVerification', message, signature: asHex(sig) })).toBe(v.signers[i]);
      }
    }
    for (const v of KAT.decryption) {
      const m = v.eip712.message;
      const message = { ctHandles: m.ctHandles.map(asHex), decryptedResult: asHex(m.decryptedResult), extraData: asHex(m.extraData) };
      const domain = { ...v.eip712.domain, verifyingContract: asHex(v.eip712.domain.verifyingContract) };
      expect(await recoverTypedDataAddress({ domain, types: KMS_TYPES, primaryType: 'PublicDecryptVerification', message, signature: asHex(v.signatures[0] ?? '') })).toBe(v.signers[0]);
    }
  });
});

describe('(c) one minimal mutation per rule is refused', () => {
  const v = inputVector(31337, 2);
  const P = asHex(v.inputProof);
  const H = asHex(v.handle);
  const SIG0 = 34;
  const SIG1 = 34 + 65;
  const code = (proof: unknown, handle: Hex = H): string => inputCode(proof, handle, 31337);

  it('handle kinds: input, computed (0xff index) and any; version, type and chain', () => {
    const C = asHex(decryptionVector(31337).handle);
    const h = (x: unknown, kind: 'input' | 'computed' | 'any', chainId = 31337) => outcome(() => assertSdkHandle(x, { chainId, kind }));
    expect([h(H, 'input'), h(H, 'any'), h(C, 'computed'), h(C, 'any')]).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(h(C, 'input')).toBe('RESPONSE_INVALID');
    expect(h(H, 'computed')).toBe('RESPONSE_INVALID');
    expect(h(setByte(C, 21, 0), 'computed')).toBe('RESPONSE_INVALID');
    for (const kind of ['input', 'computed', 'any'] as const) {
      const X = kind === 'computed' ? C : H;
      expect(h(setByte(X, 31, 1), kind)).toBe('RESPONSE_INVALID');
      expect(h(setByte(X, 30, 4), kind)).toBe('RESPONSE_INVALID');
      expect(h(setByte(X, 29, 0x6a), kind)).toBe('RESPONSE_INVALID');
      expect(h(X, kind, 11155111)).toBe('RESPONSE_INVALID');
      expect(h('0x12', kind)).toBe('RESPONSE_INVALID');
    }
    expect(outcome(() => assertSdkHandle(C, { chainId: 11155111, kind: 'computed', code: 'INVALID_INPUT' }))).toBe('INVALID_INPUT');
  });

  it('input handle must be the first input (index 0)', () => {
    expect(code(P, setByte(H, 21, 1))).toBe('RESPONSE_INVALID');
    expect(code(setByte(P, 2 + 21, 1), setByte(H, 21, 1))).toBe('RESPONSE_INVALID');
  });

  it('framing: hex shape, header, length, extraData, embedded handle', () => {
    expect(code(P)).toBe('ok');
    expect(code('0x')).toBe('RESPONSE_INVALID');
    expect(code(P.slice(0, -1))).toBe('RESPONSE_INVALID'); // odd length
    expect(code(`${P.slice(0, -2)}0g`)).toBe('RESPONSE_INVALID'); // non-hex
    expect(code(`0X${P.slice(2)}`)).toBe('RESPONSE_INVALID'); // prefix
    expect(code(setByte(P, 0, 2))).toBe('RESPONSE_INVALID'); // numHandles 2
    expect(code(setByte(P, 0, 0))).toBe('RESPONSE_INVALID'); // numHandles 0
    expect(code(setByte(P, 1, 0))).toBe('RESPONSE_INVALID'); // numSigners 0
    expect(code(setByte(P, 1, 1))).toBe('RESPONSE_INVALID'); // numSigners != length
    expect(code(P.slice(0, -4))).toBe('RESPONSE_INVALID'); // truncated
    expect(code(P.slice(0, -2))).toBe('RESPONSE_INVALID'); // extraData empty
    expect(code(setByte(P, hexToBytes(P).length - 1, 1))).toBe('RESPONSE_INVALID'); // extraData 0x01
    expect(code(`${P}00`)).toBe('RESPONSE_INVALID'); // extraData 0x0000
    expect(code(setByte(P, 2, hexToBytes(P)[2]! ^ 1))).toBe('RESPONSE_INVALID'); // embedded handle != handle
    expect(code(P, setByte(H, 0, hexToBytes(H)[0]! ^ 1))).toBe('RESPONSE_INVALID'); // handle != embedded
    expect(code(P, asHex(H.toUpperCase().replace('0X', '0x')))).toBe('ok'); // handle case does not matter
  });

  it('signer count is bounded by MAX_INPUT_PROOF_SIGNERS even when the length is consistent', () => {
    const sig = (i: number) => `${word(BigInt(i + 1))}${word(1n)}1b`;
    const mk = (n: number): Hex => `0x01${n.toString(16).padStart(2, '0')}${H.slice(2)}${Array.from({ length: n }, (_, i) => sig(i)).join('')}00`;
    expect(code(mk(32))).toBe('ok');
    expect(code(mk(33))).toBe('RESPONSE_INVALID');
  });

  it('signatures: v, r, s (low-s), duplicates', () => {
    const vOff = SIG0 + 64;
    for (const b of [0x1d, 0x00, 0x01]) expect(code(setByte(P, vOff, b))).toBe('RESPONSE_INVALID');
    expect(code(setWord(P, SIG0, 0n))).toBe('RESPONSE_INVALID'); // r = 0
    expect(code(setWord(P, SIG0, N))).toBe('RESPONSE_INVALID'); // r = n
    expect(code(setWord(P, SIG0 + 32, 0n))).toBe('RESPONSE_INVALID'); // s = 0
    expect(code(setWord(P, SIG0 + 32, HALF_N + 1n))).toBe('RESPONSE_INVALID'); // s just above n/2
    expect(code(setWord(P, SIG0 + 32, HALF_N))).toBe('ok'); // s == n/2 is low
    const s = big(hexToBytes(P).slice(SIG0 + 32, SIG0 + 64));
    const v0 = hexToBytes(P)[vOff]!;
    expect(code(setByte(setWord(P, SIG0 + 32, N - s), vOff, v0 === 27 ? 28 : 27))).toBe('RESPONSE_INVALID'); // malleated twin
    const sig0 = P.slice(2 + 2 * SIG0, 2 + 2 * SIG1);
    expect(code(`0x${P.slice(2, 2 + 2 * SIG1)}${sig0}00`)).toBe('RESPONSE_INVALID'); // duplicate
  });

  it('decryption proof: header, length, extraData v0/v1 only, signatures', () => {
    const D0 = asHex(decryptionVector(11155111, 0).decryptionProof);
    const D1 = asHex(decryptionVector(11155111, 1).decryptionProof);
    expect([decCode(D0), decCode(D1)]).toEqual(['ok', 'ok']);
    expect(decCode('0x')).toBe('RESPONSE_INVALID');
    expect(decCode('0x00')).toBe('RESPONSE_INVALID'); // zero signers
    expect(decCode(setByte(D0, 0, 2))).toBe('RESPONSE_INVALID'); // truncated
    expect(decCode(D0.slice(0, -2))).toBe('RESPONSE_INVALID');
    expect(decCode(`${D0}00`)).toBe('RESPONSE_INVALID'); // stray extraData
    expect(decCode(`${D0}01`)).toBe('RESPONSE_INVALID'); // v1 without context id
    const last = hexToBytes(D1).length - 1;
    expect(decCode(setByte(D1, 66, 2))).toBe('RESPONSE_INVALID'); // v2
    expect(decCode(setByte(D1, 66, 0))).toBe('RESPONSE_INVALID'); // 33-byte v0
    expect(decCode(`0x${D1.slice(2, 2 + 2 * 67)}${'00'.repeat(32)}`)).toBe('RESPONSE_INVALID'); // context id 0
    expect(decCode(D1.slice(0, 2 + 2 * last))).toBe('RESPONSE_INVALID'); // v1 truncated
    expect(decCode(setByte(D0, 65, 0x1d))).toBe('RESPONSE_INVALID'); // v
    expect(decCode(setWord(D0, 1, 0n))).toBe('RESPONSE_INVALID'); // r = 0
    expect(decCode(setWord(D0, 33, HALF_N + 1n))).toBe('RESPONSE_INVALID'); // high s
    const sig = D0.slice(4);
    expect(decCode(`0x02${sig}${sig}`)).toBe('RESPONSE_INVALID'); // duplicate
    const many = (n: number): Hex => `0x${n.toString(16).padStart(2, '0')}${Array.from({ length: n }, (_, i) => `${word(BigInt(i + 1))}${word(1n)}1c`).join('')}`;
    expect(decCode(many(32))).toBe('ok');
    expect(decCode(many(33))).toBe('RESPONSE_INVALID');
  });

  it('euint64 cleartext range', () => {
    expect(outcome(() => assertUint64(0n))).toBe('ok');
    expect(outcome(() => assertUint64(UINT64_MAX))).toBe('ok');
    for (const bad of [UINT64_MAX + 1n, -1n, 5, '5', undefined]) expect(outcome(() => assertUint64(bad))).toBe('RESPONSE_INVALID');
  });

  it('non-string and hostile inputs are CtErrors, never raw TypeErrors', () => {
    for (const bad of [undefined, null, 5, 5n, {}, [], '0x', 'abc']) {
      expect(code(bad)).toBe('RESPONSE_INVALID');
      expect(decCode(bad)).toBe('RESPONSE_INVALID');
      expect(outcome(() => assertInputEvidence(bad, 31337))).toBe('RESPONSE_INVALID');
      expect(outcome(() => assertInputEvidence({ handle: bad, inputProof: P }, 31337))).toBe('RESPONSE_INVALID');
    }
  });

  it('error messages are fixed, carry no evidence bytes and pass the wording check', () => {
    const msgs = new Set<string>();
    const grab = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        msgs.add((e as Error).message);
      }
    };
    grab(() => assertInputEvidence({ handle: H, inputProof: setByte(P, 0, 2) }, 31337));
    grab(() => assertInputEvidence({ handle: H, inputProof: setWord(P, SIG0 + 32, HALF_N + 1n) }, 31337));
    grab(() => assertInputEvidence({ handle: setByte(H, 3, 0), inputProof: asHex(inputVector(31337).inputProof) }, 31337));
    grab(() => assertDecryptionProof('0x00'));
    grab(() => assertUint64(UINT64_MAX + 1n));
    grab(() => assertInputEvidence({ handle: H, inputProof: P }, 11155111));
    expect(msgs.size).toBe(6);
    for (const m of msgs) {
      expect(findForbiddenWording(m)).toBeNull();
      expect(m).not.toMatch(/[0-9a-f]{16}/i);
      expect(m).not.toContain(String(UINT64_MAX + 1n));
    }
  });
});

describe('(d) properties', () => {
  const v = inputVector(11155111, 2);
  const P = asHex(v.inputProof);
  const H = asHex(v.handle);
  const bytes = hexToBytes(P);
  const sigStarts = [34, 34 + 65];

  /** Single-byte mutation oracle: only a signature's v byte (27/28) or a still-valid, still-distinct r||s may pass. */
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
    fc.assert(
      fc.property(fc.integer({ min: 0, max: bytes.length - 1 }), fc.integer({ min: 0, max: 255 }), (i, b) => {
        fc.pre(b !== bytes[i]);
        const m = hexToBytes(P);
        m[i] = b;
        expect(inputCode(bytesToHex(m), H, 11155111)).toBe(oracle(m, i) ? 'ok' : 'RESPONSE_INVALID');
      }),
      cfg,
    );
  });

  it('exhaustive over structural positions: every byte value except the original is refused', () => {
    const structural = [0, 1, ...Array.from({ length: 32 }, (_, k) => 2 + k), bytes.length - 1];
    for (const i of structural) {
      for (let b = 0; b < 256; b++) {
        if (b === bytes[i]) continue;
        expect(inputCode(setByte(P, i, b), H, 11155111)).toBe('RESPONSE_INVALID');
      }
    }
  });

  it('random bytes, strings and values never throw a non-CtError', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 2300 }), (b) => {
        const hex = bytesToHex(b);
        expect(['ok', 'RESPONSE_INVALID']).toContain(inputCode(hex, H, 11155111));
        expect(['ok', 'RESPONSE_INVALID']).toContain(decCode(hex));
      }),
      cfg,
    );
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), fc.anything(), (s, a) => {
        expect(inputCode(s, H, 11155111)).toBe('RESPONSE_INVALID');
        expect(decCode(a)).toBe('RESPONSE_INVALID');
        expect(['RESPONSE_INVALID', 'ok']).toContain(outcome(() => assertSdkHandle(a, { chainId: 11155111, kind: 'any' })));
        expect(['INVALID_INPUT', 'ok']).toContain(outcome(() => encodeFinalizeUnwrap({ token: TOKEN, requestId: H, cleartext: 1n, decryptionProof: a as Hex })));
      }),
      cfg,
    );
  });

  it('only 35 + 65 * s bytes with 1 <= s <= 32 can pass', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 3000 }), (len) => {
        const b = new Uint8Array(len).fill(0x11);
        if (len > 0) b[0] = 1;
        if (len > 1) b[1] = Math.max(0, Math.min(255, Math.floor((len - 35) / 65)));
        const s = (len - 35) / 65;
        if (!(Number.isInteger(s) && s >= 1 && s <= MAX_INPUT_PROOF_SIGNERS)) expect(inputCode(bytesToHex(b), H, 11155111)).toBe('RESPONSE_INVALID');
      }),
      cfg,
    );
  });

  it('decryption proofs: single-byte mutations of the v0 vector pass only inside a signature r||s or v', () => {
    const D = asHex(decryptionVector(31337, 0).decryptionProof);
    const db = hexToBytes(D);
    fc.assert(
      fc.property(fc.integer({ min: 0, max: db.length - 1 }), fc.integer({ min: 0, max: 255 }), (i, b) => {
        fc.pre(b !== db[i]);
        const m = hexToBytes(D);
        m[i] = b;
        let ok = false;
        if (i === 65) ok = b === 27 || b === 28;
        else if (i >= 1 && i < 65) {
          const r = big(m.slice(1, 33));
          const s = big(m.slice(33, 65));
          ok = r > 0n && r < N && s > 0n && s <= HALF_N;
        }
        expect(decCode(bytesToHex(m))).toBe(ok ? 'ok' : 'RESPONSE_INVALID');
      }),
      cfg,
    );
  });
});

describe('(e) ZamaBackend refuses invalid CT-1 evidence on every port and still closes the session', () => {
  const PINNED: CtManifest = {
    ...CT1_MANIFEST,
    chains: Object.fromEntries(Object.entries(CT1_MANIFEST.chains).map(([k, c]) => [k, { ...c, ghostpay: { router: ROUTER, tokens: [TOKEN] } }])),
  };
  const CHAIN = 11155111;
  const IN = inputVector(CHAIN, 2);
  const DEC = decryptionVector(CHAIN, 1);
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
  const cleartext = KAT.cleartextMode.find((x) => x.chainId === CHAIN)!;
  const wrongType = setByte(H, 30, 4);
  const cases: [string, unknown][] = [
    ['cleartext-runtime extraData with plaintext (P13-16)', { handle: asHex(cleartext.handle), inputProof: asHex(cleartext.inputProof) }],
    ['wrong chain (31337 evidence on Sepolia)', { handle: asHex(inputVector(31337).handle), inputProof: asHex(inputVector(31337).inputProof) }],
    ['wrong type (euint32) in handle and proof', { handle: wrongType, inputProof: `0x0102${wrongType.slice(2)}${P.slice(2 + 68)}` }],
    ['embedded handle differs from returned handle', { handle: setByte(H, 5, hexToBytes(H)[5]! ^ 0xff), inputProof: P }],
    ['high-s signature', { handle: H, inputProof: setWord(P, 34 + 32, N - big(hexToBytes(P).slice(66, 98))) }],
    ['empty proof', { handle: H, inputProof: '0x' }],
    ['oversize proof', { handle: H, inputProof: `${P}${'00'.repeat(65_536)}` }],
    ['undefined proof', { handle: H, inputProof: undefined }],
    ['numeric proof', { handle: H, inputProof: 12 }],
    ['missing evidence', undefined],
  ];
  it.each(cases)('encrypt evidence: %s -> RESPONSE_INVALID, session closed', async (_name, ev) => {
    const { port, rec } = fakePort({ encrypt: () => Promise.resolve(ev as { handle: Hex; inputProof: Hex }) });
    const b = new ZamaBackend(port, PINNED);
    expect(await outcomeAsync(b.encryptAmount({ chainId: CHAIN, contract: ROUTER, user: PAYER, amount: 5n }))).toBe('RESPONSE_INVALID');
    expect(await outcomeAsync(b.buildPayCalldata(payParams({ chainId: CHAIN })))).toBe('RESPONSE_INVALID');
    expect(rec).toEqual({ opens: 2, closed: 2 });
  });

  it('the plaintext amount never appears in a refusal', async () => {
    const { port } = fakePort({ encrypt: () => Promise.resolve({ handle: asHex(cleartext.handle), inputProof: asHex(cleartext.inputProof) }) });
    const err = await new ZamaBackend(port, PINNED).encryptAmount({ chainId: CHAIN, contract: ROUTER, user: PAYER, amount: 123456n }).then(() => new Error('accepted'), (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(CtError);
    expect(`${err.message}${JSON.stringify(err)}`).not.toMatch(/123456|1e240/);
  });

  it('finalizeUnwrap requires a computed euint64 request id of this chain before any session', async () => {
    const { port, rec } = fakePort();
    const b = new ZamaBackend(port, PINNED);
    for (const requestId of [H, setByte(REQ, 30, 4), setByte(REQ, 31, 1), asHex(decryptionVector(31337).handle)]) {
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
  it.each(decCases)('finalizeUnwrap: %s -> RESPONSE_INVALID, session closed', async (_name, value, proof) => {
    const { port, rec } = fakePort({ decryptPublic: () => Promise.resolve({ cleartext: value as bigint, decryptionProof: proof as Hex }) });
    expect(await outcomeAsync(new ZamaBackend(port, PINNED).finalizeUnwrap({ chainId: CHAIN, token: TOKEN, requestId: REQ }))).toBe('RESPONSE_INVALID');
    expect(rec.closed).toBe(1);
  });

  it('finalizeUnwrap: a missing public-decryption result -> RESPONSE_INVALID, session closed', async () => {
    const { port, rec } = fakePort({ decryptPublic: () => Promise.resolve(undefined as unknown as { cleartext: bigint; decryptionProof: Hex }) });
    expect(await outcomeAsync(new ZamaBackend(port, PINNED).finalizeUnwrap({ chainId: CHAIN, token: TOKEN, requestId: REQ }))).toBe('RESPONSE_INVALID');
    expect(rec.closed).toBe(1);
  });

  it('userDecrypt checks a non-zero handle before the key is unsealed and the returned value after', async () => {
    const { port, rec } = fakePort();
    const b = new ZamaBackend(port);
    for (const handle of [setByte(REQ, 30, 4), setByte(REQ, 31, 1), asHex(decryptionVector(31337).handle)]) {
      const signer = makeSigner();
      expect(await outcomeAsync(b.userDecrypt({ chainId: CHAIN, contract: TOKEN, handle, signer }))).toBe('INVALID_INPUT');
      expect(signer.calls).toBe(0);
    }
    expect(rec.opens).toBe(0);
    expect(await b.userDecrypt({ chainId: CHAIN, contract: TOKEN, handle: REQ, signer: makeSigner() })).toBe(777n);
    expect(await b.userDecrypt({ chainId: CHAIN, contract: TOKEN, handle: H, signer: makeSigner() })).toBe(777n);
    expect(await b.userDecrypt({ chainId: CHAIN, contract: TOKEN, handle: `0x${'00'.repeat(32)}`, signer: makeSigner() })).toBe(0n);
    expect(rec.opens).toBe(2);
    for (const value of [UINT64_MAX + 1n, -1n, 3, '3', undefined]) {
      const f = fakePort({ decryptValue: () => Promise.resolve(value as bigint) });
      expect(await outcomeAsync(new ZamaBackend(f.port).userDecrypt({ chainId: CHAIN, contract: TOKEN, handle: REQ, signer: makeSigner() }))).toBe('RESPONSE_INVALID');
      expect(f.rec.closed).toBe(1);
    }
  });
});
