import type { Hex } from 'viem';
import { CtError, requireInput, type CtErrorCode } from '../errors.js';
import { assertCtChain, manifestForChain, type CtManifest } from '../manifest.js';
import {
  ZamaBackend,
  type ZamaOpenOptions,
  type ZamaRequestOptions,
  type ZamaSdkPort,
  type ZamaSession,
  type ZamaSessionPurpose,
} from '../backends/zama.js';
import type { StealthSigner } from '../types.js';
import { createZamaSdkPort } from '../backends/zama-sdk.js';
import {
  assertDecryptionProof,
  assertInputEvidence,
  assertKeyPin,
  assertSdkHandle,
  assertUint64,
  CT1_FHE_KEY_PINS,
  loadVerifiedFheKey,
  sha256Hex,
  type ArtifactFetch,
  type FheKeyPin,
  type VerifiedFheKey,
} from '../backends/zama-artifacts.js';
import { SessionAuthority, type AuthorityClock, type Lease, type LeaseKind } from './authority.js';

/**
 * P13-07 qualification composition. NOT exported from the package and NOT imported by any app: it exists so a
 * reviewed, explicitly authorized qualification run can drive the real SDK under the P13-07 controls. Constructing it
 * requires the {@link QUALIFICATION_ONLY} marker and an unlocked {@link SessionAuthority}; it never wraps, deposits,
 * signs or submits a transaction (those stay behind the P13 gate, which refuses settlement in every configuration).
 */
export const QUALIFICATION_ONLY = 'p13-07-qualification-only' as const;

/** What this composition can and cannot do. Shown verbatim in the qualification record. */
export const QUALIFICATION_CAPABILITIES = Object.freeze({
  encrypt: 'qualification-only',
  userDecrypt: 'qualification-only',
  publicDecrypt: 'qualification-only',
  settlement: 'refused',
  /**
   * `@zama-fhe/sdk` 3.7.1 / `@fhevm/sdk` 0.13.2 expose no fetch or transport hook for relayer requests, so a per-job
   * Tor circuit or other per-request network isolation cannot be applied from here. Refused, never advertised.
   */
  perJobTransportIsolation: 'refused',
  /** Telemetry headers and debug console logging are switched off; the relayer still sees the request metadata. */
  telemetry: 'off',
} as const);

const SDK_RETRIES =
  'Relayer: each POST and each status poll is attempted at most 3 times in total on a network error (2 further ' +
  'attempts, 1 s apart); HTTP 429 replies and pending jobs are retried after Retry-After, up to 1,440 rounds, until ' +
  'the request timeout. These cannot be disabled with the pinned SDK. JSON-RPC: no retries (this adapter sets ' +
  'retryCount 0).';

/**
 * Who receives what during a qualification run (source inspection of `@zama-fhe/sdk` 3.7.1 and `@fhevm/sdk` 0.13.2).
 * Its digest is the consent value {@link QualificationConfig.disclosureDigest} must carry. The digest identifies
 * what was shown; it is not proof that a person read it.
 */
export const QUALIFICATION_DISCLOSURE = Object.freeze({
  version: 2,
  recipients: Object.freeze([
    Object.freeze({
      who: 'Zama relayer (manifest relayer origin)',
      fields:
        'IP address and timing; SDK name/version headers. Input proof: ciphertext, proof, contract, user, chain. ' +
        'User decryption: stealth address, handles, contract addresses, signed permit, transport public key. ' +
        'Public decryption: handle. Job status polls repeat the job id.',
    }),
    Object.freeze({ who: 'Threshold KMS behind the relayer', fields: 'Decryption requests: handles, user address, re-encryption key.' }),
    Object.freeze({
      who: 'Configured JSON-RPC provider',
      fields:
        'IP address and timing; protocol and key version reads at SDK start; during user decryption, ACL reads that pair ' +
        'each ciphertext handle with the user (stealth) address and with the contract address; during public decryption, ' +
        'an ACL read of the ciphertext handle.',
    }),
    Object.freeze({ who: 'Pinned key hosts', fields: 'IP address and timing of the key and CRS downloads (no cookies, no referrer).' }),
  ]),
  retries: SDK_RETRIES + ' Key hosts: one request each, no retries.',
  notProvided:
    'Per-request network isolation (separate Tor circuit per job) is not available and is not applied. The SDK\'s own ' +
    'relayer requests follow redirects and parse responses without a size bound; only the key downloads are bounded.',
});

const RECOVERY_DISCLOSURE = Object.freeze({
  version: 1,
  recipients: Object.freeze([
    Object.freeze({
      who: 'Zama relayer (manifest relayer origin)',
      fields: 'IP address and timing; SDK name/version headers. User decryption: stealth address, handles, contract addresses, signed permit and transport public key. Public decryption: handle. Status polls repeat the job id.',
    }),
    QUALIFICATION_DISCLOSURE.recipients[1]!,
    QUALIFICATION_DISCLOSURE.recipients[2]!,
  ]),
  retries: SDK_RETRIES + ' No encryption key or CRS download.',
  notProvided: 'Per-request transport isolation is unavailable. SDK relayer requests follow redirects and parse responses without a size bound.',
});

/** Use this same disclosure for display and for the purpose-bound consent digest. */
export function qualificationDisclosure(purpose?: 'decrypt-only') {
  return purpose === 'decrypt-only' ? RECOVERY_DISCLOSURE : QUALIFICATION_DISCLOSURE;
}

/** The endpoints a run contacts. Part of the consent: a changed endpoint changes the digest and needs new consent. */
export interface QualificationDestinations {
  readonly purpose?: 'decrypt-only';
  readonly chainId: number;
  readonly rpcUrl: string;
  readonly relayerUrl: string;
  readonly keyOrigins: readonly string[];
}

/**
 * SHA-256 (hex) of the canonical JSON of {@link QUALIFICATION_DISCLOSURE} together with the exact destinations: the
 * required consent value. Consent given for one RPC, relayer or key host does not carry over to another.
 */
export function qualificationDisclosureDigest(d: QualificationDestinations): Promise<string> {
  const destinations = {
    chainId: d.chainId, rpcUrl: d.rpcUrl, relayerUrl: d.relayerUrl, keyOrigins: [...d.keyOrigins],
    ...(d.purpose === 'decrypt-only' ? { purpose: d.purpose } : {}),
  };
  return sha256Hex(new TextEncoder().encode(JSON.stringify({ disclosure: qualificationDisclosure(d.purpose), destinations })));
}

/** Configuration of one composition. Snapshotted (deep-copied and frozen) before the first await. */
export interface QualificationConfig {
  /** Use the reviewed chain configuration for recovery without downloading the public encryption key or CRS. */
  readonly purpose?: 'decrypt-only';
  readonly marker: typeof QUALIFICATION_ONLY;
  readonly chainId: number;
  readonly rpcUrl: string;
  readonly runtime: 'node' | 'web';
  /** Reviewed manifest with the GhostPay router and token pinned. */
  readonly manifest: CtManifest;
  /** Reviewed key pins (default {@link CT1_FHE_KEY_PINS}, which pins nothing: refused). */
  readonly keyPins?: Readonly<Record<number, FheKeyPin>>;
  /** Relayer request bound in ms (also capped by the lease deadline). */
  readonly requestTimeoutMs: number;
  /** Consent: must equal {@link qualificationDisclosureDigest} of the disclosure and this config's destinations. */
  readonly disclosureDigest: string;
}

/** Injected effects. `port` replaces the real SDK (tests); `fetch` is the only egress for key artifacts. */
export interface QualificationDeps {
  readonly authority: SessionAuthority;
  readonly fetch: ArtifactFetch;
  readonly port?: (pins: { fheEncryptionKey?: VerifiedFheKey; timeout: number }) => ZamaSdkPort;
  readonly clock?: AuthorityClock;
}

/** @internal Deep copy and freeze of plain JSON-like config (no functions, no prototypes). */
function snapshot<T>(v: T): T {
  const c = structuredClone(v);
  const freeze = (x: unknown): void => {
    if (x !== null && typeof x === 'object') {
      Object.freeze(x);
      for (const k of Object.keys(x)) freeze((x as Record<string, unknown>)[k]);
    }
  };
  freeze(c);
  return c;
}

/**
 * A {@link ZamaSdkPort} whose sessions run under one {@link Lease}: `open` acquires it, `close` releases it, every SDK
 * request gets the lease signal and the smaller of the lease's remaining time and the request timeout, and every
 * result is checked after the await (lease still valid, handle/proof/value well-formed for this chain: the same
 * structural evidence checks `ZamaBackend` applies on every port).
 * When the lease is aborted (cancel, deadline, lock) the inner session is closed at once, which terminates its worker;
 * the pending call then rejects and a late result is discarded.
 * Given a `signer` (SA-04), `open` unseals the stealth key only after the lease is granted and checked, re-checks the
 * lease once unsealing resolves, and keeps the key inside `signer.withKey` until the session is closed and its SDK work
 * has settled. A locked, refused or queued request never unseals the key.
 */
export class GuardedZamaPort implements ZamaSdkPort {
  /** `ZamaBackend` passes the signer, not an unsealed key: see the class comment. */
  public readonly opensWithSigner = true;
  readonly #inner: ZamaSdkPort;
  readonly #authority: SessionAuthority;
  readonly #chainId: number;
  readonly #requestTimeoutMs: number;
  readonly #signal: AbortSignal | undefined;
  readonly #kind: LeaseKind;
  readonly #decryptOnly: boolean;

  public constructor(o: {
    inner: ZamaSdkPort;
    authority: SessionAuthority;
    chainId: number;
    requestTimeoutMs: number;
    kind: LeaseKind;
    decryptOnly?: boolean;
    signal?: AbortSignal;
  }) {
    this.#inner = o.inner;
    this.#authority = o.authority;
    this.#chainId = o.chainId;
    this.#requestTimeoutMs = o.requestTimeoutMs;
    this.#signal = o.signal;
    this.#kind = o.kind;
    this.#decryptOnly = o.decryptOnly === true;
  }

  /** Handle layout check (chain, euint64, version) run by `ZamaBackend` before the key is unsealed or a lease taken. */
  public checkHandle(handle: Hex): void {
    assertSdkHandle(handle, { chainId: this.#chainId, kind: 'any' });
  }

  public async open(o: ZamaOpenOptions): Promise<ZamaSession> {
    // Callers can mutate their options while acquisition is queued. Read only known scalars once, so validation
    // and SDK startup use the same chain, signer and purpose. Keep raw accessor errors inside the fixed-message boundary.
    let input: { chainId: number; stealthKey?: Hex; purpose?: ZamaSessionPurpose };
    let signer: StealthSigner | undefined;
    try {
      const chainId = o.chainId;
      requireInput(chainId === this.#chainId, 'session chain differs from the composition chain');
      const stealthKey = o.stealthKey;
      signer = o.signer;
      requireInput(stealthKey === undefined || signer === undefined, 'give either a stealth key or a signer, not both');
      // Only an explicit `decrypt` is forwarded; anything else stays an encrypting session (fail closed).
      const purpose = o.purpose === 'decrypt' ? 'decrypt' : undefined;
      if (this.#decryptOnly && purpose !== 'decrypt') {
        throw new CtError('CAPABILITY_REFUSED', 'encryption is unavailable in a decrypt-only session');
      }
      input = { chainId, ...(stealthKey === undefined ? {} : { stealthKey }), ...(purpose === undefined ? {} : { purpose }) };
    } catch (e) {
      if (e instanceof CtError) throw e;
      throw new CtError('BACKEND_UNAVAILABLE', 'SDK request failed');
    }
    const lease = await this.#authority.acquire(this.#kind, this.#signal);
    let inner: ZamaSession | undefined;
    let closed = false;
    // Resolved once the session is closed and its SDK work has settled: ends the `signer.withKey` callback, so the
    // signer can wipe the key no earlier than the lease is released.
    let endKeyUse: () => void = () => undefined;
    const keyUseEnded = new Promise<void>((r) => {
      endKeyUse = r;
    });
    // Underlying SDK work not yet settled: `open`, plus every request. `@zama-fhe/sdk` 3.7.1 initialises lazily on
    // the first request (key import, WASM load, protocol reads) and that work takes no signal, so cancelling the
    // caller does not stop it. The lease is released only once the session is closed AND all of it has settled, so a
    // second SDK instance never runs beside unfinished work. `close()` terminates the SDK, which normally settles it;
    // if termination does not settle it, the lease stays held (later requests queue and time out, never run beside).
    let inFlight = 0;
    const closeInner = (x: ZamaSession | undefined): void => {
      try {
        x?.close();
      } catch {
        // Contained: a failing terminate must not surface a raw SDK error.
      }
    };
    const maybeRelease = (): void => {
      if (closed && inFlight === 0) {
        lease.release();
        endKeyUse();
      }
    };
    const track = <T>(work: Promise<T>): Promise<T> => {
      inFlight += 1;
      const done = (): void => {
        inFlight -= 1;
        maybeRelease();
      };
      work.then(done, done);
      return work;
    };
    const close = (): void => {
      if (closed) return;
      closed = true;
      closeInner(inner);
      maybeRelease();
    };
    lease.signal.addEventListener('abort', () => closeInner(inner), { once: true });
    // Fence: every RPC read and signature the SDK makes checks the lease first, so revocation, cancellation or an
    // elapsed deadline stops later ACL reads and the permit signature, not only the next session.
    const fence = (): void => lease.checkpoint();
    // Unseals the key only when called, i.e. under a granted, checked lease. Not tracked as SDK work: a passphrase
    // prompt that never answers must not keep the lease once it is aborted (guarded() stops waiting on abort).
    const unseal = (s: StealthSigner): Promise<Hex> =>
      new Promise<Hex>((resolve, reject) => {
        let entered = false;
        const refuse = (): void => reject(new CtError('DECRYPT_FAILED', 'stealth key unavailable'));
        let held: Promise<void>;
        try {
          held = s.withKey(async (k) => {
            entered = true;
            resolve(k);
            await keyUseEnded;
          });
        } catch {
          refuse();
          return;
        }
        Promise.resolve(held).then(() => {
          if (!entered) refuse();
        }, refuse);
      });
    const openInner = (): Promise<ZamaSession> => {
      const pending = track((async () => this.#inner.open({ ...input, fence }))());
      pending.then(
        (x) => {
          if (closed) closeInner(x);
          else inner = x;
        },
        () => undefined,
      );
      return pending;
    };
    try {
      // Acquisition resumes on a microtask: lock, cancellation, re-unlock or the deadline can revoke the lease
      // before this continuation. Start SDK work (and unsealing) only inside guarded(), after its initial checkpoint.
      inner = await guarded<ZamaSession>(lease, () => {
        if (signer === undefined) return openInner();
        return unseal(signer).then((stealthKey) => {
          lease.checkpoint(); // unsealing may have waited for a passphrase: the lease must still be valid
          input = { ...input, stealthKey };
          return openInner();
        });
      });
    } catch (e) {
      close();
      throw e;
    }
    const s = inner;
    const ro = (): ZamaRequestOptions => ({ signal: lease.signal, timeout: Math.max(1, Math.min(this.#requestTimeoutMs, lease.remainingMs())) });
    const call = <T>(fn: () => Promise<T>): (() => Promise<T>) => () => track((async () => fn())());
    return {
      encrypt: async (p) => {
        if (this.#decryptOnly) throw new CtError('CAPABILITY_REFUSED', 'encryption is unavailable in a decrypt-only session');
        const r = await guarded(lease, call(() => s.encrypt(p, ro())));
        return assertInputEvidence(r, this.#chainId);
      },
      decryptValue: async (p) => {
        // Checked before any request: a handle for another chain or type is never sent to the relayer or RPC.
        assertSdkHandle(p.handle, { chainId: this.#chainId, kind: 'any' });
        const v = await guarded(lease, call(() => s.decryptValue(p, ro())), { code: 'DECRYPT_FAILED', message: 'user decryption failed' });
        return assertUint64(v);
      },
      decryptPublic: async (h) => {
        assertSdkHandle(h, { chainId: this.#chainId, kind: 'any' });
        const r = await guarded(lease, call(() => s.decryptPublic(h, ro())), {
          code: 'PROOF_UNAVAILABLE',
          message: 'public decryption proof unavailable',
        });
        assertDecryptionProof(r.decryptionProof);
        return { cleartext: assertUint64(r.cleartext), decryptionProof: r.decryptionProof };
      },
      close,
    };
  }
}

/**
 * @internal Runs one awaited SDK step under `lease`: checks before, races the step against the lease signal (so a
 * hung SDK call cannot hold the caller past the deadline), checks after. A raw error becomes a fixed message.
 */
async function guarded<T>(
  lease: Lease,
  step: () => Promise<T>,
  fail: { code: CtErrorCode; message: string } = { code: 'BACKEND_UNAVAILABLE', message: 'SDK request failed' },
): Promise<T> {
  lease.checkpoint();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      try {
        lease.checkpoint();
        reject(new CtError('CANCELLED', 'operation cancelled'));
      } catch (e) {
        reject(e instanceof Error ? e : new CtError('CANCELLED', 'operation cancelled'));
      }
    };
    lease.signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  try {
    const out = await Promise.race([step(), aborted]);
    lease.checkpoint();
    return out;
  } catch (e) {
    lease.checkpoint();
    if (e instanceof CtError) throw e;
    throw new CtError(fail.code, fail.message);
  } finally {
    if (onAbort !== undefined) lease.signal.removeEventListener('abort', onAbort);
  }
}

/** The composition: a {@link ZamaBackend} (manifest checks) over a {@link GuardedZamaPort} (authority and pins). */
export interface QualificationComposition {
  readonly capabilities: Omit<typeof QUALIFICATION_CAPABILITIES, 'encrypt'> & { readonly encrypt: 'qualification-only' | 'refused' };
  /** Backend for one operation; `signal` cancels it. Each call to this returns a fresh guarded backend. */
  backend(kind: LeaseKind, signal?: AbortSignal): ZamaBackend;
  /** Always throws `CAPABILITY_REFUSED`: per-job transport isolation is not available with this SDK. */
  requestTransportIsolation(): never;
}

/**
 * Builds the composition. Validates and snapshots `config` before any await, then downloads and verifies the pinned
 * FHE key under a lease (refused with `ARTIFACT_UNPINNED` while no reviewed pin exists). The key bytes are public data;
 * they are kept in memory for this composition only and never persisted. A decrypt-only composition checks the same
 * reviewed pins and authority, and opens only decrypt sessions. It fetches neither encryption artifact.
 */
export async function createQualificationComposition(
  config: QualificationConfig,
  deps: QualificationDeps,
): Promise<QualificationComposition> {
  // Everything up to the consent check runs on one deep-copied, frozen snapshot, and any failure that is not already a
  // CtError (a config that is not plain data, a throwing accessor or proxy, a field of the wrong type) becomes a fixed
  // message: raw errors could echo caller text such as the RPC URL.
  let cfg: QualificationConfig;
  let pins: Readonly<Record<number, FheKeyPin>>;
  try {
    requireInput(config.marker === QUALIFICATION_ONLY, 'qualification marker is required');
    cfg = snapshot(config);
    requireInput(cfg.marker === QUALIFICATION_ONLY, 'qualification marker is required'); // the snapshot, not a second read
    requireInput(cfg.purpose === undefined || cfg.purpose === 'decrypt-only', 'unknown qualification purpose');
    assertCtChain(cfg.chainId, 'ct1-zama');
    requireInput(cfg.chainId !== 31337, 'the local mock chain is not a qualification target');
    manifestForChain(cfg.chainId, cfg.manifest);
    requireInput(Number.isInteger(cfg.requestTimeoutMs) && cfg.requestTimeoutMs > 0, 'requestTimeoutMs must be positive');
    pins = cfg.keyPins ?? CT1_FHE_KEY_PINS;
    const relayerUrl = manifestForChain(cfg.chainId, cfg.manifest).relayerUrl;
    // The key belongs to one relayer: a pin for another is refused before anything is downloaded.
    const supplied = pins[cfg.chainId];
    if (supplied !== undefined && supplied.relayerUrl !== relayerUrl) {
      throw new CtError('ARTIFACT_MISMATCH', 'the FHE key pin belongs to another relayer');
    }
    const destinations: QualificationDestinations = {
      chainId: cfg.chainId,
      rpcUrl: cfg.rpcUrl,
      relayerUrl,
      keyOrigins: cfg.purpose === 'decrypt-only' ? [] : pins[cfg.chainId]?.origins ?? [],
      ...(cfg.purpose === undefined ? {} : { purpose: cfg.purpose }),
    };
    if (cfg.disclosureDigest !== (await qualificationDisclosureDigest(destinations))) {
      throw new CtError('CAPABILITY_REFUSED', 'the current disclosure was not acknowledged for these destinations');
    }
  } catch (e) {
    if (e instanceof CtError) throw e;
    throw new CtError('INVALID_INPUT', 'qualification config is invalid');
  }
  const authority = deps.authority;
  const pin = pins[cfg.chainId];
  const decryptOnly = cfg.purpose === 'decrypt-only';
  const { key, moduleVersions } = await authority.run('artifact', async (lease) => {
    if (!pin) throw new CtError('ARTIFACT_UNPINNED', 'no reviewed FHE key pin for this chain');
    // Recovery must enforce the same reviewed-pin prerequisite, even without a download.
    if (decryptOnly) assertKeyPin(pin, cfg.chainId);
    const key = decryptOnly ? undefined : await guarded(lease, () => loadVerifiedFheKey(cfg.chainId, { fetch: deps.fetch, signal: lease.signal, pins }));
    return { key, moduleVersions: { tfhe: pin.tfhe, kms: pin.kms, checkCompatibility: 'throw' as const } };
  });
  const relayer = { ...(key === undefined ? {} : { fheEncryptionKey: key }), timeout: cfg.requestTimeoutMs };
  const inner =
    deps.port?.(relayer) ??
    createZamaSdkPort({
      rpcUrls: { [cfg.chainId]: cfg.rpcUrl },
      runtime: cfg.runtime,
      manifest: cfg.manifest,
      relayer: {
        ...relayer,
        moduleVersions,
      },
    });
  return {
    capabilities: decryptOnly ? Object.freeze({ ...QUALIFICATION_CAPABILITIES, encrypt: 'refused' as const }) : QUALIFICATION_CAPABILITIES,
    backend: (kind, signal) =>
      new ZamaBackend(
        new GuardedZamaPort({ inner, authority, decryptOnly, chainId: cfg.chainId, requestTimeoutMs: cfg.requestTimeoutMs, kind, ...(signal ? { signal } : {}) }),
        cfg.manifest,
      ),
    requestTransportIsolation: () => {
      throw new CtError('CAPABILITY_REFUSED', 'per-job transport isolation is not supported by the pinned SDK');
    },
  };
}
