import type { Address, Hex } from 'viem';
import { CtError, requireInput, type CtErrorCode } from '../errors.js';
import { assertCtChain, CT1_MANIFEST, manifestForChain, type CtChainManifest, type CtManifest } from '../manifest.js';
import { MAX_FHE_ARTIFACT_BYTES, ZAMA_SDK_PROVENANCE, type VerifiedFheKey } from './zama-artifacts.js';
import type { ZamaRequestOptions, ZamaSdkPort, ZamaSession } from './zama.js';

/** Relayer options P13-07 sets (subset of `@zama-fhe/sdk` 3.7.1 `RelayerOptions`). */
export interface ZamaRelayerPins {
  /** Verified key and CRS (`loadVerifiedFheKey`); the SDK then never fetches `v2/keyurl` or the key URLs itself. */
  readonly fheEncryptionKey?: VerifiedFheKey;
  /** Pinned WASM module versions; `checkCompatibility: 'throw'` refuses a chain whose protocol needs another. */
  readonly moduleVersions?: { readonly tfhe: '1.5.3' | '1.6.2'; readonly kms: '0.13.10'; readonly checkCompatibility: 'throw' };
  /** Default bound for each relayer request (input proof, decryption), in ms. */
  readonly timeout?: number;
}
// No retry setting: `@zama-fhe/sdk` 3.7.1 forwards only `timeout` and `debug` from relayer options to requests, so
// `@fhevm/sdk`'s defaults apply (3 fetch retries on network errors; HTTP 429 throttling retried with Retry-After until
// the request timeout). P13-07 records this as Q-REQ-1 instead of claiming zero retries.

/**
 * Opaque relayer entry: produced by {@link ZamaSdkModules.relayer} `make` and `sdk.cleartext`, consumed by
 * `adapter.createConfig` (`@zama-fhe/sdk` `RelayerConfig`). This package never looks inside it.
 */
export type ZamaRelayerConfig = object;

/** The members of a `@zama-fhe/sdk` 3.7.1 `ZamaSDK` instance this package calls. */
export interface ZamaSdkInstance {
  /** Client-side encryption of one `euint64` input. */
  encrypt(
    p: { values: readonly { type: 'euint64'; value: bigint }[]; contractAddress: Address; userAddress: Address },
    o?: ZamaRequestOptions,
  ): Promise<{ encryptedValues: readonly Hex[]; inputProof: Hex }>;
  readonly decryption: {
    decryptValues(i: readonly { encryptedValue: Hex; contractAddress: Address }[], o?: ZamaRequestOptions): Promise<Readonly<Record<string, unknown>>>;
    decryptPublicValues(handles: readonly Hex[], o?: ZamaRequestOptions): Promise<{ clearValues: Readonly<Record<string, unknown>>; decryptionProof: Hex }>;
  };
  /** The single-chain relayer backend (`RelayerSDK`); its key read-back is served from the SDK's process-global key cache. */
  readonly relayer: { fetchFheEncryptionKeyBytes(): Promise<unknown> };
  /** Releases workers and key material. */
  terminate(): void;
}

/**
 * The subset of `@zama-fhe/sdk` 3.7.1 this package uses, loaded lazily (CT-SUP-1). Kept as a
 * function so that nothing from `@zama-fhe/*` is imported until a CT-1 session is opened.
 *
 * Declared structurally on purpose (P13-27): `@zama-fhe/sdk` is an optional dependency, so its types must not appear in
 * this package's published declarations (a consumer without it would fail to typecheck). The adapter itself is still
 * checked against the real SDK types (the internal `SdkModules`), and `loadZamaSdk` plus a compile-time assertion in
 * `zama-sdk.pins.test.ts` check that the real modules satisfy this type. Members use method syntax, so parameter types
 * are compared bivariantly: the SDK's own option types are deliberately not mirrored here.
 */
export interface ZamaSdkModules {
  /** `@zama-fhe/sdk` main entry. */
  readonly sdk: {
    readonly MemoryStorage: new () => object;
    readonly ZamaSDK: new (config: never) => ZamaSdkInstance;
    cleartext(): ZamaRelayerConfig;
  };
  /** `@zama-fhe/sdk/viem` adapter. */
  readonly adapter: { createConfig(params: never): object };
  /** `@zama-fhe/sdk/chains` presets (`FheChain` records; compared with the manifest at session open). */
  readonly chains: { readonly sepolia: { readonly id: number }; readonly hardhat: { readonly id: number } };
  /** Relayer factory for the chosen runtime. */
  readonly relayer: { make(options?: ZamaRelayerPins): ZamaRelayerConfig };
  /** viem core. */
  readonly viem: typeof import('viem');
  /** viem accounts. */
  readonly accounts: typeof import('viem/accounts');
}

/**
 * @internal The same modules typed by the real SDK declarations. Used only inside this file so every call the adapter
 * makes is checked against `@zama-fhe/sdk`; no exported declaration references it, so it stays out of `dist/*.d.ts`.
 */
interface SdkModules {
  readonly sdk: typeof import('@zama-fhe/sdk');
  readonly adapter: typeof import('@zama-fhe/sdk/viem');
  readonly chains: typeof import('@zama-fhe/sdk/chains');
  readonly relayer: { readonly make: (options?: ZamaRelayerPins) => import('@zama-fhe/sdk').RelayerConfig };
  readonly viem: typeof import('viem');
  readonly accounts: typeof import('viem/accounts');
}

/** Options of {@link createZamaSdkPort}. */
export interface ZamaSdkPortOptions {
  /** JSON-RPC URL per chain id (your own node; a public RPC sees your addresses). */
  readonly rpcUrls: Readonly<Record<number, string>>;
  /** `node` for Node.js, `web` for browsers, `cleartext` for the local Zama cleartext executor (31337 only). */
  readonly runtime: 'node' | 'web' | 'cleartext';
  /** Module loader. Default: dynamic `import()`s. Injectable for tests. */
  readonly load?: (runtime: 'node' | 'web' | 'cleartext') => Promise<ZamaSdkModules>;
  /** Manifest for the relayer origin and chain name (default {@link CT1_MANIFEST}); use the one given to `ZamaBackend`. */
  readonly manifest?: CtManifest;
  /**
   * P13-07 relayer pins (verified key, module versions, timeout). Outside the local chain 31337 an encrypting session
   * needs `fheEncryptionKey` (`loadVerifiedFheKey`): without it `encrypt` refuses with `ARTIFACT_UNPINNED`, so the SDK
   * never fetches a relayer-named key. Decryption does not use the key; decrypt-purpose sessions never receive it.
   */
  readonly relayer?: ZamaRelayerPins;
}

/**
 * Default loader: dynamic `import()` of the pinned SDK (3.7.1). Not executed unless a CT-1
 * session is opened, so the core bundle never contains `@zama-fhe/*`.
 */
export async function loadZamaSdk(runtime: 'node' | 'web' | 'cleartext'): Promise<ZamaSdkModules> {
  // Typed by the real SDK declarations and returned as the structural type: tsc fails here if the real modules stop
  // satisfying `ZamaSdkModules`.
  const real: SdkModules = await loadSdkModules(runtime);
  return real;
}

/** @internal The real modules, typed by the real SDK declarations. */
async function loadSdkModules(runtime: 'node' | 'web' | 'cleartext'): Promise<SdkModules> {
  const [sdk, adapter, chains, viem, accounts] = await Promise.all([
    import('@zama-fhe/sdk'),
    import('@zama-fhe/sdk/viem'),
    import('@zama-fhe/sdk/chains'),
    import('viem'),
    import('viem/accounts'),
  ]);
  if (runtime === 'node') {
    const m = await import('@zama-fhe/sdk/node');
    return { sdk, adapter, chains, viem, accounts, relayer: { make: (r) => m.node(relayerOptions(r)) } };
  }
  if (runtime === 'web') {
    const m = await import('@zama-fhe/sdk/web');
    return { sdk, adapter, chains, viem, accounts, relayer: { make: (r) => m.web(relayerOptions(r)) } };
  }
  return { sdk, adapter, chains, viem, accounts, relayer: { make: () => sdk.cleartext() } };
}

/**
 * @internal Maps {@link ZamaRelayerPins} to SDK relayer options. `debug` is forced off (it logs every round trip to the
 * console). The cast covers only the SDK's branded key types; the values are the verified bytes.
 */
export function relayerOptions(r: ZamaRelayerPins | undefined): Record<string, unknown> {
  const o: Record<string, unknown> = { debug: false };
  if (r?.fheEncryptionKey !== undefined) o['fheEncryptionKey'] = r.fheEncryptionKey;
  if (r?.moduleVersions !== undefined) o['moduleVersions'] = r.moduleVersions;
  if (r?.timeout !== undefined) o['timeout'] = r.timeout;
  return o;
}

/**
 * @internal Captures the supplied pin tuple before SDK loading. Byte arrays need their own copies: `readonly` and
 * frozen wrapper objects do not stop a caller or one SDK instance from changing the bytes used by another session.
 * The caller invokes this inside mapped() so accessor/copy failures cannot expose raw errors or key material.
 */
function snapshotRelayerPins(pins: ZamaRelayerPins | undefined, withKey: boolean): ZamaRelayerPins | undefined {
  if (pins === undefined) return undefined;
  const { fheEncryptionKey, moduleVersions, timeout } = pins;
  if (timeout !== undefined) {
    requireInput(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647, 'relayer timeout must be a positive integer ms');
  }
  if (moduleVersions !== undefined) {
    // Only the provenance-pinned WASM modules may be selected (P13-29); the SDK would otherwise load any version it
    // bundles, including prereleases no pin covers. Checked before load(), so a refusal never reaches the SDK.
    const { tfhe, kms, checkCompatibility } = moduleVersions;
    requireInput(
      tfhe === ZAMA_SDK_PROVENANCE.tfheWasm.version && kms === ZAMA_SDK_PROVENANCE.kmsWasm.version && checkCompatibility === 'throw',
      'module versions must match the pinned FHE WASM provenance',
    );
  }
  let key: VerifiedFheKey | undefined;
  // A decrypt-purpose session never receives the key: decryption does not use it (P13-25).
  if (fheEncryptionKey !== undefined && withKey) {
    const { publicKeyBytes, crsBytes, metadata } = fheEncryptionKey;
    const { id: publicKeyId, bytes: publicKey } = publicKeyBytes;
    const { id: crsId, capacity, bytes: crs } = crsBytes;
    const { relayerUrl, chainId } = metadata;
    key = {
      publicKeyBytes: { id: publicKeyId, bytes: copyBytes(publicKey) },
      crsBytes: { id: crsId, capacity, bytes: copyBytes(crs) },
      metadata: { relayerUrl, chainId },
    };
  }
  return {
    ...(key === undefined ? {} : { fheEncryptionKey: key }),
    ...(moduleVersions === undefined ? {} : {
      moduleVersions: { tfhe: moduleVersions.tfhe, kms: moduleVersions.kms, checkCompatibility: moduleVersions.checkCompatibility },
    }),
    ...(timeout === undefined ? {} : { timeout }),
  };
}

/**
 * @internal A separate copy in fresh memory, always a plain `Uint8Array` whatever subclass (a Node `Buffer`) was given.
 * A non-byte value is refused: the SDK would otherwise receive something no digest was checked for.
 */
function copyBytes(v: unknown): Uint8Array {
  if (!(v instanceof Uint8Array)) throw new CtError('INVALID_INPUT', 'verified FHE key bytes are required');
  const out = new Uint8Array(v.byteLength);
  out.set(v);
  return out;
}

/**
 * @internal Runs `fn`; a failure that is not already a {@link CtError} becomes `CtError(code, message)`.
 * Raw SDK and viem errors can carry key material (viem's invalid-key error prints the key scalar) or
 * relayer details, so their messages are never propagated.
 */
async function mapped<T>(fn: () => Promise<T>, code: CtErrorCode, message: string): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof CtError) throw e;
    throw new CtError(code, message);
  }
}

/** @internal Unwraps a bigint clear value or fails. */
function asBigint(v: unknown): bigint {
  if (typeof v !== 'bigint') throw new CtError('DECRYPT_FAILED', 'unexpected decrypted value type');
  return v;
}

/**
 * Creates the default {@link ZamaSdkPort} over `@zama-fhe/sdk`.
 *
 * Each `open` builds a fresh SDK instance with in-memory storage (permits and transport keys are
 * never persisted: a persisted permit would record the stealth address in browser storage) and
 * `telemetry: false` (no `x-zama-sdk-*` usage headers, CT-SUP-3).
 * Every failure is a {@link CtError} with a fixed message (`BACKEND_UNAVAILABLE` for session setup and
 * encryption, `DECRYPT_FAILED` for user decryption, `PROOF_UNAVAILABLE` for public decryption).
 * @security [UNVERIFIED] Written against the 3.7.1 type declarations; never run against a live
 * relayer or RPC. The SDK has no per-request transport hook, so CT-DEC-2 transport isolation must be
 * done at process level (e.g. one Tor circuit per scheduled job).
 */
export function createZamaSdkPort(o: ZamaSdkPortOptions): ZamaSdkPort {
  const load = o.load ?? loadZamaSdk;
  return {
    async open({ chainId, stealthKey, fence, purpose }): Promise<ZamaSession> {
      return mapped(
        () => {
          assertCtChain(chainId, 'ct1-zama');
          const manifest = manifestForChain(chainId, o.manifest ?? CT1_MANIFEST);
          const rpcUrl = o.rpcUrls[chainId];
          requireInput(rpcUrl !== undefined && rpcUrl !== '', 'rpcUrl for this chain is required');
          const runtime = o.runtime;
          if (runtime === 'cleartext') requireInput(chainId === 31337, 'cleartext runtime is local-only');
          // Read validated scalars and copy the public key/CRS before the first await. The SDK receives the same
          // configuration (and the preset is compared with the same manifest values) even if caller-owned objects
          // change while loading; its own writes cannot change them.
          const entry = snapshotEntry(manifest);
          assertDisclosedRelayer(chainId, entry.relayerUrl);
          // Only an explicit `decrypt` opts out of the key; an absent or unknown purpose is an encrypting session.
          const decryptOnly = purpose === 'decrypt';
          const pins = snapshotRelayerPins(o.relayer, !decryptOnly);
          const key = pins?.fheEncryptionKey;
          if (key !== undefined && (key.metadata.chainId !== chainId || key.metadata.relayerUrl !== entry.relayerUrl)) {
            throw new CtError('ARTIFACT_MISMATCH', 'the verified FHE key belongs to another chain or relayer');
          }
          return openSession(load, { runtime, chainId, rpcUrl, entry, stealthKey, pins, fence, decryptOnly });
        },
        'BACKEND_UNAVAILABLE',
        'could not start a CT-1 SDK session',
      );
    },
  };
}

/** @internal The manifest values a session uses, read once. */
interface EntrySnapshot {
  readonly name: string;
  readonly relayerUrl: string;
  readonly gatewayChainId: number;
  readonly acl: string;
  readonly coprocessor: string;
  readonly kmsVerifier: string;
  readonly inputVerifier: string;
  readonly wrappersRegistry: string | null;
  readonly decryption: string;
  readonly inputVerification: string;
}

/** @internal Reads every manifest scalar a session uses exactly once (an absent gateway block fails closed). */
function snapshotEntry(m: CtChainManifest): EntrySnapshot {
  const { name, relayerUrl, gatewayChainId, protocol, gateway } = m;
  const { acl, coprocessor, kmsVerifier, inputVerifier, wrappersRegistry } = protocol;
  requireInput(typeof gateway === 'object' && gateway !== null, 'manifest gateway contracts are required');
  const { decryption, inputVerification } = gateway;
  return { name, relayerUrl, gatewayChainId, acl, coprocessor, kmsVerifier, inputVerifier, wrappersRegistry, decryption, inputVerification };
}

/** @internal Address-or-absent normal form: case-insensitive; absent (`undefined`/`null`) is `null`; a non-string never matches. */
function addr(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  return typeof v === 'string' ? v.toLowerCase() : '\0invalid';
}

/**
 * @internal The SDK chain preset supplies the addresses the SDK verifies against, so every one the manifest also records
 * must agree with it (`@zama-fhe/sdk` 3.7.1 `FheChain`): chain and gateway chain ids, ACL, KMS verifier, input verifier,
 * wrappers registry and the two gateway EIP-712 verifying contracts (the domains of the user-decrypt permit the stealth
 * key signs and of the coprocessor and KMS signatures). The manifest `coprocessor` has a preset counterpart only on the
 * local chain (`executorAddress`).
 * @throws {CtError} `MANIFEST_MISMATCH`.
 */
function assertPresetMatchesManifest(preset: unknown, chainId: number, e: EntrySnapshot): void {
  const p = (typeof preset === 'object' && preset !== null ? preset : {}) as Record<string, unknown>;
  const ok =
    p['id'] === chainId &&
    p['gatewayChainId'] === e.gatewayChainId &&
    addr(p['aclContractAddress']) === addr(e.acl) &&
    addr(p['kmsContractAddress']) === addr(e.kmsVerifier) &&
    addr(p['inputVerifierContractAddress']) === addr(e.inputVerifier) &&
    addr(p['registryAddress']) === addr(e.wrappersRegistry) &&
    addr(p['verifyingContractAddressDecryption']) === addr(e.decryption) &&
    addr(p['verifyingContractAddressInputVerification']) === addr(e.inputVerification) &&
    (chainId !== 31337 || addr(p['executorAddress']) === addr(e.coprocessor));
  if (!ok) throw new CtError('MANIFEST_MISMATCH', 'SDK chain preset does not match the pinned manifest');
}

/**
 * @internal Reads back, through the public `ZamaSDK.relayer.fetchFheEncryptionKeyBytes` (`RelayerSDK`), the key and CRS
 * the SDK will actually encrypt under and requires them to equal the verified bytes injected at open. The SDK key cache
 * is process-global, keyed by relayer URL and first-write-wins, so an entry cached earlier by other code would silently
 * replace the verified key; this detects it. With the verified key installed the read is local; with an empty cache the
 * SDK fetches under its own request timeout. Errors carry fixed text only.
 */
const DEFAULT_KEY_READBACK_TIMEOUT_MS = 30_000;
const KEY_READBACK_TIMEOUTS = new WeakMap<object, number>();

async function assertKeyInUse(zama: { readonly relayer: { fetchFheEncryptionKeyBytes(): Promise<unknown> } }, key: VerifiedFheKey): Promise<void> {
  const timeoutMs = KEY_READBACK_TIMEOUTS.get(zama) ?? DEFAULT_KEY_READBACK_TIMEOUT_MS;
  let raw: unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    raw = await Promise.race([
      zama.relayer.fetchFheEncryptionKeyBytes(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('FHE key read-back timed out')), timeoutMs);
      }),
    ]);
  } catch {
    throw new CtError('BACKEND_UNAVAILABLE', 'could not read back the FHE key material in use');
  } finally {
    clearTimeout(timer);
  }
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const bytesOf = (part: unknown): Uint8Array => {
    const b = typeof part === 'object' && part !== null ? (part as Record<string, unknown>)['bytes'] : undefined;
    if (!(b instanceof Uint8Array) || b.byteLength === 0 || b.byteLength > MAX_FHE_ARTIFACT_BYTES) {
      throw new CtError('BACKEND_UNAVAILABLE', 'FHE key material in use has an unexpected shape');
    }
    return b;
  };
  const pk = bytesOf(r['publicKeyBytes']);
  const crs = bytesOf(r['crsBytes']);
  if (!sameBytes(pk, key.publicKeyBytes.bytes)) throw new CtError('ARTIFACT_MISMATCH', 'FHE public key in use differs from the verified key');
  if (!sameBytes(crs, key.crsBytes.bytes)) throw new CtError('ARTIFACT_MISMATCH', 'FHE CRS in use differs from the verified CRS');
}

/** @internal Byte equality over the whole length (public data: no constant-time requirement). */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The CT-1 relayer origin disclosed to users (`CT1_INFO.relayerOrigin`); kept here to avoid an import cycle. */
const DISCLOSED_RELAYER_ORIGIN = 'https://relayer.testnet.zama.org';

/**
 * The SDK contacts `relayerUrl` directly, so it must be the disclosed origin over HTTPS. Empty is allowed only as the
 * local (hardhat) preset, which uses no relayer.
 */
function assertDisclosedRelayer(chainId: number, relayerUrl: string): void {
  if (relayerUrl === '') {
    requireInput(chainId === 31337, 'manifest relayerUrl is required outside the local chain');
    return;
  }
  // Exact string match: the SDK receives this value verbatim, so no path, trailing slash or alternate spelling.
  requireInput(relayerUrl === DISCLOSED_RELAYER_ORIGIN, 'manifest relayerUrl must be the disclosed HTTPS relayer origin');
}

/** Minimal EIP-1193 provider handed to the SDK as `chain.network` and used by the viem clients. */
interface FencedProvider {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
}

/** JSON-RPC methods that send, sign or change wallet state: never needed by encrypt or decrypt, always refused. */
const REFUSED_RPC = /^(eth_send|eth_sign|personal_|wallet_|eth_accounts$|eth_requestAccounts$)/;

/**
 * @internal P13-07 fencing. Every JSON-RPC request the SDK or viem makes (protocol reads, ACL checks, in the main
 * thread or proxied from the SDK worker) and every EIP-712 signature first calls `fence`, which throws once the lease
 * is cancelled, locked, stale or past its deadline, so revocation stops later reads and the permit signature. viem's
 * own retries are off (`retryCount: 0`). Transactions and message signatures are refused outright.
 */
function fencedSigner(
  m: SdkModules,
  rpc: { readonly url: string; readonly chain: import('viem').Chain; readonly timeout?: number },
  key: import('viem').PrivateKeyAccount,
  fence: () => void,
): { provider: FencedProvider; account: import('viem').LocalAccount } {
  const httpOpts = rpc.timeout === undefined ? { retryCount: 0 } : { retryCount: 0, timeout: rpc.timeout };
  const raw = m.viem.http(rpc.url, httpOpts)({ chain: rpc.chain, ...httpOpts });
  const refused = (): CtError => new CtError('CAPABILITY_REFUSED', 'transactions and message signatures are refused');
  const provider: FencedProvider = {
    request: async (args) => {
      fence();
      if (REFUSED_RPC.test(args.method)) throw refused();
      return raw.request(args);
    },
  };
  const account = m.accounts.toAccount({
    address: key.address,
    signTypedData: async (p) => {
      fence();
      return key.signTypedData(p);
    },
    signMessage: () => Promise.reject(refused()),
    signTransaction: () => Promise.reject(refused()),
  });
  return { provider, account };
}

/** @internal Everything {@link openSession} needs, captured synchronously in `open`. */
interface SessionInput {
  readonly runtime: 'node' | 'web' | 'cleartext';
  readonly chainId: number;
  readonly rpcUrl: string;
  readonly entry: EntrySnapshot;
  readonly stealthKey: Hex | undefined;
  readonly pins: ZamaRelayerPins | undefined;
  readonly fence: (() => void) | undefined;
  readonly decryptOnly: boolean;
}

/** @internal Builds one SDK instance and wraps it as a {@link ZamaSession}. Raw errors are mapped by the caller. */
async function openSession(load: (runtime: 'node' | 'web' | 'cleartext') => Promise<ZamaSdkModules>, i: SessionInput): Promise<ZamaSession> {
  const { runtime, chainId, rpcUrl, entry, stealthKey, pins, fence, decryptOnly } = i;
  fence?.();
  // The loader returns the structural type; the real modules are checked against it in `loadZamaSdk`.
  const m = (await load(runtime)) as unknown as SdkModules;
  // A pending module load has no cancellation signal. A rejected outer caller must not cause late key conversion,
  // provider creation or SDK construction when that load eventually resolves.
  fence?.();
  const preset = chainId === 11155111 ? m.chains.sepolia : m.chains.hardhat;
  // Before the stealth key is converted or anything is configured: the preset decides the EIP-712 domains.
  assertPresetMatchesManifest(preset, chainId, entry);
  // Encryption needs the FHE public key. Outside the local chain it must be the verified one, never relayer-named (K-1).
  const keyRequired = runtime !== 'cleartext' && chainId !== 31337;
  const key = pins?.fheEncryptionKey;
  const viemChain = m.viem.defineChain({
    id: chainId,
    name: entry.name,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  // The SDK's viem config requires a wallet. Sessions that only encrypt or public-decrypt get a
  // throw-away key that never signs anything bound to a user address.
  const account0 = m.accounts.privateKeyToAccount(stealthKey ?? m.accounts.generatePrivateKey());
  // With a fence (P13-07 qualification) the SDK and viem share one fenced EIP-1193 provider; otherwise plain HTTP.
  const timeout = pins?.timeout;
  const f = fence === undefined ? undefined : fencedSigner(m, { url: rpcUrl, chain: viemChain, ...(timeout === undefined ? {} : { timeout }) }, account0, fence);
  const network: string | FencedProvider = f?.provider ?? rpcUrl;
  const transport = f === undefined ? (timeout === undefined ? m.viem.http(rpcUrl) : m.viem.http(rpcUrl, { timeout })) : m.viem.custom(f.provider, { retryCount: 0 });
  const account: import('viem').Account = f?.account ?? account0;
  const chain = { ...preset, network, relayerUrl: entry.relayerUrl };
  const publicClient = m.viem.createPublicClient({ chain: viemChain, transport });
  const walletClient = m.viem.createWalletClient({ chain: viemChain, transport, account });
  const config = m.adapter.createConfig({
    chains: [chain as typeof preset],
    publicClient,
    walletClient,
    // The chain-id key set is a union type (11155111 | 31337); only the active chain is present at runtime.
    relayers: { [chainId]: m.relayer.make(pins) } as Record<11155111 | 31337, import('@zama-fhe/sdk').RelayerConfig>,
    storage: new m.sdk.MemoryStorage(),
    telemetry: false,
  });
  const zama = new m.sdk.ZamaSDK(config);
  if (timeout !== undefined) KEY_READBACK_TIMEOUTS.set(zama, timeout);
  // The SDK key cache ignores a supplied key when an entry for the relayer exists, so the verified key injected above
  // says nothing about the key the SDK will use: read it back once per session, before the first encrypt.
  let keyInUse: Promise<void> | undefined;
  return {
    encrypt({ contractAddress, userAddress, value }, ro?: ZamaRequestOptions) {
      return mapped(async () => {
        if (decryptOnly) throw new CtError('BACKEND_UNAVAILABLE', 'session was opened for decryption only');
        if (keyRequired && key === undefined) throw new CtError('ARTIFACT_UNPINNED', 'FHE public key and CRS are not pinned');
        if (key !== undefined) {
          // A failed check is not remembered: the next encrypt checks again.
          keyInUse ??= assertKeyInUse(zama, key).catch((e: unknown) => {
            keyInUse = undefined;
            throw e;
          });
          await keyInUse;
        }
        const r = await zama.encrypt({ values: [{ type: 'euint64', value }], contractAddress, userAddress }, ro);
        const values: unknown = (r as { encryptedValues?: unknown }).encryptedValues;
        const handle = Array.isArray(values) ? (values[0] as Hex | undefined) : undefined;
        if (handle === undefined) throw new CtError('BACKEND_UNAVAILABLE', 'encryption returned no handle');
        if ((values as unknown[]).length !== 1) throw new CtError('RESPONSE_INVALID', 'encryption returned more than one handle');
        return { handle, inputProof: r.inputProof };
      }, 'BACKEND_UNAVAILABLE', 'client-side encryption failed');
    },
    decryptValue({ handle, contractAddress }, ro?: ZamaRequestOptions) {
      return mapped(async () => {
        const out = await zama.decryption.decryptValues([{ encryptedValue: handle, contractAddress }], ro);
        return asBigint(out[handle]);
      }, 'DECRYPT_FAILED', 'user decryption failed');
    },
    decryptPublic(handle: Hex, ro?: ZamaRequestOptions) {
      return mapped(async () => {
        const r = await zama.decryption.decryptPublicValues([handle], ro);
        return { cleartext: asBigint(r.clearValues[handle]), decryptionProof: r.decryptionProof };
      }, 'PROOF_UNAVAILABLE', 'public decryption proof unavailable');
    },
    close() {
      try {
        zama.terminate();
      } catch {
        // Best effort: a failing terminate must not surface a raw SDK error.
      }
    },
  };
}
