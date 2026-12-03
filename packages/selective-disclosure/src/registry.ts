/** Default statement registry. Only these three v1 statements are supported; anything else is `unsupported`. */
import { invoiceFieldsStatement } from './statements/invoiceFields.js';
import { keyPossessionStatement } from './statements/keyPossession.js';
import { stealthReceiptStatement } from './statements/stealthReceipt.js';
import type { StatementModule } from './types.js';
import { createVerifier } from './verify.js';

export const DEFAULT_STATEMENTS: readonly StatementModule[] = Object.freeze([
  stealthReceiptStatement as unknown as StatementModule,
  invoiceFieldsStatement as unknown as StatementModule,
  keyPossessionStatement as unknown as StatementModule,
]);

/** Verifies an envelope against verifier-supplied expectations using the default registry. */
export const verifyStatement = createVerifier(DEFAULT_STATEMENTS);
