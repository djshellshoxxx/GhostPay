import type { CheckoutEvidence } from '../lib/payExec';
import { LocalActivity } from './LocalActivity';
import { CHAINS, withSignal, type RpcClient } from '@ghostpay/chain-adapters';
import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { linkReplacement, resolveAttempt, type AttemptResolution } from '../lib/attemptStatus';
import {
  clearAttemptLocked, diagnoseAttemptJournal, migrateBrowserAttempts, readAttempts, readReturnedAttempts, retryReturnedAttempts,
  sameReplacementTarget, subscribeAttempts, withAttemptJournal, type AttemptJournalDiagnostic, type JournalCopyStatus, type WalletAttempt,
} from '../lib/duplicateAttemptJournal';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import type { Translator } from '../i18n/translator';
import { displayMessage, captureUserMessage, UserFacingError, type DisplayMessage } from '../lib/errors';
import { Mono, Notice } from './Common';
import { isNeedsRpcMessage, NeedsRpcNotice } from './NeedsRpcNotice';
import { useWalletDisclosure } from './WalletDisclosure';
import { WalletAttemptsBackup } from './WalletAttemptsBackup';
import { ServicesContext } from '../lib/services';
import { AppContext } from '../state';
import { connectWallet, walletWarnings, type WalletInfo, type WalletSession } from '../lib/wallet';
import { scopeWalletRpc, useWalletPrivacy, type WalletPrivacyScope } from '../lib/useWalletPrivacy';

// Keep matching walletAttempts.rpcRequired locally until NeedsRpcNotice.tsx adds it to NEEDS_RPC_KEYS.
const isAttemptRpcRequired = (msg: DisplayMessage | undefined): boolean =>
  isNeedsRpcMessage(msg) || (typeof msg === 'object' && msg.key === 'walletAttempts.rpcRequired');

type GetRpc = (chainId: number) => Promise<RpcClient | undefined>;
type OnResolved = (hash: string, outcome: AttemptResolution, evidence?: CheckoutEvidence) => void;

function attemptOutcomeKey(attempt: WalletAttempt): string {
  return `${attempt.id}:${attempt.chainId}:${attempt.account}:${attempt.hash ?? ''}:${(attempt.replacements ?? []).join(',')}`;
}

function statusText(outcome: AttemptResolution, attempt: WalletAttempt, t: Translator['t']): string {
  switch (outcome.state) {
    case 'confirmed':
    case 'reverted':
    case 'replaced': {
      const observed = outcome.state === 'replaced' ? outcome.outcome : outcome;
      const depth = CHAINS.find((chain) => chain.chainId === attempt.chainId)?.finalityDepth;
      const result = observed.state === 'pending' ? t('walletAttempts.pending')
        : observed.state === 'reverted' ? t('walletAttempts.reverted')
        : depth === undefined || observed.confirmations < BigInt(depth) ? t('walletAttempts.included')
        : t('walletAttempts.confirmed');
      if (outcome.state !== 'replaced') return result;
      // A cancel (different call) confirming is not the original action confirming: never word it as such.
      // The hash is shown next to the status, outside the live region (#286 item 5).
      return t(outcome.kind === 'different-call' ? 'walletAttempts.replacedDifferent' : 'walletAttempts.replaced', { result });
    }
    case 'pending': return outcome.reorged ? t('walletAttempts.unresolved') : t('walletAttempts.pending');
    case 'mismatch': return t('walletAttempts.mismatch');
    case 'nonce-consumed': return t('walletAttempts.nonceConsumed');
    default: return t('walletAttempts.unresolved');
  }
}

function AttemptRow({ attempt, getRpc, t, capture, onResolved }: {
  readonly attempt: WalletAttempt;
  readonly getRpc: GetRpc | undefined;
  readonly t: Translator['t'];
  readonly capture: () => WalletPrivacyScope;
  readonly onResolved: OnResolved | undefined;
}): ReactNode {
  const hasApp = useContext(AppContext) !== undefined;
  const [outcomeState, setOutcomeState] = useState<{ readonly key: string; readonly resolution: AttemptResolution }>();
  const [replacement, setReplacement] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayMessage>();
  // Clearing a single record removes its row without invalidating the wallet or its shared RPC.
  const lifetime = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => { lifetime.current = null; controller.abort(); };
  }, []);
  const currentKey = attemptOutcomeKey(attempt);
  const outcome = outcomeState?.key === currentKey ? outcomeState.resolution : undefined;
  const lease = (): WalletPrivacyScope & { readonly rowSignal: AbortSignal } => {
    const scope = capture();
    const rowSignal = lifetime.current?.signal;
    if (rowSignal === undefined) throw new UserFacingError({ key: 'error.wallet.theWalletAccountNetworkOrProviderChangedReconnectAndReview' });
    const assertCurrent = (): void => {
      scope.assertCurrent();
      if (rowSignal.aborted) throw new UserFacingError({ key: 'error.wallet.theWalletAccountNetworkOrProviderChangedReconnectAndReview' });
    };
    assertCurrent();
    return { signal: scope.signal, assertCurrent, rowSignal };
  };
  const current = (scope: WalletPrivacyScope | undefined): boolean => {
    try { scope?.assertCurrent(); return scope !== undefined; } catch { return false; }
  };
  const check = async (replacementHash?: string): Promise<void> => {
    let scope: ReturnType<typeof lease> | undefined;
    try {
      scope = lease();
      setBusy(true);
      setError(undefined);
      setOutcomeState(undefined);
      const found = await getRpc?.(attempt.chainId);
      scope.assertCurrent();
      if (found === undefined) { setError({ key: 'walletAttempts.rpcRequired' }); return; }
      const rpc = scopeWalletRpc(withSignal(found, scope.rowSignal), scope);
      const record = replacementHash === undefined ? attempt
        : await linkReplacement(attempt.id, replacementHash, rpc, { assertCurrent: scope.assertCurrent, reviewed: attempt });
      scope.assertCurrent();
      if (replacementHash !== undefined) setReplacement('');
      // Another tab can link a cancellation while a header is pending. Check the journal
      // before a final probe and again before publication, even if the storage event lags.
      const key = attemptOutcomeKey(record);
      const stillCurrent = (): boolean => {
        const latest = readAttempts().find((entry) => entry.id === record.id);
        return latest !== undefined && sameReplacementTarget(latest, record) && attemptOutcomeKey(latest) === key;
      };
      // Raw evidence stays local to this explicit check. Only a completed original resolution
      // can be passed back to the checkout, never a replacement or a partial result.
      let evidence: CheckoutEvidence | undefined;
      const next = await resolveAttempt(rpc, record, {
        stillCurrent,
        onReceipt: (tx, receipt) => {
          if (onResolved !== undefined && record.kind === 'payment') evidence = { tx, receipt };
        },
      });
      scope.assertCurrent();
      if (!stillCurrent()) return;
      setOutcomeState({ key, resolution: next });
      const resolvedHash = record.hash ?? attempt.hash;
      if (resolvedHash !== undefined) {
        if (evidence !== undefined && (next.state === 'confirmed' || next.state === 'reverted')) onResolved?.(resolvedHash, next, evidence);
        else onResolved?.(resolvedHash, next);
      }
    } catch (e) {
      if (current(scope)) setError(replacementHash === undefined ? { key: 'walletAttempts.unresolved' } : captureUserMessage(e));
    } finally {
      if (current(scope)) setBusy(false);
    }
  };

  return <li>
    <p>{t('walletAttempts.line', { kind: attempt.kind, chainId: String(attempt.chainId) })} · <Mono>{attempt.account}</Mono> · {attempt.hash === undefined ? t('walletAttempts.unknown') : <>{t('walletAttempts.returnedHash')} <Mono>{attempt.hash}</Mono></>}</p>
    {attempt.hash !== undefined && getRpc !== undefined && <>
      <button type="button" className="btn" disabled={busy} onClick={() => { void check(); }}>{t('walletAttempts.check')}</button>
      <details>
        <summary>{t('walletAttempts.replacement')}</summary>
        <label>
          {t('walletAttempts.replacementHash')}
          <input dir="ltr" autoComplete="off" spellCheck={false} maxLength={66} value={replacement} onChange={(event) => { setReplacement(event.target.value); }} />
        </label>
        <button type="button" className="btn" disabled={busy || replacement.trim() === ''} onClick={() => { void check(replacement); }}>{t('walletAttempts.link')}</button>
      </details>
    </>}
    {outcome !== undefined && <p role="status" className="status">{statusText(outcome, attempt, t)}</p>}
    {outcome?.state === 'replaced' && <p>{t('walletAttempts.replacementHash')}: <Mono>{outcome.hash}</Mono></p>}
    {error !== undefined && (hasApp && isAttemptRpcRequired(error)
      ? <NeedsRpcNotice kind="error">{displayMessage(error, t)}</NeedsRpcNotice>
      : <Notice kind="error">{displayMessage(error, t)}</Notice>)}
    <button type="button" className="btn" disabled={busy} onClick={() => {
      let scope: WalletPrivacyScope;
      try { scope = lease(); } catch { return; }
      if (!window.confirm(t('walletAttempts.confirmClear'))) return;
      if (!current(scope)) return;
      setBusy(true);
      setError(undefined);
      void clearAttemptLocked(attempt.id, true)
        .catch((e: unknown) => { if (current(scope)) setError(captureUserMessage(e)); })
        .finally(() => { if (current(scope)) setBusy(false); });
    }}>{t('walletAttempts.clear')}</button>
  </li>;
}

function OwnedAttempts({ wallet, getRpc, t, capture, onResolved, canReportEmpty }: {
  readonly canReportEmpty: boolean;
  readonly wallet: WalletSession;
  readonly getRpc: GetRpc | undefined;
  readonly t: Translator['t'];
  readonly capture: () => WalletPrivacyScope;
  readonly onResolved: OnResolved | undefined;
}): ReactNode {
  const [attempts, setAttempts] = useState<readonly WalletAttempt[]>([]);
  const [error, setError] = useState<DisplayMessage>();
  const [returned, setReturned] = useState(false);
  const [saving, setSaving] = useState(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    const owns = (attempt: WalletAttempt): boolean => attempt.account === wallet.account.toLowerCase() && attempt.chainId === wallet.chainId;
    const refresh = (): void => {
      if (!mounted.current) return;
      try {
        const pending = readReturnedAttempts().filter(owns);
        setReturned(pending.length > 0);
        try { setAttempts(readAttempts().filter(owns)); setError(undefined); }
        catch (e) { setAttempts(pending); setError(captureUserMessage(e)); }
      } catch (e) { setAttempts([]); setReturned(false); setError(captureUserMessage(e)); }
    };
    const unsubscribe = subscribeAttempts(refresh);
    refresh();
    return () => { mounted.current = false; unsubscribe(); };
  }, [wallet]);
  return <>
    <p className="hint">{t('walletAttempts.hint')}</p>
    {error !== undefined && <Notice kind="error">{displayMessage(error, t)}</Notice>}
    {canReportEmpty && attempts.length === 0 && error === undefined && <p>{t('walletAttempts.noneForWallet')}</p>}
    {error === undefined && (canReportEmpty || attempts.length > 0) && (
      <LocalActivity account={wallet.account} chainId={wallet.chainId} attempts={attempts} />
    )}
    {returned && <>
      <Notice kind="warn">{t('walletAttempts.unsaved')}</Notice>
      <button type="button" className="btn" disabled={saving} onClick={() => {
        let scope: WalletPrivacyScope;
        try { scope = capture(); } catch { return; }
        setSaving(true);
        const live = (): boolean => { try { scope.assertCurrent(); return mounted.current; } catch { return false; } };
        void retryReturnedAttempts().catch((e: unknown) => { if (live()) setError(captureUserMessage(e)); })
          .finally(() => { if (live()) setSaving(false); });
      }}>{t('walletAttempts.retrySave')}</button>
    </>}
    <ul className="plain-list">{attempts.map((attempt) => <AttemptRow key={`${attempt.id}:${attempt.chainId}:${attempt.account}:${attempt.hash ?? ''}`} attempt={attempt} getRpc={getRpc} t={t} capture={capture} onResolved={onResolved} />)}</ul>
  </>;
}

const COPY_STATUS = {
  absent: 'walletAttempts.copy.absent',
  readable: 'walletAttempts.copy.readable',
  invalid: 'walletAttempts.copy.invalid',
  'over-limit': 'walletAttempts.copy.overLimit',
  unavailable: 'walletAttempts.copy.unavailable',
} as const satisfies Record<JournalCopyStatus, string>;

/** Available without a wallet. Only display copy health, never record details or counts. */
function JournalBlocked({ t }: { readonly t: Translator['t'] }): ReactNode {
  const [diagnostic, setDiagnostic] = useState<Pick<AttemptJournalDiagnostic, 'mirror' | 'snapshot' | 'legacy' | 'complete' | 'dismissedInvalid'> | null>();
  const [checking, setChecking] = useState(false);
  const check = async (): Promise<void> => {
    setChecking(true);
    setDiagnostic(undefined);
    try {
      const { mirror, snapshot, legacy, complete, dismissedInvalid } = await diagnoseAttemptJournal();
      setDiagnostic({ mirror, snapshot, legacy, complete, ...(dismissedInvalid && { dismissedInvalid }) });
    } catch {
      setDiagnostic(null);
    } finally {
      setChecking(false);
    }
  };
  return <>
    <p>{t('walletAttempts.blocked')}</p>
    <button type="button" className="btn" disabled={checking} aria-busy={checking} onClick={() => { void check(); }}>
      {t('walletAttempts.diagnose')}
    </button>
    {diagnostic !== undefined && <p role="status">{diagnostic === null ? t('walletAttempts.backup.unavailable') : t('walletAttempts.diagnostic', {
      mirror: t(COPY_STATUS[diagnostic.mirror]),
      snapshot: t(COPY_STATUS[diagnostic.snapshot]),
      legacy: t(COPY_STATUS[diagnostic.legacy]),
      complete: t(diagnostic.complete ? 'walletAttempts.copy.yes' : 'walletAttempts.copy.no'),
    })}{diagnostic?.dismissedInvalid && <> {t('walletAttempts.dismissedInvalid')}</>}</p>}
  </>;
}

/** Local bookkeeping across tabs. An explicit connected account and chain are required to reveal its entries. */
export function WalletAttempts({ getRpc, wallet: supplied, allowBackup = false, onResolved }: {
  readonly getRpc?: GetRpc;
  readonly wallet?: WalletSession | undefined;
  readonly allowBackup?: boolean;
  /** Every completed status check, so a view that shows an older result of the same hash can withdraw it. */
  readonly onResolved?: OnResolved | undefined;
} = {}): ReactNode {
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const services = useContext(ServicesContext);
  const disclosure = useWalletDisclosure();
  const [recovered, setRecovered] = useState<WalletSession>();
  const [revoked] = useState(() => new WeakSet<WalletSession>());
  const [privacyRevision, refreshScope] = useState(0);
  const [wallets, setWallets] = useState<readonly WalletInfo[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayMessage>();
  const [hasEntries, setHasEntries] = useState(false);
  const [hasDismissed, setHasDismissed] = useState(false);
  const [emptyWalletGeneration, setEmptyWalletGeneration] = useState<number>();
  // This failure belongs to local storage. Connecting or changing a wallet cannot clear it.
  const [journalError, setJournalError] = useState<DisplayMessage>();
  // In-memory returned hashes are evidence for this tab only; their details stay behind the owner connection.
  const [returned, setReturned] = useState<readonly WalletAttempt[]>([]);
  const [saving, setSaving] = useState(false);
  const alive = useRef(false);
  const chains = services?.chains ?? CHAINS.filter((chain) => chain.enabled);
  const [chainId, setChainId] = useState(chains[0]?.chainId);
  const candidate = supplied !== undefined && !revoked.has(supplied) ? supplied : recovered;
  const latest = useRef(candidate); latest.current = candidate;
  const privacy = useWalletPrivacy(candidate, () => {
    if (latest.current !== undefined) revoked.add(latest.current);
    refreshScope((revision) => revision + 1);
    setRecovered(undefined);
    setWallets(undefined);
    setBusy(false);
    setError(undefined);
  });
  const wallet = candidate === undefined || revoked.has(candidate) ? undefined : candidate;
  const walletIdentity = wallet === undefined ? undefined : `${wallet.account.toLowerCase()}:${wallet.chainId}`;
  const [owner, setOwner] = useState({ wallet, identity: walletIdentity, generation: 0 });
  if (owner.wallet !== wallet || owner.identity !== walletIdentity) {
    setOwner({ wallet, identity: walletIdentity, generation: owner.generation + 1 });
  }
  useLayoutEffect(() => { setRecovered(undefined); setWallets(undefined); setError(undefined); }, [supplied]);
  useEffect(() => {
    let revision = 0;
    const refresh = (source: 'mount' | 'journal' | 'resume'): void => {
      const current = ++revision;
      setEmptyWalletGeneration(undefined);
      try {
        const active = readAttempts();
        setHasEntries(active.length > 0);
        if (source === 'journal') setJournalError(undefined);
        // Even a visible attempt may have gained a hash in another tab. Otherwise only
        // probe when dismissed guards might change the recovery controls or empty state.
        const visible = wallet === undefined ? active.length > 0 :
          active.some((a) => a.account === wallet.account.toLowerCase() && a.chainId === wallet.chainId);
        if (allowBackup && (source === 'resume' || !visible)) {
          // Keep an existing recovery connection available while rechecking. Never reuse a negative result.
          void diagnoseAttemptJournal(wallet).then(async (copies) => {
            if (current !== revision) return;
            if (source === 'resume' && copies.complete && copies.activeMirrorBehind === true) {
              // Another tab committed active evidence but failed to update the mirror. Reconcile under
              // the journal lock without the mount migration that reopens dismissed payments.
              await withAttemptJournal(() => {
                if (current !== revision) throw new Error('Wallet history check superseded');
              });
              // The mirror write notifies this view and the connected owner's rows.
              if (current !== revision) return;
            }
            setHasDismissed(copies.complete && (copies.dismissedPayments ?? 0) > 0);
            if (copies.complete && copies.ownerHasAttempts === false) setEmptyWalletGeneration(owner.generation);
          }).catch((e: unknown) => {
            if (current !== revision) return;
            setHasDismissed(false);
            setJournalError(captureUserMessage(e));
          });
        } else setHasDismissed(false);
      } catch (e) { setHasEntries(true); setHasDismissed(false); setJournalError(captureUserMessage(e)); }
      try { setReturned(readReturnedAttempts()); }
      catch { setReturned([]); }
    };
    const unsubscribe = subscribeAttempts(() => { refresh('journal'); });
    // IndexedDB commits alone do not emit a cross-tab storage event.
    const resume = (): void => { refresh('resume'); };
    if (allowBackup) {
      window.addEventListener('focus', resume);
      window.addEventListener('pageshow', resume);
    }
    refresh('mount');
    return () => {
      revision++;
      unsubscribe();
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume);
    };
  }, [allowBackup, wallet, owner.generation]);
  useEffect(() => {
    let mounted = true;
    alive.current = true;
    void migrateBrowserAttempts().catch((e: unknown) => { if (mounted) setJournalError(captureUserMessage(e)); });
    return () => { mounted = false; alive.current = false; };
  }, []);
  const showHistory = hasEntries || (allowBackup && hasDismissed) || error !== undefined || journalError !== undefined;
  if (!allowBackup && !showHistory) return null;
  const blocked = typeof journalError === 'object' && (journalError.key === 'error.duplicateAttemptJournal.theWalletAttemptJournalIsUnavailableOrInvalidNoNew' ||
    journalError.key === 'error.duplicateAttemptJournal.combinedOverLimit');
  const warnings = walletWarnings(wallets ?? [], t);
  // An unsaved hash the shown owner cannot see (none connected, or another account/chain) still needs this tab open.
  // Say only that one exists: no account, chain, hash or count before the matching owner connects.
  const unownedUnsaved = returned.some((attempt) => wallet === undefined || attempt.account !== wallet.account.toLowerCase() || attempt.chainId !== wallet.chainId);
  const retrySaving = (): void => {
    setSaving(true);
    // Only the existing evidence is written again under a fresh journal lock: no wallet or RPC request.
    void retryReturnedAttempts().catch((e: unknown) => { if (alive.current) setError(captureUserMessage(e)); })
      .finally(() => { if (alive.current) setSaving(false); });
  };
  const connect = async (info: WalletInfo): Promise<void> => {
    if (chainId === undefined) return;
    let scope: WalletPrivacyScope | undefined;
    try {
      scope = privacy.begin(); setBusy(true); setError(undefined);
      const connected = await connectWallet(info, chainId, scope.assertCurrent, scope.signal, { disclosure });
      scope.assertCurrent(); setRecovered(connected); setWallets(undefined);
    } catch (e) {
      if (scope?.signal.aborted !== true) setError(captureUserMessage(e));
    } finally { if (scope?.signal.aborted !== true) setBusy(false); }
  };
  return <>
    {allowBackup && <WalletAttemptsBackup key={`${owner.generation}:${privacyRevision}`} wallet={wallet} capture={privacy.capture} />}
    {showHistory && <section className="panel" aria-label={t('walletAttempts.aria')}>
      <h3>{t('walletAttempts.heading')}</h3>
      {hasEntries && <Notice kind="warn">{t('walletAttempts.privateWarning')}</Notice>}
      {journalError !== undefined && <Notice kind="error">{displayMessage(journalError, t)}</Notice>}
      {blocked && <JournalBlocked t={t} />}
      {error !== undefined && <Notice kind="error">{displayMessage(error, t)}</Notice>}
      {unownedUnsaved && <>
        <Notice kind="warn">{t('walletAttempts.unsavedOther')}</Notice>
        <button type="button" className="btn" disabled={saving} onClick={retrySaving}>{t('walletAttempts.retrySave')}</button>
      </>}
      {wallet !== undefined
        ? <OwnedAttempts key={owner.generation} wallet={wallet} getRpc={getRpc} t={t} capture={privacy.capture} onResolved={onResolved}
            canReportEmpty={!allowBackup || emptyWalletGeneration === owner.generation} />
        : <>
          <p>{t('walletAttempts.connectToReveal')}</p>
          {services !== undefined && <>
            <label>{t('walletAttempts.recoveryChain')} <select value={chainId ?? ''} disabled={busy} onChange={(event) => {
              privacy.invalidate(); setChainId(Number(event.target.value));
            }}>{chains.map((chain) => <option key={chain.chainId} value={chain.chainId}>{chain.name}</option>)}</select></label>
            <button type="button" className="btn" disabled={busy || chainId === undefined} onClick={() => {
              let scope: WalletPrivacyScope;
              try { scope = privacy.begin(); } catch (e) { setError(captureUserMessage(e)); return; }
              setBusy(true); setError(undefined);
              void services.discoverWallets().then((found) => { scope.assertCurrent(); setWallets(found); })
                .catch((e: unknown) => { if (!scope.signal.aborted) setError(captureUserMessage(e)); })
                .finally(() => { if (!scope.signal.aborted) setBusy(false); });
            }}>{t('walletAttempts.findWallet')}</button>
            {wallets?.length === 0 && <p>{t('pay.noWallet')}</p>}
            {wallets?.map((info) => <div key={info.id}>
              <button type="button" className="btn" disabled={busy} onClick={() => { void connect(info); }}>{t('pay.connect', { name: info.name })}</button>
              {(warnings.get(info.id) ?? []).map((warning) => <p key={warning} className="hint">{warning}</p>)}
            </div>)}
          </>}
        </>}
    </section>}
  </>;
}

// i18n-use: walletAttempts.pending walletAttempts.included walletAttempts.confirmed walletAttempts.reverted walletAttempts.replaced walletAttempts.replacedDifferent walletAttempts.unresolved walletAttempts.rpcRequired
// i18n-use: walletAttempts.copy.absent walletAttempts.copy.readable walletAttempts.copy.invalid walletAttempts.copy.overLimit walletAttempts.copy.unavailable walletAttempts.copy.yes walletAttempts.copy.no
