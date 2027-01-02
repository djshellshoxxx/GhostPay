import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { WalletDisclosureProvider } from './components/WalletDisclosure';
import { SessionPresentationBoundary } from './components/SessionPresentationBoundary';
import { PrivacyControls } from './components/PrivacyControls';
import { LockNowButton } from './components/LockNowButton';
import { SensitiveContent } from './components/SensitiveContent';
import { PrivacyProvider, usePrivacyModePreference } from './lib/privacyMode';
import type { RpcClient } from '@ghostpay/chain-adapters';
import { clearFragment, readInvoiceFragment } from './lib/fragment';
import { classifyQrText } from './lib/qrClassify';
import { loadedKeysRecoverable } from './lib/keyVault';
import { useServices } from './lib/services';
import { sameRpcEndpoints, sameRpcSelection, savedRpcSelection, settingsRpcOptions } from './lib/rpcTiming';
import { SCAN_PRIVACY_KEY } from './lib/scanPrivacy';
import { useViewHistory } from './lib/useViewHistory';
import { captureSessionVersionGuard, clearSession, getSessionBackup, getSessionPublic, hasSession, isSessionSuspended, sessionHasExternalCopy, subscribeSession, subscribeSessionBackup, subscribeSessionExpiryCheck, suspendSession } from './lib/session';
import { cancelClipboardCleanup, resetsClipboardPreference } from './lib/clipboardPrivacy';
import { hasDuplicateSecondaryRpc, settingsFromText, mergeSettings, pruneSessionOnlyAgainst, retainSessionOnlyFor, withSessionOnlyRpc, writeSettings, storedSettingsText, SETTINGS_KEY, type Settings as SettingsData } from './lib/settings';
import { UserFacingError } from './lib/errors';
import { AppContext, useApp, VIEW_LABELS, type AppState, type ViewId } from './state';
import { RegistryView } from './features/registry/RegistryView';
import { About } from './views/About';
import { CreateInvoice } from './views/CreateInvoice';
import { Home } from './views/Home';
import { Pay } from './views/Pay';
import { Scan } from './views/Scan';
import { BackupGate, SellerKeys } from './views/SellerKeys';
import { Settings } from './views/Settings';
import { Sweep } from './views/Sweep';
import { pagesOriginAllowsPayments } from './lib/pagesOrigin';
import { Notice } from './components/Common';
import { ErrorBoundary } from './components/ErrorBoundary';
import { BrowserChecks } from './components/BrowserChecks';
import { CopiedBackupNotice } from './components/SecretBackup';
import { notifyAppLock, onAppLockRequest, runWithAppLockReason, type AppLockReason } from './lib/appLock';
import { FRAME_REFUSAL, embedModeEnabled, frameRefusesView, isFramed } from './lib/frameGuard';
import { useBrowserOnline } from './lib/browserOnline';

/** How often the idle lock compares the wall clock with the last activity, for devices whose timers paused in sleep (GP-PAGES-04). */
export const IDLE_CHECK_MS = 20_000;

interface IdleObservation { readonly wall: number; readonly monotonic: number }
interface IdleLease {
  readonly session: ReturnType<typeof getSessionPublic>;
  activity: IdleObservation | undefined;
  observed: IdleObservation | undefined;
  expired: boolean;
  /** Why this lease's lock ran: inactivity, or a deliberate lock from this or another tab (#286 item 3). */
  reason?: AppLockReason;
  /** True if an idle lock kept a plain public Pay fragment open; a later manual lock must still revoke it. */
  preservedPlain?: boolean;
}

/** A clock observation is one indivisible sample. Unknown/negative clocks never establish a new lease. */
function observeIdleClocks(): IdleObservation | undefined {
  try {
    const wall = Date.now();
    const monotonic = performance.now();
    return Number.isFinite(wall) && wall >= 0 && Number.isFinite(monotonic) && monotonic >= 0
      ? { wall, monotonic } : undefined;
  } catch {
    return undefined;
  }
}
import { SOURCE_TRANSLATOR, useI18nOptional } from './i18n/context';
import type { MessageKey } from './i18n/catalog';
import { ShellProfileContext } from './lib/buildProfile';

export type ExtraViews = Readonly<Partial<Record<ViewId, ReactNode>>>;
export interface AppShellProps {
  readonly order: readonly ViewId[];
  readonly extraViews?: ExtraViews;
  readonly sellerArchive?: ReactNode;
  /** Optional full-profile content stays inside the main landmark, after the skip link and navigation. */
  readonly mainPrelude?: ReactNode;
  readonly profile?: 'full' | 'lean';
}

/** True only when chains are enabled and every one is a test network: the shell's "Testnet only" badge. */
export function isTestnetOnly(chains: readonly { readonly testnet: boolean }[]): boolean {
  return chains.length > 0 && chains.every((chain) => chain.testnet);
}

export const CORE_ORDER: readonly ViewId[] = Object.freeze<ViewId[]>(['home', 'seller', 'create', 'pay', 'scan', 'sweep', 'registry', 'settings', 'about']);

/** Shown instead of a key, sweep or settings view while the page is framed by another site (SEC-18). */
function FrameRefusal(): ReactNode {
  return (
    <Notice kind="warn" title={FRAME_REFUSAL.title}>
      {FRAME_REFUSAL.body}{' '}
      {/* The app root without the current fragment: an invoice link is never handed to the new tab. */}
      <a href="./" target="_blank" rel="noopener noreferrer">{FRAME_REFUSAL.action}</a>
    </Notice>
  );
}

function ViewSwitch(props: { readonly view: ViewId; readonly extraViews: ExtraViews; readonly profile: 'full' | 'lean'; readonly sellerArchive?: ReactNode; readonly framedRefusal: boolean }): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const app = useApp();
  if (props.framedRefusal) return <FrameRefusal />;
  switch (props.view) {
    case 'home':
      return <Home />;
    case 'seller':
      return <SellerKeys archive={props.sellerArchive} />;
    case 'create':
      // An invoice invites payments that only these keys can sweep: no invoice until they are backed up or the risk is waived (L1-01).
      // Also when only a signing key generated at a hex import is unsaved: invoices are signed with it (C-R10).
      return <BackupGate heading={t(VIEW_LABELS.create)}><CreateInvoice supportedOnly={props.profile === 'lean'} /></BackupGate>;
    case 'pay':
      return <Pay supportedOnly={props.profile === 'lean'} />;
    case 'scan': {
      // Scan opens its own clients. A prior record returning cannot authorize a different route.
      const baseline = app.unsavedRpcBaseline;
      if (app.isSettingsSaveUnconfirmed?.() && (
        JSON.stringify(app.settings.rpcUrls) !== JSON.stringify(baseline?.rpcUrls) ||
        JSON.stringify(app.settings.rpcUrlsSecondary) !== JSON.stringify(baseline?.rpcUrlsSecondary)
      )) return <Notice kind="warn">{t('settings.saveUnconfirmed')}</Notice>;
      return <Scan />;
    }
    case 'sweep':
      return <Sweep />;
    case 'registry':
      return <RegistryView />;
    case 'settings':
      return <Settings />;
    case 'about':
      return <About />;
    default:
      return props.profile === 'lean' ? <Home /> : (props.extraViews[props.view] ?? <Home />);
  }
}

export function AppShell(props: AppShellProps): ReactNode {
  const profile = props.profile ?? 'full';
  const online = useBrowserOnline();
  const extraViews = props.extraViews ?? {};
  const order = profile === 'lean' ? props.order.filter((id) => CORE_ORDER.includes(id)) : props.order;
  const services = useServices();
  const testnetOnly = isTestnetOnly(services.chains);
  const [fragment, setFragment] = useState<string | undefined>(() => readInvoiceFragment(window.location));
  const { view: selectedView, setView, openLinkedView } = useViewHistory(order);
  // The stored text this tab last read or wrote: a different one means another tab has saved since.
  const settingsText = useRef<string | null | undefined>(undefined);
  const [settings, setSettings] = useState<SettingsData>(() => {
    settingsText.current = storedSettingsText();
    // Session-only endpoints (TM4) survive a remount within this page; a fresh page load has none.
    const raw = settingsFromText(settingsText.current);
    pruneSessionOnlyAgainst(raw);
    return withSessionOnlyRpc(raw);
  });
  const [unsavedRpcBaseline, setUnsavedRpcBaseline] = useState<SettingsData>();
  // A tab-only delay can outlive the RPC baseline. Distinguish no saved record from an explicit Off.
  const [savedClipboardDelaySec, setSavedClipboardDelaySec] = useState(() =>
    settingsText.current == null ? undefined : settings.invoiceLinkClipboardDelaySec);
  const [scan, setScan] = useState<Pick<AppState, 'matches' | 'scanSnapshot'>>({ matches: [] });
  const setMatches = useCallback<AppState['setMatches']>((matches, scanSnapshot) => {
    setScan({ matches, scanSnapshot });
  }, []);
  const [sweepTarget, selectForSweep] = useState<AppState['sweepTarget']>(undefined);
  const [live, setLive] = useState<string | { readonly key: MessageKey }>('');
  // The status region reports what happened on the selected view, so choosing another view (tab, Back/Forward)
  // clears it. A lock changes only the displayed view (suspension shows Seller keys) and keeps its message.
  const [liveView, setLiveView] = useState(selectedView);
  if (liveView !== selectedView) {
    setLiveView(selectedView);
    setLive('');
  }
  // Show the wipe notice until a new seller is loaded or the user dismisses it.
  const [idleWipedAfterMinutes, setIdleWipedAfterMinutes] = useState<number>();
  const [lockWiped, setLockWiped] = useState(false);
  const [lockReason, setLockReason] = useState<AppLockReason>('idle');
  const session = useSyncExternalStore(subscribeSession, getSessionPublic);
  const suspended = useSyncExternalStore(subscribeSession, isSessionSuspended);
  const view = suspended ? 'seller' : profile === 'lean' && !CORE_ORDER.includes(selectedView) ? 'home' : selectedView;
  const idleFragmentRef = useRef({ view, fragment });
  useLayoutEffect(() => {
    idleFragmentRef.current = { view, fragment };
  }, [view, fragment]);
  const preservePlainOnIdleRef = useRef(false);
  const keepPlainFragmentOnIdle = useCallback(
    (): boolean => preservePlainOnIdleRef.current && !hasSession() && !services.vault.unlocked,
    [services.vault],
  );
  const backup = useSyncExternalStore(subscribeSessionBackup, getSessionBackup);
  const i18n = useI18nOptional();
  const t = i18n?.t ?? SOURCE_TRANSLATOR.t;
  const locale = i18n?.locale ?? 'en';
  const guideLanguage = locale === 'en' ? '' : ` (${t('pagesMirror.english')})`;
  const main = useRef<HTMLElement>(null);
  const first = useRef(true);
  // Framed by another site outside the explicit embed mode: key, sweep and settings views are refused (SEC-18).
  const [framed] = useState(() => isFramed(window));
  const embedMode = embedModeEnabled(import.meta.env.VITE_EMBED_IFRAME, profile);
  const rpcSettings = useRef(settings);
  const rpcCache = useRef<{
    selection: ReturnType<typeof savedRpcSelection>;
    controller: AbortController;
    clients: Map<string, Promise<RpcClient>>;
  }>(undefined);
  const revokeRpcClients = useCallback(() => {
    rpcCache.current?.controller.abort();
    rpcCache.current = undefined;
  }, []);
  // A payment review can outlive its cached RPC. Once the second provider is permitted again,
  // invalidate any single-provider review before another request or wallet handoff.
  const checkout = useRef<{ primaryOnly: boolean } | undefined>(undefined);
  useLayoutEffect(() => {
    checkout.current = view === 'pay' ? { primaryOnly: false } : undefined;
  }, [view, fragment]);
  const requireFreshReview = useCallback((selection: ReturnType<typeof savedRpcSelection>): boolean => {
    if (!checkout.current?.primaryOnly || selection.secondaryBlocked) return false;
    checkout.current.primaryOnly = false;
    revokeRpcClients();
    // Pay tracks the settings object it reviewed. Preserve this tab's choices, including unsaved endpoints.
    setSettings((current) => ({ ...current }));
    return true;
  }, [revokeRpcClients]);
  // A write can land even when its readback fails. Invalidate retained callbacks immediately,
  // including across a return to the previous record before React renders or a notice arrives.
  const [saveState, setSaveState] = useState({ indeterminate: false });
  const latestSave = useRef(saveState);
  const setIndeterminate = useCallback((indeterminate: boolean) => {
    if (latestSave.current.indeterminate === indeterminate) return;
    latestSave.current = { indeterminate };
    setSaveState(latestSave.current);
    revokeRpcClients();
    cancelClipboardCleanup();
  }, [revokeRpcClients]);
  // Configuration/service rerenders do not count as activity. Only actual key installation starts a new session lease.
  const idleLease = useRef<IdleLease | undefined>(undefined);

  // Adopt changes from another tab and retire clients for replaced endpoints. Wallet attempts and sweep locks stay.
  const adoptStoredSettings = useCallback((event?: StorageEvent): void => {
    const previous = settingsText.current;
    const next = storedSettingsText();
    const reconciling = latestSave.current.indeterminate;
    if (reconciling && next === undefined) return;
    settingsText.current = next;
    setIndeterminate(false);
    // This tab's session-only endpoints are never stored; keep them when adopting another tab's save.
    const raw = settingsFromText(settingsText.current);
    pruneSessionOnlyAgainst(raw);
    const stored = withSessionOnlyRpc(raw);
    if (!sameRpcEndpoints(rpcSettings.current, stored)) revokeRpcClients();
    rpcSettings.current = stored;
    setUnsavedRpcBaseline(undefined);
    const eventReset = event !== undefined && resetsClipboardPreference(event);
    const resetClipboard = reconciling || eventReset || (previous != null && settingsText.current == null) ||
      settingsFromText(previous).invoiceLinkClipboardDelaySec !== stored.invoiceLinkClipboardDelaySec;
    if (resetClipboard && !eventReset && !reconciling) cancelClipboardCleanup();
    setSavedClipboardDelaySec(settingsText.current == null ? undefined : stored.invoiceLinkClipboardDelaySec);
    setSettings((current) => mergeSettings(current, resetClipboard ? stored : {
      ...stored, invoiceLinkClipboardDelaySec: current.invoiceLinkClipboardDelaySec,
    }));
  }, [revokeRpcClients, setIndeterminate]);
  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === SETTINGS_KEY) adoptStoredSettings(event);
      if (event.key === null || event.key === SCAN_PRIVACY_KEY) {
        const selection = savedRpcSelection();
        if (!requireFreshReview(selection) && rpcCache.current && !sameRpcSelection(rpcCache.current.selection, selection)) revokeRpcClients();
      }
    };
    window.addEventListener('storage', onStorage);
    // Saved between the first read and this subscription.
    if (storedSettingsText() !== settingsText.current) adoptStoredSettings();
    return () => { window.removeEventListener('storage', onStorage); revokeRpcClients(); };
  }, [adoptStoredSettings, requireFreshReview, revokeRpcClients]);

  // Remove a sensitive invoice fragment on initial load and when the user re-enables automatic clearing.
  // Hash changes arriving later are handled by the listener below.
  useEffect(() => {
    if (readInvoiceFragment(window.location) !== undefined && settings.autoClearFragment) {
      clearFragment(window.location, window.history);
    }
  }, [settings.autoClearFragment]);

  useEffect(() => {
    const onHash = (): void => {
      const f = readInvoiceFragment(window.location);
      if (f === undefined) return;
      openLinkedView('pay', () => {
        setFragment(f);
        // A new invoice is a new page even when Pay is already selected.
        setLive('');
      });
      // Also while Settings asks about unsaved edits: the address bar never waits for that answer.
      if (settings.autoClearFragment) clearFragment(window.location, window.history);
    };
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
    };
  }, [openLinkedView, settings.autoClearFragment]);

  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-theme', settings.theme);
  }, [settings.theme]);

  // Tag keys derived from one seller identity must never serve another: lock local tags whenever keys change (L1-04).
  useEffect(() => subscribeSession(() => {
    services.vault.lock();
    if (hasSession()) { setIdleWipedAfterMinutes(undefined); setLockWiped(false); }
  }), [services]);

  // GP-PAGES-04: expire authority synchronously; custody checks decide only whether retained boxes can be disposed.
  // A sole copy remains available to the existing encrypted backup path, never to ordinary signing/scanning/export.
  useEffect(() => {
    const minutes = settings.lockTimeoutMin;
    const timeoutMs = minutes * 60_000;
    const freshLease = (): IdleLease => {
      const observation = observeIdleClocks();
      return { session: getSessionPublic(), activity: observation, observed: observation, expired: false };
    };
    const previous = idleLease.current;
    let lease = previous?.session === getSessionPublic() ? previous : undefined;
    lease ??= freshLease();
    // A concrete local binding lets queued callbacks compare object identity after any session replacement.
    let current: IdleLease = lease;
    idleLease.current = current;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timerRevision = 0;
    let lockRevision = 0;
    const cancelTimer = (): void => {
      timerRevision++;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const overdue = (now: IdleObservation | undefined): boolean => {
      const { activity, observed } = current;
      if (now === undefined || activity === undefined || observed === undefined) return true;
      const rolledBack = now.wall < observed.wall || now.monotonic < observed.monotonic;
      current.observed = now;
      return rolledBack || now.wall - activity.wall >= timeoutMs || now.monotonic - activity.monotonic >= timeoutMs;
    };
    const retainedNotice = (reason: AppLockReason): void => {
      const backupState = getSessionBackup();
      const idle = reason === 'idle';
      setLive({ key: backupState?.signerOnly === true ? (idle ? 'app.idle.keptSigner' : 'app.lock.keptSigner')
        : backupState?.verified === true ? (idle ? 'app.idle.keptUnconfirmed' : 'app.lock.keptUnconfirmed')
        : backupState?.backedUp === true ? (idle ? 'app.idle.keptUnverified' : 'app.lock.keptUnverified')
        : idle ? 'app.idle.kept' : 'app.lock.kept' });
    };
    const finishLock = (expected: IdleLease): void => {
      const reason = expected.reason ?? 'idle';
      const revision = ++lockRevision;
      const unchanged = captureSessionVersionGuard();
      const stillCurrent = (): boolean => {
        if (!active || current !== expected || revision !== lockRevision) return false;
        try { unchanged(); return true; } catch { return false; }
      };
      void loadedKeysRecoverable().then((recoverable) => {
        if (!stillCurrent()) return;
        // Browser storage may disappear on New Identity or when the last private window closes.
        if (!recoverable || !sessionHasExternalCopy()) { retainedNotice(reason); return; }
        clearSession();
        setIdleWipedAfterMinutes(reason === 'idle' ? minutes : undefined);
        setLockWiped(reason !== 'idle');
        setLive({ key: reason === 'idle' ? 'app.idle.wiped' : 'app.lock.wiped' });
      }, () => {
        // An unavailable custody check must preserve the copy and the suspended authority, with no unhandled promise.
        if (stillCurrent()) retainedNotice(reason);
      });
    };
    // Browser history writes may be refused. Never let URL cleanup interrupt lock or sole-copy handling.
    const clearLockFragment = (): void => {
      try { clearFragment(window.location, window.history); } catch { /* The hash may remain in the address bar. */ }
    };
    // A deliberate lock (this tab's Lock now, or another tab's) takes the same path as inactivity (#286 item 3).
    const lock = (reason: AppLockReason = 'idle'): void => {
      if (!active) return;
      if (current.expired) {
        // An idle lock without seller keys or unlocked tags may leave a plain Pay fragment open; a deliberate lock must still revoke it.
        if (reason === 'manual' && current.preservedPlain === true) {
          current.preservedPlain = false;
          current.reason = 'manual';
          preservePlainOnIdleRef.current = false;
          try { services.vault.lock(); } catch { /* Best effort; keep revoking the remaining surfaces. */ }
          setLockReason('manual');
          notifyAppLock('manual');
          setMatches([]);
          selectForSweep(undefined);
          setFragment(undefined);
          if (readInvoiceFragment(window.location) !== undefined) clearLockFragment();
          if (!hasSession()) setLive({ key: 'app.lock.tagsLocked' });
        }
        return;
      }
      const expected = current;
      current.expired = true;
      current.reason = reason;
      current.preservedPlain = false;
      cancelTimer();
      const hadSession = hasSession();
      const tagsWereUnlocked = services.vault.unlocked;
      const isPlainInvoice = (value: string | undefined): boolean => {
        if (value === undefined) return false;
        const kind = classifyQrText(value);
        return kind.family === 'invoice-link' && kind.form === 'fragment' && kind.protection === 'plain';
      };
      const open = idleFragmentRef.current;
      const hashFragment = readInvoiceFragment(window.location);
      const keepPlainInPay = reason === 'idle' && !hadSession && !tagsWereUnlocked && open.view === 'pay' && isPlainInvoice(open.fragment);
      if (hashFragment !== undefined && !(keepPlainInPay && isPlainInvoice(hashFragment))) {
        clearLockFragment();
      }
      preservePlainOnIdleRef.current = keepPlainInPay;
      try {
        // Revoke the generation before notifying views or awaiting IndexedDB. Pending imports/borrows fail immediately.
        runWithAppLockReason(reason, () => {
          suspendSession();
        });
        try { services.vault.lock(); } catch { /* Best effort; notifyAppLock must still run. */ }
        setLockReason(reason);
        notifyAppLock(reason);
      } finally {
        preservePlainOnIdleRef.current = false;
      }
      setMatches([]);
      selectForSweep(undefined);
      const stillPreserve = keepPlainInPay && current === expected && !hasSession() && !services.vault.unlocked;
      if (current === expected) current.preservedPlain = stillPreserve;
      const postHash = readInvoiceFragment(window.location);
      if (postHash !== undefined && !(stillPreserve && isPlainInvoice(postHash))) {
        clearLockFragment();
      }
      if (!stillPreserve) setFragment(undefined);
      // A synchronous listener may have installed a new wallet. Never apply the old lock's custody answer to it.
      if (current !== expected || getSessionPublic() !== expected.session) return;
      if (!hasSession()) {
        if (reason !== 'idle' || tagsWereUnlocked) {
          setLive({ key: reason === 'idle' ? 'app.idle.tagsLocked' : 'app.lock.tagsLocked' });
        }
        return;
      }
      finishLock(expected);
    };
    const schedule = (delay: number): void => {
      cancelTimer();
      const revision = timerRevision;
      const expected = current;
      timer = setTimeout(() => {
        if (active && revision === timerRevision && current === expected) lock();
      }, delay);
    };
    const start = (now: IdleObservation | undefined): void => {
      if (current.expired) {
        // Replacing an effect must retire its asynchronous answer without leaving a recoverable copy inaccessible.
        if (hasSession()) finishLock(current);
        return;
      }
      if (now === undefined || overdue(now)) { lock(); return; }
      const activity = current.activity;
      if (activity === undefined) { lock(); return; }
      schedule(Math.min(timeoutMs - (now.wall - activity.wall), timeoutMs - (now.monotonic - activity.monotonic)));
    };
    const onSession = (): void => {
      if (!active || getSessionPublic() === current.session) return;
      cancelTimer();
      lockRevision++;
      if (getSessionPublic() === undefined) {
        // A wipe is not new activity. Preserve the expired latch so restoration events cannot emit duplicate locks.
        current = { ...current, session: undefined };
        idleLease.current = current;
        if (!current.expired) start(observeIdleClocks());
      } else {
        current = freshLease();
        idleLease.current = current;
        start(current.activity);
      }
    };
    const check = (): void => {
      if (!active) return;
      if (getSessionPublic() !== current.session) { onSession(); return; }
      if (!current.expired && overdue(observeIdleClocks())) lock();
    };
    const arm = (): void => {
      if (!active) return;
      if (current.expired) {
        // Fresh post-lock input needs a cleanup timer for recovery/unlock passphrases. This renews only that UI
        // deadline: session authority stays suspended until normal import/unlock. Keep this lease's identity so
        // activity cannot cancel an outstanding custody decision for the already-revoked session.
        const now = observeIdleClocks();
        current.activity = now;
        current.observed = now;
        current.expired = false;
        start(now);
        return;
      }
      const now = observeIdleClocks();
      if (now === undefined || overdue(now)) { lock(); return; }
      current.activity = now;
      schedule(timeoutMs);
    };
    const unsubscribeExpiry = subscribeSessionExpiryCheck(check);
    const unsubscribeRequest = onAppLockRequest(() => { lock('manual'); });
    const unsubscribeSession = subscribeSession(onSession);
    start(previous === current ? observeIdleClocks() : current.activity);
    const interval = setInterval(check, IDLE_CHECK_MS);
    // Capture runs before React/target handlers can start a protected operation with the first input after sleep.
    window.addEventListener('pointerdown', arm, true);
    window.addEventListener('keydown', arm, true);
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    window.addEventListener('pagehide', check);
    document.addEventListener('visibilitychange', check);
    document.addEventListener('resume', check);
    document.addEventListener('freeze', check);
    return () => {
      active = false;
      lockRevision++;
      cancelTimer();
      clearInterval(interval);
      unsubscribeExpiry();
      unsubscribeRequest();
      unsubscribeSession();
      window.removeEventListener('pointerdown', arm, true);
      window.removeEventListener('keydown', arm, true);
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
      window.removeEventListener('pagehide', check);
      document.removeEventListener('visibilitychange', check);
      document.removeEventListener('resume', check);
      document.removeEventListener('freeze', check);
    };
  }, [services, settings.lockTimeoutMin, setMatches]);

  // A cached local-vault copy can disappear in another tab before this tab learns about it. Closing is synchronous:
  // protect loaded keys unless a full verified copy exists outside this browser profile (SEC-40). Check custody at
  // the event so a verification or wallet switch takes effect immediately.
  const loadedKeys = session !== undefined;
  useEffect(() => {
    if (!loadedKeys) return;
    // preventDefault is the standard; a truthy returnValue covers older engines.
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      if (!hasSession() || sessionHasExternalCopy()) return;
      e.preventDefault(); e.returnValue = true;
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => { window.removeEventListener('beforeunload', onBeforeUnload); };
  }, [loadedKeys]);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    // A new invoice deep link must move focus even when Pay is already selected.
    // Benign anchor changes do not update fragment and must not steal focus.
    const el = main.current;
    if (el === null) return;
    el.focus({ preventScroll: true });
    // At 320px the banner and header can fill the first screen. Bring short views (heading + notice)
    // or an off-screen heading into view with block: 'nearest' without scrolling away the header when visible.
    const mainRect = el.getBoundingClientRect();
    if (mainRect.height <= window.innerHeight) {
      el.scrollIntoView?.({ block: 'nearest' });
    } else {
      const heading = el.querySelector<HTMLElement>('h2');
      if (heading !== null) {
        const rect = heading.getBoundingClientRect();
        if (rect.top < 0 || rect.bottom > window.innerHeight) {
          heading.scrollIntoView?.({ block: 'nearest' });
        }
      }
    }
  }, [view, fragment]);

  const rpcFor = useCallback(
    (slot: 'rpcUrls' | 'rpcUrlsSecondary', url: string | undefined, chainId: number): Promise<RpcClient | undefined> => {
      const selection = savedRpcSelection();
      // Reject retained callbacks as well as another tab's save awaiting its storage event.
      if (saveState !== latestSave.current || selection.settings !== settingsText.current ||
          rpcSettings.current[slot][String(chainId)] !== url || requireFreshReview(selection)) {
        return Promise.reject(new UserFacingError({ key: 'settings.changedElsewhere' }));
      }
      if (saveState.indeterminate) return Promise.reject(new UserFacingError({ key: 'settings.saveUnconfirmed' }));
      const chain = services.chains.find((c) => c.chainId === chainId);
      if (url === undefined || chain === undefined) return Promise.resolve(undefined);
      // A configured duplicate must fail the cross-check before a cache hit can reuse the primary.
      if (slot === 'rpcUrlsSecondary' && hasDuplicateSecondaryRpc(rpcSettings.current, String(chainId))) {
        return Promise.reject(new UserFacingError({ key: 'manifest.readback.secondRpc' }));
      }
      // Same-tab saves of scan preferences do not send a storage event.
      if (!rpcCache.current || !sameRpcSelection(rpcCache.current.selection, selection)) {
        revokeRpcClients();
        rpcCache.current = { selection, controller: new AbortController(), clients: new Map() };
      }
      const { clients, controller } = rpcCache.current;
      const key = `${String(chainId)}|${url}`;
      let opening = clients.get(key);
      if (!opening) {
        opening = services.createRpc(chain, url, settingsRpcOptions(selection, controller.signal)).then((client) => {
          if (controller.signal.aborted || !sameRpcSelection(selection)) throw new UserFacingError({ key: 'settings.changedElsewhere' });
          return client;
        });
        clients.set(key, opening);
        opening.catch(() => { clients.delete(key); });
      }
      const review = checkout.current;
      return opening.then((client) => {
        // Even a cached promise can be delivered after a save and a silent restoration.
        if (saveState !== latestSave.current || controller.signal.aborted) throw new UserFacingError({ key: 'settings.changedElsewhere' });
        if (review && slot === 'rpcUrls' && selection.secondaryBlocked && rpcSettings.current.rpcUrlsSecondary[String(chainId)] !== undefined) {
          review.primaryOnly = true;
        }
        return client;
      });
    },
    [services, requireFreshReview, revokeRpcClients, saveState],
  );
  const getRpc = useCallback((id: number) => rpcFor('rpcUrls', settings.rpcUrls[String(id)], id), [rpcFor, settings.rpcUrls]);
  const getSecondaryRpc = useCallback((id: number) => rpcFor('rpcUrlsSecondary', settings.rpcUrlsSecondary[String(id)], id), [rpcFor, settings.rpcUrlsSecondary]);

  const state = useMemo<AppState>(
    () => ({
      view,
      setView,
      settings,
      ...(savedClipboardDelaySec === undefined ? {} : { savedClipboardDelaySec }),
      ...(unsavedRpcBaseline === undefined ? {} : { unsavedRpcBaseline }),
      isSettingsSaveUnconfirmed: () => latestSave.current.indeterminate,
      updateSettings: (s, commit) => {
        if (saveState !== latestSave.current) throw new UserFacingError({ key: 'settings.changedElsewhere' });
        // Values chosen before another tab saved must not replace that tab's choice, even before its notice arrives.
        const current = storedSettingsText();
        if (saveState.indeterminate && current === undefined) throw new UserFacingError({ key: 'settings.saveUnconfirmed' });
        if (current !== settingsText.current) {
          adoptStoredSettings();
          throw new UserFacingError({ key: 'settings.changedElsewhere' });
        }
        // Only now may the caller apply choices the save reads (TM4 session-only endpoints): a refused save above leaves
        // them untouched, so adopting the other tab's save never picks up a refused form's endpoint.
        commit();
        // This tab's own save is authoritative: no session-only mark may outlive the endpoint it was given for.
        retainSessionOnlyFor(s);
        if (!sameRpcEndpoints(rpcSettings.current, s)) revokeRpcClients();
        rpcSettings.current = s;
        if (s.invoiceLinkClipboardDelaySec !== settings.invoiceLinkClipboardDelaySec) cancelClipboardCleanup();
        setSettings(s);
        const result = writeSettings(s, settingsText.current);
        setIndeterminate(result.status === 'indeterminate');
        if (result.status !== 'saved') {
          setUnsavedRpcBaseline(withSessionOnlyRpc(settingsFromText(settingsText.current)));
          return false;
        }
        // Another tab can replace the record immediately after verification. Never adopt a second read as ours.
        settingsText.current = result.text;
        setSavedClipboardDelaySec(s.invoiceLinkClipboardDelaySec);
        setUnsavedRpcBaseline(undefined);
        return true;
      },
      session,
      fragment,
      setFragment,
      ...scan,
      setMatches,
      sweepTarget,
      selectForSweep,
      getRpc,
      getSecondaryRpc,
      announce: setLive,
    }),
    [view, setView, settings, savedClipboardDelaySec, unsavedRpcBaseline, session, fragment, scan, setMatches, sweepTarget, getRpc, getSecondaryRpc, adoptStoredSettings, revokeRpcClients, saveState, setIndeterminate],
  );
  // One gate scope for the life of the shell: a connected wallet keeps working across key or settings changes, which
  // each view's own authority checks handle. Such a change only cancels a review that is open at that moment.
  const [walletDisclosureScope] = useState(() => ({}));
  // A new view or invoice fragment cancels an open review too: it was requested for what was on screen before.
  const walletDisclosureRevision = useMemo(() => ({ session, settings, view, fragment }), [session, settings, view, fragment]);
  // #286 item 1: a temporary reveal belongs to what was on screen; navigation, a new invoice or new keys revoke it.
  const privacyEnabled = usePrivacyModePreference();
  const privacyScope = useMemo(() => ({ session, view, fragment }), [session, view, fragment]);

  return (
    <AppContext.Provider value={state}>
      <SessionPresentationBoundary keepPlainFragmentOnIdle={keepPlainFragmentOnIdle}>
      <PrivacyProvider enabled={privacyEnabled} scope={privacyScope}>
      <WalletDisclosureProvider scope={walletDisclosureScope} revokeOn={walletDisclosureRevision}>
      <a className="skip" href="#main" onClick={(event) => { event.preventDefault(); main.current?.focus(); }}>{t('app.shell.skip')}</a>
      <header className="site-header">
        <div className="brand-row">
          <h1>GhostPay</h1>
          {/* Derived from the enabled chain list, so it cannot claim testnet-only for a build that enables a mainnet. */}
          {testnetOnly && <span className="env-badge">{t('app.shell.testnetBadge')}</span>}
        </div>
        <p className="tagline">{t('app.shell.tagline')}</p>
        <nav aria-label={t('app.shell.main')}>
          <ul className="nav">
            {order.map((v) => (
              <li key={v}>
                <button type="button" className="nav-btn" data-view={v} disabled={suspended && v !== 'seller'} aria-current={view === v ? 'page' : undefined} onClick={() => { setView(v); }}>
                  {t(VIEW_LABELS[v])}
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <div className="header-tools">
          {!framed && <PrivacyControls />}
          {!framed && session !== undefined && !suspended && <LockNowButton onLocked={() => { main.current?.focus(); }} />}
        </div>
      </header>
      <main id="main" tabIndex={-1} ref={main}>
        {/* Only the explicit full embed may run the handshake. Its panel suppresses framed controls. */}
        <SensitiveContent>{!suspended && (!framed || embedMode) && props.mainPrelude}</SensitiveContent>
        {!pagesOriginAllowsPayments() && <Notice kind="warn">{t('app.pagesOriginMismatch')}</Notice>}
        {!online && <Notice kind="warn">{t('app.offline')}</Notice>}
        {suspended && <Notice kind="warn" title={t(lockReason === 'idle' ? 'app.idle.suspended.title' : 'app.lock.suspended.title')}>{t('app.idle.suspended.body')}</Notice>}
        {session !== undefined && backup?.backedUp === true && backup.verified === false && (
          <Notice kind="warn" title={t('app.backup.unverified.title')}>
            {t('app.backup.unverified.body')}
            {view !== 'seller' && <> <button type="button" className="btn" onClick={() => { setView('seller'); }}>{t('app.backup.unverified.action')}</button></>}
          </Notice>
        )}
        {session !== undefined && backup?.backedUp === false && (
          // Payments stay sweepable from typed hex when only the signing key generated for it is unsaved (C-R10).
          <Notice kind="warn" title={backup.signerOnly ? t('app.backup.signerOnly.title') : t('app.backup.title')}>
            {backup.signerOnly ? t('app.backup.signerOnly.body') : t('app.backup.body')}
            {view !== 'seller' && <> <button type="button" className="btn" onClick={() => { setView('seller'); }}>{t('app.backup.action')}</button></>}
          </Notice>
        )}
        {session === undefined && idleWipedAfterMinutes !== undefined && (
          <Notice kind="info">
            {t('app.idle.wipedNotice', { minutes: idleWipedAfterMinutes })}{' '}
            <button type="button" className="btn" onClick={() => { setIdleWipedAfterMinutes(undefined); }}>{t('app.idle.dismiss')}</button>
          </Notice>
        )}
        {session === undefined && lockWiped && (
          <Notice kind="info">
            {t('app.lock.wipedNotice')}{' '}
            <button type="button" className="btn" onClick={() => { setLockWiped(false); }}>{t('app.idle.dismiss')}</button>
          </Notice>
        )}
        <CopiedBackupNotice />
        {/* A render error in a view shows an error panel instead of unmounting the app (G1-01). */}
        <ErrorBoundary resetKey={view} onBack={() => { setFragment(undefined); setView('home'); }}>
          <ShellProfileContext.Provider value={profile}>
            {/* Home and About show only the public deployment: fee schedule, contracts and project text. */}
            <SensitiveContent active={view !== 'home' && view !== 'about'}>
              <ViewSwitch view={view} extraViews={extraViews} profile={profile} sellerArchive={suspended ? undefined : props.sellerArchive} framedRefusal={frameRefusesView(view, framed, embedMode)} />
            </SensitiveContent>
          </ShellProfileContext.Provider>
        </ErrorBoundary>
      </main>
      <SensitiveContent><div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{typeof live === 'string' ? live : t(live.key)}</div></SensitiveContent>
      <footer className="site-footer">
        <BrowserChecks />
        <p>{t('app.shell.footer')}</p>
        <ul className="footer-links">
          <li><a href="./help.html" hrefLang="en" target="_blank" rel="noopener noreferrer">{t('app.shell.help')}{guideLanguage} <span className="sr-only">{t('app.shell.newTab')}</span></a></li>
          <li><a href="./privacy.html" hrefLang="en" target="_blank" rel="noopener noreferrer">{t('app.shell.privacy')}{guideLanguage} <span className="sr-only">{t('app.shell.newTab')}</span></a></li>
          <li><a href="./help.html#technology" hrefLang="en" target="_blank" rel="noopener noreferrer">{t('footer.sources')}{guideLanguage} <span className="sr-only">{t('app.shell.newTab')}</span></a></li>
        </ul>
        {/* Local guide section only: the guide, not this executable page, offers the outbound CDL link. */}
        <p><a className="cdl-home" href="./help.html#circuit-drift-labs" hrefLang="en" target="_blank" rel="noopener noreferrer"><img src="./cdl-mark.svg" alt="" width={32} height={32} /><span>Circuit Drift Labs <span className="sr-only">{t('app.shell.newTab')}</span></span></a></p>
      </footer>
      </WalletDisclosureProvider>
      </PrivacyProvider>
      </SessionPresentationBoundary>
    </AppContext.Provider>
  );
}

// i18n-use: app.idle.tagsLocked app.idle.kept app.idle.wiped settings.changedElsewhere
// i18n-use: app.lock.tagsLocked app.lock.kept app.lock.keptSigner app.lock.keptUnconfirmed app.lock.keptUnverified app.lock.wiped app.lock.suspended.title
