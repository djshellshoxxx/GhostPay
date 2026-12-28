// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryKeyVaultStore, setKeyVaultStoreForTests } from '../lib/keyVault';
import {
  VECTOR_CHAIN, VECTOR_PASS, VECTORS, captureDownloads, codeRpc, loadVectorSeller, vectorAnnouncement, vectorMatch,
} from '../lib/paymentKeyExport.testutil';
import { clearSession, generateSession, getSessionPublic, importSession } from '../lib/session';
import { StealthExportPayment } from './StealthExportPayment';
import { StealthExportRecovery } from './StealthExportRecovery';

const rawWarning = 'Download a plain-text private key?';
const download = 'Download the private key';
let downloads: ReturnType<typeof captureDownloads>;

beforeEach(() => {
  clearSession();
  setKeyVaultStoreForTests(new MemoryKeyVaultStore());
  downloads = captureDownloads();
});

afterEach(() => {
  cleanup();
  downloads.restore();
  setKeyVaultStoreForTests(undefined);
  clearSession();
});

async function openRecovery(user: ReturnType<typeof userEvent.setup>, text: string): Promise<void> {
  render(<StealthExportRecovery announce={vi.fn()} />);
  await user.upload(screen.getByLabelText('Recovery file'), new File([text], 'export.json', { type: 'application/json' }));
  await user.type(await screen.findByLabelText('Export file passphrase'), VECTOR_PASS);
  await user.click(screen.getByRole('button', { name: 'Open export' }));
}

async function escapeConfirmation(user: ReturnType<typeof userEvent.setup>, name: string, action: string): Promise<void> {
  const group = await screen.findByRole('group', { name });
  expect(document.activeElement).toBe(group);
  // Escape must also work after the user tabs onto the destructive action.
  await user.tab();
  expect(document.activeElement).toBe(within(group).getByRole('button', { name: action }));
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('group', { name })).toBeNull();
  expect(downloads.files).toHaveLength(0);
}

it('Escape clears the payment credential and returns focus to Payment details when Prepare becomes disabled', async () => {
  loadVectorSeller();
  const user = userEvent.setup();
  const rpc = codeRpc();
  render(<StealthExportPayment match={vectorMatch('a1')} chainId={VECTOR_CHAIN} rpc={rpc} announce={vi.fn()} />);
  const details = screen.getByRole('button', { name: 'Payment details' });
  await user.click(details);
  const credential = 'Passphrase of your encrypted vault';
  const prepare = 'Prepare the private key download';
  await user.type(screen.getByLabelText(credential), VECTOR_PASS);
  await user.click(screen.getByRole('button', { name: prepare }));
  await escapeConfirmation(user, rawWarning, download);
  expect(screen.getByLabelText<HTMLInputElement>(credential).value).toBe('');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: prepare }).disabled).toBe(true);
  expect(details.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(details);
  expect(rpc.calls).toEqual([]);
});

it('Escape returns to the selected payment in a recovered archive, including when the selection changes', async () => {
  const user = userEvent.setup();
  await openRecovery(user, VECTORS.files.archive.text);
  const entries = await screen.findAllByRole('button', { name: /^Download private key for / }, { timeout: 30_000 });
  expect(entries).toHaveLength(3);
  // The archive lists a4, a1, a2. Check a non-first row and then index zero.
  for (const id of ['a1', 'a4'] as const) {
    const name = `Download private key for ${vectorAnnouncement(id).announcement.stealthAddress}`;
    await user.click(screen.getByRole('button', { name }));
    await escapeConfirmation(user, rawWarning, download);
    expect(document.activeElement).toBe(screen.getByRole('button', { name }));
  }
});

it.each([
  ['unbacked', 'The keys loaded now have no verified backup'],
  ['saved', 'Replace the currently loaded keys?'],
] as const)('Escape cancels replacement of %s keys and returns focus to Load', async (status, warning) => {
  const current = status === 'unbacked' ? generateSession()
    : importSession({ spendingKeyHex: '44'.repeat(32), viewingKeyHex: '55'.repeat(32), signingKeyHex: '66'.repeat(32) });
  const user = userEvent.setup();
  await openRecovery(user, VECTORS.files.master.text);
  const load = await screen.findByRole<HTMLButtonElement>('button', { name: 'Load these spending and viewing keys' }, { timeout: 30_000 });
  await user.click(load);
  await escapeConfirmation(user, warning, 'Replace the loaded keys');
  expect(getSessionPublic()).toBe(current);
  expect(load.disabled).toBe(false);
  expect(document.activeElement).toBe(load);
});
