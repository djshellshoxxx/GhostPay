// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { decodeRelayData } from '@ghostpay/external-pools-privacypools';
import type { Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setup } from './view.testutil';
import {
  approve, button, deposit, enabled, find, installBrowser, removeBrowser, reviewDeposit, signReview, type Setup, type User,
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
