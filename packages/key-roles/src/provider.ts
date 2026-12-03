/**
 * P06 least-privilege key-role provider. Hands out opaque, short-lived handles for one role and runs only reviewed
 * operations from `operations.ts`, synchronously, while exactly the needed secrets are lent by the port.
 *
 * Fail-closed rules: an invalid clock, malformed or reused public keys, and any key-material port that does not run
 * the operation exactly once and return its result unchanged are refused before a value is published.
 */
import { parseCompressedPoint } from '@ghostpay/core-crypto';
import { isAborted, snapshotContext } from './context.js';
import { handleState, issueHandle, type HandleState } from './handle.js';
import { validateGrant, type KeyGrantV1 } from './grant.js';
import { lookupOperation, type ScopedKeyOperation } from './operations.js';
import { NOT_PLAIN, plainCopy } from './plain.js';
import type { KeyMaterialPort } from './port.js';
import {
  ok,
  refuse,
  type CapabilityDescriptorV1,
  type ModuleResult,
  type OperationContext,
  type RefusalCode,
  type SecretHandle,
} from './result.js';
import {
  LIMITS,
  ROLE_PUBLIC_BINDING,
  ROLE_SECRET_NEEDS,
  SINGLE_USE_ROLES,
  type KeyPurpose,
  type RoleOfPurpose,
  type SecretRole,
} from './roles.js';

export interface KeyRoleProviderOptions {
  readonly port: KeyMaterialPort;
  /** UTC milliseconds. Anything but a non-negative safe integer makes every call refuse with INTERNAL. */
  readonly now?: () => number;
}

/**
 * Types reject typed misuse at compile time (a handle of one role with another role's purpose or operation, a purpose
 * that differs from the operation's, a grant listing another role's purpose). Every check is repeated at runtime on the
 * actual values, which stay authoritative: casts, `any` and untrusted JavaScript callers reach the same refusals.
 */
export interface KeyRoleProvider {
  /** A typed grant yields a role-typed handle; an untrusted grant yields a role-erased one that `use` will not accept. */
  acquire<R extends SecretRole>(grant: KeyGrantV1<R>, ctx: OperationContext): ModuleResult<SecretHandle<R>>;
  acquire(grant: unknown, ctx: OperationContext): ModuleResult<SecretHandle>;
  use<T, P extends KeyPurpose>(
    handle: SecretHandle<RoleOfPurpose<P>>,
    purpose: NoInfer<P>,
    operation: ScopedKeyOperation<T, P>,
    ctx: OperationContext,
  ): Promise<ModuleResult<T>>;
  revoke(handle: unknown): void;
  revokeAll(): void;
  liveHandles(): number;
  capability(): CapabilityDescriptorV1;
}

/** Thrown internally for an invalid clock or a port contract violation; always mapped to a fixed refusal code. */
class Refusal extends Error {
  public constructor(public readonly code: RefusalCode) {
    super(code);
  }
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

/** Same x-coordinate: equal keys, or a key and its negation (which would reveal one secret from the other). */
function sameX(a: Uint8Array, b: Uint8Array): boolean {
  return sameBytes(a.subarray(1), b.subarray(1));
}

/** A validated copy of a port-reported public key, or `undefined` for anything malformed or a throwing port. */
function readPublicKey(port: KeyMaterialPort, role: SecretRole): Uint8Array | undefined {
  try {
    const key: unknown = port.publicKey(role);
    if (!(key instanceof Uint8Array)) return undefined;
    return Uint8Array.from(parseCompressedPoint(key));
  } catch {
    return undefined;
  }
}

export function createKeyRoleProvider(options: KeyRoleProviderOptions): KeyRoleProvider {
  const { port } = options;
  const clock = options.now ?? Date.now;
  const owner = Object.freeze({});
  const live = new Set<HandleState>();
  const busy = new Set<SecretRole>();
  /** Incremented by revokeAll; a run started under an older generation never publishes (review F2b). */
  let generation = 0;

  const now = (): number => {
    const t: unknown = clock();
    if (typeof t !== 'number' || !Number.isSafeInteger(t) || t < 0) throw new Refusal('INTERNAL');
    return t;
  };
  const isDead = (s: HandleState, t: number): boolean => s.revoked || s.consumed || t >= s.expiresAt;
  const purge = (t: number): void => {
    for (const s of live) if (isDead(s, t)) live.delete(s);
  };
  const keysChanged = (s: HandleState): boolean =>
    ROLE_PUBLIC_BINDING[s.role].some((r) => !sameBytes(s.publicKeys[r], readPublicKey(port, r)));
  const fail = (e: unknown): ModuleResult<never> => refuse(e instanceof Refusal ? e.code : 'INTERNAL');

  /** Shared ctx gate: INVALID_INPUT, ABORTED, DEADLINE. */
  function gate(raw: unknown): OperationContext {
    const ctx = snapshotContext(raw);
    if (ctx === undefined) throw new Refusal('INVALID_INPUT');
    if (isAborted(ctx.signal)) throw new Refusal('ABORTED');
    if (now() > ctx.deadlineMs) throw new Refusal('DEADLINE');
    return ctx;
  }

  function acquire(grantInput: unknown, ctxInput: OperationContext): ModuleResult<SecretHandle> {
    try {
      const ctx = gate(ctxInput);
      const grant = validateGrant(grantInput);
      if (!grant.ok) return refuse(grant.code);
      const { role, allowedPurposes, profileScope } = grant.value;
      const secretRole = role as SecretRole; // validateGrant admits secret roles only
      if (profileScope !== port.profileScope) return refuse('PROFILE_MISMATCH');
      const epoch = port.epoch();
      if (ctx.sessionEpoch !== epoch) return refuse('EPOCH_MISMATCH');
      const t = now();
      const grantExpiry = Number(grant.value.expiresAt);
      if (grantExpiry <= t) return refuse('GRANT_EXPIRED');
      const publicKeys: Partial<Record<SecretRole, Uint8Array>> = {};
      const bound: Uint8Array[] = [];
      for (const needed of ROLE_PUBLIC_BINDING[secretRole]) {
        const key = readPublicKey(port, needed);
        if (key === undefined) return refuse('KEY_UNAVAILABLE');
        if (bound.some((k) => sameX(k, key))) return refuse('ROLE_KEY_REUSE');
        bound.push(key);
        publicKeys[needed] = key;
      }
      purge(t);
      if (live.size >= LIMITS.maxLiveHandles) return refuse('HANDLE_LIMIT');
      const singleUse = (SINGLE_USE_ROLES as readonly string[]).includes(secretRole);
      const ttl = singleUse ? LIMITS.spendHandleMaxTtlMs : LIMITS.maxHandleTtlMs;
      const state: HandleState = {
        owner,
        role: secretRole,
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
    } catch (e) {
      return fail(e);
    }
  }

  /** Post-run binding check: undefined when the result may still be published, else the refusal. */
  type Settle = () => RefusalCode | undefined;
  type Ran<T> = { readonly ok: false; readonly refusal: ModuleResult<T> } | { readonly ok: true; readonly value: T; readonly settle: Settle };

  function runOnce<T>(handle: unknown, purpose: string, operation: ScopedKeyOperation<T>, ctxInput: OperationContext): Ran<T> {
    const no = (code: RefusalCode): Ran<T> => ({ ok: false, refusal: refuse(code) });
    try {
      const ctx = gate(ctxInput);
      const state = handleState(handle, owner);
      if (state === undefined) return no('HANDLE_UNKNOWN');
      if (state.revoked) return no('HANDLE_REVOKED');
      if (state.consumed) return no('HANDLE_CONSUMED');
      if (now() >= state.expiresAt) return no('HANDLE_EXPIRED');
      const entry = lookupOperation(operation);
      if (entry === undefined) return no('OPERATION_UNKNOWN');
      if (entry.purpose !== purpose) return no('PURPOSE_DENIED');
      if (entry.role !== state.role) return no('ROLE_MISMATCH');
      if (!state.purposes.includes(purpose)) return no('PURPOSE_DENIED');
      if (port.epoch() !== state.epoch || ctx.sessionEpoch !== state.epoch || keysChanged(state)) {
        state.revoked = true;
        return no('EPOCH_MISMATCH');
      }
      if (busy.has(state.role)) return no('BUSY');
      // Public-only binding checks (e.g. the invoice pays this handle's own meta-address) run before anything is
      // consumed or lent, against the identity bound at acquire and just proven unchanged by keysChanged.
      const pub = state.publicKeys;
      if (entry.precheck !== undefined && !entry.precheck(pub)) return no('KEY_MISMATCH');
      if (state.singleUse) state.consumed = true;
      const startGeneration = generation;

      busy.add(state.role);
      // The port must call back exactly once and return the operation's own result.
      let calls = 0;
      let ran = false;
      let produced: unknown;
      let returned: unknown;
      let failure: RefusalCode | undefined;
      try {
        returned = port.lend(ROLE_SECRET_NEEDS[state.role], (lent) => {
          calls += 1;
          if (calls > 1) throw new Refusal('INTERNAL');
          produced = entry.run(lent, pub);
          ran = true;
          return produced;
        });
      } catch {
        failure = calls === 0 ? 'KEY_UNAVAILABLE' : calls > 1 ? 'INTERNAL' : 'OPERATION_FAILED';
      } finally {
        busy.delete(state.role);
      }
      if (failure !== undefined) return no(failure);
      if (calls === 0) return no('KEY_UNAVAILABLE');
      if (calls > 1 || !ran || returned !== produced) return no('INTERNAL');

      const value = plainCopy(produced);
      if (value === NOT_PLAIN) return no('SECRET_IN_RESULT');
      // Anything that changed since the run started withholds the result. These are post-run outcomes: none is
      // retryable, so a consumer never silently re-runs (and, for spend, re-authorizes) an operation that already ran.
      const settle: Settle = () => {
        if (isAborted(ctx.signal)) return 'ABORTED';
        const t = now();
        if (t > ctx.deadlineMs || t >= state.expiresAt) return 'STALE_RESULT';
        if (state.revoked || generation !== startGeneration) return 'STALE_RESULT';
        if (port.epoch() !== state.epoch || keysChanged(state)) return 'STALE_RESULT';
        return undefined;
      };
      return { ok: true, value: value as T, settle };
    } catch (e) {
      return { ok: false, refusal: fail(e) };
    }
  }

  function settleNow<T>(ran: Ran<T>): ModuleResult<T> {
    if (!ran.ok) return ran.refusal;
    try {
      const code = ran.settle();
      return code === undefined ? ok(ran.value) : refuse(code);
    } catch (e) {
      return fail(e);
    }
  }

  /**
   * Checks and the run are synchronous (no secret is lent across an await). The binding checks run again when the
   * returned promise settles, so an abort, lock, revokeAll or key change between the call and the consumer's await
   * withholds the result (review F3). Consumers still recheck their own epoch before external effects (COMMON.md).
   */
  function use<T>(
    handle: unknown,
    purpose: string,
    operation: ScopedKeyOperation<T>,
    ctxInput: OperationContext,
  ): Promise<ModuleResult<T>> {
    const ran = runOnce(handle, purpose, operation, ctxInput);
    const first = settleNow(ran);
    if (!first.ok) return Promise.resolve(first);
    return Promise.resolve().then(() => settleNow(ran));
  }

  function revoke(handle: unknown): void {
    const state = handleState(handle, owner);
    if (state !== undefined) {
      state.revoked = true;
      live.delete(state);
    }
  }

  function revokeAll(): void {
    generation += 1;
    for (const s of live) s.revoked = true;
    live.clear();
  }

  function liveHandles(): number {
    try {
      purge(now());
    } catch {
      // An invalid clock cannot expire anything; report the current count.
    }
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
