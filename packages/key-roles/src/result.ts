/**
 * Secret-free results and shared context types for P06 (docs/future/modules/COMMON.md section 3 vocabulary).
 *
 * Every refusal is a fixed code. No message, stack, input echo or key byte is ever attached, so a result can be
 * logged or shown without exposing secrets or untrusted input.
 */

export const REFUSAL_CODES = Object.freeze([
  // Input / format
  'INVALID_INPUT',
  'INVALID_GRANT',
  'INVALID_DESCRIPTOR',
  'UNSUPPORTED_VERSION',
  'OVERSIZED',
  // Role / authority
  'ROLE_UNKNOWN',
  'ROLE_UNAVAILABLE',
  'PURPOSE_DENIED',
  'ROLE_MISMATCH',
  'OPERATION_UNKNOWN',
  'ROLE_KEY_REUSE',
  'PERSONA_KEY_REUSE',
  'KEY_MISMATCH',
  'KEY_UNAVAILABLE',
  // Lifetime / binding
  'GRANT_EXPIRED',
  'EPOCH_MISMATCH',
  'PROFILE_MISMATCH',
  'HANDLE_UNKNOWN',
  'HANDLE_REVOKED',
  'HANDLE_CONSUMED',
  'HANDLE_EXPIRED',
  'HANDLE_LIMIT',
  'BUSY',
  'ABORTED',
  'DEADLINE',
  'STALE_RESULT',
  // Execution
  'OPERATION_FAILED',
  'SECRET_IN_RESULT',
  'INTERNAL',
] as const);

export type RefusalCode = (typeof REFUSAL_CODES)[number];

export type ModuleResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: RefusalCode; readonly retryable: boolean };

/**
 * `retryable` means the same request may succeed later WITHOUT a new user decision: only pre-run capacity and time
 * refusals qualify (a DEADLINE retry needs a fresh OperationContext with a later deadline). Every post-run refusal (STALE_RESULT, a post-run ABORTED) and every refusal caused by changed
 * keys, lock state or authority is not retryable: the consumer must re-review, because an operation that already ran
 * must never be silently re-run and spend authority is never silently reacquired (spec section 5).
 */
const RETRYABLE: ReadonlySet<RefusalCode> = new Set<RefusalCode>(['BUSY', 'HANDLE_LIMIT', 'DEADLINE']);

export function ok<T>(value: T): ModuleResult<T> {
  return Object.freeze({ ok: true as const, value });
}

export function refuse<T = never>(code: RefusalCode): ModuleResult<T> {
  return Object.freeze({ ok: false as const, code, retryable: RETRYABLE.has(code) });
}

/** COMMON.md OperationContext. `deadlineMs` is an absolute UTC millisecond time on the provider's injected clock. */
export interface OperationContext {
  readonly operationId: string;
  readonly sessionEpoch: number;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
}

/** COMMON.md CapabilityDescriptorV1 (P06 never lists chains or assets: it moves nothing). */
export interface CapabilityDescriptorV1 {
  readonly schema: 'ghostpay.capability/v1';
  readonly moduleId: string;
  readonly implementationVersion: string;
  readonly evidence: 'unavailable' | 'fixture-only' | 'testnet' | 'qualified';
  readonly chainsAndAssets: readonly never[];
  readonly requires: readonly string[];
  readonly optionalPorts: readonly string[];
  readonly limits: Readonly<Record<string, number>>;
  readonly reveals: readonly string[];
  readonly qualificationRef?: string;
}

import type { SecretRole } from './roles.js';

/** Brand that only this package can produce; a structurally similar object is never a handle. */
declare const secretHandleBrand: unique symbol;
/** Compile-time role of a handle; absent at runtime, where the provider's own state is authoritative. */
declare const handleRoleBrand: unique symbol;

/**
 * COMMON.md SecretHandle: an opaque, provider-issued, in-memory capability. It carries no key bytes. It refuses
 * JSON serialization and structured cloning, and a forged or cloned object is unknown to every provider.
 * `R` is the handle's role for compile-time checks; `SecretHandle` alone is a role-erased handle.
 */
export interface SecretHandle<R extends SecretRole = SecretRole> {
  readonly [secretHandleBrand]: true;
  readonly [handleRoleBrand]: R;
}
