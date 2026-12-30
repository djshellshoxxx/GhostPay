// @vitest-environment jsdom
import { Vault } from '@ghostpay/external-pools';
import { PrivacyPoolsSession } from '@ghostpay/external-pools-privacypools';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyAppLock } from '../../lib/appLock';
import { setup } from './view.testutil';
import {
  PASS, button, createVault, deposit, enabled, find, installBrowser, passBackup, removeBrowser, reviewDeposit, reviewRegion, signReview,
  type Setup, type User,
} from './viewSteps.testutil';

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

/** Holds the next `method` call to the node until released. */
function holdRpc(s: Setup, method: string): { reached: Promise<void>; release: () => void } {
  const node = s.rpc as { request: Setup['rpc']['request'] };
  const request = node.request;
  let arrived: () => void = () => undefined;
  let release: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => { arrived = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  node.request = async (m, p) => {
    if (m === method) {
      arrived();
      await gate;
    }
    return request(m, p);
  };
  return { reached, release };
}

const lockButton = () => screen.getByRole('button', { name: 'Lock pool vault' });

async function usdcReady(user: User, s: Setup): Promise<void> {
  s.view();
  await createVault(user);
  await passBackup(user);
  await user.click(await screen.findByRole('radio', { name: 'USDC (test)' }));
}

describe('a locked pool vault broadcasts nothing', () => {
  it('sends no approval for a USDC deposit that was being signed', async () => {
    const user = userEvent.setup();
    const s = setup({ usdc: true });
    await usdcReady(user, s);
    const region = await reviewDeposit(user, s, '1.5', /Amount \(USDC\)/);
    const node = holdRpc(s, 'eth_estimateGas');
    const run = vi.spyOn(PrivacyPoolsSession.prototype, 'deposit');
    await signReview(user, region);
    await node.reached;
    await user.click(lockButton());
    node.release();
    await expect(run.mock.results[0]!.value as Promise<unknown>).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    expect(s.raws).toEqual([]);
    expect(s.env.allowance).toBe(0n);
  }, 60_000);

  it('sends no allowance reset, which goes past the session', async () => {
    const user = userEvent.setup();
    const s = setup({ usdc: true });
    s.env.allowance = 5n;
    const created = vi.spyOn(Vault, 'create');
    await usdcReady(user, s);
    const vault = await (created.mock.results[0]!.value as Promise<Vault>);
    await user.click(await button('Read balances'));
    await user.click(await screen.findByRole('radio', { name: new RegExp(s.owner) }));
    await user.click(await button('Reset the allowance'));
    const region = await reviewRegion();
    const node = holdRpc(s, 'eth_estimateGas');
    await signReview(user, region);
    await node.reached;
    // The vault alone: the view stays, so the outcome can be read.
    vault.lock();
    node.release();
    await waitFor(() => { expect(screen.queryByText('Working. Keep this tab open.')).toBeNull(); }, { timeout: 10_000 });
    expect(s.raws).toEqual([]);
    expect(s.env.allowance).toBe(5n);
    await find('Nothing was sent.');
  }, 60_000);

  it('sends no return to the depositing address', async () => {
    const user = userEvent.setup();
    const s = setup();
    await deposit(user, s);
    await user.click(await enabled('Prepare return'));
    const region = await reviewRegion();
    const node = holdRpc(s, 'eth_estimateGas');
    const run = vi.spyOn(PrivacyPoolsSession.prototype, 'ragequit');
    await signReview(user, region);
    await node.reached;
    await user.click(lockButton());
    node.release();
    await expect(run.mock.results[0]!.value as Promise<unknown>).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    expect(s.raws).toHaveLength(1);
  }, 60_000);
});
