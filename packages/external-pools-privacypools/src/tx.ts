/** How the facade asks the caller's wallet to send, and what it records around that. */
import { fail, type PreparedTx, type TxReceiptLike, type Vault } from '@ghostpay/external-pools';
import type { Hex } from 'viem';
import { recordTxHash, settleAttempts, type AttemptKind } from './journal.js';

/**
 * Signs and sends one prepared transaction, unchanged, and resolves with its receipt. Call `onBroadcast` as soon as the
 * hash is known: it is what finds the transaction again if the page dies before the receipt. Throw {@link TxNotSentError}
 * only when nothing was broadcast; any other rejection is treated as an unknown outcome.
 */
export type TxSender = (tx: PreparedTx, onBroadcast: (txHash: Hex) => Promise<void>) => Promise<TxReceiptLike>;

/** The wallet refused, or failed before broadcasting. */
export class TxNotSentError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'TxNotSentError';
  }
}

/**
 * Sends one transaction of an attempt that is already journalled under `id`. The attempt is closed only when the
 * transaction certainly did nothing; otherwise it stays open until chain evidence settles it.
 */
export async function sendJournalled(vault: Vault, id: string, kind: AttemptKind, send: TxSender, tx: PreparedTx): Promise<TxReceiptLike> {
  let receipt: TxReceiptLike;
  try {
    // An approval's hash cannot lead back to the deposit, so it is not kept.
    receipt = await send(tx, (hash) => (tx.kind === 'approve' ? Promise.resolve() : recordTxHash(vault, id, hash)));
  } catch (e) {
    if (e instanceof TxNotSentError) await settleAttempts(vault, id, 'failed', kind);
    throw e;
  }
  if (receipt.status !== 'success') {
    await settleAttempts(vault, id, 'failed', kind);
    return fail('RECEIPT_INVALID', 'the transaction reverted');
  }
  return receipt;
}
