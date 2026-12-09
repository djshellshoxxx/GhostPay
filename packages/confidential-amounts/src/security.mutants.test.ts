/**
 * P13-22 killer tests: targeted checks written for mutants of `scripts/mutate-security.mjs` that survived the mapped
 * suites and the qualification properties. Each test names the mutant ids it kills and states the documented rule it
 * pins. They run in the normal suite too, so a later edit that reintroduces the mutated behavior fails here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as zamaChains from '@zama-fhe/sdk/chains';
import { bytesToHex, type Hex } from 'viem';
import { CtError } from './errors.js';
import { CT1_MANIFEST, type CtManifest } from './manifest.js';
import { encodeFinalizeUnwrap, encodePayConfidential } from './calldata.js';
import { payParams, TOKEN } from './fixtures.testutil.js';
import { assertDecryptionProof, assertInputEvidence, assertSdkHandle, type VerifiedFheKey } from './backends/zama-artifacts.js';
import { evidence, setByte } from './backends/zama.testutil.js';
import { createZamaSdkPort, type ZamaSdkModules } from './backends/zama-sdk.js';

const SEPOLIA = 11155111;

/** A handle laid out as the CT-1 handle: index byte 21, chain id in bytes 22..29, type 5 at byte 30, version 0 at 31. */
function handle(o: { chain: bigint; index?: number; byte22?: number }): Hex {
  const b = new Uint8Array(32).fill(0x11);
  b[21] = o.index ?? 0;
  for (let i = 0; i < 8; i++) b[22 + i] = Number((o.chain >> BigInt(8 * (7 - i))) & 0xffn);
  if (o.byte22 !== undefined) b[22] = o.byte22;
  b[30] = 5;
  b[31] = 0;
  return bytesToHex(b);
}

/** One 65-byte signature `r || s || v` with small valid (low-s) values. */
function sig(r: number, s: number, v = 27): Uint8Array {
  const b = new Uint8Array(65);
  b[31] = r;
  b[63] = s;
  b[64] = v;
  return b;
}

/** KMS decryption proof: `u8 numSigners || signatures || extraData` (v0: empty extraData). */
function decryptionProof(sigs: Uint8Array[], extra: Uint8Array = new Uint8Array(0)): Hex {
  const b = new Uint8Array(1 + 65 * sigs.length + extra.length);
  b[0] = sigs.length;
  sigs.forEach((s, j) => b.set(s, 1 + 65 * j));
  b.set(extra, 1 + 65 * sigs.length);
  return bytesToHex(b);
}

function code(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (e) {
    if (e instanceof CtError) return e.code;
    throw e;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('assertSdkHandle: exact length and full 8-byte chain id', () => {
  it('refuses a handle longer than 32 bytes even when its first 32 bytes are valid (A02)', () => {
    const good = handle({ chain: BigInt(SEPOLIA) });
    expect(code(() => assertSdkHandle(good, { chainId: SEPOLIA, kind: 'input' }))).toBe('ok');
    for (const extra of ['00', 'ff', '0000']) {
      expect(code(() => assertSdkHandle(`${good}${extra}`, { chainId: SEPOLIA, kind: 'input' }))).toBe('RESPONSE_INVALID');
      expect(code(() => assertSdkHandle(`${good}${extra}`, { chainId: SEPOLIA, kind: 'any', code: 'INVALID_INPUT' }))).toBe('INVALID_INPUT');
    }
  });

  it('reads the chain id from all eight bytes 22..29: a non-zero top byte binds another chain (A03)', () => {
    for (const chainId of [31337, SEPOLIA]) {
      const foreign = handle({ chain: BigInt(chainId), byte22: 0x01 });
      expect(code(() => assertSdkHandle(foreign, { chainId, kind: 'input' }))).toBe('RESPONSE_INVALID');
      expect(code(() => assertSdkHandle(foreign, { chainId, kind: 'any' }))).toBe('RESPONSE_INVALID');
    }
    // With the top byte zero the same layout is accepted.
    for (const chainId of [31337, SEPOLIA]) {
      expect(code(() => assertSdkHandle(handle({ chain: BigInt(chainId) }), { chainId, kind: 'input' }))).toBe('ok');
    }
  });
});

describe('SDK response bytes: size cap checked before decoding, empty refused as malformed', () => {
  // The decoder is the only `parseInt` caller on this path, so a count of zero proves no byte was decoded.
  const maxDecryption = 1 + 65 * 32 + 33;

  it('refuses an oversized decryption proof before decoding any byte (A26, A27)', () => {
    const spy = vi.spyOn(globalThis, 'parseInt');
    for (const bytes of [maxDecryption + 1, maxDecryption + 2, 4 * maxDecryption]) {
      spy.mockClear();
      expect(code(() => assertDecryptionProof(`0x${'01'.repeat(bytes)}`))).toBe('RESPONSE_INVALID');
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('decodes a proof at the cap (the cap itself is not refused early)', () => {
    const spy = vi.spyOn(globalThis, 'parseInt');
    // At the cap the bytes are decoded and then refused by the structure rules (signer count 1, wrong length).
    expect(code(() => assertDecryptionProof(`0x${'01'.repeat(maxDecryption)}`))).toBe('RESPONSE_INVALID');
    expect(spy).toHaveBeenCalled();
  });

  it('refuses `0x` as a malformed proof, not as a structure error (A28)', () => {
    expect(() => assertDecryptionProof('0x')).toThrow(/malformed decryption proof/);
    expect(() => assertDecryptionProof('0x')).not.toThrow(/signer count/);
  });
});

describe('signature distinctness compares whole signatures', () => {
  it('accepts two signatures that share r but differ in s or v (A44)', () => {
    expect(code(() => assertDecryptionProof(decryptionProof([sig(7, 1), sig(7, 2)])))).toBe('ok');
    expect(code(() => assertDecryptionProof(decryptionProof([sig(7, 1, 27), sig(7, 1, 28)])))).toBe('ok');
    // A byte-identical repeat is still refused.
    expect(code(() => assertDecryptionProof(decryptionProof([sig(7, 1), sig(7, 1)])))).toBe('RESPONSE_INVALID');
  });
});

describe('decryption proof byte cap admits the largest valid proof', () => {
  it('accepts 32 signers with v1 extraData (0x01 || non-zero context id) and with v0 (A64)', () => {
    const sigs = Array.from({ length: 32 }, (_, j) => sig(j + 1, j + 1, 27 + (j % 2)));
    const v1 = new Uint8Array(33);
    v1[0] = 0x01;
    v1[32] = 0x07;
    const largest = decryptionProof(sigs, v1);
    expect((largest.length - 2) / 2).toBe(1 + 65 * 32 + 33);
    expect(code(() => assertDecryptionProof(largest))).toBe('ok');
    expect(code(() => assertDecryptionProof(decryptionProof(sigs)))).toBe('ok');
    // One more signer does not fit the signer cap, whatever the extraData.
    expect(code(() => assertDecryptionProof(decryptionProof([...sigs, sig(99, 99)])))).toBe('RESPONSE_INVALID');
  });
});

describe('SDK port: malformed caller configuration is INVALID_INPUT before the SDK loads', () => {
  async function codeAsync(p: Promise<unknown>): Promise<string> {
    try {
      await p;
      return 'ok';
    } catch (e) {
      if (e instanceof CtError) return e.code;
      throw e;
    }
  }
  /** A loader that records the call and never yields modules: the checks under test run before it. */
  function loader(): { load: () => Promise<ZamaSdkModules>; calls: () => number } {
    let n = 0;
    return {
      load: () => {
        n++;
        return Promise.reject(new Error('the SDK must not load'));
      },
      calls: () => n,
    };
  }

  it('refuses a manifest entry without a gateway block as INVALID_INPUT, not as an unavailable backend (SN34)', async () => {
    for (const gateway of [undefined, null]) {
      const entry = CT1_MANIFEST.chains['31337']!;
      const manifest = { ...CT1_MANIFEST, chains: { ...CT1_MANIFEST.chains, '31337': { ...entry, gateway } } } as unknown as CtManifest;
      const l = loader();
      const port = createZamaSdkPort({ rpcUrls: { 31337: 'http://rpc.invalid' }, runtime: 'node', manifest, load: l.load });
      expect(await codeAsync(port.open({ chainId: 31337 }))).toBe('INVALID_INPUT');
      expect(l.calls()).toBe(0);
    }
  });

  it('refuses verified key bytes that are not a Uint8Array (SN32)', async () => {
    const entry = CT1_MANIFEST.chains['11155111']!;
    const bad: unknown[] = [[1, 2, 3], '0x0102', new ArrayBuffer(4), { length: 2, 0: 1, 1: 2 }];
    for (const bytes of bad) {
      for (const which of ['pk', 'crs'] as const) {
        const key = {
          publicKeyBytes: { id: 'pk', bytes: which === 'pk' ? bytes : new Uint8Array([1]) },
          crsBytes: { id: 'crs', capacity: 2048, bytes: which === 'crs' ? bytes : new Uint8Array([2]) },
          metadata: { chainId: 11155111, relayerUrl: entry.relayerUrl },
        } as unknown as VerifiedFheKey;
        const l = loader();
        const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', relayer: { fheEncryptionKey: key }, load: l.load });
        expect(await codeAsync(port.open({ chainId: 11155111, purpose: 'encrypt' }))).toBe('INVALID_INPUT');
        expect(l.calls()).toBe(0);
      }
    }
  });
});

describe('calldata encoders check every field themselves, with a valid proof alongside', () => {
  const GOOD: Hex = `0x${'ab'.repeat(32)}`;
  const BAD_HANDLES = ['0x12', `0x${'00'.repeat(32)}`, `0x${'ab'.repeat(33)}`, `0x${'zz'.repeat(32)}`] as Hex[];

  it('encodePayConfidential refuses a malformed or zero handle as INVALID_INPUT (C12)', () => {
    expect(code(() => encodePayConfidential(payParams(), { handle: GOOD, inputProof: '0x1234' }))).toBe('ok');
    for (const handle of BAD_HANDLES) expect(code(() => encodePayConfidential(payParams(), { handle, inputProof: '0x1234' }))).toBe('INVALID_INPUT');
  });

  it('encodeFinalizeUnwrap refuses a malformed or zero requestId as INVALID_INPUT (C13)', () => {
    const ok = { token: TOKEN, requestId: GOOD, cleartext: 5n, decryptionProof: '0x1234' as Hex };
    expect(code(() => encodeFinalizeUnwrap(ok))).toBe('ok');
    for (const requestId of BAD_HANDLES) expect(code(() => encodeFinalizeUnwrap({ ...ok, requestId }))).toBe('INVALID_INPUT');
  });

  it('encodeFinalizeUnwrap refuses a cleartext outside euint64 as INVALID_INPUT, and accepts both ends (C14)', () => {
    const ok = { token: TOKEN, requestId: GOOD, cleartext: 5n, decryptionProof: '0x1234' as Hex };
    for (const cleartext of [-1n, 1n << 64n, 1n << 70n]) expect(code(() => encodeFinalizeUnwrap({ ...ok, cleartext }))).toBe('INVALID_INPUT');
    expect(code(() => encodeFinalizeUnwrap({ ...ok, cleartext: 5 as unknown as bigint }))).toBe('INVALID_INPUT');
    for (const cleartext of [0n, (1n << 64n) - 1n]) expect(code(() => encodeFinalizeUnwrap({ ...ok, cleartext }))).toBe('ok');
  });
});

describe('evidence refusals name the first rule that fails (the fixed messages are part of the contract)', () => {
  // Messages are fixed strings that never echo evidence bytes; they tell a reviewer which rule refused. A change that
  // lets a later rule refuse instead is a behaviour change even when the code stays RESPONSE_INVALID.

  it('a computed handle returned as encrypt evidence is refused as computed, not as a later index mismatch (A49)', () => {
    const ev = evidence(SEPOLIA);
    const computed = { ...ev, handle: setByte(ev.handle, 21, 0xff) };
    expect(() => assertInputEvidence(computed, SEPOLIA)).toThrow(/SDK input handle is a computed handle/);
    expect(code(() => assertInputEvidence(ev, SEPOLIA))).toBe('ok');
  });

  it('an input proof one byte over the reviewed maximum is refused by the size cap, before the length rule (A53)', () => {
    const ev = evidence(SEPOLIA);
    const b = new Uint8Array(2 + 32 + 65 * 32 + 2);
    b[0] = 1;
    b[1] = 32;
    b.set(new Uint8Array(Buffer.from(ev.handle.slice(2), 'hex')), 2);
    expect(() => assertInputEvidence({ handle: ev.handle, inputProof: bytesToHex(b) }, SEPOLIA)).toThrow(/SDK returned a malformed input proof/);
    // At the cap the same layout reaches the structure rules.
    expect(() => assertInputEvidence({ handle: ev.handle, inputProof: bytesToHex(b.subarray(0, b.length - 1)) }, SEPOLIA)).toThrow(/signature/);
  });

  it('a decryption proof shorter than its signer count announces is refused as truncated (A67)', () => {
    const two = decryptionProof([sig(1, 1), sig(2, 2)]);
    for (const cut of [1, 2, 64]) {
      expect(() => assertDecryptionProof(two.slice(0, two.length - 2 * cut) as Hex)).toThrow(/decryption proof is truncated/);
    }
    expect(code(() => assertDecryptionProof(two))).toBe('ok');
  });
});

// ------------------------------------------------------------------------------------------------ zama-sdk.ts
/** Code and fixed message of a refusal ('ok' when none). */
async function codeOfAsync(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof CtError) return { code: e.code, message: e.message };
    throw e;
  }
  return { code: 'ok', message: '' };
}

const SDK_HANDLE: Hex = `0x${'ab'.repeat(32)}`;

class FakeMemoryStorage {}

interface Spies {
  readonly createConfig: ReturnType<typeof vi.fn>;
}

function fakeModules(over: { chains?: unknown; encryptedValues?: unknown[]; decrypted?: unknown } = {}): { modules: ZamaSdkModules; spies: Spies } {
  const spies: Spies = { createConfig: vi.fn((c: unknown) => c) };
  const zama = {
    encrypt: () => Promise.resolve({ encryptedValues: over.encryptedValues ?? [SDK_HANDLE], inputProof: '0x00' }),
    decryption: {
      decryptValues: () => Promise.resolve({ [SDK_HANDLE]: over.decrypted ?? 5n }),
      decryptPublicValues: () => Promise.resolve({ clearValues: { [SDK_HANDLE]: 6n }, decryptionProof: '0x01' }),
    },
    terminate: () => undefined,
  };
  const modules = {
    sdk: { MemoryStorage: FakeMemoryStorage, ZamaSDK: class { public constructor() { return zama; } }, cleartext: () => ({}) },
    adapter: { createConfig: spies.createConfig },
    chains: over.chains ?? zamaChains,
    relayer: { make: () => ({ type: 'fake' }) },
    viem: { defineChain: (c: unknown) => c, http: () => ({}), createPublicClient: () => ({}), createWalletClient: () => ({}) },
    accounts: { privateKeyToAccount: (k: string) => ({ key: k }), generatePrivateKey: () => '0xgenerated' },
  } as unknown as ZamaSdkModules;
  return { modules, spies };
}

describe('SDK port: session configuration and response shapes', () => {
  const ENC = { contractAddress: `0x${'11'.repeat(20)}` as const, userAddress: `0x${'22'.repeat(20)}` as const, value: 5n };

  it('S30: a session needs an rpc url for its chain', async () => {
    const { modules } = fakeModules();
    const port = createZamaSdkPort({ rpcUrls: {}, runtime: 'node', load: () => Promise.resolve(modules) });
    expect(await codeOfAsync(port.open({ chainId: SEPOLIA }))).toEqual({ code: 'INVALID_INPUT', message: 'rpcUrl for this chain is required' });
    const empty = createZamaSdkPort({ rpcUrls: { [SEPOLIA]: '' }, runtime: 'node', load: () => Promise.resolve(modules) });
    expect((await codeOfAsync(empty.open({ chainId: SEPOLIA }))).code).toBe('INVALID_INPUT');
  });

  it('S29: the cleartext runtime is local-only (it would put plaintext in proofs on a public chain)', async () => {
    const { modules } = fakeModules();
    const port = createZamaSdkPort({ rpcUrls: { [SEPOLIA]: 'http://rpc.invalid', 31337: 'http://rpc.invalid' }, runtime: 'cleartext', load: () => Promise.resolve(modules) });
    expect(await codeOfAsync(port.open({ chainId: SEPOLIA }))).toEqual({ code: 'INVALID_INPUT', message: 'cleartext runtime is local-only' });
  });

  it('S42 S43: the SDK is configured without telemetry and with in-memory storage only (no persisted permits)', async () => {
    const { modules, spies } = fakeModules();
    const port = createZamaSdkPort({ rpcUrls: { 31337: 'http://rpc.invalid' }, runtime: 'cleartext', load: () => Promise.resolve(modules) });
    await port.open({ chainId: 31337 });
    const cfg = spies.createConfig.mock.calls[0]?.[0] as { telemetry: unknown; storage: unknown };
    expect(cfg.telemetry).toBe(false);
    expect(cfg.storage).toBeInstanceOf(FakeMemoryStorage);
  });

  it('S45: a non-bigint user-decryption value is DECRYPT_FAILED at the port', async () => {
    const { modules } = fakeModules({ decrypted: 5 });
    const port = createZamaSdkPort({ rpcUrls: { 31337: 'http://rpc.invalid' }, runtime: 'cleartext', load: () => Promise.resolve(modules) });
    const s = await port.open({ chainId: 31337 });
    expect(await codeOfAsync(s.decryptValue({ handle: SDK_HANDLE, contractAddress: ENC.contractAddress }))).toEqual({ code: 'DECRYPT_FAILED', message: 'unexpected decrypted value type' });
  });

  it('S46: an encryption that returns no handle is refused at the port', async () => {
    const { modules } = fakeModules({ encryptedValues: [] });
    const port = createZamaSdkPort({ rpcUrls: { 31337: 'http://rpc.invalid' }, runtime: 'cleartext', load: () => Promise.resolve(modules) });
    const s = await port.open({ chainId: 31337 });
    // An encryption-side failure: BACKEND_UNAVAILABLE as the port documents (it was DECRYPT_FAILED, an ACL-style code).
    expect(await codeOfAsync(s.encrypt(ENC))).toEqual({ code: 'BACKEND_UNAVAILABLE', message: 'encryption returned no handle' });
  });

  it('S22: a preset address field that is not a string never matches an absent manifest address', async () => {
    const m = JSON.parse(JSON.stringify(CT1_MANIFEST)) as CtManifest & { chains: Record<string, { protocol: { wrappersRegistry: string | null } }> };
    const entry = m.chains['31337'];
    expect(entry?.protocol.wrappersRegistry).toBeNull();
    const hardhat = zamaChains.hardhat as unknown as Record<string, unknown>;
    // The unmodified preset matches the shipped manifest.
    const ok = createZamaSdkPort({ rpcUrls: { 31337: 'http://rpc.invalid' }, runtime: 'cleartext', load: () => Promise.resolve(fakeModules({ chains: { ...zamaChains, hardhat } }).modules) });
    expect((await codeOfAsync(ok.open({ chainId: 31337 }))).code).toBe('ok');
    // A foreign, non-string registry value must not be read as "absent".
    const bad = createZamaSdkPort({
      rpcUrls: { 31337: 'http://rpc.invalid' },
      runtime: 'cleartext',
      load: () => Promise.resolve(fakeModules({ chains: { ...zamaChains, hardhat: { ...hardhat, registryAddress: 12345 } } }).modules),
    });
    expect(await codeOfAsync(bad.open({ chainId: 31337 }))).toEqual({ code: 'MANIFEST_MISMATCH', message: 'SDK chain preset does not match the pinned manifest' });
  });
});
