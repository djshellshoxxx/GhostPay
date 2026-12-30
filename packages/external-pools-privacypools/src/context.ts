/** What the flows of the facade share. */
import { fail, type PoolNote, type Vault } from '@ghostpay/external-pools';
import { PrivacyPoolsAdapter, type PrivacyPoolsDeps } from './adapter.js';
import { openAttempts, type AttemptKind } from './journal.js';

/** {@link PrivacyPoolsDeps} without what the facade manages itself, plus the vault. */
export type SessionDeps = Omit<PrivacyPoolsDeps, 'cache' | 'startIndex' | 'skipIndexes' | 'maxProbes' | 'beforeRelay'> & { readonly vault: Vault };

export interface Context {
  readonly vault: Vault;
  readonly deps: PrivacyPoolsDeps;
  /** Unix seconds. */
  now(): number;
  adapter(over?: Partial<PrivacyPoolsDeps>): PrivacyPoolsAdapter;
}

export function contextOf({ vault, ...deps }: SessionDeps): Context {
  return {
    vault,
    deps,
    now: () => Math.floor((deps.clock ?? (() => Date.now()))() / 1000),
    adapter: (over = {}) => new PrivacyPoolsAdapter({ ...deps, ...over }),
  };
}

export async function requireNote(ctx: Context, noteId: string): Promise<PoolNote> {
  const note = await ctx.vault.getNote(noteId);
  if (note === undefined || note.routeId !== 'privacy-pools') return fail('NOTE_NOT_FOUND', 'unknown note');
  return note;
}

/** An unresolved attempt of one of these kinds blocks a new one: it may still be mined. */
export async function requireNoOpen(ctx: Context, id: string, kinds: readonly AttemptKind[]): Promise<void> {
  if ((await openAttempts(ctx.vault, id)).some((a) => kinds.includes(a.kind))) {
    fail('NOTE_STATE', 'an earlier attempt is unresolved; reconcile or abandon it first');
  }
}
