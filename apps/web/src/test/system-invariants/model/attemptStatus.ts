/**
 * MR-01 (#981), using SI-P5's precedence for competing transactions. Model RPC
 * observations, never chain truth. A pending call can still win against a pending
 * replacement. A stale inclusion and a higher nonce alone cannot explain its fate.
 */
export const commonObservations = [
  'missing', 'mismatch', 'rpc-error', 'mined-without-receipt', 'receipt-without-tx',
  'receipt-with-pending-tx', 'confirmed-noncanonical', 'reverted-noncanonical',
  'orphan-without-tx', 'orphan-with-pending-tx',
] as const;
export const originals = [
  ...commonObservations, 'pending', 'confirmed-canonical', 'reverted-canonical',
] as const;
export const linked = [
  ...commonObservations, 'pending-same-call', 'pending-different-call',
  'confirmed-same-call', 'confirmed-different-call', 'reverted-same-call', 'reverted-different-call',
] as const;
export const nonceRelations = ['unknown', 'le-nonce', 'gt-nonce'] as const;

export interface ModelAttemptView {
  readonly original: typeof originals[number];
  readonly nonceKnown: boolean;
  readonly accountNonceRelation: typeof nonceRelations[number];
  readonly replacements: readonly { readonly hash: string; readonly obs: typeof linked[number] }[];
}

export type ModelAttemptOutcome =
  | { readonly state: 'no-hash' | 'confirmed' | 'reverted' | 'mismatch' | 'rpc-error' | 'nonce-consumed' }
  | { readonly state: 'pending' | 'not-found'; readonly reorged: boolean }
  | {
      readonly state: 'replaced';
      readonly hash: string;
      readonly kind: 'same-call' | 'different-call' | 'unknown-call';
      readonly outcomeState: 'confirmed' | 'reverted' | 'pending';
    };

export function resolveSubmittedModel(input: ModelAttemptView): ModelAttemptOutcome {
  switch (input.original) {
    case 'confirmed-canonical': return { state: 'confirmed' };
    case 'reverted-canonical': return { state: 'reverted' };
    case 'mismatch': return { state: 'mismatch' };
    case 'mined-without-receipt':
    case 'receipt-without-tx':
    case 'receipt-with-pending-tx':
    case 'rpc-error': return { state: 'rpc-error' };
  }
  const missing = input.original === 'missing' || input.original === 'orphan-without-tx';
  const staleInclusion = input.original === 'confirmed-noncanonical' || input.original === 'reverted-noncanonical';
  const reorged = staleInclusion || input.original === 'orphan-without-tx' || input.original === 'orphan-with-pending-tx';
  if (missing && !input.nonceKnown) return { state: 'not-found', reorged };
  let pending: ModelAttemptOutcome | undefined;
  for (const { hash, obs } of input.replacements) {
    switch (obs) {
      case 'confirmed-same-call':
      case 'confirmed-different-call':
      case 'reverted-same-call':
      case 'reverted-different-call':
        return {
          state: 'replaced', hash,
          kind: obs.endsWith('same-call') ? 'same-call' : 'different-call',
          outcomeState: obs.startsWith('confirmed') ? 'confirmed' : 'reverted',
        };
      case 'pending-same-call':
      case 'pending-different-call':
        pending ??= { state: 'replaced', hash, kind: obs === 'pending-same-call' ? 'same-call' : 'different-call', outcomeState: 'pending' };
        break;
      case 'mismatch': return { state: 'mismatch' };
      case 'mined-without-receipt':
      case 'receipt-without-tx':
      case 'receipt-with-pending-tx':
      case 'rpc-error': return { state: 'rpc-error' };
      case 'missing':
      case 'orphan-without-tx':
      case 'orphan-with-pending-tx':
      case 'confirmed-noncanonical':
      case 'reverted-noncanonical':
        break;
    }
  }
  if (missing && pending !== undefined) return pending;
  if (input.accountNonceRelation === 'unknown') return { state: 'rpc-error' };
  if (input.accountNonceRelation === 'gt-nonce') {
    // Contradictory RPC state (original mined in a noncanonical block while nonce moved past it)
    // must fail closed to rpc-error even if a linked replacement still looks pending (#1111).
    if (staleInclusion) return { state: 'rpc-error' };
    if (pending !== undefined) return pending;
    return { state: 'nonce-consumed' };
  }
  return { state: missing ? 'not-found' : 'pending', reorged };
}
