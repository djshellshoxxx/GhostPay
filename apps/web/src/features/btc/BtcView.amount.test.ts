// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { makeServices, renderWith } from '../../test/render';
import { BtcView } from './BtcView';

/** Every payment URI the view shows as text (the Mono step-2 line, and any QR caption text). */
const shownUris = (): string[] => screen.queryAllByText(/^bitcoin:/).map((e) => e.textContent ?? '');

async function walletWithAmountField() {
  const user = userEvent.setup();
  renderWith(createElement(BtcView), makeServices());
  await user.selectOptions(screen.getByLabelText('Network'), 'regtest');
  await user.click(screen.getByRole('button', { name: 'Create new test wallet' }));
  const field = screen.getByLabelText<HTMLInputElement>(/Optional amount/);
  return { user, field };
}

describe('BTC receive request amount (BtcView)', () => {
  it('control: a plain decimal amount is carried exactly into the shown URI with no error', async () => {
    const { user, field } = await walletWithAmountField();
    await user.type(field, '0.001');
    const uris = shownUris();
    expect(uris.length).toBeGreaterThan(0);
    for (const u of uris) expect(u).toMatch(/[?&]amount=0\.001(?:&|$)/);
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
  });

  // Each typed text is not a plain decimal BTC amount with at most 8 places within the 21M supply.
  // The view must never silently share a request for a different amount or no amount:
  // it must suppress the payment URI AND display an explicit error notice.
  const bad: readonly (readonly [string, string])[] = [
    ['0,5', 'comma decimal must not silently drop the amount'],
    ['1e2', 'exponent literal must not become amount=100'],
    ['0x1', 'hex literal must not become amount=1'],
    ['0b11', 'binary literal must not become amount=3'],
    ['0', 'zero amount must be refused instead of emitting an amountless link'],
    ['-1', 'negative amount must be refused'],
    ['21000000.00000001', 'above 21M BTC supply must be refused'],
    ['100000000', 'above MAX_SATS must not silently drop the amount'],
    ['0.000000005', 'sub-satoshi value must not silently round or drop the amount'],
  ];

  it.each(bad)('typed %s (%s) suppresses payment URI and shows error alert', async (typed) => {
    const { user, field } = await walletWithAmountField();
    await user.type(field, typed);
    expect(shownUris()).toEqual([]);
    expect(screen.queryAllByRole('alert').length).toBeGreaterThan(0);
  });
});
