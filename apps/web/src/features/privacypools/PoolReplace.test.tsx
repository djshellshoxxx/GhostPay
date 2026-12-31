// @vitest-environment jsdom
import { Vault } from '@ghostpay/external-pools';
import { cleanup, screen, waitFor } from '@testing-library/react';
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
});
