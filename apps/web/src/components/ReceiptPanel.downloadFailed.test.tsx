// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanMatch } from '../lib/scanClient';
import { clearSession, generateSession } from '../lib/session';
import * as common from './Common';
import { ReceiptPanel } from './ReceiptPanel';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
beforeEach(clearSession);

function verifiedMatch(txHash: string): ScanMatch {
  return {
    chainId: 84532,
    announcement: { transactionHash: txHash },
    stealthAddress: `0x${'a'.repeat(40)}`,
    metadata: { kind: 'erc20', token: `0x${'b'.repeat(40)}`, netAmount: 123_456n, viewTag: 1 },
    viaRouter: true,
    receipt: 'verified',
  } as unknown as ScanMatch;
}

describe('ReceiptPanel download failure handling (#770/#789)', () => {
  it('shows a recovery notice when downloadText throws and keeps signed JSON copyable', async () => {
    const seller = generateSession();
    const user = userEvent.setup();
    const download = vi.spyOn(common, 'downloadText').mockImplementationOnce(() => {
      throw new Error('download blocked');
    }).mockImplementation(() => undefined);

    render(<ReceiptPanel match={verifiedMatch(`0x${'c'.repeat(64)}`)} sellerSignerPublicKey={seller.signerPublicKey} />);
    await user.type(screen.getByLabelText('Invoice digest (entered manually)'), `0x${'d'.repeat(64)}`);
    await user.click(screen.getByRole('button', { name: 'Sign receipt' }));
    await waitFor(() => { expect(screen.getByLabelText('Signed receipt JSON')).toBeTruthy(); });

    const beforeJson = screen.getByLabelText<HTMLTextAreaElement>('Signed receipt JSON').value;
    await user.click(screen.getByRole('button', { name: 'Download JSON' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The receipt download could not start. Try again or copy the signed receipt JSON.');
    expect(screen.getByLabelText<HTMLTextAreaElement>('Signed receipt JSON').value).toBe(beforeJson);
    expect(screen.queryByText(/download blocked/)).toBeNull();
    await user.click(screen.getByRole('button', { name: /^Copy receipt JSON\b/ }));
    expect(await navigator.clipboard.readText()).toBe(beforeJson);
    await user.click(screen.getByRole('button', { name: 'Download JSON' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(download.mock.calls).toEqual([
      ['ghostpay-receipt.json', beforeJson, 'application/json'],
      ['ghostpay-receipt.json', beforeJson, 'application/json'],
    ]);
  });
});
