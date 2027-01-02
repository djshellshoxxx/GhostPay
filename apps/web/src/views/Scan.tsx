import { findChain, manifestDigest, tokensForChain, verifyClaimedPayment, withSignal, type RpcClient } from '@ghostpay/chain-adapters';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { Field, Mono, Notice } from '../components/Common';
import { isNeedsRpcMessage, NeedsRpcNotice } from '../components/NeedsRpcNotice';
import { StealthExportArchive } from '../components/StealthExportArchive';
import { StealthExportPayment } from '../components/StealthExportPayment';
import type { ExportRpc } from '../lib/paymentKeyExport';
import { loadEffectiveSettings, sameRpcUrl, SETTINGS_KEY } from '../lib/settings';
import { ReceiptPanel } from '../components/ReceiptPanel';
import { ReconciliationLedger } from '../components/ReconciliationLedger';
import { useManifest } from '../components/Disclosure';
import { NO_SECONDARY, verifyManifestState } from '../lib/manifest';
import { formatUnits } from '../lib/format';
import { UserFacingError, displayMessage, captureUserMessage, type DisplayMessage } from '../lib/errors';
import { assertSameNetwork, checkpointKeyId, runScan, type ScanMatch, type ScanProgress } from '../lib/scanClient';
import { scanContacts } from '../lib/scanContacts';
import { routerDeploymentBlock } from '../lib/scanStart';
import { scanOutcome } from '../lib/scanOutcome';
import { placeScanMatch, sharedRouterAddresses } from '../lib/scanMatches';
import { browserStorage, createWindowedScanClient, describeScanDisclosureMessages, guardScanClient, isScanRouteChanged, loadScanPrivacy, openScanClients, openSettingsScanRpc, planScan, SCAN_PRIVACY_KEY, SCAN_ROUTE_CHANGED } from '../lib/scanPrivacy';
import { PRIVACY_TRANSFER_WINDOW_BLOCKS, loadScanLanes, SCAN_LANES_KEY, type AnonymitySet } from '../lib/scanSpam';
import { useServices } from '../lib/services';
import { captureSessionGuard, revealViewingKey, subscribeSession, type SessionPublic } from '../lib/session';
import { recordFromObservedMatch } from '../lib/reconciliationLedger';
import { createCurrentReconciliationVault } from '../lib/reconciliationVault';
import { subscribeAppLock } from '../lib/appLock';
import { fitPrivateScanState, PRIVATE_SCAN_MAX_MATCHES, PRIVATE_SCAN_MAX_ROUTER_ONLY, ScanStateError, type PrivateScanScope, type PrivateScanState, type PrivateScanVault } from '../lib/privateScanStore';
import { openCurrentPrivateScanVault, subscribePrivateScanInvalidation } from '../lib/privateScanLifecycle';
import { indexedDbRefused } from '../lib/browserChecks';
import { randomDelayMs } from '../lib/jitter';
import type { TagPayload } from '../lib/tags';
import { useApp } from '../state';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import type { MessageKey } from '../i18n/catalog';
import type { MessageValues } from '../i18n/message';
import type { Translator } from '../i18n/translator';

type T = Translator['t'];

/** Isolated renders without a provider keep the bundled English source text. */
function useScanT(): T {
  const i18n = useI18nOptional();
  return i18n?.t ?? SOURCE_TRANSLATOR.t;
}

// latestT.current('key') is not seen by scripts/i18n/extract.mjs; the keys translated through it in this file:
// i18n-use: scan.error.reorg scan.error.observationLimit scan.announce.limit scan.announce.finished
// i18n-use: scan.tag.saved scan.tags.unlocked scan.tags.deleted
/** The translator of the latest render, for text produced after an await (a language change may have happened since). */
function useLatestScanT(t: T): { readonly current: T } {
  const ref = useRef(t);
  ref.current = t;
  return ref;
}

/** Scan state keeps public message data so outcomes render with the current translator. */
type ScanText = { readonly key: MessageKey; readonly values?: MessageValues } | { readonly error: DisplayMessage };
// msg('key') descriptors are not seen by scripts/i18n/extract.mjs; the keys built through msg() in this file:
// i18n-use: scan.error.manifestDisagree scan.error.manifestUnreadable scan.error.noRpc scan.error.secondRpc scan.error.startBlock scan.error.manifestMismatch scan.error.noManifest
// i18n-use: scan.error.discrepancy scan.error.backlog scan.error.limitReached scan.error.keysChanged scan.lag
// i18n-use: scan.start.deployment scan.start.saved scan.start.fallback
// i18n-use: scan.done.note scan.done.cancelled scan.done.limit scan.done.finished scan.done.cancelledEarly scan.done.indexerCaveat
const msg = (key: MessageKey, values?: MessageValues): ScanText => (values === undefined ? { key } : { key, values });
const show = (m: ScanText, t: T): string => ('error' in m ? displayMessage(m.error, t) : t(m.key, m.values));

type PrivateScanStatus = 'loading' | 'notStarted' | 'interrupted' | 'scanning' | 'resuming' | 'paused' | 'completed' | 'failed' | 'invalidated';
// i18n-use: scan.checkpoint.loading scan.checkpoint.notStarted scan.checkpoint.interrupted scan.checkpoint.scanning scan.checkpoint.resuming scan.checkpoint.paused scan.checkpoint.completed scan.checkpoint.failed scan.checkpoint.invalidated
// i18n-use: scan.checkpoint.invalid scan.checkpoint.conflict scan.checkpoint.limit scan.checkpoint.unavailable scan.checkpoint.cleared
const PRIVATE_SCAN_STATUS_KEYS = {
  loading: 'scan.checkpoint.loading', notStarted: 'scan.checkpoint.notStarted', interrupted: 'scan.checkpoint.interrupted',
  scanning: 'scan.checkpoint.scanning', resuming: 'scan.checkpoint.resuming', paused: 'scan.checkpoint.paused',
  completed: 'scan.checkpoint.completed', failed: 'scan.checkpoint.failed', invalidated: 'scan.checkpoint.invalidated',
} as const;
// Session-only scans save nothing: they never show saved-history or checkpoint wording.
// i18n-use: scan.sessionOnly.backlog scan.sessionOnly.limitReached
// i18n-use: scan.sessionOnly.notStarted scan.sessionOnly.scanning scan.sessionOnly.completed scan.sessionOnly.stopped scan.sessionOnly.failed
const SESSION_ONLY_STATUS_KEYS = {
  loading: 'scan.checkpoint.loading', notStarted: 'scan.sessionOnly.notStarted', interrupted: 'scan.sessionOnly.stopped',
  scanning: 'scan.sessionOnly.scanning', resuming: 'scan.sessionOnly.scanning', paused: 'scan.sessionOnly.stopped',
  completed: 'scan.sessionOnly.completed', failed: 'scan.sessionOnly.failed', invalidated: 'scan.sessionOnly.failed',
} as const;

function privateScanError(error: unknown): ScanText {
  if (error instanceof ScanStateError) {
    if (error.code === 'invalid') return msg('scan.checkpoint.invalid');
    if (error.code === 'stale') return msg('scan.checkpoint.invalidated');
    if (error.code === 'conflict') return msg('scan.checkpoint.conflict');
    if (error.code === 'limit') return msg('scan.checkpoint.limit');
  }
  return msg('scan.checkpoint.unavailable');
}

/** Raw preference values stay in memory; a synchronous change invalidates pending work before React can rerender. */
function scanPreferenceSnapshot(): string {
  try {
    const storage = browserStorage();
    return JSON.stringify([SETTINGS_KEY, SCAN_PRIVACY_KEY, SCAN_LANES_KEY].map((key) => storage?.getItem(key) ?? null));
  } catch { return ''; }
}

// i18n-use: scan.privacySet.low scan.privacySet.medium scan.privacySet.high
function describePrivacySet(a: AnonymitySet, t: T): string {
  const body = t('scan.privacySet.body', {
    level: t(a.level === 'low' ? 'scan.privacySet.low' : a.level === 'medium' ? 'scan.privacySet.medium' : 'scan.privacySet.high'),
    count7d: String(a.count7d),
    count30d: String(a.count30d),
    partial: a.partial ? 'yes' : 'no',
  });
  // Spec 05 B opt-in: a labelled same-token estimate that never changes the level.
  if (a.transfers === undefined) return body;
  const transfers = a.transfers.status === 'estimate'
    ? t('scan.privacySet.transfers', { count: String(a.transfers.count), blocks: String(a.transfers.windowBlocks) })
    : t('scan.privacySet.transfersUnknown', { reason: a.transfers.reason });
  return `${body} ${transfers}`;
}

/**
 * Opt-in automatic re-check while the page is open (GitHub Pages release: no background server exists). After a scan
 * finished cleanly, the next run resumes from the saved checkpoint after a randomized delay, only while the tab is
 * visible and the same keys and chain are selected. Any error, a cancel, a chain or key change, or locking stops it;
 * results are merged into the current list, never cleared, so a payment selected for sweeping stays listed.
 */
export const AUTO_RESCAN_MIN_MS = 60_000;
export const AUTO_RESCAN_MAX_MS = 90_000;

// Keep a user's choice through a late manifest, checkpoint refresh or Settings visit.
// A newly installed session gets a fresh identity even when the seller imports the same keys.
const typedStarts = new WeakMap<SessionPublic, Readonly<Record<number, string>>>();

export function Scan(): ReactNode {
  const t = useScanT();
  const latestT = useLatestScanT(t);
  const app = useApp();
  const services = useServices();
  const currentSettings = useRef(app.settings);
  useLayoutEffect(() => { currentSettings.current = app.settings; }, [app.settings]);
  const snapshot = app.scanSnapshot?.session === app.session ? app.scanSnapshot : undefined;
  const [chainId, setChainId] = useState<number>(() => snapshot?.chainId ?? services.chains[0]?.chainId ?? 84532);
  const startInput = useRef<HTMLInputElement>(null);
  const [, setStartRevision] = useState(0);
  const starts = app.session === undefined ? undefined : typedStarts.get(app.session);
  const start = starts?.[chainId] ?? '';
  const setStart = (value: string): void => {
    if (app.session === undefined) return;
    typedStarts.set(app.session, { ...typedStarts.get(app.session), [chainId]: value });
    setStartRevision((revision) => revision + 1);
  };
  const [resume, setResume] = useState(true);
  const [deepScan, setDeepScan] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ScanProgress | undefined>(undefined);
  const [error, setError] = useState<ScanText | undefined>(undefined);
  const invalidStart = error !== undefined && 'key' in error && error.key === 'scan.error.startBlock';
  useLayoutEffect(() => {
    if (!running && invalidStart) startInput.current?.focus();
  }, [running, invalidStart]);
  const [done, setDone] = useState<{ readonly status: ReturnType<typeof scanOutcome>['status']; readonly messages: readonly ScanText[] }>();
  const [privacyNote, setPrivacyNote] = useState<AnonymitySet | undefined>(undefined);
  const [routerOnlyBlocks, setRouterOnlyBlocks] = useState<readonly bigint[] | undefined>(undefined);
  const [lagNote, setLagNote] = useState<ScanText | undefined>(undefined);
  // Which block a run with an empty start field began at.
  const [startNote, setStartNote] = useState<ScanText | undefined>(undefined);
  const [scanOwner, setScanOwner] = useState<{
    readonly history: WeakSet<ScanMatch>;
    readonly exportRpc: ExportRpc;
    readonly assertRescanPath: () => void;
    readonly chainId: number;
    readonly keyId: string;
    readonly signerPublicKey: string;
  }>();
  const [lateReview, setLateReview] = useState<{
    readonly matches: readonly ScanMatch[];
    readonly verify: (match: ScanMatch) => Promise<boolean>;
    readonly withheld?: ReadonlySet<ScanMatch>;
  }>();
  const [autoCheck, setAutoRescan] = useState<boolean | 'stopped'>(false);
  const autoRescan = autoCheck === true;
  // Read the latest selection, since it may change while a scan is running.
  const stopAutomaticChecks = (): void => setAutoRescan((current) => current === true ? 'stopped' : current);
  // Bumped to re-arm the timer after a tick that was skipped because the tab was hidden.
  const [autoWake, setAutoWake] = useState(0);
  const autoTick = useRef<() => void>(() => undefined);
  const abort = useRef<AbortController | undefined>(undefined);
  const startingScope = useRef<{ readonly chainId: number; readonly keyId: string; readonly signerPublicKey: string } | undefined>(undefined);
  const [privateRevision, setPrivateRevision] = useState(0);
  const [privateStatus, setPrivateStatus] = useState<PrivateScanStatus>('loading');
  const [privateData, setPrivateData] = useState<{ readonly context: string; readonly state: PrivateScanState | undefined } | undefined>(undefined);
  const [privateFailure, setPrivateFailure] = useState<ScanText | undefined>(undefined);
  const [privateLoading, setPrivateLoading] = useState(false);
  // This browser refuses IndexedDB outright (e.g. a private window that blocks site storage): scans run for this page
  // only and save nothing. Any other storage failure keeps failing closed.
  const [sessionOnly, setSessionOnly] = useState(false);
  // More narrowed blocks than the list shows, seen in this run before (or without) a save.
  const [routerOnlyOverflow, setRouterOnlyOverflow] = useState(false);
  // Saved observations the last run could not re-check (kept unchanged in the history).
  const [notRechecked, setNotRechecked] = useState(0);
  const [clearing, setClearing] = useState(false);
  const livePrivateContext = useRef<string | undefined>(undefined);
  const mounted = useRef(true);
  const currentChainRef = useRef(chainId);
  currentChainRef.current = chainId;
  const activeRun = useRef(0);
  const manifest = useManifest(chainId);
  const scanPrivacy = loadScanPrivacy(browserStorage());
  const scanLanes = loadScanLanes(browserStorage());
  const keyId = app.session === undefined ? undefined : checkpointKeyId(app.session.spendingPublicKey, app.session.viewingPublicKey);
  const privateMode = services.privateScanStore !== undefined;
  const configuredChain = findChain(chainId);
  const selectedSettings = app.settings;
  // Endpoint and policy choices are hashed locally; the journal never stores the endpoint or public seller ID in plaintext.
  const configuration = bytesToHex(sha256(utf8ToBytes(JSON.stringify({
    manifest: manifest?.status === 'loaded' ? manifestDigest(manifest.manifest) : '',
    rpc: selectedSettings.rpcUrls[String(chainId)] ?? '', secondary: selectedSettings.rpcUrlsSecondary[String(chainId)] ?? '',
    transport: scanPrivacy.transport, endpoint: scanPrivacy.endpoints[String(chainId)] ?? '', requireProxy: scanPrivacy.requireProxy,
    source: scanPrivacy.source, indexer: scanPrivacy.indexerUrls[String(chainId)] ?? '', window: scanPrivacy.windowBlocks,
    openLaneBudget: scanPrivacy.openLaneBudget, floodPerBlock: scanLanes.floodPerBlock, spamScoring: scanLanes.spamScoring,
  }))));
  const privateScope: PrivateScanScope | undefined = keyId === undefined || configuredChain === undefined || manifest?.status !== 'loaded'
    ? undefined : { chainId, sellerKeyId: keyId, announcer: manifest.manifest.announcer, router: manifest.manifest.router, finalityDepth: configuredChain.finalityDepth, deep: deepScan, configuration };
  const privateContext = privateScope === undefined ? undefined : `${keyId}:${String(chainId)}:${deepScan ? 'deep' : 'tag'}:${configuration}`;
  livePrivateContext.current = privateContext;
  const savedPrivateState = privateData?.context === privateContext ? privateData?.state : undefined;
  const checkpoint = privateMode ? savedPrivateState?.cursor : keyId === undefined ? undefined : services.checkpoints.load(chainId, keyId);
  const privateReady = !privateMode || (privateContext !== undefined && privateData?.context === privateContext && !privateLoading && privateFailure === undefined);
  const ownsCurrentScope = scanOwner !== undefined && keyId !== undefined && scanOwner.chainId === chainId && scanOwner.keyId === keyId && scanOwner.signerPublicKey === app.session?.signerPublicKey;
  // The reconciliation ledger also compares array identity while an action is in flight.
  const liveMatches = useMemo(() => ownsCurrentScope
    ? app.matches.filter((m) => m.chainId === chainId && !scanOwner.history.has(m))
    : [], [app.matches, chainId, ownsCurrentScope, scanOwner]);
  const signingMatches = useMemo(() => {
    const held = lateReview?.withheld;
    return held === undefined ? liveMatches : liveMatches.filter((m) => !held.has(m));
  }, [lateReview?.withheld, liveMatches]);
  const withholding = lateReview?.withheld !== undefined;
  const autoArmed = autoRescan && !withholding && !running && !clearing && privateReady && error === undefined && done?.status === 'finished' && ownsCurrentScope && checkpoint !== undefined;

  useEffect(() => {
    if (!privateMode) return undefined;
    const changed = (): void => {
      livePrivateContext.current = undefined;
      abort.current?.abort();
      setAutoRescan(false);
      setPrivateRevision((revision) => revision + 1);
    };
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || [SETTINGS_KEY, SCAN_PRIVACY_KEY, SCAN_LANES_KEY].includes(event.key)) changed();
    };
    window.addEventListener('storage', onStorage);
    const unsubscribe = subscribePrivateScanInvalidation(changed);
    return () => { window.removeEventListener('storage', onStorage); unsubscribe(); };
  }, [privateMode]);

  useEffect(() => {
    if (!privateMode) return undefined;
    return subscribeAppLock(() => {
      // Stop an already-due timer synchronously, even when the sole seller-key copy must stay loaded.
      autoTick.current = () => undefined;
      setAutoRescan(false);
      abort.current?.abort();
    });
  }, [privateMode]);

  useEffect(() => {
    const store = services.privateScanStore;
    if (store === undefined) return undefined;
    activeRun.current += 1;
    abort.current?.abort();
    abort.current = undefined;
    startingScope.current = undefined;
    setRunning(false);
    setAutoRescan(false);
    setScanOwner(undefined);
    setLateReview(undefined);
    // On navigation, wait for the same manifest and authenticated journal before showing this session's earlier rows.
    // A new context, invalidation, or failed load revokes them without transferring any provider or receipt authority.
    if (privateRevision !== 0 || (privateContext !== undefined && snapshot?.privateContext !== privateContext)) app.setMatches([]);
    setProgress(undefined);
    setDone(undefined);
    setError(undefined);
    setPrivacyNote(undefined);
    setRouterOnlyBlocks(undefined);
    setRouterOnlyOverflow(false);
    setNotRechecked(0);
    setLagNote(undefined);
    setStartNote(undefined);
    setPrivateFailure(undefined);
    setClearing(false);
    setPrivateData(undefined);
    setSessionOnly(false);
    const context = privateContext;
    const scope = privateScope;
    if (context === undefined || scope === undefined || app.session === undefined) {
      setPrivateLoading(false);
      setPrivateStatus('notStarted');
      return undefined;
    }
    let live = true;
    let vault: PrivateScanVault | undefined;
    const sessionGuard = captureSessionGuard();
    const preferences = scanPreferenceSnapshot();
    const guard = (): void => {
      sessionGuard();
      if (!live || livePrivateContext.current !== context || preferences !== scanPreferenceSnapshot()) throw new Error('scan-context-changed');
    };
    setPrivateLoading(true);
    setPrivateStatus('loading');
    void (async () => {
      try {
        vault = await openCurrentPrivateScanVault(scope, store, guard);
        const state = await vault.load();
        guard();
        if (state === undefined) app.setMatches([]);
        setPrivateData({ context, state });
        setPrivateStatus(state === undefined ? 'notStarted' : 'interrupted');
        if (state?.routerOnlyBlocks !== undefined) setRouterOnlyBlocks(state.routerOnlyBlocks);
      } catch (cause) {
        try { guard(); } catch { return; }
        const refused = cause instanceof ScanStateError && cause.code === 'unavailable' && await indexedDbRefused().catch(() => false);
        try { guard(); } catch { return; }
        app.setMatches([]);
        setPrivateData({ context, state: undefined });
        if (refused) {
          setSessionOnly(true);
          setPrivateStatus('notStarted');
          return;
        }
        setPrivateFailure(privateScanError(cause));
        setPrivateStatus(cause instanceof ScanStateError && cause.code === 'invalid' ? 'invalidated' : 'failed');
      } finally {
        vault?.lock();
        if (live) setPrivateLoading(false);
      }
    })();
    return () => { live = false; vault?.lock(); abort.current?.abort(); };
    // Scope fields are fully represented by privateContext; session identity changes even on identical-key replacement.
  }, [app.session, app.setMatches, privateContext, privateRevision, services.privateScanStore]);

  useEffect(() => {
    if (!autoArmed) return undefined;
    const handle = window.setTimeout(() => {
      if (document.visibilityState !== 'visible') {
        setAutoWake((n) => n + 1);
        return;
      }
      autoTick.current();
    }, randomDelayMs(AUTO_RESCAN_MIN_MS, AUTO_RESCAN_MAX_MS));
    return () => { window.clearTimeout(handle); };
    // `done` is new after every scan: a re-check that starts and finishes within one render never shows `autoArmed`
    // as false, and would otherwise leave no timer for the next one.
  }, [autoArmed, autoWake, done]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      activeRun.current += 1;
      abort.current?.abort();
      abort.current = undefined;
      startingScope.current = undefined;
    };
  }, []);

  useEffect(() => subscribeSession(() => {
    // A revision change invalidates even a clear-and-restore of identical public keys.
    activeRun.current += 1;
    abort.current?.abort();
    abort.current = undefined;
    startingScope.current = undefined;
    setRunning(false);
    app.setMatches([]);
    setScanOwner(undefined);
    setLateReview(undefined);
    setProgress(undefined);
    setDone(undefined);
    setError(undefined);
    setPrivacyNote(undefined);
    setRouterOnlyBlocks(undefined);
    setLagNote(undefined);
    setStartNote(undefined);
    setAutoRescan(false);
  }), [app.setMatches]);

  useEffect(() => {
    const scope = startingScope.current;
    if (scope !== undefined && (scope.chainId !== chainId || scope.keyId !== keyId || scope.signerPublicKey !== app.session?.signerPublicKey)) {
      activeRun.current += 1;
      abort.current?.abort();
      abort.current = undefined;
      startingScope.current = undefined;
      setRunning(false);
      setProgress(undefined);
      setDone(undefined);
      setError(undefined);
      setPrivacyNote(undefined);
      setRouterOnlyBlocks(undefined);
      setLagNote(undefined);
      setStartNote(undefined);
      setAutoRescan(false);
    }
  }, [app.session?.signerPublicKey, chainId, keyId]);

  useEffect(() => {
    if ((snapshot !== undefined && snapshot.chainId !== chainId) || (scanOwner !== undefined && !ownsCurrentScope)) {
      activeRun.current += 1;
      abort.current?.abort();
      abort.current = undefined;
      startingScope.current = undefined;
      setRunning(false);
      app.setMatches([]);
      setScanOwner(undefined);
      setLateReview(undefined);
      setProgress(undefined);
      setDone(undefined);
      setError(undefined);
      setPrivacyNote(undefined);
      setRouterOnlyBlocks(undefined);
      setLagNote(undefined);
      setStartNote(undefined);
      setAutoRescan(false);
    }
  }, [app.setMatches, chainId, ownsCurrentScope, scanOwner, snapshot]);

  if (app.session === undefined) {
    return (
      <section aria-labelledby="scan-h">
        <h2 id="scan-h">{t('scan.title')}</h2>
        <Notice kind="info">{t('scan.needKeys')}</Notice>
        <button type="button" className="btn btn-primary" onClick={() => { app.setView('seller'); }}>{t('scan.goSeller')}</button>
      </section>
    );
  }

  const remembered = snapshot?.chainId === chainId &&
    (!privateMode || (privateReady && savedPrivateState !== undefined && snapshot.privateContext === privateContext))
    ? snapshot : undefined;
  const scopedMatches = ownsCurrentScope || remembered !== undefined ? app.matches.filter((match) => match.chainId === chainId) : [];
  const routerOnlyNote = routerOnlyBlocks === undefined ? undefined : describeRouterOnly(routerOnlyBlocks, t);

  const begin = (opts?: { readonly append: true }): void => {
    if (running || keyId === undefined || abort.current !== undefined || !privateReady || clearing) return;
    const sessionAtStart = app.session;
    if (sessionAtStart === undefined) return;
    // An automatic re-check only continues a clean scan of this exact scope from its checkpoint, and keeps its results.
    const append = opts?.append === true;
    if (append && (withholding || !ownsCurrentScope || checkpoint === undefined)) return;
    // An announcement in the replayed range may have disappeared even if the preceding anchor is unchanged.
    // A manual resume carries older rows only as history. Only an automatic check continues the same live route.
    const continuing = !privateMode && (append || resume) && checkpoint !== undefined && (append || remembered !== undefined);
    const seed = continuing ? scopedMatches.filter((m) => m.announcement.blockNumber < checkpoint.nextBlock) : [];
    const history = append && scanOwner !== undefined ? scanOwner.history : new WeakSet(seed);
    const guardSession = captureSessionGuard();
    const contextAtStart = privateContext;
    const sessionOnlyAtStart = sessionOnly;
    const preferencesAtStart = scanPreferenceSnapshot();
    const scope = { chainId, keyId, signerPublicKey: sessionAtStart.signerPublicKey };
    const ctl = new AbortController();
    const runId = ++activeRun.current;
    abort.current = ctl;
    startingScope.current = scope;
    setRunning(true);
    setAutoRescan((current) => current === true);
    app.announce('');
    setLateReview(undefined);
    setError(undefined);
    setDone(undefined);
    setProgress(undefined);
    setPrivacyNote(undefined);
    setRouterOnlyBlocks(undefined);
    setLagNote(undefined);
    // An automatic check continues the same run and keeps its starting range visible.
    if (!append) setStartNote(undefined);
    setRouterOnlyOverflow(false);
    setNotRechecked(0);
    if (privateMode) setPrivateStatus(checkpoint !== undefined && (resume || append) ? 'resuming' : 'scanning');
    if (!append || privateMode) setScanOwner(undefined);
    app.setMatches(seed, continuing ? remembered : undefined);
    const scopeKeysAreCurrent = (): boolean => {
      if (!mounted.current || activeRun.current !== runId || currentChainRef.current !== scope.chainId) return false;
      try {
        guardSession();
        return !privateMode || (livePrivateContext.current === contextAtStart && scanPreferenceSnapshot() === preferencesAtStart);
      } catch { return false; }
    };
    const scopeIsCurrent = (): boolean => !ctl.signal.aborted && scopeKeysAreCurrent();
    const assertScopeCurrent = (): void => {
      if (ctl.signal.aborted) throw new Error('scan-aborted');
      if (!scopeIsCurrent()) throw new Error('scan-session-changed');
    };
    // Cancellation releases the UI even if a setup/storage adapter does not settle. Every late result/rejection is
    // observed, and scoped guards still prevent follow-up requests or commits from the abandoned operation.
    const awaitCurrent = <Result,>(work: () => Promise<Result>, discard?: (value: Result) => void): Promise<Result> => {
      assertScopeCurrent();
      return new Promise<Result>((resolve, reject) => {
        let settled = false;
        const finish = (complete: () => void): void => {
          if (settled) return;
          settled = true;
          ctl.signal.removeEventListener('abort', cancelled);
          complete();
        };
        const fail = (cause: unknown): void => {
          finish(() => { reject(cause instanceof Error ? cause : new Error('scan operation failed')); });
        };
        const cancelled = (): void => { finish(() => { reject(new DOMException('Scan cancelled', 'AbortError')); }); };
        ctl.signal.addEventListener('abort', cancelled, { once: true });
        void Promise.resolve().then(() => { assertScopeCurrent(); return work(); }).then((value) => {
          if (settled) { discard?.(value); return; }
          try { assertScopeCurrent(); }
          catch (cause) { discard?.(value); fail(cause); return; }
          finish(() => { resolve(value); });
        }, fail);
      });
    };
    void (async () => {
      let privateVault: PrivateScanVault | undefined;
      const lockPrivateVault = (): void => { privateVault?.lock(); };
      ctl.signal.addEventListener('abort', lockPrivateVault, { once: true });
      try {
        const chain = findChain(chainId);
        if (chain === undefined || manifest?.status !== 'loaded') throw new Error('manifest');
        // An automatic re-check continues the previous disclosure. Changing providers requires a fresh manual start.
        if (append) scanOwner?.assertRescanPath();
        let savedState: PrivateScanState | undefined;
        let savedStart = remembered?.startBlock;
        if (services.privateScanStore !== undefined && privateScope !== undefined && !sessionOnlyAtStart) {
          const store = services.privateScanStore;
          const scanScope = privateScope;
          privateVault = await awaitCurrent(() => openCurrentPrivateScanVault(scanScope, store, assertScopeCurrent), (vault) => { vault.lock(); });
          const openedVault = privateVault;
          savedState = await awaitCurrent(() => openedVault.load());
          assertScopeCurrent();
          savedStart = savedState?.startBlock;
          if (contextAtStart !== undefined) setPrivateData({ context: contextAtStart, state: savedState });
          setRouterOnlyBlocks(savedState?.routerOnlyBlocks);
          // A manual rescan replaces the journal only when its first complete page commits. Invalid input,
          // an unavailable node, cancellation or a failed page must leave the previous history recoverable.
          if (!resume && !append) savedState = undefined;
          setPrivateFailure(undefined);
          setPrivateStatus(savedState !== undefined ? 'resuming' : 'scanning');
        }
        // Spec 10: the scan path is planned first; a required private path that is missing blocks the scan, never downgrades.
        // Bind the scan to the choices shown on this render, even before a storage event reaches this tab.
        const privacy = scanPrivacy;
        const lanes = scanLanes;
        const plan = planScan(privacy, chain);
        const scanPrivacySelection = JSON.stringify(privacy);
        const key = String(chainId);
        const selected = app.settings;
        const persisted = app.unsavedRpcBaseline ?? selected;
        if (plan.kind === 'blocked') throw new UserFacingError(plan.reasonMessage);
        if (lanes.unreadable === true) throw new UserFacingError({ key: 'scanPrivacy.blocked.settingsUnreadable' });
        // Only compare the endpoints on this path. A private proxy never opens an unused Settings client.
        const sameEndpoints = (settings: typeof selected, baseline: typeof persisted): boolean =>
          (plan.endpoint !== undefined || settings.rpcUrls[key] === baseline.rpcUrls[key]) &&
          (!plan.useSecondary || settings.rpcUrlsSecondary[key] === baseline.rpcUrlsSecondary[key]);
        const assertScanPath = (checkTransfers = abort.current === ctl): void => {
          const currentLanes = loadScanLanes(browserStorage());
          if (JSON.stringify(loadScanPrivacy(browserStorage())) !== scanPrivacySelection ||
              currentLanes.unreadable === true || currentLanes.matchCover !== lanes.matchCover ||
              (checkTransfers && currentLanes.privacySetTransfers !== lanes.privacySetTransfers) ||
              !sameEndpoints(loadEffectiveSettings(), persisted) || !sameEndpoints(currentSettings.current, selected)) {
            throw new UserFacingError(SCAN_ROUTE_CHANGED);
          }
        };
        // Another tab can save the first checkpoint (or new matched blocks) after this form rendered without disclosing them.
        // Show the checkpoint, replay disclosure and providers first. Only a fresh Start can authorize that resume.
        const shownReplayBlocks = new Set((savedPrivateState?.matches ?? []).map((m) => m.announcement.blockNumber));
        const hasNewReplayBlocks = savedState?.matches.some((m) => !shownReplayBlocks.has(m.announcement.blockNumber));
        if (savedState !== undefined && ((!append && !validStart) || hasNewReplayBlocks === true)) {
          if (append) setResume(true);
          setPrivateStatus('interrupted');
          setAutoRescan(false);
          return;
        }
        const resumed = resume || append ? privateMode ? savedState?.cursor : checkpoint : undefined;
        const typedStart = start.trim();
        if (resumed === undefined && typedStart !== '' && !/^\d{1,15}$/.test(typedStart)) {
          setError(msg('scan.error.startBlock'));
          if (privateMode) setPrivateStatus('failed');
          return;
        }
        const secondaryUrl = plan.useSecondary ? selected.rpcUrlsSecondary[key] : undefined;
        // A custom scan endpoint replaces the Settings primary. Refuse a duplicate before either handshake.
        if (sameRpcUrl(plan.endpoint ?? selected.rpcUrls[key], secondaryUrl)) {
          assertScanPath();
          throw new UserFacingError({ key: 'scan.error.secondRpc' });
        }
        const openSettingsRpc = (url: string | undefined) => openSettingsScanRpc(chain, url, services.createRpc, assertScanPath, ctl.signal, plan.torResilient);
        const clients = await awaitCurrent(() => openScanClients({ plan, chain, announcer: manifest.manifest.announcer, router: manifest.manifest.router, appRpc: () => openSettingsRpc(selected.rpcUrls[key]), fetchImpl: services.fetchFn, sleep: services.sleep, assertCurrent: assertScanPath, signal: ctl.signal }));
        assertScopeCurrent();
        if (clients === undefined) {
          setError(msg('scan.error.noRpc'));
          if (privateMode) setPrivateStatus('failed');
          return;
        }
        const rpc: RpcClient = clients.base;
        // A configured second RPC is a user-chosen cross-check. If it cannot be opened (unreachable, wrong chain),
        // block instead of silently scanning with one provider; the user can remove it in Settings to opt out.
        // Behind a required local proxy it is not contacted at all (it would be reached directly).
        assertScanPath();
        let rpc2: RpcClient | undefined;
        try {
          rpc2 = secondaryUrl === undefined ? undefined : await awaitCurrent(() => openSettingsRpc(secondaryUrl));
        } catch {
          assertScopeCurrent();
          assertScanPath();
          setError(msg('scan.error.secondRpc'));
          if (privateMode) setPrivateStatus('failed');
          return;
        }
        assertScanPath();
        if (plan.useSecondary && selected.rpcUrlsSecondary[key] !== undefined && rpc2 === undefined) {
          throw new UserFacingError({ key: 'scan.error.secondRpc' });
        }
        if (rpc2 !== undefined) rpc2 = guardScanClient(rpc2, assertScanPath);
        assertScopeCurrent();
        // Cross-check public contract reads only on the scan path the user authorized. Both clients
        // retain their route guards during the disagreement retry. Log requests stay windowed below.
        // verifyManifestState reconciles the two providers (L2-I4) and names which one failed, so the refusal can say so.
        const checked = await awaitCurrent(() => verifyManifestState(
          manifest,
          withSignal(rpc, ctl.signal),
          rpc2 === undefined ? NO_SECONDARY : { kind: 'client', client: withSignal(rpc2, ctl.signal) },
          { sleep: services.sleep },
        ));
        assertScopeCurrent();
        assertScanPath();
        if (checked.status !== 'loaded') {
          const cause = checked.status === 'invalid' ? checked.cause : undefined;
          setError(msg(cause === 'second-rpc-unavailable' ? 'scan.error.secondRpc'
            : cause === 'providers-disagree' ? 'scan.error.manifestDisagree'
              : cause === 'rpc-unreadable' ? 'scan.error.manifestUnreadable'
                : 'scan.error.manifestMismatch'));
          if (privateMode) setPrivateStatus('failed');
          return;
        }
        // No checkpoint and no typed block. A rescan of saved history never covers less than before: it keeps the saved
        // start, unless the router was deployed earlier. The saved start can come from a wrong receipt of an earlier scan.
        // Ask for the router's deploy receipt on the scan path; a second RPC must name the same block.
        const emptyStart = async (): Promise<bigint> => {
          const keepSaved = (block: bigint): bigint => {
            setStartNote(msg('scan.start.saved', { block: block.toString() }));
            return block;
          };
          if (savedStart === 0n) return keepSaved(savedStart);
          // Settle both lookups before proceeding. Cancellation and a changed route must still stop the scan.
          const providers = rpc2 === undefined ? [rpc] : [rpc, rpc2];
          const blocks = await awaitCurrent(() => Promise.all(providers.map(async (client) => {
            try { return await routerDeploymentBlock(withSignal(client, ctl.signal), manifest.manifest); }
            catch (cause) {
              if (isScanRouteChanged(cause)) throw cause;
              return undefined;
            }
          })));
          assertScopeCurrent();
          assertScanPath();
          const deployed = blocks.every((block) => block === blocks[0]) ? blocks[0] : undefined;
          if (savedStart !== undefined && (deployed === undefined || savedStart <= deployed)) return keepSaved(savedStart);
          setStartNote(deployed === undefined ? msg('scan.start.fallback') : msg('scan.start.deployment', { block: deployed.toString() }));
          return deployed ?? 0n;
        };
        const cursor = resumed ?? { nextBlock: typedStart === '' ? await emptyStart() : BigInt(typedStart) };
        assertScopeCurrent();
        assertScanPath();
        // The second RPC uses the fixed scan windows when enabled, and gets exact ranges when they are off.
        const secondary = rpc2 === undefined ? undefined : createWindowedScanClient(rpc2, { chain, announcer: manifest.manifest.announcer, router: manifest.manifest.router, policy: plan.window, sleep: services.sleep, signal: ctl.signal });
        assertScopeCurrent();
        // A stopped scan can still export its matches. Reuse only its verified client.
        // Check the saved route again before sending an address or returning an export.
        const assertScanRoute = (): void => {
          guardSession();
          try { assertScanPath(); } catch {
            throw new UserFacingError({ key: 'error.paymentKeyExport.noRpc' });
          }
        };
        const exportRpc: ExportRpc = {
          chainId: rpc.chainId,
          request: (method, params, opts) => rpc.request(method, params, opts),
          assertCurrent: assertScanRoute,
        };
        const owner = { ...scope, history, exportRpc, assertRescanPath: () => { assertScanPath(true); } };
        // Persistent replay can produce provisional observations before the page and journal commit.
        // Keep them local until the scan returns, so a rejected write cannot grant receipt or export authority.
        if (!privateMode) setScanOwner(owner);
        let found: ScanMatch[] = [...seed];
        let quarantined: ScanMatch[] = [];
        let publishQueued = false;
        const publishMatches = (): void => {
          if (privateMode || publishQueued) return;
          publishQueued = true;
          // The scanner emits a completed page synchronously. Coalesce that burst into one bounded UI copy.
          queueMicrotask(() => {
            publishQueued = false;
            if (scopeIsCurrent()) app.setMatches([...found]);
          });
        };
        let historyStart = savedState?.startBlock ?? cursor.nextBlock;
        let historicalRouterOnly = [...(savedState?.routerOnlyBlocks ?? [])];
        let currentRouterOnly: readonly bigint[] = [];
        const allRouterOnly = (blocks: readonly bigint[]): bigint[] => [...new Set([...historicalRouterOnly, ...blocks])];
        const publishRouterOnly = (blocks: readonly bigint[]): void => {
          currentRouterOnly = blocks;
          // The scanner reports one marker beyond the persisted cap; the list never shows more than the cap.
          const all = allRouterOnly(blocks);
          if (all.length > PRIVATE_SCAN_MAX_ROUTER_ONLY) setRouterOnlyOverflow(true);
          setRouterOnlyBlocks(all.slice(0, PRIVATE_SCAN_MAX_ROUTER_ONLY));
        };
        const persist = privateVault;
        // Only a copy of the viewing key leaves the session, and runScan wipes it; spending and signing keys stay boxed.
        const viewingKey = revealViewingKey();
        const withReconciliation = async (action: (vault: Awaited<ReturnType<typeof createCurrentReconciliationVault>>) => Promise<void>): Promise<void> => {
          assertScopeCurrent();
          // Session-only: payment observations stay in this page; nothing is written to the reconciliation store.
          if (sessionOnlyAtStart) return;
          const vault = await createCurrentReconciliationVault(chainId, keyId);
          const lockOnAbort = (): void => { vault.lock(); };
          ctl.signal.addEventListener('abort', lockOnAbort, { once: true });
          try { assertScopeCurrent(); await action(vault); }
          finally { ctl.signal.removeEventListener('abort', lockOnAbort); vault.lock(); }
        };
        const observations = (matches: readonly ScanMatch[]) => matches
          .filter((match) => match.viaRouter && match.metadata !== undefined && match.announcement.transactionHash !== undefined)
          .map((match) => recordFromObservedMatch(match, keyId));
        // A block may contain both a rediscovered payment and a missing one. Count only
        // the historical observations we carry forward without a fresh match.
        const unrechecked = (blocks: readonly bigint[], matches: readonly ScanMatch[]) => {
          const pending = new Set(blocks);
          const seen = new Set(matches.map((m) => m.announcement.id));
          return (savedState?.matches ?? []).filter((m) => pending.has(m.announcement.blockNumber) && !seen.has(m.announcement.id));
        };
        let caughtUp = false;
        let persistenceIssue = false;
        const res = await runScan({
          chain,
          manifest: manifest.manifest,
          client: clients.scan,
          openLaneBudget: privacy.openLaneBudget,
          floodPerBlock: lanes.floodPerBlock,
          spamScoring: lanes.spamScoring,
          privacySetTransfers: lanes.privacySetTransfers,
          ...(lanes.matchCover ? { matchCover: true } : {}),
          cursor,
          spendingPublicKeyHex: app.session?.spendingPublicKey ?? '',
          keyId,
          deep: deepScan,
          ...(secondary === undefined ? {} : { secondaryClient: secondary }),
          viewingKey,
          createWorker: services.createScanWorker,
          signal: ctl.signal,
          assertCurrent: assertScopeCurrent,
          // Session-only: no checkpoint store at all, so nothing about this scan is written to the browser.
          ...(persist === undefined ? sessionOnlyAtStart ? {} : { checkpoints: services.checkpoints, checkpointSeen: checkpoint ?? null } : {
            replayBlocks: [...new Set((savedState?.matches ?? []).map((match) => match.announcement.blockNumber))],
            replayExpected: (savedState?.matches ?? []).map((match) => ({ blockNumber: match.announcement.blockNumber, id: match.announcement.id })),
            onCheckpoint: async (nextCursor, matches, narrowedBlocks, unreplayedBlocks) => {
              assertScopeCurrent();
              if (nextCursor.nextBlock < historyStart) historyStart = nextCursor.nextBlock;
              // Saved observations of blocks this run could not re-check stay in the journal unchanged (still unverified,
              // never treated as freshly checked), ahead of this run's observations.
              const carried = unrechecked(unreplayedBlocks, matches);
              // Trimmed to the journal limits, never refused: what others post on chain must not stop durable progress.
              const next: PrivateScanState = fitPrivateScanState({
                cursor: nextCursor, matches: [...carried, ...matches], startBlock: historyStart,
                routerOnlyBlocks: allRouterOnly(narrowedBlocks),
                ...(savedState?.matchesTruncated === true ? { matchesTruncated: true as const } : {}),
                ...(savedState?.routerOnlyTruncated === true ? { routerOnlyTruncated: true as const } : {}),
              });
              await awaitCurrent(() => persist.save(next));
              assertScopeCurrent();
              if (contextAtStart !== undefined) setPrivateData({ context: contextAtStart, state: next });
              publishRouterOnly(narrowedBlocks);
            },
          }),
          onProgress: (nextProgress) => {
            if (!scopeIsCurrent()) return;
            caughtUp = nextProgress.caughtUp;
            setProgress(nextProgress);
            if (!privateMode) app.setMatches([...found]);
            // Shown as pages commit, so a later error in this run cannot hide a block that was narrowed.
            if (nextProgress.routerOnlyBlocks !== undefined) publishRouterOnly(nextProgress.routerOnlyBlocks);
          },
          onQuarantine: (to) => {
            if (!scopeIsCurrent()) return;
            // These already bounded run observations are retained only until confirmation,
            // so unsaved verified evidence can receive persistent tombstones as well.
            const affected = found.filter((m) => m.announcement.blockNumber >= to);
            quarantined.push(...affected);
            found = found.filter((m) => m.announcement.blockNumber < to);
            if (!privateMode) app.setMatches([...found]);
          },
          onReorg: async (to, canonicalHash) => {
            if (!scopeIsCurrent()) return;
            if (to < historyStart) historyStart = to;
            historicalRouterOnly = historicalRouterOnly.filter((block) => block < to);
            publishRouterOnly(currentRouterOnly.filter((block) => block < to));
            // Observations of this run, saved or not; only those whose block was replaced are tombstoned.
            const observed = observations([...found, ...quarantined].filter((m) => m.announcement.blockNumber >= to));
            found = found.filter((m) => m.announcement.blockNumber < to);
            if (!privateMode) app.setMatches([...found]);
            try {
              await withReconciliation((vault) => vault.invalidateFrom(to, observed, canonicalHash));
              quarantined = quarantined.filter((m) => m.announcement.blockNumber < to);
            } catch (cause) {
              if (cause instanceof UserFacingError) throw cause;
              const warning = new UserFacingError({ key: 'scan.error.reorg' });
              warning.cause = cause;
              throw warning;
            }
          },
          onUnresolvedEvidence: async (from) => {
            if (!scopeIsCurrent()) return;
            found = found.filter((m) => m.announcement.blockNumber < from);
            if (!privateMode) app.setMatches([...found]);
            try {
              await withReconciliation((vault) => vault.quarantineInvoicePayments(from, assertScopeCurrent));
            } catch {
              persistenceIssue = true;
              if (scopeIsCurrent()) setError(msg('ledger.late.persistence'));
            }
          },
          onPageMatches: async (matches, page) => {
            try {
              const evidence = observations(matches);
              await withReconciliation((vault) => vault.observeInvoicePayments(evidence, assertScopeCurrent, page));
              return true;
            } catch {
              persistenceIssue = true;
              if (scopeIsCurrent()) setError(msg('ledger.late.persistence'));
              return false;
            }
          },
          onMatch: (m) => {
            if (!scopeIsCurrent()) return;
            // F1: the same rule as runScan's result, so a front-run router record never replaces the genuine one.
            const slot = placeScanMatch(found, m);
            if (slot === 'skip') return;
            if (slot === 'append') {
              // runScan bounds each run: replayed history (at most the saved journal) plus at most 10,000 new matches. The
              // view cap covers both, so replayed observations never use up the room new pages need.
              if (found.length + quarantined.length >= (persist === undefined ? 10_000 : PRIVATE_SCAN_MAX_MATCHES + 10_000)) throw new UserFacingError({ key: 'scan.error.observationLimit' });
              found.push(m);
            }
            else found[slot] = m;
            publishMatches();
          },
        });
        if (!scopeKeysAreCurrent()) return;
        if (privateMode) {
          assertScanPath();
          // onPageMatches can veto a checkpoint without throwing. A completed RPC loop
          // alone must not restore payment actions or report the previous save as this run's.
          if (persistenceIssue) {
            setPrivateStatus('failed');
            stopAutomaticChecks();
            app.announce(''); // The visible error already has role=alert.
            return;
          }
          setScanOwner(owner);
          app.setMatches([...found]);
        }
        const outcome = scanOutcome(res, { cancelled: ctl.signal.aborted, persistenceIssue });
        if (!ctl.signal.aborted) {
          assertScopeCurrent();
          assertScanPath();
          if (caughtUp && outcome.status === 'finished') {
            // No additional checkpoint fields. The session boundary clears these public observations on lock or key change.
            const startBlock = continuing && remembered !== undefined && remembered.startBlock < cursor.nextBlock
              ? remembered.startBlock : cursor.nextBlock;
            if (!sessionOnlyAtStart) app.setMatches([...found], {
              session: sessionAtStart, chainId, startBlock: privateMode ? historyStart : startBlock,
              ...(privateMode && contextAtStart !== undefined ? { privateContext: contextAtStart } : {}),
            });
            const matches = res.matches.filter((match) => match.receipt === 'verified');
            setLateReview({
              matches,
              verify: async (match) => {
                // Recheck only through the route this scan used; a changed RPC or privacy selection needs a new scan.
                assertScanRoute();
                const { announcement, metadata } = match;
                if (!matches.includes(match) || metadata === undefined || announcement.blockTimestamp === undefined) return false;
                const primary = guardScanClient(clients.scan, assertScopeCurrent);
                const other = secondary === undefined ? undefined : guardScanClient(secondary, assertScopeCurrent);
                const clientsToCheck = other === undefined ? [primary] : [primary, other];
                // A connected RPC can switch networks while still serving cached headers and receipts.
                const checkNetworks = (): Promise<void[]> => Promise.all(clientsToCheck.map((client) => assertSameNetwork(client, chainId)));
                await checkNetworks();
                const blocks = await Promise.all(clientsToCheck.map((client) => client.getBlock(announcement.blockNumber)));
                assertScanRoute();
                if (!blocks.every((block) => block !== null && block.number === announcement.blockNumber &&
                  block.hash.toLowerCase() === announcement.blockHash.toLowerCase() &&
                  block.timestamp?.toString() === announcement.blockTimestamp)) return false;
                const evidence = await verifyClaimedPayment({
                  chain, client: primary, router: manifest.manifest.router, announcer: manifest.manifest.announcer,
                  claim: { ...match, metadata },
                  ...(other === undefined ? {} : { secondaryClient: other }),
                });
                if (evidence.status !== 'received' || !evidence.final) return false;
                await checkNetworks();
                assertScanRoute();
                return true;
              },
            });
          }
        }
        if (res.discrepancies.length > 0) setError(msg('scan.error.discrepancy', { count: String(res.discrepancies.length) }));
        // Session-only scans save nothing: continuing means a new scan from that block, not a resume.
        if ((res.backlog ?? 0) > 0) setError(msg(sessionOnlyAtStart ? 'scan.sessionOnly.backlog' : 'scan.error.backlog', { count: String(res.backlog), block: res.cursor.nextBlock.toString() }));
        setPrivacyNote(res.telemetry?.anonymity);
        publishRouterOnly(res.routerOnlyBlocks ?? []);
        if (res.secondaryLag !== undefined) setLagNote(msg('scan.lag', { secondary: res.secondaryLag.secondaryHead.toString(), behind: (res.secondaryLag.head - res.secondaryLag.secondaryHead).toString(), head: res.secondaryLag.head.toString() }));
        if (res.unreplayedBlocks?.length) {
          setNotRechecked(unrechecked(res.unreplayedBlocks, res.matches).length);
        }
        if (res.limitReached) setError(msg(sessionOnlyAtStart ? 'scan.sessionOnly.limitReached' : 'scan.error.limitReached', { block: res.cursor.nextBlock.toString() }));
        if (privateMode) setPrivateStatus(outcome.status === 'cancelled' ? 'paused'
          : outcome.status === 'finished' && res.cursor.nextBlock > historyStart ? 'completed' : 'interrupted');
        const note = msg('scan.done.note', { block: cursor.nextBlock.toString(), fromCheckpoint: (resume || append) && checkpoint !== undefined ? 'yes' : 'no', oneRpc: rpc2 === undefined ? 'yes' : 'no' });
        const counts = { scanned: String(res.scanned), found: String(res.matches.length) };
        // Keep the outcome bound to this run's source even if settings change after it finishes.
        const indexerCaveat = plan.indexerUrl === undefined ? [] : [msg('scan.done.indexerCaveat')];
        const summary = outcome.summary === undefined ? [] : [msg(outcome.summary, counts)];
        setDone({ status: outcome.status, messages: [...summary, note, ...indexerCaveat] });
        if (outcome.status === 'cancelled') setAutoRescan(false);
        else if (outcome.status !== 'finished') stopAutomaticChecks();
        const announcement = outcome.announcement === undefined ? [] : [latestT.current(outcome.announcement)];
        app.announce([...announcement, ...indexerCaveat.map((message) => show(message, latestT.current))].join(' '));
      } catch (e) {
        if (!scopeKeysAreCurrent()) return;
        if (ctl.signal.aborted) {
          setAutoRescan(false);
          if (privateMode) setPrivateStatus('paused');
          setDone({ status: 'cancelled', messages: [msg('scan.done.cancelledEarly')] });
          return;
        }
        if (e instanceof Error && (e.message === 'scan-aborted' || e.message === 'scan-session-changed')) {
          if (e.message === 'scan-session-changed') setError(msg('scan.error.keysChanged'));
          else if (scopeKeysAreCurrent()) setDone({ status: 'cancelled', messages: [msg('scan.done.cancelledEarly')] });
          return;
        }
        if (privateMode) setPrivateStatus(e instanceof ScanStateError && (e.code === 'invalid' || e.code === 'stale') ? 'invalidated' : 'failed');
        if (privateMode && e instanceof ScanStateError) {
          stopAutomaticChecks();
          setPrivateFailure(privateScanError(e));
        } else setError(e instanceof Error && e.message === 'manifest' ? msg('scan.error.noManifest') : { error: captureUserMessage(e) });
      } finally {
        ctl.signal.removeEventListener('abort', lockPrivateVault);
        privateVault?.lock();
        if (abort.current === ctl) abort.current = undefined;
        if (startingScope.current === scope) startingScope.current = undefined;
        if (activeRun.current === runId) setRunning(false);
      }
    })();
  };

  autoTick.current = () => { if (autoRescan) begin({ append: true }); };

  const clearCheckpoint = (): void => {
    if (running || clearing || keyId === undefined) return;
    if (services.privateScanStore === undefined) {
      services.checkpoints.clear(chainId, keyId);
      setResume(false);
      app.announce(t('scan.checkpointCleared'));
      return;
    }
    const scope = privateScope;
    const context = privateContext;
    const clearRun = ++activeRun.current;
    if (scope === undefined || context === undefined) return;
    const store = services.privateScanStore;
    const sessionGuard = captureSessionGuard();
    const preferences = scanPreferenceSnapshot();
    const guard = (): void => {
      sessionGuard();
      if (!mounted.current || activeRun.current !== clearRun || livePrivateContext.current !== context || preferences !== scanPreferenceSnapshot()) throw new Error('scan-context-changed');
    };
    setClearing(true);
    setAutoRescan(false);
    void (async () => {
      let vault: PrivateScanVault | undefined;
      try {
        vault = await openCurrentPrivateScanVault(scope, store, guard);
        try { await vault.load(); } catch (cause) {
          if (!(cause instanceof ScanStateError && (cause.code === 'invalid' || cause.code === 'limit'))) throw cause;
          // Forget compares against the exact corrupt record observed; another tab's replacement is never deleted.
        }
        guard();
        await vault.forget();
        guard();
        setPrivateData({ context, state: undefined });
        setPrivateFailure(undefined);
        setError(undefined);
        setDone(undefined);
        setProgress(undefined);
        setScanOwner(undefined);
        setLateReview(undefined);
        app.setMatches([]);
        setRouterOnlyBlocks(undefined);
        setRouterOnlyOverflow(false);
        setNotRechecked(0);
        setLagNote(undefined);
        setStartNote(undefined);
        setPrivacyNote(undefined);
        setPrivateStatus('notStarted');
        // Forget the old start with its history, keeping edits made while the clear was pending.
        if (app.session !== undefined && typedStarts.get(app.session) === starts) setStart('0');
        setResume(false);
        app.announce(latestT.current('scan.checkpoint.cleared'));
      } catch (cause) {
        try { guard(); } catch { return; }
        setError(privateScanError(cause));
        setPrivateStatus('failed');
      } finally {
        vault?.lock();
        if (mounted.current && activeRun.current === clearRun) setClearing(false);
      }
    })();
  };

  const checkpointBlock = checkpoint?.nextBlock === undefined || checkpoint.nextBlock === 0n || (privateMode && (savedPrivateState === undefined || checkpoint.nextBlock <= savedPrivateState.startBlock)) ? undefined : checkpoint.nextBlock - 1n;
  // Only offer a saved resume when there is actually an authenticated journal for this scope.
  const displayedPrivateStatus = privateStatus === 'interrupted' && savedPrivateState === undefined ? 'failed'
    : privateStatus === 'completed' && checkpointBlock === undefined ? 'interrupted' : privateStatus;
  // Session-only: the last block this page scanned, from live progress; nothing durable exists.
  const sessionBlock = progress !== undefined && progress.nextBlock > 0n ? progress.nextBlock - 1n : undefined;

  // A blocked or incomplete form cannot reach a provider. A resumed scan ignores the typed block.
  const validStart = (resume && checkpoint !== undefined) || /^\d{0,15}$/.test(start.trim());
  const contacts = configuredChain !== undefined && manifest?.status === 'loaded' && privateReady && !clearing &&
    scanLanes.unreadable !== true && validStart
    ? scanContacts(planScan(scanPrivacy, configuredChain), selectedSettings, chainId, {
        baseline: app.unsavedRpcBaseline ?? selectedSettings, current: loadEffectiveSettings(),
      }) : [];

  // Reference the label and items separately so Start announces each role and origin exactly once.
  const contactIds = contacts.map((_, index) => `scan-contact-${String(index)}`);

  return (
    <section aria-labelledby="scan-h">
      <h2 id="scan-h">{t('scan.title')}</h2>
      <p>
        {t('scan.intro')}
      </p>
      <Notice kind="warn" title={t('scan.rpcPrivacy.title')}>
        {t('scan.rpcPrivacy.body')}
        {contacts.length > 0 && (
          <>
            <span id="scan-contacts-label" hidden>{t('scan.rpcPrivacy.title')}</span>
            <ul id="scan-contacts" data-scan-contacts="list" aria-labelledby="scan-contacts-label">
              {contacts.map(({ party, origin }, index) => (
                <li key={party.key} id={contactIds[index]}><strong>{displayMessage(party, t)}:</strong> <bdi dir="ltr">{origin}</bdi></li>
              ))}
            </ul>
          </>
        )}
      </Notice>
      {privateMode && <div className="panel" aria-live="polite" aria-atomic="true" data-testid="private-scan-state">
        <p>{t('scan.checkpoint.network', { network: configuredChain?.name ?? String(chainId) })}</p>
        {sessionOnly
          ? <p>{t(SESSION_ONLY_STATUS_KEYS[privateStatus === 'completed' && sessionBlock === undefined ? 'paused' : privateStatus], { block: sessionBlock?.toString() ?? '' })}</p>
          : <p>{t(PRIVATE_SCAN_STATUS_KEYS[displayedPrivateStatus], { block: checkpointBlock?.toString() ?? '' })}</p>}
        {checkpointBlock !== undefined && <p>{t('scan.checkpoint.last', { block: checkpointBlock.toString() })}</p>}
        {savedPrivateState !== undefined && <p>{t('scan.checkpoint.saved', { count: String(savedPrivateState.matches.length) })}</p>}
        {resume && (savedPrivateState?.matches.length ?? 0) > 0 && <Notice kind="warn">{t('scan.checkpoint.replayDisclosure')}</Notice>}
        {savedPrivateState?.matchesTruncated === true && <Notice kind="warn">{t('scan.checkpoint.matchesTruncated')}</Notice>}
        {notRechecked > 0 && <Notice kind="warn">{t('scan.checkpoint.notRechecked', { count: String(notRechecked) })}</Notice>}
        {(savedPrivateState?.routerOnlyTruncated === true || routerOnlyOverflow) && <Notice kind="warn">{t('scan.checkpoint.routerOnlyTruncated', { limit: '1000' })}</Notice>}
        {sessionOnly ? <Notice kind="warn">{t('scan.checkpoint.sessionOnly')}</Notice> : <p className="hint">{t('scan.checkpoint.privacy')}</p>}
      </div>}
      <details className="panel">
        <summary>{t('scan.disclosure.summary')}</summary>
        <ul>
          {describeScanDisclosureMessages(scanPrivacy, {
            chains: configuredChain === undefined ? services.chains : [configuredChain],
            hasSecondary: contacts.some(({ party }) => party.key === 'scanPrivacy.disclosure.secondParty'),
            hasIndexer: contacts.some(({ party }) => party.key === 'scanPrivacy.disclosure.indexerParty'),
          }).map((row) => (
            <li key={row.party.key}><strong>{displayMessage(row.party, t)}:</strong> {displayMessage(row.learns, t)}</li>
          ))}
          {scanLanes.privacySetTransfers && <li><strong>{t('scanPrivacy.disclosure.rpcParty')}:</strong> {t('scanLanes.disclosure.transfers', { blocks: String(PRIVACY_TRANSFER_WINDOW_BLOCKS) })}</li>}
          {scanLanes.matchCover && <li><strong>{t('scanPrivacy.disclosure.rpcParty')}:</strong> {t('scanLanes.disclosure.matchCover')}</li>}
        </ul>
        <p className="hint">{t('scan.disclosure.hint')}</p>
      </details>
      <div className="stack">
        <Field label={t('scan.chain')}>
          {(id) => (
            <select id={id} value={chainId} onChange={(e) => { setChainId(Number(e.target.value)); }} disabled={running}>
              {services.chains.map((c) => (
                <option key={c.chainId} value={c.chainId}>{c.name}</option>
              ))}
            </select>
          )}
        </Field>
        {manifest?.status === 'loaded' && manifest.trust === 'unsigned-dev' && <Notice kind="warn">{manifest.warning ?? t('scan.manifest.unsignedFallback')}</Notice>}
        {manifest !== undefined && manifest.status !== 'loaded' && <Notice kind="warn">{t('scan.manifest.disabled')}</Notice>}
        <Field label={t('scan.startBlock')} hint={checkpoint === undefined ? t('scan.startBlock.hint') : t('scan.startBlock.checkpoint', { block: checkpoint.nextBlock.toString() })}>
          {(id, d) => <input ref={startInput} id={id} aria-invalid={invalidStart || undefined} aria-describedby={d} inputMode="numeric" value={start} onChange={(e) => {
            setStart(e.target.value);
            if (invalidStart) setError(undefined);
          }} disabled={running} />}
        </Field>
        {checkpoint !== undefined && (
          <div className="check">
            <input id="resume" type="checkbox" checked={resume} onChange={(e) => { setResume(e.target.checked); }} disabled={running || clearing} />
            <label htmlFor="resume">{t('scan.resume')}</label>
          </div>
        )}
        {(checkpoint !== undefined || remembered !== undefined) && (
          <div>
            <button type="button" className="btn" disabled={running || clearing} aria-describedby="scan-earlier-hint" onClick={() => {
              setResume(false);
              setAutoRescan(false);
              const earlier = savedPrivateState?.startBlock ?? remembered?.startBlock;
              if (earlier !== undefined) setStart(earlier.toString());
              startInput.current?.focus();
            }}>{t('scan.earlier.find')}</button>
            <p id="scan-earlier-hint" className="hint">{t('scan.earlier.hint')}</p>
          </div>
        )}
        <div className="check">
          <input id="deep-scan" type="checkbox" checked={deepScan} onChange={(e) => { const next = e.target.checked; setDeepScan(next); if (next) setResume(false); }} disabled={running} />
          <label htmlFor="deep-scan">{t('scan.deepScan')}</label>
        </div>
        {deepScan && <Notice kind="warn">{t('scan.deepScan.warn')}</Notice>}
        {!sessionOnly && (
          <>
            <div className="check">
              <input id="auto-rescan" type="checkbox" checked={autoRescan} disabled={withholding} onChange={(e) => { setAutoRescan(e.target.checked); }} aria-describedby="auto-rescan-hint" />
              <label htmlFor="auto-rescan">{t('scan.autoRescan')}</label>
            </div>
            <p id="auto-rescan-hint" className="hint">{t('scan.autoRescan.hint')}</p>
          </>
        )}
        <div className="actions">
          {/* Start scan keeps keyboard focus while a scan runs; begin() ignores presses until it ends. */}
          <button type="button" className="btn btn-primary" onClick={() => { begin(); }} disabled={clearing || !privateReady} aria-disabled={running || undefined} aria-describedby={contacts.length > 0 ? `scan-contacts-label ${contactIds.join(' ')}` : undefined}>{t('scan.start')}</button>
          <button type="button" className="btn" onClick={() => { setAutoRescan(false); abort.current?.abort(); }} disabled={!running}>{t('scan.cancel')}</button>
          {(checkpoint !== undefined || privateFailure !== undefined) && (
            <button type="button" className="btn" onClick={clearCheckpoint} disabled={running || clearing || privateLoading}>
              {t(privateMode ? 'scan.checkpoint.clear' : 'scan.clearCheckpoint')}
            </button>
          )}
          {privateFailure !== undefined && <button type="button" className="btn" onClick={() => { setPrivateRevision((revision) => revision + 1); }} disabled={running || clearing || privateLoading}>{t('scan.checkpoint.retry')}</button>}
        </div>
      </div>
      <div role="status" aria-live="polite" className="status">
        {progress !== undefined && t('scan.progress', { block: progress.nextBlock.toString(), scanned: String(progress.scanned), matches: String(progress.matches), hasSkipped: progress.skipped > 0 ? 'yes' : 'no', skipped: String(progress.skipped), limit: progress.limitReached ? 'yes' : 'no' })}
        {running && progress === undefined && t('scan.starting')}
      </div>
      {done !== undefined && <Notice kind={done.status === 'finished' ? 'ok' : 'warn'}>{done.messages.map((m) => show(m, t)).join(' ')}</Notice>}
      {privacyNote !== undefined && <Notice kind="info" title={t('scan.privacySet.title')}>{describePrivacySet(privacyNote, t)}</Notice>}
      {routerOnlyNote !== undefined && <Notice kind="warn">{routerOnlyNote}</Notice>}
      <div aria-live="polite">{startNote !== undefined && <Notice kind="warn">{show(startNote, t)}</Notice>}</div>
      <div aria-live="polite">{lagNote !== undefined && <Notice kind="warn">{show(lagNote, t)}</Notice>}</div>
      {error !== undefined && (isNeedsRpcMessage(error) ? <NeedsRpcNotice kind="error">{show(error, t)}</NeedsRpcNotice> : <Notice kind="error">{show(error, t)}</Notice>)}
      {privateFailure !== undefined && <Notice kind="error">{show(privateFailure, t)}</Notice>}
      <div aria-live="polite">
        {(autoCheck === 'stopped' || (autoRescan && error !== undefined)) && <Notice kind="warn">{t('scan.autoRescan.stopped')}</Notice>}
      </div>

      <Matches
        chainId={chainId}
        matches={scopedMatches}
        liveMatches={signingMatches}
        exportRpc={ownsCurrentScope ? scanOwner.exportRpc : undefined}
        sellerSignerPublicKey={app.session.signerPublicKey}
        receiptSignerPublicKey={ownsCurrentScope ? scanOwner.signerPublicKey : undefined}
      />
      <ReconciliationLedger
        chainId={chainId}
        sellerKeyId={keyId}
        matches={liveMatches}
        scanMatchesCurrentScope={ownsCurrentScope}
        freshLateMatches={ownsCurrentScope && !running ? lateReview?.matches : undefined}
        verifyLateEvidence={ownsCurrentScope && !running ? lateReview?.verify : undefined}
        onLateEvidenceRefused={(affected, state) => {
          if (!ownsCurrentScope || lateReview === undefined) return;
          if (state === 'pending') {
            stopAutomaticChecks();
            setLateReview({ ...lateReview, withheld: affected });
            return;
          }
          // Keep unrelated live payments and the disputed observations. Only a fresh scan can restore the actions.
          const history = new WeakSet(app.matches.filter((m) => scanOwner.history.has(m) || affected.has(m)));
          setScanOwner({ ...scanOwner, history });
          setLateReview({ verify: lateReview.verify, matches: lateReview.matches.filter((m) => !affected.has(m)) });
          if (state === 'failed') setError(msg('ledger.late.recheckFailed'));
        }}
        onAnnounce={app.announce}
      />
      <Tags key={chainId} chainId={chainId} sellerKeyId={keyId} />
    </section>
  );
}

/** L4-01: blocks too large to fetch whole were checked for router-posted announcements only; say which. */
function describeRouterOnly(blocks: readonly bigint[], t: T): string | undefined {
  if (blocks.length === 0) return undefined;
  const shown = blocks.slice(0, 5).map(String).join(', ');
  const list = blocks.length > 5 ? t('scan.routerOnly.more', { shown, count: String(blocks.length - 5) }) : shown;
  return t('scan.routerOnly', { list, single: blocks.length === 1 ? 'yes' : 'no' });
}

function describe(m: ScanMatch, chainId: number, t: T): string {
  if (m.metadata === undefined) return t('scan.match.unknownLayout');
  if (m.metadata.kind === 'native') return `${formatUnits(m.metadata.netAmount, 18)} ${findChain(chainId)?.nativeSymbol ?? 'native'}`;
  const token = tokensForChain(chainId).find((x) => x.address.toLowerCase() === m.metadata?.token.toLowerCase());
  return token === undefined ? t('scan.match.unlistedToken', { amount: m.metadata.netAmount.toString(), token: m.metadata.token }) : `${formatUnits(m.metadata.netAmount, token.decimals)} ${token.symbol}`;
}

function Matches(props: { readonly exportRpc: ExportRpc | undefined; readonly chainId: number; readonly matches: readonly ScanMatch[]; readonly liveMatches: readonly ScanMatch[]; readonly sellerSignerPublicKey: string; readonly receiptSignerPublicKey: string | undefined }): ReactNode {
  const t = useScanT();
  const latestT = useLatestScanT(t);
  const app = useApp();
  const services = useServices();
  const [tags, setTags] = useState<Readonly<Record<string, string>>>({});
  const [label, setLabel] = useState<Readonly<Record<string, string>>>({});
  const [err, setErr] = useState<ScanText | undefined>(undefined);
  const access = useSyncExternalStore(services.vault.subscribeAccess, services.vault.getAccessRevision);
  const [displayAccess, setDisplayAccess] = useState(access);
  const unlocked = services.vault.unlocked;
  const matches = props.matches;
  const cardIdPrefix = useId();
  if (displayAccess !== access) {
    setDisplayAccess(access);
    setTags({});
    setLabel({});
    setErr(undefined);
  }

  useEffect(() => {
    let live = true;
    if (!unlocked) {
      setTags({});
      return;
    }
    void (async () => {
      const next: Record<string, string> = {};
      for (const m of matches) {
        // A failed read also yields to a lock, navigation, or a replacement result list.
        if (!live || services.vault.getAccessRevision() !== access) return;
        try {
          const tag = await services.vault.find(props.chainId, m.stealthAddress);
          if (!live || services.vault.getAccessRevision() !== access) return;
          if (tag !== undefined) next[m.announcement.id] = tag.clientLabel;
        } catch {
          /* undecryptable tags are reported in the tag list */
        }
      }
      if (live && services.vault.getAccessRevision() === access) setTags(next);
    })();
    return () => {
      live = false;
    };
  }, [matches, unlocked, services, props.chainId, access]);

  if (matches.length === 0) return <p className="hint">{t('scan.matches.none')}</p>;
  const shared = sharedRouterAddresses(matches);
  const live = new Set(props.liveMatches);
  return (
    <div>
      <h3>{t('scan.matches.heading')}</h3>
      {live.size > 0 && <StealthExportArchive matches={props.liveMatches} chainId={props.chainId} rpc={props.exportRpc} announce={app.announce} />}
      {err !== undefined && <Notice kind="error">{show(err, t)}</Notice>}
      {shared.size > 0 && <Notice kind="warn">{t('scan.matches.sharedAddress')}</Notice>}
      <ul className="plain-list matches">
        {matches.map((m, index) => {
          const id = m.announcement.id;
          // Per-card controls repeat in every card, so each is named by the payment it acts on: its position (unique even
          // for identical payments) and its amount and block. Both elements sit inside the card, so masking removes them with it.
          const ref = `${cardIdPrefix}-${String(index)}`;
          const labelIds = `${ref}-position ${ref}-summary`;
          const named = (own: string): string => `${own} ${labelIds}`;
          return (
            <li key={id} className="card">
              {!live.has(m) && <Notice kind="warn">{t('scan.earlier.history')}</Notice>}
              <p>
                <span id={`${ref}-position`} className="sr-only">{t('scan.a11y.matchPosition', { position: String(index + 1), total: String(matches.length) })}</span>{' '}
                <span id={`${ref}-summary`}><strong>{m.receipt === 'verified' ? describe(m, m.chainId, t) : t('scan.match.claimedPrefix', { amount: describe(m, m.chainId, t) })}</strong> {t('scan.match.inBlock', { block: m.announcement.blockNumber.toString() })}</span>
                {m.viaRouter ? '' : ` ${t('scan.match.direct')}`}
                {m.viaRouter && shared.has(m.stealthAddress.toLowerCase()) && ` ${t('scan.match.sharedAddress')}`}
                {!m.tagMatches && ` ${t('scan.match.deepFound')}`}
                {m.receipt === 'claimed' && ` - ${m.viaRouter ? t('scan.match.claimedRouter') : t('scan.match.claimedDirect')}`}
                {m.receipt === 'pending' && ` - ${t('scan.match.pending')}`}
              </p>
              <p>{t('scan.match.address')} <Mono>{m.stealthAddress}</Mono></p>
              {unlocked && tags[id] !== undefined && <p>{t('scan.match.tag')} <strong className="wrap">{tags[id]}</strong></p>}
              {unlocked && (
                <div className="row">
                  <div className="field">
                    <label id={`${ref}-tag-label`} htmlFor={`tag-${id}`}>{t('scan.tag.label')}</label>
                    <input id={`tag-${id}`} aria-labelledby={named(`${ref}-tag-label`)} value={label[id] ?? ''} maxLength={200} onChange={(e) => { setLabel({ ...label, [id]: e.target.value }); }} />
                  </div>
                  <button
                    type="button"
                    id={`${ref}-save`}
                    aria-labelledby={named(`${ref}-save`)}
                    className="btn"
                    onClick={() => {
                      const payload: TagPayload = { stealthAddress: m.stealthAddress, announcementId: id, logIndex: m.announcement.logIndex, clientLabel: label[id] ?? '' };
                      let sessionGuard: () => void;
                      try {
                        sessionGuard = captureSessionGuard();
                      } catch (e) {
                        setErr({ error: captureUserMessage(e) });
                        return;
                      }
                      services.vault.save(props.chainId, payload).then(
                        () => {
                          if (services.vault.getAccessRevision() !== access) return;
                          try {
                            sessionGuard();
                          } catch (e) {
                            // The keys changed while saving: never leave the tags open for the new keys.
                            services.vault.lock();
                            setErr({ error: captureUserMessage(e) });
                            return;
                          }
                          setErr(undefined);
                          setTags((current) => ({ ...current, [id]: payload.clientLabel.trim() }));
                          app.announce(latestT.current('scan.tag.saved'));
                        },
                        (e: unknown) => {
                          if (services.vault.getAccessRevision() !== access) return;
                          setErr({ error: captureUserMessage(e) });
                        },
                      );
                    }}
                  >
                    {t('scan.tag.save')}
                  </button>
                </div>
              )}
              {live.has(m) && m.announcement.schemeId === 1n && (
                <StealthExportPayment match={m} chainId={props.chainId} rpc={props.exportRpc} announce={app.announce} labelContextId={labelIds} />
              )}
              {live.has(m) && m.receipt === 'verified' && m.metadata !== undefined && props.receiptSignerPublicKey !== undefined && props.receiptSignerPublicKey === props.sellerSignerPublicKey && (
                <ReceiptPanel match={m} sellerSignerPublicKey={props.receiptSignerPublicKey} labelContextId={labelIds} />
              )}
              <button type="button" id={`${ref}-sweep`} aria-labelledby={named(`${ref}-sweep`)} className="btn btn-primary" onClick={() => { app.selectForSweep({ match: m, chainId: m.chainId }); app.setView('sweep'); }}>
                {t('scan.sweep')}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Tags(props: { readonly chainId: number; readonly sellerKeyId: string | undefined }): ReactNode {
  const t = useScanT();
  const latestT = useLatestScanT(t);
  const app = useApp();
  const services = useServices();
  const [refreshGeneration, force] = useState(0);
  const [loadedList, setList] = useState<{ readonly access: number; readonly rows: readonly TagPayload[] } | undefined>();
  const [err, setErr] = useState<ScanText | undefined>(undefined);
  const [authorizedSellerKeyId, setAuthorizedSellerKeyId] = useState(props.sellerKeyId);
  const access = useSyncExternalStore(services.vault.subscribeAccess, services.vault.getAccessRevision);
  const list = loadedList?.access === access ? loadedList.rows : undefined;
  const unlocked = services.vault.unlocked && authorizedSellerKeyId === props.sellerKeyId;

  // Session revisions invalidate tag access even when the replacement has the same public keys.
  // Keep this component mounted within a chain so a pending unlock can report its guarded failure.
  useEffect(() => subscribeSession(() => {
    services.vault.lock();
    setAuthorizedSellerKeyId(undefined);
    setList(undefined);
    force((n) => n + 1);
  }), [services.vault]);

  // Re-read the selected chain after unlocking or remounting. The parent keys this component by
  // chain and seller key identity so the previous chain's rows cannot flash during a scope switch.
  // In-flight readbacks belong to the previous effect and are never allowed to repopulate this list.
  useEffect(() => {
    let live = true;
    setList(undefined);
    if (!unlocked) return () => { live = false; };
    let sessionGuard: () => void;
    try {
      sessionGuard = captureSessionGuard();
    } catch {
      return () => { live = false; };
    }
    void services.vault.list(props.chainId).then(
      (next) => {
        if (!live || services.vault.getAccessRevision() !== access) return;
        try { sessionGuard(); } catch { return; }
        setList({ access, rows: next });
      },
      (e: unknown) => {
        if (!live || services.vault.getAccessRevision() !== access) return;
        try { sessionGuard(); } catch { return; }
        setErr({ error: captureUserMessage(e) });
      },
    );
    return () => { live = false; };
  }, [props.chainId, props.sellerKeyId, refreshGeneration, services.vault, unlocked, access]);

  return (
    <div>
      <h3>{t('scan.tags.heading')}</h3>
      <p className="hint">
        {t('scan.tags.hint', { minutes: String(app.settings.lockTimeoutMin) })}
      </p>
      {err !== undefined && <Notice kind="error">{show(err, t)}</Notice>}
      <div className="actions">
        {!unlocked ? (
          <button
            type="button"
            className="btn"
            onClick={() => {
              try {
                const sessionGuard = captureSessionGuard();
                const key = revealViewingKey();
                services.vault.unlock(key).then(
                  () => {
                    try {
                      sessionGuard();
                    } catch (e) {
                      // Unlocked with the previous keys' viewing key: lock again before anything reads or writes tags.
                      services.vault.lock();
                      force((n) => n + 1);
                      setErr({ error: captureUserMessage(e) });
                      return;
                    }
                    setList(undefined);
                    setAuthorizedSellerKeyId(props.sellerKeyId);
                    setErr(undefined);
                    force((n) => n + 1);
                    app.announce(latestT.current('scan.tags.unlocked'));
                  },
                  (e: unknown) => {
                    setErr({ error: captureUserMessage(e) });
                  },
                );
              } catch (e) {
                setErr({ error: captureUserMessage(e) });
              }
            }}
          >
            {t('scan.tags.unlock')}
          </button>
        ) : (
          <button type="button" className="btn" onClick={() => { services.vault.lock(); setList(undefined); force((n) => n + 1); app.announce(t('scan.tags.locked')); }}>
            {t('scan.tags.lock')}
          </button>
        )}
        <button
          type="button"
          className="btn btn-danger"
          onClick={() => {
            let guard: () => void;
            try {
              guard = captureSessionGuard();
            } catch (e) {
              setErr({ error: captureUserMessage(e) });
              return;
            }
            if (window.confirm(t('scan.tags.deleteConfirm'))) {
              try {
                guard();
              } catch (e) {
                setErr({ error: captureUserMessage(e) });
                return;
              }
              services.vault.wipe().then(
                () => {
                  try { guard(); } catch { return; }
                  setList(undefined);
                  force((n) => n + 1);
                  app.announce(latestT.current('scan.tags.deleted'));
                },
                (e: unknown) => {
                  try { guard(); } catch { return; }
                  setErr({ error: captureUserMessage(e) });
                },
              );
            }
          }}
        >
          {t('scan.tags.deleteAll')}
        </button>
      </div>
      {unlocked && list !== undefined && (
        <ul className="plain-list">
          {list.map((tg) => (
            <li key={tg.announcementId}>
              <span className="wrap">{tg.clientLabel}</span> <Mono>{tg.stealthAddress}</Mono>
            </li>
          ))}
          {list.length === 0 && <li>{t('scan.tags.none')}</li>}
        </ul>
      )}
    </div>
  );
}
