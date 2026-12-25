// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { makeServices, renderWith } from '../../test/render';
import { BtcView } from './BtcView';
import { inlineBtcScanWorker } from './scanWorker.testutil';
import { SEED_A } from './fixtures.testutil';

async function loadWallet() {
  const user = userEvent.setup();
  renderWith(<BtcView scanWorkerFactory={inlineBtcScanWorker} />, makeServices());
  await user.selectOptions(screen.getByLabelText('Network'), 'regtest');
  await user.type(screen.getByLabelText(/Or import a seed/), SEED_A);
  await user.click(screen.getByRole('button', { name: 'Import seed' }));
  const field = screen.getByLabelText<HTMLInputElement>(/Optional amount/);
  return { user, field };
}

/** Every payment URI the view shows as text (the Mono step-2 line, and any QR caption text). */
const shownUris = (): string[] => screen.queryAllByText(/^bitcoin:/).map((e) => e.textContent ?? '');

describe('BTC receive request amount (BtcView)', () => {
  it('control: valid plain decimal amounts carry exact satoshis into the shown URI with no error', async () => {
    const { user, field } = await loadWallet();

    for (const [typed, expected] of [
      ['0.001', '0.001'],
      ['0.00000001', '0.00000001'],
      ['21000000', '21000000'],
      [' 1.5 ', '1.5'],
      ['12345678.90123456', '12345678.90123456'],
    ] as const) {
      await user.clear(field);
      await user.type(field, typed);
      const uris = shownUris();
      expect(uris.length, `input=${typed}`).toBeGreaterThan(0);
      for (const u of uris) expect(u, `input=${typed}`).toContain(`amount=${expected}`);
      expect(screen.queryAllByRole('alert'), `input=${typed}`).toHaveLength(0);
    }
  });

  it('restores the original amountless request only after clearing an invalid amount', async () => {
    const { user, field } = await loadWallet();
    const original = shownUris();
    expect(original.length).toBeGreaterThan(0);
    for (const uri of original) expect(uri).not.toContain('amount=');
    await user.type(field, '0.000000005');
    expect(shownUris()).toEqual([]);
    expect(screen.queryAllByRole('alert').length).toBeGreaterThan(0);
    await user.clear(field);
    expect(shownUris()).toEqual(original);
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
  });

  // Each typed text is not a plain decimal BTC amount with at most 8 places within the 21M supply.
  // The view must never silently share a request for a different amount or no amount:
  // it must suppress the payment URI AND display an explicit error notice.
  const bad: readonly (readonly [string, string])[] = [
    ['0,5', 'comma decimal must not silently drop the amount'],
    ['1,5', 'comma decimal must not silently drop the amount'],
    ['1e2', 'exponent literal must not become amount=100'],
    ['1e-5', 'scientific notation must not be parsed with Number()'],
    ['0x1', 'hex literal must not become amount=1'],
    ['0b11', 'binary literal must not become amount=3'],
    ['0', 'zero amount must be refused instead of emitting an amountless link'],
    ['-1', 'negative amount must be refused'],
    ['+1', 'signed positive amount must be refused'],
    ['01', 'leading zero integer must be refused'],
    ['1.', 'trailing dot must be refused'],
    ['.5', 'leading dot must be refused'],
    ['21000000.00000001', 'above 21M BTC supply must be refused'],
    ['100000000', 'above MAX_SATS must not silently drop the amount'],
    ['0.000000005', 'sub-satoshi value must not silently round or drop the amount'],
    ['0.000000009', 'sub-satoshi precision must not round up to 1 sat'],
  ];

  it.each(bad)('typed %s (%s) suppresses payment URI and shows error alert', async (typed) => {
    const { user, field } = await loadWallet();
    await user.type(field, typed);
    expect(shownUris()).toEqual([]);
    expect(screen.queryAllByRole('alert').length).toBeGreaterThan(0);
  });
});
