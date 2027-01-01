import { fail } from './errors.js';
import { MemoryVaultStorage, Vault } from './vault.js';

/**
 * Atomic single-slot publication target for encrypted vault snapshots.
 *
 * @remarks Dormant, protocol-independent recovery boundary (GP-CS-001). Implementations must provide
 *   linearizable empty-slot compare-and-swap without mutating existing stored ciphertext.
 */
export interface AtomicVaultRestoreTarget {
  read(): Promise<string | undefined>;
  compareAndSwap(expected: undefined, bundle: string): Promise<boolean>;
}

/** Read-only, short-lived access for a trusted application recovery predicate. */
export type VaultRestoreView = Readonly<
  Pick<Vault, 'getNote' | 'listNotes' | 'getSignerRef' | 'getCache' | 'assertDepositAllowed'>
>;

/**
 * Strict read-only validator predicate.
 *
 * Must return strictly `true` only when expected records and recovery state are acceptable; returning `false`,
 * returning any non-boolean value (`undefined`, `null`, numbers, strings, objects), or throwing/rejecting all
 * refuse publication fail-closed.
 */
export type VaultRestoreValidator = (view: VaultRestoreView) => boolean | Promise<boolean>;

/** Admission limits checked before any KDF work or destination access. */
export interface VaultRestoreLimits {
  readonly maxBundleChars: number;
  readonly maxRecords: number;
  readonly maxScryptN: number;
  readonly maxScryptR: number;
  readonly maxScryptP: number;
}

/** Defaults admit the standard vault KDF. Callers may supply tighter explicit limits. */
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
  RESTORE_VALIDATOR_REQUIRED: 'a trusted recovery validator predicate is required',
  RESTORE_INVALID_LIMITS: 'restore resource limits are invalid',
  RESTORE_RESOURCE_LIMIT: 'encrypted backup exceeds the permitted restore budget',
  RESTORE_VALIDATION_FAILED: 'recovery validation did not complete',
  RESTORE_TARGET_NOT_EMPTY: 'restore destination is not empty',
  RESTORE_TARGET_UNAVAILABLE: 'restore destination could not be read',
  RESTORE_PUBLICATION_UNKNOWN: 'restore publication is uncertain; reconcile destination before retrying',
});

/** Stable restore errors never echo callback, bundle, passphrase, or storage exception text. */
export class VaultRestoreError extends Error {
  public readonly code: VaultRestoreErrorCode;

  public constructor(code: VaultRestoreErrorCode) {
    super(MESSAGES[code]);
    this.name = 'VaultRestoreError';
    this.code = code;
  }
}

/** Publication evidence only: never permission to sign, spend, or retry a payment. */
export interface VaultRestoreReceipt {
  readonly version: 1;
  readonly status: 'published';
  readonly canSpend: false;
  readonly requiresReconciliation: true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkBudget(bundle: string, limits: VaultRestoreLimits): void {
  const names = ['maxBundleChars', 'maxRecords', 'maxScryptN', 'maxScryptR', 'maxScryptP'] as const;
  let bounds: number[];
  try {
    if (!isPlainRecord(limits) || Reflect.ownKeys(limits).length !== names.length) {
      throw new Error('invalid');
    }
    bounds = names.map((name) => {
      const descriptor = Object.getOwnPropertyDescriptor(limits, name);
      if (descriptor === undefined || !('value' in descriptor)) throw new Error('accessor');
      const value: unknown = descriptor.value;
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error('range');
      return value;
    });
  } catch {
    throw new VaultRestoreError('RESTORE_INVALID_LIMITS');
  }
  const [maxBundleChars, maxRecords, maxScryptN, maxScryptR, maxScryptP] = bounds as [
    number,
    number,
    number,
    number,
    number,
  ];
  if (maxScryptN > 1 << 20 || maxScryptR > 16 || maxScryptP > 4) {
    throw new VaultRestoreError('RESTORE_INVALID_LIMITS');
  }
  if (typeof bundle !== 'string') fail('VAULT_CORRUPT', 'bundle is not valid JSON');
  if (bundle.length > maxBundleChars) throw new VaultRestoreError('RESTORE_RESOURCE_LIMIT');
  let parsed: unknown;
  let header: unknown;
  try {
    parsed = JSON.parse(bundle) as unknown;
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed['entries']) || typeof parsed['entries']['hdr'] !== 'string') {
      return fail('VAULT_CORRUPT', 'bundle is malformed');
    }
    if (Object.keys(parsed['entries']).length > maxRecords) throw new VaultRestoreError('RESTORE_RESOURCE_LIMIT');
    header = JSON.parse(parsed['entries']['hdr']) as unknown;
  } catch (error) {
    if (error instanceof VaultRestoreError) throw error;
    return fail('VAULT_CORRUPT', 'bundle is malformed');
  }
  if (!isPlainRecord(header)) fail('VAULT_CORRUPT', 'vault header is malformed');
  const { N, r, p } = header;
  if (
    (typeof N === 'number' && N > maxScryptN) ||
    (typeof r === 'number' && r > maxScryptR) ||
    (typeof p === 'number' && p > maxScryptP)
  ) {
    throw new VaultRestoreError('RESTORE_RESOURCE_LIMIT');
  }
}

/**
 * Restores a backup into private in-memory staging, evaluates a strict read-only validator predicate,
 * locks the staging key unconditionally, then atomically publishes the exact original ciphertext to an
 * empty destination via compare-and-swap.
 *
 * @remarks Dormant, protocol-independent recovery boundary; makes no confidential settlement claim.
 *   Does not mutate the original bundle or overwrite occupied destinations. Always returns
 *   `canSpend: false` and `requiresReconciliation: true` so callers reconcile chain/journal state.
 * @throws ExternalPoolError on malformed bundles or a bad passphrase.
 * @throws VaultRestoreError on limit, validation, or target publication failure. On
 *   `RESTORE_PUBLICATION_UNKNOWN`, the destination is never deleted or overwritten.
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
    if (typeof verdict !== 'boolean' || verdict !== true) {
      throw new VaultRestoreError('RESTORE_VALIDATION_FAILED');
    }
  } catch {
    throw new VaultRestoreError('RESTORE_VALIDATION_FAILED');
  } finally {
    vault.lock();
  }

  let current: unknown;
  try {
    current = await target.read();
  } catch {
    throw new VaultRestoreError('RESTORE_TARGET_UNAVAILABLE');
  }
  if (current !== undefined) {
    if (typeof current === 'string') throw new VaultRestoreError('RESTORE_TARGET_NOT_EMPTY');
    throw new VaultRestoreError('RESTORE_TARGET_UNAVAILABLE');
  }

  let published: unknown;
  try {
    published = await target.compareAndSwap(undefined, bundle);
  } catch {
    throw new VaultRestoreError('RESTORE_PUBLICATION_UNKNOWN');
  }
  if (published === false) throw new VaultRestoreError('RESTORE_TARGET_NOT_EMPTY');
  if (published !== true) throw new VaultRestoreError('RESTORE_PUBLICATION_UNKNOWN');

  try {
    current = await target.read();
  } catch {
    throw new VaultRestoreError('RESTORE_PUBLICATION_UNKNOWN');
  }
  if (current !== bundle) throw new VaultRestoreError('RESTORE_PUBLICATION_UNKNOWN');

  return Object.freeze({
    version: 1,
    status: 'published',
    canSpend: false,
    requiresReconciliation: true,
  });
}
