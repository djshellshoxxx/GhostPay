/**
 * D8: after any interruption, what happened is read from the chain. Nothing here sends, resends or signs anything, and a
 * deposit that cannot be seen stays open: it may still be mined.
 */
import { ExternalPoolError, computeNoteId, fail, findEntry, type NoteState, type PoolNote, type Vault } from '@ghostpay/external-pools';
import type { SecretBox } from '@ghostpay/secret-box';
import { decodeEventLog, type Hex } from 'viem';
import { entrypointAbi, poolAbi } from './abi.js';
import { PrivacyPoolsAdapter, type PrivacyPoolsDeps } from './adapter.js';
import { readContract } from './chain.js';
import { withEntropy } from './derive.js';
import { printable } from './errors.js';
import { depositIds, readAttempts, settleAttempts, settleUnsent, type AttemptKind, type DepositIntent } from './journal.js';
import { isBusy } from './locks.js';
import { buildNote, commitmentOf } from './note-build.js';
import { decodeNoteData } from './note-data.js';
import { advanceNote, isFinished, storeNote } from './note-store.js';
import { DEPOSITED_TOPIC } from './recovery.js';
import { loadRootSeed } from './seed.js';
import { openPoolView } from './state-recovery.js';

export interface Reconciliation {
  /** Notes stored or moved forward by this run. */
  readonly updated: readonly { readonly noteId: string; readonly state: NoteState }[];
  /** Attempts the chain does not answer yet. Nothing is resent; the user may wait or abandon them. */
  readonly unresolved: readonly { readonly id: string; readonly kind: AttemptKind; readonly txHash?: Hex }[];
  /** Notes or attempts that could not be checked. */
  readonly errors: readonly { readonly id: string; readonly message: string }[];
}

interface Run {
  readonly vault: Vault;
  readonly deps: PrivacyPoolsDeps;
  readonly adapter: PrivacyPoolsAdapter;
  readonly updated: { noteId: string; state: NoteState }[];
  readonly unresolved: { id: string; kind: AttemptKind; txHash?: Hex }[];
  readonly errors: { id: string; message: string }[];
}

type Secrets = { nullifier: bigint; secret: bigint; precommitment: bigint };

const notOurs = (): never => fail('DEPOSITOR_MISMATCH', 'another address deposited with this precommitment');

/** The note, read from the logs of the journalled transaction; `undefined` if they are gone or are not the deposit's. */
async function fromReceipt(run: Run, seed: SecretBox, intent: DepositIntent, dep: Secrets, txHash: Hex): Promise<PoolNote | undefined> {
  const { deps } = run;
  const entry = findEntry(deps.manifest, 'privacy-pools', intent.chainId);
  const entrypoint = entry?.contracts['entrypoint'];
  const pool = entry?.contracts[intent.asset === 'native' ? 'pool:native' : `pool:${intent.asset.toLowerCase()}`];
  if (entrypoint === undefined || pool === undefined) return fail('MANIFEST_MISMATCH', 'manifest has no pool for this asset');
  // A pruned receipt is not an answer either way; contract state is read instead.
  const logs = await deps.chain.getTransactionLogs(intent.chainId, txHash).catch(() => []);
  for (const log of logs) {
    if (log.address.toLowerCase() !== pool.toLowerCase() || log.topics[0]?.toLowerCase() !== DEPOSITED_TOPIC.toLowerCase()) continue;
    let args: { _precommitmentHash: bigint; _depositor: `0x${string}`; _value: bigint; _label: bigint; _commitment: bigint };
    try {
      args = decodeEventLog({ abi: poolAbi, eventName: 'Deposited', data: log.data, topics: [...log.topics] as [Hex, Hex] }).args;
    } catch {
      continue;
    }
    if (args._precommitmentHash !== dep.precommitment) continue;
    if (args._depositor.toLowerCase() !== intent.depositor.toLowerCase()) return notOurs();
    const c = commitmentOf(deps.crypto, args._value, args._label, dep.nullifier, dep.secret);
    if (c.hash !== args._commitment) return fail('RECEIPT_INVALID', 'derived commitment differs from the on-chain commitment');
    const { note } = buildNote(deps.crypto, seed, {
      noteId: computeNoteId('privacy-pools', intent.chainId, txHash, log.logIndex), chainId: intent.chainId, asset: intent.asset, entrypoint, pool,
      scope: intent.scope, index: intent.index, value: args._value, label: args._label, nullifier: dep.nullifier, secret: dep.secret,
      depositor: args._depositor, depositTx: txHash, depositBlock: log.blockNumber ?? 0n,
    });
    const built: PoolNote = { ...note, state: 'pending' };
    // The logs prove the deposit; an unreadable tree only delays confirming it.
    return { ...built, state: await run.adapter.noteState(built).catch(() => 'pending' as const) };
  }
  return undefined;
}

/** Settles one open deposit. @returns false while the chain shows nothing to store. */
async function resolveDeposit(run: Run, id: string, intent: DepositIntent, txHash: Hex | undefined): Promise<boolean> {
  const seed = await loadRootSeed(run.vault);
  if (seed === undefined) return fail('INVALID_INPUT', 'the vault holds no root seed');
  try {
    return await withSeed(run, id, seed, intent, txHash);
  } finally {
    seed.dispose();
  }
}

async function withSeed(run: Run, id: string, seed: SecretBox, intent: DepositIntent, txHash: Hex | undefined): Promise<boolean> {
  const { vault, deps } = run;
  const dep = withEntropy(seed, (e) => deps.crypto.depositSecrets(e, intent.scope, BigInt(intent.index)));
  if (dep.precommitment !== intent.precommitment) return fail('INVALID_INPUT', 'the journalled deposit was not derived from the stored seed');

  // Recorded already (the page died before closing the attempt)?
  const known = (await vault.listNotes()).some((n) => {
    if (n.routeId !== 'privacy-pools' || n.chainId !== intent.chainId) return false;
    return decodeNoteData(n.adapterData).nullifier === dep.nullifier;
  });
  if (!known) {
    const entrypoint = findEntry(deps.manifest, 'privacy-pools', intent.chainId)?.contracts['entrypoint'];
    if (entrypoint === undefined) return fail('MANIFEST_MISMATCH', 'manifest has no Entrypoint');
    if ((await readContract(deps.chain, intent.chainId, entrypoint, entrypointAbi, 'usedPrecommitments', [dep.precommitment])) !== true) return false;

    let note = txHash === undefined ? undefined : await fromReceipt(run, seed, intent, dep, txHash);
    if (note === undefined) {
      const { found } = await (await openPoolView(deps, intent.chainId, intent.asset)).locate(seed, intent.index);
      if (typeof found === 'string') return false;
      if (found.depositor.toLowerCase() !== intent.depositor.toLowerCase()) return notOurs();
      note = found;
    }
    const stored = await storeNote(vault, note);
    if (stored.changed) run.updated.push({ noteId: stored.noteId, state: stored.state });
  }
  await settleAttempts(vault, id, 'done', 'deposit');
  return true;
}

async function resolveNote(run: Run, note: PoolNote): Promise<void> {
  const { vault, adapter } = run;
  // An exit that never left needs no evidence from the chain. One still running on this vault may yet leave.
  if (!isBusy(vault, `note:${note.noteId}`)) await settleUnsent(vault, note.noteId);
  let state = note.state;
  if (!isFinished(state) && state !== 'lost-sync') {
    state = await adapter.noteState(note);
    if (await advanceNote(vault, note.noteId, state)) run.updated.push({ noteId: note.noteId, state });
  }
  const open = (await readAttempts(vault, note.noteId)).attempts.filter((a) => a.status === 'open');
  if (open.length === 0) return;
  if (!isFinished(state)) {
    for (const a of open) run.unresolved.push({ id: note.noteId, kind: a.kind, ...(a.txHash === undefined ? {} : { txHash: a.txHash }) });
    return;
  }
  // A nullifier is spent once: the attempt that matches the outcome happened, the other cannot.
  const won: AttemptKind = state === 'ragequit' ? 'ragequit' : 'exit';
  await settleAttempts(vault, note.noteId, 'done', won);
  await settleAttempts(vault, note.noteId, 'failed');
}

/** One failing item is reported and the rest are still checked. A locked or damaged vault stops the run. */
async function guarded(run: Run, id: string, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (e) {
    if (e instanceof ExternalPoolError && (e.code === 'VAULT_LOCKED' || e.code === 'VAULT_CORRUPT')) throw e;
    run.errors.push({ id, message: printable(e, 'could not be checked') });
    for (const a of (await readAttempts(run.vault, id)).attempts) {
      if (a.status === 'open') run.unresolved.push({ id, kind: a.kind, ...(a.txHash === undefined ? {} : { txHash: a.txHash }) });
    }
  }
}

/** Brings the vault up to date with the chain: notes move forward only, and open attempts are settled where possible. */
export async function reconcile(vault: Vault, deps: PrivacyPoolsDeps): Promise<Reconciliation> {
  const run: Run = { vault, deps, adapter: new PrivacyPoolsAdapter(deps), updated: [], unresolved: [], errors: [] };
  for (const id of await depositIds(vault)) {
    await guarded(run, id, async () => {
      const entry = await readAttempts(vault, id);
      const open = entry.attempts.filter((a) => a.status === 'open' && a.kind === 'deposit').at(-1);
      if (open === undefined || entry.deposit === undefined) return;
      if (!(await resolveDeposit(run, id, entry.deposit, open.txHash))) {
        run.unresolved.push({ id, kind: 'deposit', ...(open.txHash === undefined ? {} : { txHash: open.txHash }) });
      }
    });
  }
  for (const note of await vault.listNotes()) {
    if (note.routeId === 'privacy-pools') await guarded(run, note.noteId, () => resolveNote(run, note));
  }
  return { updated: run.updated, unresolved: run.unresolved, errors: run.errors };
}
