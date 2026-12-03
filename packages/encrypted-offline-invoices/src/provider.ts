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
  /** Disposes the artifact plus every preview, grant and private-field handle derived from it. */
  revokeArtifact(artifact: SecretHandle): void;
  /** Disposes every handle, preview and grant (lock, seller replacement, teardown). */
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

  /** Session replacement invalidates every handle issued under the previous epoch. */
  function syncEpoch(): void {
    const current = deps.currentSessionEpoch();
    if (boundEpoch !== undefined && boundEpoch !== current) disposeEverything();
    boundEpoch = current;
  }

  function disposeEverything(): void {
    generation += 1;
    registry.disposeAll();
    previews.clear();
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
    syncEpoch();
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
        if (sessionEpoch !== deps.currentSessionEpoch() || startGeneration !== generation)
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

  function issue<T>(kind: HandleKind, value: T, onDispose?: (v: T) => void): ModuleResult<SecretHandle> {
    purgeDeadGrants(now());
    const handle = registry.issue(kind, value, onDispose);
    return handle === undefined ? failCode('HANDLE_LIMIT') : ok(handle);
  }

  function resolveArtifact(handle: unknown): ArtifactEntry | undefined {
    return registry.resolve<ArtifactEntry>(handle, 'artifact');
  }

  function issueArtifact(
    fragment: string,
    verified: VerifiedArtifact | undefined,
  ): ModuleResult<SecretHandle> {
    const entry: ArtifactEntry = {
      fragment,
      artifactDigest: sha256Tag(fragment),
      verified,
      privateFields: undefined,
    };
    return issue('artifact', entry);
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
      syncEpoch();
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
      const entry: KeyEntry = { role, key: copy, publicKey };
      return issue('signing-key', entry, (e) => e.key.fill(0));
    },

    createPassphrase(passphrase) {
      syncEpoch();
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
      syncEpoch();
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
        const handle = issueArtifact(fragment, verified);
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
      entry.verified ??= { invoice, canonicalDigest, protection, disclosureCodes };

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
          const issued = issue('private-fields', { artifact, fields } satisfies PrivateFieldsEntry);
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
        expiry: expired(invoice, now()) ? ('expired' as const) : ('unexpired' as const),
        signature: 'valid' as const,
        signerKey: invoice.signer,
        signerPinned: parsed.verification.signerPinned,
        protection,
        hasPrivateFields,
        privateFields,
        disclosureCodes,
      });
      const openGeneration = generation;
      const openEpoch = guard.sessionEpoch;
      markAuthenticOpened(opened, () => {
        try {
          return (
            openGeneration === generation &&
            deps.currentSessionEpoch() === openEpoch &&
            resolveArtifact(artifact) === entry
          );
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
      return issue('grant', grant);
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
      const late = started.value.check();
      if (late !== undefined) return failCode(late);
      try {
        await g.sinkRecord.deliver.call(sink, payload.value, started.value.signal);
      } catch {
        return failCode('SINK_FAILED');
      }
      return ok(Object.freeze({ published: true }));
    },

    revokeArtifact(artifact) {
      dropDerived(artifact);
      registry.dispose(artifact);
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
