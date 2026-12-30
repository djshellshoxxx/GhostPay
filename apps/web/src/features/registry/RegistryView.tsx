import { buildLookupCall, buildRegisterKeysCall, ERC6538_REGISTRY_ADDRESS, lookupMetaAddress, resolveRegistryRegistrant, verifyRegistry, type RegistryCall } from '@ghostpay/chain-adapters';
import { useWalletDisclosure } from '../../components/WalletDisclosure';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BroadcastReference } from '../../components/BroadcastReference';
import { CopyButton, Field, Mono, Notice } from '../../components/Common';
import { isNeedsRpcMessage, NeedsRpcNotice } from '../../components/NeedsRpcNotice';
import { displayMessage, captureUserMessage, UserFacingError, type DisplayMessage } from '../../lib/errors';
import { useServices } from '../../lib/services';
import { connectWallet, sendViaWallet, verifySubmission, WalletBroadcastError, type WalletInfo, type WalletSession } from '../../lib/wallet';
import { useApp } from '../../state';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../../i18n/context';
import { buildClearRegistryCall } from '../../lib/registry';
import { captureSessionGuard } from '../../lib/session';
import { scopeWalletRpc, useWalletPrivacy } from '../../lib/useWalletPrivacy';
import { WalletAttempts } from '../../components/WalletAttempts';
import { CameraImporter } from '../../components/CameraImporter';
import { parsePublicMetaQr } from '../../lib/qrPayload';
import { BackupGate } from '../../views/SellerKeys';
import { QrFrame } from '../../components/QrFrame';

type Msg = { readonly kind: 'ok' | 'error' | 'warn'; readonly text: DisplayMessage };

function CallPreview(props: { readonly call: RegistryCall; readonly chainName: string }): ReactNode {
  const p = props.call.preview;
  const i18n = useI18nOptional();
  const t = i18n?.t ?? SOURCE_TRANSLATOR.t;
  return (
    <dl className="details">
      <dt>{t('registry.call.network')}</dt>
      <dd>{props.chainName}</dd>
      <dt>{t('registry.call.contract')}</dt>
      <dd><Mono>{p.contract}</Mono></dd>
      <dt>{t('registry.call.function')}</dt>
      <dd><Mono>{p.function}</Mono> {t('registry.call.schemeId', { id: p.schemeId.toString() })}</dd>
      {p.metaAddress !== undefined && (
        <>
          <dt>{t('registry.call.metaStored')}</dt>
          <dd><Mono>{p.metaAddress}</Mono></dd>
        </>
      )}
      {p.registrant !== undefined && (
        <>
          <dt>{t('registry.call.registrant')}</dt>
          <dd><Mono>{p.registrant}</Mono></dd>
        </>
      )}
      <dt>{t('registry.call.value')}</dt>
      <dd>{t('registry.call.valueZero')}</dd>
      <dt>{t('registry.call.data')}</dt>
      <dd><Mono>{props.call.data}</Mono></dd>
    </dl>
  );
}

/** ERC-6538 registry: publish your meta-address (explicit consent) and look up a payee's meta-address. */
export function RegistryView(): ReactNode {
  const app = useApp();
  const walletDisclosure = useWalletDisclosure();
  const services = useServices();
  const i18n = useI18nOptional();
  const t = i18n?.t ?? SOURCE_TRANSLATOR.t;
  const tRef = useRef(t);
  tRef.current = t;
  const chains = [...services.chains].sort((a, b) => Number(b.testnet) - Number(a.testnet));
  const [chainId, setChainId] = useState<number | undefined>(chains[0]?.chainId);
  const chain = chains.find((c) => c.chainId === chainId);
  const [consent, setConsent] = useState(false);
  const [wallets, setWallets] = useState<readonly WalletInfo[] | undefined>(undefined);
  const [wallet, setWallet] = useState<WalletSession | undefined>(undefined);
  const [reviewed, setReviewed] = useState<RegistryCall | undefined>(undefined);
  const [reviewAction, setReviewAction] = useState<'publish' | 'clear' | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [pub, setPub] = useState<(Msg & { readonly reference?: string }) | undefined>(undefined);
  const [who, setWho] = useState('');
  const [found, setFound] = useState<{ readonly meta: string | undefined; readonly call: RegistryCall; readonly name?: string } | undefined>(undefined);
  const [look, setLook] = useState<Msg | undefined>(undefined);
  const lookupVersion = useRef(0);
  useEffect(() => {
    lookupVersion.current += 1;
    setFound(undefined);
    setLook(undefined);
  }, [who, chainId, app.settings]);
  const [scannedMeta, setScannedMeta] = useState<string | undefined>();
  const [scanError, setScanError] = useState<DisplayMessage | undefined>();
  const [hasScanInput, setHasScanInput] = useState(false);
  const [scanEpoch, setScanEpoch] = useState(0);
  const scanEpochRef = useRef(0);
  const reviewHeadingRef = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => { setScannedMeta(undefined); setScanError(undefined); setHasScanInput(false); }, [chainId, app.session]);

  // Any change to chain, consent or keys invalidates a prepared review and the wallet connection.
  const metaAddress = app.session?.metaAddress;
  useEffect(() => {
    setReviewed(undefined);
    setReviewAction(undefined);
    setWallet(undefined);
  }, [chainId, consent, metaAddress]);

  const hasChain = chain !== undefined;
  useEffect(() => {
    if (reviewed !== undefined && hasChain) reviewHeadingRef.current?.focus();
  }, [reviewed, hasChain]);

  const mounted = useRef(true);
  const busyRef = useRef(false);
  const latest = useRef({ chainId, consent, metaAddress, wallet, reviewed, reviewAction, session: app.session, settings: app.settings, who });
  latest.current = { chainId, consent, metaAddress, wallet, reviewed, reviewAction, session: app.session, settings: app.settings, who };
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => { setConsent(false); }, [chainId, app.session]);
  const walletPrivacy = useWalletPrivacy(wallet, () => {
    lookupVersion.current++;
    setWallet(undefined);
    setWallets(undefined);
    setWho('');
    scanEpochRef.current += 1;
    setScanEpoch(scanEpochRef.current);
    setReviewed(undefined);
    setReviewAction(undefined);
    setPub(undefined);
    setFound(undefined);
    setLook(undefined);
    setScannedMeta(undefined);
    setScanError(undefined);
    setHasScanInput(false);
    app.announce('');
  });
  /** `bindSettings: false` checks only that the view an operation started in is still open, to say how it ended. */
  const captureAuthority = (bindSettings = true): (() => void) => {
    const expected = latest.current;
    const privacyScope = walletPrivacy.capture();
    const guardSession = captureSessionGuard();
    return () => {
      privacyScope.assertCurrent();
      guardSession();
      const current = latest.current;
      if (!mounted.current || !current.consent || current.chainId !== expected.chainId || current.session !== expected.session ||
          current.metaAddress !== expected.metaAddress || current.wallet !== expected.wallet || current.reviewed !== expected.reviewed ||
          current.reviewAction !== expected.reviewAction || (bindSettings && current.settings !== expected.settings)) {
        throw new UserFacingError({ key: 'registry.sessionChanged' });
      }
    };
  };

  const rpcFor = async (): Promise<NonNullable<Awaited<ReturnType<typeof app.getRpc>>>> => {
    if (chainId === undefined) throw new Error('chain');
    const scope = walletPrivacy.capture();
    const rpc = await app.getRpc(chainId);
    scope.assertCurrent();
    if (rpc === undefined) throw new Error('rpc');
    return scopeWalletRpc(rpc, scope);
  };
  const rpcMissing = (e: unknown): boolean => e instanceof Error && e.message === 'rpc';
  const noRpc: Msg = { kind: 'error', text: { key: 'registry.noRpc' } };

  const onDiscover = (): void => {
    setPub(undefined);
    let scope;
    try { scope = walletPrivacy.begin(); } catch { return; }
    void services.discoverWallets().then((foundWallets) => {
      try { scope.assertCurrent(); } catch { return; }
      setWallets(foundWallets);
    }, () => {
      try { scope.assertCurrent(); } catch { return; }
      setWallets([]);
    });
  };

  const onConnect = (w: WalletInfo): void => {
    if (chainId === undefined || !consent || metaAddress === undefined || busyRef.current) return;
    let scope;
    let authority;
    let sameView;
    try { scope = walletPrivacy.begin(); authority = captureAuthority(); sameView = captureAuthority(false); } catch { return; }
    const guard = (): void => { scope.assertCurrent(); authority(); };
    // Settings saved meanwhile (here by another tab) end the connection too, and the view says so.
    const report = (e: unknown): void => {
      try { scope.assertCurrent(); sameView(); } catch { return; }
      setPub({ kind: 'error', text: captureUserMessage(e) });
    };
    setPub({ kind: 'ok', text: { key: 'registry.waiting' } });
    // The same authority guard ends an open review (and the connection) when the session, chain or view changes.
    connectWallet(w, chainId, guard, scope.signal, { disclosure: walletDisclosure }).then(
      (connected) => {
        try { guard(); } catch (e) { report(e); return; }
        setWallet(connected);
        setPub(undefined);
        app.announce(tRef.current('registry.walletConnected'));
      },
      report,
    );
  };

  const onReview = (action: 'publish' | 'clear'): void => {
    if (metaAddress === undefined || !consent || wallet === undefined || busyRef.current) return;
    const guard = captureAuthority();
    busyRef.current = true;
    setBusy(true);
    void (async () => {
      try {
        const rpc = await rpcFor();
        guard();
        await verifyRegistry(rpc);
        guard();
        setReviewed(action === 'publish' ? buildRegisterKeysCall(metaAddress) : buildClearRegistryCall());
        setReviewAction(action);
        setPub(undefined);
      } catch (e) {
        try { guard(); } catch { return; }
        setPub(rpcMissing(e) ? noRpc : { kind: 'error', text: captureUserMessage(e) });
      } finally {
        busyRef.current = false;
        if (mounted.current) setBusy(false);
      }
    })();
  };

  const onPublish = (): void => {
    if (wallet === undefined || reviewed === undefined || reviewAction === undefined || chainId === undefined || metaAddress === undefined || !consent || busyRef.current) return;
    const guard = captureAuthority();
    // A returned hash, or why nothing was asked, is still shown after settings saved meanwhile stop the operation.
    const sameView = captureAuthority(false);
    busyRef.current = true;
    setBusy(true);
    void (async () => {
      let returnedHash: string | undefined;
      try {
        const rpc = await rpcFor();
        guard();
        await verifyRegistry(rpc);
        guard();
        const expected = reviewAction === 'publish' ? buildRegisterKeysCall(metaAddress) : buildClearRegistryCall();
        if (expected.to !== reviewed.to || expected.data !== reviewed.data || expected.value !== reviewed.value) throw new UserFacingError({ key: 'registry.txChanged' });
        const hash = await sendViaWallet(wallet, expected, guard, { kind: 'registry' });
        returnedHash = hash;
        // The journal already retained this hash, even if the user changed sessions while the wallet was open.
        guard();
        const check = await verifySubmission(rpc, hash, { from: wallet.account, to: expected.to, data: expected.data, value: 0n, chainId }, services.sleep);
        guard();
        setReviewed(undefined);
        setReviewAction(undefined);
        setPub({
          kind: check === 'verified' ? 'ok' : 'warn',
          text: {
            key: 'registry.submissionOutcome',
            values: {
              submitted: { key: 'registry.submitted', values: { what: { key: reviewAction === 'publish' ? 'registry.what.registration' : 'registry.what.clear' }, hash } },
              verification: { key: check === 'verified' ? 'registry.verified' : 'registry.notSeen' },
              action: reviewAction,
              clearNote: { key: 'registry.clearNote' },
            },
          },
        });
        app.announce(displayMessage({ key: 'registry.announceSubmitted', values: { what: { key: reviewAction === 'publish' ? 'registry.what.registration' : 'registry.what.clear' } } }, tRef.current));
      } catch (e) {
        if (e instanceof WalletBroadcastError) returnedHash = e.hash;
        try { sameView(); } catch { return; }
        if (returnedHash !== undefined) {
          setPub({ kind: 'warn', text: { key: 'registry.walletReturned' }, reference: returnedHash });
          return;
        }
        setPub(rpcMissing(e) ? noRpc : { kind: 'error', text: captureUserMessage(e) });
      } finally {
        busyRef.current = false;
        if (mounted.current) setBusy(false);
      }
    })();
  };

  const onLookup = (): void => {
    if (busyRef.current || who.trim() === '') return;
    const expected = latest.current;
    const version = lookupVersion.current;
    const isCurrent = (): boolean => mounted.current && lookupVersion.current === version && latest.current.chainId === expected.chainId && latest.current.who === expected.who && latest.current.settings === expected.settings;
    busyRef.current = true;
    setFound(undefined);
    setLook(undefined);
    setBusy(true);
    void (async () => {
      try {
        const rpc = await rpcFor();
        if (!isCurrent()) return;
        const identity = await resolveRegistryRegistrant(rpc, who.trim());
        if (!isCurrent()) return;
        const call = buildLookupCall(identity.registrant);
        await verifyRegistry(rpc);
        if (!isCurrent()) return;
        const meta = await lookupMetaAddress(rpc, identity.registrant);
        if (!isCurrent()) return;
        setFound({ meta, call, ...(identity.name === undefined ? {} : { name: identity.name }) });
      } catch (e) {
        if (isCurrent()) setLook(rpcMissing(e) ? noRpc : { kind: 'error', text: captureUserMessage(e) });
      } finally {
        busyRef.current = false;
        if (mounted.current) setBusy(false);
      }
    })();
  };

  return (
    <section aria-labelledby="reg-h">
      <h2 id="reg-h">{t('registry.title')}</h2>
      <WalletAttempts wallet={wallet} getRpc={app.getRpc} />
      <p className="hint">
        {t('registry.canonical')} <Mono>{ERC6538_REGISTRY_ADDRESS}</Mono>{t('registry.canonicalTail')}
      </p>
      <Field label={t('registry.network')}>
        {(id) => (
          <select id={id} value={chainId ?? ''} onChange={(e) => { setChainId(Number(e.target.value)); }}>
            {chains.map((c) => <option key={c.chainId} value={c.chainId}>{c.name}</option>)}
          </select>
        )}
      </Field>

      <h3>{t('registry.publishHeading')}</h3>
      {metaAddress === undefined ? (
        <>
          <p>{t('registry.loadKeysFirst')}</p>
          <div className="actions">
            <button type="button" className="btn" onClick={() => { app.setView('seller'); }}>{t('home.receive.setup')}</button>
          </div>
        </>
      ) : (
        // A published meta-address invites payments that only these keys can sweep: a backup or the typed waiver first (L1-01).
        <BackupGate paymentsOnly>
          <Notice kind="warn" title={t('registry.publicAssoc.title')}>
            {t('registry.publicAssoc.body')}
          </Notice>
          <p>{t('registry.toPublish')} <Mono>{metaAddress}</Mono></p>
          <section className="panel" aria-labelledby="reg-export-h">
            <h4 id="reg-export-h">{t('registry.exportHeading')}</h4>
            <p className="hint">{t('registry.exportHint')}</p>
            <QrFrame kind="shareable" text={metaAddress} caption={t('registry.exportCaption')} />
          </section>
          <label className="check">
            <input type="checkbox" checked={consent} onChange={(e) => { setConsent(e.target.checked); }} /> {t('registry.consent')}
          </label>
          {consent && wallet === undefined && (
            <>
              <div className="actions">
                <button type="button" className="btn" onClick={onDiscover}>{t('registry.findWallets')}</button>
              </div>
              {wallets?.length === 0 && <Notice kind="warn">{t('registry.noWallet')}</Notice>}
              {wallets !== undefined && wallets.length > 0 && (
                <div className="actions">
                  {wallets.map((w) => (
                    <button key={w.id} type="button" className="btn" onClick={() => { onConnect(w); }}>{t('registry.connect', { name: w.name })}</button>
                  ))}
                </div>
              )}
            </>
          )}
          {wallet !== undefined && <p>{t('registry.walletLabel')} <Mono>{wallet.account}</Mono> {t('registry.onChain', { chain: chain?.name ?? String(wallet.chainId) })}</p>}
          {wallet !== undefined && reviewed === undefined && (
            <div className="actions">
              <button type="button" className="btn" disabled={busy || !consent} aria-busy={busy} onClick={() => { onReview('publish'); }}>{t('registry.reviewPublish')}</button>
              <button type="button" className="btn" disabled={busy || !consent} aria-busy={busy} onClick={() => { onReview('clear'); }}>{t('registry.reviewClear')}</button>
            </div>
          )}
          {reviewed !== undefined && chain !== undefined && (
            <>
              <h4 ref={reviewHeadingRef} tabIndex={-1}>{t('registry.reviewHeading')}</h4>
              <CallPreview call={reviewed} chainName={chain.name} />
              <div className="actions">
                <button type="button" className="btn btn-primary" disabled={busy || !consent} aria-busy={busy} onClick={onPublish}>{reviewAction === 'clear' ? t('registry.clearEntry') : t('registry.publishEntry')}</button>
              </div>
            </>
          )}
        </BackupGate>
      )}
      {pub !== undefined && (isNeedsRpcMessage(pub.text) ? <NeedsRpcNotice kind="error">{displayMessage(pub.text, t)}</NeedsRpcNotice> : <Notice kind={pub.kind}>{displayMessage(pub.text, t)}</Notice>)}
      {pub?.reference !== undefined && <BroadcastReference key={pub.reference} reference={pub.reference} />}

      <section className="panel" aria-label={t('registry.qrReviewLabel')}>
        <h3>{t('registry.qrHeadingH3')}</h3>
        <p className="hint">{t('registry.qrHint')}</p>
        <CameraImporter key={`${String(chainId)}:${String(scanEpoch)}`} label={t('registry.qrLabel')} scopeKey={app.session}
          onInputChange={() => {
            if (scanEpochRef.current !== scanEpoch) return;
            setHasScanInput(true);
            setScannedMeta(undefined);
            setScanError(undefined);
          }}
          onText={(text, signal) => {
            if (signal.aborted) return false;
            try { setScannedMeta(parsePublicMetaQr(text)); setScanError(undefined); return true; }
            catch (e) { setScannedMeta(undefined); setScanError(captureUserMessage(e)); return false; }
          }} />
        <div className="actions">
          <button
            type="button"
            className="btn"
            disabled={!hasScanInput && scannedMeta === undefined && scanError === undefined}
            onClick={() => {
              scanEpochRef.current += 1;
              setScanEpoch(scanEpochRef.current);
              setHasScanInput(false);
              setScannedMeta(undefined);
              setScanError(undefined);
            }}
          >
            {t('registry.clearQr')}
          </button>
        </div>
        {scanError !== undefined && <Notice kind="error">{displayMessage(scanError, t)}</Notice>}
        {scannedMeta !== undefined && (
          <>
            <h4>{t('registry.scannedHeading')}</h4>
            <p><Mono>{scannedMeta}</Mono></p>
            <div className="actions">
              <CopyButton text={scannedMeta} label={t('registry.copyScanned')} />
            </div>
          </>
        )}
      </section>

      <h3>{t('registry.lookupHeadingH3')}</h3>
      <p className="hint">{t('registry.ensHint')}</p>
      <form onSubmit={(e) => { e.preventDefault(); onLookup(); }} className="stack" autoComplete="off">
        <Field label={t('registry.lookupLabel')}>
          {(id) => <input id={id} type="text" autoComplete="off" spellCheck={false} value={who} onChange={(e) => { setWho(e.target.value); }} />}
        </Field>
        <div className="actions">
          <button type="submit" className="btn" disabled={busy || who.trim() === ''} aria-busy={busy}>{t('registry.lookup')}</button>
        </div>
      </form>
      {look !== undefined && (isNeedsRpcMessage(look.text) ? <NeedsRpcNotice kind="error">{displayMessage(look.text, t)}</NeedsRpcNotice> : <Notice kind={look.kind}>{displayMessage(look.text, t)}</Notice>)}
      {found !== undefined && chain !== undefined && (
        <>
          <h4>{t('registry.readOnlyHeading')}</h4>
          {found.name !== undefined && <Notice kind="warn">{t('registry.ensResolved', { name: found.name })}</Notice>}
          <CallPreview call={found.call} chainName={chain.name} />
          {found.meta === undefined ? (
            <Notice kind="info">{t('registry.notRegistered', { chain: chain.name })}</Notice>
          ) : (
            <>
              <Notice kind="info" title={t('registry.registeredBy.title')}>
                {t('registry.registeredBy.body')}
              </Notice>
              <p><Mono>{found.meta}</Mono></p>
              <div className="actions">
                <CopyButton text={found.meta} label={t('registry.copyScanned')} />
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}

// i18n-use: registry.sessionChanged registry.txChanged registry.noRpc registry.waiting registry.walletReturned registry.submissionOutcome registry.submitted registry.what.registration registry.what.clear registry.verified registry.notSeen registry.clearNote registry.announceSubmitted
