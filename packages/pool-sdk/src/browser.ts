/** Dormant browser entry point. Only this planner allocates indices for a wallet it creates. */
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { SecretBox } from '@ghostpay/secret-box';
import { getAddress, zeroAddress, type Address } from 'viem';
import { assertPoolChain } from './chain.js';
import { fail } from './errors.js';
import {
  planDeposit,
  prepareWithdrawal,
  type DepositPlan,
  type PrepareWithdrawArgs,
  type PreparedWithdrawal,
} from './flows.js';
import { indexSnapshot, unavailable, withIndexJournal } from './indexJournal.js';
import type { WithSeed } from './notes.js';
import { openPoolEnvelope, sealPoolEnvelope } from './poolEnvelope.js';
import { createPoolSeed } from './store.js';

const encode = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);
const SLOT_DOMAIN = encode('ghostpay/pool-index/slot/v1');
const KEY_DOMAIN = encode('ghostpay/pool-index/encryption/v1');
const END = 2 ** 32;
const validCursor = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= END;

export interface BrowserPoolScope {
  readonly wallet: Address;
  readonly chainId: number;
  readonly pool: Address;
  /** Abort on wallet lock, account/network switch, or when discarding this session. */
  readonly signal: AbortSignal;
}

type WithdrawArgs = Omit<PrepareWithdrawArgs, 'withSeed' | 'newIndex'>;
export interface BrowserPoolPlanner {
  /** Number of derivation indices to include in a subsequent recoverNotes scan (also covers abandoned plans). */
  recoveryScanLimit(): Promise<number>;
  planDeposit(value: bigint, recoveredNextIndex?: number): Promise<DepositPlan>;
  prepareWithdrawal(args: WithdrawArgs, recoveredNextIndex?: number): Promise<PreparedWithdrawal>;
}

interface Journal {
  readonly epoch: string;
  readonly nextIndex: number;
}

async function planner(
  scope: BrowserPoolScope,
  seed: SecretBox,
  mode: 'create' | 'resume' | 'after-recovery',
): Promise<BrowserPoolPlanner> {
  const { chainId, signal } = scope;
  assertPoolChain(chainId);
  const wallet = getAddress(scope.wallet),
    pool = getAddress(scope.pool);
  if (wallet === zeroAddress || pool === zeroAddress) fail('INVALID_INPUT', 'missing wallet or pool');
  const current = (): void => {
    signal.throwIfAborted();
    if (seed.disposed) fail('INVALID_INPUT', 'pool seed is locked');
  };
  current();
  const withSeed: WithSeed = (f) => seed.use(f);
  // One allocation stream per seed/chain/pool. Wallet aliases cannot open another stream for the same notes.
  const slot =
    'ghostpay-pool-index-' +
    withSeed((s) => bytesToHex(hkdf(sha256, s, SLOT_DOMAIN, encode(`${chainId}/${pool}`), 24)));
  const aad = encode(`ghostpay/pool-index/v1/${wallet}/${chainId}/${pool}/${slot}`);
  const read = async (blob: string | undefined): Promise<Journal> => {
    if (blob === undefined) return unavailable();
    try {
      const entry = (await openPoolEnvelope(withSeed, KEY_DOMAIN, aad, blob)) as Partial<Journal> | null;
      if (
        entry === null ||
        typeof entry !== 'object' ||
        Object.keys(entry).length !== 2 ||
        typeof entry.epoch !== 'string' ||
        !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(entry.epoch) ||
        !validCursor(entry.nextIndex)
      )
        return unavailable();
      return { epoch: entry.epoch, nextIndex: entry.nextIndex };
    } catch {
      return unavailable();
    }
  };
  const write = async (db: IDBDatabase, before: string | undefined, state: Journal): Promise<void> => {
    const after = await sealPoolEnvelope(withSeed, KEY_DOMAIN, aad, state);
    current();
    await indexSnapshot(db, slot, signal, { before, after });
    current(); // An interrupted post-commit operation leaves its index burned.
  };
  const opened = await withIndexJournal(slot, signal, async (db) => {
    const blob = await indexSnapshot(db, slot, signal);
    current();
    if (mode === 'create' && blob !== undefined) return unavailable();
    const previous = mode === 'create' ? undefined : await read(blob);
    current();
    if (mode === 'resume' && previous) return previous;
    const state = { epoch: crypto.randomUUID(), nextIndex: previous?.nextIndex ?? 0 };
    await write(db, blob, state);
    return state;
  });
  const epoch = opened.epoch;
  let highestSeen = opened.nextIndex;
  const withState = <T>(
    action: (db: IDBDatabase, blob: string | undefined, state: Journal) => Promise<T>,
  ): Promise<T> =>
    withIndexJournal(slot, signal, async (db) => {
      current();
      const blob = await indexSnapshot(db, slot, signal);
      const state = await read(blob);
      current();
      if (state.epoch !== epoch) return fail('INVALID_INPUT', 'pool recovery session changed');
      if (state.nextIndex < highestSeen) return unavailable();
      highestSeen = state.nextIndex;
      return action(db, blob, state);
    });
  const reserve = <T>(floor: number, build: (index: number) => T): Promise<T> =>
    withState(async (db, blob, state) => {
      if (!validCursor(floor)) return fail('INVALID_INPUT', 'invalid recovered derivation bound');
      const index = Math.max(state.nextIndex, floor);
      if (index === END) return fail('INVALID_INPUT', 'pool derivation indices exhausted');
      const result = build(index);
      await write(db, blob, { epoch, nextIndex: index + 1 });
      highestSeen = index + 1;
      return result;
    });
  return {
    recoveryScanLimit: () => withState((_db, _blob, state) => Promise.resolve(Math.max(1, state.nextIndex))),
    planDeposit: (value, floor = 0) =>
      reserve(floor, (index) => planDeposit(withSeed, chainId, pool, index, value)),
    prepareWithdrawal: async (args, floor = 0) => {
      // Capture user choices before waiting on another tab and validate the same mirror passed to the builder.
      const input = { ...args };
      const note = { ...input.note },
        submitter = { ...input.submitter };
      const asp =
        input.asp.kind === 'publisher' ? { ...input.asp, labels: [...input.asp.labels] } : { ...input.asp };
      const forbiddenRecipients = [...(input.forbiddenRecipients ?? [])];
      return reserve(floor, (index) => {
        if (input.synced.chainId !== chainId || input.synced.pool !== pool || note.index >= index) {
          return fail('INVALID_INPUT', 'withdrawal differs from the journal scope or recovery bound');
        }
        return prepareWithdrawal({
          ...input,
          note,
          submitter,
          asp,
          forbiddenRecipients,
          withSeed,
          newIndex: index,
        });
      });
    },
  };
}

/** Only freshly generated pool seeds can create a journal. Caller owns the returned box and its encrypted backup. */
export async function createBrowserPoolWallet(
  scope: BrowserPoolScope,
): Promise<{ seed: SecretBox; planner: BrowserPoolPlanner }> {
  const seed = createPoolSeed();
  try {
    return { seed, planner: await planner(scope, seed, 'create') };
  } catch (error) {
    seed.dispose();
    throw error;
  }
}

/** Reopen the existing journal. After restoring a backup, rotate the epoch to invalidate prior tabs while preserving all reservations. */
export function openBrowserPoolWallet(
  scope: BrowserPoolScope,
  seed: SecretBox,
  mode: 'resume' | 'after-recovery',
): Promise<BrowserPoolPlanner> {
  if (mode !== 'resume' && mode !== 'after-recovery')
    return Promise.reject(new Error('choose a pool journal recovery mode'));
  return planner(scope, seed, mode);
}
