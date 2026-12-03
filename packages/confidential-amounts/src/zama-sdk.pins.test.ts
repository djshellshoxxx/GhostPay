import { sha256, type Hex } from 'viem';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createZamaSdkPort, DEFAULT_KEY_LOAD_TIMEOUT_MS, loadZamaSdk, type ZamaFheKeyPins, type ZamaSdkModules } from './backends/zama-sdk.js';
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
  /** `ZamaSDK.relayer.fetchFheEncryptionKeyBytes`: what the SDK will actually use (its process-global cache). */
  readonly fetchKey: Mock<() => Promise<unknown>>;
  /** The signer derivation from the stealth key and the wallet client built with it (R3-03: never after an abort). */
  readonly privateKeyToAccount: ReturnType<typeof vi.fn>;
  readonly createWalletClient: ReturnType<typeof vi.fn>;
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
    privateKeyToAccount: vi.fn((k: string) => ({ key: k })),
    createWalletClient: vi.fn(() => ({})),
    fetchKey: vi.fn(() => Promise.resolve({ publicKeyBytes: { id: PK_ID, bytes: PK }, crsBytes: { id: CRS_ID, capacity: 2048, bytes: CRS } })),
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
    chains: over.chains ?? realChains,
    relayer: { make: spies.make },
    viem: { defineChain: (c: unknown) => c, http: () => ({}), createPublicClient: () => ({}), createWalletClient: spies.createWalletClient },
    accounts: { privateKeyToAccount: spies.privateKeyToAccount, generatePrivateKey: () => '0xgenerated' },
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

/**
 * Compile-time assertion (E6-arch-01): the REAL `@zama-fhe/sdk` modules satisfy the package's structural
 * `ZamaSdkModules`, which is what keeps `@zama-fhe/sdk` out of the published declarations. If the SDK drifts, `tsc`
 * (npm run typecheck) fails on the assignment below.
 */
interface RealSdkModules {
  readonly sdk: typeof import('@zama-fhe/sdk');
  readonly adapter: typeof import('@zama-fhe/sdk/viem');
  readonly chains: typeof import('@zama-fhe/sdk/chains');
  readonly relayer: { readonly make: (options?: import('@zama-fhe/sdk').RelayerOptions) => import('@zama-fhe/sdk').RelayerConfig };
  readonly viem: typeof import('viem');
  readonly accounts: typeof import('viem/accounts');
}
const realSatisfiesStructuralType: (real: RealSdkModules) => ZamaSdkModules = (real) => real;

describe('ZamaSdkModules is structural', () => {
  it('is satisfied by the real SDK modules (checked at compile time) and by the real loader result', async () => {
    expect(typeof realSatisfiesStructuralType).toBe('function');
    const m: ZamaSdkModules = await loadZamaSdk('cleartext');
    expect(m.chains.sepolia.id).toBe(11155111);
  });
});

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

  it('hands the SDK real copies even when the loader returns Node Buffers (Buffer#slice is a view, not a copy)', async () => {
    const { modules, spies } = await fake();
    const pk = Buffer.from(PK);
    const crs = Buffer.from(CRS);
    const load = () => Promise.resolve({ publicKeyId: PK_ID, publicKey: pk, crsId: CRS_ID, crs });
    await sepolia(modules, pins({ load })).open({ chainId: 11155111 });
    // A holder of the loader's buffers writes to them after the digest check.
    pk.fill(0x41);
    crs.fill(0x42);
    const arg = spies.make.mock.calls[0]?.[0] as { fheEncryptionKey: { publicKeyBytes: { bytes: Uint8Array }; crsBytes: { bytes: Uint8Array } } };
    expect(sha256(arg.fheEncryptionKey.publicKeyBytes.bytes)).toBe(PINS.publicKeySha256);
    expect(sha256(arg.fheEncryptionKey.crsBytes.bytes)).toBe(PINS.crsSha256);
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

describe('K-1: the key the SDK will actually use is read back and compared with the pins before the first encrypt', () => {
  const evil = (b: Uint8Array): Uint8Array => {
    const c = b.slice();
    c[0] = (c[0] ?? 0) ^ 1;
    return c;
  };
  const served = (pk: Uint8Array, crs: Uint8Array) => ({ publicKeyBytes: { id: PK_ID, bytes: pk }, crsBytes: { id: CRS_ID, capacity: 2048, bytes: crs } });

  it.each([
    ['public key', () => served(evil(PK), CRS), 'FHE public key in use does not match the pinned digest'],
    ['CRS', () => served(PK, evil(CRS)), 'FHE CRS in use does not match the pinned digest'],
  ] as const)('a cached %s that differs from the pin (the SDK cache ignores supplied keys) refuses to encrypt: MANIFEST_MISMATCH', async (_n, other, message) => {
    const { modules, spies } = await fake();
    spies.fetchKey.mockImplementation(() => Promise.resolve(other()));
    const s = await sepolia(modules, pins()).open({ chainId: 11155111 });
    expect(await codeOf(s.encrypt(ENC))).toEqual({ code: 'MANIFEST_MISMATCH', message });
    expect(spies.encrypt).not.toHaveBeenCalled();
  });

  it('reads the key back once per session and then encrypts', async () => {
    const { modules, spies } = await fake();
    const s = await sepolia(modules, pins()).open({ chainId: 11155111 });
    await s.encrypt(ENC);
    await s.encrypt(ENC);
    expect(spies.fetchKey).toHaveBeenCalledTimes(1);
    expect(spies.encrypt).toHaveBeenCalledTimes(2);
  });

  it('a failed read-back is not remembered: the next encrypt checks again', async () => {
    const { modules, spies } = await fake();
    spies.fetchKey.mockImplementationOnce(() => Promise.resolve(served(evil(PK), CRS)));
    const s = await sepolia(modules, pins()).open({ chainId: 11155111 });
    expect((await codeOf(s.encrypt(ENC))).code).toBe('MANIFEST_MISMATCH');
    await expect(s.encrypt(ENC)).resolves.toEqual({ handle: HANDLE, inputProof: '0x00' });
    expect(spies.fetchKey).toHaveBeenCalledTimes(2);
  });

  it('a read-back that throws is a fixed BACKEND_UNAVAILABLE with no raw text', async () => {
    const { modules, spies } = await fake();
    spies.fetchKey.mockImplementation(() => Promise.reject(new Error(SECRET)));
    const s = await sepolia(modules, pins()).open({ chainId: 11155111 });
    const r = await codeOf(s.encrypt(ENC));
    expect(r).toEqual({ code: 'BACKEND_UNAVAILABLE', message: 'could not read back the FHE key material in use' });
    expect(spies.encrypt).not.toHaveBeenCalled();
  });

  it.each([
    ['null', null],
    ['no crs', { publicKeyBytes: { id: PK_ID, bytes: PK } }],
    ['string bytes', served('abcd' as never, CRS)],
    ['empty bytes', served(new Uint8Array(0), CRS)],
  ])('a malformed read-back (%s) is refused and never encrypts', async (_n, bad) => {
    const { modules, spies } = await fake();
    spies.fetchKey.mockImplementation(() => Promise.resolve(bad));
    const s = await sepolia(modules, pins()).open({ chainId: 11155111 });
    expect((await codeOf(s.encrypt(ENC))).code).toBe('BACKEND_UNAVAILABLE');
    expect(spies.encrypt).not.toHaveBeenCalled();
  });

  it('is not used when nothing is pinned, on the local chain, or by decrypt-purpose sessions', async () => {
    const { modules, spies } = await fake();
    await (await sepolia(modules).open({ chainId: 11155111 })).decryptValue({ handle: HANDLE, contractAddress: ENC.contractAddress });
    await (await sepolia(modules, pins()).open({ chainId: 11155111, purpose: 'decrypt' })).decryptPublic(HANDLE);
    const local = createZamaSdkPort({ rpcUrls: { 31337: 'http://127.0.0.1:8545' }, runtime: 'cleartext', load: () => Promise.resolve(modules) });
    await (await local.open({ chainId: 31337 })).encrypt(ENC);
    expect(spies.fetchKey).not.toHaveBeenCalled();
  });
});

describe('K-1: the pinned key loader has a deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const never = (): Promise<never> => new Promise<never>(() => undefined);
  const OPEN = { chainId: 11155111 } as const;

  it('a never-resolving loader refuses the session within the deadline with fixed text, before any SDK config', async () => {
    const { modules, spies } = await fake();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const p = codeOf(sepolia(modules, pins({ load: never, loadTimeoutMs: 2_000 })).open(OPEN));
    await vi.advanceTimersByTimeAsync(1_999);
    let done = false;
    void p.then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toEqual({ code: 'BACKEND_UNAVAILABLE', message: 'loading the pinned FHE key material timed out' });
    expect(spies.createConfig).not.toHaveBeenCalled();
    expect(spies.make).not.toHaveBeenCalled();
  });

  it('defaults to DEFAULT_KEY_LOAD_TIMEOUT_MS', async () => {
    const { modules } = await fake();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const p = codeOf(sepolia(modules, pins({ load: never })).open(OPEN));
    await vi.advanceTimersByTimeAsync(DEFAULT_KEY_LOAD_TIMEOUT_MS);
    expect((await p).code).toBe('BACKEND_UNAVAILABLE');
    expect(DEFAULT_KEY_LOAD_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
  });

  it('a loader that answers in time is unaffected and leaves no timer behind', async () => {
    const { modules } = await fake();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await sepolia(modules, pins({ loadTimeoutMs: 5_000 })).open(OPEN);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a loader that fails or resolves after the deadline raises no unhandled rejection and is ignored', async () => {
    const seen: unknown[] = [];
    const h = (r: unknown): void => { seen.push(r); };
    process.on('unhandledRejection', h);
    try {
      const { modules, spies } = await fake();
      let reject: (e: unknown) => void = () => undefined;
      let resolve: (v: { publicKeyId: string; publicKey: Uint8Array; crsId: string; crs: Uint8Array }) => void = () => undefined;
      const slowFail = () => new Promise<never>((_r, j) => { reject = j; });
      const slowOk = () => new Promise<{ publicKeyId: string; publicKey: Uint8Array; crsId: string; crs: Uint8Array }>((r) => { resolve = r; });
      expect((await codeOf(sepolia(modules, pins({ load: slowFail, loadTimeoutMs: 5 })).open(OPEN))).message).toBe('loading the pinned FHE key material timed out');
      expect((await codeOf(sepolia(modules, pins({ load: slowOk, loadTimeoutMs: 5 })).open(OPEN))).message).toBe('loading the pinned FHE key material timed out');
      reject(new Error(SECRET));
      resolve({ publicKeyId: PK_ID, publicKey: PK, crsId: CRS_ID, crs: CRS });
      for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
      expect(seen).toEqual([]);
      expect(spies.createConfig).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', h);
    }
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, '100', null])('rejects the invalid loadTimeoutMs %s up front, before any load', (bad) => {
    const load = vi.fn();
    let err: unknown;
    try { createZamaSdkPort({ rpcUrls: {}, runtime: 'node', fheKey: { ...pins({ load }), loadTimeoutMs: bad as never } }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(CtError);
    expect((err as CtError).code).toBe('INVALID_INPUT');
    expect(load).not.toHaveBeenCalled();
  });
});

describe('K-1: only encrypting sessions need the FHE key (decrypt-purpose sessions never load or inject it)', () => {
  const STEALTH_KEY_HEX: Hex = `0x${'0a'.repeat(32)}`;

  it('with pins and a loader that rejects, a decrypt-purpose session still decrypts and the loader is never called', async () => {
    const { modules, spies } = await fake();
    const load = vi.fn(() => Promise.reject(new Error(SECRET)));
    const port = sepolia(modules, pins({ load }));
    const user = await port.open({ chainId: 11155111, stealthKey: STEALTH_KEY_HEX, purpose: 'decrypt' });
    await expect(user.decryptValue({ handle: HANDLE, contractAddress: ENC.contractAddress })).resolves.toBe(5n);
    const pub = await port.open({ chainId: 11155111, purpose: 'decrypt' });
    await expect(pub.decryptPublic(HANDLE)).resolves.toEqual({ cleartext: 6n, decryptionProof: '0x01' });
    expect(load).not.toHaveBeenCalled();
    // No key option at all: the SDK is not handed key material it will not use.
    expect(spies.make).toHaveBeenCalledTimes(2);
    for (const c of spies.make.mock.calls) expect(c).toEqual([]);
  });

  it('a decrypt-purpose session refuses to encrypt with a fixed BACKEND_UNAVAILABLE and never calls the SDK', async () => {
    const { modules, spies } = await fake();
    for (const fheKey of [undefined, pins()]) {
      const s = await sepolia(modules, fheKey).open({ chainId: 11155111, purpose: 'decrypt' });
      expect(await codeOf(s.encrypt(ENC))).toEqual({ code: 'BACKEND_UNAVAILABLE', message: 'session was opened for decryption only' });
    }
    expect(spies.encrypt).not.toHaveBeenCalled();
  });

  it('a decrypt-purpose session on the local chain does not encrypt either', async () => {
    const { modules, spies } = await fake();
    const port = createZamaSdkPort({ rpcUrls: { 31337: 'http://127.0.0.1:8545' }, runtime: 'cleartext', load: () => Promise.resolve(modules) });
    const s = await port.open({ chainId: 31337, purpose: 'decrypt' });
    expect((await codeOf(s.encrypt(ENC))).code).toBe('BACKEND_UNAVAILABLE');
    expect(spies.encrypt).not.toHaveBeenCalled();
  });

  it.each([['absent', undefined], ['encrypt', 'encrypt'], ['unknown value', 'bogus']] as const)(
    'purpose %s fails closed: the key is loaded and a loader failure refuses the session', async (_n, purpose) => {
      const { modules, spies } = await fake();
      const load = vi.fn(() => Promise.reject(new Error(SECRET)));
      const r = await codeOf(sepolia(modules, pins({ load })).open({ chainId: 11155111, ...(purpose === undefined ? {} : { purpose: purpose as 'encrypt' }) }));
      expect(r).toEqual({ code: 'BACKEND_UNAVAILABLE', message: 'could not load the pinned FHE key material' });
      expect(load).toHaveBeenCalledTimes(1);
      expect(spies.createConfig).not.toHaveBeenCalled();
    });

  it('an encrypt-purpose session still injects the verified key', async () => {
    const { modules, spies } = await fake();
    const s = await sepolia(modules, pins()).open({ chainId: 11155111, purpose: 'encrypt' });
    expect((spies.make.mock.calls[0]?.[0] as { fheEncryptionKey?: unknown }).fheEncryptionKey).toBeDefined();
    await expect(s.encrypt(ENC)).resolves.toEqual({ handle: HANDLE, inputProof: '0x00' });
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
    // The two gateway EIP-712 verifying contracts: they decide which domain the stealth key signs permits for and which
    // domain coprocessor and KMS signatures are checked against.
    ['verifyingContractAddressDecryption', other],
    ['verifyingContractAddressDecryption', undefined],
    ['verifyingContractAddressInputVerification', other],
    ['verifyingContractAddressInputVerification', undefined],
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
    ['verifyingContractAddressDecryption', other],
    ['verifyingContractAddressInputVerification', other],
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

  it('the manifest records the gateway verifying contracts of both chains exactly as the 3.7.1 presets do', async () => {
    const real = await import('@zama-fhe/sdk/chains');
    for (const [id, preset] of [['11155111', real.sepolia], ['31337', real.hardhat]] as const) {
      const g = CT1_MANIFEST.chains[id]?.gateway;
      expect(g?.decryption).toBe(preset.verifyingContractAddressDecryption);
      expect(g?.inputVerification).toBe(preset.verifyingContractAddressInputVerification);
    }
  });

  it.each(['decryption', 'inputVerification'] as const)('a manifest whose gateway.%s differs from the preset is MANIFEST_MISMATCH', async (field) => {
    const base = CT1_MANIFEST.chains['11155111'];
    if (base === undefined) throw new Error('fixture');
    const manifest = { ...CT1_MANIFEST, chains: { ...CT1_MANIFEST.chains, '11155111': { ...base, gateway: { ...base.gateway, [field]: other } } } };
    const { modules, spies } = await fake();
    const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', load: () => Promise.resolve(modules), manifest });
    expect((await codeOf(port.open({ chainId: 11155111 }))).code).toBe('MANIFEST_MISMATCH');
    expect(spies.createConfig).not.toHaveBeenCalled();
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

describe('R3-03: an open that the backend gave up on never derives a signer from the stealth key', () => {
  const STEALTH_KEY_HEX: Hex = `0x${'0a'.repeat(32)}`;
  const CANCELLED = { code: 'BACKEND_UNAVAILABLE', message: 'CT-1 SDK session open was cancelled' };
  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  };
  const untouched = (spies: Spies): void => {
    expect(spies.privateKeyToAccount).not.toHaveBeenCalled();
    expect(spies.createWalletClient).not.toHaveBeenCalled();
    expect(spies.createConfig).not.toHaveBeenCalled();
  };

  it('a signal that is already aborted refuses with fixed text, before the SDK is even loaded', async () => {
    const { modules, spies } = await fake();
    const load = vi.fn(() => Promise.resolve(modules));
    const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', load });
    const err = await codeOf(port.open({ chainId: 11155111, stealthKey: STEALTH_KEY_HEX, purpose: 'decrypt', signal: AbortSignal.abort() }));
    expect(err).toEqual(CANCELLED);
    expect(err.message).not.toContain(STEALTH_KEY_HEX.slice(2));
    expect(load).not.toHaveBeenCalled();
    untouched(spies);
  });

  it('an abort while the SDK modules load refuses afterwards: no account, no wallet client, no pinned key load', async () => {
    const { modules, spies } = await fake();
    const gate = deferred<ZamaSdkModules>();
    const keyLoader = vi.fn(() => Promise.resolve({ publicKeyId: PK_ID, publicKey: PK, crsId: CRS_ID, crs: CRS }));
    const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', load: () => gate.promise, fheKey: pins({ load: keyLoader }) });
    const c = new AbortController();
    const p = codeOf(port.open({ chainId: 11155111, stealthKey: STEALTH_KEY_HEX, purpose: 'encrypt', signal: c.signal }));
    c.abort();
    gate.resolve(modules);
    expect(await p).toEqual(CANCELLED);
    expect(keyLoader).not.toHaveBeenCalled(); // the ~50 MB read and hash is not started for an open nobody waits for
    untouched(spies);
  });

  it('an abort while the SDK modules load of a decrypt session refuses afterwards and builds no account', async () => {
    const { modules, spies } = await fake();
    const gate = deferred<ZamaSdkModules>();
    const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', load: () => gate.promise });
    const c = new AbortController();
    const p = codeOf(port.open({ chainId: 11155111, stealthKey: STEALTH_KEY_HEX, purpose: 'decrypt', signal: c.signal }));
    c.abort();
    gate.resolve(modules);
    expect(await p).toEqual(CANCELLED);
    untouched(spies);
  });

  it('an abort while the pinned key loads refuses afterwards and builds no account or wallet client', async () => {
    const { modules, spies } = await fake();
    const gate = deferred<{ publicKeyId: string; publicKey: Uint8Array; crsId: string; crs: Uint8Array }>();
    const port = sepolia(modules, pins({ load: () => gate.promise }));
    const c = new AbortController();
    const p = codeOf(port.open({ chainId: 11155111, stealthKey: STEALTH_KEY_HEX, purpose: 'encrypt', signal: c.signal }));
    await Promise.resolve();
    c.abort();
    gate.resolve({ publicKeyId: PK_ID, publicKey: PK, crsId: CRS_ID, crs: CRS });
    expect(await p).toEqual(CANCELLED);
    untouched(spies);
  });

  it('a live signal changes nothing: the account is derived from the stealth key and the session works', async () => {
    const { modules, spies } = await fake();
    const c = new AbortController();
    const s = await sepolia(modules, pins()).open({ chainId: 11155111, stealthKey: STEALTH_KEY_HEX, purpose: 'encrypt', signal: c.signal });
    expect(spies.privateKeyToAccount).toHaveBeenCalledWith(STEALTH_KEY_HEX);
    expect(spies.createWalletClient).toHaveBeenCalledTimes(1);
    await expect(s.encrypt(ENC)).resolves.toEqual({ handle: HANDLE, inputProof: '0x00' });
  });

  it('no signal at all behaves as before', async () => {
    const { modules, spies } = await fake();
    await sepolia(modules).open({ chainId: 11155111, stealthKey: STEALTH_KEY_HEX, purpose: 'decrypt' });
    expect(spies.privateKeyToAccount).toHaveBeenCalledWith(STEALTH_KEY_HEX);
  });
});
