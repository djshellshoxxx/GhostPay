// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryKeyVaultStore, saveEncryptedVault, setKeyVaultStoreForTests } from '../lib/keyVault';
import { requestAppLock } from '../lib/appLock';
import { clearSession, generateSession, getSessionPublic } from '../lib/session';
import { makeServices, renderApp } from '../test/render';

const PASS = 'violet comet maple lantern';
const DIFFER = 'The two passphrases differ.';
const scrolled = vi.fn<(this: Element, options?: ScrollIntoViewOptions) => void>();

beforeEach(() => {
  clearSession();
  setKeyVaultStoreForTests(new MemoryKeyVaultStore());
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  scrolled.mockClear();
  // jsdom has no layout and no scrollIntoView.
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
});

afterEach(() => {
  cleanup();
  clearSession();
  setKeyVaultStoreForTests(undefined);
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
});

async function openKeys(): Promise<UserEvent> {
  const user = userEvent.setup();
  renderApp(makeServices());
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Seller keys' }));
  return user;
}

const view = (): HTMLElement => screen.getByRole('region', { name: 'Seller keys' });
const follows = (a: Node, b: Node): boolean => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe('an outcome is shown where the action was taken', () => {
  it('explains a refused backup download directly after the download button, and scrolls to it', async () => {
    generateSession();
    const user = await openKeys();
    await user.type(screen.getByLabelText('Repeat passphrase'), 'something else{Enter}');
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(DIFFER);
    expect(follows(screen.getByRole('button', { name: 'Download encrypted keystore' }), alert)).toBe(true);
    expect(follows(alert, screen.getByRole('heading', { name: 'Verify the backup' }))).toBe(true);
    const target = scrolled.mock.contexts.at(-1) as Element;
    expect(target.contains(alert)).toBe(true);
    expect(scrolled).toHaveBeenLastCalledWith({ block: 'nearest' });
    // The same refusal again is a new answer: the view may have been scrolled away since.
    const before = scrolled.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Download encrypted keystore' }));
    expect(scrolled.mock.calls.length).toBeGreaterThan(before);
  });

  it('explains a refused browser vault inside the vault panel', async () => {
    generateSession();
    const user = await openKeys();
    await user.type(await screen.findByLabelText('Repeat vault passphrase'), 'something else');
    await user.click(screen.getByRole('button', { name: 'Save encrypted vault in this browser' }));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(DIFFER);
    expect(alert.closest('section')?.getAttribute('aria-labelledby')).toBe('vault-save-h');
  });

  it('explains a file that is not a keystore next to the import form', async () => {
    const user = await openKeys();
    await user.click(screen.getByText('Import an encrypted keystore'));
    const load = screen.getByRole('button', { name: 'Decrypt and load' });
    await user.click(load);
    const alert = screen.getByRole('alert');
    expect(alert.closest('details')?.contains(load)).toBe(true);
  });

  it('drops a refusal together with its form once keys are loaded', async () => {
    const user = await openKeys();
    await user.click(screen.getByText('Import existing keys (hex)'));
    await user.click(screen.getByRole('button', { name: 'Load keys' }));
    expect(screen.getByRole('alert').closest('details')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    // The hex form left with its refusal; the new outcome replaced it.
    expect(screen.queryByRole('alert')).toBeNull();
    expect(within(view()).getAllByText('New keys generated in memory.')).toHaveLength(1);
  });
});

describe('an outcome does not outlive or interrupt the task it belongs to', () => {
  it('drops a refusal when its form goes away with the keys, instead of repeating it at the top', async () => {
    generateSession();
    const user = await openKeys();
    await user.type(screen.getByLabelText('Repeat passphrase'), 'something else{Enter}');
    expect(screen.getByRole('alert').textContent).toContain(DIFFER);
    scrolled.mockClear();
    act(() => { clearSession(); });
    await screen.findByRole('button', { name: 'Generate new keys' });
    expect(screen.queryByText(DIFFER)).toBeNull();
    expect(scrolled).not.toHaveBeenCalled();
  });

  it('brings the unlocked message into view while the passphrase field keeps focus', async () => {
    generateSession();
    await saveEncryptedVault(PASS, { N: 1 << 14 });
    clearSession();
    const user = await openKeys();
    await user.type(await screen.findByLabelText('Vault passphrase'), `${PASS}{Enter}`);
    const message = await screen.findByText(/^Encrypted vault unlocked/, {}, { timeout: 30_000 });
    expect(document.activeElement).toBe(screen.getByLabelText('Vault passphrase'));
    expect(scrolled.mock.contexts.some((element) => element.contains(message))).toBe(true);
  });

  it('stops saying that a cancelled import is decrypting', async () => {
    const user = await openKeys();
    await user.click(screen.getByText('Import an encrypted keystore'));
    await user.upload(screen.getByLabelText(/^Keystore file/), new File(['{}'], 'keystore.json', { type: 'application/json' }));
    await user.type(screen.getByLabelText('Passphrase'), PASS);
    const slow = vi.spyOn(File.prototype, 'text').mockReturnValue(new Promise(() => undefined));
    try {
      await user.click(screen.getByRole('button', { name: 'Decrypt and load' }));
      expect(screen.getByText('Decrypting…')).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'Cancel keystore import' }));
      expect(screen.queryByText('Decrypting…')).toBeNull();
    } finally { slow.mockRestore(); }
  });

  it('does not pull the page away from a field in another form when the vault save finishes', async () => {
    generateSession();
    const user = await openKeys();
    await user.clear(await screen.findByLabelText(/^New vault passphrase/));
    await user.type(screen.getByLabelText(/^New vault passphrase/), PASS);
    await user.type(screen.getByLabelText('Repeat vault passphrase'), PASS);
    await user.click(screen.getByRole('button', { name: 'Save encrypted vault in this browser' }));
    screen.getByLabelText('Repeat passphrase').focus();
    scrolled.mockClear();
    await screen.findAllByText(/^Encrypted seller vault saved in this browser/, {}, { timeout: 30_000 });
    expect(scrolled).not.toHaveBeenCalled();
  });
});

describe('the browser vault', () => {
  const heading = { name: 'Optional encrypted browser vault' };
  const save = async (user: UserEvent): Promise<void> => {
    // The field starts with a suggested passphrase.
    await user.clear(await screen.findByLabelText(/^New vault passphrase/));
    await user.type(screen.getByLabelText(/^New vault passphrase/), PASS);
    await user.type(screen.getByLabelText('Repeat vault passphrase'), PASS);
    await user.click(screen.getByRole('button', { name: 'Save encrypted vault in this browser' }));
  };
  const startDelete = async (user: UserEvent): Promise<void> => {
    await user.click(await screen.findByRole('button', { name: 'Delete encrypted vault' }));
    await user.type(await screen.findByLabelText('Passphrase of this vault'), PASS);
    await user.click(screen.getByRole('button', { name: 'Confirm delete encrypted vault' }));
  };

  it('keeps focus on the vault section after a save removed its form', async () => {
    generateSession();
    const user = await openKeys();
    await save(user);
    await screen.findAllByText(/^Encrypted seller vault saved in this browser/, {}, { timeout: 30_000 });
    await waitFor(() => { expect(document.activeElement).toBe(screen.getByRole('heading', heading)); });
  });

  it('keeps focus on the view after a delete', async () => {
    generateSession();
    await saveEncryptedVault(PASS, { N: 1 << 14 });
    const user = await openKeys();
    await startDelete(user);
    await screen.findAllByText(/^Encrypted vault deleted/, {}, { timeout: 30_000 });
    await waitFor(() => { expect(document.activeElement).toBe(within(view()).getByRole('heading', { level: 2 })); });
  });

  it('leaves a field in another form alone when a delete finishes', async () => {
    generateSession();
    await saveEncryptedVault(PASS, { N: 1 << 14 });
    const user = await openKeys();
    await startDelete(user);
    screen.getByLabelText('Repeat passphrase').focus();
    scrolled.mockClear();
    await screen.findAllByText(/^Encrypted vault deleted/, {}, { timeout: 30_000 });
    expect(document.activeElement).toBe(screen.getByLabelText('Repeat passphrase'));
    expect(scrolled).not.toHaveBeenCalled();
  });

  it('does not show a failed save of the previous keys inside the form of the new ones', async () => {
    generateSession();
    const user = await openKeys();
    await save(user);
    act(() => { clearSession(); });
    act(() => { generateSession(); });
    const alert = await screen.findByRole('alert', {}, { timeout: 30_000 });
    expect(alert.closest('section.panel')).toBeNull();
  });
});

describe('a message about the keys in memory', () => {
  it('goes away when a lock wipes the keys it says are loaded', async () => {
    const user = await openKeys();
    const key = (digit: string): string => `0x${digit.repeat(64)}`;
    await user.click(screen.getByText('Import existing keys (hex)'));
    await user.type(screen.getByLabelText('Spending private key (64 hex characters)'), key('1'));
    await user.type(screen.getByLabelText('Viewing private key (64 hex characters)'), key('2'));
    await user.type(screen.getByLabelText(/^Invoice-signing private key/), key('3'));
    await user.click(screen.getByRole('button', { name: 'Load keys' }));
    expect(screen.getByText('Keys loaded into memory.')).toBeTruthy();
    act(() => { requestAppLock(); });
    await waitFor(() => { expect(getSessionPublic()).toBeUndefined(); });
    expect(screen.queryByText('Keys loaded into memory.')).toBeNull();
  });
});

describe('outcomes of a key change are announced', () => {
  // The key change retires the shell's live region (SessionPresentationBoundary), so the view needs its own.
  it('speaks generated and wiped keys through a status region that was already on the page', async () => {
    const user = await openKeys();
    const status = screen.getAllByRole('status').filter((e) => view().contains(e));
    await user.click(screen.getByRole('button', { name: 'Generate new keys' }));
    expect(status.some((e) => e.isConnected && /New keys generated in memory/.test(e.textContent))).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Wipe keys from memory' }));
    await user.click(await screen.findByRole('button', { name: 'Wipe the unsaved keys' }));
    await waitFor(() => { expect(getSessionPublic()).toBeUndefined(); });
    expect(status.some((e) => e.isConnected && /wiped/i.test(e.textContent))).toBe(true);
  });
});

describe('focus stays in the task when the pressed control goes away', () => {
  it('moves from Generate to the backup steps and from Wipe to the view heading', async () => {
    const user = await openKeys();
    screen.getByRole('button', { name: 'Generate new keys' }).focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Back up your keys: 2 required steps' }));
    screen.getByRole('button', { name: 'Wipe keys from memory' }).focus();
    await user.keyboard('{Enter}');
    const confirm = await screen.findByRole('button', { name: 'Wipe the unsaved keys' });
    confirm.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => { expect(document.activeElement).toBe(screen.getByRole('heading', { level: 2, name: 'Seller keys' })); });
  });

  it('does not take focus when the keys change without an action in this view', async () => {
    await openKeys();
    (document.activeElement as HTMLElement | null)?.blur();
    generateSession();
    await screen.findByRole('heading', { name: 'Back up your keys: 2 required steps' });
    expect(document.activeElement).toBe(document.body);
  });
});
