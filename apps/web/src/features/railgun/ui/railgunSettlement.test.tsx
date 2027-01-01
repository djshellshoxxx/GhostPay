// @vitest-environment jsdom
import axe from 'axe-core';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeeAuthorizationReview } from './FeeAuthorizationReview';
import { ProviderSelector } from './ProviderSelector';
import { RecoveryChecklist } from './RecoveryChecklist';
import { RuntimeSupportNotice } from './RuntimeSupportNotice';
import { SettlementProgressPanel } from './SettlementProgressPanel';
import { EligibilityStatus, TransactionStatus } from './SettlementStatus';
import { StatusBadge } from './StatusBadge';
import {
  AUTH, BANNED_COPY, BLOCKED_FEES, ELIGIBILITY_OK, ELIGIBILITY_PENDING, ENTRIES, FEES, GAS_PAYER, RECOVERY, RUNTIME_NO_WASM, TX_CONFIRMED, TX_SUBMITTED, progress,
} from './fixtures.testutil';

afterEach(() => {
  cleanup();
});

async function expectAccessible(container: HTMLElement): Promise<void> {
  const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`)).toEqual([]);
  expect(container.textContent ?? '').not.toMatch(BANNED_COPY);
}

describe('ProviderSelector', () => {
  it('shows dormant and selectable providers with badges and the reason, and only selectable ones can be chosen', async () => {
    const onChange = vi.fn();
    const { container } = render(<ProviderSelector entries={ENTRIES} value={null} onChange={onChange} />);
    const group = screen.getByRole('group', { name: 'Settlement provider' });
    const railgun = within(group).getByRole<HTMLInputElement>('radio', { name: /RAILGUN/ });
    expect(railgun.disabled).toBe(true);
    expect(railgun.getAttribute('aria-describedby')).toBeTruthy();
    expect(document.getElementById(railgun.getAttribute('aria-describedby') ?? '')?.textContent).toMatch(/switched off by default/);
    expect(screen.getByText('Dormant: off by default').getAttribute('data-tone')).toBe('neutral');
    expect(screen.getByText(/Owner decision D1/)).toBeTruthy();
    const user = userEvent.setup();
    await user.click(railgun);
    expect(onChange).not.toHaveBeenCalled();
    await user.click(screen.getByRole('radio', { name: /Synthetic test provider/ }));
    expect(onChange).toHaveBeenLastCalledWith('mock');
    await expectAccessible(container);
  });

  it('is keyboard operable: the reason for a disabled entry is reachable, then the chosen radio, and arrows move between enabled ones', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<ProviderSelector entries={ENTRIES} value="mock" onChange={onChange} />);
    const user = userEvent.setup();
    await user.tab();
    expect(document.activeElement?.textContent).toBe('Why: RAILGUN');
    // Opening <details> with Enter is native browser behaviour that jsdom does not implement; focus is what we check.
    await user.tab();
    const mock = screen.getByRole<HTMLInputElement>('radio', { name: /Synthetic test provider/ });
    expect(document.activeElement).toBe(mock);
    expect(mock.checked).toBe(true);
    await user.keyboard('{ArrowDown}');
    expect(onChange).toHaveBeenLastCalledWith('mock-b');
    rerender(<ProviderSelector entries={ENTRIES} value="railgun-v2" onChange={onChange} legend="Choose" />);
    expect(screen.getAllByRole<HTMLInputElement>('radio').some((r) => r.checked)).toBe(false);
    expect(screen.getByRole('group', { name: 'Choose' })).toBeTruthy();
  });

  it('says so when there are no providers', () => {
    render(<ProviderSelector entries={[]} value={null} onChange={() => undefined} />);
    expect(screen.getByText(/No settlement providers are available/)).toBeTruthy();
  });
});

describe('FeeAuthorizationReview', () => {
  const continueButton = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' });

  it('shows exact fees, the gas payer link, observers, and keeps Continue disabled until every item is acknowledged', async () => {
    const onContinue = vi.fn();
    const { container } = render(<FeeAuthorizationReview fees={FEES} authorization={AUTH} onContinue={onContinue} />);
    expect(screen.getByRole('region', { name: 'Review before you continue' })).toBeTruthy();
    const table = screen.getByRole('table');
    expect(within(table).getByRole('rowheader', { name: 'RAILGUN shield fee' })).toBeTruthy();
    expect(within(table).getByText('0.0025 tUSD (0.25%)')).toBeTruthy();
    expect(screen.getByText('0.9975 tUSD')).toBeTruthy();
    expect(screen.getAllByText(new RegExp(GAS_PAYER)).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/publicly links this address/)).toBeTruthy();
    expect(screen.getByText('Anyone reading the blockchain')).toBeTruthy();
    expect(screen.getByText(/Hidden from people reading the chain: the amount/)).toBeTruthy();

    const user = userEvent.setup();
    const boxes = screen.getAllByRole<HTMLInputElement>('checkbox');
    // R1 (RG-PRIV-01, RG-PRIV-02): the fixture now carries the services and device-storage acknowledgements (6, was 4).
    expect(boxes).toHaveLength(6);
    expect(continueButton().disabled).toBe(true);
    expect(screen.getByText('Confirm all 6 items to continue (0 of 6 confirmed).')).toBeTruthy();
    for (const b of boxes.slice(0, 5)) await user.click(b);
    expect(continueButton().disabled).toBe(true);
    await user.click(boxes[1] as HTMLInputElement);
    await user.click(boxes[1] as HTMLInputElement);
    await user.click(boxes[5] as HTMLInputElement);
    expect(continueButton().disabled).toBe(false);
    expect(screen.getByText('All items confirmed.')).toBeTruthy();
    await user.click(continueButton());
    expect(onContinue).toHaveBeenCalledTimes(1);
    await expectAccessible(container);
  });

  it('is keyboard operable: Space ticks a focused checkbox and Enter activates Continue', async () => {
    const onContinue = vi.fn();
    render(<FeeAuthorizationReview fees={FEES} authorization={AUTH} onContinue={onContinue} />);
    const user = userEvent.setup();
    for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) {
      b.focus();
      await user.keyboard(' ');
      expect(b.checked).toBe(true);
    }
    continueButton().focus();
    await user.keyboard('{Enter}');
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('clears acknowledgements and says so when the reviewed details change', async () => {
    const onContinue = vi.fn();
    const { rerender } = render(<FeeAuthorizationReview fees={FEES} authorization={AUTH} onContinue={onContinue} />);
    const user = userEvent.setup();
    for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) await user.click(b);
    expect(continueButton().disabled).toBe(false);
    // Same content, new object identity: nothing to re-review.
    rerender(<FeeAuthorizationReview fees={{ ...FEES }} authorization={{ ...AUTH }} onContinue={onContinue} />);
    expect(continueButton().disabled).toBe(false);
    const changed = { ...FEES, totals: [{ label: 'You send', value: '2 tUSD' }] };
    rerender(<FeeAuthorizationReview fees={changed} authorization={AUTH} onContinue={onContinue} />);
    expect(continueButton().disabled).toBe(true);
    expect(screen.getAllByRole<HTMLInputElement>('checkbox').every((b) => !b.checked)).toBe(true);
    const live = screen.getByText(/your confirmations were cleared/);
    expect(live.getAttribute('aria-live')).toBe('polite');
    await user.click(screen.getAllByRole('checkbox')[0] as HTMLElement);
    expect(screen.queryByText(/your confirmations were cleared/)).toBeNull();
  });

  it('stays blocked when fees are blocked, even with every item acknowledged, and offers Cancel', async () => {
    const onContinue = vi.fn();
    const onCancel = vi.fn();
    const relayed = { ...AUTH, gasPayer: { address: null, text: 'A broadcaster signs this transaction and pays its network gas, and takes a fee from the amount.', linkWarning: 'Your public address does not send this transaction.', payeeText: null }, hiddenOnChain: [] };
    const { container } = render(<FeeAuthorizationReview fees={BLOCKED_FEES} authorization={relayed} onContinue={onContinue} onCancel={onCancel} />);
    expect(screen.getByRole('alert').textContent).toMatch(/A fee is unknown or not listed/);
    expect(screen.getByText(/Blocks authorization/)).toBeTruthy();
    expect(screen.queryByText(/Hidden from people reading the chain/)).toBeNull();
    const user = userEvent.setup();
    for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) await user.click(b);
    expect(continueButton().disabled).toBe(true);
    expect(screen.getByText('Continue is unavailable: the fees are blocked.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onContinue).not.toHaveBeenCalled();
    await expectAccessible(container);
  });

  it('never enables Continue with no acknowledgements to give', () => {
    render(<FeeAuthorizationReview fees={FEES} authorization={{ ...AUTH, acknowledgements: [] }} onContinue={() => undefined} />);
    expect(continueButton().disabled).toBe(true);
  });
});

describe('SettlementProgressPanel', () => {
  it('renders a determinate progress bar with value text, a polite live label and the current step', async () => {
    const { container, rerender } = render(<SettlementProgressPanel title="Preparing your transfer" progress={progress(3)} />);
    const bar = screen.getByRole('progressbar', { name: 'Preparing your transfer' });
    expect(bar.getAttribute('value')).toBe('55');
    expect(bar.getAttribute('max')).toBe('100');
    expect(bar.getAttribute('aria-valuetext')).toBe('Generating the proof on this device, about 55 percent');
    const live = screen.getByText(/\(estimated\)/);
    expect(live.getAttribute('aria-live')).toBe('polite');
    const current = container.querySelector('[aria-current="step"]');
    expect(current?.textContent).toMatch(/Generating the proof on this device: in progress/);
    expect(screen.getByText(/Keep this page open/)).toBeTruthy();
    await expectAccessible(container);
    rerender(<SettlementProgressPanel title="Preparing your transfer" progress={progress(6, { percent: 100, label: 'Proof ready', estimated: false, done: true })} />);
    expect(screen.getByRole('progressbar').getAttribute('value')).toBe('100');
    expect(container.querySelector('[aria-current="step"]')).toBeNull();
    expect(screen.getByText('Proof ready')).toBeTruthy();
  });

  it('shows failures as an alert and clamps a bad percent', () => {
    const failed = progress(4, { percent: Number.NaN, failed: true, estimated: false, label: 'Failed while checking the proof on this device', detail: 'Nothing was sent. You can try again.' });
    const steps = failed.steps.map((s, i) => (i === 4 ? { ...s, state: 'failed' as const } : s));
    render(<SettlementProgressPanel title="Proof" progress={{ ...failed, steps }} />);
    expect(screen.getByRole('progressbar').getAttribute('value')).toBe('0');
    expect(screen.getByRole('alert').textContent).toMatch(/Nothing was sent/);
    expect(screen.getByText(/: failed/)).toBeTruthy();
    cleanup();
    render(<SettlementProgressPanel title="Sync" progress={{ ...progress(0), steps: [], percent: 250, estimated: false }} />);
    expect(screen.getByRole('progressbar').getAttribute('value')).toBe('100');
    expect(screen.queryByRole('list')).toBeNull();
  });
});

describe('status, recovery and runtime panels', () => {
  it('shows eligibility and transaction badges with text, spend status and next action', async () => {
    const { container } = render(
      <>
        <EligibilityStatus eligibility={ELIGIBILITY_PENDING} />
        <TransactionStatus status={TX_SUBMITTED} />
      </>,
    );
    expect(screen.getByRole('region', { name: /Eligibility Waiting for eligibility/ })).toBeTruthy();
    expect(screen.getByText('Spending is blocked by this check.')).toBeTruthy();
    expect(screen.getByText(/Do not resend it/)).toBeTruthy();
    expect(screen.getByText(/avoid paying twice/)).toBeTruthy();
    await expectAccessible(container);
    cleanup();
    render(
      <>
        <EligibilityStatus eligibility={ELIGIBILITY_OK} />
        <TransactionStatus status={TX_CONFIRMED} />
        <StatusBadge label="Plain" tone="danger" />
      </>,
    );
    expect(screen.getByText('Spending is allowed by this check.')).toBeTruthy();
    expect(screen.queryByText(/Next:/)).toBeNull();
    expect(screen.queryByText('More details')).toBeNull();
    expect(screen.getByText('Plain').getAttribute('data-tone')).toBe('danger');
  });

  it('lists recovery items with status in text and fails closed on an error', async () => {
    const { container } = render(<RecoveryChecklist checklist={RECOVERY} />);
    expect(screen.getByText(/1 of 2 required recovery items/)).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByText(/Can be restored offline/)).toBeTruthy();
    expect(screen.getAllByText(/Optional/)).toHaveLength(1);
    await expectAccessible(container);
    cleanup();
    render(<RecoveryChecklist checklist={{ canSpend: false, summary: 'The recovery checklist could not be read, so spending is blocked.', items: [], error: 'Malformed recovery requirements or inventory.', watchedText: null }} />);
    expect(screen.getByRole('alert').textContent).toMatch(/could not be read/);
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('explains missing WebAssembly and renders nothing when supported', async () => {
    const { container } = render(<RuntimeSupportNotice runtime={RUNTIME_NO_WASM} />);
    expect(screen.getByRole('note').textContent).toMatch(/WebAssembly is unavailable or disabled/);
    expect(screen.getByText('What you can do')).toBeTruthy();
    await expectAccessible(container);
    cleanup();
    const { container: empty } = render(<RuntimeSupportNotice runtime={{ supported: true, probe: 'active', summary: 'ok', missing: [], details: [] }} />);
    expect(empty.innerHTML).toBe('');
    cleanup();
    render(<RuntimeSupportNotice runtime={{ ...RUNTIME_NO_WASM, missing: [], details: [] }} />);
    expect(screen.queryByRole('list')).toBeNull();
  });
});
