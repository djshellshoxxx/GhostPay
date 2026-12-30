// @vitest-environment jsdom
import { openFragment, type OpenFragmentResult } from '@ghostpay/invoice-schema';
import { buildErc20Metadata, deriveStealthPayment, parseMetadata } from '@ghostpay/core-crypto';
import { grossForNet, routerSplit } from '@ghostpay/chain-adapters';
import { bytesToHex } from '@noble/hashes/utils.js';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeParsed, NOW } from '../test/invoiceFixtures';
import { clearSession, generateSession, getSessionPublic } from '../lib/session';
import type { ScanMatch } from '../lib/scanClient';
import { PART_INTERVAL_MS, QrFrame } from './QrFrame';
import { ReceiptPanel } from './ReceiptPanel';

const vaultMock = vi.hoisted(() => ({
  create: undefined as ((chainId: number, sellerKeyId: string) => Promise<unknown>) | undefined,
}));

vi.mock('@ghostpay/invoice-schema', async (original) => {
  const actual = await original<typeof import('@ghostpay/invoice-schema')>();
  return { ...actual, openFragment: vi.fn(actual.openFragment) };
});

vi.mock('../lib/reconciliationVault', async (original) => {
  const actual = await original<typeof import('../lib/reconciliationVault')>();
  return {
    ...actual,
    createCurrentReconciliationVault: (chainId: number, sellerKeyId: string) =>
      vaultMock.create !== undefined
        ? vaultMock.create(chainId, sellerKeyId)
        : actual.createCurrentReconciliationVault(chainId, sellerKeyId),
  };
});

beforeEach(async () => {
  clearSession();
  vaultMock.create = undefined;
  const actual = await vi.importActual<typeof import('@ghostpay/invoice-schema')>('@ghostpay/invoice-schema');
  vi.mocked(openFragment).mockReset().mockImplementation(actual.openFragment);
});

afterEach(() => {
  cleanup();
  vaultMock.create = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function verifiedMatch(tx = 'c'): ScanMatch {
  return {
    chainId: 84532,
    announcement: { transactionHash: `0x${tx.repeat(64)}` },
    stealthAddress: `0x${'a'.repeat(40)}`,
    metadata: { kind: 'native', token: '0x', netAmount: 123_456n, viewTag: 1 },
    viaRouter: true,
    receipt: 'verified',
  } as unknown as ScanMatch;
}

async function renderBoundFixture() {
  vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
  const { parsed, link } = await makeParsed({ feePolicy: 'payer_pays' });
  const seller = getSessionPublic()!;
  const payment = deriveStealthPayment(parsed.invoice.metaAddress);
  const amount = parsed.invoice.amountPolicy.mode === 'fixed_token' ? BigInt(parsed.invoice.amountPolicy.tokenAmount) : 0n;
  const metadata = `0x${bytesToHex(buildErc20Metadata(payment.viewTag, parsed.invoice.token, routerSplit(grossForNet(amount)).net))}`;
  const match = {
    chainId: parsed.invoice.chainId,
    stealthAddress: payment.stealthAddress,
    metadata: parseMetadata(metadata),
    receipt: 'verified',
    viaRouter: true,
    tagMatches: true,
    announcement: {
      id: 'ux-fixture',
      schemeId: 1n,
      stealthAddress: payment.stealthAddress,
      ephemeralPublicKey: `0x${bytesToHex(payment.ephemeralPublicKey)}`,
      metadata,
      transactionHash: `0x${'c'.repeat(64)}`,
      blockTimestamp: String(NOW + 60),
    },
  } as unknown as ScanMatch;
  render(<ReceiptPanel match={match} sellerSignerPublicKey={seller.signerPublicKey} />);
  const user = userEvent.setup();
  return { user, parsed, link, seller, match };
}

describe('ReceiptPanel UX and accessibility polish', () => {
  it('applies .check to both consent checkbox labels and preserves spellCheck=false on textareas', async () => {
    const { user, link } = await renderBoundFixture();
    const invoiceTextarea = screen.getByLabelText('Signed invoice link or fragment');
    expect(invoiceTextarea.getAttribute('spellcheck')).toBe('false');

    const openConsent = screen.getByLabelText('I consent to opening this invoice locally to bind the receipt.');
    expect(openConsent.closest('label')?.classList.contains('check')).toBe(true);

    fireEvent.change(invoiceTextarea, { target: { value: link } });
    await user.click(openConsent);
    await user.click(screen.getByRole('button', { name: 'Validate invoice for receipt' }));
    await screen.findByText(/Validated invoice matches this scan/);

    const signConsent = screen.getByLabelText('I consent to signing these invoice and payment facts.');
    expect(signConsent.closest('label')?.classList.contains('check')).toBe(true);

    await user.click(signConsent);
    await user.click(screen.getByRole('button', { name: 'Sign receipt' }));
    const receiptTextarea = await screen.findByLabelText('Signed receipt JSON');
    expect(receiptTextarea.getAttribute('spellcheck')).toBe('false');
  });

  it('sets aria-busy on validate, sign, and archive buttons while pending and clears it when settled', async () => {
    const { user, parsed, link } = await renderBoundFixture();
    const validateButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Validate invoice for receipt' });
    const signButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Sign receipt' });

    expect(validateButton.getAttribute('aria-busy')).toBeNull();
    expect(signButton.getAttribute('aria-busy')).toBeNull();

    // 1. Validate pending -> aria-busy="true"
    let finishValidate!: (value: OpenFragmentResult) => void;
    const pendingValidate = new Promise<OpenFragmentResult>((resolve) => { finishValidate = resolve; });
    vi.mocked(openFragment).mockReturnValueOnce(pendingValidate);

    fireEvent.change(screen.getByLabelText('Signed invoice link or fragment'), { target: { value: link } });
    await user.click(screen.getByLabelText('I consent to opening this invoice locally to bind the receipt.'));
    await user.click(validateButton);

    await waitFor(() => { expect(validateButton.getAttribute('aria-busy')).toBe('true'); });
    expect(validateButton.disabled).toBe(true);

    await act(async () => {
      finishValidate({ status: 'ok', parsed });
      await pendingValidate;
    });
    await screen.findByText(/Validated invoice matches this scan/);
    expect(validateButton.getAttribute('aria-busy')).toBeNull();

    // 2. Sign pending -> aria-busy="true"
    let finishSignCheck!: (value: { records: never[] }) => void;
    let finishArchiveA!: () => void;
    const readState = vi.fn()
      .mockImplementationOnce(() => new Promise<{ records: never[] }>((resolve) => { finishSignCheck = resolve; }))
      .mockResolvedValue({ records: [] });
    const archiveReceipt = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { finishArchiveA = resolve; }))
      .mockResolvedValue(undefined);
    const vault = { readState, archiveReceipt, lock: vi.fn() };
    vaultMock.create = vi.fn().mockResolvedValue(vault);

    await user.click(screen.getByLabelText('I consent to signing these invoice and payment facts.'));
    await user.click(signButton);

    await waitFor(() => { expect(signButton.getAttribute('aria-busy')).toBe('true'); });
    expect(signButton.disabled).toBe(true);

    await act(async () => {
      finishSignCheck({ records: [] });
      await Promise.resolve();
    });
    await screen.findByLabelText('Signed receipt JSON');
    expect(signButton.getAttribute('aria-busy')).toBeNull();

    // 3. Archive pending (busy + queued waiting on regenerated receipt) -> aria-busy="true"
    const archiveButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Archive in encrypted vault' });
    expect(archiveButton.getAttribute('aria-busy')).toBeNull();

    await user.click(archiveButton);
    await waitFor(() => { expect(archiveReceipt).toHaveBeenCalledTimes(1); });
    const archivingButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Archiving receipt…' });
    expect(archivingButton.getAttribute('aria-busy')).toBe('true');

    // Regenerate a second manual receipt while archive A is still in flight -> waiting state stays aria-busy="true"
    fireEvent.change(screen.getByLabelText('Signed invoice link or fragment'), { target: { value: 'regenerated' } });
    fireEvent.change(screen.getByLabelText('Invoice digest (entered manually)'), { target: { value: `0x${'e'.repeat(64)}` } });
    await user.click(screen.getByRole('button', { name: 'Sign receipt' }));
    await screen.findByLabelText('Signed receipt JSON');

    const waitingButton = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Waiting for the previous receipt to finish archiving…',
    });
    expect(waitingButton.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      finishArchiveA();
      await Promise.resolve();
    });
    const readyArchive = await screen.findByRole<HTMLButtonElement>('button', { name: 'Archive in encrypted vault' });
    expect(readyArchive.getAttribute('aria-busy')).toBeNull();

    await user.click(readyArchive);
    const doneArchive = await screen.findByRole<HTMLButtonElement>('button', { name: 'Receipt archived' });
    expect(doneArchive.getAttribute('aria-busy')).toBeNull();
  });

  it('restores focus to the invoice textarea when Cancel is clicked or unmounts while focused', async () => {
    const { user, parsed, link } = await renderBoundFixture();
    const invoiceTextarea = screen.getByLabelText('Signed invoice link or fragment');

    let finishFirst!: (value: OpenFragmentResult) => void;
    const pendingFirst = new Promise<OpenFragmentResult>((resolve) => { finishFirst = resolve; });
    vi.mocked(openFragment).mockReturnValueOnce(pendingFirst);

    fireEvent.change(invoiceTextarea, { target: { value: link } });
    await user.click(screen.getByLabelText('I consent to opening this invoice locally to bind the receipt.'));
    await user.click(screen.getByRole('button', { name: 'Validate invoice for receipt' }));

    const cancelButton = await screen.findByRole('button', { name: 'Cancel invoice validation' });
    await user.click(cancelButton);
    expect(document.activeElement).toBe(invoiceTextarea);
    expect(document.activeElement).not.toBe(document.body);

    await act(async () => {
      finishFirst({ status: 'ok', parsed });
      await pendingFirst;
    });
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Cancel invoice validation' })).toBeNull(); });
    expect(document.activeElement).toBe(invoiceTextarea);

    // Also cover the case where Cancel holds focus when validation settles on its own.
    let finishSecond!: (value: OpenFragmentResult) => void;
    const pendingSecond = new Promise<OpenFragmentResult>((resolve) => { finishSecond = resolve; });
    vi.mocked(openFragment).mockReturnValueOnce(pendingSecond);

    await user.click(screen.getByRole('button', { name: 'Validate invoice for receipt' }));
    const cancelAgain = await screen.findByRole('button', { name: 'Cancel invoice validation' });
    cancelAgain.focus();
    expect(document.activeElement).toBe(cancelAgain);

    await act(async () => {
      finishSecond({ status: 'ok', parsed });
      await pendingSecond;
    });
    await screen.findByText(/Validated invoice matches this scan/);
    expect(document.activeElement).toBe(invoiceTextarea);
  });

  it('restores focus to the invoice textarea when Clear binding unmounts on click', async () => {
    const { user, link } = await renderBoundFixture();
    const invoiceTextarea = screen.getByLabelText('Signed invoice link or fragment');

    fireEvent.change(invoiceTextarea, { target: { value: link } });
    await user.click(screen.getByLabelText('I consent to opening this invoice locally to bind the receipt.'));
    await user.click(screen.getByRole('button', { name: 'Validate invoice for receipt' }));
    await screen.findByText(/Validated invoice matches this scan/);

    const clearButton = screen.getByRole('button', { name: 'Clear invoice binding' });
    clearButton.focus();
    expect(document.activeElement).toBe(clearButton);

    await user.keyboard('{Enter}');
    expect(screen.queryByRole('button', { name: 'Clear invoice binding' })).toBeNull();
    expect(document.activeElement).toBe(invoiceTextarea);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('keeps manual signing unaffected when ReceiptPanel renders with a plain verified match', async () => {
    const seller = generateSession();
    const user = userEvent.setup();
    render(<ReceiptPanel match={verifiedMatch()} sellerSignerPublicKey={seller.signerPublicKey} />);
    const signButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Sign receipt' });
    expect(signButton.getAttribute('aria-busy')).toBeNull();
    await user.type(screen.getByLabelText('Invoice digest (entered manually)'), `0x${'d'.repeat(64)}`);
    await user.click(signButton);
    await screen.findByLabelText('Signed receipt JSON');
    expect(signButton.getAttribute('aria-busy')).toBeNull();
  });
});

describe('QrFrame UX and accessibility polish', () => {
  function stubMotion(reduce: boolean): void {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: reduce && q.includes('reduce'), media: q }));
  }

  it('resets auto-advance when payload scope (kind, text, or chunks) changes while keeping equal payloads running', () => {
    stubMotion(false);
    vi.useFakeTimers();
    const { rerender } = render(
      <QrFrame kind="proof" text="payload-1" chunks={['a1', 'a2', 'a3']} caption="Receipt 1" />,
    );

    const checkbox = (): HTMLInputElement => screen.getByRole<HTMLInputElement>('checkbox');
    fireEvent.click(checkbox());
    expect(checkbox().checked).toBe(true);

    // Rerender with same kind/text and equal cloned chunks array: auto-advance continues.
    rerender(<QrFrame kind="proof" text="payload-1" chunks={['a1', 'a2', 'a3']} caption="Receipt 1 updated" />);
    expect(checkbox().checked).toBe(true);
    act(() => { vi.advanceTimersByTime(PART_INTERVAL_MS); });
    expect(screen.getByText('Part 2 of 3')).toBeTruthy();

    // Changing chunks stops auto-advance immediately and prevents timer ticks.
    rerender(<QrFrame kind="proof" text="payload-1" chunks={['b1', 'b2', 'b3']} caption="Receipt 2" />);
    expect(checkbox().checked).toBe(false);
    const statusAfterChunkChange = screen.getByText(/^Part \d+ of 3$/).textContent;
    act(() => { vi.advanceTimersByTime(PART_INTERVAL_MS * 2); });
    expect(screen.getByText(/^Part \d+ of 3$/).textContent).toBe(statusAfterChunkChange);

    // Returning to the original payload must not resume auto-advance from a stale snapshot.
    rerender(<QrFrame kind="proof" text="payload-1" chunks={['a1', 'a2', 'a3']} caption="Receipt 1" />);
    expect(checkbox().checked).toBe(false);

    // Changing text stops auto-advance.
    fireEvent.click(checkbox());
    expect(checkbox().checked).toBe(true);
    rerender(<QrFrame kind="proof" text="payload-2" chunks={['a1', 'a2', 'a3']} caption="Receipt 1" />);
    expect(checkbox().checked).toBe(false);
    const statusAfterTextChange = screen.getByText(/^Part \d+ of 3$/).textContent;
    act(() => { vi.advanceTimersByTime(PART_INTERVAL_MS * 2); });
    expect(screen.getByText(/^Part \d+ of 3$/).textContent).toBe(statusAfterTextChange);

    // Changing kind stops auto-advance.
    fireEvent.click(checkbox());
    expect(checkbox().checked).toBe(true);
    rerender(<QrFrame kind="shareable" text="payload-2" chunks={['a1', 'a2', 'a3']} caption="Receipt 1" />);
    expect(checkbox().checked).toBe(false);
    const statusAfterKindChange = screen.getByText(/^Part \d+ of 3$/).textContent;
    act(() => { vi.advanceTimersByTime(PART_INTERVAL_MS * 2); });
    expect(screen.getByText(/^Part \d+ of 3$/).textContent).toBe(statusAfterKindChange);
  });

  it('moves focus to the remaining enabled stepper when large modal Previous or Next disables at a boundary (3 parts)', async () => {
    stubMotion(false);
    const user = userEvent.setup();
    render(<QrFrame kind="proof" text="all" chunks={['p1', 'p2', 'p3']} caption="Receipt" />);

    await user.click(screen.getByRole('button', { name: 'Show larger' }));
    const dialog = within(screen.getByRole('dialog'));
    const prev = dialog.getByRole<HTMLButtonElement>('button', { name: 'Previous part' });
    const next = dialog.getByRole<HTMLButtonElement>('button', { name: 'Next part' });

    // Part 1 -> Part 2: Next stays enabled and focused.
    next.focus();
    await user.keyboard('{Enter}');
    expect(dialog.getByText('Part 2 of 3')).toBeTruthy();
    expect(next.disabled).toBe(false);
    expect(document.activeElement).toBe(next);

    // Part 2 -> Part 3 (total - 2 -> total - 1): Next disables, focus moves to enabled Previous.
    await user.keyboard('{Enter}');
    expect(dialog.getByText('Part 3 of 3')).toBeTruthy();
    expect(next.disabled).toBe(true);
    expect(prev.disabled).toBe(false);
    expect(document.activeElement).toBe(prev);
    expect(document.activeElement).not.toBe(document.body);

    // Part 3 -> Part 2: Previous stays enabled and focused.
    await user.keyboard('{Enter}');
    expect(dialog.getByText('Part 2 of 3')).toBeTruthy();
    expect(prev.disabled).toBe(false);
    expect(document.activeElement).toBe(prev);

    // Part 2 -> Part 1 (index 1 -> 0): Previous disables, focus moves to enabled Next.
    await user.keyboard('{Enter}');
    expect(dialog.getByText('Part 1 of 3')).toBeTruthy();
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    expect(document.activeElement).toBe(next);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('moves focus to the newly enabled sibling stepper in a 2-part large modal instead of dropping to body', async () => {
    stubMotion(false);
    const user = userEvent.setup();
    render(<QrFrame kind="proof" text="two" chunks={['p1', 'p2']} caption="Receipt" />);

    const opener = screen.getByRole('button', { name: 'Show larger' });
    await user.click(opener);
    const dialog = within(screen.getByRole('dialog'));
    const prev = dialog.getByRole<HTMLButtonElement>('button', { name: 'Previous part' });
    const next = dialog.getByRole<HTMLButtonElement>('button', { name: 'Next part' });

    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);

    // Activate Next at index 0 (total - 2 = 0): Next disables while Previous becomes enabled and receives focus.
    next.focus();
    await user.keyboard('{Enter}');
    expect(dialog.getByText('Part 2 of 2')).toBeTruthy();
    expect(next.disabled).toBe(true);
    expect(prev.disabled).toBe(false);
    expect(document.activeElement).toBe(prev);

    // Activate Previous at index 1: Previous disables while Next becomes enabled and receives focus.
    await user.keyboard('{Enter}');
    expect(dialog.getByText('Part 1 of 2')).toBeTruthy();
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    expect(document.activeElement).toBe(next);

    // Escape still closes dialog and restores focus to Show larger.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('moves focus between Reveal secret QR code and Hide now on click without stealing focus on programmatic hide', () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <>
        <QrFrame kind="secret" text="secret-1" caption="Secret backup" />
        <button type="button">Outside control</button>
      </>,
    );

    const revealButton = screen.getByRole('button', { name: 'Reveal secret QR code' });
    revealButton.focus();
    fireEvent.click(revealButton);

    const hideButton = screen.getByRole('button', { name: 'Hide now' });
    expect(document.activeElement).toBe(hideButton);
    expect(document.activeElement).not.toBe(document.body);

    fireEvent.click(hideButton);
    const restoredReveal = screen.getByRole('button', { name: 'Reveal secret QR code' });
    expect(document.activeElement).toBe(restoredReveal);
    expect(document.activeElement).not.toBe(document.body);

    // Programmatic auto-hide timer must not steal focus from another element.
    fireEvent.click(restoredReveal);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Hide now' }));
    const outside = screen.getByRole('button', { name: 'Outside control' });
    outside.focus();
    expect(document.activeElement).toBe(outside);

    act(() => { vi.advanceTimersByTime(60_500); });
    expect(screen.getByRole('button', { name: 'Reveal secret QR code' })).toBeTruthy();
    expect(document.activeElement).toBe(outside);

    // Programmatic payload change must also not steal focus from another element.
    fireEvent.click(screen.getByRole('button', { name: 'Reveal secret QR code' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Hide now' }));
    outside.focus();
    expect(document.activeElement).toBe(outside);

    rerender(
      <>
        <QrFrame kind="secret" text="secret-2" caption="Secret backup" />
        <button type="button">Outside control</button>
      </>,
    );
    expect(screen.getByRole('button', { name: 'Reveal secret QR code' })).toBeTruthy();
    expect(document.activeElement).toBe(outside);
  });
});
