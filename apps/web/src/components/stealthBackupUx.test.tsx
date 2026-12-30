// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, SOURCE_TRANSLATOR } from '../i18n/context';
import { createTranslator } from '../i18n/translator';
import { SOURCE_CATALOG } from '../i18n/sourceCatalog';
import * as keyVault from '../lib/keyVault';
import * as exportModule from '../lib/paymentKeyExport';
import type { OpenedStealthExport, StealthExportFile, VerifiedStealthExport } from '../lib/paymentKeyExport';
import { VECTORS, VECTOR_CHAIN, captureDownloads, codeRpc, loadVectorSeller, vectorAnnouncement, vectorMatch } from '../lib/paymentKeyExport.testutil';
import { clearSession, generateSession, getSessionPublic, type SessionPublic } from '../lib/session';
import { inspectMasterBackup, inspectPaymentKeys } from '../lib/stealthExport';
import * as tagArchive from '../lib/tagArchive';
import { AppContext, type AppState } from '../state';
import { makeServices, renderWith } from '../test/render';
import { BackupPanel } from './BackupPanel';
import { StealthExportArchive } from './StealthExportArchive';
import { StealthExportMaster } from './StealthExportMaster';
import { StealthExportPayment } from './StealthExportPayment';
import { StealthExportRecovery } from './StealthExportRecovery';
import { StealthExportVerification } from './StealthExportVerification';
import { TagArchive } from './TagArchive';

const FILE_PASS = 'orbit-lantern-cobalt-meadow-violet';
const VAULT_PASS = 'violet comet maple lantern';
const SINGLE_FILE: StealthExportFile = {
  filename: 'ghostpay-stealth-keypair.json',
  type: 'application/json',
  text: VECTORS.files.single.text,
};
const MASTER_FILE: StealthExportFile = {
  filename: 'ghostpay-stealth-master.json',
  type: 'application/json',
  text: VECTORS.files.master.text,
};
const ARCHIVE_FILE: StealthExportFile = {
  filename: 'ghostpay-stealth-keypairs.json',
  type: 'application/json',
  text: VECTORS.files.archive.text,
};
const RAW_FILE: StealthExportFile = {
  filename: 'ghostpay-stealth-private-key.txt',
  type: 'text/plain',
  text: VECTORS.files.rawPrivateKey.text,
};
const VERIFIED_SINGLE: VerifiedStealthExport = {
  kind: 'keypair',
  header: inspectPaymentKeys(VECTORS.files.single.text),
};

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function asJsonFile(text: string, name = 'export.json'): File {
  return new File([text], name, { type: 'application/json' });
}

function withApp(session: SessionPublic | undefined, ui: ReactNode): ReactNode {
  const app = { session, announce: () => undefined } as unknown as AppState;
  return <AppContext.Provider value={app}>{ui}</AppContext.Provider>;
}

function fakeRecoveredPaymentKeys(): exportModule.RecoveredPaymentKeys {
  const instance = Object.create(exportModule.RecoveredPaymentKeys.prototype) as exportModule.RecoveredPaymentKeys;
  Object.defineProperties(instance, {
    header: { value: inspectPaymentKeys(VECTORS.files.archive.text), enumerable: true },
    dispose: { value: vi.fn(), enumerable: true },
  });
  return instance;
}

function fakeRecoveredMasterKeys(): exportModule.RecoveredMasterKeys {
  const instance = Object.create(exportModule.RecoveredMasterKeys.prototype) as exportModule.RecoveredMasterKeys;
  Object.defineProperties(instance, {
    header: { value: inspectMasterBackup(VECTORS.files.master.text), enumerable: true },
    loaded: { value: false, enumerable: true },
    dispose: { value: vi.fn(), enumerable: true },
    install: { value: vi.fn(), enumerable: true },
  });
  return instance;
}

let downloads: ReturnType<typeof captureDownloads>;

beforeEach(() => {
  clearSession();
  downloads = captureDownloads();
});

afterEach(() => {
  cleanup();
  downloads.restore();
  vi.restoreAllMocks();
  clearSession();
});

describe('StealthExportRecovery UX and accessibility', () => {
  it('wraps open, verify, and cancel buttons in .actions and sets aria-busy while working', async () => {
    const user = userEvent.setup();
    const pending = deferred<OpenedStealthExport>();
    vi.spyOn(exportModule, 'openStealthExport').mockReturnValue(pending.promise);

    render(<StealthExportRecovery announce={vi.fn()} />);

    const openBtn = screen.getByTestId('stealth-export-open-submit');
    const verifyBtn = screen.getByTestId('stealth-export-verify-submit');
    const actions = openBtn.closest('.actions');
    expect(actions).not.toBeNull();
    expect(verifyBtn.closest('.actions')).toBe(actions);
    expect(openBtn.getAttribute('aria-busy')).toBe('false');
    expect(verifyBtn.getAttribute('aria-busy')).toBe('false');

    await user.upload(screen.getByLabelText('Recovery file'), asJsonFile(VECTORS.files.archive.text));
    await user.type(await screen.findByLabelText('Export file passphrase'), FILE_PASS);
    await user.click(openBtn);

    await waitFor(() => {
      expect(openBtn.getAttribute('aria-busy')).toBe('true');
    });
    expect(verifyBtn.getAttribute('aria-busy')).toBe('true');
    const cancelBtn = screen.getByRole('button', { name: 'Cancel' });
    expect(cancelBtn.closest('.actions')).toBe(actions);

    await user.click(cancelBtn);
    expect(openBtn.getAttribute('aria-busy')).toBe('false');
    expect(verifyBtn.getAttribute('aria-busy')).toBe('false');
    pending.reject(new Error('cancelled'));
  });

  it('wraps raw-key confirm/cancel in .actions and master load/replace buttons with .actions and aria-busy', async () => {
    const user = userEvent.setup();
    const keys = fakeRecoveredPaymentKeys();
    vi.spyOn(exportModule, 'openStealthExport').mockResolvedValueOnce({ kind: 'keypair', keys });

    render(<StealthExportRecovery announce={vi.fn()} />);
    await user.upload(screen.getByLabelText('Recovery file'), asJsonFile(VECTORS.files.archive.text));
    await user.type(await screen.findByLabelText('Export file passphrase'), FILE_PASS);
    await user.click(screen.getByTestId('stealth-export-open-submit'));

    const list = await screen.findByTestId('stealth-export-open-keypair');
    const a1 = vectorAnnouncement('a1').announcement.stealthAddress;
    await user.click(within(list).getByRole('button', { name: `Download private key for ${a1}` }));
    const rawGroup = within(list).getByRole('group', { name: 'Download a plain-text private key?' });
    const rawConfirm = within(rawGroup).getByRole('button', { name: 'Download the private key' });
    const rawCancel = within(rawGroup).getByRole('button', { name: 'Cancel' });
    expect(rawConfirm.closest('.actions')).not.toBeNull();
    expect(rawCancel.closest('.actions')).toBe(rawConfirm.closest('.actions'));

    // Now test master load and replacement confirmation .actions and aria-busy.
    generateSession();
    const masterKeys = fakeRecoveredMasterKeys();
    vi.spyOn(exportModule, 'openStealthExport').mockResolvedValueOnce({ kind: 'master', keys: masterKeys });
    const firstCheck = deferred<boolean>();
    const secondCheck = deferred<boolean>();
    vi.spyOn(keyVault, 'loadedKeysRecoverable')
      .mockReturnValueOnce(firstCheck.promise)
      .mockReturnValueOnce(secondCheck.promise);

    await user.upload(screen.getByLabelText('Recovery file'), asJsonFile(VECTORS.files.master.text));
    await user.type(await screen.findByLabelText('Export file passphrase'), FILE_PASS);
    await user.click(screen.getByTestId('stealth-export-open-submit'));

    const masterPanel = await screen.findByTestId('stealth-export-open-master');
    const loadBtn = within(masterPanel).getByRole('button', { name: 'Load these spending and viewing keys' });
    expect(loadBtn.getAttribute('aria-busy')).toBe('false');

    await user.click(loadBtn);
    await waitFor(() => {
      expect(loadBtn.getAttribute('aria-busy')).toBe('true');
    });

    await act(async () => {
      firstCheck.resolve(true);
      await firstCheck.promise;
    });

    const replaceGroup = await within(masterPanel).findByRole('group', { name: 'Replace the currently loaded keys?' });
    const confirmReplace = within(replaceGroup).getByRole('button', { name: 'Replace the loaded keys' });
    const cancelReplace = within(replaceGroup).getByRole('button', { name: 'Cancel' });
    expect(confirmReplace.closest('.actions')).not.toBeNull();
    expect(cancelReplace.closest('.actions')).toBe(confirmReplace.closest('.actions'));
    expect(confirmReplace.getAttribute('aria-busy')).toBe('false');

    await user.click(confirmReplace);
    await waitFor(() => {
      expect(confirmReplace.getAttribute('aria-busy')).toBe('true');
    });

    await user.click(cancelReplace);
    secondCheck.resolve(true);
  });
});

describe('StealthExportMaster, StealthExportArchive, StealthExportPayment, and StealthExportVerification', () => {
  it('StealthExportMaster wraps submit/cancel in .actions and toggles aria-busy', async () => {
    const user = userEvent.setup();
    const pending = deferred<StealthExportFile>();
    vi.spyOn(exportModule, 'exportMasterBackup').mockReturnValue(pending.promise);

    render(<StealthExportMaster announce={vi.fn()} />);
    const submit = screen.getByTestId('stealth-master-download');
    const actions = submit.closest('.actions');
    expect(actions).not.toBeNull();
    expect(submit.getAttribute('aria-busy')).toBe('false');

    await user.type(screen.getByLabelText('Passphrase of your encrypted vault'), VAULT_PASS);
    await user.type(screen.getByLabelText('New passphrase for the export file (at least 14 characters)'), FILE_PASS);
    await user.type(screen.getByLabelText('Repeat the export file passphrase'), FILE_PASS);
    await user.click(submit);

    await waitFor(() => {
      expect(submit.getAttribute('aria-busy')).toBe('true');
    });
    expect(screen.getByRole('button', { name: 'Cancel' }).closest('.actions')).toBe(actions);

    await act(async () => {
      pending.resolve(MASTER_FILE);
      await pending.promise;
    });
    expect(submit.getAttribute('aria-busy')).toBe('false');
  });

  it('StealthExportArchive wraps submit/cancel in .actions and toggles aria-busy', async () => {
    const user = userEvent.setup();
    const pending = deferred<StealthExportFile>();
    vi.spyOn(exportModule, 'exportPaymentArchive').mockReturnValue(pending.promise);
    loadVectorSeller();

    render(<StealthExportArchive matches={[vectorMatch('a1')]} chainId={VECTOR_CHAIN} rpc={codeRpc()} announce={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Export all payment keys (encrypted)' }));

    const submit = screen.getByTestId('payment-keys-archive-download');
    const actions = submit.closest('.actions');
    expect(actions).not.toBeNull();
    expect(submit.getAttribute('aria-busy')).toBe('false');

    await user.type(screen.getByLabelText('Passphrase of your encrypted vault'), VAULT_PASS);
    await user.type(screen.getByLabelText('New passphrase for the export file (at least 14 characters)'), FILE_PASS);
    await user.type(screen.getByLabelText('Repeat the export file passphrase'), FILE_PASS);
    await user.click(submit);

    await waitFor(() => {
      expect(submit.getAttribute('aria-busy')).toBe('true');
    });
    expect(screen.getByRole('button', { name: 'Cancel' }).closest('.actions')).toBe(actions);

    await act(async () => {
      pending.resolve(ARCHIVE_FILE);
      await pending.promise;
    });
    expect(submit.getAttribute('aria-busy')).toBe('false');
  });

  it('StealthExportPayment wraps encrypted and raw confirm/cancel actions in .actions and toggles aria-busy', async () => {
    const user = userEvent.setup();
    const pendingEnc = deferred<StealthExportFile>();
    const pendingRaw = deferred<StealthExportFile>();
    vi.spyOn(exportModule, 'exportEncryptedPayment').mockReturnValue(pendingEnc.promise);
    vi.spyOn(exportModule, 'exportRawPrivateKey').mockReturnValue(pendingRaw.promise);
    loadVectorSeller();

    render(<StealthExportPayment match={vectorMatch('a1')} chainId={VECTOR_CHAIN} rpc={codeRpc()} announce={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Payment details' }));

    const encBtn = screen.getByTestId('stealth-export-encrypted');
    const encActions = encBtn.closest('.actions');
    expect(encActions).not.toBeNull();
    expect(encBtn.getAttribute('aria-busy')).toBe('false');

    await user.type(screen.getByLabelText('Passphrase of your encrypted vault'), VAULT_PASS);
    await user.type(screen.getByLabelText('New passphrase for the export file (at least 14 characters)'), FILE_PASS);
    await user.type(screen.getByLabelText('Repeat the export file passphrase'), FILE_PASS);
    await user.click(encBtn);

    await waitFor(() => {
      expect(encBtn.getAttribute('aria-busy')).toBe('true');
    });
    expect(screen.getByRole('button', { name: 'Cancel' }).closest('.actions')).toBe(encActions);

    await act(async () => {
      pendingEnc.resolve(SINGLE_FILE);
      await pendingEnc.promise;
    });
    expect(encBtn.getAttribute('aria-busy')).toBe('false');

    await user.type(screen.getByLabelText('Passphrase of your encrypted vault'), VAULT_PASS);
    await user.click(screen.getByTestId('stealth-export-raw'));
    const rawGroup = screen.getByRole('group', { name: 'Download a plain-text private key?' });
    const rawConfirm = within(rawGroup).getByTestId('stealth-export-raw-confirm');
    const rawCancel = within(rawGroup).getByRole('button', { name: 'Cancel' });
    expect(rawConfirm.closest('.actions')).not.toBeNull();
    expect(rawCancel.closest('.actions')).toBe(rawConfirm.closest('.actions'));
    expect(rawConfirm.getAttribute('aria-busy')).toBe('false');

    await user.click(rawConfirm);
    await waitFor(() => {
      expect(rawConfirm.getAttribute('aria-busy')).toBe('true');
    });

    await act(async () => {
      pendingRaw.resolve(RAW_FILE);
      await pendingRaw.promise;
    });
  });

  it('StealthExportVerification wires aria-describedby on file selection, wraps actions, and sets aria-busy', async () => {
    const user = userEvent.setup();
    const pending = deferred<VerifiedStealthExport>();
    vi.spyOn(exportModule, 'verifyStealthExport').mockReturnValue(pending.promise);

    render(
      <StealthExportVerification
        file={SINGLE_FILE}
        downloadStarted
        onRetryDownload={vi.fn()}
        announce={vi.fn()}
      />,
    );

    const fileInput = screen.getByLabelText<HTMLInputElement>('Saved backup file');
    expect(fileInput.getAttribute('aria-describedby')).toBeNull();

    const submit = screen.getByRole('button', { name: 'Verify the saved backup' });
    const actions = submit.closest('.actions');
    expect(actions).not.toBeNull();
    expect(submit.getAttribute('aria-busy')).toBe('false');

    await user.click(screen.getByRole('checkbox', { name: 'I saved this backup file and kept its passphrase separately.' }));
    await user.upload(fileInput, asJsonFile(SINGLE_FILE.text, SINGLE_FILE.filename));

    const expectedHintId = `${fileInput.id}-file`;
    expect(fileInput.getAttribute('aria-describedby')).toBe(expectedHintId);
    const hint = document.getElementById(expectedHintId);
    expect(hint).not.toBeNull();
    expect(hint?.classList.contains('hint')).toBe(true);
    expect(hint?.textContent).toBe(SOURCE_TRANSLATOR.t('upload.selectedFile'));

    await user.type(screen.getByLabelText('Passphrase of the saved backup'), FILE_PASS);
    await user.click(submit);

    await waitFor(() => {
      expect(submit.getAttribute('aria-busy')).toBe('true');
    });
    expect(screen.getByRole('button', { name: 'Cancel' }).closest('.actions')).toBe(actions);

    await act(async () => {
      pending.resolve(VERIFIED_SINGLE);
      await pending.promise;
    });
    expect(submit.getAttribute('aria-busy')).toBe('false');
  });
});

describe('TagArchive UX and accessibility', () => {
  it('applies .check to checkbox and radios, wraps confirmation buttons in .actions, and dismisses rotate/wipe on Escape', async () => {
    const user = userEvent.setup();
    generateSession();
    const services = makeServices();
    const rotateSpy = vi.spyOn(services.vault, 'rotateKeys');
    const wipeSpy = vi.spyOn(services.vault, 'wipe');
    const rotateLabel = SOURCE_TRANSLATOR.t('tagArchive.rotate.heading');
    const rotateConfirmLabel = SOURCE_TRANSLATOR.t('tagArchive.rotate.confirm');
    const wipeHeading = SOURCE_TRANSLATOR.t('tagArchive.wipe.heading');
    const wipeStartLabel = SOURCE_TRANSLATOR.t('tagArchive.wipe.start');
    const wipeContinueLabel = SOURCE_TRANSLATOR.t('tagArchive.wipe.continue');
    const wipeFinalLabel = SOURCE_TRANSLATOR.t('tagArchive.wipe.final');
    const cancelLabel = SOURCE_TRANSLATOR.t('sellerKeys.cancel');

    renderWith(withApp(getSessionPublic(), <TagArchive />), services);

    const historyCheckbox = screen.getByLabelText('Include scan history');
    const mergeRadio = screen.getByLabelText(/Merge/);
    const replaceRadio = screen.getByLabelText(/Replace/);
    expect(historyCheckbox.closest('label')?.classList.contains('check')).toBe(true);
    expect(mergeRadio.closest('label')?.classList.contains('check')).toBe(true);
    expect(replaceRadio.closest('label')?.classList.contains('check')).toBe(true);

    // Rotate confirmation group: .actions wrapper, focus on group, Escape dismisses & restores focus.
    const rotateTrigger = screen.getByRole('button', { name: rotateLabel });
    await user.click(rotateTrigger);
    const rotateGroup = screen.getByRole('group', { name: rotateLabel });
    expect(document.activeElement).toBe(rotateGroup);
    const rotateConfirm = within(rotateGroup).getByRole('button', { name: rotateConfirmLabel });
    const rotateCancel = within(rotateGroup).getByRole('button', { name: cancelLabel });
    expect(rotateConfirm.closest('.actions')).not.toBeNull();
    expect(rotateCancel.closest('.actions')).toBe(rotateConfirm.closest('.actions'));

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: rotateLabel })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: rotateLabel }));
    expect(rotateSpy).not.toHaveBeenCalled();

    // Wipe step 1 confirmation group: .actions wrapper + Escape dismisses.
    const wipeTrigger = screen.getByRole('button', { name: wipeStartLabel });
    await user.click(wipeTrigger);
    const wipe1Group = screen.getByRole('group', { name: wipeHeading });
    expect(document.activeElement).toBe(wipe1Group);
    const wipeContinue = within(wipe1Group).getByRole('button', { name: wipeContinueLabel });
    const wipe1Cancel = within(wipe1Group).getByRole('button', { name: cancelLabel });
    expect(wipeContinue.closest('.actions')).not.toBeNull();
    expect(wipe1Cancel.closest('.actions')).toBe(wipeContinue.closest('.actions'));

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: wipeHeading })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: wipeStartLabel }));

    // Wipe step 2 confirmation group: .actions wrapper + Escape from inner button dismisses.
    await user.click(screen.getByRole('button', { name: wipeStartLabel }));
    await user.click(screen.getByRole('button', { name: wipeContinueLabel }));
    const wipe2Group = screen.getByRole('group', { name: wipeHeading });
    expect(document.activeElement).toBe(wipe2Group);
    const wipeFinal = within(wipe2Group).getByRole('button', { name: wipeFinalLabel });
    const wipe2Cancel = within(wipe2Group).getByRole('button', { name: cancelLabel });
    expect(wipeFinal.closest('.actions')).not.toBeNull();
    expect(wipe2Cancel.closest('.actions')).toBe(wipeFinal.closest('.actions'));

    await user.tab();
    expect(document.activeElement).toBe(wipeFinal);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: wipeHeading })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: wipeStartLabel }));
    expect(wipeSpy).not.toHaveBeenCalled();
  });

  it('wraps Apply/Discard in .actions and sets aria-busy during export, preview, and apply', async () => {
    const user = userEvent.setup();
    generateSession();
    const services = makeServices();
    const pendingExport = deferred<Awaited<ReturnType<typeof tagArchive.exportArchive>>>();
    const pendingPreview = deferred<tagArchive.ArchiveImportPreview>();
    const pendingApply = deferred<void>();
    vi.spyOn(tagArchive, 'exportArchive').mockReturnValue(pendingExport.promise);
    vi.spyOn(tagArchive, 'previewArchiveImport').mockReturnValue(pendingPreview.promise);
    vi.spyOn(services.vault, 'applyImport').mockReturnValue(pendingApply.promise);

    renderWith(withApp(getSessionPublic(), <TagArchive />), services);

    const exportBtn = screen.getByRole('button', { name: SOURCE_TRANSLATOR.t('tagArchive.export') });
    const previewBtn = screen.getByRole('button', { name: SOURCE_TRANSLATOR.t('tagArchive.import.preview') });
    const rotateBtn = screen.getByRole('button', { name: SOURCE_TRANSLATOR.t('tagArchive.rotate.heading') });
    const wipeBtn = screen.getByRole('button', { name: SOURCE_TRANSLATOR.t('tagArchive.wipe.start') });
    expect(exportBtn.getAttribute('aria-busy')).toBe('false');
    expect(previewBtn.getAttribute('aria-busy')).toBe('false');
    expect(rotateBtn.getAttribute('aria-busy')).toBe('false');
    expect(wipeBtn.getAttribute('aria-busy')).toBe('false');

    // Trigger export and verify aria-busy while pending.
    const passInput = screen.getByLabelText('Archive passphrase (at least 14 characters)');
    await user.clear(passInput);
    await user.type(passInput, VAULT_PASS);
    await user.type(screen.getByLabelText('Repeat archive passphrase'), VAULT_PASS);
    await user.click(screen.getByLabelText('Include scan history'));
    await user.click(exportBtn);

    await waitFor(() => {
      expect(exportBtn.getAttribute('aria-busy')).toBe('true');
    });
    expect(previewBtn.getAttribute('aria-busy')).toBe('true');
    expect(rotateBtn.getAttribute('aria-busy')).toBe('true');
    expect(wipeBtn.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      pendingExport.resolve({ bytes: new Uint8Array([1, 2, 3]), filename: 'tags.gpa', recordCount: 0, sha256: 'ab'.repeat(32) });
      await pendingExport.promise;
    });
    await waitFor(() => {
      expect(exportBtn.getAttribute('aria-busy')).toBe('false');
    });

    // Trigger preview, verify Apply/Discard .actions wrapper, and verify aria-busy on Apply.
    await user.upload(screen.getByLabelText('Archive file'), new File([new Uint8Array([1, 2, 3])], 'tags.gpa'));
    await user.type(screen.getByLabelText('Archive passphrase'), VAULT_PASS);
    await user.click(previewBtn);

    await waitFor(() => {
      expect(previewBtn.getAttribute('aria-busy')).toBe('true');
    });

    const previewResult: tagArchive.ArchiveImportPreview = {
      tags: { mode: 'merge', total: 1, added: 1, updated: 0, keptLocal: 0, removed: 0 },
      keyVersion: 1,
      createdAt: Date.now(),
      contents: { keyVersion: 1, createdAt: Date.now(), records: [], history: {} },
      historyChains: [],
    };
    await act(async () => {
      pendingPreview.resolve(previewResult);
      await pendingPreview.promise;
    });

    const applyBtn = await screen.findByRole('button', { name: 'Apply import' });
    const discardBtn = screen.getByRole('button', { name: 'Discard' });
    expect(applyBtn.closest('.actions')).not.toBeNull();
    expect(discardBtn.closest('.actions')).toBe(applyBtn.closest('.actions'));
    expect(applyBtn.getAttribute('aria-busy')).toBe('false');

    await user.click(applyBtn);
    await waitFor(() => {
      expect(applyBtn.getAttribute('aria-busy')).toBe('true');
    });

    await act(async () => {
      pendingApply.resolve();
      await pendingApply.promise;
    });
  });
});

describe('BackupPanel i18n timestamp formatting', () => {
  it('formats the exported tag archive timestamp via the active i18n translator instead of Date.toLocaleString', async () => {
    const user = userEvent.setup();
    const fixedNow = Date.UTC(2026, 11, 29, 15, 30, 0);
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    const toLocaleStringSpy = vi.spyOn(Date.prototype, 'toLocaleString');
    vi.spyOn(tagArchive, 'exportArchive').mockResolvedValue({
      bytes: new Uint8Array([1, 2, 3]),
      filename: 'ghostpay-tags.gpa',
      recordCount: 0,
      sha256: 'ab'.repeat(32),
    });

    generateSession();
    const services = makeServices();
    renderWith(
      <I18nProvider initialPreference="ja" target={document.documentElement}>
        {withApp(getSessionPublic(), <BackupPanel />)}
      </I18nProvider>,
      services,
    );

    await waitFor(() => {
      expect(document.documentElement.getAttribute('lang')).toBe('ja');
    });

    const tagsItem = screen.getByTestId('backup-item-tags');
    const exportForm = tagsItem.querySelector('form');
    if (exportForm === null) throw new Error('export form missing');
    const passInput = within(exportForm).getByRole('textbox');
    const repeatInput = exportForm.querySelector<HTMLInputElement>('input[type="password"]');
    const exportBtn = exportForm.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (repeatInput === null || exportBtn === null) throw new Error('export controls missing');
    await user.clear(passInput);
    await user.type(passInput, VAULT_PASS);
    await user.type(repeatInput, VAULT_PASS);
    const includeCheckbox = within(exportForm).getByRole<HTMLInputElement>('checkbox');
    if (includeCheckbox.checked) await user.click(includeCheckbox);
    await user.click(exportBtn);

    const expectedTime = createTranslator('ja', [{ locale: 'en', messages: SOURCE_CATALOG.messages }]).date(fixedNow, { dateStyle: 'medium', timeStyle: 'short' });
    await waitFor(() => {
      const statusText = within(screen.getByTestId('backup-item-tags')).getAllByRole('status')[0]?.parentElement?.textContent ?? '';
      expect(statusText).toContain(expectedTime);
    });
    expect(toLocaleStringSpy).not.toHaveBeenCalled();
  });
});
