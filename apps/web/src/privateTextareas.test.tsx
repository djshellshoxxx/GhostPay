// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PaymentProofQr } from './components/PaymentRequestQr';
import { ReceiptPanel } from './components/ReceiptPanel';
import { ReconciliationLedger } from './components/ReconciliationLedger';
import type { LocalReceipt } from './lib/payExec';
import { vectorMatch } from './lib/paymentKeyExport.testutil';
import { IdbReconciliationVaultStore } from './lib/reconciliationVault';
import { checkpointKeyId, type ScanMatch } from './lib/scanClient';
import { clearSession } from './lib/session';
import { FAKE_ROUTER } from './test/fakeManifest';
import { generateWaivedSession } from './test/keys';
import { renderApp } from './test/render';

afterEach(() => {
  cleanup();
  clearSession();
  vi.restoreAllMocks();
  localStorage.clear();
});

// BSB-03: check the actual control, including read-only text a user may copy manually.
function checkField(field: HTMLElement, readOnly: boolean): void {
  expect(field).toBeInstanceOf(HTMLTextAreaElement);
  expect(field.isConnected).toBe(true);
  expect(field).toHaveProperty('readOnly', readOnly);
  expect(field.getAttribute('spellcheck')).toBe('false');
}

it('opts the invoice memo and generated link out of spellchecking', async () => {
  generateWaivedSession();
  renderApp();
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Create invoice' }));
  const memo = screen.getByLabelText('Memo (optional, shown to the payer)');
  fireEvent.change(memo, { target: { value: 'Sample memo' } });
  fireEvent.change(screen.getByLabelText('Token amount'), { target: { value: '1' } });
  fireEvent.change(screen.getByLabelText('Item 1 description'), { target: { value: 'Sample item' } });
  fireEvent.change(screen.getByLabelText('Item 1 unit price'), { target: { value: '1.00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create invoice link' }));
  const link = await screen.findByLabelText('Link');
  checkField(memo, false);
  checkField(link, true);
});

it('opts the seller’s invoice input and signed receipt out of spellchecking', async () => {
  const seller = generateWaivedSession();
  const match: ScanMatch = {
    ...vectorMatch('a1', { transactionHash: `0x${'c'.repeat(64)}` }, 84532),
    metadata: { kind: 'erc20', token: `0x${'b'.repeat(40)}`, netAmount: 123_456n, viewTag: 1 },
    receipt: 'verified',
  };
  render(<ReceiptPanel match={match} sellerSignerPublicKey={seller.signerPublicKey} profile="full" />);
  const input = screen.getByLabelText('Signed invoice link or fragment');
  fireEvent.change(screen.getByLabelText('Invoice digest (entered manually)'), { target: { value: `0x${'d'.repeat(64)}` } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign receipt' }));
  const json = await screen.findByLabelText('Signed receipt JSON');
  checkField(input, false);
  checkField(json, true);
});

it('opts the selectable payer proof shown with the QR out of spellchecking', () => {
  const receipt: LocalReceipt = {
    kind: 'ghostpay-local-receipt', version: 1, chainId: 84532, txHash: `0x${'ab'.repeat(32)}`, router: FAKE_ROUTER,
    token: 'native', gross: '100', fee: '1', net: '99', invoiceNonce: 'n'.repeat(32), fiat: 'USD 10000',
    quote: { source: 'fixed', timestamp: 1, expiresAt: 2 }, status: 'included', createdAt: '2026-10-25T00:00:00.000Z',
  };
  render(<PaymentProofQr receipt={receipt} />);
  const name = 'Proof of payment text';
  fireEvent.click(screen.getByRole('button', { name: 'Show proof QR' }));
  checkField(screen.getByRole('textbox', { name }), true);
});

it('opts the encrypted reconciliation backup input out of spellchecking', async () => {
  const seller = generateWaivedSession();
  const keyId = checkpointKeyId(seller.spendingPublicKey, seller.viewingPublicKey);
  vi.spyOn(IdbReconciliationVaultStore.prototype, 'read').mockResolvedValue(null);
  render(<ReconciliationLedger chainId={84532} sellerKeyId={keyId} matches={[]} scanMatchesCurrentScope />);
  fireEvent.click(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }));
  checkField(await screen.findByLabelText('Encrypted reconciliation backup'), false);
});
