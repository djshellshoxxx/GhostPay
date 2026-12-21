// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MemoryKeyVaultStore, saveEncryptedVault, setKeyVaultStoreForTests } from '../lib/keyVault';
import { clearSession, generateSession, getSessionPublic } from '../lib/session';
import { makeServices, renderApp } from '../test/render';

const passphrase = 'violet comet maple lantern';
let store: MemoryKeyVaultStore;

beforeEach(() => {
  clearSession();
  store = new MemoryKeyVaultStore();
  setKeyVaultStoreForTests(store);
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  clearSession();
  setKeyVaultStoreForTests(undefined);
});

async function open(): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  renderApp(makeServices());
  within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Seller keys' }).focus();
  await user.keyboard('{Enter}');
  return user;
}

async function expectSafeFocus(name: string): Promise<void> {
  const cancel = await screen.findByRole('button', { name: 'Cancel' });
  expect(document.activeElement === cancel).toBe(true);
  const warning = screen.getByRole('alertdialog', { name });
  expect(warning.contains(cancel)).toBe(true);
  const description = document.getElementById(warning.getAttribute('aria-describedby') ?? '');
  expect(description?.textContent).toBeTruthy();
}

it('makes another Enter cancel wiping unsaved keys and lets Escape dismiss from the destructive button', async () => {
  const seller = generateSession();
  const user = await open();
  const wipe = screen.getByRole('button', { name: 'Wipe keys from memory' });
  wipe.focus();
  await user.keyboard('{Enter}');
  await expectSafeFocus('Wipe the unsaved keys');
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(wipe);
  expect(getSessionPublic()).toBe(seller);
  await user.keyboard('{Enter}');
  await expectSafeFocus('Wipe the unsaved keys');
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Wipe the unsaved keys' }));
  await user.keyboard('{Escape}');
  expect(document.activeElement).toBe(wipe);
  expect(getSessionPublic()).toBe(seller);
});

it('restores a saved vault by keyboard and clears delete authorization on Escape without changing its ciphertext', async () => {
  const seller = generateSession();
  await saveEncryptedVault(passphrase, { N: 1 << 14 });
  const ciphertext = await store.get();
  clearSession();
  const user = await open();
  (await screen.findByLabelText('Vault passphrase')).focus();
  await user.keyboard(passphrase + '{Enter}');
  await waitFor(() => { expect(getSessionPublic()?.metaAddress).toBe(seller.metaAddress); }, { timeout: 30_000 });
  const deleteVault = (): HTMLElement => screen.getByRole('button', { name: 'Delete encrypted vault' });
  deleteVault().focus();
  await user.keyboard('{Enter}');
  await expectSafeFocus('Confirm delete encrypted vault');
  await user.tab({ shift: true });
  expect(document.activeElement).toBe(screen.getByLabelText('Passphrase of this vault'));
  await user.keyboard('draft{Escape}');
  expect(document.activeElement).toBe(deleteVault());
  await user.keyboard('{Enter}');
  await expectSafeFocus('Confirm delete encrypted vault');
  expect(screen.getByLabelText<HTMLInputElement>('Passphrase of this vault').value).toBe('');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm delete encrypted vault' }).disabled).toBe(true);
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(deleteVault());
  expect(await store.get()).toBe(ciphertext);
  expect(getSessionPublic()?.metaAddress).toBe(seller.metaAddress);
});

it('returns to Unlock on Escape while keeping the current unsaved keys in memory', async () => {
  generateSession();
  await saveEncryptedVault(passphrase, { N: 1 << 14 });
  clearSession();
  const unsaved = generateSession();
  const user = await open();
  (await screen.findByLabelText('Vault passphrase')).focus();
  await user.keyboard(passphrase + '{Enter}');
  await expectSafeFocus('Replace the unsaved keys');
  await user.keyboard('{Escape}');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Unlock saved vault' }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(getSessionPublic()).toBe(unsaved);
});

it('forgets a locked vault deletion phrase on Escape and offers no cancellation once deletion starts', async () => {
  generateSession();
  await saveEncryptedVault(passphrase, { N: 1 << 14 });
  clearSession();
  const user = await open();
  const action = 'Confirm delete encrypted vault';
  (await screen.findByRole('button', { name: 'Delete encrypted vault' })).focus();
  await user.keyboard('{Enter}');
  await expectSafeFocus(action);
  await user.tab({ shift: true });
  await user.keyboard(action + '{Escape}');
  await user.keyboard('{Enter}');
  await expectSafeFocus(action);
  const phrase = screen.getByLabelText<HTMLInputElement>(/This vault may be the only copy/);
  expect(phrase.value).toBe('');
  const confirm = screen.getByRole<HTMLButtonElement>('button', { name: action });
  expect(confirm.disabled).toBe(true);

  // Delay only the storage commit, keeping the vault's record and session checks intact.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const remove = store.delete.bind(store);
  store.delete = async (expected, unchanged) => { await gate; await remove(expected, unchanged); };
  try {
    await user.tab({ shift: true });
    await user.keyboard(action);
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(confirm);
    await user.keyboard('{Enter}');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
    phrase.focus();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog', { name: action })).toBeTruthy();
  } finally {
    release();
  }
  const messages = await screen.findAllByText('Encrypted vault deleted from this browser.');
  expect(messages).toHaveLength(2);
  expect(messages.some((message) => message.getAttribute('role') === 'status')).toBe(true);
  expect(await store.get()).toBeUndefined();
});
