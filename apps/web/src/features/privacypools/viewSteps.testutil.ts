/** Shared steps of the view tests: a browser with IndexedDB and tab locks, and the path up to a deposit. */
import { Vault } from '@ghostpay/external-pools';
import { decodeNoteData } from '@ghostpay/external-pools-privacypools';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { clearSession } from '../../lib/session';
import * as appState from '../../state';
import { installTestLocks } from '../../test/locks';
import { memoryIndexedDb } from '../../test/memoryIndexedDb';
import type { setup } from './view.testutil';

export const PASS = 'violet comet maple lantern';
export type User = ReturnType<typeof userEvent.setup>;
export type Setup = ReturnType<typeof setup>;

let downloaded: Blob | undefined;

export function installBrowser(): void {
  installTestLocks();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  appState.resetSweepAttemptsForTests();
  downloaded = undefined;
  URL.createObjectURL = vi.fn((b: Blob) => { downloaded = b; return 'blob:x'; });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
}

export function removeBrowser(): void {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

export const find = (text: RegExp | string) => screen.findByText(text, {}, { timeout: 10_000 });
/**
 * The wait for anything that follows a restore. A restore derives the vault key several times over, and V8 coverage
 * makes scrypt about ten times slower: seconds on an idle machine, more than the usual wait on a busy runner.
 */
export const afterRestore = (text: RegExp | string) => screen.findByText(text, {}, { timeout: 30_000 });
export const button = (name: RegExp | string) => screen.findByRole('button', { name }, { timeout: 10_000 });
export const fileText = (b: Blob) => new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => { resolve(r.result as string); }; r.readAsText(b); });
export const reviewRegion = () => screen.findByRole('region', { name: 'These exact transactions will be signed' }, { timeout: 10_000 });
export const enabled = async (name: RegExp | string): Promise<HTMLElement> => {
  const found = await button(name);
  await waitFor(() => { if ((found as HTMLButtonElement).disabled) throw new Error('still disabled'); }, { timeout: 10_000 });
  return found;
};

export async function createVault(user: User): Promise<void> {
  await user.type(await screen.findByLabelText('Pool vault password'), PASS);
  await user.type(screen.getByLabelText('Repeat the password'), PASS);
  await user.click(screen.getByRole('button', { name: 'Create pool vault' }));
  await find('Pool notes');
}

/** Saves a backup and checks the saved file. @returns The file's text. */
export async function passBackup(user: User): Promise<string> {
  await user.type(await screen.findByLabelText('Backup password'), PASS);
  await user.click(screen.getByRole('button', { name: 'Save encrypted backup' }));
  await waitFor(() => { if (downloaded === undefined) throw new Error('no download'); }, { timeout: 10_000 });
  const text = await fileText(downloaded!);
  await user.upload(screen.getByLabelText('Saved backup file'), new File([text], 'backup.json', { type: 'application/json' }));
  await user.click(screen.getByRole('button', { name: 'Check saved backup' }));
  await find(/A saved backup was checked/);
  return text;
}

export async function reviewDeposit(user: User, s: Setup, amount = '0.5', label: RegExp = /Amount \(ETH\)/): Promise<HTMLElement> {
  await user.click(await button('Read balances'));
  await user.click(await screen.findByRole('radio', { name: new RegExp(s.owner) }));
  await user.type(screen.getByLabelText(label), amount);
  await user.click(await enabled('Review deposit'));
  return reviewRegion();
}

export async function signReview(user: User, region: HTMLElement): Promise<void> {
  const ack = within(region).queryByRole('checkbox');
  if (ack !== null) await user.click(ack);
  await user.click(within(region).getByRole('button', { name: 'Sign and send' }));
}

/** Deposits half an ETH and waits for the note. */
export async function deposit(user: User, s: Setup): Promise<void> {
  s.view();
  await createVault(user);
  await passBackup(user);
  await signReview(user, await reviewDeposit(user, s));
  await find('In the pool');
}

/** Puts the note on the approval list, as the list service would. */
export async function approve(s: Setup): Promise<void> {
  const vault = await Vault.open(s.storage, PASS);
  const [note] = await vault.listNotes();
  s.env.aspLeaves.push(decodeNoteData(note!.adapterData).label);
  vault.lock();
}

/** As if this browser's site data was lost. */
export async function wipe(s: Setup): Promise<void> {
  cleanup();
  for (const key of await s.storage.keys()) await s.storage.delete(key);
}

export async function restore(user: User, text: string): Promise<void> {
  await user.upload(await screen.findByLabelText('Backup file'), new File([text], 'backup.json', { type: 'application/json' }));
  await user.type(screen.getByLabelText('Backup password'), PASS);
  await user.click(screen.getByRole('button', { name: 'Restore' }));
  await afterRestore(/A saved backup was checked/);
}
