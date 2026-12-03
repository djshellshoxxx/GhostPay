/**
 * P06 key roles and their closed purpose allowlists.
 *
 * Purpose labels are local operation identifiers used for authorization. They are NOT cryptographic domain
 * separators: the existing signing domains (`invoice-schema` SIGNING_DOMAIN, RECEIPT_DOMAIN) and the ERC-5564
 * scheme-1 derivation (ADR-0001) are reused unchanged. Choosing new cryptographic domain labels is an open P06
 * owner decision (spec section 11) and is deliberately not made here.
 *
 * Original GhostPay work (P06 future module, 2026-12-03). UNLICENSED.
 */

/** Every role named by the P06 specification (section 3). */
export const KEY_ROLES = Object.freeze([
  'spend',
  'view',
  'invoice-sign',
  'identity-sign',
  'device-auth',
  'service-authorize',
] as const);

export type KeyRole = (typeof KEY_ROLES)[number];

/**
 * Roles that hold an existing seller secret today (apps/web `session.ts`: spending, viewing and invoice-signing
 * scalars). The other three roles are reserved: they have no reviewed key, protocol or domain yet, so every
 * grant for them is refused.
 */
export const SECRET_ROLES = Object.freeze(['spend', 'view', 'invoice-sign'] as const);
export type SecretRole = (typeof SECRET_ROLES)[number];

/** Reserved roles: no grant can be issued until a separately reviewed specification defines them. */
export type ReservedRole = Exclude<KeyRole, SecretRole>;

/**
 * Closed purpose allowlist per role. A purpose belongs to exactly one role, so a purpose label alone identifies
 * the authority it needs and cannot be replayed against another role.
 */
export const ROLE_PURPOSES = Object.freeze({
  view: Object.freeze(['scan.check-announcement'] as const),
  spend: Object.freeze(['sweep.verify-control'] as const),
  'invoice-sign': Object.freeze(['invoice.sign', 'receipt.sign'] as const),
  'identity-sign': Object.freeze([] as const),
  'device-auth': Object.freeze([] as const),
  'service-authorize': Object.freeze([] as const),
} satisfies Readonly<Record<KeyRole, readonly string[]>>);

export type KeyPurpose = (typeof ROLE_PURPOSES)[KeyRole][number];
export type PurposeOf<R extends KeyRole> = (typeof ROLE_PURPOSES)[R][number];

/** Compile-time inverse of the purpose allowlist: the one secret role that owns purpose `P`. */
export type RoleOfPurpose<P extends KeyPurpose> = { [R in SecretRole]: P extends PurposeOf<R> ? R : never }[SecretRole];

/**
 * Which secrets each role's operations borrow. ERC-5564 scheme 1 (ADR-0001) derives a one-time spending key from
 * the spending AND viewing secrets, so spend operations necessarily borrow both. View and invoice-sign operations
 * borrow exactly one secret; neither can reach the spending secret.
 */
export const ROLE_SECRET_NEEDS = Object.freeze({
  view: Object.freeze(['view'] as const),
  spend: Object.freeze(['spend', 'view'] as const),
  'invoice-sign': Object.freeze(['invoice-sign'] as const),
} satisfies Readonly<Record<SecretRole, readonly SecretRole[]>>);

/**
 * Public keys a handle is bound to at acquire. Matching an announcement needs the spending PUBLIC key as well as the
 * viewing secret, so a view handle is bound to both public keys: a key swap that a faulty port does not report as an
 * epoch change still invalidates the handle instead of silently matching against another identity.
 */
export const ROLE_PUBLIC_BINDING = Object.freeze({
  view: Object.freeze(['view', 'spend'] as const),
  spend: Object.freeze(['spend', 'view'] as const),
  // Invoice signing is bound to the owner's meta-address (spend + view public keys), as apps/web invoiceCreate does.
  'invoice-sign': Object.freeze(['invoice-sign', 'spend', 'view'] as const),
} satisfies Readonly<Record<SecretRole, readonly SecretRole[]>>);

/** Roles whose handles are single-use and capped at {@link SPEND_HANDLE_MAX_TTL_MS} (spec section 6). */
export const SINGLE_USE_ROLES: readonly KeyRole[] = Object.freeze(['spend'] as const);

/** Spec section 6 resource limits. */
export const LIMITS = Object.freeze({
  maxLiveHandles: 128,
  maxProfileDescriptors: 16,
  maxPurposesPerGrant: 32,
  maxDescriptorBytes: 8 * 1024,
  maxGrantBytes: 8 * 1024,
  spendHandleMaxTtlMs: 60_000,
  /** Upper bound for any non-spend grant lifetime; renewable view operations re-acquire rather than extend. */
  maxHandleTtlMs: 15 * 60_000,
});

export const SPEND_HANDLE_MAX_TTL_MS = LIMITS.spendHandleMaxTtlMs;

const ROLE_SET: ReadonlySet<string> = new Set<string>(KEY_ROLES);
const SECRET_ROLE_SET: ReadonlySet<string> = new Set<string>(SECRET_ROLES);

/** Runtime role check for untrusted input. Accepts only exact, case-sensitive role names. */
export function isKeyRole(value: unknown): value is KeyRole {
  return typeof value === 'string' && ROLE_SET.has(value);
}

/** True only for the three roles backed by an existing seller secret. */
export function isSecretRole(value: unknown): value is SecretRole {
  return typeof value === 'string' && SECRET_ROLE_SET.has(value);
}

/** True when `purpose` is on `role`'s allowlist. Unknown roles and purposes are refused. */
export function isPurposeAllowed(role: unknown, purpose: unknown): boolean {
  if (!isKeyRole(role) || typeof purpose !== 'string') return false;
  return (ROLE_PURPOSES[role] as readonly string[]).includes(purpose);
}

/** The single role that may use `purpose`, or `undefined` for an unknown purpose. */
export function roleForPurpose(purpose: unknown): KeyRole | undefined {
  if (typeof purpose !== 'string') return undefined;
  return KEY_ROLES.find((role) => (ROLE_PURPOSES[role] as readonly string[]).includes(purpose));
}
