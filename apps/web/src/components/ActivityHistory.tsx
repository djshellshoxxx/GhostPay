/**
 * Accessible, privacy-masked individual activity history view over `#1131`'s presentation layer.
 *
 * Scope compliance (`STOP_WORK_20261125.md`):
 * - Strictly individual payment & wallet-attempt history — zero stopped F04 merchant dashboard analytics,
 *   aggregate totals/KPIs, revenue charts, fiat conversions, or CSV ledger exports.
 *
 * Privacy compliance (`#286`):
 * - Wraps all sensitive content inside `SensitiveContent` (+ optional caller mask via `PrivacyBoundary`).
 * - When masked, ZERO digits, addresses, hashes, amounts, counts, or memos appear in the DOM, attributes,
 *   accessibility tree, or live regions.
 * - Deliberate reveal only via the existing `PrivacyMode` reveal control (never silently unmasked).
 * - Never renders amounts, hashes, addresses, or memos inside `role="status"`, `role="alert"`, or `aria-live`.
 * - Immediately discards rows and rejects late async snapshots on account/chain switch, lock prop, or `appLock`.
 * - Zero network egress, zero background RPC lookups, zero persistent storage writes.
 */
import { findChain } from '@ghostpay/chain-adapters';
import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { subscribeAppLock } from '../lib/appLock';
import { safeText } from '../lib/displayText';
import { usePrivacy } from '../lib/privacyMode';
import {
  ACTIVITY_STATUSES,
  describeAmount,
  describeFee,
  formatActivityTime,
  type ActivityDirection,
  type ActivityKind,
  type ActivityPrivacyMode,
  type ActivityRow,
  type ActivityStatus,
  type ActivityVerification,
  type AmountDisplay,
  type AssetResolver,
  type AttemptResolutionTag,
  type ExactAmountFields,
  type QueryIssue,
} from '../lib/activity';
import {
  applyActivitySnapshot,
  beginActivityLoad,
  buildActivitySnapshot,
  createLockedActivityState,
  loadActivityIntoState,
  lockActivityState,
  parseAdapterScope,
  queryActivityState,
  switchActivityScope,
  type ActivityAdapterQuery,
  type ActivityAdapterState,
  type ActivityLoadToken,
  type ActivityResolutionSource,
  type ActivityScopeSpec,
} from '../lib/activityAdapter';
import { Field, Mono, Notice } from './Common';
import { PrivacyBoundary, SensitiveContent } from './SensitiveContent';

const DEFAULT_DISPLAY_LIMIT = 200;

export interface ActivityAsyncLoadPayload {
  readonly incomingRecords?: readonly unknown[] | undefined;
  readonly outgoingAttempts?: readonly unknown[] | undefined;
  readonly attemptResolutions?: ActivityResolutionSource | undefined;
  readonly verifiedFinalTx?: ReadonlySet<string> | undefined;
}

export type ActivityMemoSource = ReadonlyMap<string, string> | Readonly<Record<string, string>>;

export interface ActivityHistoryProps {
  /** Active account/seller/chain scope. Omitting or locking clears displayed rows immediately. */
  readonly scope?: ActivityScopeSpec | undefined;
  /** Explicitly locks the view, immediately clearing displayed rows and rejecting late async loads. */
  readonly locked?: boolean | undefined;
  /** Seller incoming records from encrypted reconciliation vault / ledger. */
  readonly incomingRecords?: readonly unknown[] | undefined;
  /** Payer outgoing wallet attempts from the local attempt journal. */
  readonly outgoingAttempts?: readonly unknown[] | undefined;
  /** Optional RPC attempt resolutions keyed by attempt id. Never queried automatically here. */
  readonly attemptResolutions?: ActivityResolutionSource | undefined;
  /** Optional explicit verified-finality set (never fabricated). */
  readonly verifiedFinalTx?: ReadonlySet<string> | undefined;
  /** Optional asset resolver override (defaults to chain/token registry). */
  readonly assets?: AssetResolver | undefined;
  /** Optional async loader guarded by `#1131` generation & scope checks. */
  readonly loadSnapshot?: ((token: ActivityLoadToken) => Promise<ActivityAsyncLoadPayload>) | undefined;
  /** Optional untrusted memos keyed by row id, sourceId, or invoiceRef. Isolated in `<bdi dir="auto">`. */
  readonly memos?: ActivityMemoSource | undefined;
  /** Optional initial query filters. */
  readonly initialQuery?: ActivityAdapterQuery | undefined;
  /** Optional external query override; malformed values trigger visible refusal instead of empty history. */
  readonly queryOverride?: ActivityAdapterQuery | undefined;
  /** Maximum rows rendered per query (defaults to 200). */
  readonly limit?: number | undefined;
  /** Optional BCP 47 locale forwarded to `formatActivityTime` (omitted = deterministic UTC). */
  readonly locale?: string | undefined;
  /** Optional IANA timezone forwarded to `formatActivityTime` when `locale` is set. */
  readonly timeZone?: string | undefined;
  /** Additional masking control; global `PrivacyMode` masking always takes precedence. */
  readonly masked?: boolean | undefined;
  /** Section heading (defaults to "Activity history"). Keep value-free for privacy mode. */
  readonly heading?: string | undefined;
}

interface StatusPresentation {
  readonly label: string;
  readonly tone: 'ok' | 'warn' | 'neutral';
}

const STATUS_PRESENTATION: Readonly<Record<ActivityStatus, StatusPresentation>> = {
  submitted: { label: 'Submitted (unobserved)', tone: 'neutral' },
  pending: { label: 'Pending confirmation', tone: 'warn' },
  observed: { label: 'Observed at scan', tone: 'neutral' },
  unverified: { label: 'Unverified observation', tone: 'warn' },
  confirmed: { label: 'Confirmed on chain', tone: 'ok' },
  finalized: { label: 'Finalized (verified)', tone: 'ok' },
  failed: { label: 'Failed (reverted)', tone: 'warn' },
  unknown: { label: 'Status unknown', tone: 'warn' },
  'needs-reconciliation': { label: 'Needs reconciliation', tone: 'warn' },
};

const VERIFICATION_LABELS: Readonly<Record<ActivityVerification, string>> = {
  'verified-at-scan': 'Verified at scan',
  'pending-at-scan': 'Pending at scan',
  'unverified-at-scan': 'Unverified at scan — re-scan before relying on it',
  'invalidated-after-reorg': 'Invalidated after reorg — re-verify before relying on it',
  none: '',
};

const RESOLUTION_LABELS: Readonly<Record<AttemptResolutionTag, string>> = {
  unresolved: 'Not checked on RPC',
  'no-hash': 'No transaction hash returned by wallet',
  'not-found': 'Not found on RPC (outcome uncertain)',
  pending: 'Visible on RPC, awaiting confirmation',
  confirmed: 'Canonical receipt observed on RPC',
  reverted: 'Canonical receipt reverted on chain',
  mismatch: 'RPC transaction differs from recorded call',
  replaced: 'Replaced by another transaction on this nonce',
  'nonce-consumed': 'Account nonce consumed without known replacement',
  'rpc-error': 'RPC check unavailable (outcome uncertain)',
  invalid: 'RPC resolution answer unusable (outcome uncertain)',
  ignored: 'Resolution contradicted attempt record (outcome uncertain)',
};

const KIND_LABELS: Readonly<Record<ActivityKind, string>> = {
  payment: 'payment',
  approval: 'approval',
  registry: 'registry update',
  transaction: 'transaction',
};

const PRIVACY_MODE_LABELS: Readonly<Record<ActivityPrivacyMode, string>> = {
  stealth: 'Stealth address',
  standard: 'Standard address',
  unknown: 'Not recorded',
};

const QUERY_ISSUE_MESSAGES: Readonly<Record<QueryIssue, string>> = {
  'invalid-query': 'One or more activity filter values are invalid. Reset filters to view history.',
  'text-too-long': 'Search text exceeds the maximum allowed length. Enter a shorter transaction hash or invoice digest.',
  'invalid-date-range': 'The selected date range is invalid.',
  'invalid-options': 'Activity display options are invalid.',
  'invalid-rows': 'Activity entries could not be validated.',
  'input-too-large': 'Activity history exceeds the maximum supported size for a single query.',
};

function statusDetailText(row: ActivityRow): string {
  if (row.statusSource.kind === 'reconciliation-evidence') {
    const base = VERIFICATION_LABELS[row.verification];
    return row.provenance === 'imported-history' ? `${base} (imported history)` : base;
  }
  if (row.statusSource.reorged) {
    return 'Reorged — earlier receipt block is no longer canonical';
  }
  return RESOLUTION_LABELS[row.statusSource.resolution];
}

function lookupMemo(memos: ActivityMemoSource | undefined, row: ActivityRow): string | undefined {
  if (memos === undefined) return undefined;
  const keys = row.invoiceRef === undefined ? [row.id, row.sourceId] : [row.id, row.sourceId, row.invoiceRef];
  if (memos instanceof Map) {
    for (const key of keys) {
      const value: unknown = Map.prototype.get.call(memos, key);
      if (typeof value === 'string' && value.length > 0) return value;
    }
    return undefined;
  }
  const record = memos as Readonly<Record<string, unknown>>;
  for (const key of keys) {
    if (Object.hasOwn(record, key)) {
      const value = record[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
  }
  return undefined;
}

function IsolatedMemo({ raw }: { readonly raw: string }): ReactNode {
  const sanitized = safeText(raw);
  if (sanitized.text === '') return null;
  return (
    <>
      <span className="wrap">
        {sanitized.text.split('\n').map((line, index) => (
          <Fragment key={index}>
            {index > 0 && '\n'}
            <bdi dir="auto">{line}</bdi>
          </Fragment>
        ))}
      </span>
      {sanitized.flagged && (
        <span className="hint"> Special or mixed-script characters made visible.</span>
      )}
    </>
  );
}

function ExactValueDisplay({
  value,
  display,
  rowSummaryId,
  exactExpanded,
  onToggleExact,
  buttonLabel,
  exactPrefix,
}: {
  readonly value: ExactAmountFields;
  readonly display: AmountDisplay;
  readonly rowSummaryId: string;
  readonly exactExpanded: boolean;
  readonly onToggleExact: () => void;
  readonly buttonLabel: string;
  readonly exactPrefix: string;
}): ReactNode {
  const exactBtnId = useId();
  const tiny = value.compact.startsWith('<');
  const approximate = !display.masked && display.isLossy && !tiny;
  const isLossy = !display.masked && display.isLossy;
  return (
    <div>
      <span>
        {approximate ? '≈ ' : ''}
        <span dir="ltr">{value.compact}</span>{' '}
        <bdi dir="auto">{value.symbol}</bdi>
      </span>
      {value.symbolFlagged && (
        <>
          {' '}
          <span className="status-badge" data-tone="warn">Untrusted symbol</span>
        </>
      )}
      {isLossy && (
        <div className="actions">
          <button
            type="button"
            className="btn"
            id={exactBtnId}
            aria-expanded={exactExpanded}
            aria-labelledby={`${exactBtnId} ${rowSummaryId}`}
            onClick={onToggleExact}
          >
            {buttonLabel}
          </button>
        </div>
      )}
      {isLossy && exactExpanded && (
        <p className="hint">
          {exactPrefix}: <Mono>{value.exact}</Mono> <bdi dir="auto">{value.symbol}</bdi>
        </p>
      )}
    </div>
  );
}

function AmountCell({
  row,
  rowSummaryId,
  exactExpanded,
  onToggleExact,
}: {
  readonly row: ActivityRow;
  readonly rowSummaryId: string;
  readonly exactExpanded: boolean;
  readonly onToggleExact: () => void;
}): ReactNode {
  const display = describeAmount(row.amount, { masked: false });

  if (row.amount.kind === 'exact') {
    return (
      <ExactValueDisplay
        value={row.amount}
        display={display}
        rowSummaryId={rowSummaryId}
        exactExpanded={exactExpanded}
        onToggleExact={onToggleExact}
        buttonLabel="Exact amount"
        exactPrefix="Exact amount"
      />
    );
  }

  if (row.amount.kind === 'unknown-asset') {
    return (
      <span>
        <Mono>{row.amount.raw}</Mono> base units (asset not recognised)
      </span>
    );
  }

  return <span>{display.text}</span>;
}

function FeeCell({
  row,
  rowSummaryId,
  exactExpanded,
  onToggleExact,
}: {
  readonly row: ActivityRow;
  readonly rowSummaryId: string;
  readonly exactExpanded: boolean;
  readonly onToggleExact: () => void;
}): ReactNode {
  const display = describeFee(row.fee, { masked: false });
  if (row.fee.kind === 'exact') {
    return (
      <ExactValueDisplay
        value={row.fee}
        display={display}
        rowSummaryId={rowSummaryId}
        exactExpanded={exactExpanded}
        onToggleExact={onToggleExact}
        buttonLabel="Exact fee"
        exactPrefix="Exact fee"
      />
    );
  }
  return <span>{display.text}</span>;
}

function ActivityRowItem({
  row,
  position,
  memo,
  locale,
  timeZone,
  exactExpanded,
  onToggleExact,
  feeExactExpanded,
  onToggleFeeExact,
}: {
  readonly row: ActivityRow;
  readonly position: number;
  readonly memo: string | undefined;
  readonly locale: string | undefined;
  readonly timeZone: string | undefined;
  readonly exactExpanded: boolean;
  readonly onToggleExact: () => void;
  readonly feeExactExpanded: boolean;
  readonly onToggleFeeExact: () => void;
}): ReactNode {
  const summaryId = useId();
  const directionLabel = row.direction === 'incoming' ? 'Incoming' : 'Outgoing';
  const kindLabel = KIND_LABELS[row.kind];
  const statusInfo = STATUS_PRESENTATION[row.status];
  const detail = statusDetailText(row);
  const timeDisplay = formatActivityTime(row.time, {
    ...(locale === undefined ? {} : { locale }),
    ...(timeZone === undefined ? {} : { timeZone }),
  });
  const chainLabel = findChain(row.chainId)?.name ?? `Chain ${String(row.chainId)}`;

  return (
    <li className="card">
      <article aria-labelledby={summaryId}>
        <div className="status-line">
          <strong id={summaryId}>
            Entry {String(position)} — {directionLabel} {kindLabel}
          </strong>
          <span className="status-badge" data-tone={statusInfo.tone}>
            {statusInfo.label}
          </span>
        </div>
        <dl className="details">
          <dt>Verification</dt>
          <dd>{detail}</dd>
          <dt>Amount</dt>
          <dd>
            <AmountCell
              row={row}
              rowSummaryId={summaryId}
              exactExpanded={exactExpanded}
              onToggleExact={onToggleExact}
            />
          </dd>
          <dt>Fee</dt>
          <dd>
            <FeeCell
              row={row}
              rowSummaryId={summaryId}
              exactExpanded={feeExactExpanded}
              onToggleExact={onToggleFeeExact}
            />
          </dd>
          <dt>Time</dt>
          <dd>
            {row.time.kind === 'unknown' ? (
              <span>{timeDisplay.clockLabel}</span>
            ) : (
              <span>
                <span dir="ltr">{timeDisplay.text}</span>{' '}
                <span className="hint">({timeDisplay.clockLabel})</span>
              </span>
            )}
          </dd>
          <dt>Network</dt>
          <dd>{chainLabel}</dd>
          <dt>Privacy mode</dt>
          <dd>{PRIVACY_MODE_LABELS[row.privacyMode]}</dd>
          {row.txRef !== undefined && (
            <>
              <dt>Transaction reference</dt>
              <dd>
                <Mono>{row.txRef}</Mono>
              </dd>
            </>
          )}
          {row.invoiceRef !== undefined && (
            <>
              <dt>Invoice reference</dt>
              <dd>
                <Mono>{row.invoiceRef}</Mono>
              </dd>
            </>
          )}
          {memo !== undefined && (
            <>
              <dt>Memo</dt>
              <dd>
                <IsolatedMemo raw={memo} />
              </dd>
            </>
          )}
        </dl>
      </article>
    </li>
  );
}

export function ActivityHistory(props: ActivityHistoryProps): ReactNode {
  const privacy = usePrivacy();
  const heading = props.heading ?? 'Activity history';
  const effectiveMasked = privacy.masked || props.masked === true;

  const [direction, setDirection] = useState<ActivityDirection | 'all'>(props.initialQuery?.direction ?? 'all');
  const [status, setStatus] = useState<ActivityStatus | 'all'>(props.initialQuery?.status ?? 'all');
  const [sort, setSort] = useState<'newest-first' | 'oldest-first'>(props.initialQuery?.sort ?? 'newest-first');
  const [search, setSearch] = useState<string>(props.initialQuery?.search ?? props.initialQuery?.text ?? '');
  const [expandedExactIds, setExpandedExactIds] = useState<ReadonlySet<string>>(() => new Set());
  const [lockedBySignal, setLockedBySignal] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  const stateRef = useRef<ActivityAdapterState>(createLockedActivityState(0));
  const [adapterState, setAdapterState] = useState<ActivityAdapterState>(stateRef.current);
  const prevLockedPropRef = useRef<boolean | undefined>(props.locked);
  const prevScopeKeyRef = useRef<string | undefined>(undefined);
  const prevIdentityKeyRef = useRef<string | undefined>(undefined);
  const mountedRef = useRef(true);

  const parsedScope = useMemo(
    () => (props.scope === undefined ? undefined : parseAdapterScope(props.scope)),
    [props.scope],
  );
  const activeScope = parsedScope?.ok ? parsedScope.scope : undefined;
  const activeScopeKey = activeScope?.key;
  const activeIdentityKey =
    activeScope === undefined ? undefined : `${activeScope.sellerKeyId ?? ''}|${activeScope.account ?? ''}`;
  const activeScopeRef = useRef(activeScope);
  activeScopeRef.current = activeScope;

  // Reset app-lock override only on explicit locked: true -> false or when switching to a distinct account/seller identity
  // (never on a chain-only switch of the same locked account).
  const unlockedByProp = prevLockedPropRef.current === true && props.locked !== true;
  const unlockedByIdentitySwitch =
    prevIdentityKeyRef.current !== undefined &&
    activeIdentityKey !== undefined &&
    prevIdentityKeyRef.current !== activeIdentityKey &&
    props.locked !== true;
  const effectiveSignalLocked = lockedBySignal && !unlockedByProp && !unlockedByIdentitySwitch;
  const isLocked = props.locked === true || effectiveSignalLocked || activeScope === undefined;

  // Subscribe to global appLock signal so vault lock immediately discards rows and clears local search state.
  useLayoutEffect(() => {
    mountedRef.current = true;
    const unsubscribe = subscribeAppLock(() => {
      const lockedNext = lockActivityState(stateRef.current);
      if (lockedNext.accepted) {
        stateRef.current = lockedNext.state;
        setAdapterState(lockedNext.state);
      }
      setLockedBySignal(true);
      setLoading(false);
      setLoadFailed(false);
      setSearch('');
      setExpandedExactIds(new Set());
    });
    return () => {
      mountedRef.current = false;
      unsubscribe();
    };
  }, []);

  // Synchronize scope switches, lock transitions, synchronous snapshots, and generation-guarded async loads.
  useLayoutEffect(() => {
    const scopeDidChange = prevScopeKeyRef.current !== activeScopeKey;
    const propDidUnlock = prevLockedPropRef.current === true && props.locked !== true;
    const identityDidUnlock =
      prevIdentityKeyRef.current !== undefined &&
      activeIdentityKey !== undefined &&
      prevIdentityKeyRef.current !== activeIdentityKey &&
      props.locked !== true;
    prevScopeKeyRef.current = activeScopeKey;
    prevIdentityKeyRef.current = activeIdentityKey;
    prevLockedPropRef.current = props.locked;

    if (scopeDidChange || propDidUnlock) {
      setSearch('');
      setExpandedExactIds(new Set());
    }
    if (propDidUnlock || identityDidUnlock) {
      setLockedBySignal(false);
    }

    const currentScope = activeScopeRef.current;
    if (isLocked || currentScope === undefined) {
      if (!stateRef.current.locked) {
        const lockedNext = lockActivityState(stateRef.current);
        if (lockedNext.accepted) {
          stateRef.current = lockedNext.state;
          setAdapterState(lockedNext.state);
        }
      }
      setSearch('');
      setLoading(false);
      setLoadFailed(false);
      return;
    }

    if (props.loadSnapshot !== undefined) {
      let working = stateRef.current;
      if (working.locked || working.scope?.key !== currentScope.key) {
        const switched = switchActivityScope(working, currentScope);
        if (!switched.accepted) return;
        working = switched.state;
      }
      const started = beginActivityLoad(working);
      if (!started.ok) return;
      stateRef.current = started.state;
      setAdapterState(started.state);
      setLoading(true);
      setLoadFailed(false);

      const { token } = started;
      const loader = props.loadSnapshot;
      const assets = props.assets;
      const fallbackResolutions = props.attemptResolutions;
      const fallbackFinalTx = props.verifiedFinalTx;

      void loader(token)
        .then((payload) => {
          if (!mountedRef.current) return;
          const built = buildActivitySnapshot({
            scope: { ...token.scope, generation: token.generation },
            incomingRecords: payload.incomingRecords,
            outgoingAttempts: payload.outgoingAttempts,
            attemptResolutions: payload.attemptResolutions ?? fallbackResolutions,
            verifiedFinalTx: payload.verifiedFinalTx ?? fallbackFinalTx,
            assets,
          });
          if (!built.ok) return;
          const applied = applyActivitySnapshot(stateRef.current, built);
          if (applied.accepted) {
            stateRef.current = applied.state;
            setAdapterState(applied.state);
            setLoading(false);
          }
        })
        .catch(() => {
          if (!mountedRef.current) return;
          if (stateRef.current.lastGeneration === token.generation && !stateRef.current.locked) {
            setLoading(false);
            setLoadFailed(true);
          }
        });
      return;
    }

    // Synchronous input mode
    const loaded = loadActivityIntoState(stateRef.current, {
      scope: currentScope,
      incomingRecords: props.incomingRecords,
      outgoingAttempts: props.outgoingAttempts,
      attemptResolutions: props.attemptResolutions,
      verifiedFinalTx: props.verifiedFinalTx,
      assets: props.assets,
    });
    if (loaded.accepted) {
      stateRef.current = loaded.state;
      setAdapterState(loaded.state);
    }
    setLoading(false);
    setLoadFailed(false);
  }, [
    activeIdentityKey,
    activeScopeKey,
    isLocked,
    props.assets,
    props.attemptResolutions,
    props.incomingRecords,
    props.loadSnapshot,
    props.locked,
    props.outgoingAttempts,
    props.verifiedFinalTx,
  ]);

  // Never display rows from a prior scope even during the render frame before layout effects settle.
  const visibleState: ActivityAdapterState =
    isLocked || adapterState.locked || adapterState.snapshot.scopeKey !== activeScopeKey
      ? createLockedActivityState(adapterState.lastGeneration)
      : adapterState;

  const effectiveLimit = props.limit ?? DEFAULT_DISPLAY_LIMIT;
  const effectiveQuery: ActivityAdapterQuery = useMemo(() => {
    const interactive: ActivityAdapterQuery = {
      direction,
      status,
      ...(props.queryOverride?.text !== undefined && props.queryOverride.search === undefined ? {} : { search }),
      sort,
      limit: effectiveLimit,
    };
    return props.queryOverride === undefined
      ? interactive
      : { ...interactive, ...props.queryOverride };
  }, [direction, effectiveLimit, props.queryOverride, search, sort, status]);

  const queryResult = useMemo(
    () => queryActivityState(visibleState, effectiveQuery),
    [effectiveQuery, visibleState],
  );

  const hasInteractiveFilters =
    direction !== 'all' || status !== 'all' || sort !== 'newest-first' || search !== '';
  const diagnostics = visibleState.diagnostics;
  const invalidRecordCount = diagnostics.incomingInvalid + diagnostics.outgoingInvalid;
  const hasInvalidInputs =
    invalidRecordCount > 0 || diagnostics.incomingInputInvalid || diagnostics.outgoingInputInvalid;
  const hasExclusions =
    queryResult.excludedUnknownAsset > 0 ||
    queryResult.excludedUnknownTime > 0 ||
    queryResult.excludedOtherClock > 0;

  const liveSummary = isLocked
    ? 'Activity history is locked.'
    : loading
      ? 'Loading activity history.'
      : loadFailed
        ? 'Activity history could not be loaded.'
        : queryResult.issue !== null
          ? 'Activity query could not be run.'
          : queryResult.emptyKind === 'empty-history'
            ? 'No activity recorded.'
            : queryResult.emptyKind === 'no-matches'
              ? 'No matching activity entries.'
              : 'Activity history ready.';

  const toggleExact = (rowId: string): void => {
    setExpandedExactIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });
  };

  const resetFilters = (): void => {
    setDirection('all');
    setStatus('all');
    setSort('newest-first');
    setSearch('');
  };

  return (
    <section className="panel" aria-label={heading}>
      <h2>{heading}</h2>
      {effectiveMasked && (
        <div>
          <p className="hint">Activity details are hidden while privacy mode is on.</p>
          {privacy.enabled && privacy.masked && props.masked !== true && (
            <div className="actions">
              <button type="button" className="btn" onClick={privacy.reveal}>
                Reveal activity details
              </button>
            </div>
          )}
        </div>
      )}
      <SensitiveContent>
        <PrivacyBoundary hidden={props.masked === true}>
          {/* Value-free screen-reader status announcement: never contains amounts, hashes, addresses, or memos. */}
          <p className="sr-only" role="status">
            {liveSummary}
          </p>

          {isLocked ? (
            <p className="hint">Activity history is locked or no active account scope is selected.</p>
          ) : (
            <>
              <div className="row" role="group" aria-label="Activity filters">
                <Field label="Direction">
                  {(id, describedBy) => (
                    <select
                      id={id}
                      aria-describedby={describedBy}
                      value={direction}
                      onChange={(event) => {
                        setDirection(event.target.value as ActivityDirection | 'all');
                      }}
                    >
                      <option value="all">All</option>
                      <option value="incoming">Incoming</option>
                      <option value="outgoing">Outgoing</option>
                    </select>
                  )}
                </Field>

                <Field label="Status">
                  {(id, describedBy) => (
                    <select
                      id={id}
                      aria-describedby={describedBy}
                      value={status}
                      onChange={(event) => {
                        setStatus(event.target.value as ActivityStatus | 'all');
                      }}
                    >
                      <option value="all">All statuses</option>
                      {ACTIVITY_STATUSES.map((code) => (
                        <option key={code} value={code}>
                          {STATUS_PRESENTATION[code].label}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>

                <Field label="Sort order">
                  {(id, describedBy) => (
                    <select
                      id={id}
                      aria-describedby={describedBy}
                      value={sort}
                      onChange={(event) => {
                        setSort(event.target.value as 'newest-first' | 'oldest-first');
                      }}
                    >
                      <option value="newest-first">Newest first</option>
                      <option value="oldest-first">Oldest first</option>
                    </select>
                  )}
                </Field>

                <Field
                  label="Search by transaction hash or invoice digest"
                  hint="Matches a hex substring (with or without 0x)."
                >
                  {(id, describedBy) => (
                    <input
                      id={id}
                      type="search"
                      dir="ltr"
                      autoComplete="off"
                      spellCheck={false}
                      aria-describedby={describedBy}
                      value={search}
                      onChange={(event) => {
                        setSearch(event.target.value);
                      }}
                    />
                  )}
                </Field>
              </div>

              {hasInteractiveFilters && (
                <div className="actions">
                  <button type="button" className="btn" onClick={resetFilters}>
                    Reset filters
                  </button>
                </div>
              )}

              {loadFailed && (
                <Notice kind="error" title="Unable to load activity">
                  Local activity data could not be loaded for this scope.
                </Notice>
              )}

              {queryResult.issue !== null && (
                <Notice kind="error" title="Query refused">
                  {QUERY_ISSUE_MESSAGES[queryResult.issue]}
                </Notice>
              )}

              {hasInvalidInputs && (
                <Notice kind="warn" title="Unreadable or invalid records skipped">
                  {invalidRecordCount > 0
                    ? `${String(invalidRecordCount)} local record(s) failed validation and were omitted. Source records were not modified.`
                    : 'An activity input list was malformed and could not be read.'}
                </Notice>
              )}

              {diagnostics.snapshotRowLimitExceeded && (
                <Notice kind="warn" title="Activity snapshot limit exceeded">
                  Local records exceeded the maximum snapshot bound for one view.
                </Notice>
              )}

              {queryResult.truncated && (
                <Notice kind="info" title="List truncated">
                  Showing {String(queryResult.rows.length)} of {String(queryResult.matchedCount)} matching entries (
                  {String(queryResult.truncatedCount)} omitted by display limit).
                </Notice>
              )}

              {hasExclusions && (
                <Notice kind="info" title="Entries excluded by missing metadata">
                  <ul>
                    {queryResult.excludedUnknownAsset > 0 && (
                      <li>
                        {String(queryResult.excludedUnknownAsset)} matching entries have no recorded asset and were
                        excluded by the asset filter.
                      </li>
                    )}
                    {queryResult.excludedUnknownTime > 0 && (
                      <li>
                        {String(queryResult.excludedUnknownTime)} matching entries have no recorded time and were
                        excluded by the date range filter.
                      </li>
                    )}
                    {queryResult.excludedOtherClock > 0 && (
                      <li>
                        {String(queryResult.excludedOtherClock)} matching entries use a different clock and were
                        excluded by the date clock filter.
                      </li>
                    )}
                  </ul>
                </Notice>
              )}

              {loading && <p className="hint">Loading activity entries…</p>}

              {!loading && queryResult.issue === null && queryResult.emptyKind === 'empty-history' && (
                <p className="hint">No activity recorded for this scope yet.</p>
              )}

              {!loading && queryResult.issue === null && queryResult.emptyKind === 'no-matches' && (
                <p className="hint">No activity entries match the current filters.</p>
              )}

              {queryResult.rows.length > 0 && (
                <ul className="matches" aria-label="Activity entries">
                  {queryResult.rows.map((row, index) => (
                    <ActivityRowItem
                      key={row.id}
                      row={row}
                      position={index + 1}
                      memo={lookupMemo(props.memos, row)}
                      locale={props.locale}
                      timeZone={props.timeZone}
                      exactExpanded={expandedExactIds.has(row.id)}
                      onToggleExact={() => {
                        toggleExact(row.id);
                      }}
                      feeExactExpanded={expandedExactIds.has(`fee:${row.id}`)}
                      onToggleFeeExact={() => {
                        toggleExact(`fee:${row.id}`);
                      }}
                    />
                  ))}
                </ul>
              )}
            </>
          )}
        </PrivacyBoundary>
      </SensitiveContent>
    </section>
  );
}
