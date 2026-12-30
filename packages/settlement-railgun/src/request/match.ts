import type { Hex } from '../util.js';

export interface InvoiceFacts {
  readonly digest: Hex;
  readonly signatureValid: boolean;
  readonly signer: string;
  readonly chainId: number;
  readonly token: string;
  readonly amountPolicy: { readonly mode: string; readonly tokenAmount?: string };
  readonly expiresAt: number;
}
