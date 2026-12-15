import { MemoryVaultStorage, Vault } from './vault.js';
import { fail } from './errors.js';

/**
 * Host-owned destination for one complete encrypted v1 bundle.
 *
 * `compareAndSwap` MUST atomically test absence and durably publish the whole
 * string. `true` means committed; `false` means nothing was written. A rejected
 * promise may have committed. `read` MUST be a fresh, consistent read.
 * Never implement this port as a read followed by separate keywise writes.
 * No browser, file, database or network adapter is selected by this package.
 */
export interface AtomicVaultRestoreTarget {
  read(): Promise<string | undefined>;
  compareAndSwap(expected: undefined, bundle: string): Promise<boolean>;
}

/** Read-only, short-lived access for a trusted application recovery validator. */
export type VaultRestoreView = Readonly<Pick<Vault,
  'getNote' | 'listNotes' | 'getSignerRef' | 'getCache' | 'assertDepositAllowed'
>>;

/**
 * Must reject unless the application's expected records and recovery state are
 * acceptable. Opening v1 authenticates header/scopes only. In particular,
 * listNotes cannot prove completeness, and caches have no enumerable index.
 * Complete with undefined on acceptance; throw/reject on refusal. Predicate
 * booleans and other return values are rejected, including in JavaScript callers.
 */
export type VaultRestoreValidator = (view: VaultRestoreView) => void | Promise<void>;

/** Admission limits are checked before any KDF work or destination access. */
export interface VaultRestoreLimits {
  readonly maxBundleChars: number;
  readonly maxRecords: number;
  readonly maxScryptN: number;
  readonly maxScryptR: number;
  readonly maxScryptP: number;
}

/** Defaults admit the normal vault KDF. Hosts may deliberately choose tighter limits. */
export const DEFAULT_VAULT_RESTORE_LIMITS: VaultRestoreLimits = Object.freeze({
  maxBundleChars: 8 * 1024 * 1024,
  maxRecords: 4096,
  maxScryptN: 1 << 17,
  maxScryptR: 8,
  maxScryptP: 1,
});

export type VaultRestoreErrorCode =
  | 'RESTORE_VALIDATOR_REQUIRED'
  | 'RESTORE_INVALID_LIMITS'
  | 'RESTORE_RESOURCE_LIMIT'
  | 'RESTORE_VALIDATION_FAILED'
  | 'RESTORE_TARGET_NOT_EMPTY'
  | 'RESTORE_TARGET_UNAVAILABLE'
  | 'RESTORE_PUBLICATION_UNKNOWN';

const MESSAGES: Readonly<Record<VaultRestoreErrorCode, string>> = Object.freeze({
  RESTORE_VALIDATOR_REQUIRED: 'a trusted recovery validator is required',
  RESTORE_INVALID_LIMITS: 'restore resource limits are invalid',
  RESTORE_RESOURCE_LIMIT: 'encrypted backup exceeds the permitted restore budget',
  RESTORE_VALIDATION_FAILED: 'recovery validation did not complete',
  RESTORE_TARGET_NOT_EMPTY: 'restore destination is not empty',
  RESTORE_TARGET_UNAVAILABLE: 'restore destination could not be read',
  RESTORE_PUBLICATION_UNKNOWN: 'restore publication is uncertain; reconcile destination before retrying',
});

/** Stable restore errors never include callback/provider exception text. */
export class VaultRestoreError extends Error {
  public readonly code: VaultRestoreErrorCode;
  public constructor(code: VaultRestoreErrorCode) {
    super(MESSAGES[code]);
    this.name = 'VaultRestoreError';
    this.code = code;
  }
}

/** Publication evidence only: never permission to sign, spend or retry a payment. */
export interface VaultRestoreReceipt {
  readonly version: 1;
  readonly status: 'published';
  readonly canSpend: false;
  readonly requiresReconciliation: true;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkBudget(bundle: string, limits: VaultRestoreLimits): void {
  const names = ['maxBundleChars', 'maxRecords', 'maxScryptN', 'maxScryptR', 'maxScryptP'] as const;
  let bounds: number[];
  try {
    if (!record(limits) || Reflect.ownKeys(limits).length !== names.length) throw new Error();
    bounds = names.map(name => {
      const descriptor = Object.getOwnPropertyDescriptor(limits, name);
      if (descriptor === undefined || !('value' in descriptor)) throw new Error();
      const value: unknown = descriptor.value;
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error();
      return value;
    });
  } catch {
    throw new VaultRestoreError('RESTORE_INVALID_LIMITS');
  }
  const [maxBundleChars, maxRecords, maxScryptN, maxScryptR, maxScryptP] = bounds as [number, number, number, number, number];
  if (
    maxScryptN > (1 << 20) || maxScryptR > 16 || maxScryptP > 4
  ) {
    throw new VaultRestoreError('RESTORE_INVALID_LIMITS');
  }
  if (typeof bundle !== 'string') fail('VAULT_CORRUPT', 'bundle is not valid JSON');
  if (bundle.length > maxBundleChars) throw new VaultRestoreError('RESTORE_RESOURCE_LIMIT');
  let parsed: unknown;
  let header: unknown;
  try {
    parsed = JSON.parse(bundle) as unknown;
    if (!record(parsed) || !record(parsed['entries']) || typeof parsed['entries']['hdr'] !== 'string') {
      return fail('VAULT_CORRUPT', 'bundle is malformed');
    }
    if (Object.keys(parsed['entries']).length > maxRecords) throw new VaultRestoreError('RESTORE_RESOURCE_LIMIT');
    header = JSON.parse(parsed['entries']['hdr']) as unknown;
  } catch (error) {
    if (error instanceof VaultRestoreError) throw error;
    return fail('VAULT_CORRUPT', 'bundle is malformed');
  }
  if (!record(header)) fail('VAULT_CORRUPT', 'vault header is malformed');
  const { N, r, p } = header;
  if (typeof N === 'number' && N > maxScryptN
    || typeof r === 'number' && r > maxScryptR
    || typeof p === 'number' && p > maxScryptP) {
    throw new VaultRestoreError('RESTORE_RESOURCE_LIMIT');
  }
  // The existing strict v1 parser still rejects duplicates, bad types, noncanonical
  // values and invalid KDF parameters before deriving a key. This preflight only
  // bounds work; JSON.parse is never used to authorize publication.
}

/**
 * Restores into private memory, validates through a read-only view, locks the
 * staging key, then atomically publishes the original encrypted bytes to an
 * empty destination. Does not mutate the original bundle or existing targets.
 *
 * The caller must supply a trusted validator and a qualified atomic target.
 * v1 has no authenticated whole-bundle manifest or freshness proof. Preserve
 * unknown ciphertext, validate known identifiers independently, and reconcile
 * chain/journal state before payment use. No automatic retry or fallback.
 *
 * @throws ExternalPoolError on malformed bundles or a bad passphrase.
 * @throws VaultRestoreError on validation or destination failure. An uncertain
 *   publication MUST be reconciled; the function never deletes the destination.
 */
export async function restoreVaultSnapshot(
  target: AtomicVaultRestoreTarget,
  bundle: string,
  passphrase: string,
  validate: VaultRestoreValidator,
  limits: VaultRestoreLimits = DEFAULT_VAULT_RESTORE_LIMITS,
): Promise<VaultRestoreReceipt> {
  if (typeof validate !== 'function') throw new VaultRestoreError('RESTORE_VALIDATOR_REQUIRED');
  checkBudget(bundle, limits);
  const vault = await Vault.importBundle(new MemoryVaultStorage(), bundle, passphrase);
  const view: VaultRestoreView = Object.freeze({
    getNote: (id: string) => vault.getNote(id),
    listNotes: () => vault.listNotes(),
    getSignerRef: (address: Parameters<Vault['getSignerRef']>[0]) => vault.getSignerRef(address),
    getCache: (id: string) => vault.getCache(id),
    assertDepositAllowed: (scope: string) => vault.assertDepositAllowed(scope),
  });
  try {
    const verdict: unknown = await validate(view);
    if (verdict !== undefined) throw new VaultRestoreError('RESTORE_VALIDATION_FAILED');
  } catch {
    throw new VaultRestoreError('RESTORE_VALIDATION_FAILED');
  } finally {
    vault.lock();
  }

  let current: unknown;
  try { current = await target.read(); }
  catch { throw new VaultRestoreError('RESTORE_TARGET_UNAVAILABLE'); }
  if (current !== undefined) {
    if (typeof current === 'string') throw new VaultRestoreError('RESTORE_TARGET_NOT_EMPTY');
    throw new VaultRestoreError('RESTORE_TARGET_UNAVAILABLE');
  }

  let published: unknown;
  try { published = await target.compareAndSwap(undefined, bundle); }
  catch { throw new VaultRestoreError('RESTORE_PUBLICATION_UNKNOWN'); }
  if (published === false) throw new VaultRestoreError('RESTORE_TARGET_NOT_EMPTY');
  if (published !== true) throw new VaultRestoreError('RESTORE_PUBLICATION_UNKNOWN');
  try { current = await target.read(); }
  catch { throw new VaultRestoreError('RESTORE_PUBLICATION_UNKNOWN'); }
  if (current !== bundle) throw new VaultRestoreError('RESTORE_PUBLICATION_UNKNOWN');
  return Object.freeze({ version: 1, status: 'published', canSpend: false, requiresReconciliation: true });
}
