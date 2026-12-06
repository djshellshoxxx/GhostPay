// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PresetId } from '@ghostpay/privacy-profiles';
import { PrivacyProfileEditor } from './PrivacyProfileEditor';
import { createReviewState, fixtureReviewBinding, proposePreset, restoreDraft, type ReviewBinding } from './profileReview';

const binding = fixtureReviewBinding('payer');
const fetchSpy = vi.fn();
const walletSpy = vi.fn();
const socketSpy = vi.fn();
let xhrSpy: ReturnType<typeof vi.spyOn>;
let storageSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('ethereum', { request: walletSpy });
  vi.stubGlobal('WebSocket', socketSpy);
  xhrSpy = vi.spyOn(XMLHttpRequest.prototype, 'open');
  storageSpy = vi.spyOn(Storage.prototype, 'setItem');
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(walletSpy).not.toHaveBeenCalled();
  expect(socketSpy).not.toHaveBeenCalled();
  expect(xhrSpy).not.toHaveBeenCalled();
  expect(storageSpy).not.toHaveBeenCalled();
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save reviewed fixture preferences' });
const previewButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Preview preset' });

describe('rendered privacy menu requires explicit current review', () => {
  it('keeps 24 seeded keyboard preview/cancel cycles local without applying a preset', async () => {
    let state = createReviewState();
    const change = vi.fn();
    function Harness() {
      const [current, setCurrent] = useState(createReviewState);
      state = current;
      return <PrivacyProfileEditor state={current} binding={binding} onStateChange={update => {
        change();
        setCurrent(update);
      }} />;
    }
    render(<Harness />);
    const user = userEvent.setup();
    const preset = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Privacy preset' });
    const ids: readonly PresetId[] = ['standard', 'enhanced', 'shielded', 'maximum', 'confidential-amount'];
    expect(within(preset).getAllByRole('option').map(option => option.textContent)).toEqual([
      'Standard', 'Enhanced', 'Shielded — pool track, unqualified', 'Maximum — unqualified', 'Confidential amount — unqualified',
    ]);
    expect(screen.getByText(/Unqualified offline fixture/)).toBeTruthy();
    let seed = 0x0f180026;
    for (let index = 0; index < 24; index++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const id = ids[seed % ids.length]!;
      await user.selectOptions(preset, id);
      expect(state.current).toBeNull();
      expect(state.draft).toBeNull();
      expect(change).toHaveBeenCalledTimes(index * 2);

      previewButton().focus();
      await user.keyboard('{Enter}');
      expect(state.draft?.requestedPreset).toBe(id);
      expect(state.current).toBeNull();
      expect(screen.getByText('Unavailable. Fee policy unconfigured.')).toBeTruthy();
      expect(screen.getByRole('heading', { name: 'What remains visible' })).toBeTruthy();
      const cancel = screen.getByRole('button', { name: 'Cancel proposal' });
      cancel.focus();
      await user.keyboard('{Enter}');
      expect(state.current).toBeNull();
      expect(state.draft).toBeNull();
      expect(state.revision).toBe(0);
      expect(document.activeElement).toBe(previewButton());
    }
    expect(change).toHaveBeenCalledTimes(48);
  });

  it('does not carry checked disclosures into an identical-looking replacement draft', async () => {
    const text = '{"v":2,"preset":"custom","values":{"sweep.verification":"direct"},"acks":[],"consents":["party:rpc"]}';
    const first = restoreDraft(createReviewState(), text, binding);
    const replacement = restoreDraft(createReviewState(), text, binding);
    const onStateChange = vi.fn();
    const view = render(<PrivacyProfileEditor state={first} binding={binding} onStateChange={onStateChange} />);
    const user = userEvent.setup();
    const checkbox = () => screen.getByRole<HTMLInputElement>('checkbox', { name: /RPC provider/ });
    expect(checkbox().checked).toBe(false);
    expect(saveButton().disabled).toBe(true);
    checkbox().focus();
    await user.keyboard(' ');
    expect(checkbox().checked).toBe(true);
    expect(saveButton().disabled).toBe(false);
    expect(onStateChange).not.toHaveBeenCalled();

    view.rerender(<PrivacyProfileEditor state={replacement} binding={binding} onStateChange={onStateChange} />);
    expect(checkbox().checked).toBe(false);
    expect(saveButton().disabled).toBe(true);
    expect(onStateChange).not.toHaveBeenCalled();
    checkbox().focus();
    await user.keyboard(' ');
    saveButton().focus();
    await user.keyboard('{Enter}');
    expect(onStateChange).toHaveBeenCalledOnce();
  });

  const contextChanges: readonly { name: string; change: Partial<ReviewBinding> }[] = [
    { name: 'account', change: { accountId: 'account-b' } },
    { name: 'profile', change: { profileId: 'profile-b' } },
    { name: 'role', change: { role: 'seller' } },
    { name: 'unlock epoch', change: { sessionEpoch: binding.sessionEpoch + 1 } },
    { name: 'provider endpoint', change: { endpointId: 'endpoint-b' } },
    { name: 'lock', change: { locked: true } },
  ];
  it.each(contextChanges)('removes obsolete review controls after a changed $name', async ({ change }) => {
    const state = proposePreset(createReviewState(), 'standard', binding);
    const onStateChange = vi.fn();
    const view = render(<PrivacyProfileEditor state={state} binding={binding} onStateChange={onStateChange} />);
    const priorButton = saveButton();
    expect(priorButton.disabled).toBe(false);
    view.rerender(<PrivacyProfileEditor state={state} binding={{ ...binding, ...change }} onStateChange={onStateChange} />);
    expect(screen.getByRole('alert').textContent).toContain('fixture context changed');
    expect(screen.queryByRole('button', { name: 'Save reviewed fixture preferences' })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    await userEvent.setup().click(priorButton);
    expect(onStateChange).not.toHaveBeenCalled();
    if (change.locked) {
      expect(previewButton().disabled).toBe(true);
      expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Privacy preset' }).disabled).toBe(true);
    }
  });

  it('preserves an imported advanced gas request visibly blocked instead of silently replacing it with D05 buffer', async () => {
    const state = restoreDraft(createReviewState(), JSON.stringify({
      v: 2, preset: 'shielded', values: { 'sweep.exit': 'shielded-pool', 'sweep.exitGas': 'eip7702' },
      acks: [], consents: [],
    }), binding);
    const onStateChange = vi.fn();
    render(<PrivacyProfileEditor state={state} binding={binding} onStateChange={onStateChange} />);
    const row = screen.getByRole('rowheader', { name: 'Sweep exit gas' }).closest('tr');
    if (row === null) throw new Error('Expected a visible gas review row');
    expect(within(row).getAllByRole('cell').map(cell => cell.textContent)).toEqual([
      'Buffer', 'EIP-7702', 'Unavailable (EIP-7702)',
    ]);
    const user = userEvent.setup();
    for (const checkbox of screen.getAllByRole('checkbox')) await user.click(checkbox);
    expect(saveButton().disabled).toBe(true);
    expect(state.draft?.config.values['sweep.exitGas']).toBe('eip7702');
    expect(state.current).toBeNull();
    expect(onStateChange).not.toHaveBeenCalled();
  });
});
