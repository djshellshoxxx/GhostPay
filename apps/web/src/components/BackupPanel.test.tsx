// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userMessage } from '../lib/errors';
import * as reconciliation from '../lib/reconciliationVault';
import { checkpointKeyId } from '../lib/scanClient';
import { clearSession, generateSession, getSessionPublic, revealViewingKey } from '../lib/session';
import * as tagArchive from '../lib/tagArchive';
import { MemoryTagStore, TagVault } from '../lib/tags';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import { makeServices, renderApp } from '../test/render';

const PASS = 'violet comet maple lantern';
let blobs: Blob[] = [];

beforeEach(() => {
  clearSession();
  blobs = [];
  window.history.replaceState(null, '', '/');
  URL.createObjectURL = vi.fn((b: Blob | MediaSource) => { blobs.push(b as Blob); return 'blob:x'; });
  URL.revokeObjectURL = vi.fn();
  HTMLAnchorElement.prototype.click = vi.fn();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** The archive is still encrypted for real, at scrypt N=2^14 instead of the production 2^17, so the suite stays fast. */
function fastKdf(): void {
  const real = tagArchive.exportArchive;
  vi.spyOn(tagArchive, 'exportArchive').mockImplementation((tags, key, pass, options) => real(tags, key, pass, { ...options, N: 1 << 14 }));
}

type User = ReturnType<typeof userEvent.setup>;

const nav = (name: string) => within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name });

async function open(services = makeServices()): Promise<User> {
  generateSession();
  const user = userEvent.setup();
  renderApp(services);
  await user.click(nav('Seller keys'));
  return user;
}

const status = (item: string): string => within(screen.getByTestId(item)).getAllByRole('status')[0]?.parentElement?.textContent ?? '';
const tagStatus = (): string => status('backup-item-tags');
const ARCHIVED = /^Downloaded: Last tag archive downloaded .*Tags in it: 0, /;

async function exportTags(user: User, withHistory: boolean): Promise<void> {
  const tags = within(screen.getByTestId('backup-item-tags'));
  const pass = tags.getByLabelText('Archive passphrase (at least 14 characters)');
  await user.clear(pass);
  await user.type(pass, PASS);
  await user.clear(tags.getByLabelText('Repeat archive passphrase'));
  await user.type(tags.getByLabelText('Repeat archive passphrase'), PASS);
  const include = tags.getByLabelText<HTMLInputElement>('Include scan history');
  if (include.checked !== withHistory) await user.click(include);
  await user.click(tags.getByRole('button', { name: 'Download encrypted tag archive' }));
}

async function wipeAll(user: User): Promise<void> {
  await user.click(screen.getByRole('button', { name: 'Delete all local tags' }));
  await user.click(screen.getByRole('button', { name: 'I understand, continue' }));
  await user.click(screen.getByRole('button', { name: 'Permanently delete all tags' }));
}

const tag = { stealthAddress: '0x1111111111111111111111111111111111111111', announcementId: `0x${'ab'.repeat(32)}:1`, logIndex: 1, clientLabel: 'Acme' };

describe('BackupPanel', () => {
  it('starts with both items not started and claims nothing', async () => {
    await open();
    expect(status('backup-item-keys')).toMatch(/^Not started: No copy of these keys exists outside this tab yet/);
    expect(tagStatus()).toMatch(/^Not started: No tag archive was downloaded/);
  });

  it('marks keys done only once the keystore form of this view produced a copy, and focuses that form', async () => {
    const user = await open();
    await user.click(screen.getByRole('button', { name: 'Go to the keystore backup' }));
    expect(document.activeElement?.id).toBe('keystore-backup-h');
    await user.clear(screen.getByLabelText('Passphrase (at least 14 characters)'));
    await user.type(screen.getByLabelText('Passphrase (at least 14 characters)'), PASS);
    await user.type(screen.getByLabelText('Repeat passphrase'), PASS);
    await user.click(screen.getByRole('button', { name: 'Download encrypted keystore' }));
    // GP-PAGES-02: a download alone is not Done; only the verified file is.
    await waitFor(() => { expect(status('backup-item-keys')).toMatch(/^Downloaded, not verified: An encrypted keystore was downloaded, but nothing proves/); }, { timeout: 60_000 });
    expect(tagStatus()).toMatch(/^Not started/);
    const text = await blobs[0]!.text();
    await user.upload(screen.getByLabelText('Downloaded keystore file'), new File([text], 'ghostpay-keystore.json', { type: 'application/json' }));
    await user.type(screen.getByLabelText('Keystore passphrase'), PASS);
    await user.click(screen.getByRole('button', { name: 'Verify backup' }));
    await waitFor(() => { expect(status('backup-item-keys')).toMatch(/^Done: A verified copy of these keys exists outside this tab/); }, { timeout: 60_000 });
  }, 180_000);

  const storeHistory = async (chains: readonly number[]): Promise<void> => {
    const session = getSessionPublic();
    if (session === undefined) throw new Error('no session');
    const keyId = checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey);
    for (const chainId of chains) {
      const vault = await reconciliation.createCurrentReconciliationVault(chainId, keyId);
      try { await vault.clearRecords(); } finally { vault.lock(); }
    }
  };

  // The reconciliation store keeps the first IndexedDB it opens, so the case that writes history must stay the first to use the in-memory one.
  // Each case: how the export goes, whether scan history is requested, and what the item must then say.
  const cases: readonly { name: string; history: boolean; arrange: () => Promise<void> | void; status: RegExp; blobs: number; message?: RegExp }[] = [
    { name: 'the facts, naming the choice, when history was left out on purpose', history: false, arrange: () => undefined, status: /^Downloaded: Last tag archive downloaded .*Tags in it: 0, without scan history\./, blobs: 1 },
    { name: 'gaps when history is stored for a chain this build does not support', history: true, arrange: () => storeHistory([84532, 777777]), status: /^Downloaded, with gaps: .*NOT in it/, blobs: 1 },
    { name: 'gaps when the history of a chain could not be read', history: true, arrange: () => { vi.spyOn(reconciliation, 'createCurrentReconciliationVault').mockRejectedValue(new Error('unavailable')); }, status: /^Downloaded, with gaps: .*NOT in it/, blobs: 1 },
    { name: 'the facts when history was included and nothing was left out', history: true, arrange: () => undefined, status: /^Downloaded: Last tag archive downloaded .*Tags in it: 0, with scan history\./, blobs: 1 },
    { name: 'Failed when the export throws', history: false, arrange: () => { vi.spyOn(tagArchive, 'exportArchive').mockRejectedValue(new Error('disk full')); }, status: /^Failed: The latest tag archive attempt failed and produced no file/, blobs: 0 },
    { name: 'gaps when the stored history cannot be listed', history: true, arrange: () => { vi.spyOn(reconciliation, 'createCurrentReconciliationVault').mockResolvedValue({ exportEncrypted: () => Promise.resolve('history'), lock: () => undefined } as unknown as reconciliation.ReconciliationVault); vi.stubGlobal('indexedDB', { open: () => { throw new Error('blocked'); } }); }, status: /^Downloaded, with gaps: .*NOT in it/, blobs: 1, message: /could not be listed; any such history is NOT in this archive/ },
  ];
  it.each(cases)('tag archive item says $name', async (c) => {
    if (c.blobs > 0) fastKdf();
    vi.stubGlobal('indexedDB', memoryIndexedDb());
    const user = await open();
    await c.arrange();
    await exportTags(user, c.history);
    await waitFor(() => { expect(tagStatus()).toMatch(c.status); }, { timeout: 60_000 });
    expect(tagStatus()).not.toMatch(/Done/);
    expect(blobs).toHaveLength(c.blobs);
    if (c.message !== undefined) expect(document.body.textContent).toMatch(c.message);
    expect(status('backup-item-keys')).toMatch(/^Not started/);
  }, 120_000);

  it('states that tags saved later are not in the archive, and never turns that into Done', async () => {
    fastKdf();
    const services = makeServices();
    const user = await open(services);
    await exportTags(user, false);
    await waitFor(() => { expect(tagStatus()).toMatch(ARCHIVED); }, { timeout: 60_000 });
    expect(tagStatus()).toMatch(/Tags saved, changed or deleted after that, here or in another tab, are not in it\. Download a new archive to include them\./);
    await services.vault.save(84532, tag);
    await act(async () => { window.dispatchEvent(new Event('focus')); await Promise.resolve(); });
    expect(tagStatus()).toMatch(ARCHIVED);
    expect(tagStatus()).not.toMatch(/Done/);
  }, 120_000);

  it('recovers from Failed after a later export completes', async () => {
    const real = tagArchive.exportArchive;
    vi.spyOn(tagArchive, 'exportArchive').mockRejectedValueOnce(new Error('disk full')).mockImplementation((tags, key, pass, options) => real(tags, key, pass, { ...options, N: 1 << 14 }));
    const user = await open();
    await exportTags(user, false);
    await waitFor(() => { expect(tagStatus()).toMatch(/^Failed/); });
    await exportTags(user, false);
    await waitFor(() => { expect(tagStatus()).toMatch(ARCHIVED); }, { timeout: 60_000 });
  }, 120_000);

  it('describes only the latest attempt when an export fails after an earlier success', async () => {
    const real = tagArchive.exportArchive;
    vi.spyOn(tagArchive, 'exportArchive').mockImplementationOnce((tags, key, pass, options) => real(tags, key, pass, { ...options, N: 1 << 14 })).mockRejectedValueOnce(new Error('disk full'));
    const user = await open();
    await exportTags(user, false);
    await waitFor(() => { expect(tagStatus()).toMatch(ARCHIVED); }, { timeout: 60_000 });
    await exportTags(user, false);
    await waitFor(() => { expect(tagStatus()).toMatch(/^Failed: The latest tag archive attempt failed/); });
    expect(tagStatus()).not.toMatch(/not backed up/);
  }, 120_000);

  it('after the in-panel wipe says to keep the archive, which is now the only copy', async () => {
    fastKdf();
    const services = makeServices();
    const user = await open(services);
    await services.vault.unlock(revealViewingKey());
    await services.vault.save(84532, tag);
    await exportTags(user, false);
    await waitFor(() => { expect(tagStatus()).toMatch(/Tags in it: 1,/); }, { timeout: 60_000 });
    await wipeAll(user);
    await waitFor(() => { expect(tagStatus()).toMatch(/^Local tags deleted: All local tags were deleted after the last archive, which holds 1 tags?\. Keep that archive: it is now the only copy/); });
    await user.click(nav('Home'));
    await user.click(nav('Seller keys'));
    expect(tagStatus()).toMatch(/^Local tags deleted/);
  }, 120_000);

  it('keeps the gap and failure details with the outcome after the view is left and reopened', async () => {
    fastKdf();
    vi.spyOn(reconciliation, 'createCurrentReconciliationVault').mockRejectedValue(new Error('unavailable'));
    const user = await open();
    await exportTags(user, true);
    await waitFor(() => { expect(tagStatus()).toMatch(/^Downloaded, with gaps/); }, { timeout: 60_000 });
    await user.click(nav('Home'));
    await user.click(nav('Seller keys'));
    const item = screen.getByTestId('backup-item-tags');
    expect(tagStatus()).toMatch(/^Downloaded, with gaps/);
    expect(item.textContent).toMatch(/could not be read and is NOT in this archive/);
    expect(item.textContent).not.toMatch(/message below/);

    vi.spyOn(tagArchive, 'exportArchive').mockRejectedValue(new Error('disk full'));
    await exportTags(user, false);
    await waitFor(() => { expect(tagStatus()).toMatch(/^Failed/); });
    await user.click(nav('Home'));
    await user.click(nav('Seller keys'));
    expect(screen.getByTestId('backup-item-tags').textContent).toContain(userMessage(new Error('disk full')));
  }, 120_000);

  it('never unlocks the tag vault on mount, focus, visibility or remount', async () => {
    fastKdf();
    const store = new MemoryTagStore();
    const services = makeServices({ vault: new TagVault(store) });
    const user = await open(services);
    await exportTags(user, false);
    await waitFor(() => { expect(tagStatus()).toMatch(ARCHIVED); }, { timeout: 60_000 });
    services.vault.lock();
    const unlock = vi.spyOn(services.vault, 'unlock');
    await act(async () => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); await Promise.resolve(); });
    await user.click(nav('Home'));
    await user.click(nav('Seller keys'));
    expect(tagStatus()).toMatch(ARCHIVED);
    expect(unlock).not.toHaveBeenCalled();
    expect(services.vault.unlocked).toBe(false);
  }, 120_000);

  it('forgets the outcome when the seller keys are replaced', async () => {
    fastKdf();
    const user = await open();
    await exportTags(user, false);
    await waitFor(() => { expect(tagStatus()).toMatch(ARCHIVED); }, { timeout: 60_000 });
    await act(async () => { clearSession(); generateSession(); await Promise.resolve(); });
    await waitFor(() => { expect(tagStatus()).toMatch(/^Not started/); });
  }, 120_000);
});

/**
 * Browser storage health (BL-05). `navigator.storage` is replaced on the jsdom navigator instance, so the Web Locks
 * stand-in installed by the test setup stays in place. persist() is a spy: every test says when it may have been called.
 */
describe('BackupPanel browser storage health', () => {
  interface FakeStorage { persisted: ReturnType<typeof vi.fn>; persist: ReturnType<typeof vi.fn>; estimate: ReturnType<typeof vi.fn> }
  const install = (script: { persisted?: boolean; persist?: () => Promise<boolean>; usage?: number; quota?: number } = {}): FakeStorage => {
    let persisted = script.persisted ?? false;
    const storage: FakeStorage = {
      persisted: vi.fn(() => Promise.resolve(persisted)),
      persist: vi.fn(() => (script.persist ?? (() => Promise.resolve(false)))().then((granted) => { if (granted) persisted = true; return granted; })),
      estimate: vi.fn(() => Promise.resolve({ usage: script.usage ?? 10, quota: script.quota ?? 1_000 })),
    };
    Object.defineProperty(navigator, 'storage', { value: storage, configurable: true });
    return storage;
  };
  afterEach(() => { delete (navigator as unknown as Record<string, unknown>).storage; });

  const section = (): HTMLElement => screen.getByTestId('backup-storage');
  const settled = async (label: string): Promise<HTMLElement> => {
    const found = await screen.findByTestId('backup-storage');
    await within(found).findByText(label);
    return found;
  };
  const askButton = (): HTMLElement => within(section()).getByRole('button', { name: 'Ask this browser to keep storage for this site' });

  it('says plainly that this is not a backup and that the browser may still remove the data', async () => {
    install({ persisted: true });
    await open();
    const found = await settled('Reported persistent');
    expect(within(found).getByRole('heading', { name: 'Browser storage (not a backup)' })).toBeTruthy();
    expect(found.textContent).toMatch(/This is not a backup\. Seller keys and tags kept only in this browser can still be lost: the browser may remove them when the device runs low on space/);
    expect(found.textContent).toMatch(/Only a copy outside this browser survives that\./);
    expect(found.textContent).toMatch(/it does not make this storage a backup/);
  });

  it('degrades quietly when the browser has no storage manager: no button, no failure, the checklist unchanged', async () => {
    const user = await open();
    const found = await settled('Not reported');
    expect(found.textContent).toMatch(/does not say whether it keeps storage for this site, or its answer could not be read\. Assume it can be cleared\./);
    expect(within(found).queryByRole('button')).toBeNull();
    expect(found.textContent).toMatch(/This is not a backup\./);
    expect(status('backup-item-keys')).toMatch(/^Not started/);
    expect(tagStatus()).toMatch(/^Not started/);
    // Other parts of the panel keep working.
    await user.click(screen.getByRole('button', { name: 'Go to the keystore backup' }));
    expect(document.activeElement?.id).toBe('keystore-backup-h');
  });

  it('reports not persistent and little space, and never asks the browser on mount, focus, visibility or a remount', async () => {
    const storage = install({ persisted: false, usage: 90, quota: 100 });
    const user = await open();
    const found = await settled('Not persistent');
    expect(found.textContent).toMatch(/Not persistent: This browser may clear storage for this site on its own/);
    expect(found.textContent).toMatch(/Little space left: About 90% of the space this browser allows this site is in use, by an estimate from the browser\. New data may fail to save\./);
    expect(storage.persisted).toHaveBeenCalled();
    expect(storage.estimate).toHaveBeenCalled();
    expect(within(found).getByRole('button', { name: 'Ask this browser to keep storage for this site' })).toBeTruthy();
    await act(async () => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); await Promise.resolve(); });
    await user.click(nav('Home'));
    await user.click(nav('Seller keys'));
    await settled('Not persistent');
    expect(storage.persist).not.toHaveBeenCalled();
  });

  it('does not show a space warning when there is room', async () => {
    install({ persisted: false, usage: 10, quota: 1_000 });
    await open();
    const found = await settled('Not persistent');
    expect(found.textContent).not.toMatch(/Little space left/);
  });

  it('asks the browser once, only from the button, and reports a refusal without calling it a backup', async () => {
    const storage = install({ persisted: false });
    const user = await open();
    await settled('Not persistent');
    expect(storage.persist).not.toHaveBeenCalled();
    await user.click(askButton());
    await waitFor(() => { expect(section().textContent).toMatch(/The browser did not agree\. Nothing changed, and it may still clear storage for this site on its own\./); });
    expect(storage.persist).toHaveBeenCalledTimes(1);
    expect(section().textContent).toContain('Not persistent');
    expect(section().textContent).toMatch(/This is not a backup\./);
    // Refused, so the person may ask again, and a second press is a second, explicit request.
    await user.click(askButton());
    await waitFor(() => { expect(storage.persist).toHaveBeenCalledTimes(2); });
  });

  it('shows the browser own report after it agrees, drops the button and never counts it as a backup', async () => {
    const storage = install({ persisted: false, persist: () => Promise.resolve(true) });
    const user = await open();
    await settled('Not persistent');
    await user.click(askButton());
    const found = await settled('Reported persistent');
    expect(storage.persist).toHaveBeenCalledTimes(1);
    expect(found.textContent).toMatch(/The browser agreed\. Download your backups anyway/);
    expect(found.textContent).toMatch(/That is only the report of the browser, and it does not make this storage a backup\./);
    expect(within(found).queryByRole('button')).toBeNull();
    expect(found.textContent).not.toMatch(/Not persistent/);
    // Persistence is not a copy: both backup items are exactly where they were.
    expect(status('backup-item-keys')).toMatch(/^Not started: No copy of these keys exists outside this tab yet/);
    expect(tagStatus()).toMatch(/^Not started/);
    expect(screen.getByTestId('backup-panel').querySelector('[data-status="done"]')).toBeNull();
  });

  it.each([
    ['rejects', () => Promise.reject(new TypeError('opaque origin'))],
    ['throws', () => { throw new TypeError('storage disabled'); }],
  ])('says the browser could not be asked when persist() %s, and the panel keeps working', async (_name, persist) => {
    const storage = install({ persisted: false, persist: persist });
    const user = await open();
    await settled('Not persistent');
    await user.click(askButton());
    await waitFor(() => { expect(section().textContent).toMatch(/This browser could not be asked, or did not answer\. Nothing changed\./); });
    expect(storage.persist).toHaveBeenCalledTimes(1);
    expect(section().textContent).toContain('Not persistent');
    expect(askButton()).toBeTruthy();
  });

  it('marks the button as disabled while the browser decides, so a second press cannot ask twice', async () => {
    let answer: (granted: boolean) => void = () => undefined;
    const storage = install({ persisted: false, persist: () => new Promise<boolean>((resolve) => { answer = resolve; }) });
    const user = await open();
    await settled('Not persistent');
    await user.click(askButton());
    await waitFor(() => { expect(storage.persist).toHaveBeenCalledTimes(1); });
    expect(section().textContent).toMatch(/Waiting for the browser to answer/);
    const button = askButton();
    expect(button.getAttribute('aria-disabled')).toBe('true');
    await user.click(button);
    expect(storage.persist).toHaveBeenCalledTimes(1);
    await act(async () => { answer(false); await Promise.resolve(); });
    await waitFor(() => { expect(section().textContent).toMatch(/The browser did not agree/); });
    expect(askButton().getAttribute('aria-disabled')).toBeNull();
  });

  it('V4-FIXAPP-2: the pressed button keeps the focus while the browser decides and after a refusal; a second Enter asks nothing', async () => {
    let answer: (granted: boolean) => void = () => undefined;
    const storage = install({ persisted: false, persist: () => new Promise<boolean>((resolve) => { answer = resolve; }) });
    const user = await open();
    await settled('Not persistent');
    const button = askButton();
    button.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => { expect(section().textContent).toMatch(/Waiting for the browser to answer/); });
    expect(document.activeElement).toBe(button);
    expect(button.hasAttribute('disabled')).toBe(false); // jsdom keeps the focus on a disabled button, a browser does not
    await user.keyboard('{Enter}');
    expect(storage.persist).toHaveBeenCalledTimes(1);
    await act(async () => { answer(false); await Promise.resolve(); });
    await waitFor(() => { expect(section().textContent).toMatch(/The browser did not agree/); });
    expect(askButton()).toBe(button);
    expect(document.activeElement).toBe(button);
  });

  it('V4-FIXAPP-2: when the browser agrees the button goes away, and the heading of the block takes the focus', async () => {
    install({ persisted: false, persist: () => Promise.resolve(true) });
    const user = await open();
    await settled('Not persistent');
    askButton().focus();
    await user.keyboard('{Enter}');
    const found = await settled('Reported persistent');
    expect(within(found).queryByRole('button')).toBeNull();
    const heading = within(found).getByRole('heading', { name: 'Browser storage (not a backup)' });
    expect(heading.contains(document.activeElement)).toBe(true);
  });

  it('V4-FIXAPP-2: an answer that comes after the reader went on does not take the focus back', async () => {
    let answer: (granted: boolean) => void = () => undefined;
    install({ persisted: false, persist: () => new Promise<boolean>((resolve) => { answer = resolve; }) });
    const user = await open();
    await settled('Not persistent');
    await user.click(askButton());
    const other = screen.getByRole('button', { name: 'Go to the keystore backup' });
    other.focus();
    await act(async () => { answer(true); await Promise.resolve(); });
    await settled('Reported persistent');
    expect(document.activeElement).toBe(other);
  });

  it('drops the earlier answer when the person asks again, so the panel never says waiting and refused at once', async () => {
    const answers: ((granted: boolean) => void)[] = [];
    const storage = install({ persisted: false, persist: () => new Promise<boolean>((resolve) => { answers.push(resolve); }) });
    const user = await open();
    await settled('Not persistent');
    await user.click(askButton());
    await waitFor(() => { expect(storage.persist).toHaveBeenCalledTimes(1); });
    await act(async () => { answers[0]?.(false); await Promise.resolve(); });
    await waitFor(() => { expect(section().textContent).toMatch(/The browser did not agree/); });
    // Second press: the second persist() stays pending, so the panel is waiting and the refusal above is history.
    await user.click(askButton());
    await waitFor(() => { expect(storage.persist).toHaveBeenCalledTimes(2); });
    expect(section().textContent).toMatch(/Waiting for the browser to answer/);
    expect(section().textContent).not.toMatch(/The browser did not agree/);
    expect(within(section()).queryByTestId('backup-storage-answer')).toBeNull();
    // The new answer replaces the wait, and nothing of the first one comes back.
    await act(async () => { answers[1]?.(true); await Promise.resolve(); });
    await waitFor(() => { expect(section().textContent).toMatch(/The browser agreed/); });
    expect(section().textContent).not.toMatch(/Waiting for the browser to answer/);
    expect(section().textContent).not.toMatch(/The browser did not agree/);
  });
});
