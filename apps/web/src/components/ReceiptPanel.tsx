import { findChain, tokensForChain } from '@ghostpay/chain-adapters';
import { openFragment, type ParsedInvoice } from '@ghostpay/invoice-schema';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { CopyButton, Field, Notice, downloadText, Mono } from './Common';
import { QrFrame } from './QrFrame';
import { ContextHelp } from './ContextHelp';
import { formatUnits } from '../lib/format';
import { useEffectiveProfile, type BuildProfile } from '../lib/buildProfile';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import { makeQr } from '../lib/qr';
import { usePrintTarget } from '../lib/usePrintTarget';
import { LocalizedTypeError, UserFacingError, captureUserMessage, displayMessage, type DisplayMessage } from '../lib/errors';
import type { Translator } from '../i18n/translator';
import { checkpointKeyId, type ScanMatch } from '../lib/scanClient';
import { createCurrentReconciliationVault } from '../lib/reconciliationVault';
import { captureSessionGuard, getSessionPublic, withViewingAndSigningKey } from '../lib/session';
import { bindReceiptToInvoice, MAX_RECEIPT_INVOICE_BYTES, receiptBindingForInvoice, receiptInvoiceFragment, receiptJson, signReceipt, validateReceiptPayload, type ReceiptInvoiceBinding, type SignedReceipt } from '../lib/receipts';

export interface ReceiptPanelProps {
  readonly match: ScanMatch;
  /** Key captured when this scan started; hidden after the active seller keys change. */
  readonly sellerSignerPublicKey: string;
  /** Build profile; defaults to the shell/compile-time profile (lean if either is lean). Lean refuses receipts that are not bound to a validated invoice. */
  readonly profile?: BuildProfile;
  /** Space-separated ids of enclosing match-card labels (position and summary) used to keep repeated button names unique. */
  readonly labelContextId?: string;
}

// openFragment's production KDF has no abort signal. Keep one permit across panels and unmounts until it settles.
let invoiceValidationInFlight = false;

const ARCHIVE_LABELS = { idle: 'receipt.archive', busy: 'receipt.archiving', done: 'receipt.archived' } as const;

function issueTime(seconds: number, tr: Translator): ReactNode {
  // A signed receipt can contain a safe integer outside the range of Date (P12F-019).
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return 'invalid time';
  return <time dateTime={date.toISOString()}>{tr.date(date, { dateStyle: 'medium', timeStyle: 'long', timeZone: 'UTC' })}</time>;
}

function amountLabel(match: ScanMatch, t: Translator['t']): string {
  const metadata = match.metadata;
  if (metadata === undefined) return t('receipt.amount.unavailable');
  if (metadata.kind === 'native') return `${formatUnits(metadata.netAmount, 18)} ${findChain(match.chainId)?.nativeSymbol ?? t('receipt.amount.native')}`;
  const token = tokensForChain(match.chainId).find((t) => t.address.toLowerCase() === metadata.token.toLowerCase());
  return token === undefined
    ? t('receipt.amount.base', { amount: metadata.netAmount.toString(), token: metadata.token })
    : `${formatUnits(metadata.netAmount, token.decimals)} ${token.symbol}`;
}

/** Creates and displays a local signed attestation from immutable verified scan fields. */
export function ReceiptPanel(props: ReceiptPanelProps): ReactNode {
  const tr = useI18nOptional() ?? SOURCE_TRANSLATOR;
  const trRef = useRef(tr);
  trRef.current = tr;
  const t: Translator['t'] = (key, values) => trRef.current.t(key, values);
  const controlId = useId();
  const contextIds = props.labelContextId?.trim();
  const named = (ownId: string): string | undefined =>
    contextIds === undefined || contextIds === '' ? undefined : `${ownId} ${contextIds}`;
  const lean = useEffectiveProfile(props.profile) === 'lean';
  const { printRef, print } = usePrintTarget();
  const [invoiceDigest, setInvoiceDigest] = useState('');
  const [receipt, setReceipt] = useState<SignedReceipt | undefined>(undefined);
  const [showReceiptQr, setShowReceiptQr] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const [error, setErrorMessage] = useState<DisplayMessage | undefined>(undefined);
  const setError = (cause: unknown): void => { setErrorMessage(cause === undefined ? undefined : captureUserMessage(cause)); };
  const [archive, setArchive] = useState<'idle' | 'busy' | 'done'>('idle');
  const [invoiceInput, setInvoiceInput] = useState('');
  const [invoicePassphrase, setInvoicePassphrase] = useState('');
  const [invoiceConsent, setInvoiceConsent] = useState(false);
  const [signConsent, setSignConsent] = useState(false);
  const [invoiceBusy, setInvoiceBusy] = useState(false);
  const [receiptBound, setReceiptBound] = useState(false);
  const [boundInvoice, setBoundInvoice] = useState<{ readonly parsed: ParsedInvoice; readonly binding: ReceiptInvoiceBinding; readonly guard: () => void; readonly identity: string } | undefined>(undefined);
  const invoiceRevision = useRef(0);
  const mounted = useRef(true);
  const generation = useRef(0);
  // Archive writes are immutable and may outlive the currently displayed receipt.
  const archiveWriteInFlight = useRef(false);
  const [archivePending, setArchivePending] = useState(false);
  const signInFlight = useRef(false);
  const [signingPending, setSigningPending] = useState(false);
  const [vaultCheckNotice, setVaultCheckNotice] = useState<'checked' | 'unreadable' | undefined>(undefined);
  const invoiceInputRef = useRef<HTMLTextAreaElement | null>(null);
  const validateButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreInvoiceFocus = (): void => {
    if (invoiceInputRef.current !== null && !invoiceInputRef.current.disabled) {
      invoiceInputRef.current.focus();
    } else if (validateButtonRef.current !== null && !validateButtonRef.current.disabled) {
      validateButtonRef.current.focus();
    }
  };
  const match = props.match;
  const txHash = match.announcement.transactionHash;
  const matchIdentity = JSON.stringify([
    match.chainId,
    match.announcement.id,
    txHash ?? null,
    match.stealthAddress,
    match.metadata?.kind ?? null,
    match.metadata?.token ?? null,
    match.metadata?.netAmount.toString() ?? null,
    match.receipt,
    match.viaRouter,
    match.announcement.ephemeralPublicKey,
    match.announcement.metadata,
    match.announcement.blockTimestamp ?? null,
  ]);
  const currentIdentity = useRef('');
  currentIdentity.current = `${matchIdentity}|${props.sellerSignerPublicKey}`;
  useEffect(() => {
    setInvoiceDigest('');
    setReceipt(undefined);
    setVaultCheckNotice(undefined);
    setShowReceiptQr(false);
    setDownloadFailed(false);
    setError(undefined);
    setArchive('idle');
    setInvoiceInput('');
    setInvoicePassphrase('');
    setInvoiceConsent(false);
    setSignConsent(false);
    setBoundInvoice(undefined);
    setReceiptBound(false);
    invoiceRevision.current++;
    generation.current++;
  }, [matchIdentity, props.sellerSignerPublicKey]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current++; invoiceRevision.current++; };
  }, []);
  const signerStillCurrent = getSessionPublic()?.signerPublicKey === props.sellerSignerPublicKey;
  const eligible = match.receipt === 'verified' && match.metadata !== undefined && signerStillCurrent;
  const chainName = findChain(match.chainId)?.name ?? t('receipt.chain.unknown', { id: String(match.chainId) });

  const invalidateArchive = (): void => {
    // A completion for an earlier signed receipt must never mark the next receipt archived.
    generation.current++;
    setArchive('idle');
  };

  const invalidateInvoice = (): void => {
    invoiceRevision.current++;
    invalidateArchive();
    setBoundInvoice(undefined);
    setInvoiceDigest('');
    setSignConsent(false);
    setReceipt(undefined);
    setReceiptBound(false);
    setVaultCheckNotice(undefined);
    setShowReceiptQr(false);
    setDownloadFailed(false);
    setError(undefined);
  };

  const loadInvoice = (readText: () => Promise<string>, size?: number): void => {
    setError(undefined);
    if (!eligible || !invoiceConsent) {
      setError(new UserFacingError({ key: 'receipt.error.consent' }));
      return;
    }
    if (invoiceValidationInFlight) {
      setError(new UserFacingError({ key: 'receipt.error.busy' }));
      return;
    }
    let guard: () => void;
    try { guard = captureSessionGuard(); } catch (e) { setError(e ?? new Error()); return; }
    const revision = ++invoiceRevision.current;
    const identity = currentIdentity.current;
    const passphrase = invoicePassphrase;
    invoiceValidationInFlight = true;
    invalidateArchive();
    setBoundInvoice(undefined);
    setInvoiceDigest('');
    setSignConsent(false);
    setInvoiceBusy(true);
    setReceipt(undefined);
    setReceiptBound(false);
    setShowReceiptQr(false);
    const current = (): boolean => invoiceRevision.current === revision && currentIdentity.current === identity;
    void (async () => {
      if (size !== undefined && size > MAX_RECEIPT_INVOICE_BYTES) throw new UserFacingError({ key: 'receipt.error.invoiceLarge' });
      const text = await readText();
      if (!current()) return;
      guard();
      const opened = await openFragment(receiptInvoiceFragment(text), passphrase === '' ? {} : { passphrase });
      if (!current()) return;
      guard();
      if (opened.status !== 'ok') throw new UserFacingError({ key: 'receipt.error.passphrase' });
      const session = getSessionPublic();
      if (session === undefined) throw new UserFacingError({ key: 'receipt.error.keysUnavailable' });
      const binding = withViewingAndSigningKey((secrets) => receiptBindingForInvoice(opened.parsed, match, session.signerPublicKey, secrets.keys));
      guard();
      if (!current()) return;
      setBoundInvoice({ parsed: opened.parsed, binding, guard, identity });
      setInvoiceDigest(binding.invoiceDigest);
    })().catch((e: unknown) => {
      if (current()) setError(e ?? new Error());
    }).finally(() => {
      invoiceValidationInFlight = false;
      if (mounted.current) {
        if (cancelButtonRef.current !== null && document.activeElement === cancelButtonRef.current) {
          restoreInvoiceFocus();
        }
        setInvoiceBusy(false);
        if (current()) setInvoicePassphrase('');
      }
    });
  };

  const createReceipt = (): void => {
    if (signInFlight.current) return;
    setError(undefined);
    setVaultCheckNotice(undefined);
    let expectedIdentity: string;
    let expectedBound: typeof boundInvoice;
    let expectedInvoiceRevision: number;
    let metadata: NonNullable<ScanMatch['metadata']>;
    let txHashNow: string;
    let digest: string;
    let targetDigest: string;
    let sessionAtStart: ReturnType<typeof getSessionPublic>;
    let guardSession: ReturnType<typeof captureSessionGuard>;
    let sellerKeyId: string;
    try {
      if (!eligible || txHash === undefined || match.metadata === undefined) throw new UserFacingError({ key: 'receipt.error.ineligible' });
      if (lean && boundInvoice === undefined) throw new UserFacingError({ key: 'receipt.lean.refused' });
      sessionAtStart = getSessionPublic();
      if (sessionAtStart?.signerPublicKey !== props.sellerSignerPublicKey) throw new UserFacingError({ key: 'receipt.error.keysChanged' });
      guardSession = captureSessionGuard();
      if (boundInvoice !== undefined) {
        if (!signConsent) throw new UserFacingError({ key: 'receipt.error.signConsent' });
        if (boundInvoice.identity !== currentIdentity.current) throw new UserFacingError({ key: 'receipt.error.scanChanged' });
        boundInvoice.guard();
      }
      metadata = match.metadata;
      txHashNow = txHash;
      digest = invoiceDigest.trim().toLowerCase();
      targetDigest = (boundInvoice === undefined ? digest : boundInvoice.binding.invoiceDigest).toLowerCase();
      if (boundInvoice === undefined) {
        validateReceiptPayload({
          version: 1,
          invoiceDigest: digest,
          chainId: match.chainId,
          txHash: txHashNow.toLowerCase(),
          stealthAddress: match.stealthAddress.toLowerCase(),
          asset: metadata.kind === 'native' ? 'native' : metadata.token.toLowerCase(),
          amountMinorUnits: metadata.netAmount.toString(),
          issuedAt: Math.floor(Date.now() / 1000),
          signerPublicKey: sessionAtStart.signerPublicKey,
        });
      }
      expectedIdentity = currentIdentity.current;
      expectedBound = boundInvoice;
      expectedInvoiceRevision = invoiceRevision.current;
      sellerKeyId = checkpointKeyId(sessionAtStart.spendingPublicKey, sessionAtStart.viewingPublicKey);
    } catch (e) {
      setError(e ?? new Error());
      return;
    }

    signInFlight.current = true;
    setSigningPending(true);
    void (async () => {
      try {
        let checkStatus: 'checked' | 'unreadable' = 'checked';
        let conflict = false;
        let vault: Awaited<ReturnType<typeof createCurrentReconciliationVault>> | undefined;
        try {
          vault = await createCurrentReconciliationVault(match.chainId, sellerKeyId);
          const state = await vault.readState();
          conflict = state.records.some((record) =>
            record.sellerKeyId === sellerKeyId &&
            record.chainId === match.chainId &&
            record.transactionHash.toLowerCase() === txHashNow.toLowerCase() &&
            record.stealthAddress.toLowerCase() === match.stealthAddress.toLowerCase() &&
            record.invoiceDigest !== undefined &&
            record.evidenceStatus !== 'invalidated-after-reorg' &&
            record.invoiceDigest.toLowerCase() !== targetDigest,
          );
        } catch {
          checkStatus = 'unreadable';
        } finally {
          vault?.lock();
        }
        if (!mounted.current || expectedIdentity !== currentIdentity.current) return;
        if (expectedInvoiceRevision !== invoiceRevision.current) throw new UserFacingError({ key: 'receipt.error.scanChanged' });
        if (expectedBound !== undefined) expectedBound.guard();
        try {
          guardSession();
        } catch {
          throw new UserFacingError({ key: 'receipt.error.keysChanged' });
        }
        const sessionNow = getSessionPublic();
        if (
          sessionNow === undefined ||
          sessionNow.signerPublicKey !== props.sellerSignerPublicKey ||
          checkpointKeyId(sessionNow.spendingPublicKey, sessionNow.viewingPublicKey) !== sellerKeyId
        ) {
          throw new UserFacingError({ key: 'receipt.error.keysChanged' });
        }
        if (conflict) throw new UserFacingError({ key: 'receipt.error.paymentBoundElsewhere' });
        const created = withViewingAndSigningKey((secrets) => {
          const session = getSessionPublic();
          if (session?.signerPublicKey !== props.sellerSignerPublicKey) throw new UserFacingError({ key: 'receipt.error.keysChanged' });
          const binding = expectedBound === undefined ? undefined : receiptBindingForInvoice(expectedBound.parsed, match, session.signerPublicKey, secrets.keys);
          const signed = signReceipt({
            invoiceDigest: binding?.invoiceDigest ?? digest,
            chainId: match.chainId,
            txHash: txHashNow.toLowerCase(),
            stealthAddress: match.stealthAddress.toLowerCase(),
            asset: metadata.kind === 'native' ? 'native' : metadata.token.toLowerCase(),
            amountMinorUnits: metadata.netAmount.toString(),
            issuedAt: Math.floor(Date.now() / 1000),
          }, secrets.signingKey);
          if (binding !== undefined) bindReceiptToInvoice(signed, binding);
          return signed;
        });
        if (!mounted.current || expectedIdentity !== currentIdentity.current) return;
        invalidateArchive();
        setReceipt(created);
        setReceiptBound(expectedBound !== undefined);
        setVaultCheckNotice(checkStatus);
        setShowReceiptQr(false);
      } catch (e) {
        if (mounted.current && expectedIdentity === currentIdentity.current) setError(e ?? new Error());
      } finally {
        signInFlight.current = false;
        if (mounted.current) setSigningPending(false);
      }
    })();
  };

  /** Opt-in encrypted archive of a receipt this seller just issued. The archive is never payment evidence. */
  const archiveReceipt = (): void => {
    // Do not run simultaneous writes to the same encrypted reconciliation vault.
    if (archive !== 'idle' || archiveWriteInFlight.current) return;
    const session = getSessionPublic();
    if (receipt === undefined || session === undefined || session.signerPublicKey !== receipt.signerPublicKey) {
      setError(new UserFacingError({ key: 'receipt.error.archiveKeys' }));
      return;
    }
    const current = ++generation.current;
    archiveWriteInFlight.current = true;
    setArchivePending(true);
    setArchive('busy');
    setError(undefined);
    void (async () => {
      const vault = await createCurrentReconciliationVault(receipt.chainId, checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey));
      try {
        await vault.archiveReceipt(receipt);
      } finally {
        vault.lock();
      }
    })().then(
      () => { if (generation.current === current) setArchive('done'); },
      (e: unknown) => {
        if (generation.current !== current) return;
        setArchive('idle');
        setError(e instanceof UserFacingError || e instanceof LocalizedTypeError ? e : new UserFacingError({ key: 'receipt.error.archiveFailed' }));
      },
    ).finally(() => {
      archiveWriteInFlight.current = false;
      if (mounted.current) setArchivePending(false);
    });
  };

  const receiptText = receipt === undefined ? undefined : receiptJson(receipt);
  const toggleQr = (): void => {
    if (showReceiptQr) {
      setShowReceiptQr(false);
      return;
    }
    if (receiptText === undefined) return;
    try {
      // Check the actual payload before rendering/exporting it as a QR. The JSON remains available if it does not fit.
      makeQr(receiptText);
      setShowReceiptQr(true);
      setError(undefined);
    } catch {
      setShowReceiptQr(false);
      setError(new UserFacingError({ key: 'receipt.error.qrLarge' }));
    }
  };

  const archiveLabel = archive === 'idle' && archivePending ? 'receipt.archiveWaiting' : ARCHIVE_LABELS[archive];
  const sectionLabelledBy = named(`${controlId}-heading`);
  return (
    <section className="receipt-panel" aria-labelledby={sectionLabelledBy} aria-label={sectionLabelledBy === undefined ? t('receipt.title') : undefined}>
      <h4 id={`${controlId}-heading`}>{t('receipt.title')}</h4>
      <p className="hint">{t('receipt.intro')} {boundInvoice === undefined ? (lean ? t('receipt.lean.hint') : t('receipt.manualHint')) : t('receipt.boundHint')}</p>
      {!signerStillCurrent && <Notice kind="warn">{t('receipt.keysChanged')}</Notice>}
      {match.receipt !== 'verified' && <Notice kind="warn">{t('receipt.verifiedOnly')}</Notice>}
      {match.metadata === undefined && <Notice kind="warn">{t('receipt.metadataMissing')}</Notice>}
      {txHash === undefined ? (
        <>
          <Notice kind="info">{t('receipt.hashMissing')}</Notice>
          <button type="button" id={`${controlId}-sign`} aria-labelledby={named(`${controlId}-sign`)} className="btn btn-primary" disabled>{t('receipt.sign')}</button>
        </>
      ) : (
        <>
          <dl className="details receipt-facts">
            <dt>{t('receipt.network')}</dt><dd>{t('receipt.chain.named', { name: chainName, id: String(match.chainId) })}</dd>
            <dt>{t('receipt.transaction')}</dt><dd><Mono>{txHash}</Mono></dd>
            <dt>{t('receipt.recipient')}</dt><dd><Mono>{match.stealthAddress}</Mono></dd>
            <dt>{t('receipt.assetAmount')}</dt><dd>{t('receipt.amount.summary', { amount: amountLabel(match, t), units: match.metadata?.netAmount.toString() ?? t('receipt.amount.missing') })}</dd>
          </dl>
          <h5>{t('receipt.bindHeading')}</h5>
          <p className="hint">{t('receipt.bindHint')}</p>
          <Field label={t('receipt.invoiceLink')}>
            {(id) => <textarea ref={invoiceInputRef} spellCheck={false} id={id} dir="ltr" rows={3} autoComplete="off" value={invoiceInput} onChange={(e) => { invalidateInvoice(); setInvoiceInput(e.target.value); setInvoicePassphrase(''); }} disabled={!eligible || signingPending} />}
          </Field>
          <Field label={t('receipt.passphrase')}>
            {(id) => <input id={id} type="password" autoComplete="off" value={invoicePassphrase} onChange={(e) => { invalidateInvoice(); setInvoicePassphrase(e.target.value); }} disabled={!eligible || signingPending} />}
          </Field>
          <label className="check"><input type="checkbox" checked={invoiceConsent} onChange={(e) => { invalidateInvoice(); setInvoiceConsent(e.target.checked); }} disabled={!eligible || signingPending} /> {t('receipt.openConsent')}</label>
          <div className="actions">
            <button ref={validateButtonRef} type="button" id={`${controlId}-validate`} aria-labelledby={named(`${controlId}-validate`)} aria-busy={invoiceBusy || undefined} className="btn" disabled={!eligible || !invoiceConsent || invoiceBusy || signingPending || invoiceInput.trim() === ''} onClick={() => { loadInvoice(() => Promise.resolve(invoiceInput)); }}>{t('receipt.validate')}</button>
            {invoiceBusy && <button ref={cancelButtonRef} type="button" id={`${controlId}-cancel`} aria-labelledby={named(`${controlId}-cancel`)} className="btn" onClick={() => { invalidateInvoice(); setInvoicePassphrase(''); restoreInvoiceFocus(); }}>{t('receipt.cancel')}</button>}
          </div>
          <Field label={t('receipt.invoiceFile')} hint={t('receipt.invoiceFileHint')} help={{ label: t('help.about', { control: t('receipt.invoiceFile') }), text: t('help.receiptInvoiceFile') }}>
            {(id, describedBy) => <input id={id} aria-describedby={describedBy} type="file" accept="text/plain,.txt" disabled={!eligible || !invoiceConsent || invoiceBusy || signingPending} onChange={(e) => { const file = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (file !== undefined) loadInvoice(() => file.text(), file.size); }} />}
          </Field>
          {boundInvoice === undefined ? (lean ? null : (
            <Field label={t('receipt.manualDigest')} hint={t('receipt.manualDigestHint')}>
              {(id, describedBy) => <input id={id} aria-describedby={describedBy} dir="ltr" className="mono" inputMode="text" autoComplete="off" value={invoiceDigest} onChange={(e) => { invalidateInvoice(); setInvoiceDigest(e.target.value); }} disabled={!eligible || receipt !== undefined || signingPending} placeholder="0x…" />}
            </Field>
          )) : (
            <>
              <Notice kind="ok">{t('receipt.validated')}</Notice>
              <dl className="details"><dt>{t('receipt.validatedDigest')}</dt><dd><Mono>{boundInvoice.binding.invoiceDigest}</Mono></dd><dt>{t('receipt.invoiceSigner')}</dt><dd><Mono>{boundInvoice.binding.invoiceSignerPublicKey}</Mono></dd></dl>
              <label className="check"><input type="checkbox" checked={signConsent} onChange={(e) => { setSignConsent(e.target.checked); }} disabled={receipt !== undefined || signingPending} /> {t('receipt.signConsent')}</label>
              <p><button type="button" id={`${controlId}-clear`} aria-labelledby={named(`${controlId}-clear`)} className="btn" disabled={signingPending} onClick={() => { invalidateInvoice(); setInvoiceDigest(''); restoreInvoiceFocus(); }}>{t('receipt.clearBinding')}</button></p>
            </>
          )}
          <div className="actions">
            <button type="button" id={`${controlId}-sign`} aria-labelledby={named(`${controlId}-sign`)} aria-busy={signingPending || undefined} className="btn btn-primary" onClick={createReceipt} disabled={!eligible || txHash === undefined || receipt !== undefined || invoiceBusy || signingPending || (boundInvoice !== undefined && !signConsent)}>{t('receipt.sign')}</button>
          </div>
          {error !== undefined && <Notice kind="error">{displayMessage(error, t)}</Notice>}
          {receipt !== undefined && (
            <article ref={printRef} className="receipt-print">
              <h5>{t('receipt.paymentHeading')}</h5>
              <p className="hint">{t('receipt.attestation')}</p>
              {vaultCheckNotice !== undefined && (
                <Notice kind={vaultCheckNotice === 'checked' ? 'info' : 'warn'}>
                  {t(vaultCheckNotice === 'checked' ? 'receipt.notice.vaultChecked' : 'receipt.notice.vaultCheckUnavailable')}
                </Notice>
              )}
              <dl className="details receipt-facts">
                <dt>{t('receipt.network')}</dt><dd>{t('receipt.chain.named', { name: chainName, id: String(receipt.chainId) })}</dd>
                <dt>{t('receipt.transaction')}</dt><dd><Mono>{receipt.txHash}</Mono></dd>
                <dt>{t('receipt.recipient')}</dt><dd><Mono>{receipt.stealthAddress}</Mono></dd>
                <dt>{t('receipt.assetAmount')}</dt><dd>{t('receipt.amount.summary', { amount: amountLabel(match, t), units: receipt.amountMinorUnits })}</dd>
                <dt>{t('receipt.digest')}</dt><dd><Mono>{receipt.invoiceDigest}</Mono> {receiptBound ? t('receipt.matched') : t('receipt.unmatched')}</dd>
                <dt>{t('receipt.issued')}</dt><dd>{issueTime(receipt.issuedAt, tr)}</dd>
                <dt>{t('receipt.signerKey')}</dt><dd><Mono>{receipt.signerPublicKey}</Mono></dd>
              </dl>
              <Field label={t('receipt.json')}>{(id) => <textarea spellCheck={false} id={id} dir="ltr" className="mono receipt-json" readOnly rows={8} value={receiptText ?? ''} onFocus={(e) => { e.currentTarget.select(); }} />}</Field>
              {/* print.css hides .receipt-actions, so this note to the seller stays off the printed receipt. */}
              <div className="receipt-actions">
                <Notice kind="warn">{t('receipt.shareWarning')}</Notice>
                <div className="actions">
                  <CopyButton id={`${controlId}-copy`} ariaLabelledBy={named(`${controlId}-copy`)} text={receiptText ?? ''} label={t('receipt.copy')} />
                  <button
                    type="button"
                    id={`${controlId}-download`}
                    aria-labelledby={named(`${controlId}-download`)}
                    className="btn"
                    onClick={() => {
                      setDownloadFailed(false);
                      try {
                        downloadText('ghostpay-receipt.json', receiptText ?? '', 'application/json');
                      } catch {
                        setDownloadFailed(true);
                      }
                    }}
                  >
                    {t('receipt.download')}
                  </button>
                  <button type="button" id={`${controlId}-qr`} aria-labelledby={named(`${controlId}-qr`)} className="btn"
                    aria-expanded={showReceiptQr} aria-controls={`${controlId}-proof`} onClick={toggleQr}>
                    {showReceiptQr ? t('receipt.hideQr') : t('receipt.showQr')}
                  </button>
                  <button type="button" id={`${controlId}-print`} aria-labelledby={named(`${controlId}-print`)} className="btn" onClick={() => { print(); }}>{t('receipt.print')}</button>
                  <button type="button" id={`${controlId}-archive`} aria-labelledby={named(`${controlId}-archive`)} aria-busy={archive === 'busy' || archivePending || undefined} className="btn" aria-live="polite" onClick={archiveReceipt} disabled={archive !== 'idle' || archivePending}>
                    {t(archiveLabel)}
                  </button>
                </div>
              </div>
              {downloadFailed && <Notice kind="error">{t('receipt.downloadFailed')}</Notice>}
              <p className="hint">{t('receipt.archiveHint')}</p>
              <p className="hint">{t('receipt.qrHint')}</p>
              <ContextHelp label={t('help.about', { control: t('receipt.showQr') })}>{t('help.receiptQr')}</ContextHelp>
              <div id={`${controlId}-proof`} hidden={!showReceiptQr}>
                {showReceiptQr && receiptText !== undefined && <QrFrame kind="proof" text={receiptText} caption={t('receipt.qrCaption')} />}
              </div>
            </article>
          )}
        </>
      )}
    </section>
  );
}

// i18n-use: receipt.archive receipt.archiving receipt.archived receipt.archiveWaiting
// i18n-use: receipt.error.archiveFailed receipt.error.consent receipt.error.busy receipt.error.invoiceLarge receipt.error.passphrase receipt.error.keysUnavailable receipt.error.ineligible receipt.lean.refused receipt.error.signConsent receipt.error.scanChanged receipt.error.keysChanged receipt.error.archiveKeys receipt.error.paymentBoundElsewhere receipt.notice.vaultChecked receipt.notice.vaultCheckUnavailable receipt.error.qrLarge
