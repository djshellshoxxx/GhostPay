// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { captureSessionGuard, clearSession, generateSession, importSession, markKeystoreDownloaded, type SessionBackup } from '../lib/session';
import { renderApp, setHash } from '../test/render';
import { nextBackupStep } from './BackupChecklist';

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  setHash('');
});

async function openSellerKeys(): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  renderApp();
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Seller keys' }));
  return user;
}

const checklist = (): HTMLElement => screen.getByRole('region', { name: 'Back up your keys: 2 required steps' });
function steps(): readonly [HTMLElement, HTMLElement] {
  const items = within(checklist()).getAllByRole('listitem');
  expect(items).toHaveLength(2);
  return [items[0] as HTMLElement, items[1] as HTMLElement];
}

describe('nextBackupStep (session evidence only)', () => {
  const backup = (over: Partial<SessionBackup>): SessionBackup => ({ backedUp: false, verified: false, signerOnly: false, waived: false, vaultStepUp: false, ...over });
  it.each<[string, SessionBackup | undefined, ReturnType<typeof nextBackupStep>]>([
    ['no summary', undefined, 'download'],
    ['nothing saved', backup({}), 'download'],
    ['waiver typed: still has to download', backup({ waived: true }), 'download'],
    ['signer missing from the copy', backup({ signerOnly: true }), 'download'],
    ['downloaded, not reopened', backup({ backedUp: true }), 'verify'],
    ['verified', backup({ backedUp: true, verified: true }), 'complete'],
  ])('%s', (_name, b, expected) => {
    expect(nextBackupStep(b)).toBe(expected);
  });

  it('a waiver never completes the checklist', () => {
    expect(nextBackupStep(backup({ waived: true, signerOnly: true }))).not.toBe('complete');
  });
});

describe('Seller keys backup checklist', () => {
  it('shows both required steps before the waiver and moves focus to the download form', async () => {
    generateSession();
    const user = await openSellerKeys();
    const region = checklist();
    const waivers = screen.getAllByText(/To continue without a backup, type/);
    expect(waivers.length).toBeGreaterThan(0);
    // DOCUMENT_POSITION_FOLLOWING: every waiver comes after the checklist in reading order.
    for (const waiver of waivers) expect(region.compareDocumentPosition(waiver) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const [download, verify] = steps();
    expect(download.getAttribute('aria-current')).toBe('step');
    expect(download.textContent).toContain('Next step');
    expect(verify.getAttribute('aria-current')).toBeNull();
    expect(verify.textContent).toContain('Not started');
    await user.click(within(region).getByRole('button', { name: 'Go to step 1: download' }));
    expect(document.activeElement?.id).toBe('keystore-backup-h');
    // The download itself is the primary action of the backup form.
    expect(screen.getByRole('button', { name: 'Download encrypted keystore' }).className).toContain('btn-primary');
  });

  it('after a download, step 2 is current and its button reaches the verify form', async () => {
    generateSession();
    markKeystoreDownloaded(captureSessionGuard());
    const user = await openSellerKeys();
    const [download, verify] = steps();
    expect(download.textContent).toContain('Done');
    expect(download.getAttribute('aria-current')).toBeNull();
    expect(verify.getAttribute('aria-current')).toBe('step');
    await user.click(within(checklist()).getByRole('button', { name: 'Go to step 2: check the file' }));
    const verifyPanel = screen.getByRole('region', { name: 'Verify the backup' });
    expect(verifyPanel.contains(document.activeElement)).toBe(true);
  });

  it('explains the signer-only risk without claiming payments would be lost', async () => {
    importSession({ spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32) });
    await openSellerKeys();
    const text = checklist().textContent ?? '';
    expect(text).toContain('Payments stay sweepable with the spending and viewing keys you imported.');
    expect(text).not.toContain('those payments are lost too');
  });

  it('is not shown without keys', async () => {
    await openSellerKeys();
    expect(screen.queryByRole('region', { name: 'Back up your keys: 2 required steps' })).toBeNull();
  });
});
