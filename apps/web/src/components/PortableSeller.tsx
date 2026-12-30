import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { BACKUP_INVENTORY_LIMITS, keystoreTextFromRecoveryFile, type VerifiedRecoveryBundle } from '@ghostpay/ux-vault/portable';
import { createFailureMessage, readSweepJournalState } from '../lib/backupInventory';
import { displayMessage, type DisplayMessage } from '../lib/errors';
import { packageSellerFiles, previewSellerBundle, readSellerBundle, recoveryDeployments } from '../lib/portableSeller';
import { downloadText, Field, Mono, Notice } from './Common';
import { SensitiveContent } from './SensitiveContent';
import { newPassphraseProblem, useExportOperation, useExportT } from './StealthExportCommon';

interface Props {
  readonly importing: boolean;
  readonly load?: (text: string, password: string) => void;
  readonly cancel: () => void;
}

/** Preview lives only in this panel. The existing seller import owns the single
 * session change, including decryption, revision checks, focus and cancellation. */
export function PortableSeller(props: Props): ReactNode {
  const t = useExportT();
  const titleId = useId();
  const details = useRef<HTMLDetailsElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const pass = useRef<HTMLInputElement>(null);
  const repeat = useRef<HTMLInputElement>(null);
  const temporary = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const pendingPreviewFocus = useRef(false);
  const [open, setOpen] = useState(false);
  const [packing, setPacking] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [bundle, setBundle] = useState<string>();
  const [preview, setPreview] = useState<VerifiedRecoveryBundle>();
  const [busy, setBusy] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const [sweepsLeftOut, setSweepsLeftOut] = useState(false);
  const [error, setError] = useState<DisplayMessage>();
  const clearPasswords = (): void => {
    if (pass.current) pass.current.value = '';
    if (repeat.current) repeat.current.value = '';
  };
  const reset = (): void => {
    pendingPreviewFocus.current = false;
    form.current?.reset();
    setFiles([]); setBundle(undefined); setPreview(undefined);
    setBusy(false); setDownloaded(false); setSweepsLeftOut(false); setError(undefined);
  };
  const operation = useExportOperation(reset);
  const clear = (): void => { props.cancel(); operation.stop(); reset(); };
  const active = busy || props.importing;

  // Move focus to the preview region when user-initiated preview verification mounts it and unmounts the Preview button.
  useEffect(() => {
    if (!pendingPreviewFocus.current || !preview?.bundle.artifacts) return;
    pendingPreviewFocus.current = false;
    previewRef.current?.focus();
  }, [preview]);

  const run = (action: (signal: AbortSignal) => Promise<() => void>, failure: (e: unknown) => DisplayMessage): void => {
    const controller = operation.start();
    setBusy(true); setError(undefined); setDownloaded(false);
    void action(controller.signal).then(apply => {
      if (operation.current(controller) && details.current?.open) apply();
    }).catch((e: unknown) => {
      if (operation.current(controller)) setError(failure(e));
    }).finally(() => { if (operation.current(controller)) setBusy(false); });
  };

  const save = (download: () => void): void => {
    setError(undefined); setDownloaded(false);
    try { download(); setDownloaded(true); }
    catch { setError({ key: 'stealthExport.downloadBlocked' }); }
  };

  // The independent reader checks names as well as bytes. Keep browser history neutral
  // and only show a library-generated name when the authenticated artifact agrees.
  const nameHint = (original: string, fixed: string, libraryName?: string): ReactNode => {
    if (original === fixed) return null;
    return <p className="hint">{original === libraryName
      ? <>{t('portableSeller.verifyName')} <Mono>{libraryName}</Mono></>
      : t('portableSeller.customName')}</p>;
  };

  const select = (input: HTMLInputElement): void => {
    const chosen = input.files;
    if (!chosen?.length || active) return;
    const maximum = packing ? BACKUP_INVENTORY_LIMITS.maxEntries : 1;
    if (chosen.length + files.length > maximum) {
      // Refuse the whole selection without changing the user's temporary-session policy.
      clearPasswords();
      setFiles([]); setBundle(undefined); setDownloaded(false);
      setError({ key: 'backupInventory.tooMany', values: { maximum } });
    } else if (packing) {
      setError(undefined); setDownloaded(false);
      setFiles([...files, ...Array.from(chosen)]);
    } else {
      const file = chosen[0]!;
      reset();
      run(async signal => {
        const json = await readSellerBundle(file, signal);
        return () => { setBundle(json); };
      }, () => ({ key: 'portableSeller.invalid' }));
    }
    input.value = '';
  };

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (active || !details.current?.open) return;
    const secret = pass.current?.value ?? '';
    const pass2 = repeat.current?.value ?? '';
    const ephemeral = temporary.current?.checked === true;
    clearPasswords();
    setError(undefined); setDownloaded(false);
    if (packing) {
      const problem = newPassphraseProblem({ pass: secret, pass2, suggested: undefined });
      if (problem) { setError(problem); return; }
      run(async signal => {
        const json = await packageSellerFiles(files, secret, ephemeral, signal);
        // The bundle has no place for sweep records. Say so unless there is positively nothing pending.
        const sweeps = await readSweepJournalState();
        return () => {
          setSweepsLeftOut(!sweeps.readable || sweeps.unresolved);
          save(() => { downloadText('ghostpay-recovery-bundle.json', json, 'application/json'); });
        };
      }, createFailureMessage);
    } else if (preview?.bundle.artifacts.keystore) {
      props.load?.(keystoreTextFromRecoveryFile(preview.bundle.artifacts.keystore.payload), secret);
    } else if (bundle) {
      run(async () => {
        const checked = await previewSellerBundle(bundle, secret);
        return () => { pendingPreviewFocus.current = true; setPreview(checked); setBundle(undefined); };
      }, () => ({ key: 'backupInventory.checkFailed' }));
    }
  };

  const artifacts = preview?.bundle.artifacts;
  const canPack = useMemo(() => open && recoveryDeployments().length > 0, [open]);
  return <details className="panel" role="group" aria-labelledby={titleId} ref={details} onToggle={e => {
    setOpen(e.currentTarget.open);
    if (!e.currentTarget.open) clear();
  }}>
    <summary id={titleId}>{t('portableSeller.title')}</summary>
    {open && <>
      <p>{t('portableSeller.intro')}</p>
      <div className="actions">
        <button type="button" className="btn" aria-pressed={!packing} disabled={active} onClick={() => { clear(); setPacking(false); }}>{t('portableSeller.open')}</button>
        <button type="button" className="btn" aria-pressed={packing} disabled={active || !canPack} onClick={() => { clear(); setPacking(true); }}>{t('portableSeller.pack')}</button>
      </div>
      {!canPack && <p className="hint">{t('portableSeller.noDeployment')}</p>}
      <form ref={form} className="stack" autoComplete="off" onSubmit={submit}>
        {!preview && <>
          {packing && <Notice kind="warn">{t('portableSeller.privacy')}</Notice>}
          <Field label={packing ? t('portableSeller.files') : t('portableSeller.file')}>{id =>
            <input id={id} type="file" multiple={packing} disabled={active} onChange={e => { select(e.currentTarget); }} />}
          </Field>
          {files.length > 0 && <p role="status">{t('backupInventory.count', { count: files.length })}</p>}
          {packing && <label className="check"><input type="checkbox" disabled={active} ref={temporary} /> {t('backupInventory.temporary')}</label>}
          {(packing || bundle) && <>
            <Field label={t('backupInventory.passphrase')}>{id =>
              <input id={id} type="password" required disabled={active} ref={pass} autoComplete={packing ? 'new-password' : 'off'} />}
            </Field>
            {packing && <Field label={t('backupInventory.repeat')}>{id =>
              <input id={id} type="password" required disabled={active} ref={repeat} autoComplete="new-password" />}
            </Field>}
            <button className="btn btn-primary" type="submit" disabled={active || (packing && !files.length)} aria-busy={active || undefined}>
              {packing ? t('portableSeller.download') : t('portableSeller.preview')}
            </button>
          </>}
        </>}
        {preview && artifacts && <div ref={previewRef} tabIndex={-1} className="stack" role="region" aria-label={t('portableSeller.checked')}>
          <p role="status">{t('portableSeller.checked')}</p>
          <Notice kind="warn">{t('portableSeller.next')}</Notice>
          <SensitiveContent>
            <p className="mono"><bdi>{preview.sellerIdentity.metaAddress}</bdi></p>
            <div className="actions">
              <button type="button" className="btn" onClick={() => save(() => { downloadText('ghostpay-keystore.json', artifacts.keystore!.payload, 'application/json'); })}>{t('portableSeller.keys')}</button>
              <button type="button" className="btn" onClick={() => save(() => { downloadText('ghostpay-backup-inventory.json', artifacts.backupInventory!.payload, 'application/json'); })}>{t('backupInventory.download')}</button>
            </div>
            {nameHint(artifacts.keystore!.filename, 'ghostpay-keystore.json')}
            {preview.deployments.map(({ chainId }) => {
              const ledger = artifacts.reconciliationLedgers?.find(item => item.chainId === chainId);
              if (!ledger) return <p key={chainId}>{t('portableSeller.missingLedger', { chainId: String(chainId) })}</p>;
              return <div key={chainId}>
                <button type="button" className="btn" onClick={() => save(() => {
                  downloadText('ghostpay-reconciliation-encrypted.json', ledger.payload, 'application/json');
                })}>{t('portableSeller.ledger', { chainId: String(chainId) })}</button>
                {nameHint(ledger.filename, 'ghostpay-reconciliation-encrypted.json', `ghostpay-reconciliation-${chainId}.json`)}
              </div>;
            })}
            {artifacts.payerAttemptJournals?.map((item, index) => <div key={index}>
              <button type="button" className="btn" onClick={() => save(() => {
                downloadText('ghostpay-wallet-attempts.txt', item.payload, 'text/plain');
              })}>{t('portableSeller.journal', { index: index + 1 })}</button>
              {nameHint(item.filename, 'ghostpay-wallet-attempts.txt', `ghostpay-wallet-attempts-${index + 1}.txt`)}
            </div>) ?? <p>{t('portableSeller.missingJournal')}</p>}
          </SensitiveContent>
          {props.load ? <>
            <Field label={t('portableSeller.password')}>{id =>
              <input id={id} type="password" autoComplete="off" ref={pass} required disabled={active} />}
            </Field>
            <button type="submit" className="btn btn-primary" disabled={active} aria-busy={active || undefined}>{t('portableSeller.load')}</button>
          </> : <p>{t('portableSeller.occupied')}</p>}
        </div>}
        <button type="button" className="btn" onClick={clear}>{props.importing ? t('sellerKeys.cancelKeystore') : t('backupInventory.clear')}</button>
        {active && <p role="status">{t('walletAttempts.backup.busy')}</p>}
        {downloaded && <p role="status">{t('portableSeller.saved')}</p>}
        {downloaded && sweepsLeftOut && <Notice kind="warn">{t('portableSeller.sweepsNotIncluded')}</Notice>}
        {error && <Notice kind="error">{displayMessage(error, t)}</Notice>}
      </form>
    </>}
  </details>;
}
// i18n-use: portableSeller.invalid
