// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setup } from './view.testutil';
import { PASS, button, createVault, enabled, find, installBrowser, passBackup, removeBrowser } from './viewSteps.testutil';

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
    await find('Pool notes');
    expect(await s.aside.get('hdr')).toBe('damaged');
    expect(await s.storage.get('hdr')).not.toBe('damaged');
  }, 60_000);
});
