/**
 * Reference {@link KeyMaterialPort}: each role's scalar lives in its own SecretBox; `lend` opens only the requested
 * boxes into short-lived SecretScalar temporaries and zeroizes them afterwards.
 */
import { parseCompressedPoint, secretScalarFromBytes, zeroize, type SecretScalar } from '@ghostpay/core-crypto';
import { signerPublicKeyHex } from '@ghostpay/invoice-schema';
import { SecretBox } from '@ghostpay/secret-box';
import { isScopeId } from './grant.js';
import type { KeyMaterialPort, LentSecrets } from './port.js';
import { ok, refuse, type ModuleResult } from './result.js';
import { SECRET_ROLES, isSecretRole, type SecretRole } from './roles.js';

export interface BoxedKeyMaterialInput {
  readonly spendingSecret: Uint8Array;
  readonly viewingSecret: Uint8Array;
  readonly signingSecret: Uint8Array;
  readonly profileScope: string;
}

export interface BoxedKeyMaterial extends KeyMaterialPort {
  /** Atomically installs new keys (same profile scope). A bad replacement leaves the old keys usable. */
  replace(next: BoxedKeyMaterialInput): ModuleResult<void>;
  /** Disposes every key (lock path). The epoch changes; `lend` throws until `replace` installs keys again. */
  lock(): void;
  /** Disposes every key (clear path). */
  clear(): void;
}

type Boxes = Readonly<Record<SecretRole, SecretBox>>;
type Pubs = Readonly<Record<SecretRole, Uint8Array>>;

const INPUT_FIELD: Readonly<Record<SecretRole, 'spendingSecret' | 'viewingSecret' | 'signingSecret'>> = {
  spend: 'spendingSecret',
  view: 'viewingSecret',
  'invoice-sign': 'signingSecret',
};

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ (b[i] ?? 0);
  return diff === 0;
}

/** Validates every scalar, then builds boxes and public keys. Nothing is built unless everything is valid. */
function prepare(input: unknown): ModuleResult<{ boxes: Boxes; pubs: Pubs; scope: string }> {
  const copies: Partial<Record<SecretRole, Uint8Array>> = {};
  let built: Partial<Record<SecretRole, SecretBox>> = {};
  try {
    if (typeof input !== 'object' || input === null) return refuse('INVALID_INPUT');
    const rec = input as Record<string, unknown>;
    const scope = rec.profileScope;
    if (!isScopeId(scope)) return refuse('INVALID_INPUT');
    for (const role of SECRET_ROLES) {
      const raw = rec[INPUT_FIELD[role]];
      if (!(raw instanceof Uint8Array)) return refuse('INVALID_INPUT');
      const scalar = secretScalarFromBytes(raw);
      copies[role] = new Uint8Array(scalar);
      zeroize(scalar);
    }
    const pubs = {} as Record<SecretRole, Uint8Array>;
    for (const role of SECRET_ROLES) {
      pubs[role] = parseCompressedPoint(hexToBytes(signerPublicKeyHex(copies[role] as Uint8Array)));
    }
    // Equal x-coordinates mean equal scalars or d and n - d: either way one role's secret reveals another's.
    const [a, b, c] = SECRET_ROLES.map((r) => pubs[r].subarray(1)) as [Uint8Array, Uint8Array, Uint8Array];
    if (bytesEqual(a, b) || bytesEqual(a, c) || bytesEqual(b, c)) return refuse('ROLE_KEY_REUSE');
    for (const role of SECRET_ROLES) built[role] = SecretBox.copyOf(copies[role] as Uint8Array, { label: role, wipeSource: false });
    const boxes = built as Boxes;
    built = {};
    return ok({ boxes, pubs, scope });
  } catch {
    return refuse('INVALID_INPUT');
  } finally {
    // Dispose any box built before a failure; on success `built` was emptied above.
    for (const box of Object.values(built)) box.dispose();
    for (const c of Object.values(copies)) zeroize(c);
  }
}

export function createBoxedKeyMaterial(input: BoxedKeyMaterialInput): ModuleResult<BoxedKeyMaterial> {
  const first = prepare(input);
  if (!first.ok) return refuse(first.code);
  const profileScope = first.value.scope;
  let boxes: Boxes | undefined = first.value.boxes;
  let pubs: Pubs | undefined = first.value.pubs;
  let epoch = 1;

  const dropKeys = (): void => {
    if (boxes !== undefined) for (const role of SECRET_ROLES) boxes[role].dispose();
    boxes = undefined;
    pubs = undefined;
    epoch += 1;
  };

  const port: BoxedKeyMaterial = {
    profileScope,
    epoch: () => epoch,
    publicKey: (role) => {
      const key = isSecretRole(role) ? pubs?.[role] : undefined;
      return key === undefined ? undefined : Uint8Array.from(key);
    },
    lend<T>(roles: readonly SecretRole[], fn: (secrets: LentSecrets) => T): T {
      if (!Array.isArray(roles) || new Set(roles).size !== roles.length || !roles.every(isSecretRole)) {
        throw new Error('invalid role request');
      }
      if (boxes === undefined) throw new Error('keys unavailable');
      const temporaries: SecretScalar[] = [];
      const lent: Partial<Record<SecretRole, SecretScalar>> = {};
      try {
        for (const role of roles) {
          const scalar = boxes[role].use((bytes) => secretScalarFromBytes(bytes));
          temporaries.push(scalar);
          lent[role] = scalar;
        }
        return fn(lent);
      } finally {
        zeroize(...temporaries);
      }
    },
    replace(next) {
      const prepared = prepare(next);
      if (!prepared.ok) return refuse(prepared.code);
      if (prepared.value.scope !== profileScope) {
        for (const role of SECRET_ROLES) prepared.value.boxes[role].dispose();
        return refuse('INVALID_INPUT');
      }
      dropKeys();
      boxes = prepared.value.boxes;
      pubs = prepared.value.pubs;
      return ok(undefined);
    },
    lock: dropKeys,
    clear: dropKeys,
  };
  return ok(Object.freeze(port));
}
