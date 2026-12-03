import { sha256, type Hex } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { createZamaSdkPort, type ZamaFheKeyPins, type ZamaSdkModules } from './backends/zama-sdk.js';
import { CtError } from './errors.js';
import { findForbiddenWording } from './copy.js';
import { CT1_MANIFEST } from './manifest.js';

/** Synthetic stand-ins for the key material: the real files are ~50 MB and never fetched here. */
const PK = Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + 1) & 0xff);
const CRS = Uint8Array.from({ length: 48 }, (_, i) => (i * 13 + 5) & 0xff);
const PK_ID = 'pk-id-1';
const CRS_ID = 'crs-id-1';
const PINS = { publicKeySha256: sha256(PK), crsSha256: sha256(CRS) };
const RELAYER = 'https://relayer.testnet.zama.org';
const SECRET = 'SECRET-LOADER-TEXT-0xdeadbeef';

interface Spies {
  readonly createConfig: ReturnType<typeof vi.fn>;
  readonly make: ReturnType<typeof vi.fn>;
  readonly encrypt: ReturnType<typeof vi.fn>;
  readonly decryptValues: ReturnType<typeof vi.fn>;
  readonly decryptPublicValues: ReturnType<typeof vi.fn>;
}

const HANDLE: Hex = `0x${'ab'.repeat(32)}`;

/** Fake module set over the REAL `@zama-fhe/sdk/chains` presets (unless `chains` is overridden). */
async function fake(over: { chains?: unknown } = {}): Promise<{ modules: ZamaSdkModules; spies: Spies }> {
  const realChains = await import('@zama-fhe/sdk/chains');
  const spies: Spies = {
    createConfig: vi.fn((c: unknown) => c),
    make: vi.fn((o?: unknown) => ({ type: 'fake', options: o })),
    encrypt: vi.fn(() => Promise.resolve({ encryptedValues: [HANDLE], inputProof: '0x00' })),
    decryptValues: vi.fn(() => Promise.resolve({ [HANDLE]: 5n })),
    decryptPublicValues: vi.fn(() => Promise.resolve({ clearValues: { [HANDLE]: 6n }, decryptionProof: '0x01' })),
  };
  const zama = {
    encrypt: spies.encrypt,
    decryption: { decryptValues: spies.decryptValues, decryptPublicValues: spies.decryptPublicValues },
    terminate: () => undefined,
  };
  const modules = {
    sdk: { MemoryStorage: class {}, ZamaSDK: class { public constructor() { return zama; } }, cleartext: () => ({}) },
    adapter: { createConfig: spies.createConfig },
    chains: over.chains ?? realChains,
    relayer: { make: spies.make },
    viem: { defineChain: (c: unknown) => c, http: () => ({}), createPublicClient: () => ({}), createWalletClient: () => ({}) },
    accounts: { privateKeyToAccount: (k: string) => ({ key: k }), generatePrivateKey: () => '0xgenerated' },
  } as unknown as ZamaSdkModules;
  return { modules, spies };
}

function pins(over: Partial<ZamaFheKeyPins> = {}): ZamaFheKeyPins {
  return {
    ...PINS,
    load: () => Promise.resolve({ publicKeyId: PK_ID, publicKey: PK, crsId: CRS_ID, crs: CRS }),
    ...over,
  };
}

const ENC = { contractAddress: `0x${'11'.repeat(20)}` as const, userAddress: `0x${'22'.repeat(20)}` as const, value: 5n };

function sepolia(modules: ZamaSdkModules, fheKey?: ZamaFheKeyPins) {
  return createZamaSdkPort({
    rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', load: () => Promise.resolve(modules),
    ...(fheKey === undefined ? {} : { fheKey }),
  });
}

async function codeOf(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  const e = await p.then(() => undefined, (x: unknown) => x);
  if (!(e instanceof CtError)) throw new Error(`expected CtError, got ${String(e)}`);
  return { code: e.code, message: e.message };
}

describe('K-1: FHE public key and CRS are pinned by sha256 and injected as fheEncryptionKey', () => {
  it('passes the verified bytes to the relayer factory exactly as the SDK fheEncryptionKey type', async () => {
    const { modules, spies } = await fake();
    const s = await sepolia(modules, pins()).open({ chainId: 11155111 });
    expect(spies.make).toHaveBeenCalledTimes(1);
    const arg = spies.make.mock.calls[0]?.[0] as { fheEncryptionKey: Record<string, unknown> };
    expect(arg).toEqual({
      fheEncryptionKey: {
        publicKeyBytes: { id: PK_ID, bytes: PK },
        crsBytes: { id: CRS_ID, capacity: 2048, bytes: CRS },
        metadata: { relayerUrl: RELAYER, chainId: 11155111 },
      },
    });
    const cfg = spies.createConfig.mock.calls[0]?.[0] as { relayers: Record<number, { options: unknown }> };
    expect(cfg.relayers[11155111]?.options).toBe(arg);
    await expect(s.encrypt(ENC)).resolves.toEqual({ handle: HANDLE, inputProof: '0x00' });
    expect(spies.encrypt).toHaveBeenCalledTimes(1);
  });

  it('loads once per session and hands the SDK private copies of the bytes', async () => {
    const { modules, spies } = await fake();
    const pk = PK.slice();
    const load = vi.fn(() => Promise.resolve({ publicKeyId: PK_ID, publicKey: pk, crsId: CRS_ID, crs: CRS.slice() }));
    const s = await sepolia(modules, pins({ load })).open({ chainId: 11155111 });
    await s.encrypt(ENC);
    await s.encrypt(ENC);
    expect(load).toHaveBeenCalledTimes(1);
    pk.fill(0);
    const arg = spies.make.mock.calls[0]?.[0] as { fheEncryptionKey: { publicKeyBytes: { bytes: Uint8Array } } };
    expect(arg.fheEncryptionKey.publicKeyBytes.bytes).toEqual(PK);
    expect(sha256(arg.fheEncryptionKey.publicKeyBytes.bytes)).toBe(PINS.publicKeySha256);
  });

  it('accepts upper-case pin digests', async () => {
    const { modules } = await fake();
    const up = (h: Hex): Hex => `0x${h.slice(2).toUpperCase()}`;
    await expect(sepolia(modules, pins({ publicKeySha256: up(PINS.publicKeySha256), crsSha256: up(PINS.crsSha256) })).open({ chainId: 11155111 })).resolves.toBeDefined();
  });

  it.each([
    ['public key', { publicKeySha256: sha256(Uint8Array.of(9)) }, 'FHE public key does not match the pinned digest'],
    ['CRS', { crsSha256: sha256(Uint8Array.of(9)) }, 'FHE CRS does not match the pinned digest'],
  ] as const)('refuses a %s that differs from its pin: MANIFEST_MISMATCH, no SDK config, no relayer factory', async (_n, over, message) => {
    const { modules, spies } = await fake();
    const r = await codeOf(sepolia(modules, pins(over)).open({ chainId: 11155111 }));
    expect(r).toEqual({ code: 'MANIFEST_MISMATCH', message });
    expect(spies.createConfig).not.toHaveBeenCalled();
    expect(spies.make).not.toHaveBeenCalled();
    expect(r.message).not.toContain(PINS.publicKeySha256.slice(2, 12));
  });

  it('refuses substituted key bytes (hostile host) even when the pins are well formed', async () => {
    const { modules, spies } = await fake();
    const evil = PK.slice();
    evil[0] = (evil[0] ?? 0) ^ 1;
    const r = await codeOf(sepolia(modules, pins({ load: () => Promise.resolve({ publicKeyId: PK_ID, publicKey: evil, crsId: CRS_ID, crs: CRS }) })).open({ chainId: 11155111 }));
    expect(r.code).toBe('MANIFEST_MISMATCH');
    expect(spies.createConfig).not.toHaveBeenCalled();
  });

  it('a throwing loader becomes a fixed BACKEND_UNAVAILABLE with no raw text', async () => {
    const { modules, spies } = await fake();
    const r = await codeOf(sepolia(modules, pins({ load: () => Promise.reject(new Error(SECRET)) })).open({ chainId: 11155111 }));
    expect(r.code).toBe('BACKEND_UNAVAILABLE');
    expect(JSON.stringify(r)).not.toContain('SECRET');
    expect(spies.createConfig).not.toHaveBeenCalled();
    const sync = await codeOf(sepolia(modules, pins({ load: () => { throw new Error(SECRET); } })).open({ chainId: 11155111 }));
    expect(sync.code).toBe('BACKEND_UNAVAILABLE');
    expect(sync.message).not.toContain('SECRET');
  });

  it.each([
    ['null module', null],
    ['no bytes', { publicKeyId: PK_ID, crsId: CRS_ID }],
    ['empty key', { publicKeyId: PK_ID, publicKey: new Uint8Array(0), crsId: CRS_ID, crs: CRS }],
    ['empty crs', { publicKeyId: PK_ID, publicKey: PK, crsId: CRS_ID, crs: new Uint8Array(0) }],
    ['string bytes', { publicKeyId: PK_ID, publicKey: 'abcd', crsId: CRS_ID, crs: CRS }],
    ['empty id', { publicKeyId: '', publicKey: PK, crsId: CRS_ID, crs: CRS }],
    ['non-string id', { publicKeyId: 1, publicKey: PK, crsId: CRS_ID, crs: CRS }],
    ['overlong id', { publicKeyId: 'x'.repeat(300), publicKey: PK, crsId: CRS_ID, crs: CRS }],
  ])('a malformed loader result (%s) is BACKEND_UNAVAILABLE and never reaches the SDK', async (_n, result) => {
    const { modules, spies } = await fake();
    const r = await codeOf(sepolia(modules, pins({ load: () => Promise.resolve(result as never) })).open({ chainId: 11155111 }));
    expect(r.code).toBe('BACKEND_UNAVAILABLE');
    expect(spies.createConfig).not.toHaveBeenCalled();
  });

  it('refuses oversized key bytes before hashing them', async () => {
    const { modules, spies } = await fake();
    const huge = PK.slice();
    Object.defineProperty(huge, 'byteLength', { value: 600 * 1024 * 1024 });
    const r = await codeOf(sepolia(modules, pins({ load: () => Promise.resolve({ publicKeyId: PK_ID, publicKey: huge, crsId: CRS_ID, crs: CRS }) })).open({ chainId: 11155111 }));
    expect(r.code).toBe('BACKEND_UNAVAILABLE');
    expect(spies.createConfig).not.toHaveBeenCalled();
  });

  it.each([
    ['no 0x prefix', 'ab'.repeat(32)],
    ['too short', `0x${'ab'.repeat(31)}`],
    ['too long', `0x${'ab'.repeat(33)}`],
    ['non-hex', `0x${'zz'.repeat(32)}`],
    ['empty', ''],
    ['not a string', 7],
  ])('rejects a malformed pin (%s) up front with INVALID_INPUT, before any load', (_n, bad) => {
    const load = vi.fn();
    const mk = (over: Record<string, unknown>) => () => createZamaSdkPort({
      rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', load: load as never,
      fheKey: { ...pins(), ...over },
    });
    for (const field of ['publicKeySha256', 'crsSha256']) {
      let err: unknown;
      try { mk({ [field]: bad })(); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(CtError);
      expect((err as CtError).code).toBe('INVALID_INPUT');
    }
    expect(load).not.toHaveBeenCalled();
  });

  it('rejects a missing load function up front', () => {
    expect(() => createZamaSdkPort({ rpcUrls: {}, runtime: 'node', fheKey: { ...PINS } as never })).toThrow(CtError);
  });

  it('rejects the all-zero pin (an unset placeholder is not a pin)', () => {
    expect(() => createZamaSdkPort({ rpcUrls: {}, runtime: 'node', fheKey: pins({ publicKeySha256: `0x${'00'.repeat(32)}` }) })).toThrow(CtError);
  });

  it('error messages pass the wording check', async () => {
    const { modules } = await fake();
    const msgs = [
      (await codeOf(sepolia(modules, pins({ crsSha256: sha256(Uint8Array.of(1)) })).open({ chainId: 11155111 }))).message,
      (await codeOf(sepolia(modules, pins({ load: () => Promise.reject(new Error('x')) })).open({ chainId: 11155111 }))).message,
      (await codeOf((await sepolia(modules).open({ chainId: 11155111 })).encrypt(ENC))).message,
    ];
    for (const m of msgs) expect(findForbiddenWording(m)).toBeNull();
  });
});

describe('K-1: without pins a non-local session refuses to encrypt but can still decrypt', () => {
  it('node/web on sepolia, no fheKey: encrypt is BACKEND_UNAVAILABLE and never calls the SDK', async () => {
    for (const runtime of ['node', 'web'] as const) {
      const { modules, spies } = await fake();
      const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime, load: () => Promise.resolve(modules) });
      const s = await port.open({ chainId: 11155111 });
      expect(await codeOf(s.encrypt(ENC))).toEqual({ code: 'BACKEND_UNAVAILABLE', message: 'FHE public key and CRS are not pinned' });
      expect(spies.encrypt).not.toHaveBeenCalled();
      // The relayer factory is built without a key option: nothing is fetched until a call needs it.
      expect(spies.make).toHaveBeenCalledWith();
    }
  });

  it('decryption does not use the FHE public key, so decryptValue and decryptPublic still work', async () => {
    const { modules, spies } = await fake();
    const s = await sepolia(modules).open({ chainId: 11155111 });
    await expect(s.decryptValue({ handle: HANDLE, contractAddress: ENC.contractAddress })).resolves.toBe(5n);
    await expect(s.decryptPublic(HANDLE)).resolves.toEqual({ cleartext: 6n, decryptionProof: '0x01' });
    expect(spies.decryptValues).toHaveBeenCalledTimes(1);
    expect(spies.decryptPublicValues).toHaveBeenCalledTimes(1);
  });
});

describe('31337 is unaffected by key pins', () => {
  it('cleartext runtime never loads or injects a key and still encrypts', async () => {
    const { modules, spies } = await fake();
    const load = vi.fn(() => Promise.reject(new Error(SECRET)));
    const port = createZamaSdkPort({ rpcUrls: { 31337: 'http://127.0.0.1:8545' }, runtime: 'cleartext', load: () => Promise.resolve(modules), fheKey: pins({ load }) });
    const s = await port.open({ chainId: 31337 });
    await expect(s.encrypt(ENC)).resolves.toEqual({ handle: HANDLE, inputProof: '0x00' });
    expect(load).not.toHaveBeenCalled();
    expect(spies.make).toHaveBeenCalledWith();
  });

  it('node runtime on the local chain without pins still encrypts', async () => {
    const { modules } = await fake();
    const port = createZamaSdkPort({ rpcUrls: { 31337: 'http://127.0.0.1:8545' }, runtime: 'node', load: () => Promise.resolve(modules) });
    const s = await port.open({ chainId: 31337 });
    await expect(s.encrypt(ENC)).resolves.toEqual({ handle: HANDLE, inputProof: '0x00' });
  });
});

describe('preset vs manifest protocol block is compared at session open', () => {
  const realPreset = async (name: 'sepolia' | 'hardhat') => (await import('@zama-fhe/sdk/chains'))[name];
  const other: Hex = `0x${'12'.repeat(20)}`;

  async function openWith(chainId: 11155111 | 31337, patch: Record<string, unknown>) {
    const real = await import('@zama-fhe/sdk/chains');
    const chains = { sepolia: { ...real.sepolia }, hardhat: { ...real.hardhat } };
    Object.assign(chainId === 11155111 ? chains.sepolia : chains.hardhat, patch);
    const { modules, spies } = await fake({ chains });
    const fheLoad = vi.fn(() => Promise.resolve({ publicKeyId: PK_ID, publicKey: PK, crsId: CRS_ID, crs: CRS }));
    const port = createZamaSdkPort({
      rpcUrls: { [chainId]: 'http://rpc.invalid' }, runtime: chainId === 31337 ? 'cleartext' : 'node',
      load: () => Promise.resolve(modules), ...(chainId === 31337 ? {} : { fheKey: pins({ load: fheLoad }) }),
    });
    const r = await port.open({ chainId }).then(() => 'opened', (e: unknown) => (e instanceof CtError ? `${e.code}|${e.message}` : 'other'));
    return { r, spies, fheLoad };
  }

  it('the real 3.7.1 presets agree with the manifest for both chains', async () => {
    expect((await openWith(11155111, {})).r).toBe('opened');
    expect((await openWith(31337, {})).r).toBe('opened');
    expect(await realPreset('sepolia')).toMatchObject({ id: 11155111 });
  });

  it.each([
    ['aclContractAddress', other],
    ['kmsContractAddress', other],
    ['inputVerifierContractAddress', other],
    ['registryAddress', other],
    ['registryAddress', undefined],
    ['gatewayChainId', 1],
    ['id', 1],
    ['aclContractAddress', undefined],
  ])('sepolia preset %s=%s differs from the manifest: MANIFEST_MISMATCH before any key load or SDK config', async (field, value) => {
    const { r, spies, fheLoad } = await openWith(11155111, { [field]: value });
    expect(r).toBe('MANIFEST_MISMATCH|SDK chain preset does not match the pinned manifest');
    expect(spies.createConfig).not.toHaveBeenCalled();
    expect(spies.make).not.toHaveBeenCalled();
    expect(fheLoad).not.toHaveBeenCalled();
  });

  it.each([
    ['aclContractAddress', other],
    ['kmsContractAddress', other],
    ['inputVerifierContractAddress', other],
    ['executorAddress', other],
    ['gatewayChainId', 1],
    ['registryAddress', other],
  ])('hardhat preset %s differs from the manifest: MANIFEST_MISMATCH', async (field, value) => {
    const { r, spies } = await openWith(31337, { [field]: value });
    expect(r).toBe('MANIFEST_MISMATCH|SDK chain preset does not match the pinned manifest');
    expect(spies.createConfig).not.toHaveBeenCalled();
  });

  it('addresses compare case-insensitively', async () => {
    const real = await import('@zama-fhe/sdk/chains');
    const { r } = await openWith(11155111, { aclContractAddress: real.sepolia.aclContractAddress.toLowerCase() });
    expect(r).toBe('opened');
  });

  it('checks the manifest it was given, not the built-in one', async () => {
    const base = CT1_MANIFEST.chains['11155111'];
    if (base === undefined) throw new Error('fixture');
    const manifest = { ...CT1_MANIFEST, chains: { ...CT1_MANIFEST.chains, '11155111': { ...base, protocol: { ...base.protocol, acl: other } } } };
    const { modules, spies } = await fake();
    const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', load: () => Promise.resolve(modules), manifest });
    expect((await codeOf(port.open({ chainId: 11155111 }))).code).toBe('MANIFEST_MISMATCH');
    expect(spies.createConfig).not.toHaveBeenCalled();
  });
});
