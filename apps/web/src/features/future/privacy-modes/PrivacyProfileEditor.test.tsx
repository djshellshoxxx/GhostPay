// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrivacyProfileEditor } from './PrivacyProfileEditor';
import { createReviewState, fixtureReviewBinding, proposePreset, restoreDraft } from './profileReview';

const binding = fixtureReviewBinding('payer');

function renderEditor(initial = createReviewState()) {
  let current = initial;
  function Fixture() {
    const [state, setState] = useState(initial);
    current = state;
    return <PrivacyProfileEditor state={state} binding={binding} onStateChange={setState} />;
  }
  render(<Fixture />);
  return {
    user: userEvent.setup(),
    current: () => current,
  };
}

const preview = () => screen.getByRole('button', { name: 'Preview preset' });
const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save reviewed fixture preferences' });
const choices = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Privacy preset' });
const weakReview = () => screen.getByRole('button', { name: 'Review weaker Custom settings' });

function difference(name: string): string[] {
  const rows = within(screen.getByRole('table', { name: 'Setting differences in this fixture' }));
  const heading = rows.getByRole('rowheader', { name });
  const row = heading.parentElement;
  if (row === null) throw new Error('The difference row needs a table row');
  return within(row).getAllByRole('cell').map((cell) => cell.textContent ?? '');
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('dormant privacy profile editor', () => {
  it('opens the fresh Standard proposal by keyboard and previews each requested change before saving', async () => {
    const { user, current } = renderEditor();
    expect(choices().value).toBe('standard');
    expect(screen.queryByRole('table')).toBeNull();
    await user.tab();
    expect(document.activeElement).toBe(choices());
    await user.tab();
    expect(document.activeElement).toBe(preview());
    await user.keyboard('{Enter}');

    expect(difference('Invoice encryption')).toEqual(['Off', 'On', 'On']);
    expect(difference('Coarse invoice time')).toEqual(['Off', 'On', 'On']);
    expect(difference('Scan window alignment')).toEqual(['Off', 'On', 'On']);
    expect(difference('Bitcoin transaction ordering')).toEqual(['Caller', 'BIP69', 'BIP69']);
    expect(within(screen.getByRole('table')).getAllByRole('rowheader')).toHaveLength(4);
    expect(current().current).toBeNull();
    expect(save().disabled).toBe(false);

    await user.click(save());
    expect(current().current).toMatchObject({ preset: 'standard', acks: [], consents: [] });
    expect(screen.getByRole('status').textContent).toContain('Current settings are Standard.');
    expect(document.activeElement).toBe(preview());
  });

  it('keeps option edits independent and cancels without changing the reviewed preferences', async () => {
    const { user, current } = renderEditor();
    await user.click(preview());
    await user.click(save());
    const saved = current().current;
    await user.click(screen.getByRole('button', { name: 'Edit current preferences' }));
    const customize = screen.getByText('Customize proposed settings');
    await user.click(customize);
    expect(customize.closest('details')?.open).toBe(true);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Invoice encryption' }), 'off');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Coarse invoice time' }), 'off');
    expect(difference('Invoice encryption')).toEqual(['On', 'Off', 'Off']);
    expect(difference('Coarse invoice time')).toEqual(['On', 'Off', 'Off']);
    expect(current().draft?.config.preset).toBe('custom');
    await user.click(screen.getByRole('button', { name: 'Cancel proposal' }));
    expect(current().current).toBe(saved);
    expect(current().draft).toBeNull();
    expect(document.activeElement).toBe(preview());

    await user.click(screen.getByRole('button', { name: 'Edit current preferences' }));
    await user.click(screen.getByText('Customize proposed settings'));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Invoice encryption' }), 'off');
    await user.click(save());
    await user.click(screen.getByRole('button', { name: 'Edit current preferences' }));
    await user.click(screen.getByText('Customize proposed settings'));
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Invoice encryption' }).value).toBe('off');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Coarse invoice time' }), 'off');
    expect(difference('Coarse invoice time')).toEqual(['On', 'Off', 'Off']);
    expect(current().draft?.evaluation.effective['invoice.encrypt']).toBe('off');
  });

  it.each(['shielded', 'maximum'])('keeps the unavailable %s request separate from the weaker Custom proposal', async (preset) => {
    const fetch = vi.fn();
    const walletRequest = vi.fn();
    const socket = vi.fn();
    const xhr = vi.spyOn(XMLHttpRequest.prototype, 'open');
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('ethereum', { request: walletRequest });
    vi.stubGlobal('WebSocket', socket);
    const { user, current } = renderEditor();
    await user.selectOptions(choices(), preset);
    await user.click(preview());

    expect(difference('Sweep exit')).toEqual(['Plain', 'Privacy pools', 'Plain']);
    expect(screen.getByText('Unavailable preset selections')).toBeTruthy();
    expect(screen.getByText('What remains visible')).toBeTruthy();
    expect(screen.getByText('Direct RPC reads can disclose the client IP address and queries.')).toBeTruthy();
    expect(screen.getByText('Unavailable. Fee policy unconfigured.')).toBeTruthy();
    expect(save().disabled).toBe(true);
    expect(current().current).toBeNull();

    weakReview().focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Review proposed settings' }));
    expect(screen.queryByRole('button', { name: 'Review weaker Custom settings' })).toBeNull();
    expect(current().draft?.requestedPreset).toBe(preset);
    expect(current().draft?.config.preset).toBe('custom');
    expect(current().current).toBeNull();
    const disclosures = screen.queryByRole('group', { name: 'Review disclosures' });
    if (disclosures !== null) {
      for (const check of within(disclosures).getAllByRole('checkbox')) await user.click(check);
    }
    await user.click(save());
    expect(current().current).toMatchObject({ preset: 'custom', acks: [], consents: [] });
    expect(fetch).not.toHaveBeenCalled();
    expect(walletRequest).not.toHaveBeenCalled();
    expect(socket).not.toHaveBeenCalled();
    expect(xhr).not.toHaveBeenCalled();
  });

  it('requires and can withdraw a current acknowledgement, then resets it when settings change', async () => {
    const { user, current } = renderEditor();
    await user.selectOptions(choices(), 'enhanced');
    await user.click(preview());
    await user.click(weakReview());
    const acknowledgement = () => screen.getByRole<HTMLInputElement>('checkbox', { name: /I understand.*payer address remains public/i });
    expect(acknowledgement().checked).toBe(false);
    expect(save().disabled).toBe(true);
    await user.click(acknowledgement());
    expect(save().disabled).toBe(false);
    await user.click(acknowledgement());
    expect(save().disabled).toBe(true);
    await user.click(acknowledgement());
    await user.click(screen.getByText('Customize proposed settings'));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Coarse invoice time' }), 'off');
    expect(acknowledgement().checked).toBe(false);
    expect(save().disabled).toBe(true);
    await user.click(acknowledgement());
    await user.click(save());
    expect(current().current).toMatchObject({ preset: 'custom', acks: [], consents: [] });
  });

  it('shows each restored trust party and never lets disclosure checks waive missing capabilities', async () => {
    const restored = restoreDraft(createReviewState(), JSON.stringify({
      v: 2, preset: 'shielded', values: { 'sweep.exit': 'shielded-pool' },
      acks: ['privacy.ack.poolDisclosure', 'privacy.ack.shieldedPoolTestnet'],
      consents: ['party:own-circuits-dev-ceremony', 'party:own-unaudited-contracts', 'party:pool-relayer'],
    }), binding);
    const { user, current } = renderEditor(restored);
    expect(difference('Sweep exit')).toEqual(['Plain', 'Shielded pool', 'Unavailable (Shielded pool)']);
    expect(screen.getByRole('alert').textContent).toContain('Missing fixture capability');
    const checks = within(screen.getByRole('group', { name: 'Review disclosures' }));
    expect(checks.getByRole('checkbox', { name: /development circuit ceremony/i })).toBeTruthy();
    expect(checks.getByRole('checkbox', { name: /unaudited contracts\.$/i })).toBeTruthy();
    expect(checks.getByRole('checkbox', { name: /pool relayer\.$/i })).toBeTruthy();
    for (const checkbox of checks.getAllByRole<HTMLInputElement>('checkbox')) {
      expect(checkbox.checked).toBe(false);
      await user.click(checkbox);
    }
    expect(save().disabled).toBe(true);
    expect(current().current).toBeNull();
  });

  it('conceals an obsolete draft as soon as its binding changes', () => {
    const state = proposePreset(createReviewState(), 'shielded', binding);
    const onStateChange = vi.fn();
    const { rerender } = render(<PrivacyProfileEditor state={state} binding={binding} onStateChange={onStateChange} />);
    expect(screen.getByRole('table')).toBeTruthy();
    rerender(<PrivacyProfileEditor state={state} binding={{ ...binding, sessionEpoch: 2 }} onStateChange={onStateChange} />);
    expect(screen.getByRole('alert').textContent).toContain('the fixture context changed');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save reviewed fixture preferences' })).toBeNull();
    expect(onStateChange).not.toHaveBeenCalled();
  });
});
