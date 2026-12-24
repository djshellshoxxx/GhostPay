import { afterEach, expect, it, vi } from 'vitest';
import {
  bindReceiptToInvoice, parseVerifiedReceipt, receiptJson, signReceipt, verifyReceipt,
  type ReceiptInvoiceBinding,
} from './receipts.js';
import { C10_FIELDS, C10_KEY } from './receipts.c10.testutil.js';

afterEach(() => { vi.unstubAllGlobals(); });

it('C10: completes 2,500 signed import/bind/verify/export cycles with 10,000 verification operations', () => {
  const fetch = vi.fn((): never => { throw new Error('Unexpected receipt network request'); });
  vi.stubGlobal('fetch', fetch);
  // Use real signatures and both accepted asset representations, including the uint256 amount boundary.
  const receipts = Array.from({ length: 8 }, (_, index) => signReceipt({
    ...C10_FIELDS,
    invoiceDigest: `0x${(index + 1).toString(16).padStart(64, '0')}`,
    txHash: `0x${(index + 9).toString(16).padStart(64, '0')}`,
    amountMinorUnits: index === 0 ? ((1n << 256n) - 1n).toString() : String(1000 + index),
    asset: index % 2 === 0 ? 'native' : `0x${'d'.repeat(40)}`,
  }, C10_KEY));
  const texts = receipts.map(receiptJson);
  const started = performance.now();
  const before = process.memoryUsage();
  let peakHeap = before.heapUsed;
  let peakRss = before.rss;
  let cycles = 0;
  let verificationOperations = 0;
  for (let index = 0; index < 2500; index++) {
    const fixture = receipts[index % receipts.length]!;
    const text = texts[index % texts.length]!;
    const imported = parseVerifiedReceipt(text); verificationOperations += 1;
    const callerOwned = { ...imported };
    const binding: ReceiptInvoiceBinding = {
      invoiceDigest: fixture.invoiceDigest, chainId: fixture.chainId, asset: fixture.asset,
      amountMinorUnits: fixture.amountMinorUnits, invoiceSignerPublicKey: fixture.signerPublicKey,
      invoiceSignatureValid: true, txHash: fixture.txHash, stealthAddress: fixture.stealthAddress,
    };
    const bound = bindReceiptToInvoice(callerOwned, binding); verificationOperations += 1;
    callerOwned.amountMinorUnits = '42';
    callerOwned.invoiceDigest = `0x${'e'.repeat(64)}`;
    expect(verifyReceipt(bound.receipt)).toBe(true); verificationOperations += 1;
    expect(receiptJson(bound.receipt)).toBe(text); verificationOperations += 1;
    expect(Object.isFrozen(bound.receipt)).toBe(true);
    expect(bound.signerMatch).toBe('invoice-signing-key');
    // A key attestation contains no settlement verdict, balance credit or confirmation flag.
    expect(Object.keys(bound).sort()).toEqual(['receipt', 'signerMatch']);
    cycles += 1;
    if (cycles % 100 === 0) {
      const memory = process.memoryUsage();
      peakHeap = Math.max(peakHeap, memory.heapUsed);
      peakRss = Math.max(peakRss, memory.rss);
    }
  }
  expect(cycles).toBe(2500);
  expect(verificationOperations).toBe(10_000);
  expect(fetch).not.toHaveBeenCalled();
  const after = process.memoryUsage();
  console.info('C10_SIGNED_STRESS', JSON.stringify({
    cycles, verificationOperations, fixtureSignatures: receipts.length, fixtureExports: texts.length,
    elapsedMs: Math.round(performance.now() - started),
    heapStart: before.heapUsed, heapEnd: after.heapUsed, peakHeap,
    rssStart: before.rss, rssEnd: after.rss, peakRss, fetchCalls: fetch.mock.calls.length,
  }));
}, 180_000);
