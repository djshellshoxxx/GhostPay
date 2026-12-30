// @vitest-environment jsdom
// R1 tests of worker F (GP-RAILGUN-01) for the dormant RAILGUN settlement UI. Each test name starts with the finding id.
import axe from 'axe-core';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AbandonReview } from './AbandonReview';
import { FeeAuthorizationReview } from './FeeAuthorizationReview';
import { RecoveryChecklist } from './RecoveryChecklist';
import { RestoreReport } from './RestoreReport';
import { RuntimeSupportNotice } from './RuntimeSupportNotice';
import { SettlementErrorNotice } from './SettlementErrorNotice';
import { ReconcileStatus, TransactionStatus } from './SettlementStatus';
import {
  ABANDON_BLOCKED, ABANDON_DEPOSIT, AUTH, BANNED_COPY, ERROR_QUOTE, ERROR_UNKNOWN, FEES, RECONCILE_FEE, RECONCILE_PENDING, RECOVERY, RESTORE, RUNTIME_HINT,
  RUNTIME_NO_WASM, TX_CONFIRMED, TX_WATCHED,
} from './fixtures.testutil';

afterEach(() => {
  cleanup();
});

async function expectAccessible(container: HTMLElement): Promise<void> {
  const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`)).toEqual([]);
  expect(container.textContent ?? '').not.toMatch(BANNED_COPY);
}

const button = (name: string | RegExp): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name });
/** The shared Notice has no accessible name; find it by its title text. */
const note = (title: RegExp): HTMLElement => {
  const found = screen.queryAllByRole('note').filter((n) => title.test(n.querySelector('.notice-title')?.textContent ?? ''));
  expect(found, String(title)).toHaveLength(1);
  return found[0] as HTMLElement;
};
const noNote = (title: RegExp): void => {
  expect(screen.queryAllByRole('note').filter((n) => title.test(n.querySelector('.notice-title')?.textContent ?? ''))).toEqual([]);
};

describe('W6-CRYPTO-04: fee as of block N with the governance caveat', () => {
  it('W6-CRYPTO-04: shows the block and the caveat in full, outside "More details"', async () => {
    const { container } = render(<FeeAuthorizationReview fees={FEES} authorization={AUTH} onContinue={() => undefined} />);
    expect(screen.getByText('Contract fees as of block 1000.')).toBeTruthy();
    expect(within(screen.getByRole('table')).getByText('Read from the contract at block 1000')).toBeTruthy();
    const caveat = note(/Fees can change/);
    expect(caveat.textContent).toMatch(/up to 50%/);
    expect(caveat.textContent).toMatch(/no deadline/);
    expect(caveat.closest('details')).toBeNull();
    await expectAccessible(container);
  });

  it('W6-CRYPTO-04: a new block or caveat clears the confirmations', async () => {
    const { rerender } = render(<FeeAuthorizationReview fees={FEES} authorization={AUTH} onContinue={() => undefined} />);
    const user = userEvent.setup();
    for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) await user.click(b);
    expect(button('Continue').disabled).toBe(false);
    rerender(<FeeAuthorizationReview fees={{ ...FEES, asOfText: 'Contract fees as of block 1001.' }} authorization={AUTH} onContinue={() => undefined} />);
    expect(button('Continue').disabled).toBe(true);
    for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) await user.click(b);
    rerender(<FeeAuthorizationReview fees={{ ...FEES, asOfText: 'Contract fees as of block 1001.', caveats: [] }} authorization={AUTH} onContinue={() => undefined} />);
    expect(button('Continue').disabled).toBe(true);
    noNote(/Fees can change/);
  });

  it('W6-CRYPTO-04: a fee difference found by reconcile is a warning badge with the next step', async () => {
    const { container } = render(<ReconcileStatus status={RECONCILE_FEE} />);
    expect(screen.getByText('Included, fee differs').getAttribute('data-tone')).toBe('warning');
    expect(screen.getByText(/differs from what you reviewed/)).toBeTruthy();
    expect(screen.getByText(/Check the amounts on the chain/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    await expectAccessible(container);
  });
});

describe('RG-PRIV-01 / RG-PRIV-02: outside services and this device', () => {
  it('RG-PRIV-02: lists what this device keeps readable, apart from the observers, and needs its acknowledgement', async () => {
    const onContinue = vi.fn();
    const { container } = render(<FeeAuthorizationReview fees={FEES} authorization={AUTH} onContinue={onContinue} />);
    const kept = screen.getByRole('region', { name: 'Kept on this device' });
    expect(within(kept).getByText(/Anyone with access to this device's storage/)).toBeTruthy();
    expect(within(kept).getByText(/your shielded balance/)).toBeTruthy();
    expect(within(kept).getByText(/readable in this device's storage/)).toBeTruthy();
    const user = userEvent.setup();
    for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) {
      if (!/Kept on this device/.test(b.labels?.[0]?.textContent ?? '')) await user.click(b);
    }
    expect(button('Continue').disabled).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: /Kept on this device/ }));
    expect(button('Continue').disabled).toBe(false);
    await user.click(button('Continue'));
    expect(onContinue).toHaveBeenCalledTimes(1);
    await expectAccessible(container);
  });

  it('RG-PRIV-02: when the provider does not say what it keeps, says so and never "nothing is stored"', () => {
    const silent = { ...AUTH, atRest: [], atRestNote: "This provider does not say what it keeps on this device. Assume details of this payment can be read from this device's storage." };
    render(<FeeAuthorizationReview fees={FEES} authorization={silent} onContinue={() => undefined} />);
    const kept = screen.getByRole('region', { name: 'Kept on this device' });
    expect(kept.textContent).toMatch(/does not say what it keeps/);
    expect(kept.textContent).not.toMatch(/nothing is (stored|kept)|stores nothing/i);
  });

  it('RG-PRIV-01: the services consent is an acknowledgement, and a new service clears the confirmations', async () => {
    const { rerender } = render(<FeeAuthorizationReview fees={FEES} authorization={AUTH} onContinue={() => undefined} />);
    expect(screen.getByRole('checkbox', { name: 'I agree that this contacts an RPC provider.' })).toBeTruthy();
    const user = userEvent.setup();
    for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) await user.click(b);
    expect(button('Continue').disabled).toBe(false);
    const more = {
      ...AUTH,
      contacts: ['rpc-provider', 'eligibility-service'],
      acknowledgements: AUTH.acknowledgements.map((a) => (a.id === 'external-services' ? { ...a, text: 'I agree that this contacts an RPC provider and the eligibility service (Proof of Innocence node).' } : a)),
    };
    rerender(<FeeAuthorizationReview fees={FEES} authorization={more} onContinue={() => undefined} />);
    expect(button('Continue').disabled).toBe(true);
    expect(screen.getByRole('checkbox', { name: /Proof of Innocence node/ })).toBeTruthy();
    rerender(<FeeAuthorizationReview fees={FEES} authorization={{ ...more, contacts: ['rpc-provider'] }} onContinue={() => undefined} />);
    expect(screen.getAllByRole<HTMLInputElement>('checkbox').every((b) => !b.checked)).toBe(true);
  });
});

describe('W6-CRYPTO-01: confirmed is included, not delivered', () => {
  it('W6-CRYPTO-01: the confirmed status says what it does not show', async () => {
    const { container } = render(<TransactionStatus status={TX_CONFIRMED} />);
    expect(screen.getByText('Confirmed on chain')).toBeTruthy();
    expect(screen.getByText(/does not show that the recipient/)).toBeTruthy();
    expect(container.textContent).not.toMatch(/\bdelivered\b|has received/i);
    await expectAccessible(container);
  });
});

describe('W6-04: stopping a submitted payment', () => {
  it('W6-04: a watched payment is a warning, not a final cancel', async () => {
    const { container } = render(<TransactionStatus status={TX_WATCHED} />);
    expect(screen.getByText('Stopped waiting, still watched').getAttribute('data-tone')).toBe('warning');
    expect(screen.getByText(/may still be included later/)).toBeTruthy();
    expect(screen.getByText(/its status changes here/)).toBeTruthy();
    await expectAccessible(container);
  });

  it('W6-04: reconcile offers "Stop waiting" only when the provider allows it', async () => {
    const onStop = vi.fn();
    const { container, rerender } = render(<ReconcileStatus status={RECONCILE_PENDING} onStopWaiting={onStop} />);
    const user = userEvent.setup();
    await user.click(button('Stop waiting…'));
    expect(onStop).toHaveBeenCalledTimes(1);
    await expectAccessible(container);
    rerender(<ReconcileStatus status={{ ...RECONCILE_PENDING, canAbandon: false }} onStopWaiting={onStop} />);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<ReconcileStatus status={RECONCILE_PENDING} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('W6-04 (R1-W6-04-DEPOSIT): shows every residual warning and enables "Stop waiting" only after each acknowledgement', async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const { container } = render(<AbandonReview review={ABANDON_DEPOSIT} onConfirm={onConfirm} onCancel={onCancel} />);
    expect(screen.getByRole('region', { name: 'Stop waiting for this payment?' })).toBeTruthy();
    const warn = note(/Before you stop waiting/);
    expect(warn.textContent).toMatch(/signed copy may still exist/);
    expect(warn.textContent).toMatch(/both shields execute/);
    expect(warn.textContent).toMatch(/keeps being checked/);
    const boxes = screen.getAllByRole<HTMLInputElement>('checkbox');
    expect(boxes).toHaveLength(2);
    expect(button('Stop waiting').disabled).toBe(true);
    const user = userEvent.setup();
    await user.click(boxes[0] as HTMLInputElement);
    expect(button('Stop waiting').disabled).toBe(true);
    expect(screen.getByText('Confirm both items to continue (1 of 2 confirmed).')).toBeTruthy();
    await user.click(boxes[1] as HTMLInputElement);
    expect(button('Stop waiting').disabled).toBe(false);
    await user.click(button('Stop waiting'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await user.click(button('Keep waiting'));
    expect(onCancel).toHaveBeenCalledTimes(1);
    await expectAccessible(container);
  });

  it('W6-04: is keyboard operable and clears the acknowledgements when the review changes', async () => {
    const onConfirm = vi.fn();
    const { rerender } = render(<AbandonReview review={ABANDON_DEPOSIT} onConfirm={onConfirm} />);
    const user = userEvent.setup();
    for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) {
      b.focus();
      await user.keyboard(' ');
      expect(b.checked).toBe(true);
    }
    rerender(<AbandonReview review={{ ...ABANDON_DEPOSIT, warnings: [...ABANDON_DEPOSIT.warnings, 'A new warning.'] }} onConfirm={onConfirm} />);
    expect(button('Stop waiting').disabled).toBe(true);
    expect(screen.getByText(/your confirmations were cleared/).getAttribute('aria-live')).toBe('polite');
    for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) await user.click(b);
    button('Stop waiting').focus();
    await user.keyboard('{Enter}');
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('W6-04: when stopping is not allowed it says why and offers no confirm button (fail closed)', async () => {
    const onConfirm = vi.fn();
    const { container, rerender } = render(<AbandonReview review={ABANDON_BLOCKED} onConfirm={onConfirm} />);
    expect(screen.getByText(/already in a block/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    await expectAccessible(container);
    // An "allowed" review without acknowledgements or confirm text is never confirmable.
    rerender(<AbandonReview review={{ ...ABANDON_DEPOSIT, acknowledgements: [] }} onConfirm={onConfirm} />);
    expect(button('Stop waiting').disabled).toBe(true);
    rerender(<AbandonReview review={{ ...ABANDON_DEPOSIT, confirmText: null }} onConfirm={onConfirm} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('W6-04: before submission one confirmation cancels; counts and fallbacks read correctly', async () => {
    const onCancel = vi.fn();
    const before = {
      ...ABANDON_DEPOSIT, kind: 'before-submission' as const, title: 'Cancel this attempt?', warnings: [], confirmText: 'Cancel attempt',
      summary: 'Nothing was sent. Cancelling is final: this attempt cannot be resumed, and a new payment starts a new attempt.',
      acknowledgements: [{ id: 'cancel', text: 'I want to cancel this attempt.' }],
    };
    const { rerender } = render(<AbandonReview review={before} onConfirm={() => undefined} onCancel={onCancel} />);
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.getByText('Confirm the item to continue (0 of 1 confirmed).')).toBeTruthy();
    const user = userEvent.setup();
    await user.click(button('Keep this attempt'));
    expect(onCancel).toHaveBeenCalledTimes(1);
    rerender(<AbandonReview review={{ ...ABANDON_DEPOSIT, acknowledgements: [...ABANDON_DEPOSIT.acknowledgements, { id: 'x', text: 'I understand a third thing.' }] }} onConfirm={() => undefined} />);
    expect(screen.getByText('Confirm all 3 items to continue (0 of 3 confirmed).')).toBeTruthy();
    rerender(<AbandonReview review={{ ...ABANDON_BLOCKED, blockedReason: null }} onConfirm={() => undefined} />);
    expect(screen.getByText(/already in a block/)).toBeTruthy();
  });

  it('W6-04: the recovery checklist counts watched payments', () => {
    render(<RecoveryChecklist checklist={{ ...RECOVERY, watchedText: '1 payment you stopped waiting for is still being checked on the chain. A signed copy may still be included later.' }} />);
    expect(screen.getByRole('note').textContent).toMatch(/1 payment you stopped waiting for/);
  });
});

describe('C recovery: restore report', () => {
  it('shows the phase, the journal warning, network flags and each earlier payment; never offers spending', async () => {
    const { container } = render(<RestoreReport report={RESTORE} />);
    const region = screen.getByRole('region', { name: /Restore Checking earlier payments/ });
    expect(within(region).getByText(/Spending is decided by the recovery checks/)).toBeTruthy();
    expect(screen.getByRole('note').textContent).toMatch(/not known/);
    expect(screen.getByText(/first activity block is not recorded/)).toBeTruthy();
    expect(screen.getByText('Stopped waiting, still watched').getAttribute('data-tone')).toBe('warning');
    expect(screen.getByText('Not settled yet')).toBeTruthy();
    expect(screen.getByText('1 still watched, 1 not resolved yet.')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    await expectAccessible(container);
    cleanup();
    render(<RestoreReport report={{ ...RESTORE, tone: 'danger', phaseLabel: 'Unknown restore state', journalWarning: null, networks: [], flags: [], items: [], watchedCount: 0, unresolvedCount: 0 }} />);
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByText(/still watched/)).toBeNull();
  });
});

describe('R1 errors: fixed text only', () => {
  it('shows the title, summary and next action; a danger tone is an alert', async () => {
    const { container } = render(<SettlementErrorNotice error={ERROR_QUOTE} />);
    const shown = note(/Fees or terms changed/);
    expect(shown.textContent).toMatch(/changed since you reviewed/);
    expect(shown.textContent).toMatch(/Review the new quote/);
    await expectAccessible(container);
    cleanup();
    render(<SettlementErrorNotice error={ERROR_UNKNOWN} />);
    expect(screen.getByRole('alert').textContent).toMatch(/Check the transaction status/);
    cleanup();
    render(<SettlementErrorNotice error={{ ...ERROR_QUOTE, tone: 'odd' as never }} />);
    expect(screen.getByRole('alert')).toBeTruthy();
  });
});

describe('W5: runtime probe', () => {
  it('W5: a hint report says it is not tested yet; an active report lists what is missing', async () => {
    const { container } = render(<RuntimeSupportNotice runtime={RUNTIME_HINT} />);
    expect(note(/Not checked in this browser yet/).textContent).toMatch(/not been tested yet/);
    await expectAccessible(container);
    cleanup();
    render(<RuntimeSupportNotice runtime={RUNTIME_NO_WASM} />);
    expect(note(/This browser cannot run this feature/)).toBeTruthy();
    cleanup();
    const { container: empty } = render(<RuntimeSupportNotice runtime={{ ...RUNTIME_HINT, supported: true, probe: 'active' }} />);
    expect(empty.textContent).toBe('');
  });
});
