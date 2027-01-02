// @vitest-environment jsdom
import { Vault } from '@ghostpay/external-pools';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setup } from './view.testutil';
import { PASS, button, createVault, deposit, enabled, fileText, find, installBrowser, passBackup, removeBrowser, afterRestore } from './viewSteps.testutil';

beforeEach(installBrowser);
afterEach(removeBrowser);

describe('a browser that already has a pool vault', () => {
  it('restores a backup over it only after confirmation, keeping the old vault aside', async () => {
    const user = userEvent.setup();
    const s = setup();
    s.view();
    await createVault(user);
    const backup = await passBackup(user);
    await user.click(screen.getByRole('button', { name: 'Lock pool vault' }));
    // What is stored now no longer opens.
    await s.storage.set('hdr', 'damaged');
    await user.type(await screen.findByLabelText('Pool vault password'), PASS);
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    await find(/The pool vault could not be read/);

    await user.upload(screen.getByLabelText('Backup file'), new File([backup], 'backup.json', { type: 'application/json' }));
    await user.type(screen.getByLabelText('Backup password'), PASS);
    const replace = await button('Replace with backup');
    expect((replace as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: /Move the current vault aside/ }));
    await user.click(await enabled('Replace with backup'));
    await afterRestore('Pool notes');
    expect(await s.aside.get('hdr')).toBe('damaged');
    expect(await s.storage.get('hdr')).not.toBe('damaged');
  }, 60_000);

  it('brings the pool notes back when the backup replaces a vault that lacks them', async () => {
    const user = userEvent.setup();
    const s = setup();
    await deposit(user, s);
    // A backup made after the deposit: it holds the note.
    const saved = vi.spyOn(URL, 'createObjectURL');
    saved.mockClear();
    await user.type(screen.getByLabelText('Backup password'), PASS);
    await user.click(await enabled('Save encrypted backup'));
    await waitFor(() => { expect(saved).toHaveBeenCalled(); }, { timeout: 10_000 });
    const backup = await fileText(saved.mock.lastCall![0] as Blob);
    cleanup();
    // The vault in this browser is now another one, without the note.
    for (const key of await s.storage.keys()) await s.storage.delete(key);
    (await Vault.create(s.storage, 'another vault password', s.runtime.kdf)).lock();
    s.view();

    await user.upload(await screen.findByLabelText('Backup file'), new File([backup], 'backup.json', { type: 'application/json' }));
    await user.type(screen.getByLabelText('Backup password'), PASS);
    await user.click(screen.getByRole('checkbox', { name: /Move the current vault aside/ }));
    await user.click(await enabled('Replace with backup'));
    await afterRestore('In the pool');
    expect(screen.getByText(s.owner).closest('li')!.textContent).toMatch(/^0\.\d+ ETH/);
    const restored = await Vault.open(s.storage, PASS);
    expect((await restored.listNotes()).map((n) => [n.depositor, n.state])).toEqual([[s.owner, 'confirmed']]);
    restored.lock();
  }, 60_000);

  it('blocks double-submit and concurrent Replace while Unlock is running in VaultGate', async () => {
    const user = userEvent.setup();
    const s = setup();
    await s.storage.set('hdr', 'present');
    const asideSpy = vi.spyOn(s.runtime, 'aside');
    let rejectUnlock: (error: Error) => void = () => undefined;
    const openSpy = vi.spyOn(Vault, 'open').mockImplementation(() => new Promise<Vault>((_resolve, reject) => {
      rejectUnlock = reject;
    }));
    try {
      s.view();
      await user.type(await screen.findByLabelText('Pool vault password'), PASS);
      await user.upload(screen.getByLabelText('Backup file'), new File(['{}'], 'backup.json', { type: 'application/json' }));
      await user.type(screen.getByLabelText('Backup password'), PASS);
      const unlockBtn = await enabled('Unlock');
      const replaceBtn = await button('Replace with backup');
      // Direct submit without confirming must not invoke aside() even when idle.
      fireEvent.submit(replaceBtn.closest('form')!);
      expect(asideSpy).not.toHaveBeenCalled();

      await user.click(screen.getByRole('checkbox', { name: /Move the current vault aside/ }));
      await enabled('Replace with backup');
      await user.click(unlockBtn);
      await waitFor(() => { expect(openSpy).toHaveBeenCalledTimes(1); });
      expect((unlockBtn as HTMLButtonElement).disabled).toBe(true);
      expect((replaceBtn as HTMLButtonElement).disabled).toBe(true);

      // Even a direct form submit while busy cannot start a second Unlock or invoke aside().
      fireEvent.submit(unlockBtn.closest('form')!);
      fireEvent.submit(replaceBtn.closest('form')!);
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(asideSpy).not.toHaveBeenCalled();

      await act(async () => {
        rejectUnlock(new Error('unlock failed'));
        await Promise.resolve();
      });
      await waitFor(() => { expect((unlockBtn as HTMLButtonElement).disabled).toBe(false); });
      expect((replaceBtn as HTMLButtonElement).disabled).toBe(false);

      // Unreadable file.text() must reject before allocating aside().
      const broken = new File(['{}'], 'broken.json', { type: 'application/json' });
      const textSpy = vi.spyOn(broken, 'text').mockRejectedValueOnce(new Error('unreadable'));
      await user.upload(screen.getByLabelText('Backup file'), broken);
      await user.click(await enabled('Replace with backup'));
      await waitFor(() => { expect(textSpy).toHaveBeenCalledOnce(); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      await waitFor(() => { expect((replaceBtn as HTMLButtonElement).disabled).toBe(false); });
      expect(asideSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      asideSpy.mockRestore();
    }
  });

  it('treats headerless leftover records as an existing vault so create is blocked and replace requires confirmation', async () => {
    const s = setup();
    await s.storage.set('note:orphan', 'ciphertext');
    s.view();

    expect(await screen.findByRole('heading', { name: 'Restore a backup over this vault' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create pool vault' })).toBeNull();
    const replace = await button('Replace with backup');
    expect((replace as HTMLButtonElement).disabled).toBe(true);
    expect(await s.storage.get('note:orphan')).toBe('ciphertext');
  });

  it('refuses unconfirmed restore when another tab creates a vault after mount and flips to confirmation mode', async () => {
    const user = userEvent.setup();
    const s = setup();
    const asideSpy = vi.spyOn(s.runtime, 'aside');
    try {
      s.view();
      await user.upload(await screen.findByLabelText('Backup file'), new File(['{}'], 'backup.json', { type: 'application/json' }));
      await user.type(screen.getByLabelText('Backup password'), PASS);

      // Simulate another tab creating a vault after VaultGate checked empty storage on mount.
      await s.storage.set('hdr', 'late-vault');
      await user.click(await enabled('Restore'));

      await find(/The pool vault could not be read/);
      expect(await screen.findByRole('heading', { name: 'Restore a backup over this vault' })).toBeTruthy();
      expect(await s.storage.get('hdr')).toBe('late-vault');
      expect(asideSpy).not.toHaveBeenCalled();
    } finally {
      asideSpy.mockRestore();
    }
  });

  it.each([
    ['existing vault replace mode', true],
    ['empty storage restore mode', false],
  ])('rejects an oversized backup file before reading it or calling aside() in %s', async (_mode, hasExisting) => {
    const user = userEvent.setup();
    const s = setup();
    if (hasExisting) await s.storage.set('hdr', 'present');
    const asideSpy = vi.spyOn(s.runtime, 'aside');
    const oversized = new File(['{}'], 'oversized.json', { type: 'application/json' });
    Object.defineProperty(oversized, 'size', { value: 16 * 1024 * 1024 + 1 });
    const textSpy = vi.spyOn(oversized, 'text');
    try {
      s.view();
      await user.upload(await screen.findByLabelText('Backup file'), oversized);
      await user.type(screen.getByLabelText('Backup password'), PASS);
      if (hasExisting) {
        await user.click(screen.getByRole('checkbox', { name: /Move the current vault aside/ }));
        await user.click(await enabled('Replace with backup'));
      } else {
        await user.click(await enabled('Restore'));
      }
      await find('This backup file could not be used. Check the file and its password.');
      expect(textSpy).not.toHaveBeenCalled();
      expect(asideSpy).not.toHaveBeenCalled();
    } finally {
      asideSpy.mockRestore();
    }
  });

  it('shows a retryable storage-unavailable message when opening storage fails on mount', async () => {
    const user = userEvent.setup();
    const s = setup();
    const keysSpy = vi.spyOn(s.storage, 'keys').mockRejectedValueOnce(new Error('storage blocked'));
    try {
      s.view();
      await find('Browser storage could not be opened right now. Nothing was deleted. Check that storage is allowed, then check again.');
      await user.click(await button('Check again'));
      expect(await screen.findByRole('button', { name: 'Create pool vault' })).toBeTruthy();
      expect(keysSpy).toHaveBeenCalledTimes(2);
    } finally {
      keysSpy.mockRestore();
    }
  });
});
