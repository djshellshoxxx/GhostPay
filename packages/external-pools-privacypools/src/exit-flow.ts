/** Relayed exit and ragequit: one unresolved attempt at a time, and state only from chain evidence (D8, D9). */
import { fail, type ExitOptions, type ExitQuote, type ExitResult, type PoolNote, type PreparedTx } from '@ghostpay/external-pools';
import { decodeEventLog, type Hex } from 'viem';
import { poolAbi } from './abi.js';
import { requireNoOpen, requireNote, type Context } from './context.js';
import { RelayOutcomeUnknownError } from './errors.js';
import { beginAttempt, markSending, recordTxHash, settleAttempts } from './journal.js';
import { exclusive } from './locks.js';
import { decodeNoteData } from './note-data.js';
import { advanceNote, isFinished } from './note-store.js';
import { sendJournalled, type TxSender } from './tx.js';

/** Ragequit transactions this session prepared, and for which note. */
export type Prepared = WeakMap<PreparedTx, string>;

export async function quoteExit(ctx: Context, noteId: string, options: ExitOptions): Promise<ExitQuote> {
  return ctx.adapter().quoteExit(await requireNote(ctx, noteId), options);
}

// Check the original vault even if the view has since unlocked a different one.
function requireUnlocked(ctx: Context): void {
  if (!ctx.vault.unlocked) fail('VAULT_LOCKED', 'vault is locked');
}

export function exit(ctx: Context, noteId: string, quote: ExitQuote, assertCurrent?: () => void): Promise<ExitResult> {
  return exclusive(ctx.vault, `note:${noteId}`, async () => {
    const note = await requireNote(ctx, noteId);
    if (note.state !== 'confirmed') return fail('NOTE_STATE', 'note is not confirmed');
    await requireNoOpen(ctx, noteId, ['exit', 'ragequit']);
    const adapter = ctx.adapter({
      beforeProof: () => { requireUnlocked(ctx); },
      beforeRelay: async () => {
        // Stored first: an attempt still marked unsent is then known never to have left.
        await markSending(ctx.vault, noteId);
        return () => {
          requireUnlocked(ctx);
          assertCurrent?.();
        };
      },
    });
    await beginAttempt(ctx.vault, noteId, 'exit', ctx.now(), undefined, true);
    let result: ExitResult;
    try {
      result = await adapter.executeExit(note, quote, ctx.deps.transport);
    } catch (e) {
      // Only an unknown outcome means something may have been sent.
      if (e instanceof RelayOutcomeUnknownError) await recordTxHash(ctx.vault, noteId, e.txHash).catch(() => undefined);
      else await settleAttempts(ctx.vault, noteId, 'failed', 'exit');
      throw e;
    }
    await recordTxHash(ctx.vault, noteId, result.txHash ?? undefined);
    const state = result.newState === 'exited' ? await adapter.noteState(note).catch(() => undefined) : undefined;
    if (state === 'exited') {
      await advanceNote(ctx.vault, noteId, state);
      await settleAttempts(ctx.vault, noteId, 'done', 'exit');
    }
    return result;
  });
}

export async function prepareRagequit(ctx: Context, prepared: Prepared, noteId: string): Promise<PreparedTx> {
  const note = await requireNote(ctx, noteId);
  if (isFinished(note.state)) return fail('NOTE_STATE', 'note is already finished');
  const [tx] = await ctx.adapter({ beforeProof: () => { requireUnlocked(ctx); } }).prepareEmergencyExit(note);
  if (tx === undefined) return fail('INVALID_INPUT', 'nothing to send');
  const shown = Object.freeze({ ...tx });
  prepared.set(shown, noteId);
  return shown;
}

/** Whether the receipt carries the pool's own `Ragequit` event for this note. */
function quit(note: PoolNote, logs: readonly { address: string; topics: readonly Hex[]; data: Hex }[]): boolean {
  const { pool, label } = decodeNoteData(note.adapterData);
  return logs.some((log) => {
    if (log.address.toLowerCase() !== pool.toLowerCase()) return false;
    try {
      const ev = decodeEventLog({ abi: poolAbi, eventName: 'Ragequit', data: log.data, topics: [...log.topics] as [Hex, Hex] });
      return ev.args._label === label;
    } catch {
      return false;
    }
  });
}

/** Allowed while a relayed exit is unanswered: it is the way out that needs nobody else. */
export function ragequit(ctx: Context, prepared: Prepared, noteId: string, tx: PreparedTx, send: TxSender): Promise<PoolNote> {
  return exclusive(ctx.vault, `note:${noteId}`, async () => {
    if (prepared.get(tx) !== noteId) return fail('INVALID_INPUT', 'prepare the ragequit again');
    const note = await requireNote(ctx, noteId);
    if (isFinished(note.state)) return fail('NOTE_STATE', 'note is already finished');
    await requireNoOpen(ctx, noteId, ['ragequit']);
    await beginAttempt(ctx.vault, noteId, 'ragequit', ctx.now());
    const receipt = await sendJournalled(ctx.vault, noteId, 'ragequit', send, tx);
    if (quit(note, receipt.logs)) {
      await advanceNote(ctx.vault, noteId, 'ragequit');
      await settleAttempts(ctx.vault, noteId, 'done', 'ragequit');
      // The nullifier is spent, so an unanswered exit can no longer happen.
      await settleAttempts(ctx.vault, noteId, 'failed', 'exit');
    }
    return requireNote(ctx, noteId);
  });
}
