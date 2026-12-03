import { sha256, type Address, type Hex } from 'viem';
import { CtError, requireInput, type CtErrorCode } from '../errors.js';
import { assertCtChain, CT1_MANIFEST, manifestForChain, type CtChainManifest, type CtManifest } from '../manifest.js';
import { assertTimeoutMs, withDeadline, type ZamaSdkPort, type ZamaSession, type ZamaSessionOptions, type ZamaSessionPurpose } from './zama.js';

/**
 * Opaque relayer entry: produced by {@link ZamaSdkModules.relayer} `make` and `sdk.cleartext`, consumed by
 * `adapter.createConfig` (`@zama-fhe/sdk` `RelayerConfig`). This package never looks inside it.
 */
export type ZamaRelayerConfig = object;

/** The `fheEncryptionKey` relayer option (`@zama-fhe/sdk` `RelayerOptions['fheEncryptionKey']`, the pinned key and CRS). */
export interface ZamaFheEncryptionKey {
  readonly publicKeyBytes: { readonly id: string; readonly bytes: Uint8Array };
  readonly crsBytes: { readonly id: string; readonly capacity: number; readonly bytes: Uint8Array };
  readonly metadata: { readonly relayerUrl: string; readonly chainId: number };
}

/** The members of a `@zama-fhe/sdk` `ZamaSDK` instance this package calls. */
export interface ZamaSdkInstance {
  /** Client-side encryption of one `euint64` input. */
  encrypt(p: {
    values: readonly { type: 'euint64'; value: bigint }[];
    contractAddress: Address;
    userAddress: Address;
  }): Promise<{ encryptedValues: readonly Hex[]; inputProof: Hex }>;
  readonly decryption: {
    decryptValues(i: readonly { encryptedValue: Hex; contractAddress: Address }[]): Promise<Readonly<Record<string, unknown>>>;
    decryptPublicValues(handles: readonly Hex[]): Promise<{ clearValues: Readonly<Record<string, unknown>>; decryptionProof: Hex }>;
  };
  /** The single-chain relayer backend; its key read-back is served from the SDK key cache (see {@link createZamaSdkPort}). */
  readonly relayer: { fetchFheEncryptionKeyBytes(): Promise<unknown> };
  /** Releases workers and key material. */
  terminate(): void;
}

/**
 * The subset of `@zama-fhe/sdk` 3.7.1 this package uses, loaded lazily (CT-SUP-1). Kept as a
 * function so that nothing from `@zama-fhe/*` is imported until a CT-1 session is opened.
 *
 * Declared structurally on purpose: `@zama-fhe/sdk` is an optional dependency, so its types must not appear in this
 * package's published declarations (a consumer without it would fail to typecheck). The adapter itself is still checked
 * against the real SDK types (see `SdkModules`), and `loadZamaSdk` plus a compile-time assertion in
 * `zama-sdk.pins.test.ts` check that the real modules satisfy this type. Members are declared with method syntax, so
 * parameter types are compared bivariantly: the SDK's own option types are deliberately not mirrored here.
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
  /** `@zama-fhe/sdk/chains` presets (the SDK `FheChain` records; compared with the manifest at session open). */
  readonly chains: { readonly sepolia: { readonly id: number }; readonly hardhat: { readonly id: number } };
  /** Relayer factory for the chosen runtime. */
  readonly relayer: {
    /** `options` is `@zama-fhe/sdk` `RelayerOptions` (types-CHepK8MK.d.ts:63-97); only `fheEncryptionKey` is ever set. */
    make(options?: { readonly fheEncryptionKey?: ZamaFheEncryptionKey | undefined }): ZamaRelayerConfig;
  };
  /** viem core. */
  readonly viem: typeof import('viem');
  /** viem accounts. */
  readonly accounts: typeof import('viem/accounts');
}

/**
 * @internal The same modules typed by the real SDK declarations. Used only inside this file so every call the adapter
 * makes is checked against `@zama-fhe/sdk`; never referenced by an exported declaration, so it stays out of `dist/*.d.ts`.
 */
interface SdkModules {
  readonly sdk: typeof import('@zama-fhe/sdk');
  readonly adapter: typeof import('@zama-fhe/sdk/viem');
  readonly chains: typeof import('@zama-fhe/sdk/chains');
  readonly relayer: { readonly make: (options?: import('@zama-fhe/sdk').RelayerOptions) => import('@zama-fhe/sdk').RelayerConfig };
  readonly viem: typeof import('viem');
  readonly accounts: typeof import('viem/accounts');
}

/**
 * Unverified FHE public key and CRS bytes returned by {@link ZamaFheKeyPins.load}. Names follow
 * `FheEncryptionKeyBytes` (`@fhevm/sdk` 0.13.2 `_types/core/types/fheEncryptionKey.d.ts`, `publicKeyBytes` and
 * `crsBytes`, each `{ id, bytes }`; the CRS also carries `capacity`, fixed here to 2048).
 */
export interface ZamaFheKeyMaterial {
  /** Relayer-assigned id of the public key (`fheKeyInfo[0].fhePublicKey.dataId` of `GET <relayer>/v2/keyurl`). */
  readonly publicKeyId: string;
  /** Serialized TFHE compact public key. */
  readonly publicKey: Uint8Array;
  /** Relayer-assigned id of the CRS (`crs['2048'].dataId`). */
  readonly crsId: string;
  /** Serialized compact PKE CRS (capacity 2048). */
  readonly crs: Uint8Array;
}

/**
 * Pins for the FHE encryption key (K-1). The SDK otherwise downloads the key and CRS from URLs the relayer names, with
 * no integrity check (`@fhevm/sdk` `fetchFheEncryptionKeySource.js:13-84`, `fetchFheEncryptionKeyBytesWithSource.js:73-96`),
 * so a hostile relayer or key host could substitute a key and learn the amount before the coprocessors reject the proof.
 * With pins, the bytes come from {@link ZamaFheKeyPins.load} (your own store or mirror), are checked against the sha256
 * digests and only then handed to the SDK as its `fheEncryptionKey` option.
 */
export interface ZamaFheKeyPins {
  /** Expected sha256 of `publicKey` (32-byte hex, not all zero). */
  readonly publicKeySha256: Hex;
  /** Expected sha256 of `crs` (32-byte hex, not all zero). */
  readonly crsSha256: Hex;
  /** Returns the key material. Called once per session that encrypts (never for decrypt-only sessions). Its errors are never surfaced. */
  readonly load: () => Promise<ZamaFheKeyMaterial>;
  /**
   * Deadline for {@link ZamaFheKeyPins.load} in milliseconds (positive, finite, at most 2^31-1). Past it the session is
   * refused with `BACKEND_UNAVAILABLE`. Default {@link DEFAULT_KEY_LOAD_TIMEOUT_MS}: sized for a ~50 MB key download. Keep it
   * below the `ZamaBackend` `openTimeoutMs`, which also covers module loading and SDK start-up.
   */
  readonly loadTimeoutMs?: number;
}

/** Default deadline of {@link ZamaFheKeyPins.load}: 4 minutes (a ~50 MB download at about 1.7 Mbit/s). */
export const DEFAULT_KEY_LOAD_TIMEOUT_MS = 240_000;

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
   * Pins and loader for the FHE public key and CRS. Required to ENCRYPT outside the local chain with the `node` or
   * `web` runtime; without it such a session can still decrypt (decryption does not use the FHE public key) but
   * `encrypt` refuses. Only sessions opened to encrypt (`purpose` absent or `encrypt`) load it: decrypt sessions never
   * call the loader, so a key-host outage cannot block user decryption or unwrap finalisation. Ignored for the local chain 31337.
   */
  readonly fheKey?: ZamaFheKeyPins;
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
    return { sdk, adapter, chains, viem, accounts, relayer: { make: (o) => m.node(o) } };
  }
  if (runtime === 'web') {
    const m = await import('@zama-fhe/sdk/web');
    return { sdk, adapter, chains, viem, accounts, relayer: { make: (o) => m.web(o) } };
  }
  return { sdk, adapter, chains, viem, accounts, relayer: { make: () => sdk.cleartext() } };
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
 * encryption, `MANIFEST_MISMATCH` when the SDK chain preset or the pinned FHE key disagrees with the manifest, `DECRYPT_FAILED` for user decryption, `PROOF_UNAVAILABLE` for public decryption).
 * @security [UNVERIFIED] Written against the 3.7.1 type declarations; never run against a live
 * relayer or RPC. The SDK has no per-request transport hook, so CT-DEC-2 transport isolation must be
 * done at process level (e.g. one Tor circuit per scheduled job).
 */
export function createZamaSdkPort(o: ZamaSdkPortOptions): ZamaSdkPort {
  const load = o.load ?? loadZamaSdk;
  const fheKey = snapshotPins(o.fheKey);
  return {
    async open({ chainId, stealthKey, purpose, signal }: ZamaSessionOptions): Promise<ZamaSession> {
      assertLive(signal);
      assertCtChain(chainId, 'ct1-zama');
      const manifest = manifestForChain(chainId, o.manifest ?? CT1_MANIFEST);
      const rpcUrl = o.rpcUrls[chainId];
      requireInput(rpcUrl !== undefined && rpcUrl !== '', 'rpcUrl for this chain is required');
      if (o.runtime === 'cleartext') requireInput(chainId === 31337, 'cleartext runtime is local-only');
      assertDisclosedRelayer(chainId, manifest.relayerUrl);
      return mapped(
        () => openSession(load, o.runtime, chainId, rpcUrl, manifest, stealthKey, fheKey, purpose, signal),
        'BACKEND_UNAVAILABLE',
        'could not start a CT-1 SDK session',
      );
    },
  };
}

/**
 * The CT-1 relayer origin disclosed to users, a second literal of `CT1_INFO.relayerOrigin` and of the manifest
 * `relayerUrl`. Kept as its own constant so that this check does not read the value it guards (the info object a caller
 * may hold a reference to); `zama.manifest.test.ts` fails if the three ever drift apart.
 */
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
  let url: URL | undefined;
  try {
    url = new URL(relayerUrl);
  } catch {
    url = undefined;
  }
  requireInput(url !== undefined && url.protocol === 'https:' && url.origin === DISCLOSED_RELAYER_ORIGIN,
    'manifest relayerUrl must be the disclosed HTTPS relayer origin');
}

/** @internal Max serialized size of the key or CRS: the SDK's own `safe_deserialize` limit (`api-p.js:32-34`, 512 MiB). */
const MAX_KEY_BYTES = 512 * 1024 * 1024;
/** @internal Longest accepted relayer-assigned key id. */
const MAX_KEY_ID_LENGTH = 256;
/** @internal CRS capacity the SDK accepts (`ZkProofBuilder-p.js:28` TFHE_CRS_BITS_CAPACITY; `fetchFheEncryptionKeyBytesWithSource.js:74-79`). */
const CRS_CAPACITY = 2048;
const SHA256_HEX = /^0x[0-9a-fA-F]{64}$/;

type SdkFheKey = NonNullable<import('@zama-fhe/sdk').RelayerOptions['fheEncryptionKey']>;

/** @internal Validates the pins up front and keeps a private, lower-cased copy. */
function snapshotPins(p: ZamaFheKeyPins | undefined): ZamaFheKeyPins | undefined {
  if (p === undefined) return undefined;
  const digest = (v: unknown): Hex => {
    requireInput(typeof v === 'string' && SHA256_HEX.test(v) && /[1-9a-fA-F]/.test(v.slice(2)), 'FHE key pin must be a 32-byte sha256 hex digest');
    return v.toLowerCase() as Hex;
  };
  const publicKeySha256 = digest(p.publicKeySha256);
  const crsSha256 = digest(p.crsSha256);
  const loader = p.load;
  requireInput(typeof loader === 'function', 'FHE key loader is required');
  const loadTimeoutMs = p.loadTimeoutMs === undefined ? DEFAULT_KEY_LOAD_TIMEOUT_MS : assertTimeoutMs(p.loadTimeoutMs, 'FHE key loadTimeoutMs');
  return { publicKeySha256, crsSha256, load: () => loader(), loadTimeoutMs };
}

/**
 * @internal Checks one loader byte array and returns a private copy: fresh memory that the loader's array does not
 * share. `slice()` is not enough: on a Node `Buffer` (what `fs.readFile` returns) it returns a view onto the same memory,
 * so the copy is made explicitly and is always a plain `Uint8Array`, whatever subclass the loader returned. The digest
 * check and the SDK then see the same bytes, and nothing the loader still holds can change them afterwards.
 */
function copyKeyBytes(v: unknown): Uint8Array {
  if (!(v instanceof Uint8Array) || v.byteLength === 0 || v.byteLength > MAX_KEY_BYTES) {
    throw new CtError('BACKEND_UNAVAILABLE', 'pinned FHE key material has an unexpected shape');
  }
  const out = new Uint8Array(v.byteLength);
  out.set(v);
  return out;
}

/** @internal Checks a relayer-assigned key id. */
function keyId(v: unknown): string {
  if (typeof v !== 'string' || v === '' || v.length > MAX_KEY_ID_LENGTH) {
    throw new CtError('BACKEND_UNAVAILABLE', 'pinned FHE key material has an unexpected shape');
  }
  return v;
}

/**
 * @internal Loads the key material once, checks both digests and shapes it as the SDK `fheEncryptionKey` option
 * (`FheEncryptionKeyBytes`; installed into the SDK key cache at `@fhevm/sdk` `CoreFhevm-p.js:262-265`, forwarded by
 * `@zama-fhe/sdk` `RelayerOptions.fheEncryptionKey`). Failures are fixed-text and never carry key bytes or loader errors.
 */
async function loadPinnedKey(p: ZamaFheKeyPins, chainId: number, relayerUrl: string): Promise<SdkFheKey> {
  // The loader is caller code (a download from your own store or mirror) with no deadline of its own, so it is bounded
  // here. A loader that settles after the deadline is ignored: its result is only bytes, there is nothing to release.
  const expired = new CtError('BACKEND_UNAVAILABLE', 'loading the pinned FHE key material timed out');
  let raw: unknown;
  try {
    raw = await withDeadline(() => p.load(), p.loadTimeoutMs ?? DEFAULT_KEY_LOAD_TIMEOUT_MS, () => expired);
  } catch (e) {
    if (e === expired) throw expired;
    throw new CtError('BACKEND_UNAVAILABLE', 'could not load the pinned FHE key material');
  }
  if (typeof raw !== 'object' || raw === null) {
    throw new CtError('BACKEND_UNAVAILABLE', 'pinned FHE key material has an unexpected shape');
  }
  const r = raw as Record<string, unknown>;
  const publicKey = copyKeyBytes(r['publicKey']);
  const crs = copyKeyBytes(r['crs']);
  const publicKeyId = keyId(r['publicKeyId']);
  const crsId = keyId(r['crsId']);
  if (sha256(publicKey) !== p.publicKeySha256) throw new CtError('MANIFEST_MISMATCH', 'FHE public key does not match the pinned digest');
  if (sha256(crs) !== p.crsSha256) throw new CtError('MANIFEST_MISMATCH', 'FHE CRS does not match the pinned digest');
  return {
    publicKeyBytes: { id: publicKeyId, bytes: publicKey },
    crsBytes: { id: crsId, capacity: CRS_CAPACITY as SdkFheKey['crsBytes']['capacity'], bytes: crs },
    metadata: { relayerUrl, chainId },
  };
}

/**
 * @internal Reads back, through the public `ZamaSDK.relayer.fetchFheEncryptionKeyBytes` (`RelayerSDK`, `@zama-fhe/sdk`
 * `types-CHepK8MK.d.ts:181`), the key and CRS the SDK will actually encrypt under and requires their sha256 to equal the
 * pins. The result comes from the SDK key cache (`@fhevm/sdk` `fetchFheEncryptionKeyBytes.js:12-23`: `ensureBytes` then
 * `resolveBytes`), so with the pinned key installed this is a local read; if an earlier entry won (`FheEncryptionKeyCache-p.js`
 * `setBytes` returns early when an entry exists) it is that entry, which is exactly what must be refused. This call has no
 * deadline of its own: an empty cache makes the SDK fetch, under the SDK's own request timeout. Failures are fixed text.
 */
async function assertKeyInUse(zama: { readonly relayer: { fetchFheEncryptionKeyBytes(): Promise<unknown> } }, pins: ZamaFheKeyPins): Promise<void> {
  let raw: unknown;
  try {
    raw = await zama.relayer.fetchFheEncryptionKeyBytes();
  } catch {
    throw new CtError('BACKEND_UNAVAILABLE', 'could not read back the FHE key material in use');
  }
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const bytesOf = (part: unknown): Uint8Array => {
    const b = typeof part === 'object' && part !== null ? (part as Record<string, unknown>)['bytes'] : undefined;
    if (!(b instanceof Uint8Array) || b.byteLength === 0 || b.byteLength > MAX_KEY_BYTES) {
      throw new CtError('BACKEND_UNAVAILABLE', 'FHE key material in use has an unexpected shape');
    }
    return b;
  };
  const publicKey = bytesOf(r['publicKeyBytes']);
  const crs = bytesOf(r['crsBytes']);
  if (sha256(publicKey) !== pins.publicKeySha256) throw new CtError('MANIFEST_MISMATCH', 'FHE public key in use does not match the pinned digest');
  if (sha256(crs) !== pins.crsSha256) throw new CtError('MANIFEST_MISMATCH', 'FHE CRS in use does not match the pinned digest');
}

/** @internal Address-or-absent normal form: case-insensitive; absent (`undefined`/`null`) is `null`; a non-string never matches. */
function addr(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  return typeof v === 'string' ? v.toLowerCase() : '\0invalid';
}

/**
 * @internal The SDK chain preset supplies the addresses the SDK verifies against, so every one the manifest also records must
 * agree with it (`FheChain` fields, `@zama-fhe/sdk` `index-D1Wtji3m.d.ts:21-55`). That includes the two gateway
 * EIP-712 verifying contracts (`verifyingContractAddressDecryption`, `verifyingContractAddressInputVerification`; the
 * manifest `gateway` block): the SDK spreads them into the chain it hands to `@fhevm/sdk`, where they are the domains of
 * the coprocessor and KMS signature checks and of the user-decrypt permit. The manifest `coprocessor` has a preset
 * counterpart only on the local chain (`executorAddress`).
 */
function assertPresetMatchesManifest(preset: unknown, chainId: number, entry: CtChainManifest): void {
  const p = (typeof preset === 'object' && preset !== null ? preset : {}) as Record<string, unknown>;
  const pr = entry.protocol;
  const ok =
    p['id'] === chainId &&
    p['gatewayChainId'] === entry.gatewayChainId &&
    addr(p['aclContractAddress']) === addr(pr.acl) &&
    addr(p['kmsContractAddress']) === addr(pr.kmsVerifier) &&
    addr(p['inputVerifierContractAddress']) === addr(pr.inputVerifier) &&
    addr(p['registryAddress']) === addr(pr.wrappersRegistry) &&
    addr(p['verifyingContractAddressDecryption']) === addr(entry.gateway.decryption) &&
    addr(p['verifyingContractAddressInputVerification']) === addr(entry.gateway.inputVerification) &&
    (chainId !== 31337 || addr(p['executorAddress']) === addr(pr.coprocessor));
  if (!ok) throw new CtError('MANIFEST_MISMATCH', 'SDK chain preset does not match the pinned manifest');
}

/** @internal Refuses once the backend has given up on this open (its deadline): the stealth key must not be used after that. */
function assertLive(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new CtError('BACKEND_UNAVAILABLE', 'CT-1 SDK session open was cancelled');
}

/**
 * @internal Builds one SDK instance and wraps it as a {@link ZamaSession}. Raw errors are mapped by the caller. The signal
 * is checked by `open` before anything starts and here after each await, so no account or wallet client is derived from
 * `stealthKey` once the open was cancelled.
 */
async function openSession(
  load: (runtime: 'node' | 'web' | 'cleartext') => Promise<ZamaSdkModules>,
  runtime: 'node' | 'web' | 'cleartext',
  chainId: number,
  rpcUrl: string,
  manifest: CtChainManifest,
  stealthKey: Hex | undefined,
  fheKey: ZamaFheKeyPins | undefined,
  purpose: ZamaSessionPurpose | undefined,
  signal: AbortSignal | undefined,
): Promise<ZamaSession> {
  const m = (await load(runtime)) as SdkModules;
  assertLive(signal);
  const preset = chainId === 11155111 ? m.chains.sepolia : m.chains.hardhat;
  assertPresetMatchesManifest(preset, chainId, manifest);
  // Encryption needs the FHE public key. Outside the local chain it must be pinned, never relayer-named (K-1).
  const keyRequired = runtime !== 'cleartext' && chainId !== 31337;
  // Decryption never uses the FHE public key or CRS, so a decrypt session neither loads nor injects them: a key host
  // outage or a ~50 MB read and hash must not block user decryption or unwrap finalisation. Only an explicit `decrypt`
  // opts out; an absent or unknown purpose is an encrypting session and needs the key (fail closed).
  const decryptOnly = purpose === 'decrypt';
  const pinnedKey = keyRequired && !decryptOnly && fheKey !== undefined ? await loadPinnedKey(fheKey, chainId, manifest.relayerUrl) : undefined;
  assertLive(signal);
  const chain = { ...preset, network: rpcUrl, relayerUrl: manifest.relayerUrl };
  const viemChain = m.viem.defineChain({
    id: chainId,
    name: manifest.name,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const transport = m.viem.http(rpcUrl);
  const publicClient = m.viem.createPublicClient({ chain: viemChain, transport });
  // The SDK's viem config requires a wallet. Sessions that only encrypt or public-decrypt get a
  // throw-away key that never signs anything bound to a user address.
  const account = m.accounts.privateKeyToAccount(stealthKey ?? m.accounts.generatePrivateKey());
  const walletClient = m.viem.createWalletClient({ chain: viemChain, transport, account });
  const config = m.adapter.createConfig({
    chains: [chain],
    publicClient,
    walletClient,
    // The chain-id key set is a union type (11155111 | 31337); only the active chain is present at runtime.
    relayers: { [chainId]: pinnedKey === undefined ? m.relayer.make() : m.relayer.make({ fheEncryptionKey: pinnedKey }) } as Record<11155111 | 31337, import('@zama-fhe/sdk').RelayerConfig>,
    storage: new m.sdk.MemoryStorage(),
    telemetry: false,
  });
  const zama = new m.sdk.ZamaSDK(config);
  // The SDK key cache is process-global and keyed by relayer URL, and it ignores a supplied key when an entry exists. So
  // the pins checked at open say nothing about the key the SDK will use: read it back once, before the first encrypt.
  let keyInUse: Promise<void> | undefined;
  return {
    encrypt({ contractAddress, userAddress, value }) {
      return mapped(async () => {
        if (decryptOnly) throw new CtError('BACKEND_UNAVAILABLE', 'session was opened for decryption only');
        if (keyRequired && pinnedKey === undefined) throw new CtError('BACKEND_UNAVAILABLE', 'FHE public key and CRS are not pinned');
        if (pinnedKey !== undefined && fheKey !== undefined) {
          // A failed check is not remembered: the next encrypt checks again.
          keyInUse ??= assertKeyInUse(zama, fheKey).catch((e: unknown) => {
            keyInUse = undefined;
            throw e;
          });
          await keyInUse;
        }
        const r = await zama.encrypt({ values: [{ type: 'euint64', value }], contractAddress, userAddress });
        const handle = r.encryptedValues[0];
        if (handle === undefined) throw new CtError('BACKEND_UNAVAILABLE', 'encryption returned no handle');
        return { handle, inputProof: r.inputProof };
      }, 'BACKEND_UNAVAILABLE', 'client-side encryption failed');
    },
    decryptValue({ handle, contractAddress }) {
      return mapped(async () => {
        const out = await zama.decryption.decryptValues([{ encryptedValue: handle, contractAddress }]);
        return asBigint(out[handle]);
      }, 'DECRYPT_FAILED', 'user decryption failed');
    },
    decryptPublic(handle: Hex) {
      return mapped(async () => {
        const r = await zama.decryption.decryptPublicValues([handle]);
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
