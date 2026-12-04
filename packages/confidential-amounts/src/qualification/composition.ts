import type { Hex } from 'viem';
import { UINT64_MAX } from '../abi.js';
import { CtError, requireInput, type CtErrorCode } from '../errors.js';
import { assertCtChain, manifestForChain, type CtManifest } from '../manifest.js';
import { ZamaBackend, type ZamaRequestOptions, type ZamaSdkPort, type ZamaSession } from '../backends/zama.js';
import { createZamaSdkPort } from '../backends/zama-sdk.js';
import {
  assertInputProof,
  assertSdkHandle,
  CT1_FHE_KEY_PINS,
  loadVerifiedFheKey,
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

/** Configuration of one composition. Snapshotted (deep-copied and frozen) before the first await. */
export interface QualificationConfig {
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
}

/** Injected effects. `port` replaces the real SDK (tests); `fetch` is the only egress for key artifacts. */
export interface QualificationDeps {
  readonly authority: SessionAuthority;
  readonly fetch: ArtifactFetch;
  readonly port?: (pins: { fheEncryptionKey: VerifiedFheKey; timeout: number }) => ZamaSdkPort;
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
 * result is checked after the await (lease still valid, handle/proof/value well-formed for this chain).
 * When the lease is aborted (cancel, deadline, lock) the inner session is closed at once, which terminates its worker;
 * the pending call then rejects and a late result is discarded.
 */
export class GuardedZamaPort implements ZamaSdkPort {
  readonly #inner: ZamaSdkPort;
  readonly #authority: SessionAuthority;
  readonly #chainId: number;
  readonly #requestTimeoutMs: number;
  readonly #signal: AbortSignal | undefined;
  readonly #kind: LeaseKind;

  public constructor(o: {
    inner: ZamaSdkPort;
    authority: SessionAuthority;
    chainId: number;
    requestTimeoutMs: number;
    kind: LeaseKind;
    signal?: AbortSignal;
  }) {
    this.#inner = o.inner;
    this.#authority = o.authority;
    this.#chainId = o.chainId;
    this.#requestTimeoutMs = o.requestTimeoutMs;
    this.#signal = o.signal;
    this.#kind = o.kind;
  }

  public async open(o: { chainId: number; stealthKey?: Hex }): Promise<ZamaSession> {
    requireInput(o.chainId === this.#chainId, 'session chain differs from the composition chain');
    const lease = await this.#authority.acquire(this.#kind, this.#signal);
    let inner: ZamaSession | undefined;
    let closed = false;
    let opening = true;
    const closeInner = (s: ZamaSession | undefined): void => {
      try {
        s?.close();
      } catch {
        // Contained: a failing terminate must not surface a raw SDK error.
      }
    };
    // SDK init (WASM load, key import) cannot be cancelled. While it runs the lease stays held, even after the
    // caller was rejected, so a second SDK instance never starts beside it; a session that arrives late is closed.
    const close = (): void => {
      if (closed) return;
      closed = true;
      closeInner(inner);
      if (!opening) lease.release();
    };
    lease.signal.addEventListener('abort', () => closeInner(inner), { once: true });
    const pending = (async () => this.#inner.open(o))();
    pending.then(
      (s) => {
        opening = false;
        if (closed) {
          closeInner(s);
          lease.release();
        }
      },
      () => {
        opening = false;
        if (closed) lease.release();
      },
    );
    try {
      inner = await guarded(lease, () => pending);
    } catch (e) {
      close();
      throw e;
    }
    const s = inner;
    const ro = (): ZamaRequestOptions => ({ signal: lease.signal, timeout: Math.max(1, Math.min(this.#requestTimeoutMs, lease.remainingMs())) });
    return {
      encrypt: async (p) => {
        const r = await guarded(lease, () => s.encrypt(p, ro()));
        assertSdkHandle(r.handle, { chainId: this.#chainId, input: true });
        assertInputProof(r.inputProof);
        return { handle: r.handle, inputProof: r.inputProof };
      },
      decryptValue: async (p) => {
        const v = await guarded(lease, () => s.decryptValue(p, ro()), { code: 'DECRYPT_FAILED', message: 'user decryption failed' });
        return assertUint64(v);
      },
      decryptPublic: async (h) => {
        const r = await guarded(lease, () => s.decryptPublic(h, ro()), {
          code: 'PROOF_UNAVAILABLE',
          message: 'public decryption proof unavailable',
        });
        assertInputProof(r.decryptionProof);
        return { cleartext: assertUint64(r.cleartext), decryptionProof: r.decryptionProof };
      },
      close,
    };
  }
}

/** @internal Rejects a decrypted value outside euint64 (a malformed or malicious response). */
function assertUint64(v: unknown): bigint {
  if (typeof v !== 'bigint' || v < 0n || v > UINT64_MAX) throw new CtError('RESPONSE_INVALID', 'SDK returned an out-of-range value');
  return v;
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
  readonly capabilities: typeof QUALIFICATION_CAPABILITIES;
  /** Backend for one operation; `signal` cancels it. Each call to this returns a fresh guarded backend. */
  backend(kind: LeaseKind, signal?: AbortSignal): ZamaBackend;
  /** Always throws `CAPABILITY_REFUSED`: per-job transport isolation is not available with this SDK. */
  requestTransportIsolation(): never;
}

/**
 * Builds the composition. Validates and snapshots `config` before any await, then downloads and verifies the pinned
 * FHE key under a lease (refused with `ARTIFACT_UNPINNED` while no reviewed pin exists). The key bytes are public data;
 * they are kept in memory for this composition only and never persisted.
 */
export async function createQualificationComposition(
  config: QualificationConfig,
  deps: QualificationDeps,
): Promise<QualificationComposition> {
  requireInput(config.marker === QUALIFICATION_ONLY, 'qualification marker is required');
  const cfg = snapshot(config);
  assertCtChain(cfg.chainId, 'ct1-zama');
  requireInput(cfg.chainId !== 31337, 'the local mock chain is not a qualification target');
  manifestForChain(cfg.chainId, cfg.manifest);
  requireInput(Number.isInteger(cfg.requestTimeoutMs) && cfg.requestTimeoutMs > 0, 'requestTimeoutMs must be positive');
  const pins = cfg.keyPins ?? CT1_FHE_KEY_PINS;
  const authority = deps.authority;
  const key = await authority.run('artifact', (lease) =>
    guarded(lease, () => loadVerifiedFheKey(cfg.chainId, { fetch: deps.fetch, signal: lease.signal, pins })),
  );
  const pin = pins[cfg.chainId] as FheKeyPin;
  const inner =
    deps.port?.({ fheEncryptionKey: key, timeout: cfg.requestTimeoutMs }) ??
    createZamaSdkPort({
      rpcUrls: { [cfg.chainId]: cfg.rpcUrl },
      runtime: cfg.runtime,
      manifest: cfg.manifest,
      relayer: {
        fheEncryptionKey: key,
        moduleVersions: { tfhe: pin.tfhe, kms: pin.kms, checkCompatibility: 'throw' },
        timeout: cfg.requestTimeoutMs,
        fetchRetries: 0,
      },
    });
  return {
    capabilities: QUALIFICATION_CAPABILITIES,
    backend: (kind, signal) =>
      new ZamaBackend(
        new GuardedZamaPort({ inner, authority, chainId: cfg.chainId, requestTimeoutMs: cfg.requestTimeoutMs, kind, ...(signal ? { signal } : {}) }),
        cfg.manifest,
      ),
    requestTransportIsolation: () => {
      throw new CtError('CAPABILITY_REFUSED', 'per-job transport isolation is not supported by the pinned SDK');
    },
  };
}
