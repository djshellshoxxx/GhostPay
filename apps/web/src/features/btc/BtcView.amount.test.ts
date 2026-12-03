// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import en from '../../../locales/en.json';
import es from '../../../locales/es.json';
import ja from '../../../locales/ja.json';
import ar from '../../../locales/ar.json';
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

describe('BTC receive request amount (BtcView.tsx:229-236)', () => {
  it('control: a plain decimal amount is carried exactly into the shown URI', async () => {
    const { user, field } = await walletWithAmountField();
    await user.type(field, '0.001');
    const uris = shownUris();
    expect(uris.length).toBeGreaterThan(0);
    for (const u of uris) expect(u).toMatch(/[?&]amount=0\.001(?:&|$)/);
  });

  // Each typed text is not a plain decimal BTC amount with at most 8 places within the 21M supply.
  // The view must not silently share a request for a different amount, or for no amount:
  // it must either show no payment URI, or say on screen (an error notice) that the amount is not usable.
  const bad: readonly (readonly [string, string])[] = [
    ['0,5', 'comma decimal (NaN) silently drops the amount'],
    ['1e2', 'exponent literal becomes amount=100'],
    ['0x1', 'hex literal becomes amount=1'],
    ['0b11', 'binary literal becomes amount=3'],
    ['100000000', 'above MAX_SATS silently drops the amount'],
    ['0.000000005', 'sub-satoshi value is silently rounded up to 1 sat'],
  ];

  it.each(bad)('typed %s (%s) is not silently turned into a different request', async (typed) => {
    const { user, field } = await walletWithAmountField();
    await user.type(field, typed);
    const uris = shownUris();
    const flagged = screen.queryAllByRole('alert').length > 0;
    // Correct: either no shareable URI at all, or an explicit error is shown alongside it.
    expect({ typed, uris, flagged }).toSatisfy(
      (r: { uris: string[]; flagged: boolean }) => r.uris.length === 0 || r.flagged,
    );
  });

  it('the amount input is a text field with no autocomplete and left-to-right digits (a comma keypad cannot be offered)', async () => {
    const { field } = await walletWithAmountField();
    expect(field.getAttribute('inputmode')).toBe('text');
    expect(field.getAttribute('autocomplete')).toBe('off');
    expect(field.getAttribute('dir')).toBe('ltr');
  });

  it.each([['en', en], ['es', es], ['ja', ja], ['ar', ar]] as const)('%s amountInvalid states the range and ASCII digits', (_l, cat) => {
    const text = (cat as { messages: Record<string, string> }).messages['btc.request.amountInvalid'] ?? '';
    expect(text).toContain('0.00000001');
    expect(text).toContain('21000000');
    expect(text).toContain('0.001');
    expect(text).toContain('0-9');
  });

  it('does not flag zero-only text while it is being typed, but refuses it after the field is left', async () => {
    const { user, field } = await walletWithAmountField();
    await user.type(field, '0.');
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
    expect(shownUris()).toHaveLength(0);
    await user.tab();
    expect(screen.queryAllByRole('alert').length).toBeGreaterThan(0);
    expect(shownUris()).toHaveLength(0);
    await user.clear(field);
    await user.type(field, '1,');
    expect(screen.queryAllByRole('alert').length).toBeGreaterThan(0);
  });
});
