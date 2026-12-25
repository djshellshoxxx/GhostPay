/**
 * Pure, fail-closed application-state adapter bridging GhostPay's live individual payment sources
 * (seller incoming `ReconciliationRecord[]` + payer outgoing `WalletAttempt[]` & optional `AttemptResolution`)
 * onto `#1131`'s pure `src/lib/activity/` presentation layer.
 *
 * Non-goals and invariants:
 * - Individual payment & wallet-attempt history only (zero stopped F04 merchant analytics/totals/KPIs/exports).
 * - Zero network egress, zero storage reads/writes, zero clock reads.
 * - Never fabricates `finalized` status; forwards explicit `verifiedFinalTx` unchanged to `#1131`.
 * - Enforces `#1131`'s `scope.ts` generation & account-isolation guards so account/chain switching and vault lock
 *   immediately discard stale rows and reject late async snapshots.
 * - Keeps invalid/unreadable and out-of-scope inputs explicitly countable; never silently drops errors.
 */
import type { AttemptResolution } from './attemptStatus';
import {
  MAX_ACTIVITY_ROWS,
  acceptSnapshot,
  applyActivityQuery,
  createMapContext,
  emptySnapshot,
  parseScope,
  partitionMapResults,
  rowFromReconciliationRecord,
  rowFromWalletAttempt,
  switchScope,
  type ActivityDirection,
  type ActivityPrivacyMode,
  type ActivityQuery,
  type ActivityStatus,
  type AssetResolver,
  type HistorySnapshot,
  type MapRejection,
  type NormalizedScope,
  type QueryOptions,
  type QueryResult,
  type ScopeFailure,
  type ScopeResult,
  type SnapshotRejection,
} from './activity';

/** Reserved sentinel scope key when locked. Cannot collide with any `parseScope()` key (`v1|s=...|a=...|c=...`). */
export const LOCKED_SCOPE_KEY = 'v1|locked';

export interface ActivityScopeSpec {
  readonly sellerKeyId?: string | undefined;
  readonly account?: string | undefined;
  /** Convenience single active chain ID (merged with `chainIds` when both are provided). */
  readonly chainId?: number | undefined;
  /** Approved EVM chain IDs included in this scope. */
  readonly chainIds?: readonly number[] | undefined;
}

export interface ActivityScopedGeneration extends ActivityScopeSpec {
  /** Monotonically increasing non-negative integer owned by caller. */
  readonly generation: number;
}

export type ActivityAdapterScopeError = ScopeFailure | 'invalid-generation';

export interface ActivityInputDiagnostics {
  readonly incomingTotal: number;
  readonly incomingAccepted: number;
  readonly incomingInvalid: number;
  readonly incomingOutOfScope: number;
  readonly outgoingTotal: number;
  readonly outgoingAccepted: number;
  readonly outgoingInvalid: number;
  readonly outgoingOutOfScope: number;
  readonly totalRejected: number;
  readonly incomingInputInvalid: boolean;
  readonly outgoingInputInvalid: boolean;
  readonly snapshotRowLimitExceeded: boolean;
  readonly incomingRejections: readonly MapRejection[];
  readonly outgoingRejections: readonly MapRejection[];
}

export const EMPTY_ACTIVITY_DIAGNOSTICS: ActivityInputDiagnostics = Object.freeze({
  incomingTotal: 0,
  incomingAccepted: 0,
  incomingInvalid: 0,
  incomingOutOfScope: 0,
  outgoingTotal: 0,
  outgoingAccepted: 0,
  outgoingInvalid: 0,
  outgoingOutOfScope: 0,
  totalRejected: 0,
  incomingInputInvalid: false,
  outgoingInputInvalid: false,
  snapshotRowLimitExceeded: false,
  incomingRejections: Object.freeze([]),
  outgoingRejections: Object.freeze([]),
});

export interface ActivityAdapterState {
  readonly locked: boolean;
  readonly scope: NormalizedScope | undefined;
  readonly snapshot: HistorySnapshot;
  /** Monotonic watermark tracking the latest generation issued or accepted. */
  readonly lastGeneration: number;
  readonly diagnostics: ActivityInputDiagnostics;
}

export interface ActivityLoadToken {
  readonly scope: NormalizedScope;
  readonly scopeKey: string;
  readonly generation: number;
}

export type ActivityResolutionSource =
  | ReadonlyMap<string, AttemptResolution>
  | Readonly<Record<string, AttemptResolution>>;

export interface BuildActivitySnapshotInput {
  readonly scope: ActivityScopedGeneration;
  readonly incomingRecords?: readonly unknown[] | undefined;
  readonly outgoingAttempts?: readonly unknown[] | undefined;
  readonly attemptResolutions?: ActivityResolutionSource | undefined;
  /** Explicit verified-finality set of `finalityKey(chainId, txHash)` strings. Never fabricated. */
  readonly verifiedFinalTx?: ReadonlySet<string> | undefined;
  readonly assets?: AssetResolver | undefined;
}

export interface BuiltActivitySnapshot {
  readonly ok: true;
  readonly scope: NormalizedScope;
  readonly snapshot: HistorySnapshot;
  readonly diagnostics: ActivityInputDiagnostics;
}

export type BuildActivitySnapshotResult =
  | BuiltActivitySnapshot
  | { readonly ok: false; readonly reason: ActivityAdapterScopeError };

export type ActivityTransitionFailure = ActivityAdapterScopeError | SnapshotRejection;

export type ActivityTransitionResult =
  | { readonly accepted: true; readonly state: ActivityAdapterState }
  | { readonly accepted: false; readonly reason: ActivityTransitionFailure; readonly state: ActivityAdapterState };

export interface ActivityAdapterQuery {
  /** Single direction filter (`'all'` means unfiltered) or explicit array via `directions`. */
  readonly direction?: ActivityDirection | 'all' | undefined;
  readonly directions?: readonly ActivityDirection[] | undefined;
  /** Single status filter (`'all'` means unfiltered) or explicit array via `statuses`. */
  readonly status?: ActivityStatus | 'all' | undefined;
  readonly statuses?: readonly ActivityStatus[] | undefined;
  /** Hex substring search over tx hash / invoice digest. Alias for `text`. */
  readonly search?: string | undefined;
  readonly text?: string | undefined;
  readonly assets?: readonly string[] | undefined;
  readonly chainIds?: readonly number[] | undefined;
  readonly privacyModes?: readonly ActivityPrivacyMode[] | undefined;
  readonly dateRange?: ActivityQuery['dateRange'];
  readonly dateClock?: QueryOptions['dateClock'];
  /** Deterministic row ordering (`'newest-first'` default). */
  readonly sort?: QueryOptions['order'];
  /** Maximum rows returned (1..MAX_ACTIVITY_ROWS). */
  readonly limit?: number | undefined;
}

function validGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/**
 * Validates and normalizes an adapter scope input (`sellerKeyId`, `account`, `chainId` / `chainIds`).
 * Never throws on hostile inputs or throwing property getters.
 */
export function parseAdapterScope(input: unknown): ScopeResult {
  let sellerKeyId: unknown;
  let account: unknown;
  let combinedChains: unknown;
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return { ok: false, reason: 'not-an-object' };
    }
    const record = input as Record<string, unknown>;
    sellerKeyId = ownProp(record, 'sellerKeyId');
    account = ownProp(record, 'account');
    const chainId = ownProp(record, 'chainId');
    const chainIds = ownProp(record, 'chainIds');
    if (chainIds !== undefined) {
      if (!Array.isArray(chainIds)) {
        combinedChains = chainIds;
      } else if (chainId !== undefined) {
        combinedChains = [...(chainIds as readonly unknown[]), chainId];
      } else {
        combinedChains = chainIds;
      }
    } else if (chainId !== undefined) {
      combinedChains = [chainId];
    } else {
      combinedChains = [];
    }
  } catch {
    return { ok: false, reason: 'unreadable' };
  }

  return parseScope({ sellerKeyId, account, chainIds: combinedChains });
}

/** Creates an empty, locked activity state that rejects all snapshots until unlocked into a valid scope. */
export function createLockedActivityState(generation = 0): ActivityAdapterState {
  const safeGen = validGeneration(generation) ? generation : 0;
  return {
    locked: true,
    scope: undefined,
    snapshot: emptySnapshot(LOCKED_SCOPE_KEY, safeGen),
    lastGeneration: safeGen,
    diagnostics: EMPTY_ACTIVITY_DIAGNOSTICS,
  };
}

/** Initializes an unlocked activity state for a validated scope at a specific generation. */
export function createActivityState(
  input: ActivityScopedGeneration,
): { readonly ok: true; readonly state: ActivityAdapterState } | { readonly ok: false; readonly reason: ActivityAdapterScopeError } {
  let generation: unknown;
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return { ok: false, reason: 'not-an-object' };
    }
    generation = ownProp(input as unknown as Record<string, unknown>, 'generation');
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (!validGeneration(generation)) return { ok: false, reason: 'invalid-generation' };
  const parsed = parseAdapterScope(input);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  return {
    ok: true,
    state: {
      locked: false,
      scope: parsed.scope,
      snapshot: emptySnapshot(parsed.scope.key, generation),
      lastGeneration: generation,
      diagnostics: EMPTY_ACTIVITY_DIAGNOSTICS,
    },
  };
}

/**
 * Transitions to another account/seller/chain scope, immediately discarding all prior rows
 * and advancing generation via `#1131`'s `switchScope` so every in-flight result is rejected.
 */
export function switchActivityScope(
  current: ActivityAdapterState,
  nextScope: ActivityScopeSpec & { readonly generation?: number | undefined },
): ActivityTransitionResult {
  const parsed = parseAdapterScope(nextScope);
  if (!parsed.ok) return { accepted: false, reason: parsed.reason, state: current };

  let explicitGen: unknown;
  try {
    explicitGen = ownProp(nextScope as unknown as Record<string, unknown>, 'generation');
  } catch {
    return { accepted: false, reason: 'unreadable', state: current };
  }

  const nextGeneration = explicitGen === undefined ? current.lastGeneration + 1 : explicitGen;
  if (
    !validGeneration(nextGeneration) ||
    nextGeneration <= current.lastGeneration ||
    nextGeneration <= current.snapshot.generation
  ) {
    return { accepted: false, reason: 'stale-generation', state: current };
  }

  const switched = switchScope(current.snapshot, parsed.scope.key, nextGeneration);
  if (!switched.accepted) return { accepted: false, reason: switched.reason, state: current };

  return {
    accepted: true,
    state: {
      locked: false,
      scope: parsed.scope,
      snapshot: switched.snapshot,
      lastGeneration: nextGeneration,
      diagnostics: EMPTY_ACTIVITY_DIAGNOSTICS,
    },
  };
}

/**
 * Immediately discards all rows and enters the locked state at a strictly newer generation.
 * Rejects any late async snapshots both while locked and after unlocking back to the same scope.
 */
export function lockActivityState(current: ActivityAdapterState, generation?: number): ActivityTransitionResult {
  const nextGeneration = generation === undefined ? current.lastGeneration + 1 : generation;
  if (
    !validGeneration(nextGeneration) ||
    nextGeneration <= current.lastGeneration ||
    nextGeneration <= current.snapshot.generation
  ) {
    return { accepted: false, reason: 'stale-generation', state: current };
  }
  const switched = switchScope(current.snapshot, LOCKED_SCOPE_KEY, nextGeneration);
  if (!switched.accepted) return { accepted: false, reason: switched.reason, state: current };
  return {
    accepted: true,
    state: {
      locked: true,
      scope: undefined,
      snapshot: switched.snapshot,
      lastGeneration: nextGeneration,
      diagnostics: EMPTY_ACTIVITY_DIAGNOSTICS,
    },
  };
}

/** Mints a unique strictly increasing load generation token for an in-flight async fetch in the current scope. */
export function beginActivityLoad(
  current: ActivityAdapterState,
):
  | { readonly ok: true; readonly token: ActivityLoadToken; readonly state: ActivityAdapterState }
  | { readonly ok: false; readonly reason: 'locked' | 'generation-overflow' } {
  if (current.locked || current.scope === undefined) return { ok: false, reason: 'locked' };
  const nextGeneration = current.lastGeneration + 1;
  if (!Number.isSafeInteger(nextGeneration)) return { ok: false, reason: 'generation-overflow' };
  return {
    ok: true,
    token: { scope: current.scope, scopeKey: current.scope.key, generation: nextGeneration },
    state: { ...current, lastGeneration: nextGeneration },
  };
}

function lookupResolution(attempt: unknown, resolutions: unknown): unknown {
  if (resolutions === undefined || resolutions === null) return undefined;
  let id: unknown;
  try {
    if (typeof attempt !== 'object' || attempt === null || !Object.hasOwn(attempt, 'id')) return undefined;
    id = (attempt as Record<string, unknown>)['id'];
  } catch {
    return undefined;
  }
  if (typeof id !== 'string') return undefined;

  if (resolutions instanceof Map) {
    try {
      return Map.prototype.get.call(resolutions, id);
    } catch {
      return undefined;
    }
  }
  if (typeof resolutions === 'object' && !Array.isArray(resolutions)) {
    try {
      return Object.hasOwn(resolutions, id) ? (resolutions as Record<string, unknown>)[id] : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Purely maps incoming `ReconciliationRecord[]` and outgoing `WalletAttempt[]` (+ optional resolutions)
 * through `#1131`'s exact runtime-validated mappers and returns a `HistorySnapshot` plus full rejection counts.
 */
export function buildActivitySnapshot(input: BuildActivitySnapshotInput): BuildActivitySnapshotResult {
  let generation: unknown;
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return { ok: false, reason: 'not-an-object' };
    }
    const scopeObj = input.scope as unknown;
    if (typeof scopeObj !== 'object' || scopeObj === null || Array.isArray(scopeObj)) {
      return { ok: false, reason: 'not-an-object' };
    }
    generation = ownProp(scopeObj as Record<string, unknown>, 'generation');
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (!validGeneration(generation)) return { ok: false, reason: 'invalid-generation' };

  const parsedScope = parseAdapterScope(input.scope);
  if (!parsedScope.ok) return { ok: false, reason: parsedScope.reason };

  const madeCtx = createMapContext({
    scope: parsedScope.scope,
    ...(input.assets === undefined ? {} : { assets: input.assets }),
    ...(input.verifiedFinalTx === undefined ? {} : { verifiedFinalTx: input.verifiedFinalTx }),
  });
  if (!madeCtx.ok) return { ok: false, reason: madeCtx.reason };

  const incomingInputInvalid = input.incomingRecords !== undefined && !Array.isArray(input.incomingRecords);
  const outgoingInputInvalid = input.outgoingAttempts !== undefined && !Array.isArray(input.outgoingAttempts);
  const incomingList = Array.isArray(input.incomingRecords) ? input.incomingRecords : [];
  const outgoingList = Array.isArray(input.outgoingAttempts) ? input.outgoingAttempts : [];

  const incomingMapped = partitionMapResults(
    incomingList.map((record) => rowFromReconciliationRecord(record, madeCtx.ctx)),
  );
  const outgoingMapped = partitionMapResults(
    outgoingList.map((attempt) =>
      rowFromWalletAttempt(attempt, lookupResolution(attempt, input.attemptResolutions), madeCtx.ctx),
    ),
  );

  const incomingOutOfScope = incomingMapped.rejected.filter((r) => r.reason === 'out-of-scope').length;
  const incomingInvalid = incomingMapped.rejected.length - incomingOutOfScope;
  const outgoingOutOfScope = outgoingMapped.rejected.filter((r) => r.reason === 'out-of-scope').length;
  const outgoingInvalid = outgoingMapped.rejected.length - outgoingOutOfScope;
  const rows = [...incomingMapped.rows, ...outgoingMapped.rows];

  const diagnostics: ActivityInputDiagnostics = {
    incomingTotal: incomingList.length,
    incomingAccepted: incomingMapped.rows.length,
    incomingInvalid,
    incomingOutOfScope,
    outgoingTotal: outgoingList.length,
    outgoingAccepted: outgoingMapped.rows.length,
    outgoingInvalid,
    outgoingOutOfScope,
    totalRejected: incomingMapped.rejected.length + outgoingMapped.rejected.length,
    incomingInputInvalid,
    outgoingInputInvalid,
    snapshotRowLimitExceeded: rows.length > MAX_ACTIVITY_ROWS,
    incomingRejections: incomingMapped.rejected,
    outgoingRejections: outgoingMapped.rejected,
  };

  return {
    ok: true,
    scope: parsedScope.scope,
    snapshot: { scopeKey: parsedScope.scope.key, generation, rows },
    diagnostics,
  };
}

function isBuiltSnapshot(value: BuiltActivitySnapshot | HistorySnapshot): value is BuiltActivitySnapshot {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.hasOwn(value, 'ok') &&
    (value as { ok?: unknown }).ok === true &&
    Object.hasOwn(value, 'snapshot')
  );
}

/**
 * Applies an incoming snapshot to `current` through `#1131`'s `acceptSnapshot`.
 * Rejects snapshots when locked, when scope differs, when generation is stale, or when any row fails validation.
 */
export function applyActivitySnapshot(
  current: ActivityAdapterState,
  incoming: BuiltActivitySnapshot | HistorySnapshot,
  diagnostics?: ActivityInputDiagnostics,
): ActivityTransitionResult {
  if (current.locked || current.scope === undefined) {
    return { accepted: false, reason: 'scope-mismatch', state: current };
  }
  const rawSnapshot: HistorySnapshot = isBuiltSnapshot(incoming) ? incoming.snapshot : incoming;
  const nextDiagnostics =
    diagnostics ?? (isBuiltSnapshot(incoming) ? incoming.diagnostics : EMPTY_ACTIVITY_DIAGNOSTICS);

  if (rawSnapshot.scopeKey !== current.scope.key) {
    return { accepted: false, reason: 'scope-mismatch', state: current };
  }
  if (rawSnapshot.generation < current.lastGeneration) {
    return { accepted: false, reason: 'stale-generation', state: current };
  }

  const result = acceptSnapshot(current.snapshot, rawSnapshot);
  if (!result.accepted) {
    return { accepted: false, reason: result.reason, state: current };
  }

  return {
    accepted: true,
    state: {
      ...current,
      snapshot: result.snapshot,
      lastGeneration: Math.max(current.lastGeneration, result.snapshot.generation),
      diagnostics: nextDiagnostics,
    },
  };
}

/**
 * Convenience synchronous transition: switches scope if needed, mints a fresh generation,
 * builds the snapshot through `#1131`'s mappers, and applies it through `acceptSnapshot`.
 */
export function loadActivityIntoState(
  current: ActivityAdapterState,
  input: Omit<BuildActivitySnapshotInput, 'scope'> & { readonly scope: ActivityScopeSpec },
): ActivityTransitionResult {
  const parsed = parseAdapterScope(input.scope);
  if (!parsed.ok) return { accepted: false, reason: parsed.reason, state: current };

  let working = current;
  if (working.locked || working.scope?.key !== parsed.scope.key) {
    const switched = switchActivityScope(working, parsed.scope);
    if (!switched.accepted) return switched;
    working = switched.state;
  }

  const started = beginActivityLoad(working);
  if (!started.ok) return { accepted: false, reason: 'stale-generation', state: current };

  const built = buildActivitySnapshot({
    ...input,
    scope: { ...started.token.scope, generation: started.token.generation },
  });
  if (!built.ok) return { accepted: false, reason: built.reason, state: working };

  return applyActivitySnapshot(started.state, built);
}

/**
 * Executes a deterministic query over the current adapter state via `#1131`'s `applyActivityQuery`.
 * Malformed filter values fail closed with an `issue` code rather than pretending history is empty.
 */
export function queryActivityState(state: ActivityAdapterState, query: ActivityAdapterQuery = {}): QueryResult {
  const rows = state.locked ? [] : state.snapshot.rows;
  if (typeof query !== 'object' || query === null || Array.isArray(query)) {
    return applyActivityQuery(rows, query as unknown as ActivityQuery);
  }

  const directions =
    query.directions !== undefined
      ? query.directions
      : query.direction !== undefined && query.direction !== 'all'
        ? [query.direction]
        : undefined;
  const statuses =
    query.statuses !== undefined
      ? query.statuses
      : query.status !== undefined && query.status !== 'all'
        ? [query.status]
        : undefined;
  const text = query.search !== undefined ? query.search : query.text;

  const activityQuery: ActivityQuery = {
    ...(directions === undefined ? {} : { directions }),
    ...(statuses === undefined ? {} : { statuses }),
    ...(query.assets === undefined ? {} : { assets: query.assets }),
    ...(query.chainIds === undefined ? {} : { chainIds: query.chainIds }),
    ...(query.privacyModes === undefined ? {} : { privacyModes: query.privacyModes }),
    ...(query.dateRange === undefined ? {} : { dateRange: query.dateRange }),
    ...(text === undefined ? {} : { text }),
  };

  const options: QueryOptions = {
    ...(query.sort === undefined ? {} : { order: query.sort }),
    ...(query.limit === undefined ? {} : { maxRows: query.limit }),
    ...(query.dateClock === undefined ? {} : { dateClock: query.dateClock }),
  };

  return applyActivityQuery(rows, activityQuery, options);
}
