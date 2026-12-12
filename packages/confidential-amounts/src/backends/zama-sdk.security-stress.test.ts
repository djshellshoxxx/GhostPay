/**
 * 4 fixed seeds x 64 sessions: repeated ownership of supplied key/configuration graphs.
 * Only the adapter is real. Synthetic module/key bytes do NOT establish FHE key authenticity,
 * cryptographic correctness, browser workers, cached network-key safety or live relayer security.
 */
import { describe, expect, it } from 'vitest';
import { CtError } from '../errors.js';
import { PAYER, ROUTER, STEALTH_KEY } from '../fixtures.testutil.js';
import { createZamaSdkPort, type ZamaRelayerPins, type ZamaSdkModules } from './zama-sdk.js';
import { fakeChains } from './zama.testutil.js';

const CHAIN = 11155111;
const SEEDS = [0x504b1301, 0x504b1302, 0x504b1303, 0x504b1304];
const HANDLE = `0x${'ab'.repeat(32)}` as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function randomBytes(seed: number): (length: number) => Uint8Array<ArrayBuffer> {
  let state = seed >>> 0;
  return length => Uint8Array.from({ length }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 24;
  });
}

function suppliedPins() {
  return {
    fheEncryptionKey: {
      publicKeyBytes: { id: 'synthetic-key', bytes: new Uint8Array(16) },
      crsBytes: { id: 'synthetic-crs', capacity: 2048 as const, bytes: new Uint8Array(16) },
      metadata: { chainId: CHAIN, relayerUrl: 'https://relayer.testnet.zama.org' },
    },
    moduleVersions: { tfhe: '1.5.3' as '1.5.3' | '1.6.2', kms: '0.13.10' as const, checkCompatibility: 'throw' as const },
    timeout: 1000,
  };
}

function externalModules(value: bigint) {
  const observed = { constructed: 0, keyConversions: 0, terminated: 0, pins: [] as ZamaRelayerPins[] };
  const modules = {
    sdk: {
      MemoryStorage: class {},
      ZamaSDK: class {
        public constructor() {
          observed.constructed++;
          return {
            encrypt: () => Promise.resolve({ encryptedValues: [HANDLE], inputProof: '0xbeef' }),
            decryption: {
              decryptValues: () => Promise.resolve({ [HANDLE]: value }),
              decryptPublicValues: () => Promise.resolve({ clearValues: { [HANDLE]: value }, decryptionProof: '0xab' }),
            },
            // Models the SDK key cache holding the key this instance was configured with (P13-25c read-back).
            relayer: { fetchFheEncryptionKeyBytes: () => Promise.resolve(observed.pins.at(-1)?.fheEncryptionKey) },
            terminate: () => { observed.terminated++; },
          };
        }
      },
    },
    adapter: { createConfig: (config: unknown) => config },
    chains: fakeChains(),
    relayer: { make: (pins: ZamaRelayerPins) => { observed.pins.push(pins); return { type: 'synthetic' }; } },
    viem: {
      defineChain: (chain: unknown) => chain,
      http: () => () => ({ request: () => Promise.reject(new Error('network access is outside this fixture')) }),
      custom: (provider: unknown) => provider,
      createPublicClient: (config: unknown) => config,
      createWalletClient: (config: unknown) => config,
    },
    accounts: {
      privateKeyToAccount: () => {
        observed.keyConversions++;
        return { address: PAYER, signTypedData: () => Promise.resolve('0x') };
      },
      generatePrivateKey: () => STEALTH_KEY,
      toAccount: (account: unknown) => account,
    },
  } as unknown as ZamaSdkModules;
  return { modules, observed };
}

describe('P13 repeated supplied-pin ownership and revoked module loads', () => {
  it.each(SEEDS)('isolates 64 adapter sessions from caller and prior SDK writes, seed %i', async seed => {
    const bytes = randomBytes(seed);
    const pins = suppliedPins();
    let loader = deferred<ZamaSdkModules>();
    const loaded: string[] = [];
    const config = {
      rpcUrls: { [CHAIN]: 'https://rpc.example.test' },
      runtime: 'node' as 'node' | 'web',
      relayer: pins,
      load: (runtime: 'node' | 'web' | 'cleartext') => { loaded.push(runtime); return loader.promise; },
    };
    const port = createZamaSdkPort(config);
    const priorSdkKeys: NonNullable<ZamaRelayerPins['fheEncryptionKey']>[] = [];
    let successes = 0;
    let revocations = 0;
    for (let index = 0; index < 64; index++) {
      const expectedRuntime = index % 2 === 0 ? 'node' : 'web';
      config.runtime = expectedRuntime;
      pins.fheEncryptionKey.publicKeyBytes = { id: `pk-${String(seed)}-${String(index)}`, bytes: bytes(16 + index % 33) };
      pins.fheEncryptionKey.crsBytes = { id: `crs-${String(seed)}-${String(index)}`, bytes: bytes(24 + index % 41), capacity: 2048 };
      pins.fheEncryptionKey.metadata = { chainId: CHAIN, relayerUrl: 'https://relayer.testnet.zama.org' };
      pins.moduleVersions.tfhe = '1.5.3';
      pins.timeout = 500 + index;
      const expected = structuredClone(pins);
      const value = BigInt(seed) * 1000n + BigInt(index);
      const fixture = externalModules(value);
      loader = deferred<ZamaSdkModules>();
      const reason = index % 8 === 0 ? 'CANCELLED' : 'TIMEOUT';
      let revoked = false;
      const opening = port.open({
        chainId: CHAIN,
        stealthKey: STEALTH_KEY,
        fence: () => { if (revoked) throw new CtError(reason, 'synthetic revoked authority'); },
      });
      // Both caller mutation and a previously closed SDK writing its retained references happen
      // while this session's module load is suspended. Neither may rewrite this session's pins.
      config.runtime = expectedRuntime === 'node' ? 'web' : 'node';
      pins.fheEncryptionKey.publicKeyBytes.bytes.fill(0xff);
      pins.fheEncryptionKey.publicKeyBytes.id = 'changed-after-open';
      pins.fheEncryptionKey.crsBytes.bytes.fill(0xee);
      pins.fheEncryptionKey.crsBytes.id = 'changed-after-open';
      pins.fheEncryptionKey.metadata.chainId = 1;
      pins.fheEncryptionKey.metadata.relayerUrl = 'https://substituted.example.test';
      pins.moduleVersions.tfhe = '1.6.2';
      pins.timeout = 600_000;
      const callerAfterMutation = structuredClone(pins);
      for (const previous of priorSdkKeys) {
        previous.publicKeyBytes.bytes.fill(index);
        previous.crsBytes.bytes.fill(index ^ 0xff);
      }
      revoked = index % 4 === 0;
      loader.resolve(fixture.modules);
      expect(loaded[index]).toBe(expectedRuntime);
      if (revoked) {
        await expect(opening).rejects.toMatchObject({ code: reason });
        expect(fixture.observed).toEqual({ constructed: 0, keyConversions: 0, terminated: 0, pins: [] });
        revocations++;
        continue;
      }
      const session = await opening;
      try {
        expect(fixture.observed.pins).toEqual([expected]);
        const received = fixture.observed.pins[0]!.fheEncryptionKey!;
        expect(received.publicKeyBytes.bytes.buffer).not.toBe(pins.fheEncryptionKey.publicKeyBytes.bytes.buffer);
        expect(received.crsBytes.bytes.buffer).not.toBe(pins.fheEncryptionKey.crsBytes.bytes.buffer);
        for (const previous of priorSdkKeys) {
          expect(received.publicKeyBytes.bytes.buffer).not.toBe(previous.publicKeyBytes.bytes.buffer);
          expect(received.crsBytes.bytes.buffer).not.toBe(previous.crsBytes.bytes.buffer);
        }
        if (index % 3 === 0) expect(await session.encrypt({ contractAddress: ROUTER, userAddress: PAYER, value }))
          .toEqual({ handle: HANDLE, inputProof: '0xbeef' });
        else if (index % 3 === 1) expect(await session.decryptValue({ handle: HANDLE, contractAddress: ROUTER })).toBe(value);
        else expect(await session.decryptPublic(HANDLE)).toEqual({ cleartext: value, decryptionProof: '0xab' });
        received.publicKeyBytes.bytes.fill(0x77);
        received.crsBytes.bytes.fill(0x88);
        expect(pins).toEqual(callerAfterMutation);
        priorSdkKeys.push(received);
        successes++;
      } finally { session.close(); }
      expect(fixture.observed).toMatchObject({ constructed: 1, keyConversions: 1, terminated: 1 });
    }
    expect({ successes, revocations, loads: loaded.length }).toEqual({ successes: 48, revocations: 16, loads: 64 });
  }, 30_000);
});
