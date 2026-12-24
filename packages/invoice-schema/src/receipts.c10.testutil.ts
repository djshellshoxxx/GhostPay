import type { ReceiptInvoiceBinding, ReceiptPayload, SignedReceipt } from './receipts.js';

/** Existing public protocol vector; every value is synthetic, including the test key. */
export const C10_KEY = Uint8Array.from([...new Array<number>(31).fill(0), 7]);
export const C10_FIELDS = {
  invoiceDigest: `0x${'a'.repeat(64)}`, chainId: 84532, txHash: `0x${'b'.repeat(64)}`,
  stealthAddress: `0x${'c'.repeat(40)}`, asset: 'native', amountMinorUnits: '1000', issuedAt: 1_800_000_000,
};
export const C10_PAYLOAD: ReceiptPayload = {
  ...C10_FIELDS, version: 1,
  signerPublicKey: '025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc',
};
export const C10_RECEIPT: SignedReceipt = {
  ...C10_PAYLOAD,
  signature: '33c27dbe8230bd04cd9f7e8600beda1988d90cc5d0835311eaeb7a5861f5e9285ad3990d797a9942c58be0505a94cd43ea650f4629569cb098fc61c038085a3b',
};
export const C10_BINDING: ReceiptInvoiceBinding = {
  invoiceDigest: C10_FIELDS.invoiceDigest, chainId: C10_FIELDS.chainId, asset: C10_FIELDS.asset,
  amountMinorUnits: C10_FIELDS.amountMinorUnits, invoiceSignerPublicKey: C10_PAYLOAD.signerPublicKey,
  invoiceSignatureValid: true, txHash: C10_FIELDS.txHash, stealthAddress: C10_FIELDS.stealthAddress,
};
