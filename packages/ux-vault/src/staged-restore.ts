import { parseStrictJson } from '@ghostpay/invoice-schema';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  RECOVERY_BUNDLE_FORMAT,
  RecoveryBundleError,
  verifyRecoveryBundle,
  type ChainReconstructionPlan,
  type OriginMigrationVerdict,
  type RecoveryArtifactRecord,
  type RecoveryBundleCompleteness,
  type RecoveryDeploymentBinding,
  type RecoveryRequiredAction,
  type RecoverySellerIdentity,
  type VerifiedRecoveryBundle,
  type VerifyRecoveryBundleOptions,
} from './recovery-bundle.js';

/**
 * Atomic staged restore engine for standard-payment GhostPay recovery bundles.
 *
 * Enforces four fail-closed phases:
 * 1. Admit & Bound (getter-TOCTOU/prototype-pollution snapshotting, payload & record limits).
 * 2. Read-Only In-Memory Validation (full bundle verification + caller predicate before any storage I/O).
 * 3. Occupied-Target & Interrupted-Restore Protection (refuses dirty staging unless explicitly authorized, non-destructive merge check).
 * 4. Atomic CAS Publication with consistent readback verification and mandatory reconciliation receipt flags.
 *
 * Pure browser + Node portable (zero `node:*` imports).
 */
export const STAGED_RESTORE_RECEIPT_VERSION = 1 as const;

export interface StagedRestoreLimits {
  readonly maxBundleBytes: number;
  readonly maxDeployments: number;
  readonly maxReconciliationLedgers: number;
  readonly maxAttemptJournals: number;
}

export const DEFAULT_STAGED_RESTORE_LIMITS: StagedRestoreLimits = Object.freeze({
  maxBundleBytes: 24 * 1024 * 1024,
  maxDeployments: 64,
  maxReconciliationLedgers: 64,
  maxAttemptJournals: 16,
});

const MAX_LIMIT_CEILINGS: StagedRestoreLimits = Object.freeze({
  maxBundleBytes: 64 * 1024 * 1024,
  maxDeployments: 256,
  maxReconciliationLedgers: 256,
  maxAttemptJournals: 64,
});

/** A durable storage guard disagrees with the local snapshot. No mutation is safe. */
export class RestoreSnapshotConflictError extends Error {}

/** Injected atomic storage boundary supporting compare-and-swap and verified staging cleanup. */
export interface AtomicRestoreStorage {
  /** Fresh, consistent read of durable snapshot (`undefined` = absent; any string, including `""`, = occupied). */
  readSnapshot(): Promise<string | undefined>;
  /** Atomically commit `payload` ONLY when durable snapshot is absent (`undefined`). */
  compareAndSwapEmpty(payload: string): Promise<boolean>;
  /** Optional CAS against an exact expected pre-image for explicit non-destructive merge strategies. */
  compareAndSwap?(expected: string, next: string): Promise<boolean>;
  /** Optional read of pending staging state (`undefined` = no staging marker). */
  readStaging?(): Promise<string | undefined>;
  /** Persist validated staging marker/payload prior to atomic publication. */
  writeStaging(stagingId: string, payload: string): Promise<void>;
  /** Remove pending staging marker/payload. */
  clearStaging(stagingId?: string): Promise<void>;
  /** Verify staging area is empty (`true` = confirmed clean). */
  verifyEmpty(): Promise<boolean>;
}

/** Frozen read-only view exposed to `validateRestored` before durable storage is touched. */
export interface StagedRestoreView {
  readonly bundleDigest: string;
  readonly sellerIdentity: RecoverySellerIdentity;
  readonly deployments: readonly RecoveryDeploymentBinding[];
  readonly completeness: RecoveryBundleCompleteness;
  readonly missingArtifacts: readonly string[];
  readonly reconstructableFromChain: boolean;
  readonly requiredActions: readonly RecoveryRequiredAction[];
  readonly originMigration: OriginMigrationVerdict;
  readonly inventoryStatus: 'absent' | 'header-only' | 'authenticated';
  readonly reconstructionPlans: readonly ChainReconstructionPlan[];
  readonly hasKeystore: boolean;
  readonly hasBackupInventory: boolean;
  readonly reconciliationChainIds: readonly number[];
  readonly attemptJournalCount: number;
}

/**
 * Read-only application predicate. Must return boolean `true` to authorize publication or `false` to refuse.
 * Any non-boolean return value (including `undefined`, `null`, numbers, strings, objects) is refused fail-closed.
 */
export type StagedRestoreValidator = (view: StagedRestoreView) => boolean | Promise<boolean>;

/** Optional explicit non-destructive merge strategy when durable storage is already occupied. */
export type StagedRestoreMergeStrategy = (
  existingSnapshot: string,
  incomingSnapshot: string,
  incomingVerified: VerifiedRecoveryBundle,
) => string | Promise<string>;

export interface StageAndPublishRestoreOptions {
  readonly storage: AtomicRestoreStorage;
  readonly validateRestored: StagedRestoreValidator;
  readonly verifyOptions?: VerifyRecoveryBundleOptions;
  readonly limits?: StagedRestoreLimits;
  readonly mergeStrategy?: StagedRestoreMergeStrategy;
  /** Must be explicitly `true` to clear a pre-existing dirty staging marker instead of failing closed. */
  readonly allowStaleStagingCleanup?: boolean;
}

export type StagedRestoreStatus =
  | 'published'
  | 'refused-occupied'
  | 'refused-invalid'
  | 'ambiguous-outcome';

export type StagedRestoreReason =
  | 'ok'
  | 'invalid-options'
  | 'invalid-limits'
  | 'resource-limit-exceeded'
  | 'bundle-verification-failed'
  | 'bundle-unrecoverable'
  | 'validator-rejected'
  | 'validator-invalid-return'
  | 'target-occupied'
  | 'target-read-failed'
  | 'merge-not-supported'
  | 'merge-validation-failed'
  | 'interrupted-staging-cleanup-failed'
  | 'staging-write-failed'
  | 'storage-quota-exceeded'
  | 'storage-lock-unavailable'
  | 'cas-conflict'
  | 'cas-error'
  | 'cas-invalid-return'
  | 'readback-mismatch'
  | 'readback-failed'
  | 'post-publish-cleanup-unverified';

/**
 * Local publication receipt. ALWAYS sets `requiresChainReconciliation: true` and
 * `canSpendWithoutVerification: false` so restored records never bypass chain/journal verification.
 */
export interface StagedRestoreReceipt {
  readonly version: typeof STAGED_RESTORE_RECEIPT_VERSION;
  readonly status: StagedRestoreStatus;
  readonly reason: StagedRestoreReason;
  readonly errorCode?: string;
  readonly bundleDigest?: string;
  readonly completeness?: RecoveryBundleCompleteness;
  readonly stagingCleaned: boolean;
  readonly requiresExplicitDiscard: boolean;
  readonly requiresChainReconciliation: true;
  readonly canSpendWithoutVerification: false;
  readonly publishedAtTarget: 'confirmed' | 'unchanged' | 'unknown';
  readonly mergedWithExisting: boolean;
  readonly verifiedBundle?: VerifiedRecoveryBundle;
}

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function makeReceipt(fields: {
  readonly status: StagedRestoreStatus;
  readonly reason: StagedRestoreReason;
  readonly errorCode?: string;
  readonly bundleDigest?: string;
  readonly completeness?: RecoveryBundleCompleteness;
  readonly stagingCleaned: boolean;
  readonly requiresExplicitDiscard: boolean;
  readonly publishedAtTarget: 'confirmed' | 'unchanged' | 'unknown';
  readonly mergedWithExisting?: boolean;
  readonly verifiedBundle?: VerifiedRecoveryBundle;
}): StagedRestoreReceipt {
  return Object.freeze({
    version: STAGED_RESTORE_RECEIPT_VERSION,
    status: fields.status,
    reason: fields.reason,
    ...(fields.errorCode === undefined ? {} : { errorCode: fields.errorCode }),
    ...(fields.bundleDigest === undefined ? {} : { bundleDigest: fields.bundleDigest }),
    ...(fields.completeness === undefined ? {} : { completeness: fields.completeness }),
    stagingCleaned: fields.stagingCleaned,
    requiresExplicitDiscard: fields.requiresExplicitDiscard,
    requiresChainReconciliation: true as const,
    canSpendWithoutVerification: false as const,
    publishedAtTarget: fields.publishedAtTarget,
    mergedWithExisting: fields.mergedWithExisting ?? false,
    ...(fields.verifiedBundle === undefined ? {} : { verifiedBundle: fields.verifiedBundle }),
  });
}

function snapshotOwnDataObject(
  raw: unknown,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[],
): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  try {
    const proto: unknown = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const keys = Reflect.ownKeys(raw);
    const allowed = new Set(allowedKeys);
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key) || !allowed.has(key)) return undefined;
      const desc = Object.getOwnPropertyDescriptor(raw, key);
      if (desc === undefined || !('value' in desc) || !desc.enumerable) return undefined;
      out[key] = desc.value;
    }
    for (const req of requiredKeys) {
      if (!Object.prototype.hasOwnProperty.call(out, req) || out[req] === undefined) return undefined;
    }
    return out;
  } catch {
    return undefined;
  }
}

function parseLimits(raw: unknown): StagedRestoreLimits | undefined {
  if (raw === undefined) return DEFAULT_STAGED_RESTORE_LIMITS;
  const keys = ['maxBundleBytes', 'maxDeployments', 'maxReconciliationLedgers', 'maxAttemptJournals'] as const;
  const snap = snapshotOwnDataObject(raw, keys, keys);
  if (snap === undefined) return undefined;
  const values = {} as Record<(typeof keys)[number], number>;
  for (const k of keys) {
    const v = snap[k];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0 || v > MAX_LIMIT_CEILINGS[k]) {
      return undefined;
    }
    values[k] = v;
  }
  return Object.freeze(values);
}

function snapshotStorageContract(raw: unknown): AtomicRestoreStorage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  try {
    const s = raw as Record<string, unknown>;
    const readSnapshot = s['readSnapshot'];
    const compareAndSwapEmpty = s['compareAndSwapEmpty'];
    const compareAndSwap = s['compareAndSwap'];
    const readStaging = s['readStaging'];
    const writeStaging = s['writeStaging'];
    const clearStaging = s['clearStaging'];
    const verifyEmpty = s['verifyEmpty'];
    if (
      typeof readSnapshot !== 'function' ||
      typeof compareAndSwapEmpty !== 'function' ||
      typeof writeStaging !== 'function' ||
      typeof clearStaging !== 'function' ||
      typeof verifyEmpty !== 'function'
    ) {
      return undefined;
    }
    if (compareAndSwap !== undefined && typeof compareAndSwap !== 'function') return undefined;
    if (readStaging !== undefined && typeof readStaging !== 'function') return undefined;
    return Object.freeze({
      readSnapshot: (readSnapshot as AtomicRestoreStorage['readSnapshot']).bind(raw),
      compareAndSwapEmpty: (compareAndSwapEmpty as AtomicRestoreStorage['compareAndSwapEmpty']).bind(raw),
      ...(compareAndSwap === undefined
        ? {}
        : { compareAndSwap: (compareAndSwap as NonNullable<AtomicRestoreStorage['compareAndSwap']>).bind(raw) }),
      ...(readStaging === undefined
        ? {}
        : { readStaging: (readStaging as NonNullable<AtomicRestoreStorage['readStaging']>).bind(raw) }),
      writeStaging: (writeStaging as AtomicRestoreStorage['writeStaging']).bind(raw),
      clearStaging: (clearStaging as AtomicRestoreStorage['clearStaging']).bind(raw),
      verifyEmpty: (verifyEmpty as AtomicRestoreStorage['verifyEmpty']).bind(raw),
    });
  } catch {
    return undefined;
  }
}

function buildRestoreView(verified: VerifiedRecoveryBundle): StagedRestoreView {
  const ledgers = verified.bundle.artifacts.reconciliationLedgers ?? [];
  const journals = verified.bundle.artifacts.payerAttemptJournals ?? [];
  return Object.freeze({
    bundleDigest: verified.bundleDigest,
    sellerIdentity: verified.sellerIdentity,
    deployments: verified.deployments,
    completeness: verified.completeness,
    missingArtifacts: verified.missingArtifacts,
    reconstructableFromChain: verified.reconstructableFromChain,
    requiredActions: verified.requiredActions,
    originMigration: verified.originMigration,
    inventoryStatus: verified.inventoryStatus,
    reconstructionPlans: verified.reconstructionPlans,
    hasKeystore: verified.bundle.artifacts.keystore !== undefined,
    hasBackupInventory: verified.bundle.artifacts.backupInventory !== undefined,
    reconciliationChainIds: Object.freeze(ledgers.map((l) => l.chainId)),
    attemptJournalCount: journals.length,
  });
}

function exceedsRecordLimits(verified: VerifiedRecoveryBundle, limits: StagedRestoreLimits): boolean {
  const ledgerCount = verified.bundle.artifacts.reconciliationLedgers?.length ?? 0;
  const journalCount = verified.bundle.artifacts.payerAttemptJournals?.length ?? 0;
  return (
    verified.deployments.length > limits.maxDeployments ||
    ledgerCount > limits.maxReconciliationLedgers ||
    journalCount > limits.maxAttemptJournals
  );
}

async function runValidator(
  validateRestored: StagedRestoreValidator,
  view: StagedRestoreView,
): Promise<'accepted' | 'rejected' | 'invalid-return'> {
  let verdict: unknown;
  try {
    verdict = await validateRestored(view);
  } catch {
    return 'rejected';
  }
  if (verdict === true) return 'accepted';
  if (verdict === false) return 'rejected';
  return 'invalid-return';
}

async function checkStagingEmpty(storage: AtomicRestoreStorage): Promise<'empty' | 'dirty' | 'error'> {
  try {
    const emptyFlag: unknown = await storage.verifyEmpty();
    if (typeof emptyFlag !== 'boolean') return 'error';
    if (!emptyFlag) return 'dirty';
    if (storage.readStaging !== undefined) {
      const staged: unknown = await storage.readStaging();
      if (staged !== undefined) return 'dirty';
    }
    return 'empty';
  } catch {
    return 'error';
  }
}

function isStorageQuotaError(error: unknown): boolean {
  try {
    return typeof error === 'object' && error !== null && 'name' in error && error.name === 'QuotaExceededError';
  } catch {
    return false;
  }
}

async function cleanupStaging(storage: AtomicRestoreStorage, stagingId?: string): Promise<boolean> {
  try {
    await storage.clearStaging(stagingId);
  } catch {
    return false;
  }
  return (await checkStagingEmpty(storage)) === 'empty';
}

function preservesDeployments(
  required: readonly RecoveryDeploymentBinding[],
  candidate: readonly RecoveryDeploymentBinding[],
): boolean {
  const byChain = new Map(candidate.map((d) => [d.chainId, d]));
  for (const dep of required) {
    const got = byChain.get(dep.chainId);
    if (
      got === undefined ||
      got.announcer !== dep.announcer ||
      got.router !== dep.router ||
      got.deploymentBlock !== dep.deploymentBlock ||
      (dep.manifestDigest !== undefined && got.manifestDigest !== dep.manifestDigest)
    ) {
      return false;
    }
  }
  return true;
}

function identitiesEqual(a: RecoverySellerIdentity, b: RecoverySellerIdentity): boolean {
  return (
    a.sellerKeyId === b.sellerKeyId &&
    a.metaAddress === b.metaAddress &&
    a.spendingPublicKeyFingerprint === b.spendingPublicKeyFingerprint &&
    a.viewingPublicKeyFingerprint === b.viewingPublicKeyFingerprint &&
    a.signerPublicKeyFingerprint === b.signerPublicKeyFingerprint
  );
}

// Both records have already passed the length and SHA-256 checks. Preserve the filename too,
// since the encrypted inventory binds the artifact to that exact name.
function preservesArtifact(
  required: RecoveryArtifactRecord | undefined,
  candidate: RecoveryArtifactRecord | undefined,
): boolean {
  return required === undefined || (required.filename === candidate?.filename && required.sha256 === candidate.sha256);
}

function preservesBundle(required: VerifiedRecoveryBundle, candidate: VerifiedRecoveryBundle): boolean {
  if (
    !identitiesEqual(required.sellerIdentity, candidate.sellerIdentity) ||
    !preservesDeployments(required.deployments, candidate.deployments) ||
    (required.completeness === 'complete' && candidate.completeness !== 'complete')
  ) return false;

  const before = required.bundle.artifacts;
  const after = candidate.bundle.artifacts;
  if (
    !preservesArtifact(before.keystore, after.keystore) ||
    !preservesArtifact(before.backupInventory, after.backupInventory)
  ) return false;

  const ledgers = new Map((after.reconciliationLedgers ?? []).map((ledger) => [ledger.chainId, ledger]));
  for (const ledger of before.reconciliationLedgers ?? []) {
    const next = ledgers.get(ledger.chainId);
    if (!preservesArtifact(ledger, next)) return false;
    if (ledger.checkpointBlock !== undefined && ledger.checkpointBlock !== next?.checkpointBlock) return false;
  }
  const journals = new Map((after.payerAttemptJournals ?? []).map((journal) => [journal.filename, journal]));
  for (const journal of before.payerAttemptJournals ?? []) {
    if (!preservesArtifact(journal, journals.get(journal.filename))) return false;
  }
  return true;
}

function looksLikeRecoveryBundle(raw: string): boolean {
  try {
    const parsed: unknown = parseStrictJson(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    if (Object.hasOwn(parsed, 'format') && (parsed as Record<string, unknown>)['format'] === RECOVERY_BUNDLE_FORMAT) {
      return true;
    }
    // A damaged or missing format tag does not make an existing backup safe to overwrite.
    return ['sellerIdentity', 'deployments', 'artifacts'].every((key) => Object.hasOwn(parsed, key));
  } catch {
    // An interrupted JSON object could be a truncated recovery bundle. Never replace it as opaque data.
    return raw.trimStart().startsWith('{');
  }
}

function snapshotVerifyOptions(raw: unknown): { readonly ok: true; readonly value: VerifyRecoveryBundleOptions | undefined } | { readonly ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  const snap = snapshotOwnDataObject(
    raw,
    [
      'targetOrigin',
      'inventoryPassphrase',
      'allowedChainIds',
      'expectedSellerIdentity',
      'expectedDeployments',
      'verifiedCheckpoints',
      'forceFullRescan',
    ],
    [],
  );
  if (snap === undefined) return { ok: false };
  try {
    let allowedChainIds: readonly number[] | undefined;
    if (snap['allowedChainIds'] !== undefined) {
      const rawAllowed = snap['allowedChainIds'];
      if (!Array.isArray(rawAllowed)) return { ok: false };
      const copy: number[] = [];
      for (let i = 0; i < rawAllowed.length; i++) {
        if (!Object.hasOwn(rawAllowed, i)) return { ok: false };
        const desc = Object.getOwnPropertyDescriptor(rawAllowed, i);
        if (desc === undefined || !('value' in desc)) return { ok: false };
        copy.push(desc.value as number);
      }
      allowedChainIds = Object.freeze(copy);
    }

    let expectedSellerIdentity: Partial<RecoverySellerIdentity> | undefined;
    if (snap['expectedSellerIdentity'] !== undefined) {
      const idSnap = snapshotOwnDataObject(
        snap['expectedSellerIdentity'],
        [
          'sellerKeyId',
          'metaAddress',
          'spendingPublicKeyFingerprint',
          'viewingPublicKeyFingerprint',
          'signerPublicKeyFingerprint',
        ],
        [],
      );
      if (idSnap === undefined) return { ok: false };
      const idCopy: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(idSnap)) {
        if (v !== undefined) idCopy[k] = v;
      }
      expectedSellerIdentity = Object.freeze(idCopy as unknown as Partial<RecoverySellerIdentity>);
    }

    let expectedDeployments: readonly RecoveryDeploymentBinding[] | undefined;
    if (snap['expectedDeployments'] !== undefined) {
      const rawDeps = snap['expectedDeployments'];
      if (!Array.isArray(rawDeps)) return { ok: false };
      const depsCopy: RecoveryDeploymentBinding[] = [];
      for (let i = 0; i < rawDeps.length; i++) {
        if (!Object.hasOwn(rawDeps, i)) return { ok: false };
        const depSnap = snapshotOwnDataObject(
          rawDeps[i],
          ['chainId', 'announcer', 'router', 'deploymentBlock', 'manifestDigest'],
          ['chainId', 'announcer', 'router', 'deploymentBlock'],
        );
        if (depSnap === undefined) return { ok: false };
        const depCopy: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(depSnap)) {
          if (v !== undefined) depCopy[k] = v;
        }
        depsCopy.push(Object.freeze(depCopy as unknown as RecoveryDeploymentBinding));
      }
      expectedDeployments = Object.freeze(depsCopy);
    }

    let verifiedCheckpoints: Readonly<Record<number, number>> | undefined;
    if (snap['verifiedCheckpoints'] !== undefined) {
      const rawCp = snap['verifiedCheckpoints'];
      if (typeof rawCp !== 'object' || rawCp === null || Array.isArray(rawCp)) return { ok: false };
      const proto: unknown = Object.getPrototypeOf(rawCp);
      if (proto !== Object.prototype && proto !== null) return { ok: false };
      const cpCopy: Record<string, number> = Object.create(null) as Record<string, number>;
      for (const key of Reflect.ownKeys(rawCp)) {
        if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) return { ok: false };
        const desc = Object.getOwnPropertyDescriptor(rawCp, key);
        if (desc === undefined || !('value' in desc) || !desc.enumerable) return { ok: false };
        if (desc.value !== undefined) cpCopy[key] = desc.value as number;
      }
      verifiedCheckpoints = Object.freeze(cpCopy as unknown as Record<number, number>);
    }

    const out: Record<string, unknown> = {};
    if (snap['targetOrigin'] !== undefined) out['targetOrigin'] = snap['targetOrigin'];
    if (snap['inventoryPassphrase'] !== undefined) out['inventoryPassphrase'] = snap['inventoryPassphrase'];
    if (allowedChainIds !== undefined) out['allowedChainIds'] = allowedChainIds;
    if (expectedSellerIdentity !== undefined) out['expectedSellerIdentity'] = expectedSellerIdentity;
    if (expectedDeployments !== undefined) out['expectedDeployments'] = expectedDeployments;
    if (verifiedCheckpoints !== undefined) out['verifiedCheckpoints'] = verifiedCheckpoints;
    if (snap['forceFullRescan'] !== undefined) out['forceFullRescan'] = snap['forceFullRescan'];
    return { ok: true, value: Object.freeze(out as unknown as VerifyRecoveryBundleOptions) };
  } catch {
    return { ok: false };
  }
}

function createStagingId(bundleDigest: string): string {
  const nonce = new Uint8Array(8);
  globalThis.crypto.getRandomValues(nonce);
  return `restore:${bundleDigest.slice(2, 18)}:${bytesToHex(nonce)}`;
}

/**
 * Stages, validates in memory, guards occupied/interrupted storage, and atomically publishes
 * exact validated encrypted recovery bundle bytes through the injected CAS storage contract.
 */
export async function stageAndPublishRestore(
  bundle: string,
  options: StageAndPublishRestoreOptions,
): Promise<StagedRestoreReceipt> {
  // Phase 1: Admit & Bound (single-read snapshotting before any crypto, parsing, or storage I/O)
  const optsSnap = snapshotOwnDataObject(
    options,
    ['storage', 'validateRestored', 'verifyOptions', 'limits', 'mergeStrategy', 'allowStaleStagingCleanup'],
    ['storage', 'validateRestored'],
  );
  if (optsSnap === undefined) {
    return makeReceipt({
      status: 'refused-invalid',
      reason: 'invalid-options',
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unchanged',
    });
  }

  const storage = snapshotStorageContract(optsSnap['storage']);
  const validateRestored = optsSnap['validateRestored'];
  const verifyOptionsSnap = snapshotVerifyOptions(optsSnap['verifyOptions']);
  const rawLimits = optsSnap['limits'];
  const mergeStrategy = optsSnap['mergeStrategy'];
  const allowStaleStagingCleanup = optsSnap['allowStaleStagingCleanup'];

  if (
    storage === undefined ||
    typeof validateRestored !== 'function' ||
    !verifyOptionsSnap.ok ||
    (allowStaleStagingCleanup !== undefined && typeof allowStaleStagingCleanup !== 'boolean')
  ) {
    return makeReceipt({
      status: 'refused-invalid',
      reason: 'invalid-options',
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unchanged',
    });
  }
  const verifyOptions = verifyOptionsSnap.value;
  if (mergeStrategy !== undefined && typeof mergeStrategy !== 'function') {
    return makeReceipt({
      status: 'refused-invalid',
      reason: 'invalid-options',
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unchanged',
    });
  }
  if (mergeStrategy !== undefined && storage.compareAndSwap === undefined) {
    return makeReceipt({
      status: 'refused-invalid',
      reason: 'merge-not-supported',
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unchanged',
    });
  }

  const limits = parseLimits(rawLimits);
  if (limits === undefined) {
    return makeReceipt({
      status: 'refused-invalid',
      reason: 'invalid-limits',
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unchanged',
    });
  }

  if (typeof bundle !== 'string' || bundle.length === 0) {
    return makeReceipt({
      status: 'refused-invalid',
      reason: 'bundle-verification-failed',
      errorCode: 'BUNDLE_MALFORMED',
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unchanged',
    });
  }
  if (bundle.length > limits.maxBundleBytes || utf8ToBytes(bundle).byteLength > limits.maxBundleBytes) {
    return makeReceipt({
      status: 'refused-invalid',
      reason: 'resource-limit-exceeded',
      errorCode: 'BUNDLE_TOO_LARGE',
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unchanged',
    });
  }

  // Phase 2: Read-only Validation in Memory (ZERO storage calls before acceptance!)
  let verified: VerifiedRecoveryBundle;
  try {
    verified = await verifyRecoveryBundle(bundle, verifyOptions ?? {});
  } catch (error) {
    const code = error instanceof RecoveryBundleError ? error.code : undefined;
    return makeReceipt({
      status: 'refused-invalid',
      reason: code === 'BUNDLE_TOO_LARGE' ? 'resource-limit-exceeded' : 'bundle-verification-failed',
      ...(code === undefined ? {} : { errorCode: code }),
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unchanged',
    });
  }

  if (exceedsRecordLimits(verified, limits)) {
    return makeReceipt({
      status: 'refused-invalid',
      reason: 'resource-limit-exceeded',
      bundleDigest: verified.bundleDigest,
      completeness: verified.completeness,
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unchanged',
    });
  }

  if (verified.completeness === 'unrecoverable') {
    return makeReceipt({
      status: 'refused-invalid',
      reason: 'bundle-unrecoverable',
      bundleDigest: verified.bundleDigest,
      completeness: verified.completeness,
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unchanged',
    });
  }

  const validatorOutcome = await runValidator(validateRestored as StagedRestoreValidator, buildRestoreView(verified));
  if (validatorOutcome !== 'accepted') {
    return makeReceipt({
      status: 'refused-invalid',
      reason: validatorOutcome === 'invalid-return' ? 'validator-invalid-return' : 'validator-rejected',
      bundleDigest: verified.bundleDigest,
      completeness: verified.completeness,
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unchanged',
    });
  }

  // Phase 3: Occupied-Target & Interrupted-Restore Protection
  const initialStaging = await checkStagingEmpty(storage);
  if (initialStaging === 'error') {
    // Unreadable staging is not evidence of an interrupted restore and cannot be safely discarded.
    return makeReceipt({
      status: 'ambiguous-outcome',
      reason: 'target-read-failed',
      bundleDigest: verified.bundleDigest,
      completeness: verified.completeness,
      stagingCleaned: false,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unknown',
    });
  }
  if (initialStaging === 'dirty') {
    if (allowStaleStagingCleanup !== true) {
      return makeReceipt({
        status: 'ambiguous-outcome',
        reason: 'interrupted-staging-cleanup-failed',
        bundleDigest: verified.bundleDigest,
        completeness: verified.completeness,
        stagingCleaned: false,
        requiresExplicitDiscard: true,
        publishedAtTarget: 'unchanged',
      });
    }
    const cleaned = await cleanupStaging(storage);
    if (!cleaned) {
      return makeReceipt({
        status: 'ambiguous-outcome',
        reason: 'interrupted-staging-cleanup-failed',
        bundleDigest: verified.bundleDigest,
        completeness: verified.completeness,
        stagingCleaned: false,
        requiresExplicitDiscard: true,
        publishedAtTarget: 'unchanged',
      });
    }
  }

  let current: unknown;
  try {
    current = await storage.readSnapshot();
  } catch (error) {
    const conflict = error instanceof RestoreSnapshotConflictError;
    return makeReceipt({
      status: conflict ? 'refused-occupied' : 'ambiguous-outcome',
      reason: conflict ? 'cas-conflict' : 'target-read-failed',
      bundleDigest: verified.bundleDigest,
      completeness: verified.completeness,
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: conflict ? 'unchanged' : 'unknown',
    });
  }
  if (current !== undefined && typeof current !== 'string') {
    return makeReceipt({
      status: 'ambiguous-outcome',
      reason: 'target-read-failed',
      bundleDigest: verified.bundleDigest,
      completeness: verified.completeness,
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unknown',
    });
  }

  let payloadToPublish = bundle;
  let finalVerified = verified;
  let expectedPreImage: string | undefined;

  if (current !== undefined) {
    if (mergeStrategy === undefined) {
      return makeReceipt({
        status: 'refused-occupied',
        reason: 'target-occupied',
        bundleDigest: verified.bundleDigest,
        completeness: verified.completeness,
        stagingCleaned: true,
        requiresExplicitDiscard: false,
        publishedAtTarget: 'unchanged',
      });
    }

    let mergedCandidate: unknown;
    try {
      mergedCandidate = await (mergeStrategy as StagedRestoreMergeStrategy)(current, bundle, verified);
    } catch {
      return makeReceipt({
        status: 'refused-invalid',
        reason: 'merge-validation-failed',
        bundleDigest: verified.bundleDigest,
        completeness: verified.completeness,
        stagingCleaned: true,
        requiresExplicitDiscard: false,
        publishedAtTarget: 'unchanged',
      });
    }

    if (
      typeof mergedCandidate !== 'string' ||
      mergedCandidate.length === 0 ||
      mergedCandidate.length > limits.maxBundleBytes ||
      utf8ToBytes(mergedCandidate).byteLength > limits.maxBundleBytes
    ) {
      return makeReceipt({
        status: 'refused-invalid',
        reason: 'merge-validation-failed',
        bundleDigest: verified.bundleDigest,
        completeness: verified.completeness,
        stagingCleaned: true,
        requiresExplicitDiscard: false,
        publishedAtTarget: 'unchanged',
      });
    }

    let mergedVerified: VerifiedRecoveryBundle;
    try {
      mergedVerified = await verifyRecoveryBundle(mergedCandidate, verifyOptions ?? {});
    } catch {
      return makeReceipt({
        status: 'refused-invalid',
        reason: 'merge-validation-failed',
        bundleDigest: verified.bundleDigest,
        completeness: verified.completeness,
        stagingCleaned: true,
        requiresExplicitDiscard: false,
        publishedAtTarget: 'unchanged',
      });
    }

    if (
      mergedVerified.completeness === 'unrecoverable' ||
      exceedsRecordLimits(mergedVerified, limits) ||
      !preservesBundle(verified, mergedVerified)
    ) {
      return makeReceipt({
        status: 'refused-invalid',
        reason: 'merge-validation-failed',
        bundleDigest: verified.bundleDigest,
        completeness: verified.completeness,
        stagingCleaned: true,
        requiresExplicitDiscard: false,
        publishedAtTarget: 'unchanged',
      });
    }

    // If the existing snapshot is itself a recovery bundle, ensure the merge preserves its full identity,
    // deployments, completeness, and artifacts (including refusing unsupported future nested artifacts).
    try {
      const existingVerified = await verifyRecoveryBundle(current, {
        ...(verifyOptions?.allowedChainIds === undefined ? {} : { allowedChainIds: verifyOptions.allowedChainIds }),
        ...(verifyOptions?.inventoryPassphrase === undefined ? {} : { inventoryPassphrase: verifyOptions.inventoryPassphrase }),
      });
      if (!preservesBundle(existingVerified, mergedVerified)) {
        return makeReceipt({
          status: 'refused-invalid',
          reason: 'merge-validation-failed',
          bundleDigest: verified.bundleDigest,
          completeness: verified.completeness,
          stagingCleaned: true,
          requiresExplicitDiscard: false,
          publishedAtTarget: 'unchanged',
        });
      }
    } catch (error) {
      if (
        !(error instanceof RecoveryBundleError) ||
        error.code !== 'BUNDLE_MALFORMED' ||
        looksLikeRecoveryBundle(current)
      ) {
        return makeReceipt({
          status: 'refused-invalid',
          reason: 'merge-validation-failed',
          ...(error instanceof RecoveryBundleError ? { errorCode: error.code } : {}),
          bundleDigest: verified.bundleDigest,
          completeness: verified.completeness,
          stagingCleaned: true,
          requiresExplicitDiscard: false,
          publishedAtTarget: 'unchanged',
        });
      }
      // Existing occupied snapshot is not a v1 bundle; caller's validated merge strategy + validator still govern below.
    }

    const mergedValOutcome = await runValidator(validateRestored as StagedRestoreValidator, buildRestoreView(mergedVerified));
    if (mergedValOutcome !== 'accepted') {
      return makeReceipt({
        status: 'refused-invalid',
        reason: mergedValOutcome === 'invalid-return' ? 'validator-invalid-return' : 'merge-validation-failed',
        bundleDigest: mergedVerified.bundleDigest,
        completeness: mergedVerified.completeness,
        stagingCleaned: true,
        requiresExplicitDiscard: false,
        publishedAtTarget: 'unchanged',
      });
    }

    payloadToPublish = mergedCandidate;
    finalVerified = mergedVerified;
    expectedPreImage = current;
  }

  // Phase 4: Staging Write + Atomic CAS Publication + Readback Verification + Cleanup Verification
  const stagingId = createStagingId(finalVerified.bundleDigest);
  try {
    await storage.writeStaging(stagingId, payloadToPublish);
  } catch (error) {
    const cleaned = await cleanupStaging(storage, stagingId);
    if (!cleaned) {
      return makeReceipt({
        status: 'ambiguous-outcome',
        reason: 'interrupted-staging-cleanup-failed',
        bundleDigest: finalVerified.bundleDigest,
        completeness: finalVerified.completeness,
        stagingCleaned: false,
        requiresExplicitDiscard: true,
        publishedAtTarget: 'unchanged',
      });
    }
    return makeReceipt({
      status: 'refused-invalid',
      reason: isStorageQuotaError(error) ? 'storage-quota-exceeded' : 'staging-write-failed',
      bundleDigest: finalVerified.bundleDigest,
      completeness: finalVerified.completeness,
      stagingCleaned: true,
      requiresExplicitDiscard: false,
      publishedAtTarget: 'unchanged',
    });
  }

  let casResult: unknown;
  try {
    casResult =
      expectedPreImage === undefined
        ? await storage.compareAndSwapEmpty(payloadToPublish)
        : await storage.compareAndSwap!(expectedPreImage, payloadToPublish);
  } catch (error) {
    // A quota failure is conclusive only if fresh storage still contains the exact pre-image.
    // Any other exception, missing acknowledgement or unreadable target remains ambiguous.
    let quotaRefused = false;
    if (isStorageQuotaError(error)) {
      try {
        quotaRefused = (await storage.readSnapshot()) === expectedPreImage;
      } catch {
        // Readback could not confirm what was published.
      }
    }
    const cleaned = await cleanupStaging(storage, stagingId);
    return makeReceipt({
      status: quotaRefused && cleaned ? 'refused-invalid' : 'ambiguous-outcome',
      reason: quotaRefused ? 'storage-quota-exceeded' : 'cas-error',
      bundleDigest: finalVerified.bundleDigest,
      completeness: finalVerified.completeness,
      stagingCleaned: cleaned,
      requiresExplicitDiscard: !cleaned,
      publishedAtTarget: quotaRefused ? 'unchanged' : 'unknown',
    });
  }

  if (casResult === false) {
    const cleaned = await cleanupStaging(storage, stagingId);
    return makeReceipt({
      status: 'refused-occupied',
      reason: 'cas-conflict',
      bundleDigest: finalVerified.bundleDigest,
      completeness: finalVerified.completeness,
      stagingCleaned: cleaned,
      requiresExplicitDiscard: !cleaned,
      publishedAtTarget: 'unchanged',
    });
  }

  if (casResult !== true) {
    const cleaned = await cleanupStaging(storage, stagingId);
    return makeReceipt({
      status: 'ambiguous-outcome',
      reason: 'cas-invalid-return',
      bundleDigest: finalVerified.bundleDigest,
      completeness: finalVerified.completeness,
      stagingCleaned: cleaned,
      requiresExplicitDiscard: !cleaned,
      publishedAtTarget: 'unknown',
    });
  }

  // Consistent post-CAS readback verification
  let readback: unknown;
  try {
    readback = await storage.readSnapshot();
  } catch {
    const cleaned = await cleanupStaging(storage, stagingId);
    return makeReceipt({
      status: 'ambiguous-outcome',
      reason: 'readback-failed',
      bundleDigest: finalVerified.bundleDigest,
      completeness: finalVerified.completeness,
      stagingCleaned: cleaned,
      requiresExplicitDiscard: !cleaned,
      publishedAtTarget: 'unknown',
    });
  }

  if (readback !== payloadToPublish) {
    const cleaned = await cleanupStaging(storage, stagingId);
    return makeReceipt({
      status: 'ambiguous-outcome',
      reason: 'readback-mismatch',
      bundleDigest: finalVerified.bundleDigest,
      completeness: finalVerified.completeness,
      stagingCleaned: cleaned,
      requiresExplicitDiscard: !cleaned,
      publishedAtTarget: 'unknown',
    });
  }

  const cleaned = await cleanupStaging(storage, stagingId);
  if (!cleaned) {
    return makeReceipt({
      status: 'ambiguous-outcome',
      reason: 'post-publish-cleanup-unverified',
      bundleDigest: finalVerified.bundleDigest,
      completeness: finalVerified.completeness,
      stagingCleaned: false,
      requiresExplicitDiscard: true,
      publishedAtTarget: 'confirmed',
      mergedWithExisting: expectedPreImage !== undefined,
    });
  }

  return makeReceipt({
    status: 'published',
    reason: 'ok',
    bundleDigest: finalVerified.bundleDigest,
    completeness: finalVerified.completeness,
    stagingCleaned: true,
    requiresExplicitDiscard: false,
    publishedAtTarget: 'confirmed',
    mergedWithExisting: expectedPreImage !== undefined,
    verifiedBundle: finalVerified,
  });
}
