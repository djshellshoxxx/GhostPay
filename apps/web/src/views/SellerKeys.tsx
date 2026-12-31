import { subscribeAppLock } from '../lib/appLock';
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { CopyButton, Field, Mono, Notice, SafeText, downloadText } from '../components/Common';
import { CameraImporter } from '../components/CameraImporter';
import { BrowserStorage } from '../components/BrowserStorage';
import { PortableSeller } from '../components/PortableSeller';
import { BackupInventory } from '../components/BackupInventory';
import { BackupChecklist, CHECKLIST_HEADING_ID, VERIFY_TARGET_ID } from '../components/BackupChecklist';
import { QrFrame } from '../components/QrFrame';
import { StealthExportMaster } from '../components/StealthExportMaster';
import { StealthExportRecovery } from '../components/StealthExportRecovery';
import { displayMessage, captureUserMessage, type DisplayMessage } from '../lib/errors';
import { GENERATED_PASSPHRASE_BITS, GENERATED_PASSPHRASE_WORDS, generatePassphrase, MAX_KEYSTORE_BYTES, passphraseProblemMessage, validateKeystoreEnvelope } from '../lib/keystore';
import { captureSessionVersionGuard, clearSession, exportKeystore, generateSession, getSessionBackup, getSessionPublic, importKeystore, importSession, isSessionSuspended, markKeystoreDownloaded, sessionHasExternalCopy, sessionHasStoredVault, subscribeSession, subscribeSessionBackup, verifyDownloadedBackup, waiveSessionBackup, type SessionPublic } from '../lib/session';
import { takeKeystoreImportRequest } from '../lib/keystoreImportRequest';
import { authorizeKeyExport, deleteEncryptedVault, loadedKeysRecoverable, readEncryptedVault, saveEncryptedVault, unlockEncryptedVault, VaultChangedError, vaultMetaAddress, VaultSavedForPreviousKeysError } from '../lib/keyVault';
import { useApp } from '../state';
import { multipartIfNeeded } from '../lib/qrMultipart';
import { SellerPairing, pairingChainIds } from './SellerPairing';
import { useSettingsValidation } from './useSettingsValidation';
import { SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import type { Translator } from '../i18n/translator';

interface VaultWrite { readonly kind: 'save' | 'delete' }

interface KeyOperation {
  readonly kind: 'export' | 'import' | 'unlock' | 'verify';
  readonly controller: AbortController;
}

/**
 * Stands in for `children` (the meta-address, an invoice form, a whole view) until the loaded keys have a verified
 * recoverable copy or the seller has explicitly typed the waiver (L1-01, GP-PAGES-02-R2). A keystore download alone
 * is unverified and must not unlock invoicing: every payment it invites may be lost if the tab closes without a backup.
 * When only the signing key generated at a hex import is unsaved, payments stay sweepable from that hex: `paymentsOnly`
 * children, which sign nothing, are shown, and the gate in front of the rest says that only the signing key is at stake
 * (C-R10). The app-wide backup banner above it offers "Back up now". `heading` keeps the title of a view it stands in for.
 */
export function BackupGate(props: { readonly children: ReactNode; readonly heading?: string; readonly paymentsOnly?: boolean }): ReactNode {
  const app = useApp();
  const i18n = useI18nOptional();
  const t = i18n?.t ?? SOURCE_TRANSLATOR.t;
  const backup = useSyncExternalStore(subscribeSessionBackup, getSessionBackup);
  const [typed, setTyped] = useState('');
  const headingId = useId();
  useEffect(() => { setTyped(''); }, [app.session]);
  if (backup === undefined || backup.verified || backup.waived || (backup.signerOnly && props.paymentsOnly === true)) return props.children;
  const phrase = t('backupGate.waiverPhrase');
  const gate = (
    <div className="panel">
      <Notice kind="warn" title={t('backupGate.title')}>{backup.signerOnly ? t('backupGate.signerOnly.body') : t('backupGate.body')}</Notice>
      <Field label={t('backupGate.waiverLabel', { phrase })}>{(id) => <input id={id} autoComplete="off" spellCheck={false} value={typed} onChange={(e) => { setTyped(e.target.value); }} />}</Field>
      <button type="button" className="btn" disabled={typed.trim().toLowerCase() !== phrase.toLowerCase()} onClick={() => { if (app.session !== undefined) waiveSessionBackup(app.session); }}>{t('backupGate.waive')}</button>
    </div>
  );
  return props.heading === undefined ? gate : (
    <section aria-labelledby={headingId}>
      <h2 id={headingId}>{props.heading}</h2>
      {gate}
    </section>
  );
}

// Repeated Enter must land on Cancel. Restore focus only after dismissal, once the trigger has remounted.
function useConfirmationFocus(open: boolean, dismiss: () => void, pending = false) {
  const description = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const returning = useRef(false);
  useLayoutEffect(() => {
    if (open) cancel.current?.focus();
    else if (returning.current) {
      returning.current = false;
      trigger.current?.focus();
    }
  }, [open]);
  const onCancel = (): void => {
    if (pending) return;
    returning.current = true;
    dismiss();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape' || event.defaultPrevented || pending) return;
    event.preventDefault();
    onCancel();
  };
  return { description, trigger, cancel, onCancel, onKeyDown };
}

/** The form whose action a message answers. Any other message is shown at the top. */
type OutcomePlace = 'hex' | 'import' | 'export' | 'vault' | 'unlock' | 'delete';
interface OutcomeMessage {
  readonly kind: 'ok' | 'error';
  readonly text: DisplayMessage;
  readonly at?: OutcomePlace;
  /** A change of the keys in memory. Spoken by this view's own status region, because that change retires the shell's. */
  readonly live?: boolean;
  /** The keys a `live` message is about; undefined after a wipe. */
  readonly session?: SessionPublic | undefined;
  /** Only true while its operation runs. */
  readonly progress?: boolean;
}

/** Sections whose answers can be shown at the top of the view. */
const ANSWERED_AT_TOP = 'section[aria-labelledby="vault-unlock-h"], section[aria-labelledby="stealth-open-h"]';

/** One outcome, brought into view when it is set: this page is several screens long. */
function Outcome({ message, children }: { readonly message: OutcomeMessage; readonly children: ReactNode }): ReactNode {
  const root = useRef<HTMLDivElement>(null);
  // Every submission sets a new message object, so the same refusal twice scrolls twice. jsdom has no scrollIntoView.
  useEffect(() => {
    const active = document.activeElement;
    // New keys that need a backup moved focus to the backup steps: stay there.
    if (active?.id === CHECKLIST_HEADING_ID) return;
    // A vault save or delete can finish while the seller types in another form: do not pull the page away from that field.
    const own = message.at === undefined ? active?.closest(ANSWERED_AT_TOP) : root.current?.closest('form, section.panel');
    if (message.live !== true && active?.matches('input, textarea, select') === true && own?.contains(active) !== true) return;
    root.current?.scrollIntoView?.({ block: 'nearest' });
  }, [message]);
  return <div ref={root}><Notice kind={message.kind}>{children}</Notice></div>;
}

export function SellerKeys(props: { readonly archive?: ReactNode } = {}): ReactNode {
  const app = useApp();
  const i18n = useI18nOptional();
  const translator = useRef(i18n?.t ?? SOURCE_TRANSLATOR.t);
  translator.current = i18n?.t ?? SOURCE_TRANSLATOR.t;
  const t: Translator['t'] = (key, values) => translator.current(key, values);
  const backup = useSyncExternalStore(subscribeSessionBackup, getSessionBackup);
  const suspended = useSyncExternalStore(subscribeSession, isSessionSuspended);
  const [message, setMessage] = useState<OutcomeMessage | undefined>(undefined);
  const [spend, setSpend] = useState('');
  const [view, setViewKey] = useState('');
  const [signing, setSigning] = useState('');
  // New passphrases start as a generated suggestion (L1-06), shown in clear only while untouched.
  const [suggestedPass, setSuggestedPass] = useState(generatePassphrase);
  const [pass, setPass] = useState(suggestedPass);
  const [pass2, setPass2] = useState('');
  const [importPass, setImportPass] = useState('');
  const [importText, setImportText] = useState<string | undefined>();
  // The controller owns its busy indication. Retiring it releases only cancellable work.
  const operation = useRef<KeyOperation | null>(null);
  const [pendingOperation, setPendingOperation] = useState<KeyOperation | null>(null);
  const busy = pendingOperation?.kind === 'export' || pendingOperation?.kind === 'import';
  const verifyBusy = pendingOperation?.kind === 'verify';
  const unlockBusy = pendingOperation?.kind === 'unlock';
  const mounted = useRef(false);
  const generation = useRef(0);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const viewHeading = useRef<HTMLHeadingElement | null>(null);
  const exportButton = useRef<HTMLButtonElement | null>(null);
  const [file, setFile] = useState<File | undefined>(undefined);
  const [backupQr, setBackupQr] = useState<string | undefined>(undefined);
  const [backupSmaller, setBackupSmaller] = useState(false);
  // "Verify backup" (GP-PAGES-02) retains its own file and passphrase across other form operations.
  const verifyFileInput = useRef<HTMLInputElement | null>(null);
  const verifyPassInput = useRef<HTMLInputElement | null>(null);
  const [verifyFile, setVerifyFile] = useState<File | undefined>(undefined);
  const [verifyPass, setVerifyPass] = useState('');
  // The panel's own outcome and stage: a stale or superseded verification never writes either.
  const [verifyResult, setVerifyResult] = useState<{ kind: 'error'; text: DisplayMessage } | { kind: 'ok' }>();
  const [verifyStage, setVerifyStage] = useState<'reading' | 'checking'>();
  const [vaultState, setVaultState] = useState<'checking' | 'empty' | 'saved' | 'unavailable'>('checking');
  // Public meta-address named by the saved vault, if it is a readable keystore.
  const [vaultMeta, setVaultMeta] = useState<string | undefined>(undefined);
  const [suggestedVaultPass, setSuggestedVaultPass] = useState(generatePassphrase);
  const [vaultSavePass, setVaultSavePass] = useState(suggestedVaultPass);
  const [vaultSavePass2, setVaultSavePass2] = useState('');
  const [vaultUnlockPass, setVaultUnlockPass] = useState('');
  // Durable save/delete writes outlive cancellation, form edits and session changes.
  const vaultWrite = useRef<VaultWrite | null>(null);
  const [pendingVaultWrite, setPendingVaultWrite] = useState<VaultWrite | null>(null);
  const vaultBusy = unlockBusy || pendingVaultWrite !== null;
  // Step-up passphrases of the vault the loaded keys are tied to (L1-02), and the delete confirmation's passphrase.
  const [exportStepUp, setExportStepUp] = useState('');
  const [saveStepUp, setSaveStepUp] = useState('');
  const [deletePass, setDeletePass] = useState('');
  const [deletePhrase, setDeletePhrase] = useState('');
  // Unlocking would replace keys that have no backup; set once the user asked to unlock anyway (L1-01).
  const [confirmReplace, setConfirmReplace] = useState(false);
  // Wiping would lose keys that have no backup; set once the user asked to wipe them anyway (C-R4).
  const [confirmWipe, setConfirmWipe] = useState(false);
  // The exact ciphertext shown when deletion was requested; Confirm deletes only this record. Never plaintext keys.
  const [deleteExpected, setDeleteExpected] = useState<string | undefined>(undefined);
  const confirmVaultDelete = deleteExpected !== undefined;
  const replacing = useConfirmationFocus(confirmReplace, () => { setConfirmReplace(false); });
  const wiping = useConfirmationFocus(confirmWipe, () => { setConfirmWipe(false); });
  const deleting = useConfirmationFocus(confirmVaultDelete, () => {
    setDeleteExpected(undefined);
    setDeletePass('');
    setDeletePhrase('');
    setMessage((shown) => (shown?.at === 'delete' ? undefined : shown));
  }, pendingVaultWrite?.kind === 'delete');
  // Missing hex keys are refused at their field, before any key operation.
  const hexValidation = useSettingsValidation();
  const unlockInput = useRef<HTMLInputElement>(null);

  // Read again for every key change: a saved vault for the keys loaded now arms their step-up (L1-02).
  useEffect(() => {
    let live = true;
    void readEncryptedVault().then(
      (saved) => { if (live) { setVaultState(saved === undefined ? 'empty' : 'saved'); setVaultMeta(saved === undefined ? undefined : vaultMetaAddress(saved)); } },
      () => { if (live) setVaultState('unavailable'); },
    );
    return () => { live = false; };
  }, [app.session]);

  const resetFilePicker = (): void => {
    if (fileInput.current !== null) fileInput.current.value = '';
  };
  const resetVerify = (): void => {
    if (verifyFileInput.current !== null) verifyFileInput.current.value = '';
    setVerifyFile(undefined); setVerifyPass(''); setVerifyResult(undefined); setVerifyStage(undefined);
  };
  const cancelVerify = (): void => {
    if (operation.current?.kind === 'verify') stopOperation();
    resetVerify();
  };
  const clearOperation = (): void => {
    const previous = operation.current;
    operation.current = null;
    if (mounted.current) {
      setPendingOperation(null);
      setMessage((shown) => (shown?.progress === true ? undefined : shown));
    }
    previous?.controller.abort();
  };
  const stopOperation = (): void => {
    generation.current += 1;
    clearOperation();
  };
  const clearImport = (): void => {
    stopOperation();
    setImportPass(''); setFile(undefined); setImportText(undefined); setVaultUnlockPass('');
  };
  const cancelImport = (): void => {
    clearImport();
    resetFilePicker();
  };
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; stopOperation(); };
  }, []);
  // Home's "Restore keys from a backup file" lands on the keystore import. It waits for the vault check, whose panel is
  // inserted above and would push the focused input out of view. The focus is deferred because the shell focuses the
  // page after a view change, and the ref keeps the request across StrictMode's repeated effect run.
  const importSection = useRef<HTMLDetailsElement>(null);
  const openImport = useRef(false);
  useEffect(() => {
    openImport.current ||= takeKeystoreImportRequest();
    if (!openImport.current || vaultState === 'checking') return;
    const timer = setTimeout(() => {
      openImport.current = false;
      const section = importSection.current;
      if (section === null) return;
      section.open = true;
      // Only from the page itself (the body, or the main region the shell focused): a slow check must not pull focus
      // away from a control the user has since moved to.
      if (document.activeElement?.contains(section) === true) fileInput.current?.focus();
    });
    return () => { clearTimeout(timer); };
  }, [vaultState]);
  const suggestPass = (): void => { const next = generatePassphrase(); setSuggestedPass(next); setPass(next); setPass2(''); };
  const suggestVaultPass = (): void => { const next = generatePassphrase(); setSuggestedVaultPass(next); setVaultSavePass(next); setVaultSavePass2(''); };
  const suggestedHint = t('sellerKeys.suggested', { words: GENERATED_PASSPHRASE_WORDS, bits: GENERATED_PASSPHRASE_BITS });
  // Key hex and passphrases typed here go with every key change and at every idle lock, also while unsaved keys stay
  // loaded: react-dom mirrors a controlled input's value into its value attribute (G2-05, KL-26).
  const forgetTyped = (): void => {
    setSpend(''); setViewKey(''); setSigning(''); hexValidation.clear();
    suggestPass(); suggestVaultPass(); setImportPass(''); setVaultUnlockPass('');
    setExportStepUp(''); setSaveStepUp(''); setDeletePass(''); setVerifyPass('');
  };
  useEffect(() => subscribeAppLock(() => {
    stopOperation();
    resetVerify();
    // A pending local-vault save/delete has its own lifetime; do not label it cancelled or enable a duplicate.
    setImportText(undefined); setFile(undefined); resetFilePicker();
    setConfirmReplace(false); setConfirmWipe(false); setDeleteExpected(undefined); setBackupQr(undefined);
    forgetTyped();
  }), []);
  useEffect(() => {
    // This effect may precede our own unlock/import return; its finally block then no longer owns the controller.
    // Keep generation unchanged so that ownCompletion can still acknowledge that installation.
    clearOperation();
    // The form a message answered belonged to the previous keys, and "loaded" or "wiped" was about them.
    setMessage((shown) => (shown?.at !== undefined || (shown?.live === true && shown.session !== app.session) ? undefined : shown));
    setBackupQr(undefined);
    forgetTyped(); setImportText(undefined); setFile(undefined);
    resetFilePicker(); resetVerify();
    setConfirmReplace(false); setConfirmWipe(false); setDeleteExpected(undefined);
  }, [app.session]);
  const startOperation = (kind: KeyOperation['kind']): AbortController => {
    stopOperation();
    const controller = new AbortController();
    const next = { kind, controller };
    operation.current = next;
    setPendingOperation(next);
    return controller;
  };
  const currentOperation = (controller: AbortController): boolean => mounted.current && operation.current?.controller === controller && !controller.signal.aborted;
  const finishOperation = (controller: AbortController): void => {
    if (operation.current?.controller !== controller) return;
    operation.current = null;
    if (mounted.current) setPendingOperation(null);
  };
  const startVaultWrite = (kind: VaultWrite['kind']): VaultWrite | undefined => {
    if (vaultWrite.current !== null || operation.current?.kind === 'unlock') return undefined;
    const owner = { kind };
    vaultWrite.current = owner;
    setPendingVaultWrite(owner);
    return owner;
  };
  const currentVaultWrite = (owner: VaultWrite): boolean => mounted.current && vaultWrite.current === owner;
  const finishVaultWrite = (owner: VaultWrite): void => {
    if (vaultWrite.current !== owner) return;
    vaultWrite.current = null;
    if (mounted.current) setPendingVaultWrite(null);
  };
  // Installing our own keys triggers the session effect above. Only explicit cancellation, edits or another operation
  // revoke this completion; a new session, even with identical public keys, has a different summary object.
  const ownCompletion = (id: number, installed: SessionPublic): boolean =>
    mounted.current && generation.current === id && getSessionPublic() === installed;

  const keysShown = useRef(false);
  keysShown.current = app.session !== undefined;
  const say = (kind: OutcomeMessage['kind'], text: DisplayMessage, at?: OutcomePlace, progress = false): void => {
    // A late result can find its form gone, for example a failed vault save after a wipe. It then reports at the top.
    // The saved-vault panel is shown with and without loaded keys.
    const formShown = at === 'unlock' || at === 'delete' || (at === 'hex' || at === 'import') !== keysShown.current;
    setMessage({ kind, text, progress, ...(at === undefined || !formShown ? {} : { at }) });
  };
  const fail = (e: unknown, at?: OutcomePlace): void => { say('error', captureUserMessage(e), at); };
  const done = (text: DisplayMessage, at?: OutcomePlace): void => {
    say('ok', text, at);
    app.announce(displayMessage(text, t));
  };
  // Where focus goes once the pressed control has been removed or disabled (WCAG 2.4.3). Only an action in this view
  // sets it, and only focus that fell back to the document is moved.
  const nextFocus = useRef<(() => void) | undefined>(undefined);
  const vaultHeading = useRef<HTMLHeadingElement>(null);
  const saveVaultButton = useRef<HTMLButtonElement>(null);
  const deleteDialog = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const move = nextFocus.current;
    if (move === undefined || operation.current !== null) return;
    nextFocus.current = undefined;
    if (document.activeElement === null || document.activeElement === document.body) move();
  });
  /** The keys in memory changed, so the form that was used is gone. */
  const keysChanged = (text: DisplayMessage): void => {
    setMessage({ kind: 'ok', text, live: true, session: getSessionPublic() });
    nextFocus.current = () => { (document.getElementById(CHECKLIST_HEADING_ID) ?? viewHeading.current)?.focus(); };
  };

  const onImportRaw = (e: FormEvent): void => {
    e.preventDefault();
    const missing = spend.trim() === '' ? 'spend' : view.trim() === '' ? 'view' : undefined;
    if (missing !== undefined) {
      // No key operation ran, so the typed keys stay for the field still to fill; a refusal of an earlier attempt is stale.
      setMessage((shown) => (shown?.at === 'hex' ? undefined : shown));
      hexValidation.reject(missing, { key: missing === 'spend' ? 'sellerKeys.spendKeyRequired' : 'sellerKeys.viewKeyRequired' });
      return;
    }
    try {
      importSession({ spendingKeyHex: spend, viewingKeyHex: view, ...(signing.trim() === '' ? {} : { signingKeyHex: signing }) });
      setSpend('');
      setViewKey('');
      setSigning('');
      keysChanged({ key: 'sellerKeys.loaded' });
    } catch (err) {
      // A failed import must not leave the typed keys behind either (G2-05).
      setSpend('');
      setViewKey('');
      setSigning('');
      fail(err, 'hex');
    }
  };

  const onExport = (e: FormEvent): void => {
    e.preventDefault();
    const problem = passphraseProblemMessage(pass);
    if (problem !== undefined) {
      say('error', problem, 'export');
      return;
    }
    if (pass !== pass2) {
      say('error', { key: 'sellerKeys.passphrasesDiffer' }, 'export');
      return;
    }
    const controller = startOperation('export');
    const unchanged = captureSessionVersionGuard();
    const stepUp = exportStepUp;
    say('ok', { key: 'sellerKeys.encrypting' }, 'export', true);
    void (async () => {
      // Keys tied to a vault leave this tab only with that vault's passphrase (L1-02).
      const authorized = await authorizeKeyExport(stepUp);
      if (!currentOperation(controller)) return undefined;
      unchanged();
      authorized();
      return { text: await exportKeystore(pass), authorized };
    })().then(
      (result) => {
        if (!currentOperation(controller) || result === undefined) return;
        const { text, authorized } = result;
        try {
          unchanged();
          authorized();
        } catch (error) {
          setExportStepUp('');
          refreshVault();
          fail(error, 'export');
          return;
        }
        try {
          downloadText('ghostpay-keystore.json', text, 'application/json');
        } catch (error) {
          // A blocked download produced no file: report it, re-enable the form and leave the backup unrecorded.
          setExportStepUp('');
          fail(error, 'export');
          return;
        }
        // A download remains unverified until the file is reopened; by itself it cannot permit an idle-lock wipe.
        markKeystoreDownloaded(unchanged);
        setBackupQr(text);
        setPass('');
        setPass2('');
        setExportStepUp('');
        done({ key: 'sellerKeys.keystoreDownloaded' }, 'export');
      },
      (err: unknown) => {
        if (!currentOperation(controller)) return;
        setExportStepUp('');
        // A vault saved meanwhile (another tab) may be why the step-up was needed: show its field.
        refreshVault();
        fail(err, 'export');
      },
    ).finally(() => {
      if (currentOperation(controller)) nextFocus.current = () => { exportButton.current?.focus({ preventScroll: true }); };
      finishOperation(controller);
    });
  };

  const portableImport = useRef<AbortController | undefined>(undefined);
  const loadKeystore = (selected: File | undefined, pasted: string | undefined, passphrase: string, at?: OutcomePlace): void => {
    if (getSessionPublic() !== undefined) return;
    if (selected === undefined && pasted === undefined) { say('error', { key: 'sellerKeys.chooseFile' }, at); return; }
    if (selected !== undefined && selected.size > MAX_KEYSTORE_BYTES) { say('error', { key: 'sellerKeys.notKeystore' }, at); return; }
    const controller = startOperation('import');
    const id = generation.current;
    const unchanged = captureSessionVersionGuard();
    say('ok', { key: 'sellerKeys.decrypting' }, at, true);
    void (async () => {
      try {
        const text = selected === undefined ? pasted! : await selected.text();
        if (!currentOperation(controller)) return;
        unchanged();
        const installed = await importKeystore(text, passphrase, controller.signal);
        if (!ownCompletion(id, installed)) return;
        setImportPass(''); setFile(undefined); setImportText(undefined);
        keysChanged({ key: 'sellerKeys.keystoreDecrypted' });
      } catch (error) {
        if (!currentOperation(controller)) return;
        setImportPass(''); fail(error, at);
      } finally {
        finishOperation(controller);
      }
    })();
  };

  const onVerifyBackup = (e: FormEvent): void => {
    e.preventDefault();
    // A refused attempt clears the passphrase like a failed check does.
    if (verifyFile === undefined) { setVerifyPass(''); setVerifyResult({ kind: 'error', text: { key: 'sellerKeys.verify.chooseFile' } }); return; }
    if (verifyFile.size > MAX_KEYSTORE_BYTES) { setVerifyPass(''); setVerifyResult({ kind: 'error', text: { key: 'error.keystore.fileTooLarge' } }); return; }
    const controller = startOperation('verify');
    // Retire a superseded operation's progress text (for example "Encrypting…"); verification reports in its panel.
    setMessage(undefined);
    const selected = verifyFile; const passphrase = verifyPass;
    // The result is for the keys loaded now: a seller change during reading or checking retires it.
    const unchanged = captureSessionVersionGuard();
    setVerifyResult(undefined); setVerifyStage('reading');
    void (async () => {
      try {
        const text = await selected.text();
        if (!currentOperation(controller)) return;
        unchanged();
        setVerifyStage('checking');
        await verifyDownloadedBackup(text, passphrase, controller.signal);
        if (!currentOperation(controller)) return;
        unchanged();
        resetVerify();
        setVerifyResult({ kind: 'ok' });
        nextFocus.current = () => { document.getElementById(VERIFY_TARGET_ID)?.focus(); };
      } catch (error) {
        if (!currentOperation(controller)) return;
        setVerifyPass(''); setVerifyStage(undefined); setVerifyResult({ kind: 'error', text: captureUserMessage(error) });
        nextFocus.current = () => { verifyPassInput.current?.focus({ preventScroll: true }); };
      } finally {
        finishOperation(controller);
      }
    })();
  };

  const onSaveVault = (e: FormEvent): void => {
    e.preventDefault();
    const problem = passphraseProblemMessage(vaultSavePass);
    if (problem !== undefined) { say('error', problem, 'vault'); return; }
    if (vaultSavePass !== vaultSavePass2) { say('error', { key: 'sellerKeys.passphrasesDiffer' }, 'vault'); return; }
    const owner = startVaultWrite('save');
    if (owner === undefined) return;
    const unchanged = captureSessionVersionGuard();
    // Only the initiating save may report; it may claim success only for the keys that were loaded when it started.
    const stepUp = saveStepUp;
    const savedFor = getSessionPublic();
    let refocus: (() => void) | undefined;
    void saveEncryptedVault(vaultSavePass, {}, undefined, stepUp).then(
      () => {
        if (!currentVaultWrite(owner)) return;
        setVaultSavePass('');
        setVaultSavePass2('');
        setSaveStepUp('');
        setVaultState('saved');
        try { unchanged(); } catch { fail(new VaultSavedForPreviousKeysError()); return; }
        refreshVault();
        refocus = () => { vaultHeading.current?.focus({ preventScroll: true }); };
        done({ key: 'sellerKeys.vaultSaved' }, 'vault');
      },
      (err: unknown) => {
        if (!currentVaultWrite(owner)) return;
        setSaveStepUp('');
        if (err instanceof VaultSavedForPreviousKeysError) { setVaultSavePass(''); setVaultSavePass2(''); setVaultState('saved'); }
        refreshVault();
        refocus = () => { saveVaultButton.current?.focus({ preventScroll: true }); };
        // With other keys loaded by now, this answers none of the forms on screen.
        fail(err, getSessionPublic() === savedFor ? 'vault' : undefined);
      },
    ).finally(() => { if (refocus !== undefined) nextFocus.current = refocus; finishVaultWrite(owner); });
  };

  const onUnlockVault = (e: FormEvent): void => {
    e.preventDefault();
    if (vaultWrite.current !== null) return;
    // Own the recoverability read as well as decryption, so cancellation cannot revive a delayed unlock request.
    const controller = startOperation('unlock');
    // Unlocking replaces the loaded keys; keys with no backup would be lost with every payment to them (L1-01). As for a
    // wipe, a vault copy is looked up in storage first, because another tab may have deleted or replaced it since this page
    // last read it (C-R12). A key change during that read drops the request.
    if (getSessionBackup() === undefined || sessionHasExternalCopy()) { unlockVault(false, controller); return; }
    const unchanged = captureSessionVersionGuard();
    void loadedKeysRecoverable().then(
      (recoverable) => {
        if (!currentOperation(controller)) return;
        try { unchanged(); } catch { finishOperation(controller); return; }
        if (recoverable) unlockVault(false, controller);
        else { finishOperation(controller); setConfirmReplace(true); }
      },
      (error: unknown) => {
        if (!currentOperation(controller)) return;
        finishOperation(controller);
        fail(error, 'unlock');
      },
    );
  };

  const unlockVault = (replaceUnsavedKeys: boolean, pending?: AbortController): void => {
    if (vaultWrite.current !== null) return;
    const controller = pending ?? startOperation('unlock');
    const id = generation.current;
    setConfirmReplace(false);
    void unlockEncryptedVault(vaultUnlockPass, undefined, controller.signal, { replaceUnsavedKeys }).then(
      (installed) => {
        if (!ownCompletion(id, installed)) return;
        setVaultUnlockPass('');
        setBackupQr(undefined);
        keysChanged({ key: 'sellerKeys.vaultUnlocked' });
      },
      (err: unknown) => {
        if (!currentOperation(controller)) return;
        setVaultUnlockPass('');
        // The emptied field disabled Unlock: return to the field, which the refusal follows.
        nextFocus.current = () => { unlockInput.current?.focus({ preventScroll: true }); };
        fail(err, 'unlock');
      },
    ).finally(() => { finishOperation(controller); });
  };

  const onWipe = (): void => {
    if (vaultWrite.current?.kind === 'delete') return;
    // Keys with no backup exist only here, and every payment to them would be lost with them (L1-01). A copy outside this
    // browser survives the wipe; a vault copy is looked up in storage first, because another tab may have deleted it since
    // this page last read it (C-R9). A key change during that read drops the request.
    if (sessionHasExternalCopy()) { wipe(); return; }
    const unchanged = captureSessionVersionGuard();
    void loadedKeysRecoverable().then((recoverable) => {
      if (!mounted.current || vaultWrite.current?.kind === 'delete') return;
      try { unchanged(); } catch { return; }
      // A concurrent delete may have completed after the read. Do not rely on a copy we now know is gone.
      if (recoverable && (sessionHasExternalCopy() || sessionHasStoredVault())) wipe();
      else setConfirmWipe(true);
    });
  };

  const wipe = (): void => {
    if (vaultWrite.current?.kind === 'delete') return;
    setConfirmWipe(false);
    clearSession();
    setBackupQr(undefined);
    keysChanged({ key: 'sellerKeys.wiped' });
  };

  const refreshVault = (): void => {
    void readEncryptedVault().then(
      (saved) => { if (mounted.current) { setVaultState(saved === undefined ? 'empty' : 'saved'); setVaultMeta(saved === undefined ? undefined : vaultMetaAddress(saved)); } },
      () => { if (mounted.current) setVaultState('unavailable'); },
    );
  };

  const onRequestDeleteVault = (): void => {
    void readEncryptedVault().then(
      (saved) => {
        if (!mounted.current) return;
        if (saved === undefined) { setVaultState('empty'); return; }
        setDeletePass('');
        setDeletePhrase('');
        setMessage((shown) => (shown?.at === 'delete' ? undefined : shown));
        setDeleteExpected(saved);
      },
      (err: unknown) => { if (mounted.current) fail(err); },
    );
  };

  const onDeleteVault = (): void => {
    const expected = deleteExpected;
    if (expected === undefined || !deleteAuthorized) return;
    const owner = startVaultWrite('delete');
    if (owner === undefined) return;
    const passphrase = deletePass;
    let refocus: (() => void) | undefined;
    void deleteEncryptedVault(expected, undefined, passphrase).then(
      () => {
        if (!currentVaultWrite(owner)) return;
        setDeleteExpected(undefined);
        setDeletePass('');
        setVaultState('empty');
        refreshVault();
        refocus = () => { viewHeading.current?.focus({ preventScroll: true }); };
        done({ key: 'sellerKeys.vaultDeleted' });
      },
      (err: unknown) => {
        if (!currentVaultWrite(owner)) return;
        setDeletePass('');
        if (err instanceof VaultChangedError) { setDeleteExpected(undefined); refreshVault(); }
        refocus = () => { (deleteDialog.current?.querySelector('input') ?? viewHeading.current)?.focus({ preventScroll: true }); };
        // A changed vault closed the confirmation, so its refusal is shown at the top.
        fail(err, err instanceof VaultChangedError ? undefined : 'delete');
      },
    ).finally(() => { if (refocus !== undefined) nextFocus.current = refocus; finishVaultWrite(owner); });
  };

  const s = app.session;
  // Keys tied to a vault, or with a saved vault for the same meta-address, need its passphrase to be exported (L1-02).
  const stepUpNeeded = backup?.vaultStepUp === true || (s !== undefined && vaultState === 'saved' && vaultMeta === s.metaAddress);
  const deleteMeta = deleteExpected === undefined ? undefined : vaultMetaAddress(deleteExpected);
  const deletesLoadedKeys = s !== undefined && deleteMeta === s.metaAddress;
  const deleteAction = t('sellerKeys.confirmDelete');
  const deleteAuthorized = deletesLoadedKeys ? deletePass !== '' : deletePhrase === deleteAction;
  // Optional smaller codes for low-resolution cameras: same encrypted text, split into GhostPay multi-part QR.
  let backupParts: readonly string[] | undefined;
  try { backupParts = backupQr !== undefined && backupSmaller ? multipartIfNeeded(backupQr, { force: true }) : undefined; } catch { backupParts = undefined; }

  const outcome = (at: OutcomePlace | undefined): ReactNode => message !== undefined && message.at === at &&
    <Outcome message={message}>{displayMessage(message.text, t)}</Outcome>;

  return (
    <section aria-labelledby="keys-h">
      <h2 id="keys-h" ref={viewHeading} tabIndex={-1}>{t('sellerKeys.title')}</h2>
      <Notice kind="info" title={t('sellerKeys.memory.title')}>
        {t('sellerKeys.memory.body')}
      </Notice>
      <div role="status">{message?.live === true && outcome(undefined)}</div>
      {message?.live !== true && outcome(undefined)}
      <StealthExportRecovery announce={app.announce} recovery={{
        ...(s === undefined ? { loadKeystore: (text, phrase) => { loadKeystore(undefined, text, phrase); } } : {}),
        importing: pendingOperation?.kind === 'import',
        cancelImport: () => { if (operation.current?.kind === 'import') { cancelImport(); setMessage(undefined); } },
      }} />
      {vaultState === 'checking' && <p role="status">{t('sellerKeys.checkingVault')}</p>}
      {vaultState === 'unavailable' && (
        <Notice kind="warn" title={t('sellerKeys.storageUnavailable.title')}>
          {t('sellerKeys.storageUnavailable.body')}
        </Notice>
      )}
      {vaultState === 'saved' && (
        <section className="panel" aria-labelledby="vault-unlock-h">
          <h3 id="vault-unlock-h">{t('sellerKeys.vaultSavedHeading')}</h3>
          <p>{t('sellerKeys.unlockExplain')}</p>
          <form onSubmit={onUnlockVault} className="stack" autoComplete="off">
            <Field label={t('sellerKeys.vaultPassphrase')} hint={t('sellerKeys.vaultNoBrowserSave')}>{(id, d) => <input ref={unlockInput} id={id} aria-describedby={d} type="password" autoComplete="off" name="ghostpay-vault-unlock" value={vaultUnlockPass} onChange={(e) => { stopOperation(); setConfirmReplace(false); setVaultUnlockPass(e.target.value); }} />}</Field>
            <button ref={replacing.trigger} type="submit" className="btn" disabled={vaultBusy || vaultUnlockPass === ''}>{t('sellerKeys.unlockVault')}</button>
            {unlockBusy && <button type="button" className="btn" onClick={cancelImport}>{t('sellerKeys.cancelUnlock')}</button>}
            {outcome('unlock')}
          </form>
          {confirmReplace && (
            <div role="alertdialog" aria-label={t('sellerKeys.unlockReplaces.confirm')} aria-describedby={replacing.description} onKeyDown={replacing.onKeyDown}>
              <Notice kind="warn" title={backup?.signerOnly === true ? t('sellerKeys.unlockReplacesSignerOnly.title') : backup?.backedUp === true ? t('sellerKeys.unlockReplacesUnverified.title') : t('sellerKeys.unlockReplaces.title')}>
                <p id={replacing.description}>{backup?.signerOnly === true ? t('sellerKeys.unlockReplacesSignerOnly.body') : backup?.backedUp === true ? t('sellerKeys.unlockReplacesUnverified.body') : t('sellerKeys.unlockReplaces.body')}</p>
                <button ref={replacing.cancel} type="button" className="btn" onClick={replacing.onCancel}>{t('sellerKeys.cancel')}</button>{' '}
                <button type="button" className="btn btn-danger" disabled={vaultBusy} onClick={() => { unlockVault(true); }}>{t('sellerKeys.unlockReplaces.confirm')}</button>
              </Notice>
            </div>
          )}
          {!confirmVaultDelete ? (
            <button ref={deleting.trigger} type="button" className="btn btn-danger" disabled={vaultBusy} onClick={onRequestDeleteVault}>{t('sellerKeys.deleteVault')}</button>
          ) : (
            <div ref={deleteDialog} role="alertdialog" aria-label={deleteAction} aria-describedby={deleting.description} onKeyDown={deleting.onKeyDown}>
              <p id={deleting.description}>{t('sellerKeys.deleteExplain')}</p>
              {deleteMeta === undefined ? <p>{t('sellerKeys.deleteUnreadable')}</p> : (
                <>
                  <p>{t('sellerKeys.deleteHolds')}</p>
                  <p><Mono>{deleteMeta}</Mono></p>
                  {s !== undefined && <p>{t(deletesLoadedKeys ? 'sellerKeys.deleteLoaded' : 'sellerKeys.deleteOther')}</p>}
                </>
              )}
              {deletesLoadedKeys ? (
                <Field label={t('sellerKeys.deletePassphrase')}>{(id) => <input id={id} type="password" autoComplete="off" name="ghostpay-vault-delete" value={deletePass} onChange={(e) => { setDeletePass(e.target.value); }} />}</Field>
              ) : (
                <Field label={t('sellerKeys.deleteSoleCopy', { phrase: deleteAction })}>{(id) => <input id={id} autoComplete="off" spellCheck={false} value={deletePhrase} onChange={(e) => { setDeletePhrase(e.target.value); }} />}</Field>
              )}
              <button ref={deleting.cancel} type="button" className="btn" disabled={pendingVaultWrite?.kind === 'delete'} onClick={deleting.onCancel}>{t('sellerKeys.cancel')}</button>{' '}
              <button type="button" className="btn btn-danger" disabled={vaultBusy || !deleteAuthorized} onClick={onDeleteVault}>{deleteAction}</button>
              {outcome('delete')}
            </div>
          )}
        </section>
      )}

      {s === undefined ? (
        <>
          <p>
            <button type="button" className="btn btn-primary" onClick={() => { try { generateSession(); keysChanged({ key: 'sellerKeys.generated' }); } catch (err) { fail(err); } }}>
              {t('sellerKeys.generate')}
            </button>
          </p>
          <details onToggle={(event) => { if (!event.currentTarget.open) { setSpend(''); setViewKey(''); setSigning(''); hexValidation.clear(); } }}>
            <summary>{t('sellerKeys.importHex')}</summary>
            <form onSubmit={onImportRaw} onChange={hexValidation.clear} className="stack" autoComplete="off">
              <Field label={t('sellerKeys.spendKey')} error={hexValidation.fieldError('spend')}>{(id, d) => <input id={id} {...hexValidation.control('spend')} aria-describedby={d} type="password" autoComplete="off" spellCheck={false} value={spend} onChange={(e) => { setSpend(e.target.value); }} />}</Field>
              <Field label={t('sellerKeys.viewKey')} error={hexValidation.fieldError('view')}>{(id, d) => <input id={id} {...hexValidation.control('view')} aria-describedby={d} type="password" autoComplete="off" spellCheck={false} value={view} onChange={(e) => { setViewKey(e.target.value); }} />}</Field>
              <Field label={t('sellerKeys.signKey.label')} hint={t('sellerKeys.signKey.hint')}>
                {(id, d) => <input id={id} aria-describedby={d} type="password" autoComplete="off" spellCheck={false} value={signing} onChange={(e) => { setSigning(e.target.value); }} />}
              </Field>
              <button type="submit" className="btn">{t('sellerKeys.loadKeys')}</button>
              {outcome('hex')}
            </form>
          </details>
          <details ref={importSection} onToggle={(event) => { if (!event.currentTarget.open) cancelImport(); }}>
            <summary>{t('sellerKeys.importKeystore')}</summary>
            <form onSubmit={(event) => { event.preventDefault(); loadKeystore(file, importText, importPass, 'import'); }} className="stack">
              <Field label={t('sellerKeys.keystoreFile')} help={{ label: t('help.about', { control: t('sellerKeys.keystoreFile') }), text: t('help.keystoreFile') }}>{(id, describedBy) => <>
                <input id={id} aria-describedby={[describedBy, file === undefined ? undefined : `${id}-file`].filter(Boolean).join(' ') || undefined} ref={fileInput} type="file" accept="application/json,.json" onChange={(e) => {
                  const chosen = e.currentTarget.files?.[0]; e.currentTarget.value = '';
                  if (chosen === undefined) return;
                  clearImport(); setFile(chosen);
                }} />
                {file !== undefined && <p className="hint" id={`${id}-file`}>{t('upload.selectedFile')}: <bdi><SafeText value={file.name} /></bdi></p>}
              </>}</Field>
              <Field label={t('sellerKeys.passphrase')}>{(id) => <input id={id} type="password" autoComplete="off" value={importPass} onChange={(e) => { stopOperation(); setImportPass(e.target.value); }} />}</Field>
              <button type="submit" className="btn" disabled={busy}>{t('sellerKeys.decryptLoad')}</button>
              {busy && <button type="button" className="btn" onClick={cancelImport}>{t('sellerKeys.cancelKeystore')}</button>}
              {outcome('import')}
            </form>
            <CameraImporter multipart label={t('sellerKeys.importKeystoreQr')} scopeKey={app.session} onInputChange={cancelImport} onText={(text, signal) => {
              validateKeystoreEnvelope(text);
              if (signal.aborted) return false;
              cancelImport(); setImportText(text); say('ok', { key: 'sellerKeys.keystoreReceived' }, 'import'); return true;
            }} />
          </details>
          <SellerPairing session={undefined} chainIds={[]} />
        </>
      ) : (
        <>
          <BackupChecklist backup={backup} />
          {!suspended && <>
          <h3>{t('sellerKeys.metaHeading')}</h3>
          <BackupGate paymentsOnly>
            <p>{t('sellerKeys.metaShare')}</p>
            <p><Mono>{s.metaAddress}</Mono></p>
            <QrFrame kind="shareable" text={s.metaAddress} caption={t('sellerKeys.metaCaption')} />
            <p><CopyButton text={s.metaAddress} label={t('sellerKeys.copyMeta')} /></p>
            <SellerPairing session={s} chainIds={pairingChainIds(app.settings.rpcUrls)} />
          </BackupGate>
          <h3>{t('sellerKeys.signingKeyHeading')}</h3>
          <p><Mono>{s.signerPublicKey}</Mono></p>
          <p className="hint">{t('sellerKeys.payersSee')}</p>
          </>}

          <h3 id="keystore-backup-h" tabIndex={-1}>{t('sellerKeys.backupHeading')}</h3>
          <form onSubmit={onExport} className="stack" autoComplete="off">
            <Field label={t('sellerKeys.passphraseMin')} {...(pass !== '' && pass === suggestedPass ? { hint: suggestedHint } : {})}>
              {(id, d) => <input id={id} aria-describedby={d} type={pass !== '' && pass === suggestedPass ? 'text' : 'password'} autoComplete="new-password" spellCheck={false} value={pass} onChange={(e) => { setPass(e.target.value); }} />}
            </Field>
            <p><button type="button" className="btn" onClick={suggestPass}>{t('sellerKeys.suggestAnother')}</button></p>
            <Field label={t('sellerKeys.repeatPassphrase')}>{(id) => <input id={id} type="password" autoComplete="new-password" value={pass2} onChange={(e) => { setPass2(e.target.value); }} />}</Field>
            {stepUpNeeded && (
              <Field label={t('sellerKeys.stepUp.label')} hint={t('sellerKeys.stepUp.hint')}>
                {(id, d) => <input id={id} aria-describedby={d} type="password" autoComplete="off" name="ghostpay-step-up-export" value={exportStepUp} onChange={(e) => { setExportStepUp(e.target.value); }} />}
              </Field>
            )}
            <button ref={exportButton} type="submit" className="btn btn-primary" disabled={busy}>{t('sellerKeys.downloadKeystore')}</button>
            {outcome('export')}
          </form>
          <p className="hint">{t('sellerKeys.formatNote')}</p>
          {backupQr !== undefined && (
            <>
              <label className="check"><input type="checkbox" checked={backupSmaller} onChange={(e) => { setBackupSmaller(e.target.checked); }} /> {t('sellerKeys.backupSmaller')}</label>
              <p className="hint">{t('sellerKeys.backupSmallerHint')}</p>
              <QrFrame kind="secret" text={backupQr} caption={t('sellerKeys.backupCaption')} {...(backupParts === undefined ? {} : { chunks: backupParts })} />
              <button type="button" className="btn" onClick={() => { setBackupQr(undefined); }}>{t('sellerKeys.forgetQr')}</button>
            </>
          )}

          <section className="panel" aria-labelledby="verify-backup-h">
            <h4 id={VERIFY_TARGET_ID} tabIndex={-1}>{t('sellerKeys.verify.heading')}</h4>
            <p>{t('sellerKeys.verify.explain')}</p>
            <div role="status">
              {verifyBusy && verifyStage !== undefined && <p>{verifyStage === 'reading' ? t('sellerKeys.verify.reading') : t('sellerKeys.verify.checking')}</p>}
              {verifyResult?.kind === 'ok' && <Notice kind="ok">{t('sellerKeys.verify.ok')} {t('sellerKeys.verify.limit')}</Notice>}
            </div>
            {verifyResult?.kind === 'error' && <Notice kind="error">{displayMessage(verifyResult.text, t)}</Notice>}
            <form onSubmit={onVerifyBackup} className="stack" autoComplete="off">
              <Field label={t('sellerKeys.verify.file')}>{(id) => <>
                <input id={id} aria-describedby={verifyFile === undefined ? undefined : `${id}-file`} ref={verifyFileInput} type="file" accept="application/json,.json" onChange={(e) => {
                  const chosen = e.currentTarget.files?.[0]; e.currentTarget.value = '';
                  if (chosen === undefined) return;
                  cancelVerify(); setVerifyFile(chosen);
                }} />
                {verifyFile !== undefined && <p className="hint" id={`${id}-file`}>{t('upload.selectedFile')}: <bdi><SafeText value={verifyFile.name} /></bdi></p>}
              </>}</Field>
              <Field label={t('sellerKeys.verify.passphrase')}>{(id) => <input id={id} ref={verifyPassInput} type="password" autoComplete="off" name="ghostpay-verify-backup" value={verifyPass} onChange={(e) => { if (operation.current?.kind === 'verify') stopOperation(); setVerifyStage(undefined); setVerifyResult(undefined); setVerifyPass(e.target.value); }} />}</Field>
              <button type="submit" className="btn" disabled={verifyBusy || verifyFile === undefined || verifyPass === ''}>{t('sellerKeys.verify.submit')}</button>
              {verifyBusy && <button type="button" className="btn" onClick={cancelVerify}>{t('sellerKeys.verify.cancel')}</button>}
            </form>
          </section>

          {/* Master export needs active authority (captureSessionGuard); while idle-suspended the keystore download above
              is the recovery export, so do not offer a control that can only fail. */}
          {!suspended && <StealthExportMaster announce={app.announce} />}

          <section className="panel" aria-labelledby="vault-save-h">
            <h3 id="vault-save-h" ref={vaultHeading} tabIndex={-1}>{t('sellerKeys.vaultOptionalHeading')}</h3>
            <p>
              {t('sellerKeys.vaultExplain')}
            </p>
            {vaultState === 'empty' ? (
              <form onSubmit={onSaveVault} className="stack" autoComplete="off">
                <Field label={t('sellerKeys.newVaultPass')} hint={vaultSavePass !== '' && vaultSavePass === suggestedVaultPass ? `${suggestedHint} ${t('sellerKeys.vaultNoBrowserSave')}` : t('sellerKeys.vaultNoBrowserSave')}>
                  {(id, d) => <input id={id} aria-describedby={d} type={vaultSavePass !== '' && vaultSavePass === suggestedVaultPass ? 'text' : 'password'} autoComplete="off" name="ghostpay-vault-new" spellCheck={false} value={vaultSavePass} onChange={(e) => { setVaultSavePass(e.target.value); }} />}
                </Field>
                <p><button type="button" className="btn" onClick={suggestVaultPass}>{t('sellerKeys.suggestAnotherVault')}</button></p>
                <Field label={t('sellerKeys.repeatVaultPass')}>{(id) => <input id={id} type="password" autoComplete="off" name="ghostpay-vault-new-again" value={vaultSavePass2} onChange={(e) => { setVaultSavePass2(e.target.value); }} />}</Field>
                {backup?.vaultStepUp === true && (
                  <Field label={t('sellerKeys.stepUp.label')} hint={t('sellerKeys.stepUp.hint')}>
                    {(id, d) => <input id={id} aria-describedby={d} type="password" autoComplete="off" name="ghostpay-step-up-vault-save" value={saveStepUp} onChange={(e) => { setSaveStepUp(e.target.value); }} />}
                  </Field>
                )}
                <button ref={saveVaultButton} type="submit" className="btn" disabled={vaultBusy}>{t('sellerKeys.saveVault')}</button>
              </form>
            ) : vaultState === 'saved' ? (
              <p>{t('sellerKeys.vaultExists')}</p>
            ) : vaultState === 'unavailable' ? null : <p role="status">{t('sellerKeys.checkingAvailability')}</p>}
            {outcome('vault')}
          </section>

          <h3>{t('sellerKeys.forgetHeading')}</h3>
          <button ref={wiping.trigger} type="button" className="btn btn-danger" disabled={pendingVaultWrite?.kind === 'delete'} onClick={onWipe}>
            {t('sellerKeys.wipe')}
          </button>
          {confirmWipe && (
            // The typed hex still sweeps payments when only the signing key generated for it is unsaved (C-R10).
            <div role="alertdialog" aria-label={t('sellerKeys.wipeUnsaved.confirm')} aria-describedby={wiping.description} onKeyDown={wiping.onKeyDown}>
              <Notice kind="warn" title={backup?.signerOnly === true ? t('sellerKeys.wipeSignerOnly.title') : backup?.backedUp === true ? t('sellerKeys.wipeUnverified.title') : t('sellerKeys.wipeUnsaved.title')}>
                <p id={wiping.description}>{backup?.signerOnly === true ? t('sellerKeys.wipeSignerOnly.body') : backup?.backedUp === true ? t('sellerKeys.wipeUnverified.body') : t('sellerKeys.wipeUnsaved.body')}</p>
                <button ref={wiping.cancel} type="button" className="btn" onClick={wiping.onCancel}>{t('sellerKeys.cancel')}</button>{' '}
                <button type="button" className="btn btn-danger" disabled={pendingVaultWrite?.kind === 'delete'} onClick={wipe}>{t('sellerKeys.wipeUnsaved.confirm')}</button>
              </Notice>
            </div>
          )}
          {/* Local scan state is keyed by a hash of the public keys and outlives the wipe (audit I-1). */}
          <p className="hint">{t('sellerKeys.wipeHint')}</p>
        </>
      )}

      {!suspended && <PortableSeller
        importing={pendingOperation?.kind === 'import' && pendingOperation.controller === portableImport.current}
        {...(s === undefined ? { load: (text: string, pass: string) => {
          loadKeystore(undefined, text, pass);
          portableImport.current = operation.current?.controller;
        } } : {})}
        cancel={() => {
          if (operation.current?.kind === 'import' && operation.current.controller === portableImport.current) {
            cancelImport(); setMessage(undefined);
          }
        }}
      />}
      {!suspended && <BackupInventory />}
      {!suspended && (props.archive ?? (s !== undefined && <BrowserStorage />))}

      {!suspended && <>
      <h3>{t('sellerKeys.registryHeading')}</h3>
      <p className="hint">{t('sellerKeys.registryHint')}</p>
      <p><button type="button" className="btn" onClick={() => { app.setView('registry'); }}>{t('sellerKeys.openRegistry')}</button></p>
      </>}
    </section>
  );
}
