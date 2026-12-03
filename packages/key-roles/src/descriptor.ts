/**
 * P06 public key descriptors (docs/future/modules/P06-key-role-separation, spec section 5).
 *
 * A descriptor is PUBLIC data: it names a key's role, scope, epoch and algorithm-tagged public identifier. It
 * never carries or derives secret material. `publicFingerprint` is `secp256k1:` plus the 66 lowercase hex digits
 * of the 33-byte compressed public key itself; no hash or new derivation is invented here (ADR-0004: existing
 * crypto only, no new dependencies).
 *
 * Every function returns a {@link ModuleResult}. Refusals are fixed codes and never contain input or key text.
 *
 * Original GhostPay work (P06 future module, 2026-12-03). UNLICENSED.
 */
import { parseCompressedPoint } from '@ghostpay/core-crypto';
import { canonicalize, parseStrictJson } from '@ghostpay/invoice-schema';
import { isScopeId, snapshotRecord } from './grant.js';
import { isKeyRole, isSecretRole, LIMITS, type SecretRole } from './roles.js';
import { ok, refuse, type ModuleResult } from './result.js';

export interface KeyDescriptorV1 {
  readonly version: 1;
  readonly keyId: string;
  readonly role: SecretRole;
  readonly profileScope: string;
  readonly personaScope?: string;
  /** `secp256k1:` + 66 lowercase hex digits of the compressed public key. */
  readonly publicFingerprint: string;
  /** Canonical unsigned decimal string, no leading zeros, at most 2^64-1. */
  readonly epoch: string;
}

const BASE_KEYS: readonly string[] = ['epoch', 'keyId', 'profileScope', 'publicFingerprint', 'role', 'version'];
const PERSONA_KEYS: readonly string[] = [...BASE_KEYS, 'personaScope'];
const FINGERPRINT_PREFIX = 'secp256k1:';
const FINGERPRINT_RE = /^secp256k1:([0-9a-f]{66})$/;
const HEX_KEY_RE = /^(?:0x)?([0-9a-f]{66})$/;
const EPOCH_RE = /^(?:0|[1-9][0-9]{0,19})$/;
const MAX_EPOCH = 2n ** 64n - 1n;

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/** Returns lowercase hex of a valid on-curve compressed point, or undefined. */
function pointHex(bytes: Uint8Array): string | undefined {
  try {
    return bytesToHex(parseCompressedPoint(bytes));
  } catch {
    return undefined;
  }
}

function epochString(epoch: unknown): string | undefined | null {
  if (typeof epoch === 'bigint') return epoch >= 0n && epoch <= MAX_EPOCH ? epoch.toString() : undefined;
  if (typeof epoch === 'number') return Number.isSafeInteger(epoch) && epoch >= 0 ? String(epoch) : undefined;
  return null; // wrong type
}

function freezeDescriptor(
  role: SecretRole,
  keyId: string,
  profileScope: string,
  personaScope: string | undefined,
  hex: string,
  epoch: string,
): KeyDescriptorV1 {
  const base = { version: 1 as const, keyId, role, profileScope, publicFingerprint: FINGERPRINT_PREFIX + hex, epoch };
  return Object.freeze(personaScope === undefined ? base : { ...base, personaScope });
}

/** Builds a descriptor for a public key. Reads the input once; copies the key. */
export function describeKey(input: {
  role: unknown;
  publicKey: Uint8Array;
  keyId: string;
  profileScope: string;
  personaScope?: string;
  epoch: bigint | number;
}): ModuleResult<KeyDescriptorV1> {
  let role: unknown, publicKey: unknown, keyId: unknown, profileScope: unknown, personaScope: unknown, epoch: unknown;
  try {
    ({ role, publicKey, keyId, profileScope, personaScope, epoch } = input);
  } catch {
    return refuse('INVALID_INPUT');
  }
  if (!isKeyRole(role)) return refuse('ROLE_UNKNOWN');
  if (!isSecretRole(role)) return refuse('ROLE_UNAVAILABLE');
  if (!isScopeId(keyId) || !isScopeId(profileScope)) return refuse('INVALID_DESCRIPTOR');
  if (personaScope !== undefined && !isScopeId(personaScope)) return refuse('INVALID_DESCRIPTOR');
  const e = epochString(epoch);
  if (e === null) return refuse('INVALID_INPUT');
  if (e === undefined) return refuse('INVALID_DESCRIPTOR');
  const hex = publicKey instanceof Uint8Array ? pointHex(publicKey) : undefined;
  if (hex === undefined) return refuse('INVALID_DESCRIPTOR');
  return ok(freezeDescriptor(role, keyId, profileScope, personaScope, hex, e));
}

/** Validates an untrusted descriptor object and returns a frozen copy. */
export function validateDescriptor(value: unknown): ModuleResult<KeyDescriptorV1> {
  const rec = snapshotRecord(value, BASE_KEYS) ?? snapshotRecord(value, PERSONA_KEYS);
  if (rec === undefined) return refuse('INVALID_DESCRIPTOR');
  if (rec.version !== 1) return refuse(Number.isInteger(rec.version) ? 'UNSUPPORTED_VERSION' : 'INVALID_DESCRIPTOR');
  const role = rec.role;
  if (!isKeyRole(role)) return refuse('ROLE_UNKNOWN');
  if (!isSecretRole(role)) return refuse('ROLE_UNAVAILABLE');
  const { keyId, profileScope, personaScope } = rec;
  if (!isScopeId(keyId) || !isScopeId(profileScope)) return refuse('INVALID_DESCRIPTOR');
  if ('personaScope' in rec && !isScopeId(personaScope)) return refuse('INVALID_DESCRIPTOR');
  const fp = typeof rec.publicFingerprint === 'string' ? FINGERPRINT_RE.exec(rec.publicFingerprint) : null;
  const hex = fp === null ? undefined : pointHex(hexToBytes(fp[1] as string));
  if (hex === undefined) return refuse('INVALID_DESCRIPTOR');
  const epoch = rec.epoch;
  if (typeof epoch !== 'string' || !EPOCH_RE.test(epoch) || BigInt(epoch) > MAX_EPOCH) {
    return refuse('INVALID_DESCRIPTOR');
  }
  return ok(freezeDescriptor(role, keyId, profileScope, personaScope as string | undefined, hex, epoch));
}

/** Canonical JSON text (sorted keys, no whitespace). Validates first; never throws. */
export function serializeDescriptor(d: KeyDescriptorV1): ModuleResult<string> {
  const v = validateDescriptor(d);
  if (!v.ok) return refuse(v.code);
  return ok(canonicalize(v.value));
}

/** Parses untrusted descriptor JSON. The size check runs before any parsing. */
export function parseDescriptor(text: unknown): ModuleResult<KeyDescriptorV1> {
  if (typeof text !== 'string') return refuse('INVALID_INPUT');
  // UTF-8 never uses fewer bytes than UTF-16 code units, so this cheap bound avoids encoding huge strings.
  if (text.length > LIMITS.maxDescriptorBytes) return refuse('OVERSIZED');
  if (new TextEncoder().encode(text).length > LIMITS.maxDescriptorBytes) return refuse('OVERSIZED');
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text);
  } catch {
    return refuse('INVALID_DESCRIPTOR');
  }
  return validateDescriptor(parsed);
}

/** Identity check: the descriptor's fingerprint must equal the given public key. Modifies nothing. */
export function verifyDescriptorKey(d: KeyDescriptorV1, publicKey: Uint8Array): ModuleResult<true> {
  const v = validateDescriptor(d);
  if (!v.ok) return refuse(v.code);
  const hex = publicKey instanceof Uint8Array ? pointHex(publicKey) : undefined;
  if (hex === undefined) return refuse('INVALID_INPUT');
  return v.value.publicFingerprint === FINGERPRINT_PREFIX + hex ? ok(true as const) : refuse('KEY_MISMATCH');
}

/** Copies a genuine dense array once (no accessors, holes, extra properties or subclass prototype). */
function snapshotArray(value: unknown, max: number): { items: unknown[] } | 'oversized' | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    const length = (Object.getOwnPropertyDescriptor(value, 'length') as PropertyDescriptor).value as number;
    if (length > max) return 'oversized';
    const items: unknown[] = [];
    for (let i = 0; i < length; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, String(i));
      if (desc === undefined || !('value' in desc)) return undefined;
      items.push(desc.value);
    }
    if (Reflect.ownKeys(value).length !== length + 1) return undefined;
    return { items };
  } catch {
    return undefined;
  }
}

/** Validates a profile's descriptor set: one profile, unique key ids, and no public key shared across roles. */
export function validateDescriptorSet(values: unknown): ModuleResult<readonly KeyDescriptorV1[]> {
  const snap = snapshotArray(values, LIMITS.maxProfileDescriptors);
  if (snap === undefined) return refuse('INVALID_INPUT');
  if (snap === 'oversized') return refuse('OVERSIZED');
  const out: KeyDescriptorV1[] = [];
  for (const item of snap.items) {
    const r = validateDescriptor(item);
    if (!r.ok) return refuse(r.code);
    out.push(r.value);
  }
  const first = out[0];
  if (first !== undefined && out.some((d) => d.profileScope !== first.profileScope)) return refuse('PROFILE_MISMATCH');
  if (new Set(out.map((d) => d.keyId)).size !== out.length) return refuse('INVALID_DESCRIPTOR');
  // Keyed by x-coordinate: the same key, or a key and its negation (n - d reveals d), under two roles is reuse.
  // Persona scopes are independent (spec section 7): one key under two personas (or with and without one) links them.
  const roleOf = new Map<string, SecretRole>();
  const personaOf = new Map<string, string>();
  for (const d of out) {
    const x = d.publicFingerprint.slice(FINGERPRINT_PREFIX.length + 2);
    const seen = roleOf.get(x);
    if (seen !== undefined && seen !== d.role) return refuse('ROLE_KEY_REUSE');
    roleOf.set(x, d.role);
    const persona = d.personaScope ?? '';
    const seenPersona = personaOf.get(x);
    if (seenPersona !== undefined && seenPersona !== persona) return refuse('PERSONA_KEY_REUSE');
    personaOf.set(x, persona);
  }
  return ok(Object.freeze(out));
}

function readOwnString(obj: object, key: string): string | undefined {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return desc !== undefined && 'value' in desc && typeof desc.value === 'string' ? desc.value : undefined;
}

/**
 * Read-only adapter for apps/web `SessionPublic` (spending/viewing keys are bare lowercase hex, signer likewise;
 * an optional `0x` prefix is tolerated). Derives nothing and changes no address.
 */
export function describeSessionPublic(
  summary: { spendingPublicKey: string; viewingPublicKey: string; signerPublicKey: string },
  opts: { profileScope: string; epoch: bigint | number },
): ModuleResult<readonly KeyDescriptorV1[]> {
  let raw: (string | undefined)[];
  let profileScope: unknown;
  let epoch: unknown;
  try {
    if (typeof summary !== 'object' || summary === null || Array.isArray(summary)) return refuse('INVALID_INPUT');
    if (typeof opts !== 'object' || opts === null) return refuse('INVALID_INPUT');
    raw = [
      readOwnString(summary, 'spendingPublicKey'),
      readOwnString(summary, 'viewingPublicKey'),
      readOwnString(summary, 'signerPublicKey'),
    ];
    ({ profileScope, epoch } = opts);
  } catch {
    return refuse('INVALID_INPUT');
  }
  const hexes: string[] = [];
  for (const s of raw) {
    const m = s === undefined ? null : HEX_KEY_RE.exec(s);
    const hex = m === null ? undefined : pointHex(hexToBytes(m[1] as string));
    if (hex === undefined) return refuse('INVALID_INPUT');
    hexes.push(hex);
  }
  // x-coordinate comparison: equal keys or a key and its negation across roles.
  if (new Set(hexes.map((h) => h.slice(2))).size !== hexes.length) return refuse('ROLE_KEY_REUSE');
  const e = epochString(epoch);
  if (e === null) return refuse('INVALID_INPUT');
  if (e === undefined || !isScopeId(profileScope)) return refuse('INVALID_DESCRIPTOR');
  const specs: readonly [SecretRole, string][] = [
    ['spend', 'spend'],
    ['view', 'view'],
    ['invoice-sign', 'invoice-sign'],
  ];
  const out: KeyDescriptorV1[] = [];
  for (const [i, [role, prefix]] of specs.entries()) {
    // Role-only ids: the descriptor's own epoch field carries the epoch; repeating it here added nothing.
    const keyId = prefix;
    out.push(freezeDescriptor(role, keyId, profileScope, undefined, hexes[i] as string, e));
  }
  return ok(Object.freeze(out));
}
