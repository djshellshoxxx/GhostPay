/**
 * P04 metadata policy and disclosure codes.
 *
 * Purpose: closed, pure policy table deciding which private fields survive signing, and the truthful exposure
 * labels for a protection mode. Receives no keys. Licence: UNLICENSED (GhostPay).
 */
import {
  DISCLOSURE_CODES,
  PRIVATE_FIELD_KEYS,
  type DisclosureCode,
  type MetadataPolicyId,
  type PrivateFieldKey,
  type ProtectionMode,
} from './types.js';

export interface MetadataPolicy {
  readonly id: MetadataPolicyId;
  readonly retains: readonly PrivateFieldKey[];
}

/** Closed policy table (frozen). */
export const METADATA_POLICIES: Readonly<Record<MetadataPolicyId, MetadataPolicy>> = Object.freeze({
  'p04.minimal.v1': Object.freeze({ id: 'p04.minimal.v1', retains: Object.freeze([]) }),
  'p04.private-notes.v1': Object.freeze({
    id: 'p04.private-notes.v1',
    retains: Object.freeze(['memo'] as const),
  }),
});

/**
 * Type guard for a policy id.
 *
 * @security Own-key check: prototype names such as `toString` or `__proto__` are not policies.
 */
export function isMetadataPolicyId(v: unknown): v is MetadataPolicyId {
  return typeof v === 'string' && Object.hasOwn(METADATA_POLICIES, v);
}

export interface PolicyApplication {
  readonly retained: Readonly<Partial<Record<PrivateFieldKey, string>>>;
  readonly removed: readonly PrivateFieldKey[];
}

/** Applies a policy: retained fields are copied, present-but-not-retained fields are listed as removed. */
export function applyMetadataPolicy(
  id: MetadataPolicyId,
  fields: Readonly<Partial<Record<PrivateFieldKey, string>>>,
): PolicyApplication {
  const policy = METADATA_POLICIES[id];
  const retained: Partial<Record<PrivateFieldKey, string>> = {};
  const removed: PrivateFieldKey[] = [];
  for (const key of PRIVATE_FIELD_KEYS) {
    const value = Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (value === undefined) continue;
    if (policy.retains.includes(key)) retained[key] = value;
    else removed.push(key);
  }
  return Object.freeze({ retained: Object.freeze(retained), removed: Object.freeze(removed) });
}

/** Disclosure codes for a protection mode and removed fields, in DISCLOSURE_CODES order (frozen). */
export function disclosureCodesFor(
  protection: ProtectionMode,
  removed: readonly PrivateFieldKey[],
): readonly DisclosureCode[] {
  const set = new Set<DisclosureCode>([
    'signer-is-key-not-identity',
    'offline-structural-only',
    'wallet-and-rpc-see-payment',
    'settlement-public-on-chain',
    'browser-memory-not-zeroized',
  ]);
  if (protection === 'none' || protection === 'bearer-key') {
    set.add('link-holder:payment-terms');
    set.add('link-holder:all-fields');
  }
  if (protection === 'bearer-key') set.add('link-carries-key');
  if (protection === 'bearer-key' || protection === 'separate-secret') set.add('link-holder:content-size');
  if (protection === 'separate-secret') {
    set.add('link-holder:chain-and-signer');
    set.add('secret-holder:all-fields');
    set.add('link-holder:offline-passphrase-guessing');
  }
  if (removed.includes('memo')) set.add('minimized:memo');
  return Object.freeze(DISCLOSURE_CODES.filter((c) => set.has(c)));
}
