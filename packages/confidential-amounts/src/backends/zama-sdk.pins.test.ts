/**
 * `createZamaSdkPort` key and preset controls (P13-18, P13-25, P13-26 encrypt code, P13-27 structural types):
 * unpinned non-local encryption fails closed, the SDK chain preset must match the manifest, decrypt-purpose sessions
 * never receive the FHE key, and the key the SDK will use is read back before the first encrypt.
 * Only fakes: the real key and CRS (~50 MB) are never fetched here, and no relayer or RPC is contacted.
 */
import { describe, expect, it, vi, type Mock } from 'vitest';
import type { Hex } from 'viem';
import { findForbiddenWording } from '../copy.js';
import { CtError } from '../errors.js';
import { CT1_MANIFEST, type CtManifest } from '../manifest.js';
import { STEALTH_KEY } from '../fixtures.testutil.js';
import type { VerifiedFheKey } from './zama-artifacts.js';
import { createZamaSdkPort, loadZamaSdk, type ZamaRelayerPins, type ZamaSdkModules } from './zama-sdk.js';

const PK = Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + 1) & 0xff);
const CRS = Uint8Array.from({ length: 48 }, (_, i) => (i * 13 + 5) & 0xff);
const RELAYER = 'https://relayer.testnet.zama.org';
const SECRET = 'SECRET-RELAYER-TEXT-0xdeadbeef';
const HANDLE: Hex = `0x${'ab'.repeat(32)}`;
const ENC = { contractAddress: `0x${'11'.repeat(20)}` as const, userAddress: `0x${'22'.repeat(20)}` as const, value: 5n };
const OTHER: Hex = `0x${'12'.repeat(20)}`;

function key(over: { chainId?: number; relayerUrl?: string; pk?: Uint8Array } = {}): VerifiedFheKey {
  return {
    publicKeyBytes: { id: 'pk-id-1', bytes: over.pk ?? PK },
    crsBytes: { id: 'crs-id-1', capacity: 2048, bytes: CRS },
    metadata: { relayerUrl: over.relayerUrl ?? RELAYER, chainId: over.chainId ?? 11155111 },
  };
}

interface Spies {
  readonly createConfig: Mock;
  readonly make: Mock;
  readonly encrypt: Mock;
  readonly decryptValues: Mock;
  readonly decryptPublicValues: Mock;
  /** `ZamaSDK.relayer.fetchFheEncryptionKeyBytes`: what the SDK will actually use (its process-global cache). */
  readonly fetchKey: Mock<() => Promise<unknown>>;
  readonly privateKeyToAccount: Mock;
}

/** Fake module set over the REAL `@zama-fhe/sdk/chains` presets (unless `chains` is given). */
async function fake(chains?: unknown): Promise<{ modules: ZamaSdkModules; spies: Spies }> {
  const realChains = await import('@zama-fhe/sdk/chains');
  const spies: Spies = {
    createConfig: vi.fn((c: unknown) => c),
    make: vi.fn((o?: unknown) => ({ type: 'fake', options: o })),
    encrypt: vi.fn(() => Promise.resolve({ encryptedValues: [HANDLE], inputProof: '0x00' })),
    decryptValues: vi.fn(() => Promise.resolve({ [HANDLE]: 5n })),
    decryptPublicValues: vi.fn(() => Promise.resolve({ clearValues: { [HANDLE]: 6n }, decryptionProof: '0x01' })),
    fetchKey: vi.fn(() => Promise.resolve({ publicKeyBytes: { id: 'pk-id-1', bytes: PK.slice() }, crsBytes: { id: 'crs-id-1', capacity: 2048, bytes: CRS.slice() } })),
    privateKeyToAccount: vi.fn((k: string) => ({ key: k })),
  };
  const zama = {
    encrypt: spies.encrypt,
    decryption: { decryptValues: spies.decryptValues, decryptPublicValues: spies.decryptPublicValues },
    relayer: { fetchFheEncryptionKeyBytes: spies.fetchKey },
    terminate: () => undefined,
  };
  const modules = {
    sdk: { MemoryStorage: class {}, ZamaSDK: class { public constructor() { return zama; } }, cleartext: () => ({}) },
    adapter: { createConfig: spies.createConfig },
    chains: chains ?? realChains,
    relayer: { make: spies.make },
    viem: { defineChain: (c: unknown) => c, http: () => ({}), createPublicClient: () => ({}), createWalletClient: () => ({}) },
    accounts: { privateKeyToAccount: spies.privateKeyToAccount, generatePrivateKey: () => '0xgenerated' },
  } as unknown as ZamaSdkModules;
  return { modules, spies };
}

function port(modules: ZamaSdkModules, o: { relayer?: ZamaRelayerPins; manifest?: CtManifest; chainId?: number; runtime?: 'node' | 'web' | 'cleartext' } = {}) {
  const chainId = o.chainId ?? 11155111;
  return createZamaSdkPort({
    rpcUrls: { [chainId]: 'http://rpc.invalid' }, runtime: o.runtime ?? 'node', load: () => Promise.resolve(modules),
    ...(o.relayer === undefined ? {} : { relayer: o.relayer }),
    ...(o.manifest === undefined ? {} : { manifest: o.manifest }),
  });
}

async function codeOf(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  const e = await p.then(() => undefined, (x: unknown) => x);
  if (!(e instanceof CtError)) throw new Error(`expected CtError, got ${String(e)}`);
  expect(findForbiddenWording(e.message)).toBeNull();
  return { code: e.code, message: e.message };
}

/**
 * Compile-time assertion (P13-27): the REAL `@zama-fhe/sdk` modules satisfy the package's structural `ZamaSdkModules`,
 * which keeps `@zama-fhe/sdk` out of the published declarations. If the SDK drifts, `npm run typecheck` fails here.
 */
interface RealSdkModules {
  readonly sdk: typeof import('@zama-fhe/sdk');
  readonly adapter: typeof import('@zama-fhe/sdk/viem');
  readonly chains: typeof import('@zama-fhe/sdk/chains');
  readonly relayer: { readonly make: (options?: ZamaRelayerPins) => import('@zama-fhe/sdk').RelayerConfig };
  readonly viem: typeof import('viem');
  readonly accounts: typeof import('viem/accounts');
}
const realSatisfiesStructuralType: (real: RealSdkModules) => ZamaSdkModules = (real) => real;

describe('P13-27: ZamaSdkModules is structural', () => {
  it('is satisfied by the real SDK modules (compile time) and by the real loader result', async () => {
    expect(typeof realSatisfiesStructuralType).toBe('function');
    const m: ZamaSdkModules = await loadZamaSdk('cleartext');
    expect(m.chains.sepolia.id).toBe(11155111);
  });
});

describe('P13-26: an encryption result without exactly one handle', () => {
  it('no handle is BACKEND_UNAVAILABLE (an encryption failure, not a decryption one); several handles are refused', async () => {
    const { modules, spies } = await fake();
    const s = await port(modules, { relayer: { fheEncryptionKey: key() } }).open({ chainId: 11155111 });
    spies.encrypt.mockResolvedValueOnce({ encryptedValues: [], inputProof: '0x00' });
    expect(await codeOf(s.encrypt(ENC))).toEqual({ code: 'BACKEND_UNAVAILABLE', message: 'encryption returned no handle' });
    spies.encrypt.mockResolvedValueOnce({ encryptedValues: [HANDLE, HANDLE], inputProof: '0x00' });
    expect((await codeOf(s.encrypt(ENC))).code).toBe('RESPONSE_INVALID');
    spies.encrypt.mockResolvedValueOnce({ inputProof: '0x00' });
    expect((await codeOf(s.encrypt(ENC))).code).toBe('BACKEND_UNAVAILABLE');
  });
});

describe('P13-18: without a verified key a non-local session refuses to encrypt but can still decrypt', () => {
  it.each(['node', 'web'] as const)('%s runtime on Sepolia, no relayer pins: encrypt is ARTIFACT_UNPINNED and never reaches the SDK', async (runtime) => {
    const { modules, spies } = await fake();
    for (const relayer of [undefined, { timeout: 1000 }]) {
      const s = await port(modules, { runtime, ...(relayer === undefined ? {} : { relayer }) }).open({ chainId: 11155111 });
      expect(await codeOf(s.encrypt(ENC))).toEqual({ code: 'ARTIFACT_UNPINNED', message: 'FHE public key and CRS are not pinned' });
    }
    expect(spies.encrypt).not.toHaveBeenCalled();
    expect(spies.fetchKey).not.toHaveBeenCalled();
  });

  it('decryption does not use the FHE public key, so decryptValue and decryptPublic still work unpinned', async () => {
    const { modules, spies } = await fake();
    const s = await port(modules).open({ chainId: 11155111 });
    await expect(s.decryptValue({ handle: HANDLE, contractAddress: ENC.contractAddress })).resolves.toBe(5n);
    await expect(s.decryptPublic(HANDLE)).resolves.toEqual({ cleartext: 6n, decryptionProof: '0x01' });
    expect(spies.decryptValues).toHaveBeenCalledTimes(1);
    expect(spies.decryptPublicValues).toHaveBeenCalledTimes(1);
  });

  it('the local chain needs no key (node and cleartext runtimes)', async () => {
    for (const runtime of ['node', 'cleartext'] as const) {
      const { modules, spies } = await fake();
      const s = await port(modules, { chainId: 31337, runtime }).open({ chainId: 31337 });
      await expect(s.encrypt(ENC)).resolves.toEqual({ handle: HANDLE, inputProof: '0x00' });
      expect(spies.fetchKey).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['another chain', key({ chainId: 31337 })],
    ['another relayer', key({ relayerUrl: 'https://relayer.example' })],
  ])('a key bound to %s is refused at open with ARTIFACT_MISMATCH, before the SDK is configured', async (_n, k) => {
    const { modules, spies } = await fake();
    expect((await codeOf(port(modules, { relayer: { fheEncryptionKey: k } }).open({ chainId: 11155111 }))).code).toBe('ARTIFACT_MISMATCH');
    expect(spies.createConfig).not.toHaveBeenCalled();
  });
});

describe('P13-25b: only encrypting sessions receive the FHE key', () => {
  it('a decrypt-purpose session gets no key option, still decrypts, and refuses to encrypt', async () => {
    const { modules, spies } = await fake();
    const p = port(modules, { relayer: { fheEncryptionKey: key(), timeout: 1000 } });
    const user = await p.open({ chainId: 11155111, stealthKey: STEALTH_KEY, purpose: 'decrypt' });
    await expect(user.decryptValue({ handle: HANDLE, contractAddress: ENC.contractAddress })).resolves.toBe(5n);
    expect(await codeOf(user.encrypt(ENC))).toEqual({ code: 'BACKEND_UNAVAILABLE', message: 'session was opened for decryption only' });
    const pub = await p.open({ chainId: 11155111, purpose: 'decrypt' });
    await expect(pub.decryptPublic(HANDLE)).resolves.toEqual({ cleartext: 6n, decryptionProof: '0x01' });
    expect(spies.make.mock.calls).toEqual([[{ timeout: 1000 }], [{ timeout: 1000 }]]);
    expect(spies.encrypt).not.toHaveBeenCalled();
    expect(spies.fetchKey).not.toHaveBeenCalled();
  });

  it('a decrypt-purpose session on the local chain does not encrypt either', async () => {
    const { modules, spies } = await fake();
    const s = await port(modules, { chainId: 31337, runtime: 'cleartext' }).open({ chainId: 31337, purpose: 'decrypt' });
    expect((await codeOf(s.encrypt(ENC))).code).toBe('BACKEND_UNAVAILABLE');
    expect(spies.encrypt).not.toHaveBeenCalled();
  });

  it.each([['absent', undefined], ['encrypt', 'encrypt'], ['unknown value', 'bogus']] as const)('purpose %s fails closed: an encrypting session with the key', async (_n, purpose) => {
    const { modules, spies } = await fake();
    const s = await port(modules, { relayer: { fheEncryptionKey: key() } }).open({ chainId: 11155111, ...(purpose === undefined ? {} : { purpose: purpose as 'encrypt' }) });
    expect((spies.make.mock.calls[0]?.[0] as { fheEncryptionKey?: unknown }).fheEncryptionKey).toBeDefined();
    await expect(s.encrypt(ENC)).resolves.toEqual({ handle: HANDLE, inputProof: '0x00' });
  });
});

describe('P13-25c: the key the SDK will use is read back and compared with the verified key before the first encrypt', () => {
  const flip = (b: Uint8Array): Uint8Array => {
    const c = b.slice();
    c[0] = (c[0] ?? 0) ^ 1;
    return c;
  };
  const served = (pk: unknown, crs: unknown) => ({ publicKeyBytes: { id: 'pk-id-1', bytes: pk }, crsBytes: { id: 'crs-id-1', capacity: 2048, bytes: crs } });

  it.each([
    ['public key', () => served(flip(PK), CRS.slice())],
    ['CRS', () => served(PK.slice(), flip(CRS))],
    ['shorter CRS', () => served(PK.slice(), CRS.slice(1))],
  ] as const)('a cached %s that differs from the verified key refuses to encrypt with ARTIFACT_MISMATCH', async (_n, other) => {
    const { modules, spies } = await fake();
    spies.fetchKey.mockImplementation(() => Promise.resolve(other()));
    const s = await port(modules, { relayer: { fheEncryptionKey: key() } }).open({ chainId: 11155111 });
    expect((await codeOf(s.encrypt(ENC))).code).toBe('ARTIFACT_MISMATCH');
    expect(spies.encrypt).not.toHaveBeenCalled();
  });

  it('reads the key back once per session, then encrypts', async () => {
    const { modules, spies } = await fake();
    const s = await port(modules, { relayer: { fheEncryptionKey: key() } }).open({ chainId: 11155111 });
    await s.encrypt(ENC);
    await s.encrypt(ENC);
    expect(spies.fetchKey).toHaveBeenCalledTimes(1);
    expect(spies.encrypt).toHaveBeenCalledTimes(2);
  });

  it('a failed read-back is not remembered: the next encrypt checks again', async () => {
    const { modules, spies } = await fake();
    spies.fetchKey.mockImplementationOnce(() => Promise.resolve(served(flip(PK), CRS.slice())));
    const s = await port(modules, { relayer: { fheEncryptionKey: key() } }).open({ chainId: 11155111 });
    expect((await codeOf(s.encrypt(ENC))).code).toBe('ARTIFACT_MISMATCH');
    await expect(s.encrypt(ENC)).resolves.toEqual({ handle: HANDLE, inputProof: '0x00' });
    expect(spies.fetchKey).toHaveBeenCalledTimes(2);
  });

  it('a read-back that throws is a fixed BACKEND_UNAVAILABLE with no raw text', async () => {
    const { modules, spies } = await fake();
    spies.fetchKey.mockImplementation(() => Promise.reject(new Error(SECRET)));
    const s = await port(modules, { relayer: { fheEncryptionKey: key() } }).open({ chainId: 11155111 });
    expect(await codeOf(s.encrypt(ENC))).toEqual({ code: 'BACKEND_UNAVAILABLE', message: 'could not read back the FHE key material in use' });
    expect(spies.encrypt).not.toHaveBeenCalled();
  });

  it.each([
    ['null', null],
    ['no crs', { publicKeyBytes: { id: 'pk-id-1', bytes: PK } }],
    ['string bytes', served('abcd', CRS)],
    ['empty bytes', served(new Uint8Array(0), CRS)],
  ])('a malformed read-back (%s) is refused and never encrypts', async (_n, bad) => {
    const { modules, spies } = await fake();
    spies.fetchKey.mockImplementation(() => Promise.resolve(bad));
    const s = await port(modules, { relayer: { fheEncryptionKey: key() } }).open({ chainId: 11155111 });
    expect((await codeOf(s.encrypt(ENC))).code).toBe('BACKEND_UNAVAILABLE');
    expect(spies.encrypt).not.toHaveBeenCalled();
  });

  it('compares against the separate copy taken at open, not caller-owned bytes changed later', async () => {
    const { modules, spies } = await fake();
    const pk = PK.slice();
    const s = await port(modules, { relayer: { fheEncryptionKey: key({ pk }) } }).open({ chainId: 11155111 });
    pk.fill(0);
    await expect(s.encrypt(ENC)).resolves.toEqual({ handle: HANDLE, inputProof: '0x00' });
    expect(spies.fetchKey).toHaveBeenCalledTimes(1);
  });

  it('a Node Buffer key is copied into fresh memory (P13-25a)', async () => {
    const { modules, spies } = await fake();
    const backing = Buffer.alloc(PK.length + 8);
    backing.set(PK, 4);
    const pk = backing.subarray(4, 4 + PK.length);
    const s = await port(modules, { relayer: { fheEncryptionKey: key({ pk }) } }).open({ chainId: 11155111 });
    backing.fill(0);
    const injected = (spies.make.mock.calls[0]?.[0] as { fheEncryptionKey: VerifiedFheKey }).fheEncryptionKey.publicKeyBytes.bytes;
    expect(Buffer.isBuffer(injected)).toBe(false);
    expect(injected).toEqual(PK);
    await expect(s.encrypt(ENC)).resolves.toEqual({ handle: HANDLE, inputProof: '0x00' });
  });
});

describe('P13-18/25c: the SDK chain preset is compared with the manifest at session open', () => {
  async function openWith(chainId: 11155111 | 31337, patch: Record<string, unknown>, manifest?: CtManifest) {
    const real = await import('@zama-fhe/sdk/chains');
    const chains = { sepolia: { ...real.sepolia }, hardhat: { ...real.hardhat } };
    Object.assign(chainId === 11155111 ? chains.sepolia : chains.hardhat, patch);
    const { modules, spies } = await fake(chains);
    const p = port(modules, { chainId, runtime: chainId === 31337 ? 'cleartext' : 'node', ...(manifest === undefined ? {} : { manifest }) });
    const r = await p.open({ chainId, stealthKey: STEALTH_KEY }).then(() => 'opened', (e: unknown) => (e instanceof CtError ? `${e.code}|${e.message}` : 'other'));
    return { r, spies };
  }
  const MISMATCH = 'MANIFEST_MISMATCH|SDK chain preset does not match the pinned manifest';

  it('the real 3.7.1 presets agree with the shipped manifest for both chains', async () => {
    expect((await openWith(11155111, {})).r).toBe('opened');
    expect((await openWith(31337, {})).r).toBe('opened');
  });

  it.each([
    ['aclContractAddress', OTHER], ['aclContractAddress', undefined], ['kmsContractAddress', OTHER],
    ['inputVerifierContractAddress', OTHER], ['registryAddress', OTHER], ['registryAddress', undefined],
    ['gatewayChainId', 1], ['id', 1],
    ['verifyingContractAddressDecryption', OTHER], ['verifyingContractAddressDecryption', undefined],
    ['verifyingContractAddressInputVerification', OTHER], ['verifyingContractAddressInputVerification', undefined],
  ])('sepolia preset %s=%s: MANIFEST_MISMATCH before the stealth key is converted or the SDK configured', async (field, value) => {
    const { r, spies } = await openWith(11155111, { [field]: value });
    expect(r).toBe(MISMATCH);
    expect(spies.privateKeyToAccount).not.toHaveBeenCalled();
    expect(spies.createConfig).not.toHaveBeenCalled();
    expect(spies.make).not.toHaveBeenCalled();
  });

  it.each([
    ['aclContractAddress', OTHER], ['kmsContractAddress', OTHER], ['inputVerifierContractAddress', OTHER], ['executorAddress', OTHER],
    ['gatewayChainId', 1], ['registryAddress', OTHER], ['verifyingContractAddressDecryption', OTHER], ['verifyingContractAddressInputVerification', OTHER],
  ])('hardhat preset %s: MANIFEST_MISMATCH', async (field, value) => {
    const { r, spies } = await openWith(31337, { [field]: value });
    expect(r).toBe(MISMATCH);
    expect(spies.createConfig).not.toHaveBeenCalled();
  });

  it('addresses compare case-insensitively', async () => {
    const real = await import('@zama-fhe/sdk/chains');
    expect((await openWith(11155111, { aclContractAddress: real.sepolia.aclContractAddress.toLowerCase() })).r).toBe('opened');
  });

  it.each([
    ['gateway.decryption', (c: NonNullable<CtManifest['chains'][string]>) => ({ ...c, gateway: { ...c.gateway, decryption: OTHER } })],
    ['gateway.inputVerification', (c: NonNullable<CtManifest['chains'][string]>) => ({ ...c, gateway: { ...c.gateway, inputVerification: OTHER } })],
    ['protocol.acl', (c: NonNullable<CtManifest['chains'][string]>) => ({ ...c, protocol: { ...c.protocol, acl: OTHER } })],
    ['gatewayChainId', (c: NonNullable<CtManifest['chains'][string]>) => ({ ...c, gatewayChainId: 1 })],
  ])('checks the caller manifest it was given (%s differs from the preset)', async (_n, edit) => {
    const base = CT1_MANIFEST.chains['11155111'];
    if (base === undefined) throw new Error('fixture');
    const manifest: CtManifest = { ...CT1_MANIFEST, chains: { ...CT1_MANIFEST.chains, '11155111': edit(base) } };
    expect((await openWith(11155111, {}, manifest)).r).toBe(MISMATCH);
  });

  it('compares the manifest values read before the SDK loaded, not a later rewrite', async () => {
    const base = CT1_MANIFEST.chains['11155111'];
    if (base === undefined) throw new Error('fixture');
    const entry = { ...base, gateway: { ...base.gateway } };
    const manifest: CtManifest = { ...CT1_MANIFEST, chains: { ...CT1_MANIFEST.chains, '11155111': entry } };
    const { modules, spies } = await fake();
    const p = createZamaSdkPort({
      rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', manifest,
      load: () => { entry.gateway.decryption = OTHER; return Promise.resolve(modules); },
    });
    await expect(p.open({ chainId: 11155111 })).resolves.toBeDefined();
    expect(spies.createConfig).toHaveBeenCalledTimes(1);
  });
});
