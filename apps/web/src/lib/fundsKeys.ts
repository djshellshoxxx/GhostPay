// GP-1230-S7-FUNDS. Message keys of the checkout affordability refusals (payFunds.ts). Kept apart so transaction
// outcome wording can name them without importing the funds readers (payFunds.ts imports transactionOutcome.ts).
import type { MessageKey } from '../i18n/catalog';

export const FUNDS_ERROR_KEYS = {
  token: 'error.pay.fundsTokenShort',
  native: 'error.pay.fundsNativeShort',
  estimated: 'error.pay.fundsEstimatedShortfall',
  gas: 'error.pay.fundsGasShort',
  gasWithBuffer: 'error.pay.fundsGasAndBufferShort',
} as const satisfies Record<string, MessageKey>;

/** Every refusal key, for callers that restate a refusal after an earlier wallet request. */
export const FUNDS_REFUSAL_KEYS: readonly MessageKey[] = Object.values(FUNDS_ERROR_KEYS);
