import { manifestDigest, type DeploymentManifest } from '@ghostpay/chain-adapters';
import { zeroize } from '@ghostpay/core-crypto';
import { parseStrictJson } from '@ghostpay/invoice-schema';
import {
  DEFAULT_ALLOWED_RECOVERY_CHAIN_IDS,
  STAGED_RESTORE_RECEIPT_VERSION,
  computeReconstructionPlan,
  createKeystoreApi,
  createRecoveryBundle,
  keystoreTextFromRecoveryFile,
  RecoveryBundleError,
  RestoreSnapshotConflictError,
  sha256Hex,
  stageAndPublishRestore,
  verifyRecoveryBundle,
  type AtomicRestoreStorage,
  type ChainReconstructionPlan,
  type OriginMigrationVerdict,
  type RecoveryBundleCompleteness,
  type RecoveryDeploymentBinding,
  type RecoveryRequiredAction,
  type RecoverySellerIdentity,
  type StagedRestoreMergeStrategy,
  type StagedRestoreReceipt,
  type StagedRestoreValidator,
  type VerifiedRecoveryBundle,
  type VerifyRecoveryBundleOptions,
} from '@ghostpay/ux-vault/portable';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { IdbReconciliationVaultStore } from './reconciliationVault';

/**
 * Browser recovery coordinator connecting `@ghostpay/ux-vault`'s portable recovery bundle
 * and atomic staged restore engine to Web Storage with zero network egress and zero
 * plaintext secret persistence.
 */
export const RECOVERY_SNAPSHOT_STORAGE_KEY = 'ghostpay.recovery.bundle.v1' as const;
export const RECOVERY_STAGING_STORAGE_KEY = 'ghostpay.recovery.staging.v1' as const;
export const RECOVERY_RESTORE_LOCK_NAME = 'ghostpay:recovery-restore:v1' as const;

/** Custom adapters are for isolated memory stores. Pass native localStorage directly for shared browser recovery. */
export interface RecoveryWebStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface RecoveryLockManager {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

type UnverifiedSnapshotState = 'unsupported-version' | 'unsupported-deployment' | 'inspection-unavailable';

export type RecoveryStorageState =
  | {
      readonly state: 'storage-unavailable';
      readonly hasPublishedSnapshot: null;
      readonly hasInterruptedStaging: boolean | null;
      readonly requiresExplicitDiscard: false;
    }
  | {
      readonly state: 'empty-needs-recovery';
      readonly hasPublishedSnapshot: false;
      readonly hasInterruptedStaging: false;
    }
  | {
      readonly state: 'interrupted-restore-detected';
      readonly hasPublishedSnapshot: boolean;
      readonly hasInterruptedStaging: true;
      readonly requiresCleanupOrDiscard: true;
    }
  | {
      readonly state: UnverifiedSnapshotState;
      readonly hasPublishedSnapshot: true;
      readonly hasInterruptedStaging: false;
      readonly requiresExplicitDiscard: false;
    }
  | {
      readonly state: 'corrupt-snapshot';
      readonly hasPublishedSnapshot: true;
      readonly hasInterruptedStaging: false;
      readonly requiresExplicitDiscard: true;
    }
  | {
      readonly state: 'restored';
      readonly hasPublishedSnapshot: true;
      readonly hasInterruptedStaging: false;
      readonly bundleDigest: string;
      readonly sellerKeyId: string;
      readonly recordedOrigin: string;
      readonly currentOrigin: string;
      readonly originChanged: boolean;
      readonly completeness: RecoveryBundleCompleteness;
      readonly missingArtifacts: readonly string[];
      readonly reconstructableFromChain: boolean;
      readonly requiredActions: readonly RecoveryRequiredAction[];
      readonly reconstructionPlans: readonly ChainReconstructionPlan[];
    };

export interface ExportRecoveryBundleInput {
  readonly keystoreText: string;
  readonly deployments: readonly RecoveryDeploymentBinding[];
  readonly recordedOrigin?: string;
  readonly createdAt?: Date | string;
  readonly backupInventoryText?: string;
  readonly reconciliationLedgers?: readonly {
    readonly filename?: string;
    readonly chainId: number;
    readonly payload: string;
    readonly checkpointBlock?: number;
  }[];
  readonly payerAttemptJournals?: readonly { readonly filename?: string; readonly payload: string }[];
  readonly allowedChainIds?: readonly number[];
}

export interface ExportedRecoveryBundle {
  readonly bundleJson: string;
  readonly bundleDigest: string;
  readonly sellerIdentity: RecoverySellerIdentity;
  readonly deployments: readonly RecoveryDeploymentBinding[];
  readonly reconstructionPlans: readonly ChainReconstructionPlan[];
}

export interface RestoreFromBundleOptions {
  readonly storage: RecoveryWebStorage;
  readonly lockManager?: RecoveryLockManager;
  readonly targetOrigin?: string;
  readonly inventoryPassphrase?: string;
  /**
   * Optional passphrase used strictly in memory to prove the encrypted keystore can decrypt.
   * Decrypted secret scalars are zeroized immediately in `finally` and are NEVER persisted.
   */
  readonly keystorePassphrase?: string;
  readonly allowedChainIds?: readonly number[];
  readonly expectedSellerIdentity?: Partial<RecoverySellerIdentity>;
  readonly expectedDeployments?: readonly RecoveryDeploymentBinding[];
  readonly verifiedCheckpoints?: Readonly<Record<number, number>>;
  readonly forceFullRescan?: boolean;
  readonly validateRestored?: StagedRestoreValidator;
  readonly mergeStrategy?: StagedRestoreMergeStrategy;
  readonly allowStaleStagingCleanup?: boolean;
}

export interface RecoveryRestoreOutcome {
  readonly receipt: StagedRestoreReceipt;
  readonly originMigration?: OriginMigrationVerdict;
  readonly completeness?: RecoveryBundleCompleteness;
  readonly missingArtifacts: readonly string[];
  readonly reconstructableFromChain: boolean;
  readonly requiredActions: readonly RecoveryRequiredAction[];
  readonly reconstructionPlans: readonly ChainReconstructionPlan[];
  readonly keystorePassphraseVerified: boolean;
}

export interface InspectRecoveryStorageOptions {
  readonly currentOrigin?: string;
  readonly allowedChainIds?: readonly number[];
  readonly verifiedCheckpoints?: Readonly<Record<number, number>>;
}

export interface HistoricalRescanOptions {
  readonly allowedChainIds?: readonly number[];
  readonly verifiedCheckpoints?: Readonly<Record<number, number>>;
  readonly forceFullRescan?: boolean;
}

const keystoreApi = createKeystoreApi();

type DefinedProperties<T extends Record<string, unknown>> = {
  [K in keyof T]?: Exclude<T[K], undefined>;
};

function definedEntries<T extends Record<string, unknown>>(obj: T): DefinedProperties<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as DefinedProperties<T>;
}

/** Explicit offline library overrides do not expand the browser's testnet policy. */
function browserRecoveryChains(
  requested: readonly number[] | undefined,
  approved = DEFAULT_ALLOWED_RECOVERY_CHAIN_IDS,
): readonly number[] {
  return requested === undefined ? approved : approved.filter((chainId) => requested.includes(chainId));
}

/** Resolves the current browser/offline origin string safely without network calls or hardcoded hosts. */
export function resolveCurrentOrigin(explicitOrigin?: string): string {
  if (typeof explicitOrigin === 'string' && explicitOrigin.length > 0) return explicitOrigin;
  const loc = (globalThis as { location?: { readonly origin?: unknown; readonly protocol?: unknown } }).location;
  if (loc !== undefined) {
    if (loc.protocol === 'file:') return 'file://';
    if (typeof loc.origin === 'string' && loc.origin.length > 0 && loc.origin !== 'null') return loc.origin;
  }
  return 'offline';
}

/** Converts an approved `DeploymentManifest` into a canonical lowercase `RecoveryDeploymentBinding`. */
export function deploymentBindingFromManifest(
  manifest: DeploymentManifest,
  deploymentBlock: number,
): RecoveryDeploymentBinding {
  if (!Number.isSafeInteger(deploymentBlock) || Object.is(deploymentBlock, -0) || deploymentBlock < 0) {
    throw new RangeError('deploymentBlock must be a non-negative safe integer');
  }
  return Object.freeze({
    chainId: manifest.chainId,
    announcer: manifest.announcer.toLowerCase(),
    router: manifest.router.toLowerCase(),
    deploymentBlock,
    manifestDigest: manifestDigest(manifest).toLowerCase(),
  });
}

class RecoveryLockUnavailableError extends Error {}

function browserWebLocks(): RecoveryLockManager | undefined {
  try {
    const locks = globalThis.navigator?.locks;
    if (locks === undefined || typeof locks.request !== 'function') return undefined;
    return {
      async request<T>(name: string, callback: () => Promise<T>): Promise<T> {
        return await locks.request(name, { mode: 'exclusive' }, callback);
      },
    };
  } catch {
    // Restricted contexts can throw even when reading navigator.locks.
    return undefined;
  }
}

function isBrowserStorage(storage: RecoveryWebStorage): boolean {
  if (typeof Storage !== 'undefined' && storage instanceof Storage) return true;
  try {
    return storage === globalThis.localStorage;
  } catch {
    return false;
  }
}

async function withRecoveryLock<T>(
  storage: RecoveryWebStorage,
  lockManager: RecoveryLockManager | undefined,
  action: () => Promise<T>,
): Promise<T> {
  const effective = lockManager ?? browserWebLocks();
  if (effective === undefined) {
    if (isBrowserStorage(storage)) throw new RecoveryLockUnavailableError();
    return action();
  }
  let entered = false;
  try {
    return await effective.request(RECOVERY_RESTORE_LOCK_NAME, () => {
      entered = true;
      return action();
    });
  } catch (error) {
    if (entered) throw error;
    throw new RecoveryLockUnavailableError();
  }
}

// Web Locks exclude competing writers, but another renderer can still read a stale localStorage
// cache. This separate key in the existing vault store holds only digests, never bundle contents.
const SNAPSHOT_GUARD_KEY = 'ghostpay.recovery.bundle.v1.digest';
const STAGING_GUARD_KEY = 'ghostpay.recovery.staging.v1.digest';
const guardStore = new IdbReconciliationVaultStore();
const PENDING_GUARD = /^pending:(empty|0x[0-9a-f]{64}):(0x[0-9a-f]{64})$/;

function snapshotDigest(snapshot: string | null): string {
  return snapshot === null ? 'empty' : sha256Hex(utf8ToBytes(snapshot));
}

function guardMatches(guard: string | null, digest: string): boolean {
  // A missing row admits legacy copies. An interrupted finalization is safe only on exact new bytes.
  return guard === null || guard === digest || PENDING_GUARD.exec(guard)?.[2] === digest;
}

interface SnapshotRetry {
  readonly payload: string;
  replayDigest?: string;
}

async function readRecoverySnapshot(storage: RecoveryWebStorage, retry?: SnapshotRetry): Promise<string | null> {
  const value = storage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY);
  if (!isBrowserStorage(storage)) return value;
  const guard = await guardStore.read(SNAPSHOT_GUARD_KEY);
  const digest = snapshotDigest(value);
  if (retry?.replayDigest !== undefined) {
    // Readback (including after a quota error) must confirm both copies. A stale empty
    // renderer cannot establish that a failed replay left the target unchanged.
    if (guard !== retry.replayDigest || digest !== guard) throw new RestoreSnapshotConflictError();
    return value;
  }
  if (guardMatches(guard, digest)) return value;
  if (retry !== undefined && guard !== null) {
    const pending = PENDING_GUARD.exec(guard);
    // Only a validated restore can supply these exact bytes. Pin the commitment across staging.
    if (value === null && pending === null && guard === snapshotDigest(retry.payload) && storage === globalThis.localStorage) {
      retry.replayDigest = guard;
      return null;
    }
    // A merge must read the exact old snapshot to reconstruct its candidate. The CAS below
    // still requires the reserved output digest. For an empty target the output is already known.
    if (pending?.[1] === digest && (value !== null || pending[2] === snapshotDigest(retry.payload))) return value;
  }
  throw new RestoreSnapshotConflictError();
}

async function publishSnapshot(storage: RecoveryWebStorage, expected: string | null, next: string): Promise<boolean> {
  const current = () => storage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY);
  if (current() !== expected) return false;
  if (!isBrowserStorage(storage)) {
    storage.setItem(RECOVERY_SNAPSHOT_STORAGE_KEY, next);
    if (current() !== next) throw new Error('post-write readback mismatch');
    return true;
  }

  const check = (value: string | null) => {
    if (current() !== value) throw new RestoreSnapshotConflictError();
  };
  const prior = await guardStore.read(SNAPSHOT_GUARD_KEY);
  const before = snapshotDigest(expected);
  const after = snapshotDigest(next);
  const reservation = `pending:${before}:${after}`;
  const resume = prior === reservation;
  if (!resume) {
    if (!guardMatches(prior, before)) return false;
    if (!await guardStore.compareAndSwap(SNAPSHOT_GUARD_KEY, prior, reservation, () => check(expected))) return false;
  }

  // Reserve before mutating Web Storage. A crash admits a retry only with the exact reserved bytes.
  check(expected);
  try {
    storage.setItem(RECOVERY_SNAPSHOT_STORAGE_KEY, next);
  } catch (error) {
    // The interrupted attempt may already have published in a different renderer. An old
    // local view is admissible for replay only, never as proof that this retry changed nothing.
    if (resume) throw new RestoreSnapshotConflictError();
    if (current() === expected) {
      const reverted = await guardStore.compareAndSwap(SNAPSHOT_GUARD_KEY, reservation, before, () => check(expected));
      if (!reverted) throw new RestoreSnapshotConflictError();
    }
    throw error;
  }
  check(next);
  const committed = await guardStore.compareAndSwap(SNAPSHOT_GUARD_KEY, reservation, after, () => check(next));
  if (!committed) throw new RestoreSnapshotConflictError();
  return true;
}

// The renderer can lag on staging changes too. A cleared digest ignores only the exact marker
// that was removed. An active digest keeps the restore interrupted even before that marker arrives.
async function readStagingState(storage: RecoveryWebStorage) {
  const guard = isBrowserStorage(storage) ? await guardStore.read(STAGING_GUARD_KEY) : null;
  const raw = storage.getItem(RECOVERY_STAGING_STORAGE_KEY);
  if (guard === null) return { raw, guard, marker: raw };
  if (!/^(?:cleared:)?0x[0-9a-f]{64}$/.test(guard)) throw new RestoreSnapshotConflictError();
  const digest = snapshotDigest(raw);
  if (guard.startsWith('cleared:')) {
    return { raw, guard, marker: guard === `cleared:${digest}` ? null : raw };
  }
  if (raw !== null && digest !== guard) throw new RestoreSnapshotConflictError();
  return { raw, guard, marker: raw ?? guard };
}

function ownsStaging(marker: string, stagingId: string): boolean {
  try {
    const parsed: unknown = parseStrictJson(marker);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) &&
      Object.hasOwn(parsed, 'stagingId') && (parsed as Record<string, unknown>)['stagingId'] === stagingId;
  } catch {
    return false;
  }
}

async function updateStaging(storage: RecoveryWebStorage, next: string | null, stagingId?: string): Promise<void> {
  const { raw, guard, marker } = await readStagingState(storage);
  if (next === null) {
    if (marker === null || (stagingId !== undefined && !ownsStaging(marker, stagingId))) return;
  } else if (marker !== null) {
    throw new RestoreSnapshotConflictError();
  }

  const check = (value: string | null) => {
    if (storage.getItem(RECOVERY_STAGING_STORAGE_KEY) !== value) throw new RestoreSnapshotConflictError();
  };
  check(raw);
  if (next === null) storage.removeItem(RECOVERY_STAGING_STORAGE_KEY);
  else storage.setItem(RECOVERY_STAGING_STORAGE_KEY, next);
  check(next);
  if (isBrowserStorage(storage)) {
    // When only an active digest remains, explicit discard acknowledges a prior interrupted cleanup.
    const clearedDigest = raw === null ? guard : snapshotDigest(raw);
    const updated = next === null ? `cleared:${clearedDigest}` : snapshotDigest(next);
    const committed = await guardStore.compareAndSwap(STAGING_GUARD_KEY, guard, updated, () => check(next));
    if (!committed) throw new RestoreSnapshotConflictError();
  }
}

function createUnlockedStorageAtomicRestoreAdapter(storage: RecoveryWebStorage, retryPayload?: string): AtomicRestoreStorage {
  const retry: SnapshotRetry | undefined = retryPayload === undefined ? undefined : { payload: retryPayload };
  return {
    async readSnapshot() {
      return (await readRecoverySnapshot(storage, retry)) ?? undefined;
    },
    async compareAndSwapEmpty(payload) {
      if (retry?.replayDigest === undefined) return publishSnapshot(storage, null, payload);
      // Under the restore lock, the existing commitment already protects this write.
      // Never replace it with a reservation or roll it back to empty on failure.
      if (payload !== retry.payload || await guardStore.read(SNAPSHOT_GUARD_KEY) !== retry.replayDigest) return false;
      if (storage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY) !== null) return false;
      storage.setItem(RECOVERY_SNAPSHOT_STORAGE_KEY, payload);
      return true;
    },
    compareAndSwap: (expected, next) => publishSnapshot(storage, expected, next),
    async readStaging() {
      return (await readStagingState(storage)).marker ?? undefined;
    },
    writeStaging(stagingId: string, payload: string): Promise<void> {
      const bytes = utf8ToBytes(payload);
      return updateStaging(storage, JSON.stringify({
        stagingId,
        digest: sha256Hex(bytes),
        byteLength: bytes.byteLength,
      }));
    },
    clearStaging: (stagingId) => updateStaging(storage, null, stagingId),
    async verifyEmpty() {
      return (await readStagingState(storage)).marker === null;
    },
  };
}

/**
 * Creates an `AtomicRestoreStorage` adapter backed by Web `Storage`.
 * Persists ONLY encrypted recovery bundle envelopes and digest-only staging markers (never plaintext secrets).
 */
export function createStorageAtomicRestoreAdapter(
  storage: RecoveryWebStorage,
  lockManager?: RecoveryLockManager,
): AtomicRestoreStorage {
  const unlocked = createUnlockedStorageAtomicRestoreAdapter(storage);
  const locked = <T>(action: () => Promise<T>) => withRecoveryLock(storage, lockManager, action);
  return {
    readSnapshot: () => locked(() => unlocked.readSnapshot()),
    compareAndSwapEmpty: (payload: string) =>
      locked(() => unlocked.compareAndSwapEmpty(payload)),
    compareAndSwap: (expected: string, next: string) =>
      locked(() => unlocked.compareAndSwap!(expected, next)),
    readStaging: () => locked(() => unlocked.readStaging!()),
    writeStaging: (stagingId: string, payload: string) =>
      locked(() => unlocked.writeStaging(stagingId, payload)),
    clearStaging: (stagingId?: string) =>
      locked(() => unlocked.clearStaging(stagingId)),
    verifyEmpty: () => locked(() => unlocked.verifyEmpty()),
  };
}

/** Builds a portable v1 recovery bundle from existing encrypted GhostPay artifacts without decrypting secrets. */
export function exportPortableRecoveryBundle(input: ExportRecoveryBundleInput): ExportedRecoveryBundle {
  const created = createRecoveryBundle({
    createdAt: input.createdAt ?? new Date(),
    recordedOrigin: resolveCurrentOrigin(input.recordedOrigin),
    deployments: input.deployments,
    keystore: { filename: 'ghostpay-keystore.json', payload: input.keystoreText },
    ...definedEntries({
      backupInventory:
        input.backupInventoryText === undefined
          ? undefined
          : { filename: 'ghostpay-backup-inventory.json', payload: input.backupInventoryText },
      reconciliationLedgers: input.reconciliationLedgers,
      payerAttemptJournals: input.payerAttemptJournals,
      allowedChainIds: browserRecoveryChains(input.allowedChainIds),
    }),
  });

  return Object.freeze({
    bundleJson: created.json,
    bundleDigest: created.bundleDigest,
    sellerIdentity: created.document.sellerIdentity,
    deployments: created.document.deployments,
    reconstructionPlans: computeReconstructionPlan(created.document),
  });
}

/** Read-only preflight verification of an external recovery bundle before touching browser storage. */
export function inspectRecoveryBundle(
  bundleJson: string,
  options: VerifyRecoveryBundleOptions = {},
): Promise<VerifiedRecoveryBundle> {
  return verifyRecoveryBundle(bundleJson, {
    ...options,
    targetOrigin: resolveCurrentOrigin(options.targetOrigin),
    allowedChainIds: browserRecoveryChains(options.allowedChainIds),
  });
}

/**
 * Inspects browser recovery storage without mutating it, distinguishing empty/data-loss state,
 * interrupted restore staging markers, unsupported newer versions, corrupt snapshots, and valid restored snapshots.
 */
export async function inspectRecoveryStorageState(
  storage: RecoveryWebStorage,
  options: InspectRecoveryStorageOptions = {},
): Promise<RecoveryStorageState> {
  let stagingMarker: string | null | undefined;
  let snapshot: string | null;
  try {
    stagingMarker = storage.getItem(RECOVERY_STAGING_STORAGE_KEY);
    if (isBrowserStorage(storage)) stagingMarker = (await readStagingState(storage)).marker;
    snapshot = await readRecoverySnapshot(storage);
  } catch {
    return Object.freeze({
      state: 'storage-unavailable',
      hasPublishedSnapshot: null,
      hasInterruptedStaging: stagingMarker === undefined ? null : stagingMarker !== null,
      requiresExplicitDiscard: false,
    });
  }

  if (stagingMarker !== null) {
    return Object.freeze({
      state: 'interrupted-restore-detected',
      hasPublishedSnapshot: snapshot !== null,
      hasInterruptedStaging: true,
      requiresCleanupOrDiscard: true,
    });
  }

  if (snapshot === null) {
    return Object.freeze({
      state: 'empty-needs-recovery',
      hasPublishedSnapshot: false,
      hasInterruptedStaging: false,
    });
  }

  try {
    const verified = await verifyRecoveryBundle(snapshot, {
      targetOrigin: resolveCurrentOrigin(options.currentOrigin),
      ...definedEntries({
        allowedChainIds: browserRecoveryChains(options.allowedChainIds),
        verifiedCheckpoints: options.verifiedCheckpoints,
      }),
    });
    return Object.freeze({
      state: 'restored',
      hasPublishedSnapshot: true,
      hasInterruptedStaging: false,
      bundleDigest: verified.bundleDigest,
      sellerKeyId: verified.sellerIdentity.sellerKeyId,
      recordedOrigin: verified.originMigration.recordedOrigin,
      currentOrigin: verified.originMigration.targetOrigin,
      originChanged: verified.originMigration.migrated,
      completeness: verified.completeness,
      missingArtifacts: verified.missingArtifacts,
      reconstructableFromChain: verified.reconstructableFromChain,
      requiredActions: verified.requiredActions,
      reconstructionPlans: verified.reconstructionPlans,
    });
  } catch (error) {
    const unverified = (state: UnverifiedSnapshotState) => Object.freeze({
      state,
      hasPublishedSnapshot: true,
      hasInterruptedStaging: false,
      requiresExplicitDiscard: false,
    });
    if (!(error instanceof RecoveryBundleError) || error.code === 'BUNDLE_TOO_LARGE') {
      return unverified('inspection-unavailable');
    }
    if (error.code === 'BUNDLE_UNSUPPORTED_VERSION') return unverified('unsupported-version');
    if (error.code === 'BUNDLE_INVALID_DEPLOYMENT' || error.code === 'BUNDLE_DEPLOYMENT_MISMATCH') {
      return unverified('unsupported-deployment');
    }
    if (error.code === 'BUNDLE_MALFORMED') {
      // Invalid origin or checkpoint options can produce this same error. Confirm a structural
      // failure independently, without allowing a fallback result to authorize restoration.
      try {
        await verifyRecoveryBundle(snapshot);
        return unverified('inspection-unavailable');
      } catch (recheck) {
        if (!(recheck instanceof RecoveryBundleError) || recheck.code !== 'BUNDLE_MALFORMED') {
          return unverified('inspection-unavailable');
        }
      }
    }
    return Object.freeze({
      state: 'corrupt-snapshot',
      hasPublishedSnapshot: true,
      hasInterruptedStaging: false,
      requiresExplicitDiscard: true,
    });
  }
}

/** Explicitly clears an interrupted staging marker without touching any published snapshot. */
export function discardInterruptedStaging(
  storage: RecoveryWebStorage,
  lockManager?: RecoveryLockManager,
): Promise<{ readonly cleared: boolean }> {
  return withRecoveryLock(storage, lockManager, async () => {
    await updateStaging(storage, null);
    return Object.freeze({ cleared: (await readStagingState(storage)).marker === null });
  }).catch(() => Object.freeze({ cleared: false }));
}

/** Computes historical payment rescan plans from the currently published snapshot in storage. */
export async function planHistoricalRescanFromStorage(
  storage: RecoveryWebStorage,
  options: HistoricalRescanOptions = {},
): Promise<readonly ChainReconstructionPlan[] | undefined> {
  try {
    const snapshot = await readRecoverySnapshot(storage);
    if (snapshot === null) return undefined;
    const verified = await verifyRecoveryBundle(
      snapshot,
      definedEntries({
        allowedChainIds: browserRecoveryChains(options.allowedChainIds),
        verifiedCheckpoints: options.verifiedCheckpoints,
        forceFullRescan: options.forceFullRescan,
      }),
    );
    return verified.reconstructionPlans;
  } catch {
    return undefined;
  }
}

async function verifyKeystorePassphraseInMemory(
  bundleJson: string,
  passphrase: string,
  allowedChainIds: readonly number[] | undefined,
): Promise<boolean> {
  // Structural verification without inventoryPassphrase avoids repeating inventory scrypt;
  // decrypted secrets are zeroized immediately in `finally` and never leave memory.
  const structural = await verifyRecoveryBundle(
    bundleJson,
    definedEntries({ allowedChainIds }),
  );
  const ksPayload = structural.bundle.artifacts.keystore?.payload;
  if (ksPayload === undefined) return false;
  let secrets: Awaited<ReturnType<typeof keystoreApi.decryptKeystore>> | undefined;
  try {
    secrets = await keystoreApi.decryptKeystore(keystoreTextFromRecoveryFile(ksPayload), passphrase);
    return true;
  } catch {
    return false;
  } finally {
    if (secrets !== undefined) {
      zeroize(secrets.spendingKey, secrets.viewingKey, secrets.signingKey);
    }
  }
}

/**
 * Verifies, optionally proves keystore passphrase decryption in memory (zeroizing all decrypted scalars),
 * and atomically publishes a portable recovery bundle into browser storage.
 */
export async function restoreFromRecoveryBundle(
  bundleJson: string,
  options: RestoreFromBundleOptions,
): Promise<RecoveryRestoreOutcome> {
  const targetOrigin = resolveCurrentOrigin(options.targetOrigin);
  // Hold the restore lock across the full staged-restore critical section (not per-operation),
  // using an unlocked internal adapter so non-reentrant Web Locks cannot deadlock.
  const storage = options.storage;
  const adapter = createUnlockedStorageAtomicRestoreAdapter(storage, bundleJson);

  const allowedChainIds = browserRecoveryChains(options.allowedChainIds);
  const verifyOptions: VerifyRecoveryBundleOptions = {
    targetOrigin,
    ...definedEntries({
      inventoryPassphrase: options.inventoryPassphrase,
      allowedChainIds,
      expectedSellerIdentity: options.expectedSellerIdentity,
      expectedDeployments: options.expectedDeployments,
      verifiedCheckpoints: options.verifiedCheckpoints,
      forceFullRescan: options.forceFullRescan,
    }),
  };

  let keystorePassphraseVerified = false;
  let candidateJson = bundleJson;

  const wrappedMergeStrategy: StagedRestoreMergeStrategy | undefined =
    options.mergeStrategy === undefined
      ? undefined
      : async (existing, incoming, verified) => {
          const merged = await options.mergeStrategy!(existing, incoming, verified);
          candidateJson = merged;
          return merged;
        };

  const validateRestored: StagedRestoreValidator = async (view) => {
    if (options.keystorePassphrase !== undefined) {
      keystorePassphraseVerified = await verifyKeystorePassphraseInMemory(
        candidateJson,
        options.keystorePassphrase,
        allowedChainIds,
      );
      if (!keystorePassphraseVerified) return false;
    }
    if (options.validateRestored !== undefined) {
      return await options.validateRestored(view);
    }
    return true;
  };

  let receipt: StagedRestoreReceipt;
  try {
    receipt = await withRecoveryLock(storage, options.lockManager, () => stageAndPublishRestore(bundleJson, {
      storage: adapter,
      verifyOptions,
      validateRestored,
      ...definedEntries({
        mergeStrategy: wrappedMergeStrategy,
        allowStaleStagingCleanup: options.allowStaleStagingCleanup,
      }),
    }));
  } catch (error) {
    if (!(error instanceof RecoveryLockUnavailableError)) throw error;
    receipt = Object.freeze({
      version: STAGED_RESTORE_RECEIPT_VERSION,
      status: 'refused-invalid',
      reason: 'storage-lock-unavailable',
      stagingCleaned: false,
      requiresExplicitDiscard: false,
      requiresChainReconciliation: true,
      canSpendWithoutVerification: false,
      publishedAtTarget: 'unchanged',
      mergedWithExisting: false,
    });
  }

  const summarySource = receipt.verifiedBundle;
  return Object.freeze({
    receipt,
    ...definedEntries({
      originMigration: summarySource?.originMigration,
      completeness: summarySource?.completeness,
    }),
    missingArtifacts: summarySource?.missingArtifacts ?? Object.freeze([]),
    reconstructableFromChain: summarySource?.reconstructableFromChain ?? false,
    requiredActions: summarySource?.requiredActions ?? Object.freeze([]),
    reconstructionPlans: summarySource?.reconstructionPlans ?? Object.freeze([]),
    keystorePassphraseVerified: receipt.status === 'published' && keystorePassphraseVerified,
  });
}

/** Bound browser recovery coordinator for one storage backend and origin context. */
export function createRecoveryCoordinator(config: {
  readonly storage: RecoveryWebStorage;
  readonly lockManager?: RecoveryLockManager;
  readonly currentOrigin?: string;
  readonly allowedChainIds?: readonly number[];
}) {
  const allowedChainIds = browserRecoveryChains(config.allowedChainIds);
  return Object.freeze({
    inspectStorage(options: Omit<InspectRecoveryStorageOptions, 'currentOrigin' | 'allowedChainIds'> = {}) {
      return inspectRecoveryStorageState(config.storage, {
        ...options,
        ...definedEntries({
          currentOrigin: config.currentOrigin,
          allowedChainIds,
        }),
      });
    },
    exportBundle(input: Omit<ExportRecoveryBundleInput, 'recordedOrigin' | 'allowedChainIds'> & { readonly recordedOrigin?: string }) {
      return exportPortableRecoveryBundle({
        ...input,
        ...definedEntries({
          recordedOrigin: input.recordedOrigin ?? config.currentOrigin,
          allowedChainIds,
        }),
      });
    },
    inspectBundle(bundleJson: string, options: VerifyRecoveryBundleOptions = {}) {
      return inspectRecoveryBundle(bundleJson, {
        ...options,
        ...definedEntries({
          targetOrigin: options.targetOrigin ?? config.currentOrigin,
          allowedChainIds: browserRecoveryChains(options.allowedChainIds, allowedChainIds),
        }),
      });
    },
    restoreBundle(
      bundleJson: string,
      options: Omit<RestoreFromBundleOptions, 'storage' | 'lockManager' | 'targetOrigin' | 'allowedChainIds'> & {
        readonly targetOrigin?: string;
        readonly allowedChainIds?: readonly number[];
      } = {},
    ) {
      return restoreFromRecoveryBundle(bundleJson, {
        ...options,
        storage: config.storage,
        ...definedEntries({
          lockManager: config.lockManager,
          targetOrigin: options.targetOrigin ?? config.currentOrigin,
          allowedChainIds: browserRecoveryChains(options.allowedChainIds, allowedChainIds),
        }),
      });
    },
    planHistoricalRescan(options: Omit<HistoricalRescanOptions, 'allowedChainIds'> = {}) {
      return planHistoricalRescanFromStorage(
        config.storage,
        {
          ...options,
          allowedChainIds,
        },
      );
    },
    discardInterruptedStaging() {
      return discardInterruptedStaging(config.storage, config.lockManager);
    },
  });
}
