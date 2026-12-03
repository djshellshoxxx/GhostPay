/**
 * Opaque secret handle. The object carries no key bytes: all state lives in a module-private WeakMap keyed by the
 * handle itself, so spread, Object.assign, JSON and structuredClone cannot copy authority.
 */
import type { SecretHandle } from './result.js';
import type { SecretRole } from './roles.js';

export interface HandleState {
  readonly owner: object;
  readonly role: SecretRole;
  readonly purposes: readonly string[];
  readonly profileScope: string;
  readonly epoch: number;
  readonly expiresAt: number;
  readonly singleUse: boolean;
  readonly publicKeys: Readonly<Partial<Record<SecretRole, Uint8Array>>>;
  revoked: boolean;
  consumed: boolean;
}

const STATES = new WeakMap<object, HandleState>();
const INSPECT = Symbol.for('nodejs.util.inspect.custom');
const REDACTED = '[P06 key handle]';

function refuseSerialize(): never {
  throw new TypeError('A P06 key handle must not be serialized or cloned');
}

/** Creates a frozen handle bound to `state`. */
export function issueHandle(state: HandleState): SecretHandle {
  const handle: object = {};
  // Enumerable own function: JSON.stringify calls it (throws) and structuredClone rejects function properties.
  Object.defineProperty(handle, 'toJSON', { value: refuseSerialize, enumerable: true });
  const text = (): string => REDACTED;
  Object.defineProperty(handle, 'toString', { value: text, enumerable: false });
  Object.defineProperty(handle, Symbol.toPrimitive, { value: text, enumerable: false });
  Object.defineProperty(handle, INSPECT, { value: text, enumerable: false });
  Object.freeze(handle);
  STATES.set(handle, state);
  return handle as unknown as SecretHandle;
}

/** State for a genuine handle issued to `owner`; `undefined` for anything else (forged, cloned, other provider). */
export function handleState(value: unknown, owner: object): HandleState | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const state = STATES.get(value);
  return state !== undefined && state.owner === owner ? state : undefined;
}
