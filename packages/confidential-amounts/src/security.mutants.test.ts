/**
 * Killer tests found by mutation testing of the CT-1 security assertions (scripts/mutate-security.mjs, task D2).
 * Each test names the mutant ids it kills. They pin behaviour that the other suites left unpinned: the tests were
 * written fail-first against the surviving mutants and pass on the unmodified source. Synthetic bytes only.
 */
import { describe, expect, it, vi } from 'vitest';
import { sha256, type Hex } from 'viem';
import * as zamaChains from '@zama-fhe/sdk/chains';
import { ZamaBackend, type ZamaSdkPort } from './backends/zama.js';
import { createZamaSdkPort, type ZamaSdkModules } from './backends/zama-sdk.js';
import {
  assertCt1DecryptionProof,
  assertCt1Handle,
  assertCt1InputHandle,
  assertCt1InputProof,
  parseCt1InputProof,
} from './backends/zama-proof.js';
import { assertAmount, assertProofBytes, encodeFinalizeUnwrap, encodePayConfidential } from './calldata.js';
import { CtError } from './errors.js';
import { CT1_MANIFEST, type CtManifest } from './manifest.js';
import { ROUTER, TOKEN, makeSigner, payParams } from './fixtures.testutil.js';

const hx = (s: string): Hex => s as Hex;
const hex2 = (n: number): string => n.toString(16).padStart(2, '0');
const word = (n: bigint): string => n.toString(16).padStart(64, '0');

/** 32-byte handle: bytes 0..20 filler, 21 index, 22..29 chain id, 30 FHE type, 31 version. */
function handle(chainId: number, index = 0, type = 5, version = 0): Hex {
  return `0x${'ab'.repeat(21)}${hex2(index)}${BigInt(chainId).toString(16).padStart(16, '0')}${hex2(type)}${hex2(version)}`;
}
/** Distinct, structurally valid (v 27, low r and s) 65-byte signature number `i`. */
const sig = (i: number): string => `${word(BigInt(i))}${word(BigInt(i))}1b`;
function inputProof(handles: readonly Hex[], signers: number, extra = '00'): Hex {
  const sigs = Array.from({ length: signers }, (_, i) => sig(i + 1)).join('');
  return `0x${hex2(handles.length)}${hex2(signers)}${handles.map((h) => h.slice(2)).join('')}${sigs}${extra}`;
}
function decProof(signers: number, extra: string): Hex {
  return `0x${hex2(signers)}${Array.from({ length: signers }, (_, i) => sig(i + 1)).join('')}${extra}`;
}

const SEPOLIA = 11155111;
const H = handle(SEPOLIA);
const CTX = `${word(1n)}`;

function codeOf(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (e) {
    if (e instanceof CtError) return { code: e.code, message: e.message };
    throw e;
  }
  return { code: 'ok', message: '' };
}
async function codeOfAsync(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof CtError) return { code: e.code, message: e.message };
    throw e;
  }
  return { code: 'ok', message: '' };
}

describe('zama-proof.ts killers', () => {
  it('sanity: the synthetic proof builder is accepted (so each refusal below is caused by the one change)', () => {
    expect(codeOf(() => assertCt1InputProof(inputProof([H], 1), H)).code).toBe('ok');
    expect(codeOf(() => assertCt1InputProof(inputProof([H], 32), H)).code).toBe('ok');
    expect(codeOf(() => assertCt1DecryptionProof(decProof(1, ''))).code).toBe('ok');
    expect(codeOf(() => assertCt1DecryptionProof(decProof(32, `01${CTX}`))).code).toBe('ok');
  });

  it('P14: a non-integer or unsafe chainId argument is a CtError INVALID_INPUT, never a raw RangeError', () => {
    for (const bad of [Number.NaN, 1.5, 2 ** 53, Number.POSITIVE_INFINITY, 0, -1]) {
      expect(codeOf(() => assertCt1InputHandle(H, bad)).code).toBe('INVALID_INPUT');
      expect(codeOf(() => assertCt1Handle(H, bad)).code).toBe('INVALID_INPUT');
    }
  });

  it('P17 P78: an input proof one byte over the reviewed maximum is refused by the size limit, before any shape rule', () => {
    const max = inputProof([H], 32);
    expect((max.length - 2) / 2).toBe(2 + 32 + 65 * 32 + 1);
    expect(codeOf(() => assertCt1InputProof(max, H)).code).toBe('ok');
    const r = codeOf(() => assertCt1InputProof(`${max}00`, H));
    expect(r).toEqual({ code: 'INPUT_PROOF_INVALID', message: 'input proof exceeds its size limit' });
  });

  it('P79: a decryption proof one byte over the reviewed maximum is refused by the size limit', () => {
    const max = decProof(32, `01${CTX}`);
    expect((max.length - 2) / 2).toBe(1 + 65 * 32 + 33);
    expect(codeOf(() => assertCt1DecryptionProof(max)).code).toBe('ok');
    expect(codeOf(() => assertCt1DecryptionProof(`${max}00`))).toEqual({ code: 'DECRYPTION_PROOF_INVALID', message: 'decryption proof exceeds its size limit' });
  });

  it('P19: odd-length hex is refused (viem would pad it into a valid proof)', () => {
    const ok = inputProof([H], 1);
    const odd = hx(`0x${ok.slice(3)}`); // drops the leading "0" of the first byte: still hex, now odd-length
    expect(odd.length % 2).toBe(1);
    expect(codeOf(() => assertCt1InputProof(odd, H))).toEqual({ code: 'INPUT_PROOF_INVALID', message: 'input proof must be even-length 0x hex' });
    const dec = decProof(1, '');
    const oddDec = hx(`0x${dec.slice(3)}`);
    expect(codeOf(() => assertCt1DecryptionProof(oddDec))).toEqual({ code: 'DECRYPTION_PROOF_INVALID', message: 'decryption proof must be even-length 0x hex' });
  });

  it('P21: a handle longer than 32 bytes is refused by every handle check', () => {
    const long = `${H}00` as Hex;
    expect(codeOf(() => assertCt1InputHandle(long, SEPOLIA)).code).toBe('INPUT_PROOF_INVALID');
    expect(codeOf(() => assertCt1Handle(long, SEPOLIA)).code).toBe('INVALID_INPUT');
  });

  it('P22a P22b P58: short proofs fail at the earliest, most specific rule (fixed messages are part of the contract)', () => {
    expect(codeOf(() => assertCt1InputProof('0x0100', H))).toEqual({ code: 'INPUT_PROOF_INVALID', message: 'input proof signer count is out of range' });
    expect(codeOf(() => parseCt1InputProof('0x0000'))).toEqual({ code: 'INVALID_INPUT', message: 'input proof carries no handle' });
    expect(codeOf(() => assertCt1DecryptionProof('0x'))).toEqual({ code: 'DECRYPTION_PROOF_INVALID', message: 'decryption proof is empty' });
  });

  it('P23: parseCt1InputProof refuses a proof that carries no handle', () => {
    expect(codeOf(() => parseCt1InputProof('0x0000')).code).toBe('INVALID_INPUT');
    expect(codeOf(() => parseCt1InputProof('0x000100')).message).toBe('input proof carries no handle');
  });

  it('P24: parseCt1InputProof returns empty extraData when the proof ends right after the signatures', () => {
    const parts = parseCt1InputProof(inputProof([H], 1, ''));
    expect(parts.numHandles).toBe(1);
    expect(parts.numSigners).toBe(1);
    expect(parts.extraData).toBe('0x');
  });

  it('P26 P27: a two-handle proof (first handle equal, extraData 0x00) is refused: GhostPay sends exactly one handle', () => {
    const two = inputProof([H, handle(SEPOLIA, 1)], 1);
    expect(codeOf(() => assertCt1InputProof(two, H))).toEqual({ code: 'INPUT_PROOF_INVALID', message: 'input proof must carry exactly one handle' });
  });

  it('P28: an input proof with zero signatures is refused', () => {
    expect(codeOf(() => assertCt1InputProof(inputProof([H], 0), H))).toEqual({ code: 'INPUT_PROOF_INVALID', message: 'input proof signer count is out of range' });
  });

  it('P30 P57: a header that announces 33 signers is refused as out of range, not as truncated', () => {
    expect(codeOf(() => assertCt1InputProof(`0x0121${H.slice(2)}00`, H))).toEqual({ code: 'INPUT_PROOF_INVALID', message: 'input proof signer count is out of range' });
    expect(codeOf(() => assertCt1DecryptionProof('0x21'))).toEqual({ code: 'DECRYPTION_PROOF_INVALID', message: 'decryption proof signer count is out of range' });
  });

  it('P34: a non-string handle given to assertCt1InputProof is a CtError, not a TypeError', () => {
    expect(codeOf(() => assertCt1InputProof(inputProof([H], 1), 123 as unknown as Hex)).code).toBe('INPUT_PROOF_INVALID');
    expect(codeOf(() => assertCt1InputProof(inputProof([H], 1), undefined as unknown as Hex)).code).toBe('INPUT_PROOF_INVALID');
  });

  it('P36: the handle is compared case-insensitively against the (lower-case) embedded handle', () => {
    const upper = `0x${H.slice(2).toUpperCase()}`;
    expect(codeOf(() => assertCt1InputProof(inputProof([H], 1), hx(upper))).code).toBe('ok');
  });

  it('P62: a v1 KMS extraData longer than 33 bytes is refused', () => {
    expect(codeOf(() => assertCt1DecryptionProof(decProof(1, `01${CTX}00`))).code).toBe('DECRYPTION_PROOF_INVALID');
  });

  it('P66: a v1 contextId whose only non-zero byte is its first byte is accepted', () => {
    const ctx = `01${'00'.repeat(31)}`;
    expect(codeOf(() => assertCt1DecryptionProof(decProof(1, `01${ctx}`))).code).toBe('ok');
  });
});

describe('zama.ts killers', () => {
  it('Z15: userDecrypt applies the chain guard (mainnet and unsupported chains) before any session or key use', async () => {
    const open = vi.fn();
    const port: ZamaSdkPort = { open: (o) => { open(o); return Promise.reject(new Error('must not open')); } };
    const b = new ZamaBackend(port, CT1_MANIFEST);
    for (const [chainId, expected] of [[1, 'MAINNET_REFUSED'], [84532, 'CHAIN_NOT_SUPPORTED']] as const) {
      const signer = makeSigner();
      const r = await codeOfAsync(b.userDecrypt({ chainId, contract: ROUTER, handle: handle(chainId), signer }));
      expect(r.code).toBe(expected);
      expect(signer.calls).toBe(0);
    }
    expect(open).not.toHaveBeenCalled();
  });
});

describe('calldata.ts killers', () => {
  const BYTES = (n: number): string => `0x${'ab'.repeat(n)}`;

  it('C01: a non-string proof is a CtError INVALID_INPUT (undefined and null must not reach .length)', () => {
    for (const v of [undefined, null, 123, {}, [], 0n]) {
      expect(codeOf(() => assertProofBytes(v, 'proof'))).toEqual({ code: 'INVALID_INPUT', message: 'proof must be a hex string' });
    }
  });

  it('C02 C03 C04 C09: the cap is exactly 65 536 bytes (accepted at the cap, refused one byte or one nibble over)', () => {
    expect(codeOf(() => assertProofBytes(BYTES(65_536), 'proof')).code).toBe('ok');
    expect(codeOf(() => assertProofBytes(BYTES(65_537), 'proof'))).toEqual({ code: 'INVALID_INPUT', message: 'proof exceeds 65536 bytes' });
    expect(codeOf(() => assertProofBytes(`${BYTES(65_536)}a`, 'proof'))).toEqual({ code: 'INVALID_INPUT', message: 'proof exceeds 65536 bytes' });
  });

  it('C05 C06 C07 C08: empty, odd-length, trailing-garbage and unprefixed proofs are refused', () => {
    for (const v of ['0x', '0xabc', '0xabzz', '0xab zz', '0xab\n', 'abcd', '0Xabcd']) {
      expect(codeOf(() => assertProofBytes(v, 'proof'))).toEqual({ code: 'INVALID_INPUT', message: 'proof must be non-empty even-length 0x hex' });
    }
    expect(codeOf(() => assertProofBytes('0xAbCd01', 'proof')).code).toBe('ok');
  });

  it('C10: encodePayConfidential refuses an empty, odd-length or oversize inputProof (an empty proof lets the router reuse a handle)', () => {
    const handleOk = hx(`0x${'12'.repeat(32)}`);
    for (const inputProof of ['0x', '0xabc', BYTES(65_537)].map(hx)) {
      expect(codeOf(() => encodePayConfidential(payParams(), { handle: handleOk, inputProof })).code).toBe('INVALID_INPUT');
    }
    expect(codeOf(() => encodePayConfidential(payParams(), { handle: handleOk, inputProof: '0x1234' })).code).toBe('ok');
  });

  it('C11: encodeFinalizeUnwrap refuses an empty, odd-length or oversize decryptionProof (KMSVerifier refuses an empty proof)', () => {
    const requestId = hx(`0x${'12'.repeat(32)}`);
    for (const decryptionProof of ['0x', '0xabc', BYTES(65_537)].map(hx)) {
      expect(codeOf(() => encodeFinalizeUnwrap({ token: TOKEN, requestId, cleartext: 1n, decryptionProof })).code).toBe('INVALID_INPUT');
    }
    expect(codeOf(() => encodeFinalizeUnwrap({ token: TOKEN, requestId, cleartext: 1n, decryptionProof: '0xaabb' })).code).toBe('ok');
  });

  it('C15: assertAmount accepts 2^64-1 and refuses 2^64, zero (unless allowed) and a non-bigint', () => {
    const max = (1n << 64n) - 1n;
    expect(codeOf(() => assertAmount(max, 'a', false)).code).toBe('ok');
    expect(codeOf(() => assertAmount(max, 'a', true)).code).toBe('ok');
    expect(codeOf(() => assertAmount(max + 1n, 'a', true)).code).toBe('INVALID_INPUT');
    expect(codeOf(() => assertAmount(0n, 'a', false)).code).toBe('INVALID_INPUT');
    expect(codeOf(() => assertAmount(0n, 'a', true)).code).toBe('ok');
    expect(codeOf(() => assertAmount(5 as unknown as bigint, 'a', true)).code).toBe('INVALID_INPUT');
  });
});

// ------------------------------------------------------------------------------------------------ zama-sdk.ts
const HANDLE: Hex = `0x${'ab'.repeat(32)}`;

class FakeMemoryStorage {}

interface Spies {
  readonly createConfig: ReturnType<typeof vi.fn>;
}

function fakeModules(over: { chains?: unknown; encryptedValues?: unknown[]; decrypted?: unknown } = {}): { modules: ZamaSdkModules; spies: Spies } {
  const spies: Spies = { createConfig: vi.fn((c: unknown) => c) };
  const zama = {
    encrypt: () => Promise.resolve({ encryptedValues: over.encryptedValues ?? [HANDLE], inputProof: '0x00' }),
    decryption: {
      decryptValues: () => Promise.resolve({ [HANDLE]: over.decrypted ?? 5n }),
      decryptPublicValues: () => Promise.resolve({ clearValues: { [HANDLE]: 6n }, decryptionProof: '0x01' }),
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

describe('zama-sdk.ts killers', () => {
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

  it('S40: a pin loader that resolves to a non-object is refused with the fixed shape message', async () => {
    const { modules } = fakeModules();
    const pins = {
      publicKeySha256: hx(`0x${'11'.repeat(32)}`),
      crsSha256: hx(`0x${'22'.repeat(32)}`),
      load: () => Promise.resolve(null as never),
    };
    const port = createZamaSdkPort({ rpcUrls: { [SEPOLIA]: 'http://rpc.invalid' }, runtime: 'node', load: () => Promise.resolve(modules), fheKey: pins });
    expect(await codeOfAsync(port.open({ chainId: SEPOLIA }))).toEqual({ code: 'BACKEND_UNAVAILABLE', message: 'pinned FHE key material has an unexpected shape' });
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
    expect(await codeOfAsync(s.decryptValue({ handle: HANDLE, contractAddress: ENC.contractAddress }))).toEqual({ code: 'DECRYPT_FAILED', message: 'unexpected decrypted value type' });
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

describe('phase E killers (P13-25, P13-26): key bytes, loader deadline, session purpose', () => {
  const PK = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
  const CRS = Uint8Array.from({ length: 16 }, (_, i) => i + 101);
  const SEPOLIA_RPC = { [SEPOLIA]: 'http://rpc.invalid' };

  it('S36: loader key bytes that are not a Uint8Array are refused with the fixed shape message (a byteLength is not enough)', async () => {
    // Without the instanceof check these either fall through to a digest mismatch (empty or zero-filled copy) or to a raw
    // RangeError mapped to the generic session failure, never to the fixed shape message.
    const bads: unknown[] = ['abcdefgh', [1, 2, 3, 4], { byteLength: 4, length: 4, 0: 1, 1: 2, 2: 3, 3: 4 }, new ArrayBuffer(8)];
    const { modules } = fakeModules();
    for (const bad of bads) {
      for (const field of ['publicKey', 'crs'] as const) {
        const pins = {
          publicKeySha256: sha256(PK),
          crsSha256: sha256(CRS),
          load: () => Promise.resolve({ publicKeyId: 'pk', publicKey: PK, crsId: 'crs', crs: CRS, [field]: bad } as never),
        };
        const port = createZamaSdkPort({ rpcUrls: SEPOLIA_RPC, runtime: 'node', load: () => Promise.resolve(modules), fheKey: pins });
        expect(await codeOfAsync(port.open({ chainId: SEPOLIA })), `${field} ${Object.prototype.toString.call(bad)}`).toEqual({
          code: 'BACKEND_UNAVAILABLE',
          message: 'pinned FHE key material has an unexpected shape',
        });
      }
    }
    // The same loader with real bytes opens.
    const ok = {
      publicKeySha256: sha256(PK),
      crsSha256: sha256(CRS),
      load: () => Promise.resolve({ publicKeyId: 'pk', publicKey: PK, crsId: 'crs', crs: CRS }),
    };
    const good = createZamaSdkPort({ rpcUrls: SEPOLIA_RPC, runtime: 'node', load: () => Promise.resolve(modules), fheKey: ok });
    expect((await codeOfAsync(good.open({ chainId: SEPOLIA }))).code).toBe('ok');
  });

  it('S69 S70: a key loader that never settles is abandoned after exactly 240 000 ms by default (4 minutes)', async () => {
    vi.useFakeTimers();
    try {
      const { modules } = fakeModules();
      const pins = { publicKeySha256: sha256(PK), crsSha256: sha256(CRS), load: () => new Promise<never>(() => undefined) };
      const port = createZamaSdkPort({ rpcUrls: SEPOLIA_RPC, runtime: 'node', load: () => Promise.resolve(modules), fheKey: pins });
      let outcome: string | undefined;
      void port.open({ chainId: SEPOLIA }).then(
        () => (outcome = 'opened'),
        (e: unknown) => (outcome = e instanceof CtError ? `${e.code}: ${e.message}` : 'raw error'),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(239_999);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBe('BACKEND_UNAVAILABLE: loading the pinned FHE key material timed out');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Z17: encryptAmount states the encrypt purpose to the port instead of leaving it to the port default', async () => {
    const opens: unknown[] = [];
    const port: ZamaSdkPort = {
      open: (o) => {
        opens.push(o);
        return Promise.reject(new CtError('BACKEND_UNAVAILABLE', 'stop here'));
      },
    };
    const router = `0x${'00'.repeat(19)}a1` as const;
    const token = `0x${'00'.repeat(19)}b2` as const;
    const manifest: CtManifest = {
      ...CT1_MANIFEST,
      chains: Object.fromEntries(Object.entries(CT1_MANIFEST.chains).map(([k, c]) => [k, { ...c, ghostpay: { router, tokens: [token] } }])),
    };
    await codeOfAsync(new ZamaBackend(port, manifest).encryptAmount({ chainId: SEPOLIA, contract: router, user: `0x${'00'.repeat(19)}d4`, amount: 1n }));
    // The port also gets an abort signal (R3-03); everything else is exactly the chain and the purpose.
    expect(opens).toEqual([{ chainId: SEPOLIA, purpose: 'encrypt', signal: expect.any(AbortSignal) as AbortSignal }]);
  });
});
