import { fail } from './errors.js';
import { denseArray } from './input.js';

/**
 * `secret-material`: seed phrase or keys (never stored by this package). `local-record`: data the client keeps
 * (encrypted journal, scan hints). `chain-state`: rebuilt from chain reads. `external-service`: only an outside
 * service can supply it (eligibility status, indexer snapshots).
 */
export type RecoveryKind = 'secret-material' | 'local-record' | 'chain-state' | 'external-service';
const KINDS: readonly RecoveryKind[] = ['secret-material', 'local-record', 'chain-state', 'external-service'];
const NETWORK_KINDS: readonly RecoveryKind[] = ['chain-state', 'external-service'];

export interface RecoveryRequirement {
  /** `^[a-z0-9][a-z0-9-]{0,63}$`. */
  readonly id: string;
  readonly kind: RecoveryKind;
  readonly description: string;
  /** Mandatory items block spending until `verified`. */
  readonly mandatory: boolean;
  /** Restorable and checkable with no network access. Always false for chain and external-service state. */
  readonly offlineCapable: boolean;
}

/**
 * Caller's view of each requirement. `verified` means the user or client positively confirmed it (backup re-entry
 * test, journal export opened, chain source reachable at last check); `present-unverified` is not enough to spend.
 */
export type InventoryStatus = 'verified' | 'present-unverified' | 'missing';
const STATUSES: readonly InventoryStatus[] = ['verified', 'present-unverified', 'missing'];
export type RecoveryInventory = Readonly<Record<string, InventoryStatus>>;

export interface RecoveryCheck {
  readonly complete: boolean;
  readonly missing: readonly string[];
  readonly unverified: readonly string[];
  readonly offline: readonly string[];
  readonly needsNetwork: readonly string[];
}

/** @throws SettlementError INVALID_INPUT (shape, duplicates, empty list, network state claimed offline-capable). */
export function validateRequirements(reqs: readonly RecoveryRequirement[]): readonly RecoveryRequirement[] {
  const all = denseArray(reqs, 'recovery requirements');
  if (all.length === 0) return fail('INVALID_INPUT', 'recovery requirements must be a non-empty array');
  const ids = new Set<string>();
  return Object.freeze(all.map((r) => {
    const q = r as Partial<RecoveryRequirement> | null;
    if (typeof q !== 'object' || q === null || typeof q.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(q.id) || ids.has(q.id) ||
      !KINDS.includes(q.kind as RecoveryKind) || typeof q.description !== 'string' || q.description.trim() === '' ||
      typeof q.mandatory !== 'boolean' || typeof q.offlineCapable !== 'boolean') {
      return fail('INVALID_INPUT', 'malformed or duplicate recovery requirement');
    }
    if (q.offlineCapable && NETWORK_KINDS.includes(q.kind as RecoveryKind)) fail('INVALID_INPUT', `${q.id}: chain or service state cannot be offline-capable`);
    ids.add(q.id);
    return Object.freeze({ ...(q as RecoveryRequirement) });
  }));
}

/** @throws SettlementError INVALID_INPUT (malformed requirements, unknown inventory ids or statuses). */
export function checkRecoveryInventory(reqs: readonly RecoveryRequirement[], inventory: RecoveryInventory): RecoveryCheck {
  const list = validateRequirements(reqs);
  if (typeof inventory !== 'object' || inventory === null) return fail('INVALID_INPUT', 'inventory must be an object');
  for (const [id, status] of Object.entries(inventory)) {
    if (!list.some((r) => r.id === id) || !STATUSES.includes(status)) fail('INVALID_INPUT', 'inventory has an unknown id or status');
  }
  const status = (id: string): InventoryStatus => (Object.hasOwn(inventory, id) ? (inventory[id] as InventoryStatus) : 'missing');
  const mandatory = list.filter((r) => r.mandatory);
  const missing = mandatory.filter((r) => status(r.id) === 'missing').map((r) => r.id);
  const unverified = mandatory.filter((r) => status(r.id) === 'present-unverified').map((r) => r.id);
  return Object.freeze({
    complete: missing.length === 0 && unverified.length === 0,
    missing: Object.freeze(missing),
    unverified: Object.freeze(unverified),
    offline: Object.freeze(list.filter((r) => r.offlineCapable).map((r) => r.id)),
    needsNetwork: Object.freeze(list.filter((r) => !r.offlineCapable).map((r) => r.id)),
  });
}

/**
 * Spend gate: every mandatory requirement must be `verified`.
 * @throws SettlementError RECOVERY_SAFEGUARD_UNMET naming the requirement ids (never their contents).
 */
export function assertRecoverySafeguards(reqs: readonly RecoveryRequirement[], inventory: RecoveryInventory): RecoveryCheck {
  const c = checkRecoveryInventory(reqs, inventory);
  if (!c.complete) {
    const parts = [c.missing.length > 0 ? `missing ${c.missing.join(', ')}` : '', c.unverified.length > 0 ? `unverified ${c.unverified.join(', ')}` : ''];
    fail('RECOVERY_SAFEGUARD_UNMET', `recovery safeguards unmet: ${parts.filter((p) => p !== '').join('; ')}`);
  }
  return c;
}
