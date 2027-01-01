// @vitest-environment jsdom
// R2 and R3 tests of lane UI (GP-RAILGUN-01) for the RAILGUN settlement UI. Each test name starts with the finding id.
import axe from 'axe-core';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AbandonReview } from './AbandonReview';
import { FeeAuthorizationReview } from './FeeAuthorizationReview';
import { JournalLossReview } from './JournalLossReview';
import { ProviderSelector } from './ProviderSelector';
import { RestoreReport } from './RestoreReport';
import { SettlementErrorNotice } from './SettlementErrorNotice';
import { SettlementProgressPanel } from './SettlementProgressPanel';
import { EligibilityStatus, ReconcileStatus } from './SettlementStatus';
import { UnreadableRecords } from './UnreadableRecords';
import { BackupStatus, LocalWalletState } from './WalletStatus';
import { ABANDON_BLOCKED, ABANDON_DEPOSIT, AUTH, BANNED_COPY, ENTRIES, FEES, GAS_PAYER, PAYMENT } from './fixtures.testutil';
import {
  ABANDON_MATCHING, ABANDON_POSSIBLY_PAID, ABANDON_UNSEARCHED, BACKUP_CURRENT, BACKUP_OLD, BACKUP_UNKNOWN, ELIGIBILITY_UNKNOWN, ERROR_BACKUP_OLD, ERROR_REPEAT, GIVE_UP, LOCAL_OK, LOCAL_SYNC,
  LOSS_OFF, LOSS_READY, LOSS_WAITING, PROGRESS_AUTHORIZE, PROGRESS_UNKNOWN, RECONCILE_MATCHING, RECONCILE_POSSIBLY_PAID, RECONCILE_REPAIRED, RECONCILE_UNKNOWN, RECONCILE_UNSEARCHED,
  RESTORE_ACCEPTED, RESTORE_LOST, SPENDER_HASH, UNREADABLE, UNREADABLE_BROKEN,
} from './fixturesR2.testutil';

afterEach(() => {
  cleanup();
});

async function expectAccessible(container: HTMLElement): Promise<void> {
  const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`)).toEqual([]);
  expect(container.textContent ?? '').not.toMatch(BANNED_COPY);
}
const button = (name: string | RegExp): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name });
const tickAll = async (): Promise<void> => {
  const user = userEvent.setup();
  for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) await user.click(b);
};
const badge = (label: string): string | null => screen.getByText(label, { selector: '.rg-badge' }).getAttribute('data-tone');
const nothing = (): void => undefined;

describe('AB2-R3-05 / AB2-R3-02: a payment that is probably on the chain', () => {
  it.each([
    ['AB2-R3-05 matching deposit', RECONCILE_MATCHING, 'Probably on the chain'], ['REG-08 unfinished search', RECONCILE_UNSEARCHED, 'Sent, check not finished'],
    ['AB2-R3-02 possibly paid', RECONCILE_POSSIBLY_PAID, 'May already be paid'],
  ])('%s: a word label, the next step, and only the acknowledged way to stop waiting', async (_name, status, label) => {
    const onStop = vi.fn();
    const { container, rerender } = render(<ReconcileStatus status={status} onStopWaiting={onStop} />);
    expect(badge(label)).toBe('warning');
    expect(screen.getByText(/Do not (deposit|pay) again/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stop waiting…' })).toBeNull();
    await userEvent.setup().click(button('Stop waiting anyway…'));
    expect(onStop).toHaveBeenCalledTimes(1);
    await expectAccessible(container);
    rerender(<ReconcileStatus status={status} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('AB2-R3-02: shows the full hash of the transaction to look at', () => {
    render(<ReconcileStatus status={RECONCILE_POSSIBLY_PAID} />);
    expect(screen.getByText(SPENDER_HASH).closest('details')).toBeNull();
    expect(screen.getByText(/Transaction to look at/)).toBeTruthy();
  });

  it('AB2-NEW-03: a confirmed payment says when its fee was not compared', () => {
    render(<ReconcileStatus status={RECONCILE_REPAIRED} />);
    expect(screen.getByText(/The fee was not compared/).closest('details')).toBeNull();
    expect(badge('Confirmed on chain')).toBe('success');
  });

  it.each([
    ['AB2-R3-05 / UI-V2-01 matching deposit', ABANDON_MATCHING, { userAcknowledged: true, acknowledgeMatchingDeposit: true, acknowledgeUnsearched: true }, /do not deposit again/],
    ['REG-08 unfinished search', ABANDON_UNSEARCHED, { userAcknowledged: true, acknowledgeUnsearched: true }, /may already be on the chain/],
    ['AB2-R3-02 possibly paid', ABANDON_POSSIBLY_PAID, { userAcknowledged: true, acknowledgePossiblyPaid: true }, /you pay twice/],
  ])('%s: the review hands over its own consent flag, and only after every acknowledgement', async (_name, review, consent, warning) => {
    const onConfirm = vi.fn();
    const { container } = render(<AbandonReview review={review} onConfirm={onConfirm} onCancel={nothing} />);
    expect(screen.getByRole('note').textContent).toMatch(warning);
    expect(button('Stop waiting anyway').disabled).toBe(true);
    await expectAccessible(container);
    const user = userEvent.setup();
    expect(screen.getAllByRole('checkbox').length).toBeGreaterThan(1);
    for (const box of screen.getAllByRole('checkbox')) {
      expect(button('Stop waiting anyway').disabled).toBe(true);
      await user.click(box);
    }
    await user.click(button('Stop waiting anyway'));
    expect(onConfirm.mock.calls).toEqual([[consent]]);
  });

  it('AB2-R3-05: without a consent flag there is nothing to confirm, and a new flag clears the ticks', async () => {
    const onConfirm = vi.fn();
    const { rerender } = render(<AbandonReview review={{ ...ABANDON_MATCHING, consent: null }} onConfirm={onConfirm} />);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<AbandonReview review={ABANDON_MATCHING} onConfirm={onConfirm} />);
    await tickAll();
    rerender(<AbandonReview review={{ ...ABANDON_MATCHING, consent: { userAcknowledged: true } }} onConfirm={onConfirm} />);
    expect(button('Stop waiting anyway').disabled).toBe(true);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe('REG-09 / REG-2 / DOC-4: the review before authorizing', () => {
  const REPEAT = {
    ...AUTH,
    warnings: ['A payment with the same recipient, token and amount is already confirmed on the chain, or may already have been made. If you continue, you pay it again: this pays twice.'],
    acknowledgements: [{ id: 'repeat-payment', text: 'I know this same payment is already confirmed on the chain or may already have been made, and I want to pay it again.' }, ...AUTH.acknowledgements],
    consent: { repeatPayment: true },
  };

  it('REG-09: a repeated payment shows its warning in full and hands over the flag only after its own acknowledgement', async () => {
    const onContinue = vi.fn();
    const { container } = render(<FeeAuthorizationReview fees={FEES} authorization={REPEAT} onContinue={onContinue} />);
    const warning = screen.getByText(/this pays twice/);
    expect(warning.closest('details')).toBeNull();
    expect(warning.closest('[role="note"]')?.textContent).toMatch(/Read this first/);
    const user = userEvent.setup();
    for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) if (!/pay it again/.test(b.labels?.[0]?.textContent ?? '')) await user.click(b);
    expect(button('Continue').disabled).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: /I want to pay it again/ }));
    await user.click(button('Continue'));
    expect(onContinue.mock.calls).toEqual([[{ repeatPayment: true }]]);
    await expectAccessible(container);
  });

  it('REG-09: a first payment has no warning and hands over no flag; a warning that appears later clears the ticks', async () => {
    const onContinue = vi.fn();
    const { rerender } = render(<FeeAuthorizationReview fees={FEES} authorization={AUTH} onContinue={onContinue} />);
    expect(screen.queryByText(/Read this first/)).toBeNull();
    await tickAll();
    await userEvent.setup().click(button('Continue'));
    expect(onContinue.mock.calls).toEqual([[{}]]);
    rerender(<FeeAuthorizationReview fees={FEES} authorization={{ ...AUTH, warnings: ['A payment record was lost on this wallet.'] }} onContinue={onContinue} />);
    expect(button('Continue').disabled).toBe(true);
    expect(screen.getByText('A payment record was lost on this wallet.')).toBeTruthy();
  });

  it('DOC-4 / RT-U04: a self-submitted transfer names the public payer address that the payee can likely learn, outside "More details"', () => {
    const { rerender } = render(<FeeAuthorizationReview fees={FEES} authorization={AUTH} onContinue={nothing} />);
    const text = screen.getByText(/the payee can likely learn/);
    expect(text.textContent).toContain(GAS_PAYER);
    expect(text.closest('details')).toBeNull();
    rerender(<FeeAuthorizationReview fees={FEES} authorization={{ ...AUTH, gasPayer: { ...AUTH.gasPayer, payeeText: null } }} onContinue={nothing} />);
    expect(screen.queryByText(/the payee can likely learn/)).toBeNull();
  });

  it('REG-09: the refusal leads back to the review; codes and details are never shown', () => {
    render(<><SettlementErrorNotice error={ERROR_REPEAT} /><SettlementErrorNotice error={ERROR_BACKUP_OLD} /></>);
    const [repeat, backup] = screen.getAllByRole('note');
    expect(repeat?.textContent).toMatch(/go back to the review/);
    expect(backup?.textContent).toMatch(/Confirm your backup again/);
    expect(document.body.textContent).not.toMatch(/REPEAT_PAYMENT|BACKUP_UNCONFIRMED|backup-too-old/);
  });
});

describe('REG-2: a lost payment record', () => {
  it('REG-2: the restore report says what is lost, what to do, and where each network was scanned from', async () => {
    const { container } = render(<RestoreReport report={{ ...RESTORE_LOST, missingText: '1 payment on this device is missing from the recovery record. Save a new recovery record, then restore again.' }} />);
    const [record, missing] = screen.getAllByRole('note');
    expect(record?.textContent).toMatch(/was lost or replaced/);
    expect(record?.textContent).toMatch(/Do not make a recent payment again/);
    expect(missing?.textContent).toMatch(/missing from the recovery record/);
    expect(screen.getByText(/scanned from the first block of your wallet/)).toBeTruthy();
    expect(badge('Probably on the chain')).toBe('warning');
    expect(screen.getAllByText(/Do not pay again\./)).toHaveLength(2);
    await expectAccessible(container);
  });

  it('REG-2: after an accepted loss the report stays a warning and names the payment that was given up', async () => {
    const { container } = render(<RestoreReport report={RESTORE_ACCEPTED} />);
    expect(badge('Restored, payment record lost')).toBe('warning');
    expect(badge('Given up, still watched')).toBe('warning');
    expect(screen.getByText(/Check with the recipient before you make this payment again/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    await expectAccessible(container);
  });

  it('REG-2: accepting the loss shows the warnings and the waiting rules, then hands over the flag after every item', async () => {
    const onAccept = vi.fn();
    const onCancel = vi.fn();
    const { container } = render(<JournalLossReview review={LOSS_READY} onAccept={onAccept} onCancel={onCancel} />);
    expect(screen.getByRole('region', { name: 'Accept the lost payment record?' })).toBeTruthy();
    expect(screen.getByRole('note').textContent).toMatch(/it can be paid twice/);
    expect(screen.getByRole('heading', { name: 'How the wait works' })).toBeTruthy();
    expect(screen.getByText(/The wait starts again when/).closest('details')).toBeNull();
    expect(button('Accept the loss and restore').disabled).toBe(true);
    await expectAccessible(container);
    await tickAll();
    const user = userEvent.setup();
    await user.click(button('Accept the loss and restore'));
    expect(onAccept.mock.calls).toEqual([[{ journalLossAcknowledged: true }]]);
    await user.click(button('Not now'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('REG-2: while blocks are missing, or when it is switched off, it says why and offers no way to accept', async () => {
    const onAccept = vi.fn();
    const { container, rerender } = render(<JournalLossReview review={LOSS_WAITING} onAccept={onAccept} />);
    expect(screen.getByText(/4 of 12 blocks have passed/)).toBeTruthy();
    expect(screen.getByText(/only after enough new blocks/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    await expectAccessible(container);
    rerender(<JournalLossReview review={LOSS_OFF} onAccept={onAccept} />);
    expect(screen.getByText(/switched off in this app/)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'How the wait works' })).toBeNull();
    // Contradicting props stay closed.
    rerender(<JournalLossReview review={{ ...LOSS_OFF, blockedReason: null }} onAccept={onAccept} />);
    expect(screen.getByText(/switched off in this app/)).toBeTruthy();
    rerender(<JournalLossReview review={{ ...LOSS_READY, consent: null }} onAccept={onAccept} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(onAccept).not.toHaveBeenCalled();
  });
});

describe('REG-04 / AB2-NEW-03: payment records that do not open', () => {
  it('REG-04: each record has a word label and only the action that is possible for it', async () => {
    const onRepair = vi.fn();
    const onCancel = vi.fn();
    const { container } = render(<UnreadableRecords records={UNREADABLE} onRepair={onRepair} onCancelAttempt={onCancel} />);
    const items = screen.getAllByRole('listitem').filter((li) => li.querySelector('.rg-badge') !== null);
    expect(items.map((li) => li.querySelector('.rg-badge')?.textContent)).toEqual(['Can be repaired', 'Never sent', 'Confirmed, details lost', 'Cannot be repaired yet']);
    expect(items.map((li) => within(li).queryAllByRole('button').map((b) => b.textContent))).toEqual([['Repair this record'], ['Cancel this attempt…'], [], []]);
    const user = userEvent.setup();
    await user.click(button('Repair this record'));
    await user.click(button('Cancel this attempt…'));
    expect(onRepair.mock.calls).toEqual([[UNREADABLE.records[0]?.intentDigest]]);
    expect(onCancel.mock.calls).toEqual([[UNREADABLE.records[1]?.intentDigest]]);
    // Two records can have the same button text; the digest tells them apart for a screen reader.
    expect(document.getElementById(button('Repair this record').getAttribute('aria-describedby') ?? '')?.textContent).toBe(UNREADABLE.records[0]?.intentDigest);
    await expectAccessible(container);
  });

  it('AB2-NEW-03: says before the repair what it cannot bring back', () => {
    render(<UnreadableRecords records={UNREADABLE} />);
    expect(screen.getByRole('heading', { name: 'What a repair cannot bring back' })).toBeTruthy();
    expect(screen.getByText(/the fee is not compared after a repair/).closest('details')).toBeNull();
    expect(screen.getByText(/counts from the repair/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('REG-04: records that could not be read are an alert, not an empty list', async () => {
    const { container } = render(<UnreadableRecords records={UNREADABLE_BROKEN} onRepair={nothing} onCancelAttempt={nothing} />);
    expect(screen.getByRole('alert').textContent).toMatch(/could not be read. Spending stays blocked/);
    expect(screen.queryByRole('list')).toBeNull();
    await expectAccessible(container);
  });
});

describe('FV-01 / RG-REC-04: backup confirmation and wallet data', () => {
  it('FV-01: a confirmation older than the limit asks for it again and says that the balance stays visible', async () => {
    const onConfirm = vi.fn();
    const { container, rerender } = render(<BackupStatus backup={BACKUP_OLD} onConfirmBackup={onConfirm} />);
    expect(badge('Confirm your backup again')).toBe('warning');
    expect(screen.getByText(/your balance stays visible/)).toBeTruthy();
    // W4-PEOPLE-06: the check blocks what takes tokens out. What goes in is not blocked, so the text must not say that everything is.
    expect(screen.getByText('Shielded transfers and unshielding are blocked by this check. Shielding is not blocked, but do not shield more tokens if you no longer have the phrase.')).toBeTruthy();
    await userEvent.setup().click(button('Confirm backup…'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await expectAccessible(container);
    rerender(<BackupStatus backup={BACKUP_CURRENT} onConfirmBackup={onConfirm} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('This check does not block payments. Other checks still apply.')).toBeTruthy();
    rerender(<BackupStatus backup={BACKUP_UNKNOWN} />);
    expect(badge('Backup status not known')).toBe('danger');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('RG-REC-04: the wallet data on this device has a word label and never says that spending is allowed', async () => {
    const { container } = render(<><LocalWalletState local={LOCAL_SYNC} /><LocalWalletState local={LOCAL_OK} /></>);
    expect(badge('Scan needed')).toBe('warning');
    expect(badge('Wallet data present')).toBe('info');
    expect(screen.getByText(/Run a balance scan/)).toBeTruthy();
    expect(container.textContent).not.toMatch(/spending is allowed/i);
    await expectAccessible(container);
  });
});

describe('F2 fail closed / RT-U05: no state by colour only', () => {
  const VIEWS: readonly (readonly [string, ReactElement])[] = [
    ['matching deposit', <ReconcileStatus key="1" status={RECONCILE_MATCHING} />], ['unfinished search', <ReconcileStatus key="2" status={RECONCILE_UNSEARCHED} />],
    ['possibly paid', <ReconcileStatus key="3" status={RECONCILE_POSSIBLY_PAID} />], ['unknown status', <ReconcileStatus key="4" status={RECONCILE_UNKNOWN} />],
    ['unknown eligibility', <EligibilityStatus key="5" eligibility={ELIGIBILITY_UNKNOWN} />], ['lost record', <RestoreReport key="6" report={RESTORE_LOST} />],
    ['accepted loss', <RestoreReport key="7" report={RESTORE_ACCEPTED} />], ['unreadable records', <UnreadableRecords key="8" records={UNREADABLE} />],
    ['old backup', <BackupStatus key="9" backup={BACKUP_OLD} />], ['unknown backup', <BackupStatus key="10" backup={BACKUP_UNKNOWN} />], ['wallet data', <LocalWalletState key="11" local={LOCAL_SYNC} />],
  ];
  it.each(VIEWS)('%s: every badge has words, and none has the success tone', (_name, view) => {
    const { container } = render(view);
    const badges = [...container.querySelectorAll('.rg-badge')];
    expect(badges.length).toBeGreaterThan(0);
    for (const b of badges) {
      expect(b.textContent).toMatch(/[a-z]{3}/i);
      expect(b.getAttribute('data-tone')).not.toBe('success');
    }
  });

  it('F2 fail closed: an unknown status or eligibility is shown in words with the safe next step', async () => {
    const { container } = render(<><ReconcileStatus status={RECONCILE_UNKNOWN} onStopWaiting={nothing} /><EligibilityStatus eligibility={ELIGIBILITY_UNKNOWN} /></>);
    expect(badge('Status unknown')).toBe('danger');
    expect(screen.getByText(/Do not send the payment again/)).toBeTruthy();
    expect(screen.getByText('Spending is blocked by this check.')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    await expectAccessible(container);
  });

  it('F2 fail closed: progress of a payment has no steps; an unknown stage is a stopped panel', async () => {
    const { container, rerender } = render(<SettlementProgressPanel title="Payment" progress={PROGRESS_AUTHORIZE} />);
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuetext')).toMatch(/about 50 percent/);
    await expectAccessible(container);
    rerender(<SettlementProgressPanel title="Payment" progress={PROGRESS_UNKNOWN} />);
    expect(screen.getByRole('alert').textContent).toMatch(/cannot tell how far/);
  });

  it('F2: a provider that works with limits says so in words and can be chosen', async () => {
    const onChange = vi.fn();
    const limited = { ...ENTRIES[1]!, badgeText: 'Works with limits right now', tone: 'warning' as const };
    render(<ProviderSelector entries={[limited]} value={null} onChange={onChange} />);
    expect(badge('Works with limits right now')).toBe('warning');
    await userEvent.setup().click(screen.getByRole('radio'));
    expect(onChange).toHaveBeenCalledWith(limited.id);
  });
});

describe('UI-V2-07: a tick is for one payment only', () => {
  const OTHER = { intentDigest: `sha256:${'b2'.repeat(32)}`, text: PAYMENT.text };

  it.each([['abandon', ABANDON_DEPOSIT, 'Stop waiting'], ['matching deposit', ABANDON_MATCHING, 'Stop waiting anyway']])(
    'UI-V2-07 %s: another payment with the same texts clears the ticks, and its digest is on the screen', async (_name, review, confirm) => {
      const onConfirm = vi.fn();
      const { container, rerender } = render(<AbandonReview review={review} onConfirm={onConfirm} />);
      expect(screen.getByText(PAYMENT.text).closest('details')).toBeNull();
      expect(screen.getByText(PAYMENT.intentDigest)).toBeTruthy();
      await expectAccessible(container);
      await tickAll();
      expect(button(confirm).disabled).toBe(false);
      rerender(<AbandonReview review={{ ...review, payment: OTHER }} onConfirm={onConfirm} />);
      expect(button(confirm).disabled).toBe(true);
      expect(screen.getAllByRole<HTMLInputElement>('checkbox').some((b) => b.checked)).toBe(false);
      expect(screen.getByText(/your confirmations were cleared/)).toBeTruthy();
      expect(screen.getByText(OTHER.intentDigest)).toBeTruthy();
      expect(screen.queryByText(PAYMENT.intentDigest)).toBeNull();
      await userEvent.setup().click(button(confirm));
      expect(onConfirm).not.toHaveBeenCalled();
    });

  it('UI-V2-07: a refused review names its payment too, and a review without a payment cannot be confirmed', () => {
    const onConfirm = vi.fn();
    const { rerender } = render(<AbandonReview review={ABANDON_BLOCKED} onConfirm={onConfirm} />);
    expect(screen.getByText(PAYMENT.intentDigest)).toBeTruthy();
    rerender(<AbandonReview review={{ ...ABANDON_DEPOSIT, payment: null }} onConfirm={onConfirm} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('UI-V2-07 fee review: a second payment with the same amount and recipient clears the ticks', async () => {
    const onContinue = vi.fn();
    const { container, rerender } = render(<FeeAuthorizationReview fees={FEES} authorization={AUTH} onContinue={onContinue} />);
    expect(screen.getByText(PAYMENT.intentDigest)).toBeTruthy();
    await tickAll();
    expect(button('Continue').disabled).toBe(false);
    rerender(<FeeAuthorizationReview fees={FEES} authorization={{ ...AUTH, intentDigest: OTHER.intentDigest }} onContinue={onContinue} />);
    expect(button('Continue').disabled).toBe(true);
    expect(screen.getByText(/your confirmations were cleared/)).toBeTruthy();
    expect(screen.getByText(OTHER.intentDigest)).toBeTruthy();
    await expectAccessible(container);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it.each([
    ['another wallet', { ...LOSS_READY.subject!, walletFingerprint: `sha256:${'d4'.repeat(32)}` }], ['a later recovery record', { ...LOSS_READY.subject!, inventorySequence: 4, text: 'Recovery record number 4 of this wallet' }],
  ])('UI-V2-04 / UI-V2-07 lost record: %s clears the ticks', async (_name, subject) => {
    const onAccept = vi.fn();
    const { rerender } = render(<JournalLossReview review={LOSS_READY} onAccept={onAccept} />);
    expect(screen.getByText('Recovery record number 3 of this wallet.')).toBeTruthy();
    await tickAll();
    expect(button('Accept the loss and restore').disabled).toBe(false);
    rerender(<JournalLossReview review={{ ...LOSS_READY, subject }} onAccept={onAccept} />);
    expect(button('Accept the loss and restore').disabled).toBe(true);
    rerender(<JournalLossReview review={{ ...LOSS_READY, subject: null }} onAccept={onAccept} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(onAccept).not.toHaveBeenCalled();
  });
});

describe('UI-V2-06: a payment that this version cannot review', () => {
  // The output of `authorizationSummary` for an unknown operation.
  const REASON = 'This payment holds something that this app version does not know, so it cannot be shown in full and cannot be approved. Nothing was sent. Use a newer app version.';
  const BLOCKED = {
    ...AUTH, intentDigest: null, blockedReason: REASON, headline: 'This payment cannot be reviewed.', signs: [], warnings: [], hiddenOnChain: [], observers: [], contacts: [], atRest: [], assumptions: [], acknowledgements: [], details: [],
  };

  it('UI-V2-06: it says why and offers no Continue, only the way back', async () => {
    const onContinue = vi.fn();
    const onCancel = vi.fn();
    const { container } = render(<FeeAuthorizationReview fees={FEES} authorization={BLOCKED} onContinue={onContinue} onCancel={onCancel} />);
    expect(screen.getByRole('alert').textContent).toContain(REASON);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Cancel']);
    await expectAccessible(container);
    await userEvent.setup().click(button('Cancel'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('UI-V2-06: a reason or a missing digest stops the review even when the items are there', async () => {
    const onContinue = vi.fn();
    const { rerender } = render(<FeeAuthorizationReview fees={FEES} authorization={AUTH} onContinue={onContinue} />);
    await tickAll();
    for (const over of [{ blockedReason: REASON }, { intentDigest: null }]) {
      rerender(<FeeAuthorizationReview fees={FEES} authorization={{ ...AUTH, ...over }} onContinue={onContinue} />);
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.getByRole('alert').textContent).toMatch(/cannot be (authorized|reviewed)/i);
    }
    // Back to the first payment: the old ticks are gone.
    rerender(<FeeAuthorizationReview fees={FEES} authorization={AUTH} onContinue={onContinue} />);
    expect(button('Continue').disabled).toBe(true);
    expect(onContinue).not.toHaveBeenCalled();
  });
});

describe('UI-V2-10: giving up one payment of a lost record', () => {
  it('UI-V2-10: only an entry that may be paid offers it, and the button is tied to its digest', async () => {
    const onGiveUp = vi.fn();
    const { container, rerender } = render(<RestoreReport report={RESTORE_LOST} onGiveUp={onGiveUp} />);
    const b = button('Give up this payment…');
    expect(document.getElementById(b.getAttribute('aria-describedby') ?? '')?.textContent).toBe(RESTORE_LOST.items[1]?.intentDigest);
    await userEvent.setup().click(b);
    expect(onGiveUp.mock.calls).toEqual([[RESTORE_LOST.items[1]?.intentDigest]]);
    await expectAccessible(container);
    rerender(<RestoreReport report={RESTORE_LOST} />);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<RestoreReport report={RESTORE_ACCEPTED} onGiveUp={onGiveUp} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('UI-V2-10: the review names the payment and hands over only its digest, after both items', async () => {
    const onConfirm = vi.fn();
    const { container } = render(<AbandonReview review={GIVE_UP} onConfirm={onConfirm} onCancel={nothing} />);
    expect(screen.getByText('Payment on Local test chain (31337), amount not known')).toBeTruthy();
    expect(screen.getByRole('note').textContent).toMatch(/you pay twice/);
    expect(screen.getByRole('note').textContent).toMatch(/only together with accepting the lost payment record/);
    expect(button('Give up this payment').disabled).toBe(true);
    await expectAccessible(container);
    await tickAll();
    await userEvent.setup().click(button('Give up this payment'));
    expect(onConfirm.mock.calls).toEqual([[{ possiblyPaidAcknowledged: [GIVE_UP.payment?.intentDigest] }]]);
  });
});
