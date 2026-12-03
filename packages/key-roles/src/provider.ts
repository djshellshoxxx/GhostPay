/**
 * P06 least-privilege key-role provider. Hands out opaque, short-lived handles for one role and runs only reviewed
 * operations from `operations.ts`, synchronously, while exactly the needed secrets are lent by the port.
 */
import { snapshotContext } from './context.js';
import { handleState, issueHandle, type HandleState } from './handle.js';
import { validateGrant } from './grant.js';
import { lookupOperation, type ScopedKeyOperation } from './operations.js';
import type { KeyMaterialPort } from './port.js';
import {
  ok,
  refuse,
  type CapabilityDescriptorV1,
  type ModuleResult,
  type OperationContext,
  type SecretHandle,
} from './result.js';
import { LIMITS, ROLE_PUBLIC_BINDING, ROLE_SECRET_NEEDS, SPEND_HANDLE_MAX_TTL_MS, type SecretRole } from './roles.js';

export interface KeyRoleProviderOptions {
  readonly port: KeyMaterialPort;
  readonly now?: () => number;
}

export interface KeyRoleProvider {
  acquire(grant: unknown, ctx: OperationContext): ModuleResult<SecretHandle>;
  use<T>(handle: unknown, purpose: string, operation: ScopedKeyOperation<T>, ctx: OperationContext): Promise<ModuleResult<T>>;
  revoke(handle: unknown): void;
  revokeAll(): void;
  liveHandles(): number;
  capability(): CapabilityDescriptorV1;
}

const MAX_DEPTH = 8;
const MAX_NODES = 10_000;
const FAIL = Symbol('not-plain-data');

/** Deep-copies plain JSON-like data (frozen); returns FAIL for anything else, including secrets and thenables. */
function plainCopy(value: unknown, depth: number, budget: { n: number }): unknown {
  if (++budget.n > MAX_NODES || depth > MAX_DEPTH) return FAIL;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : FAIL;
  if (typeof value !== 'object') return FAIL;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return FAIL;
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, String(i));
      if (desc === undefined || !('value' in desc)) return FAIL;
      const item = plainCopy(desc.value, depth + 1, budget);
      if (item === FAIL) return FAIL;
      out.push(item);
    }
    return Object.freeze(out);
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return FAIL;
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return FAIL;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc === undefined || !('value' in desc) || !desc.enumerable) return FAIL;
    const item = plainCopy(desc.value, depth + 1, budget);
    if (item === FAIL) return FAIL;
    Object.defineProperty(out, key, { value: item, enumerable: true, writable: false, configurable: false });
  }
  return Object.freeze(out);
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function createKeyRoleProvider(options: KeyRoleProviderOptions): KeyRoleProvider {
  const { port } = options;
  const clock = options.now ?? Date.now;
  const owner = Object.freeze({});
  const live = new Set<HandleState>();
  const busy = new Set<SecretRole>();

  const isDead = (s: HandleState, t: number): boolean => s.revoked || s.consumed || t >= s.expiresAt;
  const purge = (t: number): void => {
    for (const s of live) if (isDead(s, t)) live.delete(s);
  };
  const safe = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  const keysChanged = (s: HandleState): boolean =>
    ROLE_PUBLIC_BINDING[s.role].some((r) => !sameBytes(s.publicKeys[r], safe(() => port.publicKey(r))));

  /** Shared ctx gate: INVALID_INPUT, ABORTED, DEADLINE. */
  function gate(raw: unknown): ModuleResult<OperationContext> {
    const ctx = snapshotContext(raw);
    if (ctx === undefined) return refuse('INVALID_INPUT');
    if (ctx.signal.aborted) return refuse('ABORTED');
    if (clock() > ctx.deadlineMs) return refuse('DEADLINE');
    return ok(ctx);
  }

  function acquire(grantInput: unknown, ctxInput: OperationContext): ModuleResult<SecretHandle> {
    try {
      const g = gate(ctxInput);
      if (!g.ok) return refuse(g.code);
      const ctx = g.value;
      const grant = validateGrant(grantInput);
      if (!grant.ok) return refuse(grant.code);
      const { role, allowedPurposes, profileScope } = grant.value;
      if (profileScope !== port.profileScope) return refuse('PROFILE_MISMATCH');
      const epoch = port.epoch();
      if (ctx.sessionEpoch !== epoch) return refuse('EPOCH_MISMATCH');
      const t = clock();
      const grantExpiry = Number(grant.value.expiresAt);
      if (grantExpiry <= t) return refuse('GRANT_EXPIRED');
      const publicKeys: Partial<Record<SecretRole, Uint8Array>> = {};
      for (const needed of ROLE_PUBLIC_BINDING[role as SecretRole]) {
        const key = port.publicKey(needed);
        if (key === undefined) return refuse('KEY_UNAVAILABLE');
        publicKeys[needed] = Uint8Array.from(key);
      }
      purge(t);
      if (live.size >= LIMITS.maxLiveHandles) return refuse('HANDLE_LIMIT');
      const singleUse = role === 'spend';
      const ttl = singleUse ? SPEND_HANDLE_MAX_TTL_MS : LIMITS.maxHandleTtlMs;
      const state: HandleState = {
        owner,
        role: role as SecretRole,
        purposes: allowedPurposes,
        profileScope,
        epoch,
        expiresAt: Math.min(grantExpiry, t + ttl),
        singleUse,
        publicKeys,
        revoked: false,
        consumed: false,
      };
      live.add(state);
      return ok(issueHandle(state));
    } catch {
      return refuse('INTERNAL');
    }
  }

  function useSync<T>(
    handle: unknown,
    purpose: string,
    operation: ScopedKeyOperation<T>,
    ctxInput: OperationContext,
  ): ModuleResult<T> {
    try {
      const g = gate(ctxInput);
      if (!g.ok) return refuse(g.code);
      const ctx = g.value;
      const state = handleState(handle, owner);
      if (state === undefined) return refuse('HANDLE_UNKNOWN');
      if (state.revoked) return refuse('HANDLE_REVOKED');
      if (state.consumed) return refuse('HANDLE_CONSUMED');
      if (clock() >= state.expiresAt) return refuse('HANDLE_EXPIRED');
      const entry = lookupOperation(operation);
      if (entry === undefined) return refuse('OPERATION_UNKNOWN');
      if (entry.purpose !== purpose) return refuse('PURPOSE_DENIED');
      if (entry.role !== state.role) return refuse('ROLE_MISMATCH');
      if (!state.purposes.includes(purpose)) return refuse('PURPOSE_DENIED');
      if (port.epoch() !== state.epoch || ctx.sessionEpoch !== state.epoch || keysChanged(state)) {
        state.revoked = true;
        return refuse('EPOCH_MISMATCH');
      }
      if (busy.has(state.role)) return refuse('BUSY');
      // The handle's bound identity, already proven equal to the port's current key by keysChanged above.
      const spendPub = entry.needsSpendPublic ? state.publicKeys.spend : undefined;
      if (entry.needsSpendPublic && spendPub === undefined) return refuse('KEY_UNAVAILABLE');
      if (state.singleUse) state.consumed = true;

      busy.add(state.role);
      let entered = false;
      let raw: unknown;
      let failure: 'KEY_UNAVAILABLE' | 'OPERATION_FAILED' | undefined;
      try {
        raw = port.lend(ROLE_SECRET_NEEDS[state.role], (lent) => {
          entered = true;
          return entry.run(lent, spendPub === undefined ? {} : { spend: spendPub as never });
        });
      } catch {
        failure = entered ? 'OPERATION_FAILED' : 'KEY_UNAVAILABLE';
      } finally {
        busy.delete(state.role);
      }
      if (failure !== undefined) return refuse(failure);

      const value = plainCopy(raw, 0, { n: 0 });
      if (value === FAIL) return refuse('SECRET_IN_RESULT');
      if (ctx.signal.aborted) return refuse('ABORTED');
      if (clock() > ctx.deadlineMs) return refuse('DEADLINE');
      if (state.revoked || port.epoch() !== state.epoch || keysChanged(state)) return refuse('STALE_RESULT');
      return ok(value as T);
    } catch {
      return refuse('INTERNAL');
    }
  }

  /** All checks and the run are synchronous; the promise only wraps the finished result. */
  function use<T>(
    handle: unknown,
    purpose: string,
    operation: ScopedKeyOperation<T>,
    ctxInput: OperationContext,
  ): Promise<ModuleResult<T>> {
    return Promise.resolve(useSync(handle, purpose, operation, ctxInput));
  }

  function revoke(handle: unknown): void {
    const state = handleState(handle, owner);
    if (state !== undefined) {
      state.revoked = true;
      live.delete(state);
    }
  }

  function revokeAll(): void {
    for (const s of live) s.revoked = true;
    live.clear();
  }

  function liveHandles(): number {
    purge(clock());
    return live.size;
  }

  function capability(): CapabilityDescriptorV1 {
    return Object.freeze({
      schema: 'ghostpay.capability/v1' as const,
      moduleId: 'P06',
      implementationVersion: '0.1.0',
      evidence: 'fixture-only' as const,
      chainsAndAssets: Object.freeze([]),
      requires: Object.freeze([]),
      optionalPorts: Object.freeze([]),
      limits: LIMITS,
      reveals: Object.freeze([
        'public-key-fingerprints',
        'announcement-match-result',
        'invoice-signature',
        'receipt-signature',
      ]),
    });
  }

  return Object.freeze({ acquire, use, revoke, revokeAll, liveHandles, capability });
}
