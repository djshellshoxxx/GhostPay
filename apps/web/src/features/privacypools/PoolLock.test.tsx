// @vitest-environment jsdom
import { Vault } from '@ghostpay/external-pools';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyAppLock } from '../../lib/appLock';
import { setup } from './view.testutil';
import { PASS, createVault, enabled, installBrowser, removeBrowser, type Setup, type User } from './viewSteps.testutil';

beforeEach(installBrowser);
afterEach(() => { removeBrowser(); vi.restoreAllMocks(); });

/** Starts an unlock that stays in flight until released, as scrypt would. */
async function slowUnlock(user: User, s: Setup): Promise<{ view: ReturnType<Setup['view']>; finish: () => Promise<Vault> }> {
  const view = s.view();
  await createVault(user);
  await user.click(screen.getByRole('button', { name: 'Lock pool vault' }));
  const real = Vault.open.bind(Vault);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let opened: Promise<Vault> | undefined;
  vi.spyOn(Vault, 'open').mockImplementation((storage, password) => (opened = gate.then(() => real(storage, password))));
  await user.type(await screen.findByLabelText('Pool vault password'), PASS);
  await user.click(screen.getByRole('button', { name: 'Unlock' }));
  return { view, finish: async () => { release(); return act(() => opened!); } };
}

describe('an unlock that finishes late', () => {
  it('does not open the vault after the app locked', async () => {
    const user = userEvent.setup();
    const { finish } = await slowUnlock(user, setup());
    act(() => { notifyAppLock('manual'); });
    const vault = await finish();
    await enabled('Unlock');
    expect(screen.queryByText('Pool notes')).toBeNull();
    await expect(vault.listNotes()).rejects.toThrow();
  }, 60_000);

  it('locks the vault when the view is already gone', async () => {
    const user = userEvent.setup();
    const { view, finish } = await slowUnlock(user, setup());
    view.unmount();
    const vault = await finish();
    await vi.waitFor(() => expect(vault.listNotes()).rejects.toThrow());
  }, 60_000);
});
