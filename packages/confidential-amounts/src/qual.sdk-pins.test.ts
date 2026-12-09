/**
 * P13-21 qualification properties for the SDK port key and preset controls (P13-18, P13-25): the chain preset must
 * equal the pinned manifest field by field, a verified key must name this chain and relayer, encrypt fails closed
 * without a key off the local chain, decrypt-purpose sessions carry no key and refuse to encrypt, and the key the SDK
 * reports in use must equal the verified bytes (read back once per session; a failed read-back is not remembered).
 * Each property compares `createZamaSdkPort` with an independent oracle written here. Fake SDK modules only: no key
 * download, relayer or RPC.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Hex } from 'viem';
import { CtError } from './errors.js';
import { CT1_MANIFEST } from './manifest.js';
import { MAX_FHE_ARTIFACT_BYTES, type VerifiedFheKey } from './backends/zama-artifacts.js';
import { createZamaSdkPort, type ZamaRelayerPins, type ZamaSdkModules } from './backends/zama-sdk.js';
import { presetFor } from './backends/zama.testutil.js';
import { QUAL_SEED, qualAssertAsync, qualRuns } from './qual.testutil.js';

const RELAYER = 'https://relayer.testnet.zama.org';
const HANDLE: Hex = `0x${'ab'.repeat(32)}`;
const ENC = { contractAddress: `0x${'11'.repeat(20)}` as const, userAddress: `0x${'22'.repeat(20)}` as const, value: 5n };
const CHAINS = [31337, 11155111] as const;
type Chain = (typeof CHAINS)[number];
const entryOf = (c: Chain) => CT1_MANIFEST.chains[String(c)]!;

interface Calls {
  account: number;
  fetchKey: number;
  encrypt: number;
  make: unknown[];
}

function fakeModules(chains: { sepolia: unknown; hardhat: unknown }, readback: () => Promise<unknown>): { modules: ZamaSdkModules; calls: Calls } {
  const calls: Calls = { account: 0, fetchKey: 0, encrypt: 0, make: [] };
  const zama = {
    encrypt: () => {
      calls.encrypt++;
      return Promise.resolve({ encryptedValues: [HANDLE], inputProof: '0x00' });
    },
    decryption: { decryptValues: () => Promise.resolve({}), decryptPublicValues: () => Promise.resolve({ clearValues: {}, decryptionProof: '0x' }) },
    relayer: {
      fetchFheEncryptionKeyBytes: () => {
        calls.fetchKey++;
        return readback();
      },
    },
    terminate: () => undefined,
  };
  const modules = {
    sdk: { MemoryStorage: class {}, ZamaSDK: class { public constructor() { return zama; } }, cleartext: () => ({}) },
    adapter: { createConfig: (c: unknown) => c },
    chains,
    relayer: {
      make: (o?: unknown) => {
        calls.make.push(o);
        return {};
      },
    },
    viem: { defineChain: (c: unknown) => c, http: () => ({}), createPublicClient: () => ({}), createWalletClient: () => ({}) },
    accounts: {
      privateKeyToAccount: (k: string) => {
        calls.account++;
        return { key: k };
      },
      generatePrivateKey: () => '0xgenerated',
    },
  } as unknown as ZamaSdkModules;
  return { modules, calls };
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

const RUNS = qualRuns(200);
/** Outcomes seen per property: each documented outcome must occur, or the property proved nothing about it. */
const seenOutcomes = new Map<string, Set<string>>();
const saw = (tag: string, o: string): void => {
  const s = seenOutcomes.get(tag) ?? new Set<string>();
  seenOutcomes.set(tag, s);
  s.add(o);
};

describe('P13-21 SDK chain preset vs pinned manifest (P13-18): qualification property', () => {
  const ADDRESS_FIELDS = [
    ['aclContractAddress', 'acl'],
    ['kmsContractAddress', 'kmsVerifier'],
    ['inputVerifierContractAddress', 'inputVerifier'],
    ['registryAddress', 'wrappersRegistry'],
    ['verifyingContractAddressDecryption', 'decryption'],
    ['verifyingContractAddressInputVerification', 'inputVerification'],
    ['executorAddress', 'coprocessor'],
  ] as const;
  const addrVariant = fc.oneof(
    { weight: 6, arbitrary: fc.constant<{ kind: string; other?: string }>({ kind: 'keep' }) },
    { weight: 2, arbitrary: fc.constant({ kind: 'upper' }) },
    { weight: 1, arbitrary: fc.uint8Array({ minLength: 20, maxLength: 20 }).map((b) => ({ kind: 'other', other: `0x${Buffer.from(b).toString('hex')}` })) },
    { weight: 1, arbitrary: fc.constantFrom({ kind: 'absent' }, { kind: 'null' }, { kind: 'number' }) },
  );
  const idVariant = fc.oneof({ weight: 6, arbitrary: fc.constant('keep') }, { weight: 1, arbitrary: fc.constantFrom('plus1', 'string', 'absent') });

  /** Oracle normal form: absent or null is null, a string compares case-insensitively, anything else never matches. */
  const norm = (v: unknown): string | null => (v === undefined || v === null ? null : typeof v === 'string' ? v.toLowerCase() : '\0bad');

  it('opens exactly when every compared preset field equals the manifest; otherwise MANIFEST_MISMATCH before any signer exists', async () => {
    await qualAssertAsync(
      'sdk.preset-vs-manifest-oracle',
      fc.asyncProperty(
        fc.constantFrom(...CHAINS),
        idVariant,
        idVariant,
        fc.array(addrVariant, { minLength: ADDRESS_FIELDS.length, maxLength: ADDRESS_FIELDS.length }),
        fc.oneof({ weight: 30, arbitrary: fc.constant<unknown>('object') }, { weight: 1, arbitrary: fc.constantFrom<unknown>(null, undefined, 'preset', 7) }),
        async (chainId, idV, gwV, addrV, whole) => {
          const entry = entryOf(chainId);
          const preset: Record<string, unknown> = { ...presetFor(entry) };
          const idMut = (k: string, v: string): void => {
            const n = preset[k] as number;
            if (v === 'plus1') preset[k] = n + 1;
            else if (v === 'string') preset[k] = String(n);
            else if (v === 'absent') delete preset[k];
          };
          idMut('id', idV);
          idMut('gatewayChainId', gwV);
          ADDRESS_FIELDS.forEach(([k], i) => {
            const v = addrV[i]!;
            const cur = preset[k];
            if (v.kind === 'upper' && typeof cur === 'string') preset[k] = `0x${cur.slice(2).toUpperCase()}`;
            else if (v.kind === 'other') preset[k] = v.other;
            else if (v.kind === 'absent') delete preset[k];
            else if (v.kind === 'null') preset[k] = null;
            else if (v.kind === 'number') preset[k] = 1;
          });
          const given: unknown = whole === 'object' ? preset : whole;
          const p: Record<string, unknown> = typeof given === 'object' && given !== null ? (given as Record<string, unknown>) : {};
          const m = { ...entry.protocol, ...entry.gateway } as Record<string, unknown>;
          const want =
            p['id'] === chainId &&
            p['gatewayChainId'] === entry.gatewayChainId &&
            ADDRESS_FIELDS.every(([k, mk]) => (k === 'executorAddress' && chainId !== 31337) || norm(p[k]) === norm(m[mk]));
          const chains = chainId === 31337 ? { sepolia: {}, hardhat: given } : { sepolia: given, hardhat: {} };
          const { modules, calls } = fakeModules(chains, () => Promise.resolve({}));
          const port = createZamaSdkPort({ rpcUrls: { [chainId]: 'http://rpc.invalid' }, runtime: 'node', load: () => Promise.resolve(modules) });
          const got = await outcomeAsync(port.open({ chainId, purpose: 'decrypt' }));
          expect(got).toBe(want ? 'ok' : 'MANIFEST_MISMATCH');
          saw('preset', got);
          expect(calls.account).toBe(want ? 1 : 0);
        },
      ),
      { seed: QUAL_SEED, numRuns: RUNS },
    );
    expect([...(seenOutcomes.get('preset') ?? [])].sort()).toEqual(['MANIFEST_MISMATCH', 'ok']);
  });
});

describe('P13-21 key pins, purposes and key read-back (P13-18, P13-25): qualification property', () => {
  const READBACKS = ['same', 'same', 'same', 'pk-flip', 'crs-flip', 'pk-trunc', 'crs-extend', 'swap', 'pk-empty', 'crs-not-bytes', 'missing', 'throws', 'not-object'] as const;
  const keyArb = fc.record({
    metaChain: fc.oneof({ weight: 4, arbitrary: fc.constant<number | 'same'>('same') }, { weight: 1, arbitrary: fc.constantFrom<number | 'same'>(31337, 11155111, 1) }),
    metaRelayer: fc.oneof({ weight: 4, arbitrary: fc.constant('same') }, { weight: 1, arbitrary: fc.constantFrom(RELAYER, '', 'https://other.invalid') }),
    pk: fc.uint8Array({ minLength: 1, maxLength: 64 }),
    crs: fc.uint8Array({ minLength: 1, maxLength: 48 }),
  });
  const shapeOk = (b: unknown): boolean => b instanceof Uint8Array && b.byteLength > 0 && b.byteLength <= MAX_FHE_ARTIFACT_BYTES;
  const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

  it('open, encrypt and read-back outcomes equal the oracle for every chain, runtime, purpose, key and read-back', async () => {
    await qualAssertAsync(
      'sdk.key-pin-and-readback-oracle',
      fc.asyncProperty(
        fc.constantFrom(...CHAINS),
        fc.constantFrom<'node' | 'web' | 'cleartext'>('node', 'web', 'cleartext'),
        fc.constantFrom<string | undefined>(undefined, 'encrypt', 'decrypt', 'other'),
        fc.oneof({ weight: 1, arbitrary: fc.constant(undefined) }, { weight: 4, arbitrary: keyArb }),
        fc.constantFrom(...READBACKS),
        fc.nat(),
        fc.boolean(),
        async (chainId, runtime, purpose, k, rb, pos, mutateCallerAfterOpen) => {
          const entry = entryOf(chainId);
          const pkOrig = k?.pk.slice();
          const crsOrig = k?.crs.slice();
          const key: VerifiedFheKey | undefined =
            k === undefined
              ? undefined
              : {
                  publicKeyBytes: { id: 'pk', bytes: k.pk },
                  crsBytes: { id: 'crs', capacity: 2048, bytes: k.crs },
                  metadata: { chainId: k.metaChain === 'same' ? chainId : k.metaChain, relayerUrl: k.metaRelayer === 'same' ? entry.relayerUrl : k.metaRelayer },
                };
          // What the SDK reports in use, built from the bytes as they were when the key was pinned.
          const readback = (): Promise<unknown> => {
            const pk = pkOrig?.slice() ?? new Uint8Array([1]);
            const crs = crsOrig?.slice() ?? new Uint8Array([2]);
            const flip = (b: Uint8Array): Uint8Array => {
              b[pos % b.length] = (b[pos % b.length]! + 1) & 0xff;
              return b;
            };
            switch (rb) {
              case 'throws':
                return Promise.reject(new Error('relayer down'));
              case 'not-object':
                return Promise.resolve('bytes');
              case 'missing':
                return Promise.resolve({ publicKeyBytes: { bytes: pk } });
              case 'pk-flip':
                return Promise.resolve({ publicKeyBytes: { bytes: flip(pk) }, crsBytes: { bytes: crs } });
              case 'crs-flip':
                return Promise.resolve({ publicKeyBytes: { bytes: pk }, crsBytes: { bytes: flip(crs) } });
              case 'pk-trunc':
                return Promise.resolve({ publicKeyBytes: { bytes: pk.slice(0, pk.length - 1) }, crsBytes: { bytes: crs } });
              case 'crs-extend':
                return Promise.resolve({ publicKeyBytes: { bytes: pk }, crsBytes: { bytes: Uint8Array.from([...crs, 0]) } });
              case 'swap':
                return Promise.resolve({ publicKeyBytes: { bytes: crs }, crsBytes: { bytes: pk } });
              case 'pk-empty':
                return Promise.resolve({ publicKeyBytes: { bytes: new Uint8Array(0) }, crsBytes: { bytes: crs } });
              case 'crs-not-bytes':
                return Promise.resolve({ publicKeyBytes: { bytes: pk }, crsBytes: { bytes: Array.from(crs) } });
              default:
                return Promise.resolve({ publicKeyBytes: { id: 'pk', bytes: pk }, crsBytes: { id: 'crs', capacity: 2048, bytes: crs } });
            }
          };
          const { modules, calls } = fakeModules({ sepolia: presetFor(entryOf(11155111)), hardhat: presetFor(entryOf(31337)) }, readback);
          const relayer: ZamaRelayerPins | undefined = key === undefined ? undefined : { fheEncryptionKey: key };
          const port = createZamaSdkPort({
            rpcUrls: { [chainId]: 'http://rpc.invalid' },
            runtime,
            load: () => Promise.resolve(modules),
            ...(relayer === undefined ? {} : { relayer }),
          });

          // ---- oracle: open
          const decryptOnly = purpose === 'decrypt';
          let wantOpen = 'ok';
          if (runtime === 'cleartext' && chainId !== 31337) wantOpen = 'INVALID_INPUT';
          else if (key !== undefined && !decryptOnly && (key.metadata.chainId !== chainId || key.metadata.relayerUrl !== entry.relayerUrl)) wantOpen = 'ARTIFACT_MISMATCH';

          let session: Awaited<ReturnType<typeof port.open>> | undefined;
          const openArgs = purpose === undefined ? { chainId } : { chainId, purpose: purpose as 'encrypt' | 'decrypt' };
          const opened = await outcomeAsync(port.open(openArgs).then((s) => (session = s)));
          expect(opened).toBe(wantOpen);
          saw('open', opened);
          if (session === undefined) return;
          // The SDK relayer config never receives the key in a decrypt session, and otherwise receives fresh copies.
          const made = calls.make[0] as { fheEncryptionKey?: VerifiedFheKey } | undefined;
          if (decryptOnly || key === undefined) expect(made?.fheEncryptionKey).toBeUndefined();
          else {
            expect(made?.fheEncryptionKey?.publicKeyBytes.bytes).not.toBe(k!.pk);
            expect(same(made!.fheEncryptionKey!.publicKeyBytes.bytes, pkOrig!)).toBe(true);
            expect(same(made!.fheEncryptionKey!.crsBytes.bytes, crsOrig!)).toBe(true);
          }
          if (mutateCallerAfterOpen && k !== undefined) {
            k.pk[0] = (k.pk[0]! + 1) & 0xff;
            k.crs[0] = (k.crs[0]! + 1) & 0xff;
          }

          // ---- oracle: encrypt (twice per session)
          let wantEnc = 'ok';
          let readsPerFailure = 0;
          if (decryptOnly) wantEnc = 'BACKEND_UNAVAILABLE';
          else if (key === undefined) wantEnc = runtime !== 'cleartext' && chainId !== 31337 ? 'ARTIFACT_UNPINNED' : 'ok';
          else {
            readsPerFailure = 1;
            const r: unknown = await readback().then((x) => x, () => 'throws');
            const part = (x: unknown, f: string): unknown => (typeof x === 'object' && x !== null ? ((x as Record<string, unknown>)[f] as { bytes?: unknown } | undefined)?.bytes : undefined);
            const pk = part(r, 'publicKeyBytes');
            const crs = part(r, 'crsBytes');
            if (r === 'throws' || !shapeOk(pk) || !shapeOk(crs)) wantEnc = 'BACKEND_UNAVAILABLE';
            else if (!same(pk as Uint8Array, pkOrig!) || !same(crs as Uint8Array, crsOrig!)) wantEnc = 'ARTIFACT_MISMATCH';
          }
          const first = await outcomeAsync(session.encrypt(ENC));
          const second = await outcomeAsync(session.encrypt(ENC));
          expect([first, second]).toEqual([wantEnc, wantEnc]);
          saw('encrypt', first);
          // Read back once per session after a success; a failure is not remembered, so the next encrypt reads again.
          expect(calls.fetchKey).toBe(readsPerFailure === 0 ? 0 : wantEnc === 'ok' ? 1 : 2);
          expect(calls.encrypt).toBe(wantEnc === 'ok' ? 2 : 0);
          session.close();
        },
      ),
      { seed: QUAL_SEED, numRuns: RUNS },
    );
    expect([...(seenOutcomes.get('open') ?? [])].sort()).toEqual(['ARTIFACT_MISMATCH', 'INVALID_INPUT', 'ok']);
    expect([...(seenOutcomes.get('encrypt') ?? [])].sort()).toEqual(['ARTIFACT_MISMATCH', 'ARTIFACT_UNPINNED', 'BACKEND_UNAVAILABLE', 'ok']);
  });
});
