// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalReceipt } from '../lib/payExec';
import { parseEip681, parseSolanaPay, parseTronUri } from '@ghostpay/payment-uri';
import * as Common from './Common';
import { PaymentProofQr, PaymentRequestQr, PlainPaymentRequest, buildPaymentRequestUri, type PaymentRequestSpec } from './PaymentRequestQr';

afterEach(cleanup);

const EVM = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const TOKEN = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const SOL = '3AWhUGYgsATmPoEc1Xe4rBWMhshjFTQfqmEh2otQ9MtC';
const TRON = 'TBz6MzmC14MVKV1iK1vdD3u5HMd6ZhWWta';

const evmNative: PaymentRequestSpec = { family: 'evm', chainId: 84532, recipient: EVM, token: 'native', amountAtomic: 1000n };
const evmToken: PaymentRequestSpec = { family: 'evm', chainId: 84532, recipient: EVM, token: TOKEN, amountAtomic: 5n };
const sol: PaymentRequestSpec = { family: 'solana', recipient: SOL, amount: '1.5', label: 'Shop' };
const tron: PaymentRequestSpec = { family: 'tron', recipient: TRON, amount: '2', network: 'nile' };

describe('buildPaymentRequestUri', () => {
  it('builds EIP-681 native and ERC-20 requests that re-parse', () => {
    expect(parseEip681(buildPaymentRequestUri(evmNative)).chainId).toBe(84532);
    const t = buildPaymentRequestUri(evmToken);
    expect(t).toContain('/transfer?');
    expect(parseEip681(t).chainId).toBe(84532);
    expect(buildPaymentRequestUri({ ...evmNative, amountAtomic: undefined })).toMatch(/^ethereum:0x/);
    expect(buildPaymentRequestUri({ ...evmToken, amountAtomic: undefined })).not.toContain('uint256');
  });
  it('builds Solana Pay and TRON requests that re-parse', () => {
    expect(parseSolanaPay(buildPaymentRequestUri(sol)).label).toBe('Shop');
    expect(parseTronUri(buildPaymentRequestUri(tron)).network).toBe('nile');
  });
  it('throws on a bad recipient', () => {
    expect(() => buildPaymentRequestUri({ ...sol, recipient: 'nope' })).toThrow();
  });
});

describe('PaymentRequestQr', () => {
  it('shows a QR frame, a text alternative and a copy button for each chain family', () => {
    for (const [spec, scheme] of [[evmNative, 'ethereum:'], [sol, 'solana:'], [tron, 'tron:']] as const) {
      const { container, unmount } = render(<PaymentRequestQr spec={spec} testnet={false} title="Test request" />);
      expect(container.querySelector('[data-qr-kind="shareable"]')).not.toBeNull();
      const text = screen.getByTestId('payment-request-text');
      expect(text.textContent?.startsWith(scheme)).toBe(true);
      expect(screen.getByRole('button', { name: 'Copy payment request' })).toBeTruthy();
      expect(screen.getAllByText('Test request').length).toBeGreaterThan(0);
      unmount();
    }
  });
  it('uses the caution frame for testnets', () => {
    const { container } = render(<PaymentRequestQr spec={evmNative} testnet title="T" />);
    expect(container.querySelector('[data-qr-kind="caution"]')).not.toBeNull();
  });
  it('explains instead of rendering when the request is invalid', () => {
    const { container } = render(<PaymentRequestQr spec={{ ...sol, recipient: 'bad' }} testnet={false} title="T" />);
    expect(container.querySelector('.qr-frame')).toBeNull();
    expect(screen.getByRole('alert').textContent).toMatch(/cannot be shown/i);
  });
  it('renders an optional note', () => {
    render(<PaymentRequestQr spec={sol} testnet={false} title="T" note="Plain transfer only." />);
    expect(screen.getByText('Plain transfer only.')).toBeTruthy();
  });
});

const RECEIPT: LocalReceipt = {
  kind: 'ghostpay-local-receipt',
  version: 1,
  chainId: 84532,
  txHash: `0x${'ab'.repeat(32)}`,
  router: EVM,
  token: 'native',
  gross: '100',
  fee: '1',
  net: '99',
  invoiceNonce: 'n'.repeat(32),
  fiat: 'USD 10000',
  quote: { source: 'fixed', timestamp: 1, expiresAt: 2 },
  status: 'included',
  createdAt: '2026-10-25T00:00:00.000Z',
};

describe('PaymentProofQr', () => {
  const label = 'Proof of payment text';
  const textButton = (): HTMLElement => screen.getByRole('button', { name: label });
  const proofText = (): HTMLTextAreaElement | null => screen.queryByRole('textbox', { name: label });

  it('allows manual selection after refused copy and download without automatically exposing the proof', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('copy denied'));
    const download = vi.spyOn(Common, 'downloadText').mockImplementation(() => { throw new Error('download denied'); });
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      const { container } = render(<PaymentProofQr receipt={RECEIPT} />);
      const expected = JSON.stringify(RECEIPT, null, 2);
      const copy = screen.getByRole('button', { name: 'Copy proof JSON' });
      fireEvent.click(copy);
      const failure = 'Copy failed: select the text manually';
      expect(await screen.findByRole('button', { name: failure })).toBe(copy);
      expect(screen.getByText(failure, { selector: '[aria-live="polite"][aria-atomic="true"]' })).toBeTruthy();
      expect(download).not.toHaveBeenCalled();
      expect(proofText()).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Download proof JSON' }));
      expect(screen.getByRole('alert').textContent).toMatch(/did not start the download/);
      expect(proofText()).toBeNull();
      expect(textButton().getAttribute('aria-pressed')).toBe('false');
      fireEvent.click(textButton());
      expect(textButton().getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('.qr-frame')).toBeNull();
      const text = screen.getByRole<HTMLTextAreaElement>('textbox', { name: label });
      expect(text.readOnly).toBe(true);
      expect(text.value).toBe(expected);
      text.select();
      expect([text.selectionStart, text.selectionEnd]).toEqual([0, expected.length]);
      fireEvent.click(textButton());
      expect(proofText()).toBeNull();
      expect(writeText).toHaveBeenCalledExactlyOnceWith(expected);
      expect(download).toHaveBeenCalledExactlyOnceWith('ghostpay-proof-of-payment.json', expected, 'application/json');
    } finally {
      vi.unstubAllGlobals();
      download.mockRestore();
    }
  });

  it('reveals text independently after a failed QR and keeps it available when the QR is retried', () => {
    const receipt = { ...RECEIPT, fiat: 'x'.repeat(4000) };
    render(<PaymentProofQr receipt={receipt} />);
    const show = screen.getByRole('button', { name: 'Show proof QR' });
    fireEvent.click(show);
    expect(screen.getByRole('alert').textContent).toMatch(/too large for one QR/);
    expect(proofText()).toBeNull();
    fireEvent.click(textButton());
    expect(proofText()?.value).toBe(JSON.stringify(receipt, null, 2));
    fireEvent.click(show);
    expect(screen.getByRole('alert').textContent).toMatch(/too large for one QR/);
    expect(proofText()?.value).toBe(JSON.stringify(receipt, null, 2));
    fireEvent.click(screen.getByRole('button', { name: 'Preview proof cleanup' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close previewed proofs' }));
    expect(proofText()).toBeNull();
  });

  it.each([[label, 'Show proof QR'], ['Show proof QR', label]])('keeps the original expiry from %s to %s', (first, next) => {
    vi.useFakeTimers();
    const policy = 'ghostpay.proof-preview-retention.v1';
    try {
      const { container } = render(<PaymentProofQr receipt={RECEIPT} />);
      fireEvent.change(screen.getByLabelText('Close payment proof previews automatically'), { target: { value: '300000' } });
      fireEvent.click(screen.getByRole('button', { name: first }));
      act(() => { vi.advanceTimersByTime(299_000); });
      fireEvent.click(screen.getByRole('button', { name: next }));
      expect(container.querySelector('.qr-frame') !== null).toBe(next === 'Show proof QR');
      expect(proofText()?.value).toBe(JSON.stringify(RECEIPT, null, 2));
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(proofText()).toBeNull();
      expect(container.querySelector('.qr-frame')).toBeNull();
      expect(screen.getByText(/The payment proof preview closed under your retention setting/)).toBeTruthy();
      fireEvent.click(textButton());
      expect(screen.queryByText(/The payment proof preview closed under your retention setting/)).toBeNull();
      expect(proofText()?.value).toBe(JSON.stringify(RECEIPT, null, 2));
    } finally {
      localStorage.removeItem(policy);
      vi.useRealTimers();
    }
  });

  it('keeps a blocked download private and retryable, and clears the warning on a changed proof', () => {
    const blocked = (): never => { throw new Error(`blocked ${RECEIPT.txHash}`); };
    const download = vi.spyOn(Common, 'downloadText').mockImplementation(blocked);
    try {
      const view = render(<PaymentProofQr receipt={RECEIPT} />);
      const button = screen.getByRole('button', { name: 'Download proof JSON' });
      fireEvent.click(button);
      expect(screen.getByRole('alert').textContent).toContain('The browser did not start the download. Try again');
      expect(document.body.textContent).not.toContain(RECEIPT.txHash);
      expect(screen.getByRole('button', { name: 'Copy proof JSON' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Show proof QR' })).toBeTruthy();
      download.mockImplementationOnce(() => undefined);
      fireEvent.click(button);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(download).toHaveBeenLastCalledWith('ghostpay-proof-of-payment.json', JSON.stringify(RECEIPT, null, 2), 'application/json');
      fireEvent.click(button);
      expect(screen.getByRole('alert')).toBeTruthy();
      view.rerender(<PaymentProofQr receipt={{ ...RECEIPT, status: 'unconfirmed' }} />);
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      download.mockRestore();
    }
  });
  it('says it is not independent proof, hides the QR until asked, then shows it with text and copy', () => {
    const { container } = render(<PaymentProofQr receipt={RECEIPT} />);
    expect(screen.getByTestId('proof-disclaimer').textContent).toMatch(/not independent proof of payment/i);
    expect(container.querySelector('.qr-frame')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show proof QR' }));
    expect(container.querySelector('[data-qr-kind="proof"]')).not.toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>('Proof of payment text').value).toContain(RECEIPT.txHash);
    expect(screen.getByRole('button', { name: 'Copy proof JSON' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hide proof QR' }));
    expect(container.querySelector('.qr-frame')).toBeNull();
  });
  it('downloads the proof JSON', () => {
    const create = vi.fn(() => 'blob:x');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() }));
    render(<PaymentProofQr receipt={RECEIPT} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download proof JSON' }));
    expect(create).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });
  it('uses the caution frame when the transaction is not confirmed as included', () => {
    const { container } = render(<PaymentProofQr receipt={{ ...RECEIPT, status: 'unconfirmed' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show proof QR' }));
    expect(container.querySelector('[data-qr-kind="caution"]')).not.toBeNull();
  });
  it('keeps the JSON available when the proof is too large for one QR', () => {
    render(<PaymentProofQr receipt={{ ...RECEIPT, fiat: 'x'.repeat(4000) }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show proof QR' }));
    expect(screen.getByRole('alert').textContent).toMatch(/too large for one QR/i);
    expect(screen.getByRole('button', { name: 'Download proof JSON' })).toBeTruthy();
  });
});

describe('PlainPaymentRequest', () => {
  const type = (label: RegExp, value: string): void => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
  it('shows nothing until an address is entered, then a request, with and without an amount', () => {
    const { container } = render(<PlainPaymentRequest family="solana" testnet networkLabel="Solana devnet" />);
    expect(container.querySelector('.qr-frame')).toBeNull();
    type(/Receive address/, SOL);
    expect(screen.getByTestId('payment-request-text').textContent).toBe(`solana:${SOL}`);
    type(/Amount/, '2.5');
    expect(screen.getByTestId('payment-request-text').textContent).toContain('amount=2.5');
  });
  it('builds a TRON request for a named network', () => {
    render(<PlainPaymentRequest family="tron" tronNetwork="shasta" testnet networkLabel="TRON Shasta" />);
    type(/Receive address/, TRON);
    expect(screen.getByTestId('payment-request-text').textContent).toContain('network=shasta');
  });
  it('reports a bad address and declines local TRON chains', () => {
    render(<PlainPaymentRequest family="solana" testnet networkLabel="Solana devnet" />);
    type(/Receive address/, 'nope');
    expect(screen.getByRole('alert')).toBeTruthy();
    cleanup();
    render(<PlainPaymentRequest family="tron" testnet networkLabel="Local" />);
    expect(screen.getByText(/no payment-request link format/)).toBeTruthy();
  });
});
