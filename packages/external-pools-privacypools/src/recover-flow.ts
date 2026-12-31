/** Recovery from the vault's seed: from contract state first, from logs for the addresses given if that falls short. */
import { fail, findEntry, type NoteState, type PoolNote } from '@ghostpay/external-pools';
import type { SecretBox } from '@ghostpay/secret-box';
import type { Address } from 'viem';
import type { Context } from './context.js';
import { withEntropy } from './derive.js';
import { printable } from './errors.js';
import { withVault } from './locks.js';
import { decodeNoteData } from './note-data.js';
import { storeNote } from './note-store.js';
import { loadRootSeed } from './seed.js';
import { recoverFromState } from './state-recovery.js';

export interface RecoverySummary {
  /** Notes added or moved forward. */
  readonly notes: readonly { readonly noteId: string; readonly state: NoteState }[];
  /** Deposits the chain says were made with this seed that could not be rebuilt. */
  readonly unverified: number;
  readonly failures: readonly { readonly message: string }[];
  /** False blocks new deposits on the chain until a later recovery succeeds (EP-VAULT-2). */
  readonly complete: boolean;
}

/** The log scan: the notes it rebuilt, and the used precommitments it could not attribute to these addresses. */
async function fromLogs(ctx: Context, seed: SecretBox, chainId: number, stealthAddresses: readonly Address[]) {
  const fromBlock = BigInt(findEntry(ctx.deps.manifest, 'privacy-pools', chainId)?.deploymentBlock ?? 0);
  const notes: PoolNote[] = [];
  const unexplained: bigint[] = [];
  const scan = ctx.adapter().recover(seed, { chainId, chain: ctx.deps.chain, stealthAddresses, fromBlock }, (p) => unexplained.push(p));
  for await (const note of scan) notes.push(note);
  return { notes, unexplained };
}

export async function recover(ctx: Context, chainId: number, opts: { readonly stealthAddresses?: readonly Address[] } = {}): Promise<RecoverySummary> {
  const seed = (await loadRootSeed(ctx.vault)) ?? fail('KEY_REQUIRED_FOR_NOTE', 'restore a backup first: the vault holds no root seed');
  try {
    const state = await recoverFromState(ctx.deps, seed, chainId);
    const found = [...state.notes];
    let unverified = state.unverified;
    let failures: { message: string }[] = state.failures.map((f) => ({ message: f.message }));
    const addresses = opts.stealthAddresses ?? [];
    if ((failures.length > 0 || unverified.length > 0) && addresses.length > 0) {
      try {
        const logged = await fromLogs(ctx, seed, chainId, addresses);
        found.push(...logged.notes);
        const precommitmentOf = (n: PoolNote): bigint => {
          const d = decodeNoteData(n.adapterData);
          return withEntropy(seed, (e) => ctx.deps.crypto.depositSecrets(e, d.scope, BigInt(d.index))).precommitment;
        };
        // The scan cannot explain a deposit paid by an address it was not given. One the vault already holds is not missing.
        const held = new Set(
          (await withVault(ctx.vault, () => ctx.vault.listNotes()))
            .filter((n) => n.routeId === 'privacy-pools' && n.chainId === chainId)
            .map(precommitmentOf),
        );
        const rebuilt = new Set(found.map(precommitmentOf));
        unverified = [...new Set([...unverified, ...logged.unexplained.filter((p) => !held.has(p))])].filter((p) => !rebuilt.has(p));
        failures = [];
      } catch (e) {
        failures.push({ message: printable(e, 'the log scan failed') });
      }
    }
    const notes: { noteId: string; state: NoteState }[] = [];
    for (const note of found) {
      const stored = await storeNote(ctx.vault, note);
      if (stored.changed) notes.push({ noteId: stored.noteId, state: stored.state });
    }
    const complete = failures.length === 0 && unverified.length === 0;
    const reason = failures[0]?.message ?? `${String(unverified.length)} deposits could not be rebuilt`;
    await withVault(ctx.vault, () => ctx.vault.setScope(`privacy-pools:${String(chainId)}`, complete ? 'complete' : 'incomplete', complete ? '' : reason));
    return { notes, unverified: unverified.length, failures, complete };
  } finally {
    seed.dispose();
  }
}
