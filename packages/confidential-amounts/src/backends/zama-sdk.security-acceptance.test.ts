import { describe, expect, it } from 'vitest';
import { CtError } from '../errors.js';
import { STEALTH_KEY } from '../fixtures.testutil.js';
import { SessionAuthority } from '../qualification/authority.js';
import { GuardedZamaPort } from '../qualification/composition.js';
import { createZamaSdkPort, type ZamaRelayerPins, type ZamaSdkModules } from './zama-sdk.js';
import { fakeChains } from './zama.testutil.js';

const CHAIN_ID = 11155111;
const RPC_URL = 'https://rpc.example.test';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function suppliedPins() {
  return {
    fheEncryptionKey: {
      publicKeyBytes: { id: 'reviewed-key', bytes: new Uint8Array([1, 2, 3, 4]) },
      crsBytes: { id: 'reviewed-crs', capacity: 2048 as const, bytes: new Uint8Array([5, 6, 7, 8]) },
      metadata: { chainId: CHAIN_ID, relayerUrl: 'https://relayer.testnet.zama.org' },
    },
    moduleVersions: { tfhe: '1.5.3' as '1.5.3' | '1.6.2', kms: '0.13.10' as const, checkCompatibility: 'throw' as const },
    timeout: 1000,
  };
}

/** Fakes only the external modules. The real adapter and optional real authority/guard compose below. */
function modulesFixture() {
  const observed = { constructed: 0, keyConversions: 0, terminated: 0, pins: [] as (ZamaRelayerPins | undefined)[] };
  const modules = {
    sdk: {
      MemoryStorage: class {},
      ZamaSDK: class {
        public constructor() {
          observed.constructed++;
          return {
            encrypt: () => Promise.resolve({ encryptedValues: [], inputProof: '0x' }),
            decryption: {
              decryptValues: () => Promise.resolve({}),
              decryptPublicValues: () => Promise.resolve({ clearValues: {}, decryptionProof: '0x' }),
            },
            terminate: () => { observed.terminated++; },
          };
        }
      },
    },
    adapter: { createConfig: (config: unknown) => config },
    chains: fakeChains(),
    relayer: { make: (pins: ZamaRelayerPins | undefined) => { observed.pins.push(pins); return { type: 'fake' }; } },
    viem: {
      defineChain: (chain: unknown) => chain,
      http: () => () => ({ request: () => Promise.reject(new Error('unexpected RPC')) }),
      custom: (provider: unknown) => provider,
      createPublicClient: (config: unknown) => config,
      createWalletClient: (config: unknown) => config,
    },
    accounts: {
      privateKeyToAccount: () => {
        observed.keyConversions++;
        return { address: '0x0000000000000000000000000000000000000001', signTypedData: () => Promise.resolve('0x') };
      },
      generatePrivateKey: () => STEALTH_KEY,
      toAccount: (account: unknown) => account,
    },
  } as unknown as ZamaSdkModules;
  return { modules, observed };
}

const pinMutations: { name: string; mutate: (pins: ReturnType<typeof suppliedPins>) => void }[] = [
  { name: 'public-key bytes', mutate: (p) => { p.fheEncryptionKey.publicKeyBytes.bytes.fill(0xff); } },
  { name: 'public-key identifier', mutate: (p) => { p.fheEncryptionKey.publicKeyBytes.id = 'substituted-key'; } },
  { name: 'CRS bytes', mutate: (p) => { p.fheEncryptionKey.crsBytes.bytes.fill(0xee); } },
  { name: 'CRS identifier', mutate: (p) => { p.fheEncryptionKey.crsBytes.id = 'substituted-crs'; } },
  { name: 'key chain binding', mutate: (p) => { p.fheEncryptionKey.metadata.chainId = 1; } },
  { name: 'key relayer binding', mutate: (p) => { p.fheEncryptionKey.metadata.relayerUrl = 'https://other.example.test'; } },
  { name: 'WASM module selection', mutate: (p) => { p.moduleVersions.tfhe = '1.6.2'; } },
  { name: 'request deadline', mutate: (p) => { p.timeout = 600_000; } },
];

describe('FHE SDK boundary: supplied configuration stays bound to its open operation', () => {
  it.each(pinMutations)('retains the original $name while the module loader is pending', async ({ mutate }) => {
    const { modules, observed } = modulesFixture();
    const loader = deferred<ZamaSdkModules>();
    const pins = suppliedPins();
    const expected = structuredClone(pins);
    const port = createZamaSdkPort({ rpcUrls: { [CHAIN_ID]: RPC_URL }, runtime: 'node', relayer: pins, load: () => loader.promise });

    const opening = port.open({ chainId: CHAIN_ID, stealthKey: STEALTH_KEY });
    mutate(pins);
    loader.resolve(modules);
    const session = await opening;
    try {
      expect(observed.pins).toEqual([expected]);
      expect(observed.constructed).toBe(1);
    } finally {
      session.close();
    }
  });

  it('does not give an SDK session write access to the caller-owned verified key or CRS', async () => {
    const { modules, observed } = modulesFixture();
    const pins = suppliedPins();
    const expected = structuredClone(pins);
    const port = createZamaSdkPort({ rpcUrls: { [CHAIN_ID]: RPC_URL }, runtime: 'node', relayer: pins, load: () => Promise.resolve(modules) });
    const first = await port.open({ chainId: CHAIN_ID, stealthKey: STEALTH_KEY });
    try {
      const received = observed.pins[0]?.fheEncryptionKey;
      expect(received).toBeDefined();
      received!.publicKeyBytes.bytes.fill(0xff);
      received!.crsBytes.bytes.fill(0xee);
      expect(pins).toEqual(expected);
    } finally {
      first.close();
    }
    const second = await port.open({ chainId: CHAIN_ID, stealthKey: STEALTH_KEY });
    try {
      expect(observed.pins[1]).toEqual(expected);
    } finally {
      second.close();
    }
  });

  it('uses the same runtime that passed the Sepolia cleartext guard even with a changing accessor', async () => {
    const { modules, observed } = modulesFixture();
    let runtimeReads = 0;
    const loaded: string[] = [];
    const port = createZamaSdkPort({
      rpcUrls: { [CHAIN_ID]: RPC_URL },
      get runtime() { return ++runtimeReads === 1 ? 'node' : 'cleartext'; },
      load: (runtime) => { loaded.push(runtime); return Promise.resolve(modules); },
    });
    const session = await port.open({ chainId: CHAIN_ID });
    try {
      expect(loaded).toEqual(['node']);
      expect(runtimeReads).toBe(1);
      expect(observed.constructed).toBe(1);
    } finally {
      session.close();
    }
  });

  it('redacts a throwing runtime accessor before loading or using a stealth key', async () => {
    const { modules, observed } = modulesFixture();
    let loads = 0;
    const port = createZamaSdkPort({
      rpcUrls: { [CHAIN_ID]: RPC_URL },
      get runtime(): 'node' { throw new Error('secret-runtime-accessor-content'); },
      load: () => { loads++; return Promise.resolve(modules); },
    });
    await expect(port.open({ chainId: CHAIN_ID, stealthKey: STEALTH_KEY })).rejects.toMatchObject({
      code: 'BACKEND_UNAVAILABLE', message: 'could not start a CT-1 SDK session',
    });
    expect(loads).toBe(0);
    expect(observed.keyConversions).toBe(0);
  });

  it('redacts a throwing supplied-key byte accessor without handing it to the SDK', async () => {
    const { modules, observed } = modulesFixture();
    const pins = suppliedPins();
    Object.defineProperty(pins.fheEncryptionKey.publicKeyBytes, 'bytes', {
      get: () => { throw new Error('secret-key-accessor-content'); },
    });
    const port = createZamaSdkPort({ rpcUrls: { [CHAIN_ID]: RPC_URL }, runtime: 'node', relayer: pins, load: () => Promise.resolve(modules) });
    await expect(port.open({ chainId: CHAIN_ID, stealthKey: STEALTH_KEY })).rejects.toMatchObject({
      code: 'BACKEND_UNAVAILABLE', message: 'could not start a CT-1 SDK session',
    });
    expect(observed.pins).toEqual([]);
    expect(observed.keyConversions).toBe(0);
  });
});

describe('FHE SDK boundary: revoked authority cannot start a late SDK instance', () => {
  it('refuses an already revoked open before invoking the module loader', async () => {
    const { modules, observed } = modulesFixture();
    let loads = 0;
    const port = createZamaSdkPort({
      rpcUrls: { [CHAIN_ID]: RPC_URL }, runtime: 'node',
      load: () => { loads++; return Promise.resolve(modules); },
    });
    const opening = port.open({
      chainId: CHAIN_ID, stealthKey: STEALTH_KEY,
      fence: () => { throw new CtError('SESSION_LOCKED', 'session is locked'); },
    });
    await expect(opening).rejects.toMatchObject({ code: 'SESSION_LOCKED' });
    expect(loads).toBe(0);
    expect(observed.keyConversions).toBe(0);
    expect(observed.constructed).toBe(0);
  });

  it('rechecks revocation after a deferred module load and before using the stealth key', async () => {
    const { modules, observed } = modulesFixture();
    const loader = deferred<ZamaSdkModules>();
    let allowed = true;
    const port = createZamaSdkPort({ rpcUrls: { [CHAIN_ID]: RPC_URL }, runtime: 'web', load: () => loader.promise });
    const opening = port.open({
      chainId: CHAIN_ID, stealthKey: STEALTH_KEY,
      fence: () => { if (!allowed) throw new CtError('CANCELLED', 'operation cancelled'); },
    });
    allowed = false;
    loader.resolve(modules);
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(observed.keyConversions).toBe(0);
    expect(observed.constructed).toBe(0);
  });

  it('composes the real guard and SDK adapter: lock during load creates no stale SDK after rejection', async () => {
    const { modules, observed } = modulesFixture();
    const loader = deferred<ZamaSdkModules>();
    const started = deferred<void>();
    const authority = new SessionAuthority({ maxQueued: 1, deadlineMs: 5000 });
    authority.unlock();
    const raw = createZamaSdkPort({
      rpcUrls: { [CHAIN_ID]: RPC_URL }, runtime: 'web',
      load: () => { started.resolve(); return loader.promise; },
    });
    const guarded = new GuardedZamaPort({ inner: raw, authority, chainId: CHAIN_ID, requestTimeoutMs: 1000, kind: 'user-decrypt' });
    const outcome = guarded.open({ chainId: CHAIN_ID, stealthKey: STEALTH_KEY }).then(
      (session) => { session.close(); return 'unexpected-open'; },
      (error: unknown) => error,
    );
    try {
      await started.promise;
      authority.lock();
      expect(await outcome).toMatchObject({ code: 'SESSION_LOCKED' });
      loader.resolve(modules);
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(observed.keyConversions).toBe(0);
      expect(observed.constructed).toBe(0);
      expect(authority.stats().active).toBe(0);
    } finally {
      loader.resolve(modules);
      authority.lock();
    }
  });

  it('still allows a current authorized session and closes it normally', async () => {
    const { modules, observed } = modulesFixture();
    const port = createZamaSdkPort({ rpcUrls: { [CHAIN_ID]: RPC_URL }, runtime: 'node', load: () => Promise.resolve(modules) });
    const session = await port.open({ chainId: CHAIN_ID, stealthKey: STEALTH_KEY, fence: () => undefined });
    session.close();
    expect(observed.keyConversions).toBe(1);
    expect(observed.constructed).toBe(1);
    expect(observed.terminated).toBe(1);
  });
});
