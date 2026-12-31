// @vitest-environment jsdom
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession, generateSession } from '../lib/session';
import type { ScanMatch } from '../lib/scanClient';
import * as receiptsLib from '../lib/receipts';
import { receiptDigest, verifyReceipt, type ReceiptPayload } from '../lib/receipts';
import { ReceiptPanel } from './ReceiptPanel';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
beforeEach(clearSession);

function verifiedMatch(txHash?: string): ScanMatch {
  return {
    chainId: 84532,
    announcement: { transactionHash: txHash },
    stealthAddress: `0x${'a'.repeat(40)}`,
    metadata: { kind: 'erc20', token: `0x${'b'.repeat(40)}`, netAmount: 123_456n, viewTag: 1 },
    viaRouter: true,
    receipt: 'verified',
  } as unknown as ScanMatch;
}

describe('ReceiptPanel', () => {
  it('explains the missing transaction hash and keeps signing disabled', () => {
    const seller = generateSession();
    render(<ReceiptPanel match={verifiedMatch()} sellerSignerPublicKey={seller.signerPublicKey} />);
    expect(screen.getByText(/RPC did not provide a transaction hash/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign receipt' }).disabled).toBe(true);
  });

  it('blocks signing when seller keys no longer match the scan', () => {
    generateSession();
    const other = generateSession();
    render(<ReceiptPanel match={verifiedMatch(`0x${'c'.repeat(64)}`)} sellerSignerPublicKey={`0x${'1'.repeat(66)}`} />);
    expect(screen.getByText(/Seller keys changed after this scan/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign receipt' }).disabled).toBe(true);
    expect(other.signerPublicKey).not.toBe(`0x${'1'.repeat(66)}`);
  });

  it('signs a canonical receipt using the verified match fields and the manually supplied digest', async () => {
    const seller = generateSession();
    const user = userEvent.setup();
    render(<ReceiptPanel match={verifiedMatch(`0x${'c'.repeat(64)}`)} sellerSignerPublicKey={seller.signerPublicKey} />);
    expect(screen.getByText(/base units of 0xbb/)).toBeTruthy();
    const digest = `0x${'d'.repeat(64)}`;
    await user.type(screen.getByLabelText('Invoice digest (entered manually)'), digest);
    await user.click(screen.getByRole('button', { name: 'Sign receipt' }));
    await waitFor(() => { expect(screen.getByLabelText('Signed receipt JSON')).toBeTruthy(); });
    const json = screen.getByLabelText<HTMLTextAreaElement>('Signed receipt JSON').value;
    const receipt = JSON.parse(json) as Record<string, unknown>;
    expect(verifyReceipt(receipt)).toBe(true);
    expect(receipt).toMatchObject({
      version: 1,
      invoiceDigest: digest,
      chainId: 84532,
      txHash: `0x${'c'.repeat(64)}`,
      stealthAddress: `0x${'a'.repeat(40)}`,
      asset: `0x${'b'.repeat(40)}`,
      amountMinorUnits: '123456',
      signerPublicKey: seller.signerPublicKey,
    });
    expect(screen.getAllByText(/not matched/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('img', { name: 'Signed seller receipt JSON' })).toBeNull();
    const toggle = screen.getByRole('button', { name: 'Show receipt QR', expanded: false });
    const qrRegion = document.getElementById(toggle.getAttribute('aria-controls')!);
    expect(qrRegion?.hidden).toBe(true);
    await user.click(toggle);
    expect(screen.getByRole('button', { name: 'Hide receipt QR', expanded: true })).toBe(toggle);
    expect(qrRegion?.contains(screen.getByRole('img', { name: 'Signed seller receipt JSON' }))).toBe(true);
    expect(document.querySelector('[data-qr-kind="proof"]')).toBeTruthy();
    expect(screen.getByText(/This QR contains the transaction, recipient, amount and invoice digest/)).toBeTruthy();
    await user.keyboard('{Enter}');
    expect(toggle).toBe(document.activeElement);
    expect(screen.getByRole('button', { name: 'Show receipt QR', expanded: false })).toBe(toggle);
    expect(qrRegion?.hidden).toBe(true);
    expect(document.querySelector('[data-qr-kind="proof"]')).toBeNull();
  });

  it('warns by the export actions that a shared receipt links the payment to the signing key, outside the printed receipt', async () => {
    const seller = generateSession();
    const user = userEvent.setup();
    render(<ReceiptPanel match={verifiedMatch(`0x${'c'.repeat(64)}`)} sellerSignerPublicKey={seller.signerPublicKey} />);
    // Nothing can be shared before a receipt exists.
    expect(screen.queryByText(/links this payment to your invoice-signing key/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Invoice digest (entered manually)'), { target: { value: `0x${'d'.repeat(64)}` } });
    await user.click(screen.getByRole('button', { name: 'Sign receipt' }));
    const warning = await screen.findByText(/links this payment to your invoice-signing key/);
    expect(warning.textContent).toContain('Your invoices carry the same key');
    // print.css hides .receipt-actions, so the seller's own warning is not printed on the receipt they hand over.
    const actions = warning.closest('.receipt-actions');
    expect(actions?.contains(screen.getByRole('button', { name: 'Download JSON' }))).toBe(true);
  });

  it('refuses to sign a receipt when the device clock is past the latest issue time', async () => {
    const seller = generateSession();
    const user = userEvent.setup();
    render(<ReceiptPanel match={verifiedMatch(`0x${'c'.repeat(64)}`)} sellerSignerPublicKey={seller.signerPublicKey} />);
    fireEvent.change(screen.getByLabelText('Invoice digest (entered manually)'), { target: { value: `0x${'d'.repeat(64)}` } });
    vi.spyOn(Date, 'now').mockReturnValue(8.64e15 + 1000);
    await user.click(screen.getByRole('button', { name: 'Sign receipt' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Receipt issue time is invalid.');
    expect(screen.queryByLabelText('Signed receipt JSON')).toBeNull();
  });

  it('keeps a signed receipt readable when its timestamp exceeds the Date range', async () => {
    const seller = generateSession();
    const user = userEvent.setup();
    render(<ReceiptPanel match={verifiedMatch(`0x${'c'.repeat(64)}`)} sellerSignerPublicKey={seller.signerPublicKey} />);
    fireEvent.change(screen.getByLabelText('Invoice digest (entered manually)'), { target: { value: `0x${'d'.repeat(64)}` } });
    vi.spyOn(Date, 'now').mockReturnValue(8.64e15 + 1000);
    // signReceipt refuses this time, so stand in a signer without that limit: readers still accept such a signature, and
    // the panel's fallback must not throw on it. Stored receipts are covered in ReconciliationLedger.invoices.test.tsx.
    vi.spyOn(receiptsLib, 'signReceipt').mockImplementation((fields, signingKey) => {
      const payload: ReceiptPayload = { ...fields, version: 1, signerPublicKey: bytesToHex(secp256k1.getPublicKey(signingKey, true)) };
      return { ...payload, signature: bytesToHex(secp256k1.sign(receiptDigest(payload), signingKey, { prehash: false, lowS: true })) };
    });
    await user.click(screen.getByRole('button', { name: 'Sign receipt' }));
    const json = (await screen.findByLabelText<HTMLTextAreaElement>('Signed receipt JSON')).value;
    expect(verifyReceipt(JSON.parse(json))).toBe(true);
    expect(screen.getByText('invalid time')).toBeTruthy();
    expect(screen.queryByRole('time')).toBeNull();
  });

  it('rejects an invalid manually supplied invoice digest without producing a receipt', async () => {
    const seller = generateSession();
    const user = userEvent.setup();
    render(<ReceiptPanel match={verifiedMatch(`0x${'c'.repeat(64)}`)} sellerSignerPublicKey={seller.signerPublicKey} />);
    await user.type(screen.getByLabelText('Invoice digest (entered manually)'), 'not-a-digest');
    await user.click(screen.getByRole('button', { name: 'Sign receipt' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Receipt invoice digest is invalid');
    expect(screen.queryByLabelText('Signed receipt JSON')).toBeNull();
  });

  it('prints only the selected signed receipt when several scan matches have receipts', async () => {
    const seller = generateSession();
    const user = userEvent.setup();
    render(<>
      <ReceiptPanel match={verifiedMatch(`0x${'c'.repeat(64)}`)} sellerSignerPublicKey={seller.signerPublicKey} />
      <ReceiptPanel match={verifiedMatch(`0x${'e'.repeat(64)}`)} sellerSignerPublicKey={seller.signerPublicKey} />
    </>);
    const panels = screen.getAllByRole('region', { name: 'Seller-signed receipt' });
    for (const panel of panels) {
      fireEvent.change(within(panel).getByLabelText('Invoice digest (entered manually)'), { target: { value: `0x${'d'.repeat(64)}` } });
      await user.click(within(panel).getByRole('button', { name: 'Sign receipt' }));
      await within(panel).findByLabelText('Signed receipt JSON');
    }
    const receipts = screen.getAllByRole('article');
    const selected: Element[][] = [];
    vi.spyOn(window, 'print').mockImplementation(() => {
      selected.push([...document.querySelectorAll('[data-print-target]')]);
    });
    await user.click(screen.getAllByRole('button', { name: 'Print receipt' })[1]!);
    expect(selected).toEqual([[receipts[1]]]);
    expect(receipts[0]?.hasAttribute('data-print-target')).toBe(false);
    act(() => { window.dispatchEvent(new Event('afterprint')); });
    expect(document.querySelector('[data-print-target]')).toBeNull();
    await user.click(screen.getAllByRole('button', { name: 'Print receipt' })[0]!);
    expect(selected).toEqual([[receipts[1]], [receipts[0]]]);
    act(() => { window.dispatchEvent(new Event('afterprint')); });
    expect(document.querySelector('[data-print-target]')).toBeNull();
    expect(screen.getAllByLabelText('Signed receipt JSON')).toHaveLength(2);
  });

  it('withholds receipt controls for non-verified matches and unavailable metadata', () => {
    const seller = generateSession();
    const txHash = `0x${'c'.repeat(64)}`;
    const unverified = { ...verifiedMatch(txHash), receipt: 'claimed' } as unknown as ScanMatch;
    const { rerender } = render(<ReceiptPanel match={unverified} sellerSignerPublicKey={seller.signerPublicKey} />);
    expect(screen.getByText(/only for verified scan matches/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign receipt' }).disabled).toBe(true);
    const noMetadata = { ...verifiedMatch(txHash), metadata: undefined } as unknown as ScanMatch;
    rerender(<ReceiptPanel match={noMetadata} sellerSignerPublicKey={seller.signerPublicKey} />);
    expect(screen.getByText(/scan metadata is unavailable/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign receipt' }).disabled).toBe(true);
  });
});
