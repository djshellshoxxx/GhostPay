/**
 * The one object a UI needs: every send is journalled in the vault first, deposits wait for a verified backup, and a note
 * changes state only on chain evidence. Testnet only, experimental, not audited.
 */
import { fail, type ExitOptions, type ExitQuote, type ExitResult, type PoolNote, type PreparedTx } from '@ghostpay/external-pools';
import type { Address } from 'viem';
import { exportBackup, isBackupVerified, verifyBackup } from './backup.js';
import { contextOf, requireNote, type Context, type SessionDeps } from './context.js';
import { pendingDeposits, prepareDeposit, sendDeposit, type DepositOptions, type DepositPlan, type DepositRequest, type PendingDeposit, type Plans } from './deposit-flow.js';
import { exit, prepareRagequit, quoteExit, ragequit, type Prepared } from './exit-flow.js';
import { openAttempts, readAttempts, settleAttempts, type Attempt } from './journal.js';
import { isBusy } from './locks.js';
import { reconcile, type Reconciliation } from './reconcile.js';
import { recover, type RecoverySummary } from './recover-flow.js';
import type { TxSender } from './tx.js';
import type { DepositReview } from './types.js';

export interface SessionNote {
  readonly note: PoolNote;
  /** Attempts whose outcome is not known yet; a note with one is neither spendable nor finished. */
  readonly open: readonly Attempt[];
}

export class PrivacyPoolsSession {
  private readonly ctx: Context;
  private readonly plans: Plans = new WeakMap();
  private readonly prepared: Prepared = new WeakMap();

  public constructor(deps: SessionDeps) {
    this.ctx = contextOf(deps);
  }

  /* ---------- backup (D5) ---------- */

  public backupVerified(): Promise<boolean> {
    return isBackupVerified(this.ctx.vault);
  }

  public exportBackup(passphrase: string): Promise<string> {
    return exportBackup(this.ctx.vault, passphrase);
  }

  public verifyBackup(file: string, passphrase: string): Promise<void> {
    return verifyBackup(this.ctx.vault, file, passphrase);
  }

  /* ---------- reading ---------- */

  public async notes(): Promise<readonly SessionNote[]> {
    const all = (await this.ctx.vault.listNotes()).filter((n) => n.routeId === 'privacy-pools');
    return Promise.all(all.map(async (note) => ({ note, open: await openAttempts(this.ctx.vault, note.noteId) })));
  }

  public pendingDeposits(): Promise<readonly PendingDeposit[]> {
    return pendingDeposits(this.ctx);
  }

  /** The list provider's review of a note's deposit: it decides whether the relayed exit is possible. */
  public async depositReview(noteId: string): Promise<DepositReview | 'not-listed'> {
    return this.ctx.adapter().depositReview(await requireNote(this.ctx, noteId));
  }

  /* ---------- deposit ---------- */

  public prepareDeposit(request: DepositRequest): Promise<DepositPlan> {
    return prepareDeposit(this.ctx, this.plans, request);
  }

  public deposit(plan: DepositPlan, send: TxSender, options: DepositOptions): Promise<PoolNote> {
    return sendDeposit(this.ctx, this.plans, plan, send, options);
  }

  /* ---------- exits ---------- */

  public quoteExit(noteId: string, options: ExitOptions): Promise<ExitQuote> {
    return quoteExit(this.ctx, noteId, options);
  }

  /**
   * Nothing is posted once the vault is locked, also while the proof is being made.
   *
   * @param assertCurrent Throws when whoever asked may no longer send; called right before the request leaves.
   */
  public exit(noteId: string, quote: ExitQuote, assertCurrent?: () => void): Promise<ExitResult> {
    return exit(this.ctx, noteId, quote, assertCurrent);
  }

  /** D9: needs no list provider or relayer. The returned transaction is frozen and is the only one `ragequit` sends. */
  public prepareRagequit(noteId: string): Promise<PreparedTx> {
    return prepareRagequit(this.ctx, this.prepared, noteId);
  }

  public ragequit(noteId: string, tx: PreparedTx, send: TxSender): Promise<PoolNote> {
    return ragequit(this.ctx, this.prepared, noteId, tx, send);
  }

  /* ---------- after an interruption ---------- */

  /** Call on every load. Sends nothing. */
  public reconcile(): Promise<Reconciliation> {
    return reconcile(this.ctx.vault, this.ctx.deps);
  }

  /** Gives up on an unresolved attempt. This does not cancel a transaction that was already broadcast. */
  public async abandon(id: string): Promise<void> {
    if (isBusy(this.ctx.vault, `note:${id}`)) return fail('NOTE_STATE', 'cannot abandon while an operation is in progress');
    const entry = await readAttempts(this.ctx.vault, id);
    if (isBusy(this.ctx.vault, `note:${id}`)) return fail('NOTE_STATE', 'cannot abandon while an operation is in progress');
    if (
      entry.deposit !== undefined &&
      entry.attempts.some((a) => a.status === 'open' && a.kind === 'deposit') &&
      isBusy(this.ctx.vault, `deposit:${String(entry.deposit.chainId)}:${entry.deposit.asset.toLowerCase()}`)
    ) {
      return fail('NOTE_STATE', 'cannot abandon while an operation is in progress');
    }
    return settleAttempts(this.ctx.vault, id, 'abandoned');
  }

  public recover(chainId: number, options: { readonly stealthAddresses?: readonly Address[] } = {}): Promise<RecoverySummary> {
    return recover(this.ctx, chainId, options);
  }
}
