import { describe, expect, it } from 'vitest';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hashTypedData } from 'viem';
import { MAX_INPUT_PROOF_SIGNERS } from '../../../backends/zama-artifacts.js';
import { privateKeyToAccount, setSignEntropy, sign } from 'viem/accounts';
import { canonicalSignatureForTest, parseInputProof, verifyInputAttestation } from './input-proof.js';
import type { ParsedInputProof } from './input-proof.js';
import { ct1Fixture, ct1Payment, ct1Pins, deploymentIndexOf, hexBytes } from './ct1-fixture.testutil.js';
import type { Ct1FixturePayment } from './ct1-fixture.testutil.js';
import { LIMITS, type SettlementPinsV1 } from './model.js';

// Scope note (spec section 4): these are CLIENT rules, stricter than InputVerifier.sol. On-chain, duplicate signers
// are tolerated, verification stops at the threshold, H/S go to 255, extraData is any bytes, and chain/type are
// checked only for the input handle. A chain-valid proof can therefore be refused here, by design (fail-closed).
// Positives are real fhEVM-mock transactions; mock signer keys qualify the code path only, not any live coprocessor.

const LABELS: Ct1FixturePayment['label'][] = [
  'seller-pays-1e6', 'payer-pays-net-1e6', 'fee-boundary-400', 'zero-fee-399',
  'silent-zero-insufficient', 'second-payer', 'other-router-token',
];
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = N >> 1n;
const CHAIN = 31337;
// Layout of the single-handle, single-signature fixture proofs.
const HANDLE0 = 2;
const SIG0 = 2 + 32;
const EXTRA = 2 + 32 + 65;

function base(label: Ct1FixturePayment['label'] = 'seller-pays-1e6') {
  const p = ct1Payment(label);
  return { p, bytes: hexBytes(p.inputProof), expect: { chainId: CHAIN, amountHandle: p.amountHandle } };
}
function ctxOf(label: Ct1FixturePayment['label']) {
  const p = ct1Payment(label);
  const d = ct1Fixture().deployments[deploymentIndexOf(label)] as { router: string };
  return { payer: p.payer.toLowerCase(), router: d.router.toLowerCase(), chainId: CHAIN };
}
function mutated(edit: (b: Uint8Array) => void): Uint8Array {
  const { bytes } = base();
  edit(bytes);
  return bytes;
}
function bigToBytes(n: bigint): Uint8Array {
  return hexBytes(n.toString(16).padStart(64, '0'));
}
function readBig(b: Uint8Array, from: number, to: number): bigint {
  return BigInt('0x' + Buffer.from(b.slice(from, to)).toString('hex'));
}
function refusal(fn: () => unknown): Error {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected refusal');
}
function expectInvalid(bytes: unknown, expect = base().expect): void {
  const err = refusal(() => parseInputProof(bytes, expect)) as Error & { code?: string };
  expect_(err.code).toBe('P13_RECORD_INVALID');
  expect_(err.message).not.toMatch(/0x|[0-9a-f]{16}/i);
}
const expect_ = expect;

describe('parseInputProof: real fixtures', () => {
  it.each(LABELS)('%s parses and attests ok', async (label) => {
    const { p, bytes, expect: ex } = base(label);
    const parsed = parseInputProof(bytes, ex);
    expect(parsed.handles).toEqual([p.amountHandle]);
    expect(parsed.signatures).toHaveLength(1);
    expect(parsed.signatures[0]).toMatch(/^0x[0-9a-f]{130}$/);
    expect(parsed.extraData).toBe('0x00');
    const pins = ct1Pins(deploymentIndexOf(label));
    expect(await verifyInputAttestation(parsed, ctxOf(label), pins)).toBe('ok');
  });
});

describe('parseInputProof: decisive negatives (positive first, then one mutation)', () => {
  it('control: the unmodified proof parses', () => {
    const { bytes, expect: ex } = base();
    expect(() => parseInputProof(bytes, ex)).not.toThrow();
  });

  it('H = 0', () => expectInvalid(mutated((b) => { b[0] = 0; })));
  it('H = 2 with a matching total length', () => {
    const { bytes } = base();
    const out = new Uint8Array(bytes.length + 32);
    out[0] = 2;
    out[1] = 1;
    out.set(bytes.subarray(HANDLE0, SIG0), HANDLE0);
    out.set(bytes.subarray(HANDLE0, SIG0), HANDLE0 + 32); // index byte 0 < 2, same handle
    out.set(bytes.subarray(SIG0), SIG0 + 32);
    expectInvalid(out);
  });
  it('S = 0', () => {
    const { bytes } = base();
    const out = new Uint8Array(bytes.length - 65);
    out.set(bytes.subarray(0, SIG0));
    out[1] = 0;
    out[out.length - 1] = 0;
    expectInvalid(out);
  });
  /** Layout-valid proof with `count` distinct signatures (copies of the real one, first byte varied). */
  function withCount(count: number): Uint8Array {
    const { bytes } = base();
    const out = new Uint8Array(2 + 32 + 65 * count + 1);
    out.set(bytes.subarray(0, SIG0));
    out[1] = count;
    for (let i = 0; i < count; i++) {
      const sig = bytes.slice(SIG0, SIG0 + 65);
      sig[0] = (sig[0] as number) ^ i; // keep them distinct so only the count is at fault
      out.set(sig, SIG0 + 65 * i);
    }
    return out;
  }
  it('S = 32 (the main-side bound) parses; S = 33 with a matching total length is refused', () => {
    expect(parseInputProof(withCount(32), base().expect).signatures).toHaveLength(32);
    expect(withCount(32).length).toBe(35 + 65 * 32); // 2115 bytes, inside the 4096-byte bound
    expectInvalid(withCount(33));
  });
  it('LIMITS.signers equals main MAX_INPUT_PROOF_SIGNERS (settlement runtime code does not import backends)', () => {
    expect(LIMITS.signers).toBe(MAX_INPUT_PROOF_SIGNERS);
    expect(LIMITS.signers).toBe(32);
    expect(35 + 65 * LIMITS.signers + 0).toBeLessThanOrEqual(LIMITS.inputProofBytes);
  });
  it('length + 1 and length - 1', () => {
    const { bytes } = base();
    expectInvalid(new Uint8Array([...bytes, 0]));
    expectInvalid(bytes.subarray(0, bytes.length - 1));
  });
  it('truncated to one byte and to empty', () => {
    expectInvalid(new Uint8Array([1]));
    expectInvalid(new Uint8Array(0));
  });
  it('extraData 0x01', () => expectInvalid(mutated((b) => { b[EXTRA] = 1; })));
  it('trailing byte after extraData', () => {
    const { bytes } = base();
    expectInvalid(new Uint8Array([...bytes, 0]));
  });
  it('oversize 4097', () => expectInvalid(new Uint8Array(4097)));
  it('exactly 4096 bytes of garbage is refused on layout, not length', () => expectInvalid(new Uint8Array(4096)));
  // R2-TQ-3: expect.amountHandle is the MUTATED handle, so the handle-equality check cannot be what refuses these;
  // each one is killed only by its own metadata check (input-proof.ts version, type, chain and index lines).
  it.each([
    ['version byte', 31, 1],
    ['type byte', 30, 4],
    ['index byte >= H', 21, 1],
    ['chain id low byte', 29, 0x6a],
    ['chain id high byte', 22, 0x01],
  ] as const)('handle %s is refused by its own check even when the expected handle is the mutated one', (_name, offset, value) => {
    const { bytes, expect: ex } = base();
    expect(() => parseInputProof(bytes, ex)).not.toThrow();
    bytes[HANDLE0 + offset] = value;
    const amountHandle = `0x${Buffer.from(bytes.slice(HANDLE0, HANDLE0 + 32)).toString('hex')}`;
    const err = refusal(() => parseInputProof(bytes, { chainId: CHAIN, amountHandle })) as Error & { code?: string };
    expect_(err.code).toBe('P13_RECORD_INVALID');
    expect_(err.message).toBe('invalid handle');
  });
  it('handle version and type bytes are also refused under the original expectation', () => {
    expectInvalid(mutated((b) => { b[HANDLE0 + 31] = 1; }));
    expectInvalid(mutated((b) => { b[HANDLE0 + 30] = 4; }));
  });
  it('each handle chain byte', () => {
    for (let i = 22; i < 30; i++) expectInvalid(mutated((b) => { b[HANDLE0 + i] = (b[HANDLE0 + i] as number) ^ 1; }));
  });
  it('handle differs from the expected amount handle', () => {
    const { bytes, expect: ex } = base();
    const other = ct1Payment('second-payer').amountHandle;
    expectInvalid(bytes, { ...ex, amountHandle: other });
    bytes[HANDLE0] = (bytes[HANDLE0] as number) ^ 1;
    expectInvalid(bytes, ex);
  });
  it('wrong expected chain id', () => expectInvalid(base().bytes, { ...base().expect, chainId: 1 }));
  it('v = 26 and v = 29', () => {
    expectInvalid(mutated((b) => { b[SIG0 + 64] = 26; }));
    expectInvalid(mutated((b) => { b[SIG0 + 64] = 29; }));
  });
  it('r = 0 and r = n', () => {
    expectInvalid(mutated((b) => { b.fill(0, SIG0, SIG0 + 32); }));
    expectInvalid(mutated((b) => { b.set(bigToBytes(N), SIG0); }));
  });
  it('the test group order equals the independent noble value (@noble/curves 2.4.0)', () => {
    // secp256k1.Point.Fn.ORDER: node_modules/@noble/curves/secp256k1.js:22 (`n: BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141')`)
    expect(N).toBe(secp256k1.Point.Fn.ORDER);
    expect(N).toBe(0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n);
  });
  it('r boundary vectors around the true n: n-1 passes the r check; n, n+1 and n + 2^128 - 1 (the old wrongly accepted band) are refused', () => {
    const withR = (r: bigint): Uint8Array => mutated((b) => { b.set(bigToBytes(r), SIG0); });
    expect(() => parseInputProof(withR(N - 1n), base().expect)).not.toThrow();
    for (const r of [N, N + 1n, N + 2n ** 128n - 1n, N + 2n ** 128n - 2n]) expectInvalid(withR(r));
  });
  it('s boundary vectors: floor(n/2) passes; floor(n/2)+1 and floor(n/2)+2^127 (the old wrongly accepted band) are refused', () => {
    const withS = (v: bigint): Uint8Array => mutated((b) => { b.set(bigToBytes(v), SIG0 + 32); });
    expect(() => parseInputProof(withS(HALF_N), base().expect)).not.toThrow();
    for (const v of [HALF_N + 1n, HALF_N + 2n ** 127n, N - 1n]) expectInvalid(withS(v));
  });
  it('s = 0', () => expectInvalid(mutated((b) => { b.fill(0, SIG0 + 32, SIG0 + 64); })));
  it('high-s malleated signature (s = n - s, v flipped) is refused by parse', () => {
    const { bytes, expect: ex } = base();
    const parsed = parseInputProof(bytes, ex);
    const s = readBig(bytes, SIG0 + 32, SIG0 + 64);
    const malleated = bytes.slice();
    malleated.set(bigToBytes(N - s), SIG0 + 32);
    malleated[SIG0 + 64] = bytes[SIG0 + 64] === 27 ? 28 : 27;
    expect(N - s).toBeGreaterThan(HALF_N); // a genuine twin: the original is low-s, so the twin is high-s
    expectInvalid(malleated);
    // control: the original passes. verifyInputAttestation applies the same rules to a hand-built parsed value (below).
    expect(parseInputProof(bytes, ex).signatures).toEqual(parsed.signatures);
  });
  it('duplicated signature (S = 2, same signature twice)', () => {
    const { bytes } = base();
    const out = new Uint8Array(bytes.length + 65);
    out.set(bytes.subarray(0, EXTRA));
    out.set(bytes.subarray(SIG0, EXTRA), EXTRA);
    out[1] = 2;
    out[out.length - 1] = 0;
    expectInvalid(out);
  });
  it('non-Uint8Array inputs', () => {
    const { bytes } = base();
    expectInvalid('0x' + Buffer.from(bytes).toString('hex'));
    expectInvalid(Array.from(bytes));
    expectInvalid(bytes.buffer.slice(0));
    expectInvalid(null);
    expectInvalid(undefined);
    expectInvalid({ length: bytes.length });
  });
  it('malformed expect is refused', () => {
    const { bytes } = base();
    expectInvalid(bytes, { chainId: CHAIN, amountHandle: base().p.amountHandle.toUpperCase().replace('0X', '0x') });
    expectInvalid(bytes, { chainId: 1.5, amountHandle: base().p.amountHandle });
    expectInvalid(bytes, { chainId: CHAIN } as never);
    expectInvalid(bytes, null as never);
  });
  it('accepts a Uint8Array subclass view (Buffer) and a sub-view with an offset', () => {
    const { bytes, expect: ex } = base();
    expect(() => parseInputProof(Buffer.from(bytes), ex)).not.toThrow();
    const wide = new Uint8Array(bytes.length + 8);
    wide.set(bytes, 4);
    expect(() => parseInputProof(wide.subarray(4, 4 + bytes.length), ex)).not.toThrow();
  });
});

describe('parseInputProof: TOCTOU', () => {
  it('mutating the caller buffer after parse leaves the result unchanged', () => {
    const { bytes, expect: ex } = base();
    const parsed = parseInputProof(bytes, ex);
    const snapshot = JSON.stringify(parsed);
    bytes.fill(0xff);
    expect(JSON.stringify(parsed)).toBe(snapshot);
  });
  it('returned structures are frozen', () => {
    const { bytes, expect: ex } = base();
    const parsed = parseInputProof(bytes, ex);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.handles)).toBe(true);
    expect(Object.isFrozen(parsed.signatures)).toBe(true);
  });
  it('a buffer mutated before parse is judged on its contents', () => {
    const { bytes, expect: ex } = base();
    bytes[HANDLE0 + 31] = 7;
    expectInvalid(bytes, ex);
    const ok = base().bytes;
    ok[SIG0] = (ok[SIG0] as number) ^ 1; // a different (still well-formed) signature parses and is judged by content
    const parsed = parseInputProof(ok, ex);
    expect(parsed.signatures[0]).toBe('0x' + Buffer.from(ok.subarray(SIG0, SIG0 + 65)).toString('hex'));
  });
  it('a hostile subclass cannot vary length or index reads', () => {
    const { bytes, expect: ex } = base();
    class Hostile extends Uint8Array {
      public override get length(): number {
        return 0;
      }
    }
    const h = new Hostile(bytes);
    expect(() => parseInputProof(h, ex)).not.toThrow();
  });
});

describe('verifyInputAttestation', () => {
  const label = 'seller-pays-1e6';
  function parsedBase(): ParsedInputProof {
    const { bytes, expect: ex } = base(label);
    return parseInputProof(bytes, ex);
  }
  const other = '0x00000000000000000000000000000000000000aa';
  const ctx = () => ctxOf(label);

  it('control: ok', async () => {
    expect(await verifyInputAttestation(parsedBase(), ctx(), ct1Pins(0))).toBe('ok');
  });
  it('a hand-built parsed value with the high-s twin, a 0/1 v or r = n fails, though the twin recovers the pinned signer', async () => {
    const p = parsedBase();
    const sig = p.signatures[0] as string;
    const v = Number.parseInt(sig.slice(130), 16);
    const s = BigInt(`0x${sig.slice(66, 130)}`);
    const twin = `0x${sig.slice(2, 66)}${(N - s).toString(16).padStart(64, '0')}${(v === 27 ? 28 : 27).toString(16)}`;
    const vLow = `0x${sig.slice(2, 130)}${(v - 27).toString(16).padStart(2, '0')}`;
    const rN = `0x${N.toString(16)}${sig.slice(66)}`;
    const withFirst = (x: string): ParsedInputProof => ({ ...p, signatures: [x, ...p.signatures.slice(1)] });
    for (const bad of [twin, vLow, rN]) expect(await verifyInputAttestation(withFirst(bad), ctx(), ct1Pins(0))).toBe('failed');
    // control: the original signatures attest
    expect(await verifyInputAttestation(withFirst(sig), ctx(), ct1Pins(0))).toBe('ok');
  });
  it('wrong payer', async () => {
    expect(await verifyInputAttestation(parsedBase(), { ...ctx(), payer: other }, ct1Pins(0))).toBe('failed');
  });
  it('wrong router', async () => {
    expect(await verifyInputAttestation(parsedBase(), { ...ctx(), router: other }, ct1Pins(0))).toBe('failed');
  });
  it('wrong chainId', async () => {
    expect(await verifyInputAttestation(parsedBase(), { ...ctx(), chainId: 1 }, ct1Pins(0))).toBe('failed');
  });
  it('wrong pinned domain chainId', async () => {
    const pins = ct1Pins(0);
    const iv = pins.inputVerification as NonNullable<SettlementPinsV1['inputVerification']>;
    const bad = { ...pins, inputVerification: { ...iv, domain: { ...iv.domain, chainId: iv.domain.chainId + 1 } } };
    expect(await verifyInputAttestation(parsedBase(), ctx(), bad)).toBe('failed');
  });
  it('wrong pinned verifyingContract', async () => {
    const pins = ct1Pins(0);
    const iv = pins.inputVerification as NonNullable<SettlementPinsV1['inputVerification']>;
    const bad = { ...pins, inputVerification: { ...iv, domain: { ...iv.domain, verifyingContract: other } } };
    expect(await verifyInputAttestation(parsedBase(), ctx(), bad)).toBe('failed');
  });
  it('signer not pinned', async () => {
    const pins = ct1Pins(0);
    const iv = pins.inputVerification as NonNullable<SettlementPinsV1['inputVerification']>;
    const bad = { ...pins, inputVerification: { ...iv, signers: [other] } };
    expect(await verifyInputAttestation(parsedBase(), ctx(), bad)).toBe('failed');
  });
  it('different handle (valid-looking) is not attested', async () => {
    const p = parsedBase();
    const tampered = { ...p, handles: [ct1Payment('second-payer').amountHandle] };
    expect(await verifyInputAttestation(tampered, ctx(), ct1Pins(0))).toBe('failed');
  });
  it('threshold 2 with one signature is failed', async () => {
    const pins = ct1Pins(0);
    const iv = pins.inputVerification as NonNullable<SettlementPinsV1['inputVerification']>;
    const two = { ...pins, inputVerification: { ...iv, signers: [...iv.signers, other], threshold: 2 } };
    expect(await verifyInputAttestation(parsedBase(), ctx(), two)).toBe('failed');
    // control: threshold 1 over the same two signers passes
    const one = { ...two, inputVerification: { ...two.inputVerification, threshold: 1 } };
    expect(await verifyInputAttestation(parsedBase(), ctx(), one)).toBe('ok');
  });
  it('two real signers reach threshold 2; one unpinned of the two fails; duplicate recovered signer fails', async () => {
    const p = parsedBase();
    const pins = ct1Pins(0);
    const iv = pins.inputVerification as NonNullable<SettlementPinsV1['inputVerification']>;
    const key = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
    const digest = hashTypedData({
      domain: { name: 'InputVerification', version: '1', chainId: iv.domain.chainId, verifyingContract: iv.domain.verifyingContract as `0x${string}` },
      types: { CiphertextVerification: [
        { name: 'ctHandles', type: 'bytes32[]' }, { name: 'userAddress', type: 'address' },
        { name: 'contractAddress', type: 'address' }, { name: 'contractChainId', type: 'uint256' },
        { name: 'extraData', type: 'bytes' },
      ] },
      primaryType: 'CiphertextVerification',
      message: {
        ctHandles: p.handles as `0x${string}`[], userAddress: ctx().payer as `0x${string}`,
        contractAddress: ctx().router as `0x${string}`, contractChainId: BigInt(CHAIN), extraData: '0x00',
      },
    });
    const sig2 = await key.sign({ hash: digest });
    const two: ParsedInputProof = { ...p, signatures: [...p.signatures, sig2] };
    const pins2 = { ...pins, inputVerification: { ...iv, signers: [...iv.signers, key.address.toLowerCase()], threshold: 2 } };
    expect(await verifyInputAttestation(two, ctx(), pins2)).toBe('ok');
    // decisive: same proof, second signer not pinned -> failed
    const pinsNo = { ...pins2, inputVerification: { ...pins2.inputVerification, signers: [...iv.signers, other] } };
    expect(await verifyInputAttestation(two, ctx(), pinsNo)).toBe('failed');
    // decisive: the same signature twice recovers one signer twice -> failed (recovered signers must be distinct)
    const dupParsed: ParsedInputProof = { ...p, signatures: [p.signatures[0] as string, p.signatures[0] as string] };
    expect(await verifyInputAttestation(dupParsed, ctx(), pins2)).toBe('failed');
  });
  it('duplicate recovered signer at threshold 1 is failed (recovered signers must be distinct) [R2-TQ-4]', async () => {
    const p = parsedBase();
    const pins = ct1Pins(0); // one pinned signer, threshold 1: the distinct count alone would still reach it
    expect(await verifyInputAttestation(p, ctx(), pins)).toBe('ok');
    const dup: ParsedInputProof = { ...p, signatures: [p.signatures[0] as string, p.signatures[0] as string] };
    expect(await verifyInputAttestation(dup, ctx(), pins)).toBe('failed');
  });
  it('two different signatures by the same pinned key pass parsing but fail attestation at threshold 1 [R2-TQ-4]', async () => {
    const { p: payment, bytes: orig, expect: ex } = base();
    const pins = ct1Pins(0);
    const iv = pins.inputVerification as NonNullable<SettlementPinsV1['inputVerification']>;
    const pk = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
    const key = privateKeyToAccount(pk);
    const digest = hashTypedData({
      domain: { name: 'InputVerification', version: '1', chainId: iv.domain.chainId, verifyingContract: iv.domain.verifyingContract as `0x${string}` },
      types: { CiphertextVerification: [
        { name: 'ctHandles', type: 'bytes32[]' }, { name: 'userAddress', type: 'address' },
        { name: 'contractAddress', type: 'address' }, { name: 'contractChainId', type: 'uint256' },
        { name: 'extraData', type: 'bytes' },
      ] },
      primaryType: 'CiphertextVerification',
      message: {
        ctHandles: [payment.amountHandle as `0x${string}`], userAddress: ctx().payer as `0x${string}`,
        contractAddress: ctx().router as `0x${string}`, contractChainId: BigInt(CHAIN), extraData: '0x00',
      },
    });
    // Two valid signatures over the same digest differ in their ECDSA nonce; both low-s, both recover to `key`.
    // (viem keeps the extra entropy in module state; this file only needs it fixed, so it stays at the last value.)
    setSignEntropy('0x01');
    const s1 = await sign({ hash: digest, privateKey: pk, to: 'hex' });
    setSignEntropy('0x02');
    const s2 = await sign({ hash: digest, privateKey: pk, to: 'hex' });
    expect(s1).not.toBe(s2);
    const proof = new Uint8Array(2 + 32 + 65 * 2 + 1);
    proof[0] = 1;
    proof[1] = 2;
    proof.set(orig.slice(HANDLE0, HANDLE0 + 32), HANDLE0);
    proof.set(hexBytes(s1), SIG0);
    proof.set(hexBytes(s2), SIG0 + 65);
    const parsed = parseInputProof(proof, ex);
    const mine = { ...pins, inputVerification: { ...iv, signers: [key.address.toLowerCase()], threshold: 1 } };
    expect(await verifyInputAttestation({ ...parsed, signatures: [parsed.signatures[0] as string] }, ctx(), mine)).toBe('ok');
    expect(await verifyInputAttestation({ ...parsed, signatures: [parsed.signatures[1] as string] }, ctx(), mine)).toBe('ok');
    expect(await verifyInputAttestation(parsed, ctx(), mine)).toBe('failed');
  });
  it('hostile signatures never throw', async () => {
    const p = parsedBase();
    const zeros = '0x' + '00'.repeat(65);
    const badV = '0x' + 'ab'.repeat(64) + '05';
    expect(await verifyInputAttestation({ ...p, signatures: [zeros] }, ctx(), ct1Pins(0))).toBe('failed');
    expect(await verifyInputAttestation({ ...p, signatures: [badV] }, ctx(), ct1Pins(0))).toBe('failed');
    expect(await verifyInputAttestation({ ...p, signatures: [] }, ctx(), ct1Pins(0))).toBe('failed');
  });
  it('inputVerification null -> unpinned', async () => {
    expect(await verifyInputAttestation(parsedBase(), ctx(), ct1Pins(0, { inputVerification: false }))).toBe('unpinned');
  });
  it('minPinBlock above the pin source -> pin-stale; at or below passes', async () => {
    expect(await verifyInputAttestation(parsedBase(), ctx(), ct1Pins(0), { minPinBlock: 1 })).toBe('pin-stale');
    expect(await verifyInputAttestation(parsedBase(), ctx(), ct1Pins(0), { minPinBlock: 0 })).toBe('ok');
    expect(await verifyInputAttestation(parsedBase(), ctx(), ct1Pins(0), {})).toBe('ok');
    expect(await verifyInputAttestation(parsedBase(), ctx(), ct1Pins(0, { inputVerification: false }), { minPinBlock: 5 })).toBe('unpinned');
  });
  it('malformed arguments throw P13_RECORD_INVALID with fixed messages', async () => {
    const pins = ct1Pins(0);
    const iv = pins.inputVerification as NonNullable<SettlementPinsV1['inputVerification']>;
    const cases: Array<() => Promise<unknown>> = [
      () => verifyInputAttestation(parsedBase(), { ...ctx(), payer: ctx().payer.toUpperCase() }, pins),
      () => verifyInputAttestation(parsedBase(), { ...ctx(), chainId: 0 }, pins),
      () => verifyInputAttestation(parsedBase(), ctx(), pins, { minPinBlock: -1 }),
      () => verifyInputAttestation({ ...parsedBase(), extraData: '0x01' }, ctx(), pins),
      () => verifyInputAttestation({ ...parsedBase(), handles: [] }, ctx(), pins),
      () => verifyInputAttestation({ ...parsedBase(), signatures: ['0x12'] }, ctx(), pins),
      () => verifyInputAttestation(parsedBase(), ctx(), { ...pins, inputVerification: { ...iv, threshold: 0 } }),
      () => verifyInputAttestation(parsedBase(), ctx(), { ...pins, inputVerification: { ...iv, threshold: 2 } }),
      () => verifyInputAttestation(parsedBase(), ctx(), { ...pins, inputVerification: { ...iv, signers: [iv.signers[0] as string, iv.signers[0] as string], threshold: 1 } }),
      () => verifyInputAttestation(parsedBase(), ctx(), { ...pins, inputVerification: { ...iv, domain: { ...iv.domain, version: '2' as '1' } } }),
      () => verifyInputAttestation(parsedBase(), ctx(), { ...pins, inputVerification: { ...iv, signers: ['0xZZ'] } }),
      () => verifyInputAttestation(parsedBase(), ctx(), null as never),
      () => verifyInputAttestation(parsedBase(), ctx(), { ...pins, inputVerification: { ...iv, source: { ...iv.source, blockNumber: -1 } } }),
      () => verifyInputAttestation(parsedBase(), ctx(), { ...pins, inputVerification: { ...iv, extra: 1 } as never }),
    ];
    for (const run of cases) {
      const err = (await run().then(
        () => { throw new Error('expected refusal'); },
        (e: unknown) => e,
      )) as Error & { code?: string };
      expect(err.code).toBe('P13_RECORD_INVALID');
      expect(err.message).not.toMatch(/0x|[0-9a-f]{16}/i);
    }
  });
  it('pins accessor properties are refused, not invoked', async () => {
    const pins = ct1Pins(0);
    let reads = 0;
    const hostile = Object.defineProperty({ ...pins }, 'inputVerification', {
      enumerable: true,
      get() { reads += 1; return pins.inputVerification; },
    });
    await expect(verifyInputAttestation(parsedBase(), ctx(), hostile)).rejects.toMatchObject({ code: 'P13_RECORD_INVALID' });
    expect(reads).toBe(0);
  });
  it('parsed proof mutation after the call starts cannot change the verdict', async () => {
    const p = parsedBase();
    const mutableCopy = { handles: [...p.handles], signatures: [...p.signatures], extraData: p.extraData };
    const run = verifyInputAttestation(mutableCopy, ctx(), ct1Pins(0));
    mutableCopy.handles[0] = '0x' + '11'.repeat(32);
    mutableCopy.signatures.length = 0;
    expect(await run).toBe('ok');
  });
});

describe('canonicalSignature gate boundaries [FE-5]', () => {
  const hex64 = (x: bigint): string => x.toString(16).padStart(64, '0');
  const sig = (r: bigint, s: bigint, v: number): string => `0x${hex64(r)}${hex64(s)}${v.toString(16).padStart(2, '0')}`;
  it('v is accepted only at 27 and 28', () => {
    for (const [v, want] of [[26, false], [27, true], [28, true], [29, false], [0, false], [1, false], [255, false]] as const) {
      expect(canonicalSignatureForTest(sig(1n, 1n, v)), `v=${String(v)}`).toBe(want);
    }
  });
  it('r is accepted only in 1..n-1', () => {
    for (const [r, want] of [[0n, false], [1n, true], [N - 1n, true], [N, false], [N + 1n, false]] as const) {
      expect(canonicalSignatureForTest(sig(r, 1n, 27)), `r=${r.toString(16).slice(-4)}`).toBe(want);
    }
  });
  it('s is accepted only in 1..floor(n/2)', () => {
    for (const [s, want] of [[0n, false], [1n, true], [HALF_N, true], [HALF_N + 1n, false], [N - 1n, false]] as const) {
      expect(canonicalSignatureForTest(sig(1n, s, 27)), `s=${s.toString(16).slice(-4)}`).toBe(want);
    }
  });
});

describe('verifyInputAttestation opts are decoded strictly [FE-6]', () => {
  const parsed = (): ParsedInputProof => {
    const { bytes, expect: ex } = base('seller-pays-1e6');
    return parseInputProof(bytes, ex);
  };
  const run = (opts: unknown): Promise<unknown> => verifyInputAttestation(parsed(), ctxOf('seller-pays-1e6'), ct1Pins(0), opts as never);
  const refused = async (opts: unknown): Promise<void> => {
    await expect(run(opts)).rejects.toMatchObject({ code: 'P13_RECORD_INVALID' });
  };
  it('control: strict opts still work', async () => {
    expect(await run(undefined)).toBe('ok');
    expect(await run({})).toBe('ok');
    expect(await run({ minPinBlock: 0 })).toBe('ok');
    expect(await run({ minPinBlock: undefined })).toBe('ok');
    expect(await run({ minPinBlock: 1 })).toBe('pin-stale');
  });
  it('extra or misspelt keys are refused', async () => {
    await refused({ minPinBlock: 0, zzz: 1 });
    await refused({ minPinBLock: 5 });
    await refused({ zzz: 1 });
  });
  it('arrays, non-objects and non-plain objects are refused', async () => {
    await refused([]);
    await refused([1]);
    await refused(null);
    await refused(5);
    await refused('minPinBlock');
  });
  it('an inherited minPinBlock is not read', async () => {
    await refused(Object.create({ minPinBlock: 1 }) as unknown);
  });
  it('an accessor minPinBlock, a symbol key and a bad value are refused', async () => {
    await refused(Object.defineProperty({}, 'minPinBlock', { get: () => 0, enumerable: true }));
    await refused({ [Symbol('x')]: 1 });
    await refused({ minPinBlock: -1 });
    await refused({ minPinBlock: 1.5 });
    await refused({ minPinBlock: '1' });
    await refused({ minPinBlock: null });
  });
  it('an exception thrown by a Proxy trap propagates unchanged (caller-owned object, as in evidence decoding)', async () => {
    const boom = new RangeError('trap boom');
    const proxy = new Proxy({}, { ownKeys: () => { throw boom; } });
    await expect(run(proxy)).rejects.toBe(boom);
  });
});
