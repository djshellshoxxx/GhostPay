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
import type { MessageKey } from '../i18n/catalog';
import { FallbackSpan, SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { subscribeAppLock } from '../lib/appLock';
import { safeText } from '../lib/displayText';
import { usePrivacy } from '../lib/privacyMode';
import {
  ACTIVITY_STATUSES,
  formatActivityTime,
  type ActivityDirection,
  type ActivityKind,
  type ActivityPrivacyMode,
  type ActivityRow,
  type ActivityStatus,
  type ActivityVerification,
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
  readonly label: MessageKey;
  readonly tone: 'ok' | 'warn' | 'neutral';
}

const STATUS_PRESENTATION: Readonly<Record<ActivityStatus, StatusPresentation>> = {
  submitted: { label: 'activityHistory.status.submitted', tone: 'neutral' },
  pending: { label: 'activityHistory.status.pending', tone: 'warn' },
  observed: { label: 'activityHistory.status.observed', tone: 'neutral' },
  unverified: { label: 'activityHistory.status.unverified', tone: 'warn' },
  confirmed: { label: 'activityHistory.status.confirmed', tone: 'ok' },
  finalized: { label: 'activityHistory.status.finalized', tone: 'ok' },
  failed: { label: 'activityHistory.status.failed', tone: 'warn' },
  unknown: { label: 'activityHistory.status.unknown', tone: 'warn' },
  'needs-reconciliation': { label: 'activityHistory.status.reconcile', tone: 'warn' },
};

const VERIFICATION_LABELS: Readonly<Record<ActivityVerification, MessageKey | undefined>> = {
  'verified-at-scan': 'activityHistory.verified',
  'pending-at-scan': 'activityHistory.pending',
  'unverified-at-scan': 'activityHistory.unverified',
  'invalidated-after-reorg': 'activityHistory.invalidated',
  none: undefined,
};

const RESOLUTION_LABELS: Readonly<Record<AttemptResolutionTag, MessageKey>> = {
  unresolved: 'activityHistory.rpc.unresolved',
  'no-hash': 'activityHistory.rpc.noHash',
  'not-found': 'activityHistory.rpc.notFound',
  pending: 'activityHistory.rpc.pending',
  confirmed: 'activityHistory.rpc.confirmed',
  reverted: 'activityHistory.rpc.reverted',
  mismatch: 'activityHistory.rpc.mismatch',
  replaced: 'activityHistory.rpc.replaced',
  'nonce-consumed': 'activityHistory.rpc.consumed',
  'rpc-error': 'activityHistory.rpc.error',
  invalid: 'activityHistory.rpc.invalid',
  ignored: 'activityHistory.rpc.ignored',
};

// Translate complete row headings so a locale can change word order without touching values.
const ENTRY_LABELS: Record<ActivityDirection, Record<ActivityKind, MessageKey>> = {
  incoming: {
    payment: 'activityHistory.entry.incoming.payment',
    approval: 'activityHistory.entry.incoming.approval',
    registry: 'activityHistory.entry.incoming.registry',
    transaction: 'activityHistory.entry.incoming.transaction',
  },
  outgoing: {
    payment: 'activityHistory.entry.outgoing.payment',
    approval: 'activityHistory.entry.outgoing.approval',
    registry: 'activityHistory.entry.outgoing.registry',
    transaction: 'activityHistory.entry.outgoing.transaction',
  },
};

const PRIVACY_MODE_LABELS: Readonly<Record<ActivityPrivacyMode, MessageKey>> = {
  stealth: 'activityHistory.privacy.stealth',
  standard: 'activityHistory.privacy.standard',
  unknown: 'activityHistory.privacy.unknown',
};

const QUERY_ISSUE_MESSAGES: Readonly<Record<QueryIssue, MessageKey>> = {
  'invalid-query': 'activityHistory.query.invalid',
  'text-too-long': 'activityHistory.query.tooLong',
  'invalid-date-range': 'activityHistory.query.date',
  'invalid-options': 'activityHistory.query.options',
  'invalid-rows': 'activityHistory.query.rows',
  'input-too-large': 'activityHistory.query.size',
};

function statusDetail(row: ActivityRow): ReactNode {
  if (row.statusSource.kind === 'reconciliation-evidence') {
    const evidence = VERIFICATION_LABELS[row.verification];
    return <>
      {evidence && <FallbackSpan id={evidence} />}
      {row.provenance === 'imported-history' && <> <FallbackSpan id="activityHistory.imported" /></>}
    </>;
  }
  const id = row.statusSource.reorged ? 'activityHistory.reorged' : RESOLUTION_LABELS[row.statusSource.resolution];
  return <FallbackSpan id={id} />;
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
        <span className="hint"> <FallbackSpan id="activityHistory.characters" /></span>
      )}
    </>
  );
}

function ExactValueDisplay({
  value,
  rowSummaryId,
  exactExpanded,
  onToggleExact,
  label,
}: {
  readonly value: ExactAmountFields;
  readonly rowSummaryId: string;
  readonly exactExpanded: boolean;
  readonly onToggleExact: () => void;
  readonly label: 'activityHistory.exactAmount' | 'activityHistory.exactFee';
}): ReactNode {
  const exactBtnId = useId();
  const tiny = value.compact.startsWith('<');
  const isLossy = value.compactIsLossy;
  const approximate = isLossy && !tiny;
  return (
    <div>
      <span>
        <span dir="ltr">{approximate ? '≈ ' : ''}{value.compact}</span>{' '}
        <bdi dir="auto">{value.symbol}</bdi>
      </span>
      {value.symbolFlagged && (
        <>
          {' '}
          <span className="status-badge" data-tone="warn"><FallbackSpan id="activityHistory.symbol" /></span>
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
            <FallbackSpan id={label} />
          </button>
        </div>
      )}
      {isLossy && exactExpanded && (
        <p className="hint">
          <FallbackSpan id={label} />: <Mono>{value.exact}</Mono> <bdi dir="auto">{value.symbol}</bdi>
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
  if (row.amount.kind === 'exact') {
    return (
      <ExactValueDisplay
        value={row.amount}
        rowSummaryId={rowSummaryId}
        exactExpanded={exactExpanded}
        onToggleExact={onToggleExact}
        label="activityHistory.exactAmount"
      />
    );
  }

  if (row.amount.kind === 'unknown-asset') {
    return (
      <span>
        <Mono>{row.amount.raw}</Mono> <FallbackSpan id="activityHistory.unknownAsset" />
      </span>
    );
  }

  return <FallbackSpan id="activityHistory.amountMissing" />;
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
  if (row.fee.kind === 'exact') {
    return (
      <ExactValueDisplay
        value={row.fee}
        rowSummaryId={rowSummaryId}
        exactExpanded={exactExpanded}
        onToggleExact={onToggleExact}
        label="activityHistory.exactFee"
      />
    );
  }
  return <FallbackSpan id={row.fee.kind === 'not-applicable' ? 'activityHistory.noFee' : 'activityHistory.feeMissing'} />;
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
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const statusInfo = STATUS_PRESENTATION[row.status];
  const timeDisplay = formatActivityTime(row.time, {
    ...(locale === undefined ? {} : { locale }),
    ...(timeZone === undefined ? {} : { timeZone }),
  });
  const chainLabel = findChain(row.chainId)?.name ??
    <FallbackSpan id="activityHistory.chain" values={{ id: String(row.chainId) }} />;

  return (
    <li className="card">
      <article aria-labelledby={summaryId}>
        <div className="status-line">
          <strong id={summaryId}>
            <FallbackSpan id={ENTRY_LABELS[row.direction][row.kind]} values={{ position: String(position) }} />
          </strong>
          <span className="status-badge" data-tone={statusInfo.tone}>
            <FallbackSpan id={statusInfo.label} />
          </span>
        </div>
        <dl className="details">
          <dt>{t('activityHistory.verification')}</dt>
          <dd>{statusDetail(row)}</dd>
          <dt><FallbackSpan id="activityHistory.amount" /></dt>
          <dd>
            <AmountCell
              row={row}
              rowSummaryId={summaryId}
              exactExpanded={exactExpanded}
              onToggleExact={onToggleExact}
            />
          </dd>
          <dt><FallbackSpan id="activityHistory.fee" /></dt>
          <dd>
            <FeeCell
              row={row}
              rowSummaryId={summaryId}
              exactExpanded={feeExactExpanded}
              onToggleExact={onToggleFeeExact}
            />
          </dd>
          <dt>{t('activityHistory.time')}</dt>
          <dd>
            {row.time.kind === 'unknown' ? (
              <FallbackSpan id="activityHistory.clock.unknown" />
            ) : (
              <span>
                <span dir="ltr">{timeDisplay.text}</span>{' '}
                <span className="hint">(<FallbackSpan id={row.time.kind === 'block' ? 'activityHistory.clock.block' : 'activityHistory.clock.recorded'} />)</span>
              </span>
            )}
          </dd>
          <dt>{t('activityHistory.network')}</dt>
          <dd><bdi>{chainLabel}</bdi></dd>
          <dt>{t('activityHistory.privacy')}</dt>
          <dd><FallbackSpan id={PRIVACY_MODE_LABELS[row.privacyMode]} /></dd>
          {row.txRef !== undefined && (
            <>
              <dt>{t('activityHistory.txRef')}</dt>
              <dd>
                <Mono>{row.txRef}</Mono>
              </dd>
            </>
          )}
          {row.invoiceRef !== undefined && (
            <>
              <dt>{t('activityHistory.invoiceRef')}</dt>
              <dd>
                <Mono>{row.invoiceRef}</Mono>
              </dd>
            </>
          )}
          {memo !== undefined && (
            <>
              <dt>{t('activityHistory.memo')}</dt>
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
  const i18n = useI18nOptional();
  const t = i18n?.t ?? SOURCE_TRANSLATOR.t;
  const heading = props.heading ?? t('activityHistory.title');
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
  // Leave invalid initial values for the existing query refusal and Reset filters.
  const selectedLanguage = status !== 'all' && ACTIVITY_STATUSES.includes(status)
    ? i18n?.fallbackLangProps(STATUS_PRESENTATION[status].label)
    : undefined;
  const diagnostics = visibleState.diagnostics;
  const invalidRecordCount = diagnostics.incomingInvalid + diagnostics.outgoingInvalid;
  const hasInvalidInputs =
    invalidRecordCount > 0 || diagnostics.incomingInputInvalid || diagnostics.outgoingInputInvalid;
  const hasExclusions =
    queryResult.excludedUnknownAsset > 0 ||
    queryResult.excludedUnknownTime > 0 ||
    queryResult.excludedOtherClock > 0;

  const liveSummary = isLocked
    ? t('activityHistory.live.locked')
    : loading
      ? t('activityHistory.live.loading')
      : loadFailed
        ? t('activityHistory.live.failed')
        : queryResult.issue !== null
          ? t('activityHistory.live.query')
          : queryResult.emptyKind === 'empty-history'
            ? t('activityHistory.live.empty')
            : queryResult.emptyKind === 'no-matches'
              ? t('activityHistory.live.noMatches')
              : t('activityHistory.live.ready');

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
          <p className="hint"><FallbackSpan id="activityHistory.hidden" /></p>
          {privacy.enabled && privacy.masked && props.masked !== true && (
            <div className="actions">
              <button type="button" className="btn" onClick={privacy.reveal}>
                <FallbackSpan id="activityHistory.reveal" />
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
            <p className="hint">{t('activityHistory.locked')}</p>
          ) : (
            <>
              <div className="row" role="group" aria-label={t('activityHistory.filters')}>
                <Field label={t('activityHistory.direction')}>
                  {(id, describedBy) => (
                    <select
                      id={id}
                      aria-describedby={describedBy}
                      value={direction}
                      onChange={(event) => {
                        setDirection(event.target.value as ActivityDirection | 'all');
                      }}
                    >
                      <option value="all">{t('activityHistory.all')}</option>
                      <option value="incoming">{t('activityHistory.incoming')}</option>
                      <option value="outgoing">{t('activityHistory.outgoing')}</option>
                    </select>
                  )}
                </Field>

                <Field label={t('activityHistory.status')}>
                  {(id, describedBy) => (
                    <select
                      id={id}
                      aria-describedby={describedBy}
                      value={status}
                      {...selectedLanguage}
                      onChange={(event) => {
                        setStatus(event.target.value as ActivityStatus | 'all');
                      }}
                    >
                      <option value="all" lang={i18n?.locale} dir={i18n?.dir}>
                        {t('activityHistory.allStatuses')}
                      </option>
                      {ACTIVITY_STATUSES.map((code) => (
                        <option key={code} value={code} {...i18n?.fallbackLangProps(STATUS_PRESENTATION[code].label)}>
                          {t(STATUS_PRESENTATION[code].label)}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>

                <Field label={t('activityHistory.sort')}>
                  {(id, describedBy) => (
                    <select
                      id={id}
                      aria-describedby={describedBy}
                      value={sort}
                      onChange={(event) => {
                        setSort(event.target.value as 'newest-first' | 'oldest-first');
                      }}
                    >
                      <option value="newest-first">{t('activityHistory.newest')}</option>
                      <option value="oldest-first">{t('activityHistory.oldest')}</option>
                    </select>
                  )}
                </Field>

                <Field
                  label={t('activityHistory.search')}
                  hint={t('activityHistory.searchHint')}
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
                    {t('activityHistory.reset')}
                  </button>
                </div>
              )}

              {loadFailed && (
                <Notice kind="error" title={t('activityHistory.loadTitle')}>
                  <FallbackSpan id="activityHistory.loadError" />
                </Notice>
              )}

              {queryResult.issue !== null && (
                <Notice kind="error" title={t('activityHistory.queryTitle')}>
                  <FallbackSpan id={QUERY_ISSUE_MESSAGES[queryResult.issue]} />
                </Notice>
              )}

              {hasInvalidInputs && (
                <Notice kind="warn" title={t('activityHistory.skippedTitle')}>
                  {invalidRecordCount > 0
                    ? <FallbackSpan id="activityHistory.omitted" values={{ count: String(invalidRecordCount) }} />
                    : <FallbackSpan id="activityHistory.malformed" />}
                </Notice>
              )}

              {diagnostics.snapshotRowLimitExceeded && (
                <Notice kind="warn" title={t('activityHistory.sizeTitle')}>
                  <FallbackSpan id="activityHistory.tooLarge" />
                </Notice>
              )}

              {queryResult.truncated && (
                <Notice kind="info" title={t('activityHistory.truncatedTitle')}>
                  <FallbackSpan id="activityHistory.truncated" values={{
                    shown: String(queryResult.rows.length),
                    matched: String(queryResult.matchedCount),
                    omitted: String(queryResult.truncatedCount),
                  }} />
                </Notice>
              )}

              {hasExclusions && (
                <Notice kind="info" title={t('activityHistory.excludedTitle')}>
                  <ul>
                    {queryResult.excludedUnknownAsset > 0 && (
                      <li>
                        <FallbackSpan id="activityHistory.excludedAsset" values={{ count: String(queryResult.excludedUnknownAsset) }} />
                      </li>
                    )}
                    {queryResult.excludedUnknownTime > 0 && (
                      <li>
                        <FallbackSpan id="activityHistory.excludedTime" values={{ count: String(queryResult.excludedUnknownTime) }} />
                      </li>
                    )}
                    {queryResult.excludedOtherClock > 0 && (
                      <li>
                        <FallbackSpan id="activityHistory.excludedClock" values={{ count: String(queryResult.excludedOtherClock) }} />
                      </li>
                    )}
                  </ul>
                </Notice>
              )}

              {loading && <p className="hint">{t('activityHistory.loading')}</p>}

              {!loading && queryResult.issue === null && queryResult.emptyKind === 'empty-history' && (
                <p className="hint">{t('activityHistory.empty')}</p>
              )}

              {!loading && queryResult.issue === null && queryResult.emptyKind === 'no-matches' && (
                <p className="hint">{t('activityHistory.noMatches')}</p>
              )}

              {queryResult.rows.length > 0 && (
                <ul className="matches" aria-label={t('activityHistory.entries')}>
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

// i18n-use: activityHistory.hidden activityHistory.reveal activityHistory.status.submitted
// i18n-use: activityHistory.status.pending activityHistory.status.observed activityHistory.status.unverified
// i18n-use: activityHistory.status.confirmed activityHistory.status.finalized activityHistory.status.failed
// i18n-use: activityHistory.status.unknown activityHistory.status.reconcile activityHistory.verified
// i18n-use: activityHistory.pending activityHistory.unverified activityHistory.invalidated
// i18n-use: activityHistory.imported activityHistory.reorged activityHistory.rpc.unresolved
// i18n-use: activityHistory.rpc.noHash activityHistory.rpc.notFound activityHistory.rpc.pending
// i18n-use: activityHistory.rpc.confirmed activityHistory.rpc.reverted activityHistory.rpc.mismatch
// i18n-use: activityHistory.rpc.replaced activityHistory.rpc.consumed activityHistory.rpc.error
// i18n-use: activityHistory.rpc.invalid activityHistory.rpc.ignored activityHistory.privacy.stealth
// i18n-use: activityHistory.privacy.standard activityHistory.privacy.unknown activityHistory.query.invalid
// i18n-use: activityHistory.query.tooLong activityHistory.query.date activityHistory.query.options
// i18n-use: activityHistory.query.rows activityHistory.query.size activityHistory.characters
// i18n-use: activityHistory.symbol activityHistory.exactAmount activityHistory.exactFee
// i18n-use: activityHistory.unknownAsset activityHistory.amountMissing activityHistory.feeMissing
// i18n-use: activityHistory.noFee activityHistory.clock.block activityHistory.clock.recorded
// i18n-use: activityHistory.clock.unknown activityHistory.loadError activityHistory.omitted
// i18n-use: activityHistory.malformed activityHistory.tooLarge activityHistory.truncated
// i18n-use: activityHistory.excludedAsset activityHistory.excludedTime activityHistory.excludedClock
// i18n-use: activityHistory.entry.incoming.payment activityHistory.entry.incoming.approval activityHistory.entry.incoming.registry
// i18n-use: activityHistory.entry.incoming.transaction activityHistory.entry.outgoing.payment activityHistory.entry.outgoing.approval
// i18n-use: activityHistory.entry.outgoing.registry activityHistory.entry.outgoing.transaction
// i18n-use: activityHistory.amount activityHistory.fee activityHistory.chain
