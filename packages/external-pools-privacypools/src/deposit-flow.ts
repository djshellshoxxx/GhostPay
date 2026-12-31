/** Deposits: gated by the backup (D5), previewed exactly (D10), journalled before the first send (D8). */
import {
  AdapterRegistry, fail, planRoute,
  type AssetId, type EntryQuote, type ExitRouteInfo, type PoolNote, type PreparedTx, type RouteRequest,
} from '@ghostpay/external-pools';
import type { SecretBox } from '@ghostpay/secret-box';
import { getAddress, type Address } from 'viem';
import { isBackupVerified } from './backup.js';
import type { Context } from './context.js';
import { beginAttempt, depositId, depositIds, mayHaveBeenSent, readAttempts, settleAttempts, type Attempt, type DepositIntent } from './journal.js';
import { exclusive, withVault } from './locks.js';
import { decodeNoteData } from './note-data.js';
import { storeNote } from './note-store.js';
import { loadRootSeed } from './seed.js';
import { sendJournalled, type TxSender } from './tx.js';

/** Indexes probed past the highest one the vault knows: room for deposits made since it was last backed up. */
const PROBES = 64;

export interface DepositRequest {
  readonly chainId: number;
  readonly asset: AssetId;
  readonly amount: bigint;
  /** S1: the one-time address that pays, and the only one that can ragequit. No key is needed to prepare. */
  readonly depositor: Address;
}

export interface DepositPlan extends DepositRequest {
  /** Exactly what will be handed to the sender, in order. */
  readonly txs: readonly PreparedTx[];
  readonly quote: EntryQuote;
  readonly info: ExitRouteInfo;
  /** What the route does not hide (D12): to be shown before the user acknowledges. */
  readonly warnings: readonly string[];
}

export interface PendingDeposit extends DepositIntent {
  readonly id: string;
  readonly attempt: Attempt;
}

export async function pendingDeposits(ctx: Context): Promise<readonly PendingDeposit[]> {
  const out: PendingDeposit[] = [];
  for (const id of await depositIds(ctx.vault)) {
    const { attempts, deposit } = await readAttempts(ctx.vault, id);
    const attempt = attempts.find((a) => a.status === 'open' && a.kind === 'deposit');
    if (attempt !== undefined && deposit !== undefined) out.push({ ...deposit, id, attempt });
  }
  return out;
}

async function requireReady(ctx: Context, r: DepositRequest): Promise<SecretBox> {
  if (!(await isBackupVerified(ctx.vault))) return fail('ACK_REQUIRED', 'export and verify an encrypted backup before depositing');
  const clash = (await pendingDeposits(ctx)).some((p) => p.chainId === r.chainId && p.asset.toLowerCase() === r.asset.toLowerCase());
  if (clash) return fail('NOTE_STATE', 'an earlier deposit of this asset is unresolved; reconcile or abandon it first');
  return (await loadRootSeed(ctx.vault)) ?? fail('ACK_REQUIRED', 'export and verify an encrypted backup before depositing');
}

const requestOf = (r: DepositRequest, rootSeed: SecretBox): RouteRequest => ({
  chainId: r.chainId, asset: r.asset, amount: r.amount, rootSeed, destination: 'derive-fresh',
  stealth: { address: r.depositor, signer: { address: r.depositor } },
});

/** The first index after every note of this asset that the vault holds. */
async function nextIndex(ctx: Context, r: DepositRequest): Promise<number> {
  const used = (await ctx.vault.listNotes())
    .filter((n) => n.routeId === 'privacy-pools' && n.chainId === r.chainId && n.asset.toLowerCase() === r.asset.toLowerCase())
    .map((n) => decodeNoteData(n.adapterData).index);
  return used.reduce((max, i) => Math.max(max, i + 1), 0);
}

/**
 * Deposit indexes of this pool whose precommitment another address may already have published, in a deposit that was
 * broadcast and then abandoned or reverted. Signing the same value from this address would link the two.
 */
async function publishedByOthers(ctx: Context, r: DepositRequest): Promise<Set<number>> {
  const out = new Set<number>();
  for (const id of await depositIds(ctx.vault)) {
    const { attempts, deposit } = await readAttempts(ctx.vault, id);
    if (deposit === undefined || deposit.chainId !== r.chainId || deposit.asset.toLowerCase() !== r.asset.toLowerCase()) continue;
    if (deposit.depositor.toLowerCase() === r.depositor.toLowerCase()) continue;
    if (attempts.some((a) => a.kind === 'deposit' && mayHaveBeenSent(a))) out.add(deposit.index);
  }
  return out;
}

/** Plans kept by the session, so that what is sent cannot be changed by whoever displayed it. */
export type Plans = WeakMap<DepositPlan, { request: DepositRequest; quote: EntryQuote }>;

export async function prepareDeposit(ctx: Context, plans: Plans, input: DepositRequest): Promise<DepositPlan> {
  const request: DepositRequest = { chainId: input.chainId, asset: input.asset, amount: input.amount, depositor: getAddress(input.depositor) };
  const seed = await requireReady(ctx, request);
  try {
    const registry = new AdapterRegistry(ctx.deps.manifest);
    const startIndex = await nextIndex(ctx, request);
    registry.register(ctx.adapter({ startIndex, skipIndexes: await publishedByOthers(ctx, request), maxProbes: PROBES }));
    const plan = await planRoute(registry, requestOf(request, seed), 'privacy-pools', { vault: ctx.vault });
    if (plan.quote === undefined || plan.info === null) return fail('INVALID_INPUT', 'no deposit could be planned');
    const txs = Object.freeze(plan.steps.flatMap((s) => (s.tx === undefined ? [] : [Object.freeze({ ...s.tx })])));
    const shown: DepositPlan = Object.freeze({ ...request, txs, quote: plan.quote, info: plan.info, warnings: plan.warnings });
    plans.set(shown, { request, quote: structuredClone(plan.quote) });
    return shown;
  } finally {
    seed.dispose();
  }
}

export interface DepositOptions {
  /** Non-secret reference from which the wallet can derive S1 again (for ragequit). */
  readonly signerRef: string;
  /** The user has read the plan and its warnings. */
  readonly acknowledged: boolean;
}

export async function sendDeposit(ctx: Context, plans: Plans, plan: DepositPlan, send: TxSender, opts: DepositOptions): Promise<PoolNote> {
  if (opts.acknowledged !== true) return fail('ACK_REQUIRED', 'acknowledge what the pool does not hide before depositing');
  const kept = plans.get(plan);
  if (kept === undefined) return fail('INVALID_INPUT', 'unknown or used plan; prepare the deposit again');
  const { request, quote } = kept;
  return exclusive(ctx.vault, `deposit:${String(request.chainId)}:${request.asset.toLowerCase()}`, async () => {
    const seed = await requireReady(ctx, request);
    try {
      ctx.vault.assertDepositAllowed(`privacy-pools:${String(request.chainId)}`);
      // The plan may be older than a broadcast from another address.
      if ((await publishedByOthers(ctx, request)).has(Number(quote.adapterData['index']))) {
        return fail('INVALID_INPUT', 'another address has since broadcast the value of this plan; prepare the deposit again');
      }
      const adapter = ctx.adapter();
      const req = requestOf(request, seed);
      // Built again so that the deployment is checked at the moment of sending; the bytes are those of the plan.
      const txs = await adapter.prepareEntry(req, quote);
      plans.delete(plan);
      const { adapterData } = quote;
      const precommitment = BigInt(adapterData['precommitment']!);
      const id = depositId(request.chainId, precommitment);
      await withVault(ctx.vault, () => ctx.vault.registerSigner(request.depositor, opts.signerRef));
      await beginAttempt(ctx.vault, id, 'deposit', ctx.now(), {
        chainId: request.chainId, asset: request.asset, depositor: request.depositor, amount: request.amount, precommitment,
        scope: BigInt(adapterData['scope']!), index: Number(adapterData['index']),
      });
      let receipt;
      for (const tx of txs) receipt = await sendJournalled(ctx.vault, id, 'deposit', send, tx);
      if (receipt === undefined) return fail('INVALID_INPUT', 'nothing to send');
      const recorded = await adapter.recordEntry(req, quote, receipt);
      // D8: confirmed needs the commitment in the pool's tree, not only enough blocks.
      const pending: PoolNote = { ...recorded, state: 'pending' };
      const state = recorded.state === 'confirmed' ? await adapter.noteState(pending).catch(() => 'pending' as const) : 'pending';
      const stored = await storeNote(ctx.vault, { ...recorded, state });
      await settleAttempts(ctx.vault, id, 'done', 'deposit');
      return (await ctx.vault.getNote(stored.noteId)) ?? fail('NOTE_NOT_FOUND', 'the note was not stored');
    } finally {
      seed.dispose();
    }
  });
}
