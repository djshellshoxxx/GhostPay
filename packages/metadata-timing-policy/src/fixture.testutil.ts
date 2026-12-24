import { signerPublicKeyHex, type NewInvoice } from '@ghostpay/invoice-schema';
import { POLICY_REVISION, type InvoicePolicy } from './index.js';

// Public synthetic test keys only.
export const key = Uint8Array.of(...new Array<number>(31).fill(0), 7);
const signer = signerPublicKeyHex(key);
export const publicKey = (n: number) => signerPublicKeyHex(Uint8Array.of(...new Array<number>(31).fill(0), n));
export const policy: InvoicePolicy = { revision: POLICY_REVISION, chainId: 31337, sessionEpoch: 1, signer, mode: 'minimal' };
export const sample: NewInvoice = {
  chainId: 31337, signer, metaAddress: 'st:eth:0x' + publicKey(3) + publicKey(4),
  fiat: { currency: 'USD', minorUnits: '4200' }, token: '0x' + 'a'.repeat(40),
  amountPolicy: { mode: 'fixed_token', tokenAmount: '42000000' },
  quote: { source: 'local', timestamp: 100, expiresAt: 200, maxSlippageBps: 50 },
  expiresAt: 300, lineItems: [{ description: 'PRIVATE line description', quantity: '1', unitMinorUnits: '4200' }],
  memo: 'PRIVATE seller memo', tax: { rateBps: 0, minorUnits: '0' }, feePolicy: 'seller_pays',
};
