/**
 * P04 offline invoice provider facade.
 *
 * Purpose: create, authenticate, encrypt, open and export invoices locally through scoped, nonserializable handles,
 * with preview → explicit grant → single approved sink export, session/cancel/deadline rechecks after every await,
 * and one expensive KDF per provider at a time. All cryptography and wire formats are `@ghostpay/invoice-schema`
 * (ADR-0002 signing, ADR-0005 `A256GCM`, ADR-0020 `A256GCM-PW`); this module never alters signed bytes.
 * Dormant: no application imports it. Licence: UNLICENSED (GhostPay).
 *
 * @security JavaScript cannot guarantee erasure of strings (fragments, passphrases, decrypted notes). Key bytes are
 * copied into the provider and zero-filled on dispose; that is best effort against later reads, not a guarantee.
 */
import {
  FRAGMENT_PREFIX,
  InvoiceError,
  MAX_PASSPHRASE_BYTES,
  MAX_PAYMENT_REQUEST_FILE_BYTES,
  PAYMENT_REQUEST_FILE_NAME,
  SCRYPT_ALLOWED_N,
  createInvoice,
  encodeFragment,
  invoiceDigest,
  openFragment,
  serializePaymentRequestFile,
  signInvoice,
  signerPublicKeyHex,
  type Invoice,
  type ParsedInvoice,
} from '@ghostpay/invoice-schema';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { buildNewInvoice, metaAddressKeys, validateDraft } from './draft.js';
import { createHandleRegistry, type HandleKind } from './handles.js';
import {
  buildFragmentUrl,
  extractFragmentFromRequestFile,
  extractFragmentFromText,
  readBoundedFileText,
  validateLinkBaseUrl,
} from './importer.js';
import { disclosureCodesFor } from './policy.js';
import { markAuthenticOpened } from './provenance.js';
import { legacySecondsToEpochMs } from './time.js';
import {
  DISCLOSURE_CODES,
  LIMITS,
  MAX_EPOCH_MS,
  MIN_CLOCK_MS,
  fail,
  ok,
  type CapabilityDescriptorV1,
  type DisclosureCode,
  type ExportMedium,
  type ExportPayload,
  type InvoiceArtifactSink,
  type InvoiceExportGrant,
  type InvoiceExportPreviewV1,
  type KeyRole,
  type ModuleResult,
  type OpenOptions,
  type OpenedInvoiceV1,
  type OperationContext,
  type P04ErrorCode,
  type PreparedInvoiceV1,
  type ProtectionMode,
  type ProviderDeps,
  type RevealedPrivateFieldsV1,
  type SecretHandle,
} from './types.js';

/** Implementation version reported by {@link OfflineInvoiceProvider.capability}. */
export const P04_IMPLEMENTATION_VERSION = '0.1.0';

const OPERATION_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const SINK_ID_RE = /^[a-z][a-z0-9.-]{0,63}$/;
const PREVIEW_ID_RE = /^[0-9a-f]{32}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const PINNED_KEY_RE = /^0[23][0-9a-fA-F]{64}$/;
const MEDIA: readonly ExportMedium[] = ['url', 'qr', 'file'];
const KEY_ROLES: readonly KeyRole[] = ['spend', 'view', 'invoice-authentication'];

/** The P04 provider surface (SPEC §4, adapted; see DEVIATIONS.md). */
export interface OfflineInvoiceProvider {
  /** Copies a 32-byte secp256k1 scalar into provider scope tagged with its role (P06 stand-in). */
  importSigningKey(key: Uint8Array, role: KeyRole): ModuleResult<SecretHandle>;
  /** Wraps an out-of-band passphrase; policy is enforced by invoice-schema when used. */
  createPassphrase(passphrase: string): ModuleResult<SecretHandle>;
  /** Bounded intake of untrusted link/QR text or payment-request file text. Unverified until {@link open}. */
  importArtifact(text: string, medium: ExportMedium): ModuleResult<SecretHandle>;
  /** Reads a file-like object only after its declared size passes the request-file bound. */
  importArtifactFile(
    file: { readonly size: number; text(): Promise<string> },
    ctx: OperationContext,
  ): Promise<ModuleResult<SecretHandle>>;
  prepare(
    draft: unknown,
    signer: SecretHandle,
    ctx: OperationContext,
    passphrase?: SecretHandle,
  ): Promise<ModuleResult<PreparedInvoiceV1>>;
  open(
    artifact: SecretHandle,
    passphrase: SecretHandle | undefined,
    ctx: OperationContext,
    options?: OpenOptions,
  ): Promise<ModuleResult<OpenedInvoiceV1>>;
  revealPrivateFields(handle: SecretHandle, ctx: OperationContext): ModuleResult<RevealedPrivateFieldsV1>;
  previewExport(
    artifact: SecretHandle,
    medium: ExportMedium,
    sink: InvoiceArtifactSink,
    ctx: OperationContext,
  ): ModuleResult<InvoiceExportPreviewV1>;
  authorizeExport(
    previewId: string,
    approvedArtifactDigest: string,
    ctx: OperationContext,
  ): ModuleResult<InvoiceExportGrant>;
  export(
    artifact: SecretHandle,
    grant: InvoiceExportGrant,
    sink: InvoiceArtifactSink,
    ctx: OperationContext,
  ): Promise<ModuleResult<{ readonly published: boolean }>>;
  /**
   * Disposes any provider handle (artifact, key, passphrase, grant or private fields). For an artifact it also
   * disposes every preview, grant and private-field handle derived from it and aborts its in-flight deliveries.
   */
  revokeArtifact(artifact: SecretHandle): void;
  /** Disposes every handle, preview and grant and aborts in-flight deliveries (lock, seller replacement, teardown). */
  lock(): void;
  capability(): CapabilityDescriptorV1;
}

interface VerifiedArtifact {
  readonly invoice: Invoice;
  readonly canonicalDigest: string;
  readonly protection: ProtectionMode;
  readonly disclosureCodes: readonly DisclosureCode[];
}

interface ArtifactEntry {
  readonly fragment: string;
  readonly artifactDigest: string;
  /** Set by `prepare` or by a successful `open`; an unverified artifact can never be exported. */
  verified: VerifiedArtifact | undefined;
  /** One private-fields handle per artifact, reused by repeated opens while it is live. */
  privateFields: SecretHandle | undefined;
}

interface KeyEntry {
  readonly role: KeyRole;
  readonly key: Uint8Array;
  readonly publicKey: string;
}

interface PassphraseEntry {
  readonly value: string;
}

interface PrivateFieldsEntry {
  readonly artifact: SecretHandle;
  readonly fields: RevealedPrivateFieldsV1;
}

/** Sink fields read once at registration; later mutation of the consumer object changes nothing. */
interface SinkRecord {
  readonly sinkId: string;
  readonly media: readonly ExportMedium[];
  readonly deliver: (payload: ExportPayload, signal: AbortSignal) => Promise<void> | void;
}

interface PreviewEntry {
  readonly artifact: SecretHandle;
  readonly artifactDigest: string;
  readonly payloadDigest: string;
  readonly medium: ExportMedium;
  readonly sink: InvoiceArtifactSink;
  readonly sinkRecord: SinkRecord;
  readonly operationId: string;
  readonly sessionEpoch: number;
  readonly validUntilMs: number;
  /** Signals of every operation the authority passed through; aborting any of them voids it. */
  readonly signals: readonly AbortSignal[];
}

type GrantEntry = PreviewEntry;

/** Context fields read once at the start; later checks never re-read consumer getters. */
interface ContextSnapshot {
  readonly operationId: string;
  readonly sessionEpoch: number;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
}

/** Live operation guard: rechecked before and after every await. */
interface Guard extends ContextSnapshot {
  /** Validated clock reading at the start of the operation. */
  readonly startMs: number;
  check(): P04ErrorCode | undefined;
}

interface OpenPolicy {
  readonly pinnedSigners: readonly string[] | undefined;
  readonly requirePinnedSigner: boolean;
}

/** Fail closed: a signal whose `aborted` is not exactly `false`, or whose getter throws, counts as aborted. */
function isAborted(signal: AbortSignal): boolean {
  try {
    return signal.aborted !== false;
  } catch {
    return true;
  }
}

function anyAborted(signals: readonly AbortSignal[]): boolean {
  return signals.some(isAborted);
}

/** The intrinsic TypedArray length accessor: reads the internal slot, not an overridable `length` property. */
const typedArrayLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype) as object,
  'length',
) as { readonly get: (this: Uint8Array) => number };

/** Copies exactly 32 key bytes without consulting overridable properties or iterators. */
function copyKeyBytes(key: unknown): Uint8Array | undefined {
  try {
    if (!(key instanceof Uint8Array) || typedArrayLength.get.call(key) !== 32) return undefined;
    const copy = new Uint8Array(32);
    copy.set(key);
    return copy;
  } catch {
    // A proxy or detached buffer has no usable internal slot.
    return undefined;
  }
}

/** Reads untrusted context fields exactly once. Throwing getters and malformed values yield `undefined`. */
function readContext(ctx: unknown): ContextSnapshot | undefined {
  try {
    if (typeof ctx !== 'object' || ctx === null) return undefined;
    const { operationId, sessionEpoch, signal, deadlineMs } = ctx as Record<string, unknown>;
    if (
      typeof operationId !== 'string' ||
      !OPERATION_ID_RE.test(operationId) ||
      typeof sessionEpoch !== 'number' ||
      !Number.isSafeInteger(sessionEpoch) ||
      typeof signal !== 'object' ||
      signal === null ||
      typeof (signal as { aborted?: unknown }).aborted !== 'boolean' ||
      typeof deadlineMs !== 'number' ||
      !Number.isSafeInteger(deadlineMs)
    )
      return undefined;
    return { operationId, sessionEpoch, signal: signal as AbortSignal, deadlineMs };
  } catch {
    return undefined;
  }
}

/** Reads untrusted open options exactly once and copies the pin list before any await. */
function readOpenOptions(options: unknown): OpenPolicy | undefined {
  if (options === undefined) return { pinnedSigners: undefined, requirePinnedSigner: false };
  try {
    if (typeof options !== 'object' || options === null) return undefined;
    const { pinnedSigners, requirePinnedSigner } = options as Record<string, unknown>;
    if (requirePinnedSigner !== undefined && typeof requirePinnedSigner !== 'boolean') return undefined;
    let pins: string[] | undefined;
    if (pinnedSigners !== undefined) {
      if (!Array.isArray(pinnedSigners)) return undefined;
      // Length is read once: a getter or proxy cannot grow the list past the cap while it is being copied.
      const n: unknown = pinnedSigners.length;
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > LIMITS.maxPinnedSigners)
        return undefined;
      pins = [];
      for (let i = 0; i < n; i++) {
        const k: unknown = pinnedSigners[i];
        if (typeof k !== 'string' || !PINNED_KEY_RE.test(k)) return undefined;
        pins.push(k.toLowerCase());
      }
    }
    return {
      pinnedSigners: pins === undefined ? undefined : Object.freeze(pins),
      requirePinnedSigner: requirePinnedSigner === true,
    };
  } catch {
    return undefined;
  }
}

function sha256Tag(text: string): string {
  return `sha256:${bytesToHex(sha256(utf8ToBytes(text)))}`;
}

function canonicalTag(invoice: Invoice): string {
  return `keccak256:${bytesToHex(invoiceDigest(invoice))}`;
}

function utf8Length(text: string): number {
  return utf8ToBytes(text).length;
}

/**
 * The apps/web `reviewInvoice` totals rule: signed line items plus the signed tax equal the signed fiat total.
 * Integer math only; any malformed value fails closed as a mismatch.
 */
function lineItemsMatchFiat(invoice: {
  readonly lineItems: readonly { readonly quantity: string; readonly unitMinorUnits: string }[];
  readonly tax: { readonly minorUnits: string };
  readonly fiat: { readonly minorUnits: string };
}): boolean {
  try {
    let total = BigInt(invoice.tax.minorUnits);
    for (const li of invoice.lineItems) total += BigInt(li.quantity) * BigInt(li.unitMinorUnits);
    return total === BigInt(invoice.fiat.minorUnits);
  } catch {
    return false;
  }
}

/** Maps invoice-schema failures to closed P04 codes. Unknown throwables become `INTERNAL`; nothing is echoed. */
function mapInvoiceError(err: unknown, phase: 'prepare' | 'open'): P04ErrorCode {
  if (!(err instanceof InvoiceError)) return 'INTERNAL';
  switch (err.code) {
    case 'FRAGMENT_TOO_LARGE':
      return 'ARTIFACT_TOO_LARGE';
    case 'DECRYPT':
      return 'ARTIFACT_TAMPERED';
    case 'UNSUPPORTED':
      return phase === 'open' ? 'ARTIFACT_UNSUPPORTED' : 'INTERNAL';
    case 'INVALID_SIGNATURE':
      return 'INVALID_SIGNATURE';
    case 'UNTRUSTED_SIGNER':
      return 'UNTRUSTED_SIGNER';
    case 'PASSPHRASE_REQUIRED':
      return 'PASSPHRASE_REQUIRED';
    case 'PASSPHRASE_UNEXPECTED':
      return 'PASSPHRASE_UNEXPECTED';
    case 'PASSPHRASE_POLICY':
      return 'PASSPHRASE_POLICY';
    case 'PASSPHRASE':
      return 'WRONG_PASSPHRASE';
    case 'FRAGMENT_FORMAT':
    case 'BASE64URL':
    case 'UTF8':
    case 'JSON':
    case 'NON_CANONICAL':
    case 'SCHEMA':
    case 'FORBIDDEN_CHARACTER':
      return phase === 'open' ? 'ARTIFACT_MALFORMED' : 'DRAFT_INVALID';
    default:
      // SIGNING / RANDOMNESS: internal invariant or platform failure.
      return 'INTERNAL';
  }
}

function retryable(code: P04ErrorCode): boolean {
  return code === 'BUSY' || code === 'PASSPHRASE_REQUIRED' || code === 'WRONG_PASSPHRASE';
}

function failCode<T>(code: P04ErrorCode): ModuleResult<T> {
  return fail<T>(code, retryable(code));
}

function validateDeps(deps: ProviderDeps): {
  linkBase: string;
  sinks: ReadonlyMap<InvoiceArtifactSink, SinkRecord>;
} {
  if (typeof deps.clock !== 'function' || typeof deps.currentSessionEpoch !== 'function')
    throw new TypeError('P04 provider: clock and currentSessionEpoch are required');
  const base = validateLinkBaseUrl(deps.linkBaseUrl);
  if (!base.ok) throw new TypeError('P04 provider: invalid linkBaseUrl');
  if (deps.scryptN !== undefined && !SCRYPT_ALLOWED_N.includes(deps.scryptN))
    throw new TypeError('P04 provider: scryptN outside the invoice-schema allow-list');
  const ids = new Set<string>();
  const sinks = new Map<InvoiceArtifactSink, SinkRecord>();
  for (const sink of deps.sinks) {
    if (typeof sink !== 'object' || sink === null) throw new TypeError('P04 provider: invalid sink');
    // Snapshot: identity stays the binding, but id, media and deliver are fixed at registration.
    const { sinkId, media, deliver } = sink as unknown as Record<string, unknown>;
    if (
      typeof sinkId !== 'string' ||
      !SINK_ID_RE.test(sinkId) ||
      typeof deliver !== 'function' ||
      !Array.isArray(media) ||
      media.length === 0 ||
      !(media as readonly unknown[]).every(
        (m) => typeof m === 'string' && (MEDIA as readonly string[]).includes(m),
      )
    )
      throw new TypeError('P04 provider: invalid sink');
    if (ids.has(sinkId)) throw new TypeError('P04 provider: duplicate sinkId');
    ids.add(sinkId);
    sinks.set(
      sink,
      Object.freeze({
        sinkId,
        media: Object.freeze([...(media as readonly ExportMedium[])]),
        deliver: deliver as SinkRecord['deliver'],
      }),
    );
  }
  return { linkBase: base.value, sinks };
}

/**
 * Creates a P04 provider. Configuration is trusted composition-root input and throws `TypeError` when invalid;
 * every runtime entry point returns a {@link ModuleResult} and never throws for untrusted input.
 *
 * @param deps Injected clock, session epoch, link base, closed sink set and optional test RNG / scrypt N.
 * @returns A provider whose handles are valid only within the session epoch they were issued in.
 * @security Network-free: no fetch, storage, logging or DOM access. The composition root owns sinks.
 */
export function createOfflineInvoiceProvider(deps: ProviderDeps): OfflineInvoiceProvider {
  const { linkBase, sinks } = validateDeps(deps);
  const registry = createHandleRegistry(LIMITS.maxLiveHandles);
  const previews = new Map<string, PreviewEntry>();
  let boundEpoch: number | undefined;
  /** Highest epoch ever sampled. The epoch contract is strictly increasing; a lower reading is refused. */
  let highestEpoch: number | undefined;
  /** Set by an invalid reading: the next valid reading disposes again (handles may be issued re-entrantly). */
  let disposeOnNextValidEpoch = false;
  /** In-flight sink deliveries: their abort scope and the artifact being exported. */
  const deliveries = new Map<AbortController, SecretHandle>();
  /** Incremented by every full disposal (lock or epoch change); in-flight guards compare against it. */
  let generation = 0;
  let kdfBusy = false;
  const rng = deps.unsafeTestRng;

  /** Reads the injected clock; a throw or any reading outside [MIN_CLOCK_MS, MAX_EPOCH_MS] fails closed as +∞. */
  function now(): number {
    let t: unknown;
    try {
      t = deps.clock();
    } catch {
      return Number.POSITIVE_INFINITY;
    }
    return typeof t === 'number' && Number.isSafeInteger(t) && t >= MIN_CLOCK_MS && t <= MAX_EPOCH_MS
      ? t
      : Number.POSITIVE_INFINITY;
  }

  /**
   * The only reader of the epoch source. Any change it sees, from any entry point, guard check or eligibility
   * liveness check, disposes every handle, preview, grant and in-flight delivery. Returns the reading, or
   * `undefined` (callers fail `STALE_SESSION`) when the source throws, returns anything but a safe integer, or goes
   * below an epoch already seen; such a reading also disposes everything.
   */
  function sampleEpoch(): number | undefined {
    let current: unknown;
    try {
      current = deps.currentSessionEpoch();
    } catch {
      current = undefined;
    }
    // State is updated before disposing: disposal aborts deliveries, whose listeners may re-enter the provider.
    if (
      typeof current !== 'number' ||
      !Number.isSafeInteger(current) ||
      (highestEpoch !== undefined && current < highestEpoch)
    ) {
      const hadState = boundEpoch !== undefined || disposeOnNextValidEpoch;
      boundEpoch = undefined;
      disposeOnNextValidEpoch = true;
      if (hadState) disposeEverything();
      return undefined;
    }
    const changed = disposeOnNextValidEpoch || (boundEpoch !== undefined && boundEpoch !== current);
    boundEpoch = current;
    highestEpoch = current;
    disposeOnNextValidEpoch = false;
    if (changed) disposeEverything();
    return current;
  }

  /** Aborts a delivery scope. A sink can sabotage its signal's dispatch (Node), so a throw is contained. */
  function abortScope(scope: AbortController): void {
    try {
      scope.abort();
    } catch {
      // The signal is still marked aborted; the post-delivery checks report the outcome.
    }
  }

  /**
   * Aborts the sink signal of every in-flight delivery the predicate selects. Iterates the live map, so a delivery
   * that an abort listener starts re-entrantly is visited (and aborted) too.
   */
  function abortDeliveries(select: (artifact: SecretHandle) => boolean): void {
    for (const [scope, artifact] of deliveries) {
      if (select(artifact) && deliveries.delete(scope)) abortScope(scope);
    }
  }

  /**
   * Disposes first (so abort listeners find no grant to re-export with), then aborts deliveries, then disposes again
   * and bumps the generation again: neither a handle nor an operation that an abort listener started re-entrantly
   * survives.
   */
  function disposeEverything(): void {
    generation += 1;
    registry.disposeAll();
    previews.clear();
    abortDeliveries(() => true);
    registry.disposeAll();
    previews.clear();
    // An async operation an abort listener started above captured the intermediate generation: make it stale too.
    generation += 1;
  }

  function purgeExpiredPreviews(at: number): void {
    for (const [id, p] of previews) if (at >= p.validUntilMs || anyAborted(p.signals)) previews.delete(id);
  }

  /** Validates the context and returns a guard that rechecks epoch, cancellation and the capped deadline. */
  function begin(ctx: OperationContext): ModuleResult<Guard> {
    const snapshot = readContext(ctx);
    if (snapshot === undefined) return failCode('CONTEXT_INVALID');
    const startMs = now();
    if (startMs === Number.POSITIVE_INFINITY) return failCode('INTERNAL');
    if (sampleEpoch() === undefined) return failCode('STALE_SESSION');
    const { sessionEpoch, signal } = snapshot;
    const deadline = Math.min(snapshot.deadlineMs, startMs + LIMITS.operationBudgetMs);
    const startGeneration = generation;
    const guard: Guard = {
      ...snapshot,
      startMs,
      check() {
        // Consumer code (the signal getter) runs first, so a lock it triggers is seen by the session check below.
        const aborted = isAborted(signal);
        const late = now() >= deadline;
        // lock() without an epoch change still invalidates every in-flight operation.
        const epoch = sampleEpoch();
        if (epoch === undefined || sessionEpoch !== epoch || startGeneration !== generation)
          return 'STALE_SESSION';
        if (aborted) return 'CANCELLED';
        if (late) return 'DEADLINE';
        return undefined;
      },
    };
    const first = guard.check();
    return first === undefined ? ok(guard) : failCode(first);
  }

  /** Disposes grants that can never be used again (aborted operation or past their window). */
  function purgeDeadGrants(at: number): void {
    registry.disposeWhere((kind, value) => {
      if (kind !== 'grant') return false;
      const g = value as GrantEntry;
      return at >= g.validUntilMs || anyAborted(g.signals);
    });
  }

  /**
   * Issues a handle. Purging dead grants reads their signals (consumer getters) after the caller's last check, so a
   * lock they trigger wins (`STALE_SESSION`) and `stillValid` re-checks the caller's inputs (`INVALID_HANDLE`).
   */
  function issue<T>(
    kind: HandleKind,
    value: T,
    onDispose?: (v: T) => void,
    stillValid?: () => boolean,
  ): ModuleResult<SecretHandle> {
    const before = generation;
    purgeDeadGrants(now());
    if (generation !== before) return failCode('STALE_SESSION');
    if (stillValid !== undefined && !stillValid()) return failCode('INVALID_HANDLE');
    const handle = registry.issue(kind, value, onDispose);
    return handle === undefined ? failCode('HANDLE_LIMIT') : ok(handle);
  }

  function resolveArtifact(handle: unknown): ArtifactEntry | undefined {
    return registry.resolve<ArtifactEntry>(handle, 'artifact');
  }

  function issueArtifact(
    fragment: string,
    verified: VerifiedArtifact | undefined,
    stillValid?: () => boolean,
  ): ModuleResult<SecretHandle> {
    const entry: ArtifactEntry = {
      fragment,
      artifactDigest: sha256Tag(fragment),
      verified,
      privateFields: undefined,
    };
    return issue('artifact', entry, undefined, stillValid);
  }

  function randomId(): string {
    const bytes = new Uint8Array(16);
    (rng ?? globalThis.crypto).getRandomValues(bytes);
    return bytesToHex(bytes);
  }

  function expired(invoice: Invoice, atMs: number): boolean {
    return atMs >= invoice.expiresAt * 1000;
  }

  /** Builds the exact bytes a sink receives for one medium. Never stored outside the call. */
  function buildPayload(fragment: string, medium: ExportMedium): ModuleResult<ExportPayload> {
    if (medium === 'file') {
      return ok(
        Object.freeze({
          medium,
          text: serializePaymentRequestFile(fragment),
          fileName: PAYMENT_REQUEST_FILE_NAME,
          mimeType: 'application/json',
        }),
      );
    }
    const url = buildFragmentUrl(linkBase, fragment);
    if (!url.ok) return url;
    if (medium === 'qr' && utf8Length(url.value) > LIMITS.maxQrBytes) return failCode('QR_CAPACITY');
    return ok(Object.freeze({ medium, text: url.value }));
  }

  function dropDerived(artifact: SecretHandle): void {
    registry.disposeWhere((kind, value) => {
      if (kind === 'grant') return (value as GrantEntry).artifact === artifact;
      if (kind === 'private-fields') return (value as PrivateFieldsEntry).artifact === artifact;
      return false;
    });
    for (const [id, p] of previews) if (p.artifact === artifact) previews.delete(id);
  }

  const provider: OfflineInvoiceProvider = {
    importSigningKey(key, role) {
      if (sampleEpoch() === undefined) return failCode('STALE_SESSION');
      if (!KEY_ROLES.includes(role)) return failCode('KEY_ROLE');
      const copy = copyKeyBytes(key);
      if (copy === undefined) return failCode('KEY_ROLE');
      let publicKey: string;
      try {
        publicKey = signerPublicKeyHex(copy);
      } catch {
        copy.fill(0);
        return failCode('KEY_ROLE');
      }
      // P06 stand-in: roles are caller-asserted, but one key is never live under two roles at once.
      const otherRole = (): boolean =>
        registry.some(
          (kind, value) =>
            kind === 'signing-key' &&
            (value as KeyEntry).publicKey === publicKey &&
            (value as KeyEntry).role !== role,
        );
      if (otherRole()) {
        copy.fill(0);
        return failCode('KEY_ROLE');
      }
      const entry: KeyEntry = { role, key: copy, publicKey };
      // Re-checked after the grant purge inside `issue`, which runs consumer getters that may import this key again.
      const issued = issue(
        'signing-key',
        entry,
        (e) => e.key.fill(0),
        () => !otherRole(),
      );
      if (!issued.ok) copy.fill(0);
      return !issued.ok && issued.code === 'INVALID_HANDLE' ? failCode('KEY_ROLE') : issued;
    },

    createPassphrase(passphrase) {
      if (sampleEpoch() === undefined) return failCode('STALE_SESSION');
      // Coarse pre-check in UTF-16 units only (bounds memory); invoice-schema enforces the exact NFKC/UTF-8 policy.
      if (
        typeof passphrase !== 'string' ||
        passphrase.length === 0 ||
        passphrase.length > MAX_PASSPHRASE_BYTES
      )
        return failCode('PASSPHRASE_POLICY');
      const entry: PassphraseEntry = { value: passphrase };
      return issue('passphrase', entry);
    },

    importArtifact(text, medium) {
      if (sampleEpoch() === undefined) return failCode('STALE_SESSION');
      let fragment: ModuleResult<string>;
      if (medium === 'url' || medium === 'qr') fragment = extractFragmentFromText(text);
      else if (medium === 'file') fragment = extractFragmentFromRequestFile(text);
      else return failCode('MEDIUM_UNSUPPORTED');
      if (!fragment.ok) return fragment;
      return issueArtifact(fragment.value, undefined);
    },

    async importArtifactFile(file, ctx) {
      const started = begin(ctx);
      if (!started.ok) return started;
      const text = await readBoundedFileText(file, MAX_PAYMENT_REQUEST_FILE_BYTES);
      const late = started.value.check();
      if (late !== undefined) return failCode(late);
      if (!text.ok) return text;
      return provider.importArtifact(text.value, 'file');
    },

    async prepare(draft, signer, ctx, passphrase) {
      const started = begin(ctx);
      if (!started.ok) return started;
      const guard = started.value;
      const startMs = guard.startMs;
      const valid = validateDraft(draft, startMs);
      if (!valid.ok) return valid;
      const d = valid.value;

      const key = registry.resolve<KeyEntry>(signer, 'signing-key');
      if (key === undefined) return failCode('INVALID_HANDLE');
      // P04-A05: only the invoice-authentication role signs, and never with a key that is also a payment key.
      if (key.role !== 'invoice-authentication') return failCode('KEY_ROLE');
      const { spendPub, viewPub } = metaAddressKeys(d.metaAddress);
      if (key.publicKey === spendPub || key.publicKey === viewPub) return failCode('KEY_ROLE');

      let pass: PassphraseEntry | undefined;
      if (passphrase !== undefined) {
        pass = registry.resolve<PassphraseEntry>(passphrase, 'passphrase');
        if (pass === undefined) return failCode('INVALID_HANDLE');
      }
      if (d.protection === 'separate-secret' && pass === undefined) return failCode('PASSPHRASE_REQUIRED');
      if (d.protection !== 'separate-secret' && pass !== undefined) return failCode('PASSPHRASE_UNEXPECTED');

      const usesKdf = d.protection === 'separate-secret';
      if (usesKdf && kdfBusy) return failCode('BUSY');
      if (usesKdf) kdfBusy = true;
      try {
        let fragment: string;
        let invoice: Invoice;
        try {
          invoice = createInvoice(buildNewInvoice(d, startMs, key.publicKey), rng);
          const signed = signInvoice(invoice, key.key);
          fragment = await encodeFragment(signed, {
            encrypt: d.protection !== 'none',
            ...(pass === undefined ? {} : { passphrase: pass.value }),
            ...(usesKdf && deps.scryptN !== undefined ? { scryptN: deps.scryptN } : {}),
            ...(rng === undefined ? {} : { rng }),
          });
        } catch (err) {
          return failCode(mapInvoiceError(err, 'prepare'));
        }
        // Recheck after the await: a lock, cancellation, seller replacement or deadline discards the result.
        const late = guard.check();
        if (late !== undefined) return failCode(late);
        // A signer or passphrase revoked while encrypting wins over the in-flight result.
        if (registry.resolve<KeyEntry>(signer, 'signing-key') !== key) return failCode('INVALID_HANDLE');
        if (pass !== undefined && registry.resolve<PassphraseEntry>(passphrase, 'passphrase') !== pass)
          return failCode('INVALID_HANDLE');
        if (!fragment.startsWith(FRAGMENT_PREFIX)) return failCode('INTERNAL');
        const disclosureCodes = disclosureCodesFor(d.protection, d.removedPrivateFields);
        const verified: VerifiedArtifact = {
          invoice,
          canonicalDigest: canonicalTag(invoice),
          protection: d.protection,
          disclosureCodes,
        };
        const handle = issueArtifact(
          fragment,
          verified,
          () =>
            registry.resolve<KeyEntry>(signer, 'signing-key') === key &&
            (pass === undefined || registry.resolve<PassphraseEntry>(passphrase, 'passphrase') === pass),
        );
        if (!handle.ok) return handle;
        return ok(
          Object.freeze({
            version: 1 as const,
            artifact: handle.value,
            summary: Object.freeze({
              version: 1 as const,
              canonicalDigest: verified.canonicalDigest,
              artifactDigest: sha256Tag(fragment),
              encodedBytes: utf8Length(fragment),
              validation: 'offline-structural' as const,
              protection: d.protection,
              disclosureCodes,
            }),
          }),
        );
      } finally {
        if (usesKdf) kdfBusy = false;
      }
    },

    async open(artifact, passphrase, ctx, options) {
      const started = begin(ctx);
      if (!started.ok) return started;
      const guard = started.value;
      const entry = resolveArtifact(artifact);
      if (entry === undefined) return failCode('INVALID_HANDLE');
      let pass: PassphraseEntry | undefined;
      if (passphrase !== undefined) {
        pass = registry.resolve<PassphraseEntry>(passphrase, 'passphrase');
        if (pass === undefined) return failCode('INVALID_HANDLE');
      }
      const policy = readOpenOptions(options);
      if (policy === undefined) return failCode('CONTEXT_INVALID');
      const pinned = policy.pinnedSigners;
      const usesKdf = pass !== undefined;
      if (usesKdf && kdfBusy) return failCode('BUSY');
      if (usesKdf) kdfBusy = true;
      let parsed: ParsedInvoice;
      try {
        const result = await openFragment(entry.fragment, {
          ...(pinned === undefined ? {} : { pinnedSigners: pinned }),
          ...(policy.requirePinnedSigner ? { requirePinnedSigner: true } : {}),
          ...(pass === undefined ? {} : { passphrase: pass.value }),
        });
        if (result.status !== 'ok') return failCode('PASSPHRASE_REQUIRED');
        parsed = result.parsed;
      } catch (err) {
        return failCode(mapInvoiceError(err, 'open'));
      } finally {
        if (usesKdf) kdfBusy = false;
      }
      // Read the clock (consumer code) before the last check, so a lock it triggers is seen there.
      const openedAt = now();
      const late = guard.check();
      if (late !== undefined) return failCode(late);
      // The default parser reports an invalid signature instead of throwing; P04 rejects it outright.
      if (!parsed.verification.signatureValid) return failCode('INVALID_SIGNATURE');
      // The artifact or passphrase handle may have been revoked while decrypting.
      if (resolveArtifact(artifact) !== entry) return failCode('INVALID_HANDLE');
      if (pass !== undefined && registry.resolve<PassphraseEntry>(passphrase, 'passphrase') !== pass)
        return failCode('INVALID_HANDLE');

      const invoice = parsed.invoice;
      const protection: ProtectionMode = parsed.passphraseProtected
        ? 'separate-secret'
        : parsed.encrypted
          ? 'bearer-key'
          : 'none';
      const disclosureCodes = disclosureCodesFor(protection, []);
      const canonicalDigest = canonicalTag(invoice);
      if (entry.verified !== undefined && entry.verified.canonicalDigest !== canonicalDigest)
        return failCode('INTERNAL');

      const hasPrivateFields = invoice.lineItems.length > 0 || invoice.memo !== undefined;
      let privateFields: SecretHandle | undefined;
      if (hasPrivateFields) {
        const cached = entry.privateFields;
        if (cached !== undefined && registry.resolve(cached, 'private-fields') !== undefined) {
          privateFields = cached;
        } else {
          const fields: RevealedPrivateFieldsV1 = Object.freeze({
            ...(invoice.memo === undefined ? {} : { memo: invoice.memo }),
            lineItems: Object.freeze(invoice.lineItems.map((li) => Object.freeze({ ...li }))),
          });
          const issued = issue(
            'private-fields',
            { artifact, fields } satisfies PrivateFieldsEntry,
            undefined,
            () =>
              resolveArtifact(artifact) === entry &&
              (pass === undefined || registry.resolve<PassphraseEntry>(passphrase, 'passphrase') === pass),
          );
          if (!issued.ok) return issued;
          entry.privateFields = issued.value;
          privateFields = issued.value;
        }
      }
      const amount =
        invoice.amountPolicy.mode === 'fixed_token'
          ? Object.freeze({ mode: 'fixed_token' as const, amountAtomic: invoice.amountPolicy.tokenAmount })
          : Object.freeze({
              mode: 'fiat_quote' as const,
              currency: invoice.fiat.currency,
              minorUnits: invoice.fiat.minorUnits,
            });
      const buffer = invoice.bufferPolicy;
      const totalsConsistent = invoice.lineItems.length === 0 || lineItemsMatchFiat(invoice);
      const opened: OpenedInvoiceV1 = Object.freeze({
        version: 1 as const,
        validation: 'offline-structural' as const,
        invoiceVersion: invoice.v,
        canonicalDigest,
        artifactDigest: entry.artifactDigest,
        chainId: String(invoice.chainId),
        assetId: invoice.token,
        amount,
        recipientMetaAddress: invoice.metaAddress,
        feePolicy: invoice.feePolicy,
        referenceCurrency: invoice.fiat.currency,
        fiat: Object.freeze({ currency: invoice.fiat.currency, minorUnits: invoice.fiat.minorUnits }),
        quote: Object.freeze({
          source: invoice.quote.source,
          timestampMs: legacySecondsToEpochMs(invoice.quote.timestamp),
          expiresAtMs: legacySecondsToEpochMs(invoice.quote.expiresAt),
          maxSlippageBps: invoice.quote.maxSlippageBps,
        }),
        tax: Object.freeze({ rateBps: invoice.tax.rateBps, minorUnits: invoice.tax.minorUnits }),
        bufferPolicy:
          buffer === undefined
            ? undefined
            : Object.freeze({
                accepted: buffer.accepted,
                maxWei: buffer.maxWei,
                minWei: buffer.minWei,
                refund: buffer.refund,
              }),
        expiresAt: legacySecondsToEpochMs(invoice.expiresAt),
        expiry: expired(invoice, openedAt) ? ('expired' as const) : ('unexpired' as const),
        signature: 'valid' as const,
        signerKey: invoice.signer,
        signerPinned: parsed.verification.signerPinned,
        protection,
        hasPrivateFields,
        totalsConsistent,
        privateFields,
        disclosureCodes,
      });
      // Only a successful open marks the artifact verified (exportable); a failure above leaves it unverified.
      entry.verified ??= { invoice, canonicalDigest, protection, disclosureCodes };
      const openGeneration = generation;
      const openEpoch = guard.sessionEpoch;
      markAuthenticOpened(opened, () => {
        try {
          // Sample first: an epoch change seen here disposes everything (and bumps the generation).
          const epoch = sampleEpoch();
          return epoch === openEpoch && openGeneration === generation && resolveArtifact(artifact) === entry;
        } catch {
          return false;
        }
      });
      return ok(opened);
    },

    revealPrivateFields(handle, ctx) {
      const started = begin(ctx);
      if (!started.ok) return started;
      const entry = registry.resolve<PrivateFieldsEntry>(handle, 'private-fields');
      if (entry === undefined || resolveArtifact(entry.artifact) === undefined)
        return failCode('INVALID_HANDLE');
      return ok(entry.fields);
    },

    previewExport(artifact, medium, sink, ctx) {
      const started = begin(ctx);
      if (!started.ok) return started;
      const startGeneration = generation;
      const entry = resolveArtifact(artifact);
      if (entry === undefined) return failCode('INVALID_HANDLE');
      if (entry.verified === undefined) return failCode('ARTIFACT_UNVERIFIED');
      if (!MEDIA.includes(medium)) return failCode('MEDIUM_UNSUPPORTED');
      const sinkRecord = sinks.get(sink);
      if (sinkRecord === undefined) return failCode('SINK_NOT_REGISTERED');
      if (!sinkRecord.media.includes(medium)) return failCode('MEDIUM_UNSUPPORTED');
      const at = now();
      if (expired(entry.verified.invoice, at)) return failCode('EXPIRED');
      purgeExpiredPreviews(at);
      if (previews.size >= LIMITS.maxLiveHandles) return failCode('HANDLE_LIMIT');
      const payload = buildPayload(entry.fragment, medium);
      if (!payload.ok) return payload;
      const validUntilMs = Math.min(at + LIMITS.previewTtlMs, entry.verified.invoice.expiresAt * 1000);
      const previewId = randomId();
      const record: PreviewEntry = {
        artifact,
        artifactDigest: entry.artifactDigest,
        payloadDigest: sha256Tag(payload.value.text),
        medium,
        sink,
        sinkRecord,
        operationId: started.value.operationId,
        sessionEpoch: started.value.sessionEpoch,
        validUntilMs,
        signals: Object.freeze([started.value.signal]),
      };
      // The clock, the preview purge and the RNG ran consumer code after the guard: re-check internal state only.
      if (generation !== startGeneration) return failCode('STALE_SESSION');
      if (resolveArtifact(artifact) !== entry) return failCode('INVALID_HANDLE');
      previews.set(previewId, record);
      return ok(
        Object.freeze({
          version: 1 as const,
          previewId,
          canonicalDigest: entry.verified.canonicalDigest,
          artifactDigest: entry.artifactDigest,
          payloadDigest: record.payloadDigest,
          sinkId: sinkRecord.sinkId,
          medium,
          encodedBytes: utf8Length(payload.value.text),
          sessionEpoch: started.value.sessionEpoch,
          disclosureCodes: entry.verified.disclosureCodes,
          expiresAt: String(validUntilMs),
        }),
      );
    },

    authorizeExport(previewId, approvedArtifactDigest, ctx) {
      const started = begin(ctx);
      if (!started.ok) return started;
      if (typeof previewId !== 'string' || !PREVIEW_ID_RE.test(previewId)) return failCode('PREVIEW_UNKNOWN');
      const preview = previews.get(previewId);
      if (preview === undefined) return failCode('PREVIEW_UNKNOWN');
      // Single use: any authorization attempt consumes the preview, so a failed approval must preview again.
      previews.delete(previewId);
      if (anyAborted(preview.signals)) return failCode('CANCELLED');
      if (preview.operationId !== started.value.operationId) return failCode('CONTEXT_INVALID');
      if (preview.sessionEpoch !== started.value.sessionEpoch) return failCode('STALE_SESSION');
      if (now() >= preview.validUntilMs) return failCode('EXPIRED');
      if (
        typeof approvedArtifactDigest !== 'string' ||
        !DIGEST_RE.test(approvedArtifactDigest) ||
        approvedArtifactDigest !== preview.artifactDigest
      )
        return failCode('DIGEST_MISMATCH');
      const entry = resolveArtifact(preview.artifact);
      if (entry === undefined) return failCode('INVALID_HANDLE');
      if (entry.artifactDigest !== preview.artifactDigest) return failCode('DIGEST_MISMATCH');
      const grant: GrantEntry = {
        ...preview,
        signals: Object.freeze([...preview.signals, started.value.signal]),
      };
      return issue('grant', grant, undefined, () => resolveArtifact(preview.artifact) === entry);
    },

    async export(artifact, grant, sink, ctx) {
      const started = begin(ctx);
      if (!started.ok) return started;
      const g = registry.resolve<GrantEntry>(grant, 'grant');
      if (g === undefined) return failCode('GRANT_INVALID');
      // Consume first: a grant authorizes at most one delivery attempt, whatever happens next.
      registry.dispose(grant);
      if (g.artifact !== artifact) return failCode('GRANT_INVALID');
      // Cancelling the previewing or authorizing operation voids the grant, whatever context exports it.
      if (g.operationId !== started.value.operationId || anyAborted(g.signals))
        return failCode('GRANT_INVALID');
      if (g.sessionEpoch !== started.value.sessionEpoch) return failCode('STALE_SESSION');
      if (g.sink !== sink) return failCode('SINK_MISMATCH');
      const entry = resolveArtifact(artifact);
      if (entry === undefined) return failCode('INVALID_HANDLE');
      if (entry.verified === undefined) return failCode('ARTIFACT_UNVERIFIED');
      if (entry.artifactDigest !== g.artifactDigest) return failCode('DIGEST_MISMATCH');
      const at = now();
      if (at >= g.validUntilMs || expired(entry.verified.invoice, at)) return failCode('EXPIRED');
      const payload = buildPayload(entry.fragment, g.medium);
      if (!payload.ok) return payload;
      if (sha256Tag(payload.value.text) !== g.payloadDigest) return failCode('DIGEST_MISMATCH');
      // The sink gets a provider-owned signal: lock, an observed session change, revocation, or cancelling the
      // exporting, previewing or authorizing operation aborts it. Listeners are registered before the final check,
      // because registering them runs consumer code that could lock, revoke, cancel or change the session; they stay
      // until the result is decided. A signal-like object without listeners is only polled (DEVIATIONS 40).
      const scope = new AbortController();
      // The first listener to fire records its code: the exporting signal reports CANCELLED, a preview or
      // authorization signal GRANT_INVALID (a signal shared with the exporting operation counts as exporting).
      let abortCode: 'CANCELLED' | 'GRANT_INVALID' | undefined;
      const listened: { signal: AbortSignal; onAbort: () => void }[] = [];
      for (const [signal, code] of [
        [started.value.signal, 'CANCELLED'] as const,
        ...g.signals.map((x) => [x, 'GRANT_INVALID'] as const),
      ]) {
        if (listened.some((l) => l.signal === signal)) continue;
        const onAbort = (): void => {
          abortCode ??= code;
          abortScope(scope);
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
          listened.push({ signal, onAbort });
        } catch {
          // Polled below instead.
        }
      }
      deliveries.set(scope, artifact);
      try {
        let sinkFailed = false;
        try {
          // Final gate. Consumer reads (grant signals, then the guard's signal, clock and epoch) come before the
          // internal state checks, and no consumer code runs between them and the hand-over to the sink.
          const grantAborted = anyAborted(g.signals);
          const late = started.value.check();
          if (late !== undefined) return failCode(late);
          if (resolveArtifact(artifact) !== entry) return failCode('INVALID_HANDLE');
          if (grantAborted) return failCode('GRANT_INVALID');
          if (scope.signal.aborted) return failCode(abortCode ?? 'CANCELLED');
          await g.sinkRecord.deliver.call(sink, payload.value, scope.signal);
        } catch {
          sinkFailed = true;
        } finally {
          deliveries.delete(scope);
        }
        // Late results are discarded like every other operation: a lock, session change, cancellation or revocation
        // during delivery is reported instead of success. A sink that ignored its aborted signal may have written.
        const grantAbortedAfter = anyAborted(g.signals);
        const after = started.value.check();
        if (after !== undefined) return failCode(after);
        if (resolveArtifact(artifact) !== entry) return failCode('INVALID_HANDLE');
        if (grantAbortedAfter) return failCode('GRANT_INVALID');
        if (sinkFailed) return failCode('SINK_FAILED');
        // An operation signal aborted at any point before the result is decided, including by consumer code in the
        // checks above, is reported with its own code. Lock and revocation during delivery were reported above.
        if (scope.signal.aborted) return failCode(abortCode ?? 'SINK_FAILED');
        return ok(Object.freeze({ published: true }));
      } finally {
        for (const l of listened) {
          try {
            l.signal.removeEventListener('abort', l.onAbort);
          } catch {
            // Ignore: the scope is no longer referenced.
          }
        }
      }
    },

    revokeArtifact(artifact) {
      // Dispose first: an abort listener must find no grant or artifact to start another export with.
      dropDerived(artifact);
      registry.dispose(artifact);
      abortDeliveries((a) => a === artifact);
    },

    lock() {
      disposeEverything();
    },

    capability() {
      return Object.freeze({
        schema: 'ghostpay.capability/v1' as const,
        moduleId: 'P04',
        implementationVersion: P04_IMPLEMENTATION_VERSION,
        evidence: 'fixture-only' as const,
        chainsAndAssets: Object.freeze([]),
        requires: Object.freeze(['P06', 'P11']),
        optionalPorts: Object.freeze([]),
        limits: LIMITS,
        reveals: DISCLOSURE_CODES,
      });
    },
  };
  return Object.freeze(provider);
}
