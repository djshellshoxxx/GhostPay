// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setup } from './view.testutil';
import {
  approve, button, deposit, find, installBrowser, removeBrowser, reviewRegion, signReview, type Setup, type User,
} from './viewSteps.testutil';

beforeEach(installBrowser);
afterEach(removeBrowser);

const DESTINATION = '0x9999999999999999999999999999999999999999';

async function withdraw(user: User): Promise<void> {
  await user.type(screen.getByLabelText('Destination address'), DESTINATION);
  await user.click(screen.getByRole('button', { name: 'Get quote' }));
  await user.click(await button('Withdraw'));
}

/** The message must stay once the form that produced it is gone. */
async function stays(text: RegExp): Promise<void> {
  await find('An earlier action on this note has no known result yet.');
  expect(screen.getByText(text)).toBeTruthy();
}

async function approved(user: User, s: Setup): Promise<void> {
  await deposit(user, s);
  await approve(s);
}

describe('the outcome of a send stays on screen', () => {
  it('warns not to retry after an unanswered withdrawal', async () => {
    const user = userEvent.setup();
    const s = setup({ relayer: { badRequestResult: { nonsense: true } } });
    await approved(user, s);
    await withdraw(user);
    await stays(/The relayer did not confirm.*Do not retry/);
  }, 60_000);

  it('says the relayer accepted a withdrawal that the chain does not show yet', async () => {
    const user = userEvent.setup();
    const s = setup();
    await approved(user, s);
    vi.spyOn(s.env, 'relayerSubmit').mockReturnValue(`0x${'77'.repeat(32)}`);
    await withdraw(user);
    await stays(/The relayer accepted the withdrawal/);
  }, 60_000);

  it('warns not to send again when a return may have been sent', async () => {
    const user = userEvent.setup();
    const s = setup();
    await deposit(user, s);
    s.faults.fail = (method) => method === 'eth_sendRawTransaction';
    await user.click(await button('Prepare return'));
    await signReview(user, await reviewRegion());
    await stays(/It is not known whether the transaction was sent\. Do not send it again/);
  }, 60_000);
});
