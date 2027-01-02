/** How the facade asks the caller's wallet to send, and what it records around that. */
import { fail, type PreparedTx, type TxReceiptLike, type Vault } from '@ghostpay/external-pools';
import type { Hex } from 'viem';
import { recordTxHash, settleAttempts, type AttemptKind } from './journal.js';

/**
 * Signs and sends one prepared transaction, unchanged, and resolves with its receipt. Call `onBroadcast` as soon as the
 * hash is known: it is what finds the transaction again if the page dies before the receipt. A sender that calls it
 * before broadcasting must not broadcast when it rejects, as it does once the vault is locked. Throw
 * {@link TxNotSentError} only when nothing was broadcast; any other rejection is treated as an unknown outcome.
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
 * transaction certainly did nothing (or when a token approval fails or returns a malformed receipt while the vault is
 * unlocked); otherwise non-approve transactions stay open until chain evidence settles them.
 */
export async function sendJournalled(vault: Vault, id: string, kind: AttemptKind, send: TxSender, tx: PreparedTx): Promise<TxReceiptLike> {
  // An approval's hash cannot lead back to the deposit, and it publishes nothing of the note, so it is not kept.
  const record = (hash: Hex): Promise<void> => (tx.kind === 'approve' ? Promise.resolve() : recordTxHash(vault, id, hash));
  // Journalled or not, nothing is signed or broadcast for a locked vault.
  const assertUnlocked = (): void => {
    if (!vault.unlocked) fail('VAULT_LOCKED', 'vault is locked');
  };
  assertUnlocked();
  let receipt: TxReceiptLike;
  try {
    receipt = await send(tx, async (hash) => {
      await record(hash);
      assertUnlocked();
    });
  } catch (e) {
    // An approval failure or unknown outcome has sent no deposit tx and published nothing of the note; the web sender's
    // pending-nonce check guards duplicate sends. Only settle while unlocked so we never mask the caught error.
    // Non-approve transactions (deposit, exit, ragequit) settle 'failed' only on TxNotSentError or revert; unknown outcomes stay open.
    if (e instanceof TxNotSentError || (tx.kind === 'approve' && vault.unlocked)) {
      await settleAttempts(vault, id, 'failed', kind);
    }
    throw e;
  }
  if (receipt === null || typeof receipt !== 'object' || (receipt.status !== 'success' && receipt.status !== 'reverted')) {
    if (tx.kind === 'approve' && vault.unlocked) await settleAttempts(vault, id, 'failed', kind);
    return fail('RECEIPT_INVALID', 'malformed transaction receipt');
  }
  if (receipt.status === 'reverted') {
    // A reverted transaction is on chain for anyone to read, whether or not the sender reported its hash.
    await record(receipt.transactionHash);
    await settleAttempts(vault, id, 'failed', kind);
    return fail('RECEIPT_INVALID', 'the transaction reverted');
  }
  return receipt;
}
