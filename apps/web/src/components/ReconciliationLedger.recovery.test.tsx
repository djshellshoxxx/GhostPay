// @vitest-environment jsdom
import { File as BrowserFile } from 'node:buffer';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordFromVerifiedMatch } from '../lib/reconciliationLedger';
import { ReconciliationVault, type ReconciliationVaultStore } from '../lib/reconciliationVault';
import { SOURCE_TRANSLATOR } from '../i18n/context';
import { clearSession, generateSession } from '../lib/session';
import { checkpointKeyId, type ScanMatch } from '../lib/scanClient';
import { ReconciliationLedger } from './ReconciliationLedger';

/**
 * BL-01: the recovery view for a stored reconciliation vault that cannot be opened. The real vault and a real
 * compare-and-swap store back every case; only the session factory is replaced. Synthetic data only.
 */
// Real WebCrypto runs behind every unlock, export and discard; a loaded CI machine needs more than the 1 s default.
configure({ asyncUtilTimeout: 5000 });
const factory = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../lib/reconciliationVault', async (original) => ({
  ...(await original<typeof import('../lib/reconciliationVault')>()),
  createCurrentReconciliationVault: factory.create,
}));

const TX = `0x${'b'.repeat(64)}`;
const BLOCK = `0x${'c'.repeat(64)}`;
const ADDRESS = `0x${'d'.repeat(40)}`;
const CORRUPT = '{"format":"ghostpay-reconciliation","truncated';

function match(): ScanMatch {
  return {
    chainId: 84532,
    announcement: {
      id: `${BLOCK}:3`, transactionHash: TX, blockNumber: 120n, blockHash: BLOCK, logIndex: 3, schemeId: 1n,
      caller: `0x${'1'.repeat(40)}`, stealthAddress: ADDRESS, ephemeralPublicKey: `0x02${'2'.repeat(64)}`, metadata: '0x',
      blockTimestamp: '1500',
    },
    stealthAddress: ADDRESS,
    metadata: { kind: 'native', token: '0x', netAmount: 2500000n, viewTag: 5 },
    viaRouter: true,
    tagMatches: true,
    receipt: 'verified',
  } as unknown as ScanMatch;
}

let keyId: string;
let storeKey: string;
let vault: ReconciliationVault;
let data: Map<string, string>;
let writes: number;
/** Runs once, just before the next swap is compared: lets a test slip another tab's write in between read and swap. */
let beforeSwap: (() => void) | undefined;
/** The next compare-and-swap that finds the expected text fails this way: before the commit, or after it landed. */
let failNext: 'abort' | 'throw-after-commit' | undefined;

function panel(overrides: Partial<React.ComponentProps<typeof ReconciliationLedger>> = {}) {
  return <ReconciliationLedger chainId={84532} sellerKeyId={keyId} matches={[match()]} scanMatchesCurrentScope {...overrides} />;
}

beforeEach(async () => {
  window.localStorage.clear();
  clearSession();
  const session = generateSession();
  keyId = checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey);
  storeKey = `${keyId}:84532`;
  data = new Map();
  writes = 0;
  beforeSwap = undefined;
  failNext = undefined;
  const store: ReconciliationVaultStore = {
    read: (key) => Promise.resolve(data.get(key) ?? null),
    compareAndSwap: (key, expected, next, guard) => {
      const hook = beforeSwap;
      beforeSwap = undefined;
      hook?.();
      guard();
      if ((data.get(key) ?? null) !== expected) return Promise.resolve(false);
      const failure = failNext;
      failNext = undefined;
      if (failure === 'abort') return Promise.reject(new Error('transaction aborted'));
      data.set(key, next);
      writes++;
      if (failure === 'throw-after-commit') return Promise.reject(new Error('connection lost after commit'));
      return Promise.resolve(true);
    },
  };
  const open = async (): Promise<ReconciliationVault> => {
    const opened = new ReconciliationVault(store, { chainId: 84532, sellerKeyId: keyId }, () => undefined);
    await opened.unlock(new Uint8Array(32).fill(7));
    return opened;
  };
  // The screen locks its vault on lock and unmount, as the real factory returns a fresh one each time.
  vault = await open();
  factory.create.mockImplementation(open);
});

afterEach(() => {
  cleanup();
  clearSession();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Captures what a download carries: the Blob handed to the browser and the suggested file name. */
function captureDownloads(): { readonly blobs: Blob[]; readonly names: string[] } {
  const blobs: Blob[] = [];
  const names: string[] = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { blobs.push(blob as Blob); return 'blob:capture'; });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) { names.push(this.download); });
  return { blobs, names };
}

async function unlock(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }));
}

const TITLE = 'Encrypted reconciliation data cannot be opened';
const EXPORT = 'Export the stored text unchanged';
const DISCARD = 'Discard the unreadable data';
const SAVED = 'Check the saved copy';
const VERIFIED = /The saved file matches/;
async function selectSaved(file = new BrowserFile([CORRUPT], 'saved.json')): Promise<void> {
  fireEvent.change(await screen.findByLabelText(SAVED), { target: { files: [file] } });
}
const CONFIRM = 'Discard and start an empty ledger';
const NORMAL_EXPORT = 'Export encrypted reconciliation backup';
const NORMAL_DELETE = 'Delete encrypted observations';
const button = (name: string): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name });

describe('reconciliation ledger: unreadable stored vault', () => {
  it('shows the recovery view only when the stored data cannot be opened, and keeps the normal tools out of it', async () => {
    const healthy = userEvent.setup();
    const view = render(panel());
    await unlock(healthy);
    expect(await screen.findByRole('button', { name: NORMAL_EXPORT })).toBeTruthy();
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.queryByRole('button', { name: EXPORT })).toBeNull();
    expect(screen.queryByRole('button', { name: DISCARD })).toBeNull();
    view.unmount();

    data.set(storeKey, CORRUPT);
    const user = userEvent.setup();
    render(panel());
    await unlock(user);
    expect(await screen.findByText(TITLE)).toBeTruthy();
    expect(screen.getByRole('button', { name: EXPORT })).toBeTruthy();
    // Normal read, export and clear stay unavailable (and fail closed in the vault): nothing here can delete by accident.
    expect(screen.queryByRole('button', { name: NORMAL_EXPORT })).toBeNull();
    expect(screen.queryByRole('button', { name: NORMAL_DELETE })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add verified payment to ledger' })).toBeNull();
    await expect(vault.exportEncrypted()).rejects.toBeTruthy();
    await expect(vault.clearRecords()).rejects.toBeTruthy();
    expect(data.get(storeKey)).toBe(CORRUPT);
    expect(writes).toBe(0);
  });

  it('exports the exact stored text and waits for a matching file before offering discard', async () => {
    data.set(storeKey, CORRUPT);
    const downloads = captureDownloads();
    const user = userEvent.setup();
    render(panel());
    await unlock(user);
    const discard = await screen.findByRole<HTMLButtonElement>('button', { name: DISCARD });
    expect(discard.disabled).toBe(true);

    await user.click(screen.getByRole('button', { name: EXPORT }));
    await waitFor(() => expect(downloads.blobs).toHaveLength(1));
    expect(await downloads.blobs[0]!.text()).toBe(CORRUPT);
    expect(downloads.names).toEqual(['ghostpay-reconciliation-unreadable.json']);
    expect(await screen.findByText(/Download started/)).toBeTruthy();
    expect(button(DISCARD).disabled).toBe(true);
    const picker = await screen.findByLabelText(SAVED);
    fireEvent.change(picker, { target: { files: [] } });
    expect(button(DISCARD).disabled).toBe(true);
    await selectSaved(new BrowserFile([new Uint8Array(await downloads.blobs[0]!.arrayBuffer())], 'my-saved-file.json'));
    expect(await screen.findByText(VERIFIED)).toBeTruthy();
    await waitFor(() => expect(button(DISCARD).disabled).toBe(false));
    expect(data.get(storeKey)).toBe(CORRUPT);
    expect(writes).toBe(0);
  });

  it('rejects edited, truncated and unreadable files privately and forgets a prior match on a new export', async () => {
    data.set(storeKey, CORRUPT);
    captureDownloads();
    const user = userEvent.setup();
    render(panel());
    await unlock(user);
    await user.click(await screen.findByRole('button', { name: EXPORT }));
    const privateName = 'private-filename-41.json';
    for (const contents of [CORRUPT.slice(1), CORRUPT + '\n', '\uFEFF' + CORRUPT, CORRUPT.slice(0, -1) + 'x', CORRUPT]) {
      const file = new BrowserFile([contents], privateName);
      const read = vi.spyOn(file, 'arrayBuffer');
      if (contents === CORRUPT) read.mockRejectedValueOnce(new Error(privateName));
      await selectSaved(file);
      await waitFor(() => expect(button(EXPORT).disabled).toBe(false));
      expect(screen.getByText(/could not be checked or does not match/)).toBeTruthy();
      expect(button(DISCARD).disabled).toBe(true);
      if (file.size !== CORRUPT.length) expect(read).not.toHaveBeenCalled();
      expect(document.body.innerHTML).not.toContain(privateName);
      expect(document.body.innerHTML).not.toContain(CORRUPT);
      expect(data.get(storeKey)).toBe(CORRUPT);
      expect(writes).toBe(0);
    }
    await selectSaved();
    expect(await screen.findByText(VERIFIED)).toBeTruthy();
    await user.click(button(EXPORT));
    await screen.findByText(/Download started/);
    expect(button(DISCARD).disabled).toBe(true);
  });

  it('preserves the only copy if the stored text cannot round-trip through a UTF-8 download', async () => {
    const damaged = CORRUPT + '\ud800';
    data.set(storeKey, damaged);
    const downloads = captureDownloads();
    const user = userEvent.setup();
    render(panel());
    await unlock(user);
    await user.click(await screen.findByRole('button', { name: EXPORT }));
    expect(await screen.findByText(/cannot be saved unchanged/)).toBeTruthy();
    expect(downloads.blobs).toEqual([]);
    expect(button(DISCARD).disabled).toBe(true);
    expect(data.get(storeKey)).toBe(damaged);
    expect(writes).toBe(0);
  });

  it('drops and clears a late file read after a vault lock', async () => {
    data.set(storeKey, CORRUPT);
    captureDownloads();
    const user = userEvent.setup();
    render(panel());
    await unlock(user);
    await user.click(await screen.findByRole('button', { name: EXPORT }));
    const file = new BrowserFile([CORRUPT], 'saved.json');
    const bytes = await file.arrayBuffer();
    let finish!: (bytes: ArrayBuffer) => void;
    const pending = new Promise<ArrayBuffer>((resolve) => { finish = resolve; });
    const read = vi.spyOn(file, 'arrayBuffer').mockReturnValueOnce(pending);
    await selectSaved(file);
    expect(read).toHaveBeenCalledOnce();
    await user.click(button('Lock reconciliation vault'));
    await unlock(user);
    await screen.findByText(TITLE);
    await act(async () => { finish(bytes); await pending; });
    expect(new Uint8Array(bytes).every((value) => value === 0)).toBe(true);
    expect(screen.queryByText(VERIFIED)).toBeNull();
    expect(screen.queryByLabelText(SAVED)).toBeNull();
    expect(button(DISCARD).disabled).toBe(true);
    expect(data.get(storeKey)).toBe(CORRUPT);
    expect(writes).toBe(0);
  });

  it('discards in two in-component steps, with no browser dialog, and leaves a writable vault', async () => {
    data.set(storeKey, CORRUPT);
    captureDownloads();
    const dialog = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const announce = vi.fn();
    const user = userEvent.setup();
    render(panel({ onAnnounce: announce }));
    await unlock(user);
    await user.click(await screen.findByRole('button', { name: EXPORT }));
    await selectSaved();
    await waitFor(() => expect(button(DISCARD).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: DISCARD }));

    // Step two: the warning is on the page, nothing is deleted yet, and the browser dialog is not used.
    const warning = await screen.findByText(/Recorded observations, registered invoices, archived receipts and reorg invalidation history/);
    expect(warning.textContent).toMatch(/lost/);
    expect(warning.textContent).toContain(SOURCE_TRANSLATOR.t('scan.resume'));
    expect(data.get(storeKey)).toBe(CORRUPT);
    await user.click(screen.getByRole('button', { name: 'Keep the data and go back' }));
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull();
    expect(data.get(storeKey)).toBe(CORRUPT);

    await user.click(screen.getByRole('button', { name: DISCARD }));
    // Nothing is announced before the discard has happened.
    expect(announce).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: CONFIRM }));
    expect(await screen.findByRole('button', { name: NORMAL_EXPORT })).toBeTruthy();
    expect(dialog).not.toHaveBeenCalled();
    // Screen-reader users hear the outcome once, and the text is the one in the catalog.
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith(SOURCE_TRANSLATOR.t('ledger.unreadable.discarded'));
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(data.get(storeKey)).not.toBe(CORRUPT);
    expect(writes).toBe(1);

    // The next verified match persists, so the scan checkpoint can advance again.
    await user.click(screen.getByRole('button', { name: 'Add verified payment to ledger' }));
    expect(await screen.findByText(TX)).toBeTruthy();
    expect(writes).toBe(2);
    expect((await vault.readState()).records).toHaveLength(1);
  });

  it('refuses to discard when another tab replaced the stored text after the export', async () => {
    data.set(storeKey, CORRUPT);
    captureDownloads();
    const user = userEvent.setup();
    render(panel());
    await unlock(user);
    await user.click(await screen.findByRole('button', { name: EXPORT }));
    await selectSaved();
    await waitFor(() => expect(button(DISCARD).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: DISCARD }));
    data.set(storeKey, 'another tab wrote different unreadable text');
    await user.click(await screen.findByRole('button', { name: CONFIRM }));

    expect(await screen.findByText(/changed since it was exported, so nothing was discarded/)).toBeTruthy();
    expect(data.get(storeKey)).toBe('another tab wrote different unreadable text');
    expect(writes).toBe(0);
    // Back in the export step: the old export no longer authorises a discard. The error shows before the re-inspection
    // that resets the step finishes, so wait for it.
    await waitFor(() => expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull());
    expect(button(DISCARD).disabled).toBe(true);
  });

  it('names a lost swap separately from a stale export, and stays in the recovery view while the data is unreadable', async () => {
    data.set(storeKey, CORRUPT);
    captureDownloads();
    const user = userEvent.setup();
    render(panel());
    await unlock(user);
    await user.click(await screen.findByRole('button', { name: EXPORT }));
    await selectSaved();
    await waitFor(() => expect(button(DISCARD).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: DISCARD }));
    // The text still matches the export when it is read and checked, then another tab writes before the swap lands.
    beforeSwap = () => { data.set(storeKey, 'another tab wrote at the same moment'); };
    await user.click(await screen.findByRole('button', { name: CONFIRM }));

    expect(await screen.findByText(/changed at the moment of the discard, so nothing was discarded/)).toBeTruthy();
    expect(screen.queryByText(/changed since it was exported/)).toBeNull();
    expect(data.get(storeKey)).toBe('another tab wrote at the same moment');
    expect(writes).toBe(0);
    expect(screen.getByText(TITLE)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull());
    expect(button(DISCARD).disabled).toBe(true);
  });

  it('keeps the data and the recovery view when the storage transaction aborts, and lets the owner export and retry', async () => {
    data.set(storeKey, CORRUPT);
    captureDownloads();
    const announce = vi.fn();
    const user = userEvent.setup();
    render(panel({ onAnnounce: announce }));
    await unlock(user);
    await user.click(await screen.findByRole('button', { name: EXPORT }));
    await selectSaved();
    await waitFor(() => expect(button(DISCARD).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: DISCARD }));
    failNext = 'abort';
    await user.click(await screen.findByRole('button', { name: CONFIRM }));

    expect(await screen.findByText('Encrypted reconciliation action failed.')).toBeTruthy();
    expect(data.get(storeKey)).toBe(CORRUPT);
    expect(writes).toBe(0);
    expect(announce).not.toHaveBeenCalled();
    // Still unreadable: the recovery view stays, and the old export no longer authorises a discard.
    await waitFor(() => expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull());
    expect(screen.getByText(TITLE)).toBeTruthy();
    expect(button(DISCARD).disabled).toBe(true);

    await user.click(screen.getByRole('button', { name: EXPORT }));
    await selectSaved();
    await waitFor(() => expect(button(DISCARD).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: DISCARD }));
    await user.click(await screen.findByRole('button', { name: CONFIRM }));
    expect(await screen.findByRole('button', { name: NORMAL_EXPORT })).toBeTruthy();
    expect(writes).toBe(1);
    expect(announce).toHaveBeenCalledTimes(1);
  });

  it('leaves the recovery view when the discard committed but its completion was lost, and does not announce a discard', async () => {
    data.set(storeKey, CORRUPT);
    captureDownloads();
    const announce = vi.fn();
    const user = userEvent.setup();
    render(panel({ onAnnounce: announce }));
    await unlock(user);
    await user.click(await screen.findByRole('button', { name: EXPORT }));
    await selectSaved();
    await waitFor(() => expect(button(DISCARD).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: DISCARD }));
    failNext = 'throw-after-commit';
    await user.click(await screen.findByRole('button', { name: CONFIRM }));

    expect(await screen.findByText('Encrypted reconciliation action failed.')).toBeTruthy();
    // The write landed, so the re-inspection finds a readable vault and the dead-end discard offer is gone.
    await waitFor(() => expect(screen.queryByText(TITLE)).toBeNull());
    expect(screen.queryByRole('button', { name: DISCARD })).toBeNull();
    expect(data.get(storeKey)).not.toBe(CORRUPT);
    expect(writes).toBe(1);
    expect(announce).not.toHaveBeenCalled();
    // The ledger is usable again after an ordinary unlock.
    await unlock(user);
    expect(await screen.findByRole('button', { name: NORMAL_EXPORT })).toBeTruthy();
    expect((await vault.readState()).records).toEqual([]);
  });

  it('leaves the recovery view and keeps the data when the stored vault became readable before the confirmation', async () => {
    data.set(storeKey, CORRUPT);
    captureDownloads();
    const user = userEvent.setup();
    render(panel());
    await unlock(user);
    await user.click(await screen.findByRole('button', { name: EXPORT }));
    await selectSaved();
    await waitFor(() => expect(button(DISCARD).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: DISCARD }));
    // Another tab repaired the vault: here, a healthy vault with one observation takes its place.
    const healthy = new Map<string, string>();
    const other = new ReconciliationVault({
      read: (key) => Promise.resolve(healthy.get(key) ?? null),
      compareAndSwap: (key, expected, next) => { if ((healthy.get(key) ?? null) !== expected) return Promise.resolve(false); healthy.set(key, next); return Promise.resolve(true); },
    }, { chainId: 84532, sellerKeyId: keyId }, () => undefined);
    await other.unlock(new Uint8Array(32).fill(7));
    // The repair lands between the click and the refresh: swallow its announcement so only the confirmation sees it.
    const announced = vi.spyOn(window, 'dispatchEvent').mockReturnValue(true);
    vi.stubGlobal('BroadcastChannel', undefined);
    await other.save(recordFromVerifiedMatch(match(), keyId));
    announced.mockRestore();
    data.set(storeKey, healthy.get(storeKey)!);
    const readable = data.get(storeKey);
    await user.click(await screen.findByRole('button', { name: CONFIRM }));

    expect(await screen.findByText(/changed since it was exported, so nothing was discarded/)).toBeTruthy();
    expect(data.get(storeKey)).toBe(readable);
    expect(writes).toBe(0);
    // The error shows first; the re-inspection that finds the vault readable again then leaves the recovery view.
    await waitFor(() => expect(screen.queryByText(TITLE)).toBeNull());
    expect(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' })).toBeTruthy();
  });

  // The Scan page resumes from its saved checkpoint by default, and that checkpoint only advanced while the vault was
  // healthy: it is past the observations a discard loses. A plain rescan would skip them, so the text must name the
  // controls that do not (the names are the Scan and receive page's own catalog strings, so a rename cannot leave them stale).
  it.each(['ledger.unreadable.confirmBody', 'ledger.unreadable.discarded'] as const)(
    'tells the owner how a rescan reaches the discarded payments again in %s',
    (key) => {
      const text = SOURCE_TRANSLATOR.t(key);
      expect(text).toContain(SOURCE_TRANSLATOR.t('scan.resume'));
      expect(text).toContain(SOURCE_TRANSLATOR.t('scan.clearCheckpoint'));
      expect(text).toContain(SOURCE_TRANSLATOR.t('app.nav.scan'));
      expect(text).not.toMatch(/\bScan again to record payments\b/);
    },
  );

  describe('focus and announcements', () => {
    const CONFIRM_TITLE = 'Discard the unreadable data?';
    const group = (name: string): HTMLElement => screen.getByRole('group', { name });
    const exportThenAskDiscard = async (user: ReturnType<typeof userEvent.setup>): Promise<void> => {
      await user.click(await screen.findByRole('button', { name: EXPORT }));
      await selectSaved();
      await waitFor(() => expect(button(DISCARD).disabled).toBe(false));
      await user.click(screen.getByRole('button', { name: DISCARD }));
    };

    it('moves focus to the recovery view when it replaces the unlock button', async () => {
      data.set(storeKey, CORRUPT);
      const user = userEvent.setup();
      render(panel());
      await unlock(user);
      await screen.findByText(TITLE);
      await waitFor(() => expect(document.activeElement).toBe(group(TITLE)));
    });

    it('moves focus into the confirmation when it opens, and back to the discard button on cancel', async () => {
      data.set(storeKey, CORRUPT);
      captureDownloads();
      const user = userEvent.setup();
      render(panel());
      await unlock(user);
      await exportThenAskDiscard(user);
      await waitFor(() => expect(document.activeElement).toBe(group(CONFIRM_TITLE)));
      // Focus lands on the labelled group, not on the destructive button: a stray Enter cannot confirm.
      expect(document.activeElement).not.toBe(screen.getByRole('button', { name: CONFIRM }));

      await user.click(screen.getByRole('button', { name: 'Keep the data and go back' }));
      await waitFor(() => expect(document.activeElement).toBe(button(DISCARD)));
      expect(data.get(storeKey)).toBe(CORRUPT);
    });

    it('keeps focus inside the recovery view when a refused discard closes the confirmation', async () => {
      data.set(storeKey, CORRUPT);
      captureDownloads();
      const user = userEvent.setup();
      render(panel());
      await unlock(user);
      await exportThenAskDiscard(user);
      data.set(storeKey, 'another tab wrote different unreadable text');
      await user.click(await screen.findByRole('button', { name: CONFIRM }));
      await screen.findByText(/changed since it was exported/);
      await waitFor(() => expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(group(TITLE)));
    });

    it('has a status region ready before the export, so the export result is announced when it appears', async () => {
      data.set(storeKey, CORRUPT);
      captureDownloads();
      const user = userEvent.setup();
      render(panel());
      await unlock(user);
      const view = await screen.findByRole('group', { name: TITLE });
      const status = within(view).getByRole('status');
      expect(status.textContent).toBe('');
      await user.click(screen.getByRole('button', { name: EXPORT }));
      await waitFor(() => expect(status.textContent).toMatch(/Download started/));
      expect(button(DISCARD).disabled).toBe(true);
      await selectSaved();
      await waitFor(() => expect(status.textContent).toMatch(VERIFIED));
      // The same element was filled in, not a new one inserted already filled.
      expect(within(view).getByRole('status')).toBe(status);
    });
  });

  it('forgets the export and the pending confirmation when the vault is locked', async () => {
    data.set(storeKey, CORRUPT);
    captureDownloads();
    const user = userEvent.setup();
    render(panel());
    await unlock(user);
    await user.click(await screen.findByRole('button', { name: EXPORT }));
    await selectSaved();
    await waitFor(() => expect(button(DISCARD).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: DISCARD }));
    expect(await screen.findByRole('button', { name: CONFIRM })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Lock reconciliation vault' }));

    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull();
    await unlock(user);
    expect((await screen.findByRole<HTMLButtonElement>('button', { name: DISCARD })).disabled).toBe(true);
    expect(data.get(storeKey)).toBe(CORRUPT);
  });

  it('leaves the recovery view when another tab discards the unreadable data', async () => {
    data.set(storeKey, CORRUPT);
    const user = userEvent.setup();
    render(panel());
    await unlock(user);
    expect(await screen.findByText(TITLE)).toBeTruthy();
    // Another tab runs the discard; its change announcement reaches this tab like any other vault write.
    const otherTab = (await factory.create()) as ReconciliationVault;
    await otherTab.discardUnreadable(CORRUPT);
    await waitFor(() => expect(screen.queryByText(TITLE)).toBeNull());
    expect(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' })).toBeTruthy();
    expect(data.get(storeKey)).not.toBe(CORRUPT);
    expect(writes).toBe(1);
    await unlock(user);
    expect(await screen.findByRole('button', { name: NORMAL_EXPORT })).toBeTruthy();
  });

  it('keeps the recovery view when a change announcement arrives and the data is still unreadable', async () => {
    data.set(storeKey, CORRUPT);
    const user = userEvent.setup();
    render(panel());
    await unlock(user);
    expect(await screen.findByText(TITLE)).toBeTruthy();
    window.dispatchEvent(new Event('ghostpay:reconciliation-vault-change'));
    window.dispatchEvent(new Event('focus'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText(TITLE)).toBeTruthy();
    expect(screen.queryByText(/could not be refreshed/)).toBeNull();
    expect(writes).toBe(0);
  });

  it('marks a backup taken before the discard invalid on restore, so lost reorg history cannot be bypassed', async () => {
    const oldStore = new Map<string, string>();
    const old = new ReconciliationVault({
      read: (key) => Promise.resolve(oldStore.get(key) ?? null),
      compareAndSwap: (key, expected, next) => { if ((oldStore.get(key) ?? null) !== expected) return Promise.resolve(false); oldStore.set(key, next); return Promise.resolve(true); },
    }, { chainId: 84532, sellerKeyId: keyId }, () => undefined);
    await old.unlock(new Uint8Array(32).fill(7));
    await old.save(recordFromVerifiedMatch(match(), keyId, undefined, 1_700_000_000_000));
    const backup = await old.exportEncrypted();

    data.set(storeKey, CORRUPT);
    captureDownloads();
    const user = userEvent.setup();
    render(panel({ matches: [] }));
    await unlock(user);
    await user.click(await screen.findByRole('button', { name: EXPORT }));
    await selectSaved();
    await waitFor(() => expect(button(DISCARD).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: DISCARD }));
    await user.click(await screen.findByRole('button', { name: CONFIRM }));
    await screen.findByRole('button', { name: NORMAL_EXPORT });

    // The vault the screen just emptied carries the cutoff: the earlier backup restores as invalidated.
    const preview = await vault.previewImport(backup);
    expect(preview).toMatchObject({ recordCount: 1, invalidatedCount: 1 });
  });

  describe('data written by a newer GhostPay', () => {
    // A later envelope version is named before anything else is checked, so no valid ciphertext is needed.
    const NEWER_TEXT = JSON.stringify({ format: 'ghostpay-reconciliation', version: 2, sellerKeyId: 'later', chainId: 84532 });
    const NEWER_NOTICE = /written by a newer GhostPay.*Update this build to open it before you discard anything/;

    it('says so in the recovery view while keeping the data, the export step and the discard gate unchanged', async () => {
      data.set(storeKey, NEWER_TEXT);
      const downloads = captureDownloads();
      const user = userEvent.setup();
      render(panel());
      await unlock(user);
      expect(await screen.findByText(TITLE)).toBeTruthy();
      expect(screen.getByText(NEWER_NOTICE)).toBeTruthy();
      // Same safeguards as any unreadable vault: export first, a verified copy, then an explicit confirmation.
      expect(button(DISCARD).disabled).toBe(true);
      expect(screen.queryByRole('button', { name: NORMAL_EXPORT })).toBeNull();
      await user.click(screen.getByRole('button', { name: EXPORT }));
      await waitFor(() => expect(downloads.blobs).toHaveLength(1));
      expect(await downloads.blobs[0]!.text()).toBe(NEWER_TEXT);
      expect(button(DISCARD).disabled).toBe(true);
      await selectSaved(new BrowserFile([NEWER_TEXT], 'saved.json'));
      expect(await screen.findByText(VERIFIED)).toBeTruthy();
      await waitFor(() => expect(button(DISCARD).disabled).toBe(false));
      expect(screen.getByText(NEWER_NOTICE)).toBeTruthy();
      expect(data.get(storeKey)).toBe(NEWER_TEXT);
      expect(writes).toBe(0);
    });

    it('does not claim a newer version for ordinary unreadable data', async () => {
      data.set(storeKey, CORRUPT);
      const user = userEvent.setup();
      render(panel());
      await unlock(user);
      expect(await screen.findByText(TITLE)).toBeTruthy();
      expect(screen.queryByText(/newer GhostPay/)).toBeNull();
    });

    it('names the newer version when a backup written by a later GhostPay is previewed', async () => {
      await expect(vault.previewImport(NEWER_TEXT)).rejects.toMatchObject({
        translation: { key: 'error.reconciliationVault.thisReconciliationDataWasMadeByANewerGhostPayAndCannot' },
        message: 'This reconciliation data was made by a newer GhostPay and cannot be read by this version. Update GhostPay to open it.',
      });
    });
  });
});
