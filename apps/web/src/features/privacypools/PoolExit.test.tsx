// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PrivacyPoolsSession, decodeRelayData } from '@ghostpay/external-pools-privacypools';
import type { Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCAN_PRIVACY_KEY } from '../../lib/scanPrivacy';
import { clearSession } from '../../lib/session';
import { setup } from './view.testutil';
import {
  PASS, approve, button, deposit, enabled, find, installBrowser, removeBrowser, reviewDeposit, signReview, type Setup, type User,
} from './viewSteps.testutil';

beforeEach(installBrowser);
afterEach(removeBrowser);

const A = '0x9999999999999999999999999999999999999999';
const B = '0x8888888888888888888888888888888888888888';
const destinationField = () => screen.getByLabelText<HTMLInputElement>('Destination address');
const posted = (s: Setup) => s.relayerCalls.filter((p) => p === '/relayer/request');
const quoteButton = () => screen.getByRole('button', { name: 'Get quote' });

async function approved(user: User, s: Setup): Promise<void> {
  await deposit(user, s);
  await approve(s);
}

describe('the relayed withdrawal goes where the screen says', () => {
  it('locks the destination and relayer while a quote loads, drops a stale quote and repeats the destination', async () => {
    const user = userEvent.setup();
    const s = setup();
    let release: () => void = () => undefined;
    let held = Promise.resolve();
    let sent = '';
    const inner = s.services.fetchFn;
    (s.services as { fetchFn: typeof inner }).fetchFn = async (url, init) => {
      if (url.endsWith('/relayer/quote')) await held;
      if (url.endsWith('/relayer/request')) sent = init.body as string;
      return inner(url, init);
    };
    await approved(user, s);
    held = new Promise<void>((resolve) => { release = resolve; });
    await user.type(destinationField(), A);
    await user.click(quoteButton());
    expect(destinationField().disabled).toBe(true);
    const choices = within(screen.getByRole('group', { name: 'Relayer' })).getAllByRole<HTMLInputElement>('radio');
    expect(choices.length).toBeGreaterThan(0);
    expect(choices.every((c) => c.disabled)).toBe(true);
    // Even a change that got past the disabled field makes the answer for the old destination void.
    fireEvent.change(destinationField(), { target: { value: B } });
    release();
    await enabled('Get quote');
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();

    await user.click(quoteButton());
    const withdraw = await button('Withdraw');
    expect(within(withdraw.parentElement!).getByTestId('quote-destination').textContent).toBe(B);
    await user.click(withdraw);
    await find('Withdrawn');
    expect(decodeRelayData((JSON.parse(sent) as { withdrawal: { data: Hex } }).withdrawal.data).recipient).toBe(B);
  }, 60_000);

  it('asks before a fee above 1%, and asks again for another destination', async () => {
    const user = userEvent.setup();
    const s = setup({ relayer: { quoteBps: '150', detailsBps: '150' } });
    s.env.config.maxRelay = 500n;
    await approved(user, s);
    await user.type(destinationField(), A);
    await user.click(quoteButton());
    await find('This relayer asks 1.5%, above your limit of 1%.');
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
    expect(posted(s)).toEqual([]);
    await user.click(await enabled('Accept up to 1.5%'));
    await find(/Fee .* ETH \(1\.5%\)/);
    await button('Withdraw');

    fireEvent.change(destinationField(), { target: { value: B } });
    await user.click(await enabled('Get quote'));
    await find('This relayer asks 1.5%, above your limit of 1%.');
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
    expect(posted(s)).toEqual([]);
  }, 60_000);

  it('does not send an expired quote', async () => {
    const user = userEvent.setup();
    const s = setup();
    await approved(user, s);
    await user.type(destinationField(), A);
    await user.click(quoteButton());
    const withdraw = await button('Withdraw');
    const now = s.services.nowMs();
    (s.services as { nowMs: () => number }).nowMs = () => now + 61_000;
    await user.click(withdraw);
    await find('The quote has expired, so nothing was sent. Get a new quote.');
    expect(posted(s)).toEqual([]);
    expect(screen.queryByText('An earlier action on this note has no known result yet.')).toBeNull();
  }, 60_000);

  it('refuses the depositing address of another note as a destination, without a scan', async () => {
    const user = userEvent.setup();
    const s = setup({ second: true });
    await deposit(user, s);
    await signReview(user, await reviewDeposit(user, { ...s, owner: s.other! }));
    await waitFor(() => { expect(screen.getAllByText('In the pool')).toHaveLength(2); }, { timeout: 10_000 });
    (s.app as unknown as { matches: unknown[] }).matches = [];
    const note = screen.getAllByRole('listitem').find((li) => li.textContent.includes(s.owner))!;
    await user.type(within(note).getByLabelText('Destination address'), s.other!);
    await find(/one of your one-time addresses/);
    expect(within(note).getByRole<HTMLButtonElement>('button', { name: 'Get quote' }).disabled).toBe(true);
  }, 90_000);
});

/** Confirms a withdrawal whose proof is held until released, as a slow device would hold it. */
async function withdrawSlowly(user: User, s: Setup): Promise<{ release: () => void; running: Promise<unknown> }> {
  await approved(user, s);
  await user.type(destinationField(), A);
  await user.click(quoteButton());
  const confirm = await button('Withdraw');
  let started: () => void = () => undefined;
  let release: () => void = () => undefined;
  const proving = new Promise<void>((resolve) => { started = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const prove = s.env.crypto.proveWithdrawal.bind(s.env.crypto);
  s.env.crypto.proveWithdrawal = (i) => {
    started();
    return held.then(() => prove(i));
  };
  const exit = vi.spyOn(PrivacyPoolsSession.prototype, 'exit');
  await user.click(confirm);
  await proving;
  return { release, running: exit.mock.results[0]!.value as Promise<unknown> };
}

describe('a withdrawal that is still being proved', () => {
  it('is not posted once the pool vault is locked, and the next unlock closes the attempt', async () => {
    const user = userEvent.setup();
    const s = setup();
    const { release, running } = await withdrawSlowly(user, s);
    await user.click(screen.getByRole('button', { name: 'Lock pool vault' }));
    release();
    await expect(running).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    expect(posted(s)).toEqual([]);

    await user.type(await screen.findByLabelText('Pool vault password'), PASS);
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    // Offered again: the check on open closed the attempt that never left.
    await screen.findByLabelText('Destination address', {}, { timeout: 10_000 });
    expect(screen.queryByText('An earlier action on this note has no known result yet.')).toBeNull();
    expect(screen.queryByText(/still (has|have) no result/)).toBeNull();
    expect(posted(s)).toEqual([]);
  }, 60_000);

  it('is not posted once the seller keys are cleared', async () => {
    const user = userEvent.setup();
    const s = setup();
    const { release, running } = await withdrawSlowly(user, s);
    clearSession();
    release();
    await expect(running).rejects.toThrow('Seller keys changed during this action.');
    await find('Seller keys changed during this action. Try again.');
    expect(posted(s)).toEqual([]);
  }, 60_000);

  it('needs no seller keys when none are loaded', async () => {
    const user = userEvent.setup();
    const s = setup();
    await approved(user, s);
    clearSession();
    await user.type(destinationField(), A);
    await user.click(quoteButton());
    await user.click(await button('Withdraw'));
    await find('Withdrawn');
    expect(posted(s)).toEqual(['/relayer/request']);
  }, 60_000);
});

describe('another tab requires the private path while the workspace is open', () => {
  const NOT_SENT = /require the private path, so that request was not sent/;

  it('asks no relayer until the visit is allowed to connect directly', async () => {
    const user = userEvent.setup();
    const s = setup();
    await approved(user, s);
    await user.type(destinationField(), A);
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'local-proxy', endpoints: {}, requireProxy: true }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SCAN_PRIVACY_KEY })); });
    await find(/require the private path/);
    const before = s.relayerCalls.length;
    await user.click(await enabled('Get quote'));
    await find(NOT_SENT);
    await enabled('Get quote');
    expect(s.relayerCalls).toHaveLength(before);
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Connect directly for this visit' }));
    await user.click(await enabled('Get quote'));
    await user.click(await button('Withdraw'));
    await find('Withdrawn');
    expect(posted(s)).toHaveLength(1);
  }, 60_000);

  it('does not post a withdrawal when the private path is required while its proof is made', async () => {
    const user = userEvent.setup();
    const s = setup();
    const { release, running } = await withdrawSlowly(user, s);
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'local-proxy', endpoints: {}, requireProxy: true }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SCAN_PRIVACY_KEY })); });
    await find(/require the private path/);
    release();
    // Refused before it left, so the outcome is known: not the "may or may not be sent" of a failed post.
    await expect(running).rejects.toMatchObject({ code: 'ROUTE_NOT_AVAILABLE' });
    await find(NOT_SENT);
    expect(posted(s)).toEqual([]);
  }, 60_000);
});
