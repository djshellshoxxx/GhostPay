import { canonicalAnnouncer, CANONICAL_ANNOUNCER, CHAINS, findChain } from '@ghostpay/chain-adapters';
import { decodeMetaAddress, encodeMetaAddress, parseCompressedPoint } from '@ghostpay/core-crypto';
import { canonicalize, parseStrictJson } from '@ghostpay/invoice-schema';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  inspectBackupInventoryHeader,
  openBackupInventory,
  sha256Hex,
  verifyBackupInventoryFiles,
  type BackupInventoryFileInput,
} from './backup-inventory.js';
import { createKeystoreApi } from './keystore-portable.js';
import { PortableVaultError } from './portable-errors.js';
import { createReconciliationApi } from './reconciliation-portable.js';
import { checkpointKeyId } from './seller-scope.js';

/**
 * Versioned, origin-independent portable recovery bundle and cross-origin verifier.
 *
 * Binds existing encrypted GhostPay artifacts (keystore, backup inventory, reconciliation ledgers,
 * and payer attempt journals) together with verified seller identity and canonical deployment
 * bindings without modifying any encrypted envelope format and without depending on GhostPay's
 * hosting or original application origin. Pure browser + Node portable (zero `node:*` imports).
 */
export const RECOVERY_BUNDLE_FORMAT = 'ghostpay-recovery-bundle' as const;
export const RECOVERY_BUNDLE_VERSION = 1 as const;
export const RECOVERY_BUNDLE_DOMAIN = 'GhostPay.recovery-bundle.v1' as const;

/** Fixed v1 payer attempt journal envelope prefix (from `attemptJournalPortable.ts`). */
export const ATTEMPT_JOURNAL_V1_DOMAIN = 'GhostPay.wallet-attempts.v1.scrypt-131072-8-1.aes-256-gcm.' as const;
export const ATTEMPT_JOURNAL_V1_OVERHEAD_BYTES = 16 + 12 + 16;
export const MAX_ATTEMPT_JOURNAL_FILE_BYTES =
  ATTEMPT_JOURNAL_V1_DOMAIN.length + 2 * (100_000 + 5_000_000 + 3 + ATTEMPT_JOURNAL_V1_OVERHEAD_BYTES);

export const CANONICAL_RECOVERY_ANNOUNCER = CANONICAL_ANNOUNCER.toLowerCase();

export const DEFAULT_ALLOWED_RECOVERY_CHAIN_IDS: readonly number[] = Object.freeze(
  CHAINS.filter((chain) => chain.enabled && chain.testnet).map((chain) => chain.chainId),
);

export const RECOVERY_BUNDLE_LIMITS = Object.freeze({
  maxBundleBytes: 24 * 1024 * 1024,
  maxDeployments: 64,
  maxReconciliationLedgers: 64,
  maxAttemptJournals: 16,
  maxOriginLength: 256,
} as const);

export type RecoveryBundleErrorCode =
  | 'BUNDLE_MALFORMED'
  | 'BUNDLE_TOO_LARGE'
  | 'BUNDLE_UNSUPPORTED_VERSION'
  | 'BUNDLE_INVALID_IDENTITY'
  | 'BUNDLE_INVALID_DEPLOYMENT'
  | 'BUNDLE_DIGEST_MISMATCH'
  | 'BUNDLE_ARTIFACT_INVALID'
  | 'BUNDLE_IDENTITY_MISMATCH'
  | 'BUNDLE_DEPLOYMENT_MISMATCH';

const ERROR_MESSAGES: Readonly<Record<RecoveryBundleErrorCode, string>> = Object.freeze({
  BUNDLE_MALFORMED: 'recovery bundle is malformed or violates strict object boundaries',
  BUNDLE_TOO_LARGE: 'recovery bundle exceeds permitted size bounds',
  BUNDLE_UNSUPPORTED_VERSION: 'recovery bundle or nested artifact uses an unsupported schema version',
  BUNDLE_INVALID_IDENTITY: 'seller identity binding is invalid',
  BUNDLE_INVALID_DEPLOYMENT: 'deployment identity binding is invalid or duplicated',
  BUNDLE_DIGEST_MISMATCH: 'artifact content digest or length does not match manifest or inventory',
  BUNDLE_ARTIFACT_INVALID: 'encrypted recovery artifact failed structural or authentication checks',
  BUNDLE_IDENTITY_MISMATCH: 'bundle seller identity does not match keystore, ledger, inventory, or expected identity',
  BUNDLE_DEPLOYMENT_MISMATCH: 'bundle deployment binding does not match ledger, inventory, or expected deployment',
});

/** Fixed-message recovery bundle error; never embeds passphrases or raw untrusted inputs. */
export class RecoveryBundleError extends Error {
  public readonly code: RecoveryBundleErrorCode;
  public constructor(code: RecoveryBundleErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = 'RecoveryBundleError';
    this.code = code;
  }
}

export interface RecoverySellerIdentity {
  readonly sellerKeyId: string;
  readonly metaAddress: string;
  readonly spendingPublicKeyFingerprint: string;
  readonly viewingPublicKeyFingerprint: string;
  readonly signerPublicKeyFingerprint: string;
}

export interface RecoveryDeploymentBinding {
  readonly chainId: number;
  readonly announcer: string;
  readonly router: string;
  readonly deploymentBlock: number;
  readonly manifestDigest?: string;
}

export interface RecoveryArtifactRecord {
  readonly filename: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly payload: string;
}

export interface RecoveryReconciliationArtifact extends RecoveryArtifactRecord {
  readonly chainId: number;
  readonly checkpointBlock?: number;
}

export interface RecoveryBundleArtifacts {
  readonly keystore?: RecoveryArtifactRecord;
  readonly backupInventory?: RecoveryArtifactRecord;
  readonly reconciliationLedgers?: readonly RecoveryReconciliationArtifact[];
  readonly payerAttemptJournals?: readonly RecoveryArtifactRecord[];
}

export interface RecoveryBundleDocument {
  readonly format: typeof RECOVERY_BUNDLE_FORMAT;
  readonly version: typeof RECOVERY_BUNDLE_VERSION;
  readonly createdAt: string;
  readonly recordedOrigin: string;
  readonly sellerIdentity: RecoverySellerIdentity;
  readonly deployments: readonly RecoveryDeploymentBinding[];
  readonly artifacts: RecoveryBundleArtifacts;
}

export type RecoveryBundleCompleteness = 'complete' | 'partial-recoverable' | 'unrecoverable';

export type RecoveryRequiredAction =
  | 'provide-encrypted-keystore'
  | 'authenticate-backup-inventory'
  | 'full-chain-rescan'
  | 'reconcile-chain-state'
  | 'verify-pending-payer-attempts';

export interface OriginMigrationVerdict {
  readonly recordedOrigin: string;
  readonly targetOrigin: string;
  readonly migrated: boolean;
  readonly offlineTarget: boolean;
}

export interface ChainReconstructionPlan {
  readonly chainId: number;
  readonly announcer: string;
  readonly router: string;
  readonly deploymentBlock: number;
  readonly startBlock: number;
  readonly checkpointBlock: number | null;
  readonly finalityMargin: number;
  readonly hasReconciliationLedger: boolean;
  readonly requiresFullChainRescan: boolean;
  readonly reason:
    | 'missing-reconciliation-ledger'
    | 'missing-checkpoint'
    | 'forced-full-rescan'
    | 'checkpoint-floor-with-finality-margin';
  readonly manifestDigest?: string;
}

export interface VerifiedRecoveryBundle {
  readonly bundle: RecoveryBundleDocument;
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
}

export interface CreateRecoveryBundleInput {
  readonly createdAt: Date | string;
  readonly recordedOrigin: string;
  readonly deployments: readonly RecoveryDeploymentBinding[];
  readonly keystore?: { readonly filename?: string; readonly payload: string };
  readonly backupInventory?: { readonly filename?: string; readonly payload: string };
  readonly reconciliationLedgers?: readonly {
    readonly filename?: string;
    readonly chainId: number;
    readonly payload: string;
    readonly checkpointBlock?: number;
  }[];
  readonly payerAttemptJournals?: readonly { readonly filename?: string; readonly payload: string }[];
  readonly sellerIdentity?: RecoverySellerIdentity;
  readonly allowedChainIds?: readonly number[];
}

export interface VerifyRecoveryBundleOptions {
  readonly targetOrigin?: string;
  readonly inventoryPassphrase?: string;
  readonly allowedChainIds?: readonly number[];
  readonly expectedSellerIdentity?: Partial<RecoverySellerIdentity>;
  readonly expectedDeployments?: readonly RecoveryDeploymentBinding[];
  readonly verifiedCheckpoints?: Readonly<Record<number, number>>;
  readonly forceFullRescan?: boolean;
}

export interface ReconstructionPlanOptions {
  readonly verifiedCheckpoints?: Readonly<Record<number, number>>;
  readonly forceFullRescan?: boolean;
}

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const LOWER_HEX_20_RE = /^0x[0-9a-f]{40}$/;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const LOWER_HEX_32_RE = /^0x[0-9a-f]{64}$/;
const ZERO_BYTES32 = `0x${'00'.repeat(32)}`;
const SELLER_KEY_ID_RE = /^[0-9a-f]{64}$/;
const COMPRESSED_PUB_RE = /^(02|03)[0-9a-f]{64}$/;
const META_LOWER_RE = /^st:eth:0x[0-9a-f]{132}$/;
const FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ORIGIN_RE = /^[\x21-\x7e]{1,256}$/;
const RFC3339_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const DEFAULT_CUSTOM_FINALITY_MARGIN = 250;

const keystoreApi = createKeystoreApi();
const reconciliationApi = createReconciliationApi();

function fail(code: RecoveryBundleErrorCode): never {
  throw new RecoveryBundleError(code);
}

function readOwnDataMap(raw: unknown, errorCode: RecoveryBundleErrorCode): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail(errorCode);
  try {
    const proto: unknown = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) fail(errorCode);
    const ownKeys = Reflect.ownKeys(raw);
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of ownKeys) {
      if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) fail(errorCode);
      const desc = Object.getOwnPropertyDescriptor(raw, key);
      if (desc === undefined || !('value' in desc) || !desc.enumerable) fail(errorCode);
      out[key] = desc.value;
    }
    return out;
  } catch (error) {
    if (error instanceof RecoveryBundleError) throw error;
    fail(errorCode);
  }
}

/**
 * Snapshots own enumerable string data properties once via `Object.getOwnPropertyDescriptor`,
 * rejecting getters/setters, symbol keys, forbidden prototype keys, non-plain prototypes,
 * and unexpected keys (getter-TOCTOU and prototype-pollution defense).
 */
function snapshotPlainObject(
  raw: unknown,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[],
  errorCode: RecoveryBundleErrorCode = 'BUNDLE_MALFORMED',
): Record<string, unknown> {
  const out = readOwnDataMap(raw, errorCode);
  const allowedSet = new Set(allowedKeys);
  for (const key of Object.keys(out)) {
    if (!allowedSet.has(key)) fail(errorCode);
  }
  for (const req of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(out, req) || out[req] === undefined) fail(errorCode);
  }
  return out;
}

/** Snapshots a dense array once via property descriptors, rejecting sparse slots and accessors. */
function snapshotDenseArray(
  raw: unknown,
  maxLength: number,
  errorCode: RecoveryBundleErrorCode = 'BUNDLE_MALFORMED',
  tooLargeCode: RecoveryBundleErrorCode = 'BUNDLE_TOO_LARGE',
): unknown[] {
  if (!Array.isArray(raw)) fail(errorCode);
  const len = raw.length;
  if (len > maxLength) fail(tooLargeCode);
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) {
    const desc = Object.getOwnPropertyDescriptor(raw, i);
    if (desc === undefined || !('value' in desc)) fail(errorCode);
    out.push(desc.value);
  }
  return out;
}

function isSafeNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && !Object.is(v, -0) && v >= 0;
}

function isSafePositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}

function validateTimestampString(v: unknown): string {
  if (typeof v !== 'string' || !RFC3339_UTC_RE.test(v)) fail('BUNDLE_MALFORMED');
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== `${v.slice(0, 19)}.000Z`) {
    fail('BUNDLE_MALFORMED');
  }
  return v;
}

function normalizeCreatedAt(v: Date | string): string {
  if (v instanceof Date) {
    const ms = v.getTime();
    if (!Number.isFinite(ms)) fail('BUNDLE_MALFORMED');
    const truncated = new Date(ms - (((ms % 1000) + 1000) % 1000)).toISOString();
    return validateTimestampString(`${truncated.slice(0, 19)}Z`);
  }
  return validateTimestampString(v);
}

function validateOrigin(v: unknown): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > RECOVERY_BUNDLE_LIMITS.maxOriginLength || !ORIGIN_RE.test(v)) {
    fail('BUNDLE_MALFORMED');
  }
  return v;
}

function isOfflineOrigin(origin: string): boolean {
  return origin === 'file://' || origin === 'null' || origin === 'offline';
}

function validateFilename(v: unknown): string {
  if (typeof v !== 'string' || !FILENAME_RE.test(v) || v.includes('..')) fail('BUNDLE_MALFORMED');
  return v;
}

/** Computes the SHA-256 fingerprint (`0x` + 64 lowercase hex) of a compressed 33-byte secp256k1 public key. */
export function publicKeyFingerprint(compressedPubHex: string): string {
  if (typeof compressedPubHex !== 'string' || !COMPRESSED_PUB_RE.test(compressedPubHex)) {
    fail('BUNDLE_INVALID_IDENTITY');
  }
  try {
    const bytes = hexToBytes(compressedPubHex);
    parseCompressedPoint(bytes);
    return sha256Hex(bytes);
  } catch {
    fail('BUNDLE_INVALID_IDENTITY');
  }
}

function assertBackupInventoryHeaderValid(payload: string): void {
  try {
    inspectBackupInventoryHeader(payload);
  } catch (error) {
    if (error instanceof PortableVaultError && error.code === 'error.stealthExport.unsupportedVersion') {
      fail('BUNDLE_UNSUPPORTED_VERSION');
    }
    fail('BUNDLE_ARTIFACT_INVALID');
  }
}

/**
 * Match the selected-file reader in spec 18b. Count the physical UTF-8 bytes before
 * dropping one leading BOM for the strict v1 codec. Hash and save the original payload.
 */
export function keystoreTextFromRecoveryFile(payload: string): string {
  const limit = keystoreApi.MAX_KEYSTORE_BYTES;
  if (typeof payload !== 'string' || payload.length > limit || utf8ToBytes(payload).byteLength > limit) {
    fail('BUNDLE_ARTIFACT_INVALID');
  }
  return payload.startsWith('\uFEFF') ? payload.slice(1) : payload;
}

/** Derives and validates a seller identity binding from an encrypted v1 keystore envelope (no passphrase required). */
export function deriveSellerIdentityFromKeystore(keystoreText: string): RecoverySellerIdentity {
  let ks: ReturnType<typeof keystoreApi.validateKeystoreEnvelope>;
  try {
    ks = keystoreApi.validateKeystoreEnvelope(keystoreText);
  } catch (error) {
    if (error instanceof PortableVaultError && error.code === 'error.keystore.unsupportedVersion') {
      fail('BUNDLE_UNSUPPORTED_VERSION');
    }
    fail('BUNDLE_ARTIFACT_INVALID');
  }
  const decoded = decodeMetaAddress(ks.meta.metaAddress);
  const spendingHex = bytesToHex(decoded.spendingPublicKey);
  const viewingHex = bytesToHex(decoded.viewingPublicKey);
  const signerHex = ks.meta.signer;
  if (signerHex === spendingHex || signerHex === viewingHex) {
    fail('BUNDLE_INVALID_IDENTITY');
  }
  return Object.freeze({
    sellerKeyId: checkpointKeyId(spendingHex, viewingHex),
    metaAddress: ks.meta.metaAddress,
    spendingPublicKeyFingerprint: publicKeyFingerprint(spendingHex),
    viewingPublicKeyFingerprint: publicKeyFingerprint(viewingHex),
    signerPublicKeyFingerprint: publicKeyFingerprint(signerHex),
  });
}

function validateSellerIdentity(raw: unknown): RecoverySellerIdentity {
  const keys = [
    'sellerKeyId',
    'metaAddress',
    'spendingPublicKeyFingerprint',
    'viewingPublicKeyFingerprint',
    'signerPublicKeyFingerprint',
  ] as const;
  const obj = snapshotPlainObject(raw, keys, keys, 'BUNDLE_INVALID_IDENTITY');
  const sellerKeyId = obj['sellerKeyId'];
  const metaAddress = obj['metaAddress'];
  const spendingFp = obj['spendingPublicKeyFingerprint'];
  const viewingFp = obj['viewingPublicKeyFingerprint'];
  const signerFp = obj['signerPublicKeyFingerprint'];

  if (
    typeof sellerKeyId !== 'string' ||
    !SELLER_KEY_ID_RE.test(sellerKeyId) ||
    typeof metaAddress !== 'string' ||
    !META_LOWER_RE.test(metaAddress) ||
    typeof spendingFp !== 'string' ||
    !LOWER_HEX_32_RE.test(spendingFp) ||
    typeof viewingFp !== 'string' ||
    !LOWER_HEX_32_RE.test(viewingFp) ||
    typeof signerFp !== 'string' ||
    !LOWER_HEX_32_RE.test(signerFp)
  ) {
    fail('BUNDLE_INVALID_IDENTITY');
  }

  let decoded: ReturnType<typeof decodeMetaAddress>;
  try {
    decoded = decodeMetaAddress(metaAddress);
    if (encodeMetaAddress(decoded) !== metaAddress) fail('BUNDLE_INVALID_IDENTITY');
  } catch (error) {
    if (error instanceof RecoveryBundleError) throw error;
    fail('BUNDLE_INVALID_IDENTITY');
  }

  const spendingHex = bytesToHex(decoded.spendingPublicKey);
  const viewingHex = bytesToHex(decoded.viewingPublicKey);
  if (spendingHex === viewingHex) fail('BUNDLE_INVALID_IDENTITY');
  if (checkpointKeyId(spendingHex, viewingHex) !== sellerKeyId) fail('BUNDLE_INVALID_IDENTITY');
  if (publicKeyFingerprint(spendingHex) !== spendingFp || publicKeyFingerprint(viewingHex) !== viewingFp) {
    fail('BUNDLE_INVALID_IDENTITY');
  }
  if (signerFp === spendingFp || signerFp === viewingFp) fail('BUNDLE_INVALID_IDENTITY');

  return Object.freeze({
    sellerKeyId,
    metaAddress,
    spendingPublicKeyFingerprint: spendingFp,
    viewingPublicKeyFingerprint: viewingFp,
    signerPublicKeyFingerprint: signerFp,
  });
}

function resolveAllowedChainSet(allowedChainIds: unknown): ReadonlySet<number> {
  if (allowedChainIds === undefined) return new Set(DEFAULT_ALLOWED_RECOVERY_CHAIN_IDS);
  const list = snapshotDenseArray(allowedChainIds, RECOVERY_BUNDLE_LIMITS.maxDeployments, 'BUNDLE_MALFORMED', 'BUNDLE_TOO_LARGE');
  if (list.length === 0) fail('BUNDLE_INVALID_DEPLOYMENT');
  const set = new Set<number>();
  for (const item of list) {
    if (!isSafePositiveInt(item)) fail('BUNDLE_INVALID_DEPLOYMENT');
    set.add(item);
  }
  return set;
}

function validateDeploymentBinding(raw: unknown, allowedChains: ReadonlySet<number>): RecoveryDeploymentBinding {
  const allowed = ['chainId', 'announcer', 'router', 'deploymentBlock', 'manifestDigest'] as const;
  const required = ['chainId', 'announcer', 'router', 'deploymentBlock'] as const;
  const obj = snapshotPlainObject(raw, allowed, required, 'BUNDLE_INVALID_DEPLOYMENT');

  const chainId = obj['chainId'];
  if (!isSafePositiveInt(chainId) || !allowedChains.has(chainId)) fail('BUNDLE_INVALID_DEPLOYMENT');

  const announcer = obj['announcer'];
  const router = obj['router'];
  if (
    typeof announcer !== 'string' ||
    !LOWER_HEX_20_RE.test(announcer) ||
    announcer === ZERO_ADDRESS ||
    typeof router !== 'string' ||
    !LOWER_HEX_20_RE.test(router) ||
    router === ZERO_ADDRESS ||
    announcer === router
  ) {
    fail('BUNDLE_INVALID_DEPLOYMENT');
  }

  const canonical = canonicalAnnouncer(chainId);
  if (canonical !== undefined && announcer !== canonical.toLowerCase()) {
    fail('BUNDLE_INVALID_DEPLOYMENT');
  }

  const deploymentBlock = obj['deploymentBlock'];
  if (!isSafeNonNegativeInt(deploymentBlock)) fail('BUNDLE_INVALID_DEPLOYMENT');

  const manifestDigest = obj['manifestDigest'];
  if (manifestDigest !== undefined) {
    if (typeof manifestDigest !== 'string' || !LOWER_HEX_32_RE.test(manifestDigest) || manifestDigest === ZERO_BYTES32) {
      fail('BUNDLE_INVALID_DEPLOYMENT');
    }
  }

  return Object.freeze({
    chainId,
    announcer,
    router,
    deploymentBlock,
    ...(manifestDigest === undefined ? {} : { manifestDigest }),
  });
}

function validateDeployments(raw: unknown, allowedChains: ReadonlySet<number>): readonly RecoveryDeploymentBinding[] {
  const list = snapshotDenseArray(raw, RECOVERY_BUNDLE_LIMITS.maxDeployments, 'BUNDLE_MALFORMED', 'BUNDLE_TOO_LARGE');
  if (list.length === 0) fail('BUNDLE_INVALID_DEPLOYMENT');
  const seen = new Set<number>();
  const validated: RecoveryDeploymentBinding[] = [];
  for (const item of list) {
    const dep = validateDeploymentBinding(item, allowedChains);
    if (seen.has(dep.chainId)) fail('BUNDLE_INVALID_DEPLOYMENT');
    seen.add(dep.chainId);
    validated.push(dep);
  }
  return Object.freeze(validated);
}

/** Builds a frozen artifact record binding exact UTF-8 byte length and SHA-256 content digest. */
export function buildRecoveryArtifactRecord(filename: string, payload: string): RecoveryArtifactRecord {
  const validName = validateFilename(filename);
  if (typeof payload !== 'string' || payload.length === 0) fail('BUNDLE_ARTIFACT_INVALID');
  const bytes = utf8ToBytes(payload);
  if (bytes.byteLength > RECOVERY_BUNDLE_LIMITS.maxBundleBytes) fail('BUNDLE_TOO_LARGE');
  return Object.freeze({
    filename: validName,
    sha256: sha256Hex(bytes),
    byteLength: bytes.byteLength,
    payload,
  });
}

function validateArtifactRecord(raw: unknown): RecoveryArtifactRecord {
  const keys = ['filename', 'sha256', 'byteLength', 'payload'] as const;
  const obj = snapshotPlainObject(raw, keys, keys, 'BUNDLE_MALFORMED');
  const filename = validateFilename(obj['filename']);
  const sha = obj['sha256'];
  const byteLength = obj['byteLength'];
  const payload = obj['payload'];
  if (
    typeof sha !== 'string' ||
    !LOWER_HEX_32_RE.test(sha) ||
    !isSafePositiveInt(byteLength) ||
    byteLength > RECOVERY_BUNDLE_LIMITS.maxBundleBytes ||
    typeof payload !== 'string' ||
    payload.length === 0
  ) {
    fail('BUNDLE_ARTIFACT_INVALID');
  }
  const actualBytes = utf8ToBytes(payload);
  if (actualBytes.byteLength !== byteLength || sha256Hex(actualBytes) !== sha) {
    fail('BUNDLE_DIGEST_MISMATCH');
  }
  return Object.freeze({ filename, sha256: sha, byteLength, payload });
}

function validateReconciliationArtifact(
  raw: unknown,
  deploymentByChain: ReadonlyMap<number, RecoveryDeploymentBinding>,
  expectedSellerKeyId: string,
): RecoveryReconciliationArtifact {
  const allowed = ['filename', 'sha256', 'byteLength', 'payload', 'chainId', 'checkpointBlock'] as const;
  const required = ['filename', 'sha256', 'byteLength', 'payload', 'chainId'] as const;
  const obj = snapshotPlainObject(raw, allowed, required, 'BUNDLE_MALFORMED');
  const base = validateArtifactRecord({
    filename: obj['filename'],
    sha256: obj['sha256'],
    byteLength: obj['byteLength'],
    payload: obj['payload'],
  });
  const chainId = obj['chainId'];
  if (!isSafePositiveInt(chainId)) fail('BUNDLE_ARTIFACT_INVALID');
  const deployment = deploymentByChain.get(chainId);
  if (deployment === undefined) fail('BUNDLE_DEPLOYMENT_MISMATCH');

  const checkpointBlock = obj['checkpointBlock'];
  if (checkpointBlock !== undefined) {
    if (!isSafeNonNegativeInt(checkpointBlock) || checkpointBlock < deployment.deploymentBlock) {
      fail('BUNDLE_ARTIFACT_INVALID');
    }
  }

  let envelope: ReturnType<typeof reconciliationApi.inspectReconciliationEnvelope>;
  try {
    envelope = reconciliationApi.inspectReconciliationEnvelope(base.payload);
  } catch {
    fail('BUNDLE_ARTIFACT_INVALID');
  }
  if (envelope.sellerKeyId !== expectedSellerKeyId) fail('BUNDLE_IDENTITY_MISMATCH');
  if (envelope.chainId !== chainId) fail('BUNDLE_ARTIFACT_INVALID');

  return Object.freeze({
    ...base,
    chainId,
    ...(checkpointBlock === undefined ? {} : { checkpointBlock }),
  });
}

function validateAttemptJournalPayload(payload: string): void {
  if (
    typeof payload !== 'string' ||
    payload.length > MAX_ATTEMPT_JOURNAL_FILE_BYTES ||
    !payload.startsWith(ATTEMPT_JOURNAL_V1_DOMAIN)
  ) {
    fail('BUNDLE_ARTIFACT_INVALID');
  }
  const body = payload.slice(ATTEMPT_JOURNAL_V1_DOMAIN.length);
  if (
    body.length <= 2 * ATTEMPT_JOURNAL_V1_OVERHEAD_BYTES ||
    body.length % 2 !== 0 ||
    /[^0-9a-f]/.test(body)
  ) {
    fail('BUNDLE_ARTIFACT_INVALID');
  }
}

// Filenames may already be bound by an encrypted inventory. Never silently rename or drop a journal.
function assertDistinctAttemptJournals(journals: readonly RecoveryArtifactRecord[]): void {
  const seenFilenames = new Set<string>();
  const seenDigests = new Set<string>();
  for (const journal of journals) {
    if (seenFilenames.has(journal.filename) || seenDigests.has(journal.sha256)) fail('BUNDLE_ARTIFACT_INVALID');
    seenFilenames.add(journal.filename);
    seenDigests.add(journal.sha256);
  }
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

/** Computes the canonical SHA-256 digest of a validated recovery bundle document. */
export function computeRecoveryBundleDigest(bundle: RecoveryBundleDocument): string {
  const canonical = canonicalize(bundle);
  return sha256Hex(utf8ToBytes(`${RECOVERY_BUNDLE_DOMAIN}\n${canonical}`));
}

/** Deterministically computes per-chain historical payment reconstruction plans. */
export function computeReconstructionPlan(
  bundleOrVerified: RecoveryBundleDocument | VerifiedRecoveryBundle,
  options: ReconstructionPlanOptions = {},
): readonly ChainReconstructionPlan[] {
  const opts = snapshotPlainObject(options, ['verifiedCheckpoints', 'forceFullRescan'], [], 'BUNDLE_MALFORMED');
  const forceFullRescan = opts['forceFullRescan'] === undefined ? false : opts['forceFullRescan'];
  if (typeof forceFullRescan !== 'boolean') fail('BUNDLE_MALFORMED');

  const rawCheckpoints = opts['verifiedCheckpoints'];
  const checkpointOverrides = new Map<number, number>();
  if (rawCheckpoints !== undefined) {
    const cpMap = readOwnDataMap(rawCheckpoints, 'BUNDLE_MALFORMED');
    for (const [key, val] of Object.entries(cpMap)) {
      if (!/^[1-9][0-9]{0,15}$/.test(key) || !isSafeNonNegativeInt(val)) fail('BUNDLE_MALFORMED');
      const chainId = Number(key);
      if (!isSafePositiveInt(chainId) || String(chainId) !== key) fail('BUNDLE_MALFORMED');
      checkpointOverrides.set(chainId, val);
    }
  }

  const doc = Object.hasOwn(bundleOrVerified, 'bundle')
    ? (bundleOrVerified as VerifiedRecoveryBundle).bundle
    : (bundleOrVerified as RecoveryBundleDocument);
  const ledgerByChain = new Map<number, RecoveryReconciliationArtifact>();
  for (const ledger of doc.artifacts.reconciliationLedgers ?? []) {
    ledgerByChain.set(ledger.chainId, ledger);
  }

  const sortedDeployments = [...doc.deployments].sort((a, b) => a.chainId - b.chainId);
  const plans: ChainReconstructionPlan[] = [];
  for (const dep of sortedDeployments) {
    const ledger = ledgerByChain.get(dep.chainId);
    const hasLedger = ledger !== undefined;
    const finalityMargin = findChain(dep.chainId)?.finalityDepth ?? DEFAULT_CUSTOM_FINALITY_MARGIN;

    const ledgerCheckpoint = ledger?.checkpointBlock;
    const overrideCheckpoint = checkpointOverrides.get(dep.chainId);
    // Outer ledger.checkpointBlock is plaintext and unauthenticated; require caller-supplied verifiedCheckpoints
    // before skipping any blocks, clamping conservatively with Math.min when both are present.
    let effectiveCheckpoint: number | null = null;
    if (overrideCheckpoint !== undefined && ledgerCheckpoint !== undefined) {
      effectiveCheckpoint = Math.min(ledgerCheckpoint, overrideCheckpoint);
    } else if (overrideCheckpoint !== undefined) {
      effectiveCheckpoint = overrideCheckpoint;
    }

    let startBlock = dep.deploymentBlock;
    let requiresFullChainRescan = true;
    let reason: ChainReconstructionPlan['reason'];

    if (!hasLedger) {
      reason = 'missing-reconciliation-ledger';
      effectiveCheckpoint = null;
    } else if (forceFullRescan) {
      reason = 'forced-full-rescan';
    } else if (effectiveCheckpoint === null || effectiveCheckpoint < dep.deploymentBlock) {
      reason = 'missing-checkpoint';
      effectiveCheckpoint = null;
    } else {
      startBlock = Math.max(dep.deploymentBlock, effectiveCheckpoint - finalityMargin);
      requiresFullChainRescan = false;
      reason = 'checkpoint-floor-with-finality-margin';
    }

    plans.push(
      Object.freeze({
        chainId: dep.chainId,
        announcer: dep.announcer,
        router: dep.router,
        deploymentBlock: dep.deploymentBlock,
        startBlock,
        checkpointBlock: effectiveCheckpoint,
        finalityMargin,
        hasReconciliationLedger: hasLedger,
        requiresFullChainRescan,
        reason,
        ...(dep.manifestDigest === undefined ? {} : { manifestDigest: dep.manifestDigest }),
      }),
    );
  }
  return Object.freeze(plans);
}

/** Builds and validates a canonical v1 portable recovery bundle from existing encrypted GhostPay artifacts. */
export function createRecoveryBundle(input: CreateRecoveryBundleInput): {
  readonly document: RecoveryBundleDocument;
  readonly json: string;
  readonly bundleDigest: string;
} {
  const snap = snapshotPlainObject(
    input,
    [
      'createdAt',
      'recordedOrigin',
      'deployments',
      'keystore',
      'backupInventory',
      'reconciliationLedgers',
      'payerAttemptJournals',
      'sellerIdentity',
      'allowedChainIds',
    ],
    ['createdAt', 'recordedOrigin', 'deployments'],
    'BUNDLE_MALFORMED',
  );

  const createdAt = normalizeCreatedAt(snap['createdAt'] as Date | string);
  const recordedOrigin = validateOrigin(snap['recordedOrigin']);
  const allowedChains = resolveAllowedChainSet(snap['allowedChainIds']);
  const deployments = [...validateDeployments(snap['deployments'], allowedChains)].sort((a, b) => a.chainId - b.chainId);
  const deploymentByChain = new Map(deployments.map((d) => [d.chainId, d]));

  let keystoreRecord: RecoveryArtifactRecord | undefined;
  let sellerIdentity: RecoverySellerIdentity;

  if (snap['keystore'] !== undefined) {
    const ksSnap = snapshotPlainObject(snap['keystore'], ['filename', 'payload'], ['payload'], 'BUNDLE_MALFORMED');
    const filename = ksSnap['filename'] === undefined ? 'ghostpay-keystore.json' : validateFilename(ksSnap['filename']);
    if (typeof ksSnap['payload'] !== 'string') fail('BUNDLE_ARTIFACT_INVALID');
    const derived = deriveSellerIdentityFromKeystore(keystoreTextFromRecoveryFile(ksSnap['payload']));
    if (snap['sellerIdentity'] !== undefined) {
      const explicit = validateSellerIdentity(snap['sellerIdentity']);
      if (!identitiesEqual(derived, explicit)) fail('BUNDLE_IDENTITY_MISMATCH');
    }
    sellerIdentity = derived;
    keystoreRecord = buildRecoveryArtifactRecord(filename, ksSnap['payload']);
  } else {
    if (snap['sellerIdentity'] === undefined) fail('BUNDLE_INVALID_IDENTITY');
    sellerIdentity = validateSellerIdentity(snap['sellerIdentity']);
  }

  let backupInventoryRecord: RecoveryArtifactRecord | undefined;
  if (snap['backupInventory'] !== undefined) {
    const invSnap = snapshotPlainObject(snap['backupInventory'], ['filename', 'payload'], ['payload'], 'BUNDLE_MALFORMED');
    const filename =
      invSnap['filename'] === undefined ? 'ghostpay-backup-inventory.json' : validateFilename(invSnap['filename']);
    if (typeof invSnap['payload'] !== 'string') fail('BUNDLE_ARTIFACT_INVALID');
    assertBackupInventoryHeaderValid(invSnap['payload']);
    backupInventoryRecord = buildRecoveryArtifactRecord(filename, invSnap['payload']);
  }

  let ledgerRecords: RecoveryReconciliationArtifact[] | undefined;
  if (snap['reconciliationLedgers'] !== undefined) {
    const rawLedgers = snapshotDenseArray(
      snap['reconciliationLedgers'],
      RECOVERY_BUNDLE_LIMITS.maxReconciliationLedgers,
      'BUNDLE_MALFORMED',
      'BUNDLE_TOO_LARGE',
    );
    const seenChains = new Set<number>();
    const validatedLedgers: RecoveryReconciliationArtifact[] = [];
    for (const rawItem of rawLedgers) {
      const itemSnap = snapshotPlainObject(
        rawItem,
        ['filename', 'chainId', 'payload', 'checkpointBlock'],
        ['chainId', 'payload'],
        'BUNDLE_MALFORMED',
      );
      const chainId = itemSnap['chainId'];
      if (!isSafePositiveInt(chainId)) fail('BUNDLE_ARTIFACT_INVALID');
      const filename =
        itemSnap['filename'] === undefined
          ? `ghostpay-reconciliation-${String(chainId)}.json`
          : validateFilename(itemSnap['filename']);
      if (typeof itemSnap['payload'] !== 'string') fail('BUNDLE_ARTIFACT_INVALID');
      const base = buildRecoveryArtifactRecord(filename, itemSnap['payload']);
      const full = validateReconciliationArtifact(
        {
          ...base,
          chainId,
          ...(itemSnap['checkpointBlock'] === undefined ? {} : { checkpointBlock: itemSnap['checkpointBlock'] }),
        },
        deploymentByChain,
        sellerIdentity.sellerKeyId,
      );
      if (seenChains.has(full.chainId)) fail('BUNDLE_ARTIFACT_INVALID');
      seenChains.add(full.chainId);
      validatedLedgers.push(full);
    }
    if (validatedLedgers.length > 0) {
      validatedLedgers.sort((a, b) => a.chainId - b.chainId);
      ledgerRecords = validatedLedgers;
    }
  }

  let attemptRecords: RecoveryArtifactRecord[] | undefined;
  if (snap['payerAttemptJournals'] !== undefined) {
    const rawJournals = snapshotDenseArray(
      snap['payerAttemptJournals'],
      RECOVERY_BUNDLE_LIMITS.maxAttemptJournals,
      'BUNDLE_MALFORMED',
      'BUNDLE_TOO_LARGE',
    );
    const validatedJournals: RecoveryArtifactRecord[] = [];
    for (let i = 0; i < rawJournals.length; i++) {
      const itemSnap = snapshotPlainObject(rawJournals[i], ['filename', 'payload'], ['payload'], 'BUNDLE_MALFORMED');
      const filename =
        itemSnap['filename'] === undefined
          ? rawJournals.length === 1
            ? 'ghostpay-wallet-attempts.txt'
            : `ghostpay-wallet-attempts-${String(i + 1)}.txt`
          : validateFilename(itemSnap['filename']);
      if (typeof itemSnap['payload'] !== 'string') fail('BUNDLE_ARTIFACT_INVALID');
      validateAttemptJournalPayload(itemSnap['payload']);
      validatedJournals.push(buildRecoveryArtifactRecord(filename, itemSnap['payload']));
    }
    assertDistinctAttemptJournals(validatedJournals);
    if (validatedJournals.length > 0) attemptRecords = validatedJournals;
  }

  const artifacts: RecoveryBundleArtifacts = Object.freeze({
    ...(keystoreRecord === undefined ? {} : { keystore: keystoreRecord }),
    ...(backupInventoryRecord === undefined ? {} : { backupInventory: backupInventoryRecord }),
    ...(ledgerRecords === undefined ? {} : { reconciliationLedgers: Object.freeze(ledgerRecords) }),
    ...(attemptRecords === undefined ? {} : { payerAttemptJournals: Object.freeze(attemptRecords) }),
  });

  const document: RecoveryBundleDocument = Object.freeze({
    format: RECOVERY_BUNDLE_FORMAT,
    version: RECOVERY_BUNDLE_VERSION,
    createdAt,
    recordedOrigin,
    sellerIdentity,
    deployments: Object.freeze(deployments),
    artifacts,
  });

  const json = JSON.stringify(document, null, 2);
  if (utf8ToBytes(json).byteLength > RECOVERY_BUNDLE_LIMITS.maxBundleBytes) fail('BUNDLE_TOO_LARGE');

  return Object.freeze({
    document,
    json,
    bundleDigest: computeRecoveryBundleDigest(document),
  });
}

function inspectRootEnvelope(raw: unknown): Record<string, unknown> {
  const snap = readOwnDataMap(raw, 'BUNDLE_MALFORMED');

  // Check schema format & version BEFORE exact key checks so forward-incompatible versions fail closed with BUNDLE_UNSUPPORTED_VERSION.
  const format = snap['format'];
  if (
    typeof format === 'string' &&
    format !== RECOVERY_BUNDLE_FORMAT &&
    format.startsWith(`${RECOVERY_BUNDLE_FORMAT}-v`) &&
    /^[0-9]+$/.test(format.slice(`${RECOVERY_BUNDLE_FORMAT}-v`.length))
  ) {
    fail('BUNDLE_UNSUPPORTED_VERSION');
  }
  if (format !== RECOVERY_BUNDLE_FORMAT) fail('BUNDLE_MALFORMED');

  const version = snap['version'];
  if (typeof version === 'number' && Number.isSafeInteger(version) && version !== RECOVERY_BUNDLE_VERSION) {
    fail('BUNDLE_UNSUPPORTED_VERSION');
  }
  if (version !== RECOVERY_BUNDLE_VERSION) fail('BUNDLE_MALFORMED');

  const expectedKeys = [
    'format',
    'version',
    'createdAt',
    'recordedOrigin',
    'sellerIdentity',
    'deployments',
    'artifacts',
  ] as const;
  return snapshotPlainObject(snap, expectedKeys, expectedKeys, 'BUNDLE_MALFORMED');
}

function checkExpectedSellerIdentity(actual: RecoverySellerIdentity, rawExpected: unknown): void {
  const keys = [
    'sellerKeyId',
    'metaAddress',
    'spendingPublicKeyFingerprint',
    'viewingPublicKeyFingerprint',
    'signerPublicKeyFingerprint',
  ] as const;
  const expected = snapshotPlainObject(rawExpected, keys, [], 'BUNDLE_MALFORMED');
  for (const key of keys) {
    const val = expected[key];
    if (val === undefined) continue;
    if (typeof val !== 'string') fail('BUNDLE_MALFORMED');
    if (actual[key] !== val) fail('BUNDLE_IDENTITY_MISMATCH');
  }
}

function checkExpectedDeployments(
  actualDeployments: readonly RecoveryDeploymentBinding[],
  rawExpected: unknown,
  allowedChains: ReadonlySet<number>,
): void {
  const expected = validateDeployments(rawExpected, allowedChains);
  const actualByChain = new Map(actualDeployments.map((d) => [d.chainId, d]));
  for (const exp of expected) {
    const got = actualByChain.get(exp.chainId);
    if (
      got === undefined ||
      got.announcer !== exp.announcer ||
      got.router !== exp.router ||
      got.deploymentBlock !== exp.deploymentBlock ||
      (exp.manifestDigest !== undefined && got.manifestDigest !== exp.manifestDigest)
    ) {
      fail('BUNDLE_DEPLOYMENT_MISMATCH');
    }
  }
}

/**
 * Verifies a portable recovery bundle (JSON text or in-memory object) fail-closed across origins,
 * returning exact completeness verdicts, missing artifacts, required actions, and reconstruction plans.
 */
export async function verifyRecoveryBundle(
  bundleInput: string | RecoveryBundleDocument,
  options: VerifyRecoveryBundleOptions = {},
): Promise<VerifiedRecoveryBundle> {
  const opts = snapshotPlainObject(
    options,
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
    'BUNDLE_MALFORMED',
  );

  const allowedChains = resolveAllowedChainSet(opts['allowedChainIds']);
  const rawTargetOrigin = opts['targetOrigin'];
  if (rawTargetOrigin !== undefined) validateOrigin(rawTargetOrigin);

  const inventoryPassphrase = opts['inventoryPassphrase'];
  if (inventoryPassphrase !== undefined && typeof inventoryPassphrase !== 'string') {
    fail('BUNDLE_MALFORMED');
  }

  let parsedRaw: unknown;
  if (typeof bundleInput === 'string') {
    if (
      bundleInput.length > RECOVERY_BUNDLE_LIMITS.maxBundleBytes ||
      utf8ToBytes(bundleInput).byteLength > RECOVERY_BUNDLE_LIMITS.maxBundleBytes
    ) {
      fail('BUNDLE_TOO_LARGE');
    }
    try {
      parsedRaw = parseStrictJson(bundleInput);
    } catch {
      fail('BUNDLE_MALFORMED');
    }
  } else {
    parsedRaw = bundleInput;
  }

  const root = inspectRootEnvelope(parsedRaw);
  const createdAt = validateTimestampString(root['createdAt']);
  const recordedOrigin = validateOrigin(root['recordedOrigin']);
  const sellerIdentity = validateSellerIdentity(root['sellerIdentity']);
  const deployments = validateDeployments(root['deployments'], allowedChains);
  const sortedDeployments = Object.freeze([...deployments].sort((a, b) => a.chainId - b.chainId));
  const deploymentByChain = new Map(sortedDeployments.map((d) => [d.chainId, d]));

  if (opts['expectedSellerIdentity'] !== undefined) {
    checkExpectedSellerIdentity(sellerIdentity, opts['expectedSellerIdentity']);
  }
  if (opts['expectedDeployments'] !== undefined) {
    checkExpectedDeployments(sortedDeployments, opts['expectedDeployments'], allowedChains);
  }

  const artSnap = snapshotPlainObject(
    root['artifacts'],
    ['keystore', 'backupInventory', 'reconciliationLedgers', 'payerAttemptJournals'],
    [],
    'BUNDLE_MALFORMED',
  );

  let keystore: RecoveryArtifactRecord | undefined;
  if (artSnap['keystore'] !== undefined) {
    keystore = validateArtifactRecord(artSnap['keystore']);
    const derived = deriveSellerIdentityFromKeystore(keystoreTextFromRecoveryFile(keystore.payload));
    if (!identitiesEqual(derived, sellerIdentity)) fail('BUNDLE_IDENTITY_MISMATCH');
  }

  let backupInventory: RecoveryArtifactRecord | undefined;
  if (artSnap['backupInventory'] !== undefined) {
    backupInventory = validateArtifactRecord(artSnap['backupInventory']);
    assertBackupInventoryHeaderValid(backupInventory.payload);
  }

  let reconciliationLedgers: readonly RecoveryReconciliationArtifact[] | undefined;
  const ledgerByChain = new Map<number, RecoveryReconciliationArtifact>();
  if (artSnap['reconciliationLedgers'] !== undefined) {
    const rawLedgers = snapshotDenseArray(
      artSnap['reconciliationLedgers'],
      RECOVERY_BUNDLE_LIMITS.maxReconciliationLedgers,
      'BUNDLE_MALFORMED',
      'BUNDLE_TOO_LARGE',
    );
    const validated: RecoveryReconciliationArtifact[] = [];
    for (const rawLedger of rawLedgers) {
      const ledger = validateReconciliationArtifact(rawLedger, deploymentByChain, sellerIdentity.sellerKeyId);
      if (ledgerByChain.has(ledger.chainId)) fail('BUNDLE_ARTIFACT_INVALID');
      ledgerByChain.set(ledger.chainId, ledger);
      validated.push(ledger);
    }
    if (validated.length > 0) {
      validated.sort((a, b) => a.chainId - b.chainId);
      reconciliationLedgers = Object.freeze(validated);
    }
  }

  let payerAttemptJournals: readonly RecoveryArtifactRecord[] | undefined;
  if (artSnap['payerAttemptJournals'] !== undefined) {
    const rawJournals = snapshotDenseArray(
      artSnap['payerAttemptJournals'],
      RECOVERY_BUNDLE_LIMITS.maxAttemptJournals,
      'BUNDLE_MALFORMED',
      'BUNDLE_TOO_LARGE',
    );
    const validated: RecoveryArtifactRecord[] = [];
    for (const rawJournal of rawJournals) {
      const journal = validateArtifactRecord(rawJournal);
      validateAttemptJournalPayload(journal.payload);
      validated.push(journal);
    }
    assertDistinctAttemptJournals(validated);
    if (validated.length > 0) payerAttemptJournals = Object.freeze(validated);
  }

  const artifacts: RecoveryBundleArtifacts = Object.freeze({
    ...(keystore === undefined ? {} : { keystore }),
    ...(backupInventory === undefined ? {} : { backupInventory }),
    ...(reconciliationLedgers === undefined ? {} : { reconciliationLedgers }),
    ...(payerAttemptJournals === undefined ? {} : { payerAttemptJournals }),
  });

  const normalizedBundle: RecoveryBundleDocument = Object.freeze({
    format: RECOVERY_BUNDLE_FORMAT,
    version: RECOVERY_BUNDLE_VERSION,
    createdAt,
    recordedOrigin,
    sellerIdentity,
    deployments: sortedDeployments,
    artifacts,
  });

  // Authenticate backup inventory when present and passphrase provided.
  let inventoryStatus: 'absent' | 'header-only' | 'authenticated' = 'absent';
  const inventoryMissing: string[] = [];
  if (backupInventory !== undefined) {
    if (inventoryPassphrase === undefined) {
      inventoryStatus = 'header-only';
    } else {
      let opened: Awaited<ReturnType<typeof openBackupInventory>>;
      try {
        opened = await openBackupInventory(backupInventory.payload, inventoryPassphrase);
      } catch {
        fail('BUNDLE_ARTIFACT_INVALID');
      }
      const suppliedFiles: BackupInventoryFileInput[] = [];
      if (keystore !== undefined) {
        suppliedFiles.push({ filename: keystore.filename, bytes: utf8ToBytes(keystore.payload) });
      }
      for (const ledger of reconciliationLedgers ?? []) {
        suppliedFiles.push({ filename: ledger.filename, bytes: utf8ToBytes(ledger.payload) });
      }
      for (const journal of payerAttemptJournals ?? []) {
        suppliedFiles.push({ filename: journal.filename, bytes: utf8ToBytes(journal.payload) });
      }
      let invVerdict: ReturnType<typeof verifyBackupInventoryFiles>;
      try {
        invVerdict = verifyBackupInventoryFiles(opened.document, suppliedFiles, {
          expectedMetaAddress: sellerIdentity.metaAddress,
          expectedChainIds: sortedDeployments.map((d) => d.chainId),
          requireKeyBackup: true,
        });
      } catch {
        fail('BUNDLE_ARTIFACT_INVALID');
      }
      if (invVerdict.tampered.length > 0) fail('BUNDLE_DIGEST_MISMATCH');
      if (invVerdict.blockers.includes('meta-address-mismatch')) fail('BUNDLE_IDENTITY_MISMATCH');
      if (invVerdict.blockers.includes('chain-mismatch')) fail('BUNDLE_DEPLOYMENT_MISMATCH');
      for (const blocker of invVerdict.blockers) {
        inventoryMissing.push(`inventory-blocker:${blocker}`);
      }
      for (const entry of invVerdict.missing) {
        inventoryMissing.push(`inventory-entry:${entry.id}:${entry.kind}`);
      }
      for (const extra of invVerdict.extra) {
        inventoryMissing.push(`inventory-extra:${extra.filename}`);
      }
      inventoryStatus = 'authenticated';
    }
  }

  const missingSet = new Set<string>(inventoryMissing);
  if (keystore === undefined) missingSet.add('keystore');
  if (backupInventory === undefined) missingSet.add('backup-inventory');
  for (const dep of sortedDeployments) {
    if (!ledgerByChain.has(dep.chainId)) missingSet.add(`reconciliation-ledger:${String(dep.chainId)}`);
  }
  if (payerAttemptJournals === undefined || payerAttemptJournals.length === 0) {
    missingSet.add('payer-attempt-journal');
  }
  const missingArtifacts = Object.freeze([...missingSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

  const planOpts: ReconstructionPlanOptions = {
    ...(opts['verifiedCheckpoints'] === undefined
      ? {}
      : { verifiedCheckpoints: opts['verifiedCheckpoints'] as Readonly<Record<number, number>> }),
    ...(opts['forceFullRescan'] === undefined ? {} : { forceFullRescan: opts['forceFullRescan'] as boolean }),
  };
  const reconstructionPlans = computeReconstructionPlan(normalizedBundle, planOpts);

  const reconstructableFromChain = keystore !== undefined;
  let completeness: RecoveryBundleCompleteness;
  if (!reconstructableFromChain) {
    completeness = 'unrecoverable';
  } else if (missingArtifacts.length === 0 && inventoryStatus === 'authenticated') {
    completeness = 'complete';
  } else {
    completeness = 'partial-recoverable';
  }

  const actions = new Set<RecoveryRequiredAction>();
  if (!reconstructableFromChain) {
    actions.add('provide-encrypted-keystore');
  } else {
    actions.add('reconcile-chain-state');
    if (inventoryStatus === 'header-only') actions.add('authenticate-backup-inventory');
    if (reconstructionPlans.some((p) => p.requiresFullChainRescan)) actions.add('full-chain-rescan');
    if (payerAttemptJournals === undefined || payerAttemptJournals.length === 0) {
      actions.add('verify-pending-payer-attempts');
    }
  }
  const requiredActions = Object.freeze(
    ([...actions] as RecoveryRequiredAction[]).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  );

  const targetOrigin = typeof rawTargetOrigin === 'string' ? rawTargetOrigin : recordedOrigin;
  const originMigration: OriginMigrationVerdict = Object.freeze({
    recordedOrigin,
    targetOrigin,
    migrated: targetOrigin !== recordedOrigin,
    offlineTarget: isOfflineOrigin(targetOrigin),
  });

  return Object.freeze({
    bundle: normalizedBundle,
    bundleDigest: computeRecoveryBundleDigest(normalizedBundle),
    sellerIdentity,
    deployments: sortedDeployments,
    completeness,
    missingArtifacts,
    reconstructableFromChain,
    requiredActions,
    originMigration,
    inventoryStatus,
    reconstructionPlans,
  });
}
