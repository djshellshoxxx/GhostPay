import { describe, expect, it, vi } from 'vitest';
import { createInvoice, invoiceDigest, signInvoice, signReceipt } from '@ghostpay/invoice-schema';
import { receiptCommands } from './commands/receipt.js';
import { invoke, result } from './exchange.testutil.js';
import { KEY_BYTES, SIGNER, SPEC, makeIo, toHex } from './fixtures.testutil.js';
import { run } from './run.js';

// Independent forward arithmetic for the fixed 25/10_000 router fee. Neither
// fixture construction nor the expected receipt amount uses the inverse under test.
const MAX_GROSS = ((1n << 256n) - 1n) / 25n;
const netOf = (gross: bigint): bigint => gross - gross / 400n;
const MAX_NET = netOf(MAX_GROSS);
const ASSETS = ['native', '0x036cbd53842c5426634e7929541ec2318f3dcf7e'] as const;
const POLICIES = ['payer_pays', 'seller_pays'] as const;
type FeePolicy = (typeof POLICIES)[number];
const THRESHOLDS = [1n, 398n, 399n, 400n, 401n, 797n, 798n, 799n, 800n];

function fixture(token: (typeof ASSETS)[number], feePolicy: FeePolicy, wanted: bigint, receiptAmount?: bigint) {
  const io = {
    ...makeIo(),
    rpcTransport: { send: vi.fn(() => Promise.reject(new Error('Receipt verification must remain offline'))) },
  };
  const expected = feePolicy === 'payer_pays' ? wanted : netOf(wanted);
  const invoice = createInvoice({
    ...SPEC, chainId: 84532, token, feePolicy, signer: SIGNER,
    amountPolicy: { mode: 'fixed_token', tokenAmount: wanted.toString() },
  }, io.random);
  const receipt = signReceipt({
    invoiceDigest: `0x${toHex(invoiceDigest(invoice))}`, chainId: 84532,
    txHash: `0x${'b'.repeat(64)}`, stealthAddress: `0x${'c'.repeat(40)}`,
    asset: token, amountMinorUnits: (receiptAmount ?? expected).toString(), issuedAt: io.now,
  }, KEY_BYTES);
  io.files.set('receipt.json', JSON.stringify(receipt));
  io.files.set('invoice.json', JSON.stringify(signInvoice(invoice, KEY_BYTES)));
  return { io, expected, receipt };
}

const VERIFY = ['--in', 'receipt.json', '--invoice', 'invoice.json', '--pin', SIGNER];

describe.each(ASSETS)('receipt command fee boundaries: %s', (token) => {
  describe.each(POLICIES)('%s', (feePolicy) => {
    const limit = feePolicy === 'payer_pays' ? MAX_NET : MAX_GROSS;

    it.each([...THRESHOLDS, limit - 1n, limit])('binds exact seller net for amount %s without upgrading payment evidence', async (wanted) => {
      const { io, expected, receipt } = fixture(token, feePolicy, wanted);
      const originalFiles = [...io.files.entries()];
      expect(await invoke(receiptCommands, 'receipt verify', VERIFY, io)).toBe(0);
      expect(result(io)).toMatchObject({
        ok: true, signatureValid: true, invoiceBound: true, signerPinned: true,
        paymentVerified: false, recipientOwnershipVerified: false,
        receipt: { ...receipt, amountMinorUnits: expected.toString() },
      });
      expect(io.rpcTransport.send).not.toHaveBeenCalled();
      expect([...io.files.entries()]).toEqual(originalFiles);
    });

    it.each([-1n, 1n])('refuses a signed receipt off by %s base unit at the upper boundary', async (delta) => {
      const { io } = fixture(token, feePolicy, limit, MAX_NET + delta);
      const originalFiles = [...io.files.entries()];
      await expect(invoke(receiptCommands, 'receipt verify', VERIFY, io))
        .rejects.toMatchObject({ code: 'RECEIPT_AMOUNT_MISMATCH' });
      expect(io.out).toEqual([]);
      expect(io.rpcTransport.send).not.toHaveBeenCalled();
      expect([...io.files.entries()]).toEqual(originalFiles);
    });

    it('refuses the next unrepresentable amount with no successful output or network access', async () => {
      const { io } = fixture(token, feePolicy, limit + 1n);
      const originalFiles = [...io.files.entries()];
      await expect(invoke(receiptCommands, 'receipt verify', VERIFY, io))
        .rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(io.out).toEqual([]);
      expect(io.rpcTransport.send).not.toHaveBeenCalled();
      expect([...io.files.entries()]).toEqual(originalFiles);
    });

    it('maps unrepresentable fixed-token boundary rejections to INVALID_INPUT (not INTERNAL) via run()', async () => {
      const { io } = fixture(token, feePolicy, limit + 1n);
      expect(await run(['receipt', 'verify', ...VERIFY, '--json'], io)).toBe(1);
      expect(io.out).toEqual([]);
      expect(JSON.parse(io.err.join(''))).toMatchObject({
        ok: false,
        error: { code: 'INVALID_INPUT' },
      });
      expect(io.rpcTransport.send).not.toHaveBeenCalled();
    });
  });
});
