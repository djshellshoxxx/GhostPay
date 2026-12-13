/**
 * SA-05 regression (audit 2026-12-09; was the failing-first repro): `assertKeyPin` refuses FHE module versions other than `ZAMA_SDK_PROVENANCE` (P13-29), but
 * `createZamaSdkPort` forwards `relayer.moduleVersions` to the SDK unchecked. Its public type even admits tfhe `1.6.2`,
 * and at runtime any string passes, including the prerelease modules `@fhevm/sdk` 0.13.2 also bundles
 * (`tfhe/v1.6.0-dev`, `tkms/v0.13.20-0`). A direct port user (the port is exported from the package entry) can therefore
 * select WASM that no provenance pin covers. Synthetic fixtures; fake SDK modules; no network.
 * Command: npx --no -- vitest run src/backends/regression.audit-SA-05.test.ts --coverage=false
 */
import { describe, expect, it } from 'vitest';
import { CtError } from '../errors.js';
import { fakeChains } from './zama.testutil.js';
import { createZamaSdkPort, type ZamaRelayerPins, type ZamaSdkModules } from './zama-sdk.js';

function modules(made: unknown[]): ZamaSdkModules {
  const zama = {
    encrypt: () => Promise.reject(new Error('unused')),
    decryption: { decryptValues: () => Promise.resolve({}), decryptPublicValues: () => Promise.reject(new Error('unused')) },
    relayer: { fetchFheEncryptionKeyBytes: () => Promise.reject(new Error('unused')) },
    terminate: () => undefined,
  };
  return {
    sdk: { MemoryStorage: class {}, ZamaSDK: class { public constructor() { return zama; } }, cleartext: () => ({}) },
    adapter: { createConfig: (c: unknown) => c },
    chains: fakeChains(),
    relayer: {
      make: (o?: unknown) => {
        made.push(o);
        return { type: 'fake' };
      },
    },
    viem: { defineChain: (c: unknown) => c, http: () => ({}), createPublicClient: () => ({}), createWalletClient: () => ({}) },
    accounts: { privateKeyToAccount: (k: string) => ({ key: k }), generatePrivateKey: () => '0xgenerated' },
  } as unknown as ZamaSdkModules;
}

const UNPINNED: readonly { tfhe: string; kms: string }[] = [
  { tfhe: '1.6.2', kms: '0.13.10' },
  { tfhe: '1.6.0-dev', kms: '0.13.20-0' },
];

describe('SA-05 regression: createZamaSdkPort enforces the pinned WASM module versions', () => {
  for (const v of UNPINNED) {
    it(`refuses moduleVersions tfhe ${v.tfhe} / kms ${v.kms} before the SDK is configured`, async () => {
      const made: unknown[] = [];
      const relayer = { moduleVersions: { ...v, checkCompatibility: 'throw' } } as unknown as ZamaRelayerPins;
      const port = createZamaSdkPort({ rpcUrls: { 11155111: 'http://rpc.invalid' }, runtime: 'node', load: () => Promise.resolve(modules(made)), relayer });
      let caught: unknown;
      try {
        (await port.open({ chainId: 11155111, purpose: 'decrypt' })).close();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(CtError);
      expect((caught as CtError).code).toBe('INVALID_INPUT');
      expect(made).toEqual([]);
    });
  }
});
