import { subscribeAppLock } from '../lib/appLock';
import { usePresentationGeneration } from '../components/SessionPresentationBoundary';
import { findChain, findToken, type Address } from '@ghostpay/chain-adapters';
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { CopyButton, Field, Mono, Notice } from '../components/Common';
import { isNeedsRpcMessage, NeedsRpcNotice } from '../components/NeedsRpcNotice';
import { DestinationReuseNotice } from '../components/DestinationReuseNotice';
import { SweepAttemptsBackup } from '../components/SweepAttemptsBackup';
import { checkDestinationReuse, isOwnOneTimeAddress } from '../lib/destinationReuse';
import { CameraImporter } from '../components/CameraImporter';
import { useManifest } from '../components/Disclosure';
import { ManifestBanner } from '../components/ManifestBanner';
import { NO_SECONDARY, openSecondaryReadback, verifyManifestForFlow } from '../lib/manifest';
import { UserFacingError, displayMessage, captureUserMessage, type DisplayMessage } from '../lib/errors';
import { formatIsoMillis, formatUnits } from '../lib/format';
import { checkDestination, DIRECT_SWEEP_REVIEW_TTL_SECONDS, directSweep, DirectSweepOutcomeUnknownError, getSweepQuote, isUnresolvedAttempt, readBalance, reconcileSweepLock, reviewDirectSweep, relayedSweep, sweepPermitRefusalKey, sweepPermitSuggestsDirect, RELAYED_EXPIRY_MARGIN_SECONDS, type DirectSweepResult, type DirectSweepReview, type RelayedOrderRef, type SweepLock, type SweepQuoteView, type SweepTarget } from '../lib/sweep';
import { RelayerRefusedError } from '../lib/relayerClient';
import { authorizeEncryptedVault, readEncryptedVault } from '../lib/keyVault';
import { captureSessionGuard, captureSessionVersionGuard, getSessionBackup, subscribeSessionBackup } from '../lib/session';
import { browserStorage, loadScanPrivacy, privatePathForbidsDirect, privatePathSkipsSecondRpc } from '../lib/scanPrivacy';
import { loadEffectiveSettings, loadSettings } from '../lib/settings';
import { useServices } from '../lib/services';
import { abandonSweepAttempt, beginSweepAttempt, discardSweepJournalAfterReview, getSweepAttempt, holdSweepStatusCheck, isSweepJournalBroken, resolveSweepAttempt, retrySweepJournalRead, useApp, useSweepAttempt, useSweepJournalBroken, useSweepJournalProblem } from '../state';
import { MAX_OTHER_HASHES, sameSweepAttempt, SweepJournalUnavailableError } from '../lib/sweepAttemptJournal';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import type { MessageKey } from '../i18n/catalog';

/** The saved RPCs (plus this tab's session-only ones) and scan privacy settings. Another tab can change them meanwhile. */
const savedRoute = (): string => {
  const { rpcUrls, rpcUrlsSecondary } = loadEffectiveSettings();
  return JSON.stringify([rpcUrls, rpcUrlsSecondary, loadScanPrivacy(browserStorage())]);
};

const ATTEMPT_TITLES: Partial<Record<string, MessageKey>> = {
  'unknown-after-handoff': 'sweep.attempt.unknown',
  included: 'sweep.attempt.included',
  reverted: 'sweep.attempt.reverted',
  expired: 'sweep.attempt.expired',
  refused: 'sweep.attempt.refused',
  replaced: 'sweep.attempt.replaced',
};

interface BoundCheckNote {
  readonly chainId: number;
  readonly owner: string;
  readonly expectedHash: string | undefined;
  readonly status: SweepLock['status'];
  readonly message: DisplayMessage;
}

const noteFor = (target: SweepLock, message: DisplayMessage): BoundCheckNote => ({
  chainId: target.chainId,
  owner: target.owner.toLowerCase(),
  expectedHash: target.expectedHash?.toLowerCase(),
  status: target.status,
  message,
});

const isOutcomeUnknownError = (current: DisplayMessage | undefined): boolean =>
  current !== undefined && typeof current === 'object' &&
  (current.key === 'transaction.sweep.unknown' || current.key === 'transaction.sweep.hashMismatch');

function focusRegion(el: HTMLElement | null): void {
  if (el === null) return;
  if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  if (typeof el.focus === 'function') el.focus({ preventScroll: true });
}

export function Sweep(): ReactNode {
  const generation = usePresentationGeneration();
  return <SweepPanel key={generation} />;
}

function SweepPanel(): ReactNode {
  const app = useApp();
  const services = useServices();
  const i18n = useI18nOptional();
  const t = i18n?.t ?? SOURCE_TRANSLATOR.t;
  const latestT = useRef(t); latestT.current = t;
  const sel = app.sweepTarget;
  const chainId = sel?.chainId;
  const manifest = useManifest(chainId);
  const [destination, setDestination] = useState('');
  const seller = app.session?.metaAddress;
  const [selectedMode, setMode] = useState<'relayer' | 'direct'>();
  const [balance, setBalance] = useState<bigint | undefined>(undefined);
  // Every balance lookup names this one-time address to the Settings RPC and needs its own click.
  const [privatePathRequired] = useState(() => privatePathForbidsDirect(loadScanPrivacy(browserStorage())));
  const [skipsSecondRpc] = useState(() => privatePathSkipsSecondRpc(loadScanPrivacy(browserStorage())));
  // A balance read names this one-time address to the Settings RPC. It is consented to for the settings this page was
  // opened with: when another tab has changed them, nothing is sent until Sweep is reopened with the current ones.
  const [routeAtOpen] = useState(savedRoute);
  const routeCurrent = (): boolean => savedRoute() === routeAtOpen;
  // Quotes and signatures go only where this page was opened to send them, also before this tab hears of a change.
  const [relayerAtOpen] = useState(() => loadSettings().relayerUrl);
  const assertRouteCurrent = (): void => {
    if (!routeCurrent() || loadSettings().relayerUrl !== relayerAtOpen) throw new UserFacingError({ key: 'sweep.routeChanged' });
  };
  const balanceOperation = useRef(0);
  // A provider may never answer. Retire this operation and its local admission hold
  // together, without allowing an obsolete response to release a later check.
  const activeCheck = useRef<{ release: () => void } | undefined>(undefined);
  const cancelStatusCheck = useCallback((): void => {
    const check = activeCheck.current;
    activeCheck.current = undefined;
    check?.release();
  }, []);
  // `asked`: this review context has had a read request (so an empty balance means "unknown", not "not read yet");
  // `noRpc`: the last request found no RPC for the chain and sent nothing.
  const [balanceAsked, setBalanceAsked] = useState(false);
  const [balanceNoRpc, setBalanceNoRpc] = useState(false);
  const quoteOperation = useRef(0);
  const [quote, setQuote] = useState<SweepQuoteView | undefined>(undefined);
  const [directReview, setDirectReview] = useState<{ terms: DirectSweepReview; replaces?: SweepLock }>();
  /** The last confirmation used up its review without sending anything, and its error does not say what to do next. */
  const [reviewUsedUp, setReviewUsedUp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayMessage | undefined>(undefined);
  // A late relay response can lose the journal compare-and-swap. Keep its evidence only on the matching order.
  const [relayReply, setRelayReply] = useState<SweepLock | undefined>(undefined);
  const [vaultState, setVaultState] = useState<'checking' | 'empty' | 'saved' | 'error'>('checking');
  const [vaultPass, setVaultPass] = useState('');
  const vaultInput = useRef<HTMLInputElement | null>(null);
  const bindVaultInput = useCallback((field: HTMLInputElement | null): void => {
    if (field === null && vaultInput.current !== null) {
      vaultInput.current.value = '';
      vaultInput.current.removeAttribute('value');
    }
    vaultInput.current = field;
  }, []);
  const [vaultPhase, setVaultPhase] = useState<'idle' | 'authorizing' | 'action'>('idle');
  // Keys tied to a vault keep needing its passphrase even after the saved record is deleted or unreadable (L1-02).
  const vaultStepUp = useSyncExternalStore(subscribeSessionBackup, getSessionBackup)?.vaultStepUp === true;
  const operation = useRef(0);
  const authEpoch = useRef(0);
  // GP-SWEEP-OUTCOME-01: app-session record of the last direct sweep from this address; survives navigation.
  const attempt = useSweepAttempt(chainId, sel?.match.stealthAddress);
  const displayedHash = attempt?.expectedHash ?? (attempt !== undefined && relayReply !== undefined &&
    attempt.chainId === relayReply.chainId && attempt.owner.toLowerCase() === relayReply.owner.toLowerCase() &&
    sameSweepAttempt(attempt, relayReply) ? relayReply.expectedHash : undefined);
  const journalBroken = useSweepJournalBroken();
  const journalProblem = useSweepJournalProblem();
  const [discardStep, setDiscardStep] = useState<'idle' | 'confirm' | 'failed'>('idle');
  const discarding = useRef(false);
  const awaitingRecheck = attempt?.awaitingRecheck !== undefined;
  const [checking, setChecking] = useState(false);
  const signingLocked = checking || journalBroken || awaitingRecheck || (attempt !== undefined && isUnresolvedAttempt(attempt));
  const [checkNote, setCheckNote] = useState<BoundCheckNote | undefined>(undefined);
  const directBalanceReasonId = useId();
  const resignBalanceReasonId = useId();
  const reviewRegionRef = useRef<HTMLDivElement | null>(null);
  const attemptNoticeRef = useRef<HTMLDivElement | null>(null);
  const [focusAttemptNonce, setFocusAttemptNonce] = useState(0);
  const hasAttempt = attempt !== undefined;
  // L2-F1: the last direct sweep was sent although the RPC could not dry-run it (a warning, not a refusal).
  const [dryRunSkipped, setDryRunSkipped] = useState(false);
  // L2-F2: a direct lock whose handoff outcome is unknown may be replaced by a transaction with exactly its nonce (only
  // one can be mined). Not a submitted one (B-R5): the node accepted it and would refuse a replacement at the same fee.
  const replacementLimitReached = (attempt?.otherHashes?.length ?? 0) >= MAX_OTHER_HASHES;
  const resignNonce = !checking && !awaitingRecheck && !replacementLimitReached && !journalBroken && attempt !== undefined && attempt.order === undefined && attempt.status === 'unknown-after-handoff' ? attempt.nonce : undefined;

  useEffect(() => {
    let live = true;
    void readEncryptedVault().then(
      (saved) => { if (live) setVaultState(saved === undefined ? 'empty' : 'saved'); },
      () => { if (live) setVaultState('error'); },
    );
    return () => { live = false; };
  }, []);

  useEffect(() => {
    setVaultPass('');
    authEpoch.current += 1;
    return () => { authEpoch.current += 1; };
  }, [app.session]);
  // Also at every idle lock, which leaves keys without a backup loaded (G2-05).
  useEffect(() => subscribeAppLock(() => {
    setVaultPass('');
    balanceOperation.current += 1;
    cancelStatusCheck();
    setChecking(false);
    setCheckNote(undefined);
    setBalance(undefined);
    setBalanceAsked(false);
    setBalanceNoRpc(false);
    setQuote(undefined);
    setDirectReview(undefined);
  }), [cancelStatusCheck]);

  const meta = sel?.match.metadata;
  const tokenAddr: Address | 'native' | undefined = meta === undefined ? undefined : meta.kind === 'native' ? 'native' : meta.token;
  const tokenCfg = chainId === undefined || tokenAddr === undefined || tokenAddr === 'native' ? undefined : findToken(chainId, tokenAddr);
  const relayerOk = tokenCfg?.permit === true && app.settings.relayerUrl !== '';
  const mode = relayerOk ? (selectedMode ?? 'relayer') : 'direct';
  const decimals = tokenAddr === 'native' ? 18 : (tokenCfg?.decimals ?? 18);
  const symbol = tokenAddr === 'native' ? (chainId === undefined ? '' : (findChain(chainId)?.nativeSymbol ?? '')) : (tokenCfg?.symbol ?? t('sweep.tokenFallback'));

  const balanceRpcUrl = chainId === undefined ? undefined : app.settings.rpcUrls[String(chainId)];
  const balanceScope = useMemo(() => ({ sel, chainId, tokenAddr, rpcUrl: balanceRpcUrl, getRpc: app.getRpc, session: app.session }),
    [sel, chainId, tokenAddr, balanceRpcUrl, app.getRpc, app.session]);
  const currentBalanceScope = useRef(balanceScope);
  currentBalanceScope.current = balanceScope;
  const quoteScope = useMemo(() => ({ balanceScope, balance, destination, mode, relayerUrl: app.settings.relayerUrl, manifest, services }),
    [balanceScope, balance, destination, mode, app.settings.relayerUrl, manifest, services]);
  const currentQuoteScope = useRef(quoteScope);
  currentQuoteScope.current = quoteScope;

  useEffect(() => {
    setChecking(false);
    setBalance(undefined);
    setBalanceAsked(false);
    setBalanceNoRpc(false);
    setCheckNote(undefined);
    setQuote(undefined);
    setDirectReview(undefined);
    return () => { balanceOperation.current += 1; cancelStatusCheck(); };
  }, [balanceScope, cancelStatusCheck]);

  useEffect(() => {
    setQuote(undefined);
    setDirectReview(undefined);
    setReviewUsedUp(false);
    return () => { quoteOperation.current += 1; };
  }, [quoteScope]);

  useEffect(() => {
    if (directReview === undefined) return;
    focusRegion(reviewRegionRef.current);
  }, [directReview]);

  useEffect(() => {
    if (focusAttemptNonce === 0 || !hasAttempt) return;
    focusRegion(attemptNoticeRef.current);
  }, [focusAttemptNonce, hasAttempt]);

  if (sel === undefined || chainId === undefined || tokenAddr === undefined) {
    return (
      <section aria-labelledby="sw-h">
        <h2 id="sw-h">{t('sweep.title')}</h2>
        <Notice kind="info">{t('sweep.choosePayment')}</Notice>
        <button type="button" className="btn btn-primary" onClick={() => { app.setView('scan'); }}>{t('sweep.goToScan')}</button>
      </section>
    );
  }
  if (seller === undefined) {
    return (
      <section aria-labelledby="sw-h">
        <h2 id="sw-h">{t('sweep.title')}</h2>
        <Notice kind="info">{t('sweep.keysGone')}</Notice>
      </section>
    );
  }

  const target: SweepTarget = { chainId, token: tokenAddr, owner: sel.match.stealthAddress, announcement: sel.match.announcement };
  // Another one-time address of these keys outranks the history notice: it links two payments and a payer knows it.
  // The selected address itself is refused by checkDestination, so only the other matches are compared.
  const otherOwnAddresses = app.matches.map((m) => m.stealthAddress).filter((a) => a.toLowerCase() !== sel.match.stealthAddress.toLowerCase());
  const reuseNotice = isOwnOneTimeAddress(destination, otherOwnAddresses)
    ? 'own-payment' as const
    : checkDestinationReuse({ kind: 'sweep', metaAddress: seller }, chainId, destination, false);
  // Advisory bookkeeping only: checkDestinationReuse never throws, so it cannot veto a handoff.
  const rememberDestination = (address: string): void => {
    checkDestinationReuse({ kind: 'sweep', metaAddress: seller }, chainId, address, true);
  };
  const loaded = manifest?.status === 'loaded' ? manifest.manifest : undefined;
  const nowSec = (): number => Math.floor(services.nowMs() / 1000);

  const onReadBalance = (): void => {
    if (!routeCurrent()) { setError({ key: 'sweep.balanceRead.settingsChanged' }); return; }
    const operationId = ++balanceOperation.current;
    const unchangedSession = captureSessionVersionGuard();
    const current = (): boolean => {
      if (balanceOperation.current !== operationId || currentBalanceScope.current !== balanceScope) return false;
      try { unchangedSession(); return true; } catch { return false; }
    };
    setBalance(undefined);
    setBalanceAsked(true);
    setBalanceNoRpc(false);
    setQuote(undefined);
    setDirectReview(undefined);
    setError(undefined);
    void (async () => {
      try {
        const rpc = await app.getRpc(chainId);
        // RPC creation may be asynchronous. A changed selection must not disclose even the old address afterward.
        if (!current()) return;
        if (!routeCurrent()) { setError({ key: 'sweep.balanceRead.settingsChanged' }); return; }
        if (rpc === undefined) { setBalanceNoRpc(true); return; }
        const next = await readBalance(rpc, sel.match.stealthAddress, tokenAddr);
        // A delayed answer after a settings change in another tab is discarded.
        if (current() && routeCurrent()) {
          setBalance(next);
          app.announce(latestT.current('sweep.announceBalanceRead'));
        }
      } catch (e) {
        if (current()) setError(captureUserMessage(e));
      }
    })();
  };

  const guard = async (fn: (assertCurrent: () => void) => Promise<boolean | void>): Promise<void> => {
    const id = ++operation.current;
    const epoch = authEpoch.current;
    setBusy(true);
    setVaultPhase('authorizing');
    setError(undefined);
    setReviewUsedUp(false);
    try {
      const liveSession = captureSessionGuard();
      const assertCurrent = (): void => {
        if (authEpoch.current !== epoch) throw new UserFacingError({ key: 'sweep.vaultCancelledKeys' });
        liveSession();
      };
      const vaultGuard = await authorizeEncryptedVault(vaultPass);
      assertCurrent();
      vaultGuard?.();
      setVaultPhase('action');
      const assertAuthorized = (): void => { assertCurrent(); vaultGuard?.(); };
      const broadcast = await fn(assertAuthorized);
      // Once the transport accepts a transaction/order, a session lock cannot make it unsent.
      if (broadcast !== true) assertAuthorized();
    } catch (e) {
      setError(captureUserMessage(e));
    } finally {
      setVaultPass('');
      if (operation.current === id) {
        setBusy(false);
        setVaultPhase('idle');
      }
    }
  };

  /** WEB-APP-01: read the manifest back from the chain before anything is signed or requested from it. */
  const verified = async (rpc: Awaited<ReturnType<typeof app.getRpc>>): Promise<void> => {
    if (manifest === undefined) throw new Error('state');
    // A configured second RPC must agree (L2-I4); an unusable one blocks instead of falling back to one provider. It is
    // not opened without a primary (nothing to cross-check) nor beside a required local proxy (it would go directly).
    const secondary = rpc === undefined || privatePathSkipsSecondRpc(loadScanPrivacy(browserStorage()))
      ? NO_SECONDARY
      : await openSecondaryReadback(() => app.getSecondaryRpc(chainId));
    const checked = await verifyManifestForFlow(manifest, rpc, secondary, { sleep: services.sleep });
    if (checked.status !== 'loaded') throw new UserFacingError(checked.status === 'invalid' ? checked.reason : { key: 'sweep.paymentsDisabledChain' });
  };

  const onQuote = (): void => {
    const operationId = ++quoteOperation.current;
    const balanceId = balanceOperation.current;
    const current = (): boolean => quoteOperation.current === operationId
      && balanceOperation.current === balanceId && currentQuoteScope.current === quoteScope;
    void guard(async (assertCurrent) => {
      try {
        assertRouteCurrent();
        const rpc = await app.getRpc(chainId);
        assertCurrent();
        if (!current()) return;
        await verified(rpc);
        assertCurrent();
        if (!current()) return;
        if (loaded === undefined || balance === undefined || tokenAddr === 'native') throw new Error('state');
        const dest = checkDestination(destination, target.owner, loaded);
        assertRouteCurrent();
        const nextQuote = await getSweepQuote(app.settings.relayerUrl, { ...target, token: tokenAddr }, dest, balance, nowSec, loaded.feeRecipient, services.fetchFn);
        assertCurrent();
        if (current()) setQuote(nextQuote);
      } catch (e) {
        // A response for a changed review context must not restore its quote or its error.
        if (current()) throw e;
      }
    });
  };

  const onRelay = (): void => {
    if (signingLocked) return;
    const balanceId = balanceOperation.current;
    const quoteId = quoteOperation.current;
    void guard(async (assertCurrent) => {
      const assertReviewCurrent = (): void => {
        assertCurrent();
        assertRouteCurrent();
        if (balanceOperation.current !== balanceId || quoteOperation.current !== quoteId || currentQuoteScope.current !== quoteScope) {
          throw new UserFacingError({ key: 'sweep.reviewChanged' });
        }
      };
      assertReviewCurrent();
      const rpc = await app.getRpc(chainId);
      assertReviewCurrent();
      await verified(rpc);
      assertReviewCurrent();
      if (loaded === undefined || rpc === undefined || quote === undefined || balance === undefined || tokenAddr === 'native') throw new Error('state');
      const dest = checkDestination(destination, target.owner, loaded);
      assertNoUnresolvedAttempt();
      // The order's lock is committed (durably, across tabs) before it is posted; a refused or failed write aborts
      // without contacting the relayer.
      const handoff: { lock?: SweepLock } = {};
      const onBeforeHandoff = async (order: RelayedOrderRef): Promise<void> => {
        assertReviewCurrent();
        const lock: SweepLock = { chainId, owner: target.owner, order, status: 'unknown-after-handoff' };
        handoff.lock = await beginSweepAttempt(lock);
        // Remembered at handoff, after the lock is persisted: a relayer timeout may still move the funds there.
        rememberDestination(dest);
      };
      const onHandoffAbandoned = (): Promise<void> => (handoff.lock === undefined ? Promise.resolve() : abandonSweepAttempt(handoff.lock));
      let submitted: string;
      try {
        submitted = await relayedSweep({ target: { ...target, token: tokenAddr }, manifest: loaded, destination: dest, amount: balance, quote: quote.quote, relayerUrl: app.settings.relayerUrl, rpc, nowSeconds: nowSec, fetchFn: services.fetchFn, assertReviewCurrent, onBeforeHandoff, onHandoffAbandoned });
      } catch (e) {
        // Only an explicit pre-broadcast refusal releases the lock; timeouts, 409 and 5xx stay unresolved until the
        // chain shows the order executed or expired.
        if (handoff.lock !== undefined && e instanceof RelayerRefusedError && e.beforeBroadcast) {
          await resolveSweepAttempt(handoff.lock, { ...handoff.lock, status: 'refused' });
        }
        // Spec 04: a permit or grief-limit refusal gets its own honest text; never retried automatically.
        const permitKey = sweepPermitRefusalKey(e);
        if (permitKey !== undefined) throw new UserFacingError(sweepPermitSuggestsDirect(permitKey) ? { key: 'sweep.permit.withFallback', values: { reason: { key: permitKey }, fallback: { key: 'sweep.permit.directFallback' } } } : { key: permitKey });
        throw e;
      }
      // The relayed transaction may still land: keep signing disarmed for this address until its status is checked.
      // Compare-and-swap: a status check may already have resolved this order (and a newer lock may exist) while the
      // relayer was answering; never overwrite anything but the lock this flow created.
      if (handoff.lock !== undefined) {
        const reply: SweepLock = { ...handoff.lock, expectedHash: submitted.toLowerCase() as `0x${string}`, status: 'submitted' };
        const result = await resolveSweepAttempt(handoff.lock, reply);
        if (result === 'recorded') {
          app.announce(latestT.current('sweep.announceRelayer'));
          setFocusAttemptNonce((n) => n + 1);
        } else {
          setRelayReply(reply);
        }
      }
      return true;
    });
  };

  const previewDirect = (resign: boolean): void => {
    const id = ++quoteOperation.current;
    const balanceId = balanceOperation.current;
    const liveSession = captureSessionVersionGuard();
    const current = (): boolean => id === quoteOperation.current && balanceId === balanceOperation.current && currentQuoteScope.current === quoteScope;
    const assertCurrent = (): void => {
      if (!current()) throw new UserFacingError({ key: 'sweep.reviewChanged' });
      liveSession();
      assertRouteCurrent();
    };
    setDirectReview(undefined);
    setError(undefined);
    setReviewUsedUp(false);
    setBusy(true);
    void (async () => {
      try {
        assertCurrent();
        const rpc = await app.getRpc(chainId);
        assertCurrent();
        await verified(rpc);
        assertCurrent();
        if (loaded === undefined || balance === undefined || rpc === undefined) throw new Error('state');
        const dest = checkDestination(destination, target.owner, loaded);
        const replaces = resign ? resignableLock() : undefined;
        if (replaces === undefined) assertNoUnresolvedAttempt();
        const terms = await reviewDirectSweep({
          target, manifest: loaded, destination: dest, amount: balance, rpc, nowSeconds: nowSec, assertReviewCurrent: assertCurrent,
          ...(replaces === undefined ? {} : { replaceNonce: replaces.nonce }),
        });
        assertCurrent();
        setDirectReview(replaces === undefined ? { terms } : { terms, replaces });
        app.announce(latestT.current(replaces === undefined ? 'sweep.announceReviewDirect' : 'sweep.announceReviewReplacement'));
      } catch (e) {
        if (current()) setError(captureUserMessage(e));
      } finally {
        setBusy(false);
      }
    })();
  };

  /** `resign`: sign a replacement for the direct sweep whose handoff outcome is unknown, with exactly its nonce. */
  const sweepDirectly = (resign: boolean): void => {
    if (directReview === undefined || resign !== (directReview.replaces !== undefined)) return;
    const { terms, replaces: reviewedLock } = directReview;
    const balanceId = balanceOperation.current;
    const quoteId = quoteOperation.current;
    void guard(async (assertCurrent) => {
      const assertReviewCurrent = (): void => {
        assertCurrent();
        assertRouteCurrent();
        if (balanceOperation.current !== balanceId || quoteOperation.current !== quoteId || currentQuoteScope.current !== quoteScope) {
          throw new UserFacingError({ key: 'sweep.reviewChanged' });
        }
      };
      assertReviewCurrent();
      setDryRunSkipped(false);
      const rpc = await app.getRpc(chainId);
      assertReviewCurrent();
      await verified(rpc);
      assertReviewCurrent();
      if (loaded === undefined || rpc === undefined || balance === undefined) throw new Error('state');
      const dest = checkDestination(destination, target.owner, loaded);
      let replaces: (SweepLock & { readonly nonce: number }) | undefined;
      if (resign) replaces = resignableLock();
      else assertNoUnresolvedAttempt();
      if (replaces?.expectedHash !== reviewedLock?.expectedHash || replaces?.nonce !== reviewedLock?.nonce) {
        setDirectReview(undefined);
        throw new UserFacingError({ key: 'sweep.reviewChanged' });
      }
      // The lock is persisted before handoff; on an uncertain outcome it simply stays as begun (unknown-after-handoff).
      // A replacement takes over the recorded lock only by compare-and-swap and only with the same nonce, and the lock
      // as recorded keeps the replaced hashes.
      const handoff: { lock?: SweepLock; begun?: true } = {};
      let res: DirectSweepResult;
      try {
        res = await directSweep({
          target, manifest: loaded, destination: dest, amount: balance, rpc, nowSeconds: nowSec, assertReviewCurrent, review: terms,
          ...(replaces === undefined ? {} : { replaceNonce: replaces.nonce }),
          onBeforeHandoff: async (a) => {
            assertReviewCurrent();
            handoff.begun = true;
            handoff.lock = await beginSweepAttempt(a, replaces);
            rememberDestination(dest);
          },
          onHandoffAbandoned: () => (handoff.lock === undefined ? Promise.resolve() : abandonSweepAttempt(handoff.lock, replaces)),
        });
      } catch (e) {
        setDirectReview(undefined);
        // The transaction may be on the network with its dry run skipped: that warning applies here too (B-R6).
        if (e instanceof DirectSweepOutcomeUnknownError) {
          setDryRunSkipped(e.simulation === 'unavailable');
          setFocusAttemptNonce((n) => n + 1);
        } else {
          // Advise a fresh review only where no other sweep from this address is involved: a replacement, a pending
          // sweep or a refused record needs a status check first, and its own message says so.
          const key = e instanceof UserFacingError ? e.translation?.key : undefined;
          setReviewUsedUp(replaces === undefined && handoff.begun === undefined && key !== 'sweep.reviewChanged' &&
            key !== 'error.sweep.directReviewExpired' && key !== 'error.sweepState.pending');
        }
        throw e;
      }
      if (handoff.lock !== undefined) await resolveSweepAttempt(handoff.lock, { ...handoff.lock, status: res.attempt.status });
      setDirectReview(undefined);
      setDryRunSkipped(res.simulation === 'unavailable');
      app.announce(latestT.current('sweep.announceBroadcast'));
      setFocusAttemptNonce((n) => n + 1);
      return true;
    });
  };

  const assertNoUnresolvedAttempt = (): void => {
    if (isSweepJournalBroken()) throw new SweepJournalUnavailableError();
    const current = getSweepAttempt(chainId, target.owner);
    if (current !== undefined && (current.awaitingRecheck !== undefined || isUnresolvedAttempt(current))) {
      throw new UserFacingError({ key: 'sweep.pendingBlocksSigning' });
    }
  };

  /** The direct lock with an unknown handoff outcome a replacement may take over, read again at signing time. */
  const resignableLock = (): SweepLock & { readonly nonce: number } => {
    if (isSweepJournalBroken()) throw new SweepJournalUnavailableError();
    const current = getSweepAttempt(chainId, target.owner);
    if (current === undefined || current.order !== undefined || current.nonce === undefined || current.status !== 'unknown-after-handoff' || current.awaitingRecheck !== undefined) {
      throw new UserFacingError({ key: 'sweep.resign.nothingPending' });
    }
    if ((current.otherHashes?.length ?? 0) >= MAX_OTHER_HASHES) throw new UserFacingError({ key: 'sweep.resign.limit' });
    return { ...current, nonce: current.nonce };
  };

  const pendingNote: DisplayMessage = { key: attempt?.order !== undefined ? 'sweep.note.pendingRelayed'
    : attempt?.nonce === undefined ? 'sweep.pendingBlocksSigning' : 'sweep.note.pendingDirect' };
  const activeCheckNote = attempt !== undefined &&
    checkNote !== undefined &&
    checkNote.chainId === attempt.chainId &&
    checkNote.owner === attempt.owner.toLowerCase() &&
    checkNote.expectedHash === attempt.expectedHash?.toLowerCase() &&
    checkNote.status === attempt.status
    ? checkNote.message
    : undefined;

  const directControls = (resign: boolean): ReactNode => {
    const terms = directReview !== undefined && resign === (directReview.replaces !== undefined) &&
      (!resign || directReview.replaces?.expectedHash === attempt?.expectedHash) ? directReview.terms : undefined;
    const locked = resign ? resignNonce === undefined : signingLocked;
    const blocked = busy || locked || balance === undefined || balance === 0n;
    const needsBalance = !busy && !locked && balance === undefined;
    const balanceReasonId = resign ? resignBalanceReasonId : directBalanceReasonId;
    const disclosureId = `${balanceReasonId}-rpc`;
    const disclosure = <p className="hint" id={disclosureId}>{t('sweep.direct.rpcDisclosure')}</p>;
    const feeSymbol = findChain(chainId)?.nativeSymbol ?? '';
    return (
      <div className="stack">
        {!locked && tokenAddr !== 'native' && <Notice kind="warn">{t('sweep.direct.gasPrivacyWarning')}</Notice>}
        {!locked && terms === undefined && disclosure}
        <div className="actions">
          <button type="button" className="btn" onClick={() => { previewDirect(resign); }} disabled={blocked} aria-describedby={needsBalance ? balanceReasonId : blocked ? undefined : disclosureId}>
            {t(resign ? 'sweep.reviewReplacement' : 'sweep.reviewDirect')}
          </button>
        </div>
        {needsBalance && <p className="hint" id={balanceReasonId}>{t('sweep.reviewNeedsBalance')}</p>}
        {terms !== undefined && <div ref={reviewRegionRef} tabIndex={-1} className="panel" role="region" aria-label={t(resign ? 'sweep.reviewReplacement' : 'sweep.reviewDirect')}>
          <dl className="details">
            <dt>{t('sweep.oneTimeAddress')}</dt><dd><Mono>{terms.owner}</Mono></dd>
            <dt>{t('sweep.destination.label')}</dt><dd><Mono>{terms.destination}</Mono></dd>
            <dt>{t('sweep.asset')}</dt><dd>{symbol} {tokenAddr !== 'native' && <Mono>{tokenAddr}</Mono>}</dd>
            <dt>{t('sweep.balanceOnChain')}</dt><dd>{formatUnits(terms.sent + (tokenAddr === 'native' ? terms.feeBudget : 0n), decimals)} {symbol}</dd>
            <dt>{t('sweep.gasLimit')}</dt><dd>{terms.gas.toString()}</dd>
            <dt>{t('sweep.gasPriceCap')}</dt><dd>{formatUnits(terms.maxFeePerGas, 9)} gwei</dd>
            <dt>{t('sweep.maximumGasFee')}</dt><dd>{formatUnits(terms.maxGasCost, 18)} {feeSymbol}</dd>
            {terms.feeBudget > terms.maxGasCost && <>
              <dt>{t('sweep.opReserve')}</dt><dd>{formatUnits(terms.feeBudget - terms.maxGasCost, 18)} {feeSymbol}</dd>
            </>}
            <dt>{t('sweep.feeBudget')}</dt><dd>{formatUnits(terms.feeBudget, 18)} {feeSymbol}</dd>
          </dl>
          <p>{t('sweep.youReceive', { amount: `${formatUnits(terms.sent, decimals)} ${symbol}` })}</p>
          {/* Only the gas part is capped by the signature. A native sweep leaves no more than the budget behind, but a
              token sweep on OP Stack may leave native coin that a risen L1 fee can still take. */}
          <p>{t(tokenAddr !== 'native' && terms.feeBudget > terms.maxGasCost ? 'sweep.feeExpectedCap' : 'sweep.feeCap', { fee: `${formatUnits(terms.feeBudget, 18)} ${feeSymbol}` })}</p>
          {disclosure}
          {terms.simulation === 'unavailable'
            ? <Notice kind="warn">{t('sweep.previewDryRunUnavailable')}</Notice>
            : <p>{t('sweep.simulationOk')}</p>}
          <p>{t('sweep.directReviewWindow', { minutes: String(DIRECT_SWEEP_REVIEW_TTL_SECONDS / 60) })}</p>
        </div>}
        <div className="actions">
          <button type="button" className="btn btn-primary" onClick={() => { sweepDirectly(resign); }} disabled={blocked || terms === undefined}>
            {t(resign ? 'sweep.resign.button' : 'sweep.signDirect')}
          </button>
        </div>
      </div>
    );
  };

  const onCheckStatus = (): void => {
    if (attempt === undefined || activeCheck.current !== undefined) return;
    if (!routeCurrent()) {
      setCheckNote(noteFor(attempt, { key: 'sweep.routeChanged' }));
      return;
    }
    const targetAttempt = attempt;
    const unchangedSession = captureSessionVersionGuard();
    const check = { release: holdSweepStatusCheck(targetAttempt) };
    activeCheck.current = check;
    const currentCheck = (): boolean => {
      if (activeCheck.current !== check) return false;
      try { unchangedSession(); return true; } catch { return false; }
    };
    setChecking(true);
    setCheckNote(undefined);
    void (async () => {
      try {
        const rpc = await app.getRpc(targetAttempt.chainId);
        if (!currentCheck()) return;
        if (!routeCurrent()) {
          setCheckNote(noteFor(targetAttempt, { key: 'sweep.routeChanged' }));
          return;
        }
        if (rpc === undefined) {
          setCheckNote(noteFor(targetAttempt, { key: 'sweep.note.noRpc' }));
          return;
        }
        // Reconciliation can make several requests. Stop before the next disclosure if consent changes.
        const stillCurrent = (): boolean => currentCheck() && routeCurrent();
        const next = await reconcileSweepLock({
          chainId: rpc.chainId,
          request: (method, params) => {
            if (!stillCurrent()) throw new UserFacingError({ key: 'sweep.routeChanged' });
            return rpc.request(method, params);
          },
        }, targetAttempt);
        if (!currentCheck()) return;
        if (!routeCurrent()) {
          setCheckNote(noteFor(targetAttempt, { key: 'sweep.routeChanged' }));
          return;
        }
        // Even a matching receipt must be compared with the current authority. A
        // different same-nonce hash may have become primary during this lookup.
        if (targetAttempt.status !== 'included' && next.status === targetAttempt.status &&
            next.expectedHash?.toLowerCase() === targetAttempt.expectedHash?.toLowerCase()) {
          setCheckNote(noteFor(targetAttempt, pendingNote));
          return;
        }
        const recorded = await resolveSweepAttempt(targetAttempt, next, stillCurrent);
        if (!currentCheck()) return;
        if (!routeCurrent()) setCheckNote(noteFor(targetAttempt, { key: 'sweep.routeChanged' }));
        else if (recorded === 'changed') {
          setCheckNote(noteFor(getSweepAttempt(targetAttempt.chainId, targetAttempt.owner) ?? targetAttempt, { key: 'sweep.note.lockChanged' }));
        }
        // The invalid class shows the journal-broken notice with discard; the unreachable class says nothing was recorded.
        else if (recorded === 'unavailable') { if (!isSweepJournalBroken()) setCheckNote(noteFor(targetAttempt, { key: 'sweep.note.checkNotRecorded' })); }
        else {
          if (next.status !== 'unknown-after-handoff') {
            setError((current) => (isOutcomeUnknownError(current) ? undefined : current));
          }
          if (targetAttempt.nonce !== undefined && (targetAttempt.status === 'submitted' || targetAttempt.status === 'included') && next.status === 'unknown-after-handoff') {
            setCheckNote(noteFor(next, { key: 'sweep.note.rpcForgot' }));
          }
        }
      } catch (e) {
        if (currentCheck()) {
          setCheckNote(noteFor(targetAttempt, !routeCurrent() ? { key: 'sweep.routeChanged' } :
            e instanceof UserFacingError ? captureUserMessage(e) : { key: 'sweep.note.checkFailed' }));
        }
      } finally {
        if (activeCheck.current === check) {
          cancelStatusCheck();
          setChecking(false);
        }
      }
    })();
  };

  const cancelVaultCheck = (): void => {
    authEpoch.current += 1;
    setVaultPass('');
    setError({ key: 'sweep.vaultCancelled' });
  };

  return (
    <section aria-labelledby="sw-h">
      <h2 id="sw-h">{t('sweep.title')}</h2>
      <dl className="details">
        <dt>{t('sweep.chain')}</dt>
        <dd>{findChain(chainId)?.name ?? String(chainId)}</dd>
        <dt>{t('sweep.oneTimeAddress')}</dt>
        <dd><Mono>{target.owner}</Mono></dd>
        <dt>{t('sweep.asset')}</dt>
        <dd>{symbol} {tokenAddr === 'native' ? '' : <Mono>{tokenAddr}</Mono>}</dd>
        <dt>{t('sweep.balanceOnChain')}</dt>
        <dd>{balance === undefined ? t(balanceAsked ? 'sweep.balanceUnknown' : 'sweep.balanceNotRead') : `${formatUnits(balance, decimals)} ${symbol}`}</dd>
      </dl>
      <Notice kind="warn">
        {t(privatePathRequired ? 'sweep.balanceRead.warning' : 'sweep.balanceRead.note')}
        <br />
        <button type="button" className="btn" disabled={busy} onClick={onReadBalance}>{t('sweep.balanceRead.button')}</button>
      </Notice>
      {privatePathRequired && !skipsSecondRpc && app.settings.rpcUrlsSecondary[String(chainId)] !== undefined &&
        <Notice kind="warn">{t('sweep.secondRpc.warning')}</Notice>}
      {balanceNoRpc && <NeedsRpcNotice>{t('sweep.balanceRead.noRpc')}</NeedsRpcNotice>}
      <ManifestBanner manifest={manifest} />
      {manifest !== undefined && loaded === undefined && <Notice kind="warn">{t('sweep.noManifest')}</Notice>}
      {tokenAddr !== 'native' && tokenCfg === undefined && <Notice kind="error">{t('sweep.tokenNotAllowed')}</Notice>}
      <Notice kind="warn" title={t('sweep.payerFollow.title')}>
        {t('sweep.payerFollow.body')}
      </Notice>

      <div className="stack">
        <Field label={t('sweep.destination.label')}>{(id) => <input id={id} spellCheck={false} value={destination} onChange={(e) => { setDestination(e.target.value); setQuote(undefined); }} placeholder="0x…" />}</Field>
        <DestinationReuseNotice notice={reuseNotice} />
        {(vaultState === 'saved' || vaultStepUp) && (
          <Field label={t('sweep.vaultPass.label')} hint={t('sweep.vaultPass.hint')}>
            {(id, d) => <input id={id} aria-describedby={d} type="password" autoComplete="off" name="ghostpay-step-up-sweep" ref={bindVaultInput} value={vaultPass} onChange={(e) => { setVaultPass(e.target.value); }} />}
          </Field>
        )}
        {vaultState === 'checking' && !vaultStepUp && <p role="status">{t('sweep.vaultChecking')}</p>}
        {vaultState === 'error' && !vaultStepUp && <Notice kind="error">{t('sweep.vaultError')}</Notice>}
        {loaded !== undefined && (
          <CameraImporter
            label={t('sweep.importQr')}
            onText={(text) => {
              try {
                const checked = checkDestination(text, target.owner, loaded);
                setDestination(checked);
                setQuote(undefined);
                setError(undefined);
                return true;
              } catch (e) {
                setError(captureUserMessage(e));
                return false;
              }
            }}
          />
        )}
        <fieldset>
          <legend>{t('sweep.feeLegend')}</legend>
          <div className="check">
            <input id="m-relay" disabled={!relayerOk} type="radio" name="mode" checked={mode === 'relayer'} onChange={() => { setMode('relayer'); }} />
            <label htmlFor="m-relay">{t('sweep.modeRelayer')}</label>
          </div>
          <div className="check">
            <input id="m-direct" type="radio" name="mode" checked={mode === 'direct'} onChange={() => { setMode('direct'); }} />
            <label htmlFor="m-direct">{t('sweep.modeDirect')}</label>
          </div>
        </fieldset>
        {!relayerOk && <Notice kind="info">{t('sweep.relayerNeeds')}</Notice>}

        {mode === 'relayer' ? (
          <>
            {/* The relayer route does not use a required private scan path: say so before the quote click, which is
                the explicit consent. The direct route below is unchanged. */}
            {privatePathRequired && <Notice kind="warn">{t('sweep.relayer.privatePathWarning')}</Notice>}
            <button type="button" className="btn" onClick={onQuote} disabled={busy || !relayerOk || balance === undefined || balance === 0n}>{t('sweep.getQuote')}</button>
            {quote !== undefined && (
              <div className="panel">
                <p>{t('sweep.relayerFee', { amount: `${formatUnits(quote.quote.fee, decimals)} ${symbol}` })} <Mono>{quote.quote.feeTo}</Mono></p>
                <p>{t('sweep.youReceive', { amount: `${formatUnits(quote.net, decimals)} ${symbol}` })}</p>
                <button type="button" className="btn btn-primary" onClick={onRelay} disabled={busy || signingLocked}>{t('sweep.signRelayer')}</button>
              </div>
            )}
          </>
        ) : (
          directControls(false)
        )}
      </div>

      {busy && <p role="status">{t('sweep.working')}</p>}
      {busy && vaultPhase === 'authorizing' && <button type="button" className="btn" onClick={cancelVaultCheck}>{t('sweep.cancelVault')}</button>}
      {error !== undefined && (isNeedsRpcMessage(error) ? <NeedsRpcNotice kind="error">{displayMessage(error, t)}</NeedsRpcNotice> : <Notice kind="error">{displayMessage(error, t)}{typeof error !== 'string' && (error.key === 'error.keystore.invalidFile' || error.key === 'error.keystore.fileTooLarge' || error.key === 'error.keystore.invalidKeys' || error.key === 'error.keystore.theKeystoreMetadataDoesNotMatchItsIndependentSellerKeys' || error.key === 'error.keystore.wrongPassphraseOrTheKeystoreWasModified' || error.key === 'error.keyVault.theSavedEncryptedVaultRecordIsInvalid') && <p>{t('sweep.vaultDamagedHint')}</p>}{reviewUsedUp && <p>{t('sweep.direct.reviewAgain')}</p>}</Notice>)}
      {dryRunSkipped && <Notice kind="warn">{t('sweep.dryRunUnavailable')}</Notice>}
      {journalBroken && (
        <Notice kind="warn" title={t('sweep.journalBroken.title')}>
          {t(journalProblem === 'write-failed' ? 'sweep.journalBroken.bodyWrite' : 'sweep.journalBroken.body')}
          {discardStep === 'failed' && <p role="alert">{t('sweep.journalBroken.discardFailed')}</p>}
          <p>
            <button
              type="button"
              className="btn"
              onClick={() => {
                if (discarding.current) return;
                const retry = journalProblem === 'write-failed';
                if (!retry && discardStep !== 'confirm') { setDiscardStep('confirm'); return; }
                discarding.current = true;
                const recovery = retry ? retrySweepJournalRead() : discardSweepJournalAfterReview().then((result) => result !== undefined);
                void recovery
                  .catch(() => false)
                  .then((ok) => {
                    setDiscardStep(ok ? 'idle' : 'failed');
                    // Retire only the old journal error. Preserve unrelated failures and any pending sweep.
                    if (ok) setError((current) => typeof current === 'object' &&
                      current.key === 'error.sweepAttemptJournal.theSweepAttemptRecordInThisTabIsUnavailableOr' ? undefined : current);
                  })
                  .finally(() => { discarding.current = false; });
              }}
            >
              {t(journalProblem === 'write-failed' ? 'sweep.journalBroken.retry' : discardStep === 'confirm' ? 'sweep.journalBroken.confirm' : 'sweep.journalBroken.discard')}
            </button>
          </p>
        </Notice>
      )}
      {attempt !== undefined && (
        <div ref={attemptNoticeRef} tabIndex={-1}>
          <Notice
            kind={!awaitingRecheck && (attempt.status === 'submitted' || attempt.status === 'included') ? 'ok' : 'warn'}
            title={t(awaitingRecheck ? 'sweep.attempt.unknown' : attempt.order !== undefined && attempt.status === 'included' ? 'sweep.attempt.executed' : ATTEMPT_TITLES[attempt.status] ?? 'sweep.submitted')}
          >
            {attempt.status === 'unknown-after-handoff' && <>{attempt.order === undefined
              ? t(attempt.nonce === undefined ? 'sweep.pendingBlocksSigning' : 'sweep.attempt.unknownDirect')
              : t('sweep.attempt.unknownRelayed', { deadline: formatIsoMillis(attempt.order.deadline * 1000), minutes: String(RELAYED_EXPIRY_MARGIN_SECONDS / 60) })}<br /></>}
            {attempt.status === 'expired' && <>{t('sweep.attempt.expiredBody')}<br /></>}
            {attempt.status === 'replaced' && <>{t('sweep.attempt.replacedBody')}<br /></>}
            {attempt.status === 'refused' && attempt.order !== undefined && <>{t('sweep.attempt.refusedBody', { deadline: formatIsoMillis(attempt.order.deadline * 1000) })}<br /></>}
            {displayedHash !== undefined && (
              <>
                {t('sweep.txHash')} <Mono>{displayedHash}</Mono> <CopyButton text={displayedHash} label={t('sweep.copyHash')} />
                {attempt.nonce === undefined && <> {t('sweep.attempt.relayerHashUnverified')}</>}
                <br />
                {t('sweep.checkExplorer')}
              </>
            )}
            {(isUnresolvedAttempt(attempt) || attempt.status === 'included') && (
              <>
                <br />
                <button type="button" className="btn" aria-busy={checking} onClick={onCheckStatus} disabled={checking}>{t('sweep.checkStatus')}</button>
              </>
            )}
            {replacementLimitReached && signingLocked && attempt.order === undefined && <><br />{t('sweep.resign.limit')}</>}
            {resignNonce !== undefined && (
              <>
                <br />
                {t('sweep.resign.hint', { nonce: String(resignNonce) })}
                <br />
                {directControls(true)}
              </>
            )}
            <p className="hint" role="status" aria-live="polite">{activeCheckNote !== undefined ? displayMessage(activeCheckNote, t) : awaitingRecheck ? t('sweep.note.checkNotRecorded') : ''}</p>
          </Notice>
        </div>
      )}
      <SweepAttemptsBackup chainId={chainId} />
    </section>
  );
}

// i18n-use: sweep.relayer.privatePathWarning sweep.reviewDirect sweep.reviewReplacement sweep.feeBudget sweep.previewDryRunUnavailable sweep.direct.reviewAgain sweep.gasLimit sweep.gasPriceCap sweep.feeCap sweep.feeExpectedCap sweep.maximumGasFee sweep.opReserve sweep.simulationOk sweep.directReviewWindow sweep.announceBroadcast sweep.announceRelayer sweep.asset sweep.attempt.executed sweep.attempt.expired sweep.attempt.expiredBody sweep.attempt.included sweep.attempt.refused sweep.attempt.refusedBody sweep.attempt.relayerHashUnverified sweep.attempt.replaced sweep.attempt.replacedBody sweep.attempt.reverted sweep.attempt.unknown sweep.attempt.unknownDirect sweep.attempt.unknownRelayed sweep.balanceOnChain sweep.balanceRead.button sweep.balanceNotRead sweep.balanceRead.noRpc sweep.balanceRead.note sweep.balanceRead.warning sweep.balanceUnknown sweep.cancelVault sweep.chain sweep.checkExplorer sweep.checkStatus sweep.choosePayment sweep.copyHash sweep.destination.label sweep.dryRunUnavailable sweep.feeLegend sweep.getQuote sweep.goToScan sweep.importQr sweep.journalBroken.body sweep.journalBroken.bodyWrite sweep.journalBroken.retry sweep.journalBroken.confirm sweep.journalBroken.discard sweep.journalBroken.discardFailed sweep.journalBroken.title sweep.keysGone sweep.modeDirect sweep.modeRelayer sweep.noManifest sweep.note.checkFailed sweep.note.checkNotRecorded sweep.note.lockChanged sweep.note.noRpc sweep.note.pendingDirect sweep.note.pendingRelayed sweep.note.rpcForgot sweep.oneTimeAddress sweep.payerFollow.body sweep.payerFollow.title sweep.paymentsDisabledChain sweep.pendingBlocksSigning sweep.permit.directFallback sweep.permit.withFallback sweep.relayerFee sweep.relayerNeeds sweep.reviewChanged sweep.routeChanged sweep.resign.button sweep.resign.hint sweep.resign.limit sweep.resign.nothingPending sweep.signDirect sweep.signRelayer sweep.submitted sweep.title sweep.tokenFallback sweep.tokenNotAllowed sweep.txHash sweep.vaultCancelled sweep.vaultCancelledKeys sweep.vaultChecking sweep.vaultError sweep.vaultPass.hint sweep.vaultPass.label sweep.working sweep.youReceive
