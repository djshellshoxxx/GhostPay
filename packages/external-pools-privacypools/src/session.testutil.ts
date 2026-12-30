/** Shared set-up for the vault-backed flows: a rig, an encrypted vault holding its seed, and interrupted attempts. */
import {
  D1, MemoryVaultStorage, S1, Vault, type AssetId, type EntryQuote, type PoolNote, type PreparedTx, type RouteRequest, type TxReceiptLike, type VaultStorage,
} from '@ghostpay/external-pools';
import { beginAttempt, depositId } from './journal.js';
import { rig, type Rig } from './harness.testutil.js';
import { ROOT_SEED_ID } from './seed.js';
import { PrivacyPoolsSession } from './session.js';
import type { TxSender } from './tx.js';

export const KDF = { N: 1 << 14, r: 8, p: 1 };
export const PASS = 'correct horse battery';

export interface VaultRig extends Rig {
  storage: MemoryVaultStorage;
  vault: Vault;
}

/** A rig with the indexer and deposit list wired in, and the request's root seed stored in a fresh vault. */
export async function vaultRig(over: Parameters<typeof rig>[0] = {}): Promise<VaultRig> {
  const holder: { r?: Rig } = {};
  holder.r = rig({
    ...over,
    deps: {
      history: { getDeposits: (c, s) => holder.r!.env.getDeposits(c, s) },
      stateSource: { getStateLeaves: (c, s) => holder.r!.env.getStateLeaves(c, s) },
      ...over.deps,
    },
  });
  const storage = new MemoryVaultStorage();
  const vault = await Vault.create(storage, PASS, KDF);
  await vault.putCache(ROOT_SEED_ID, holder.r.req.rootSeed.use((s) => new Uint8Array(s)));
  return Object.assign(holder.r, { storage, vault });
}

/** A wallet: mines what it is given and counts it. `fail` replaces the next send. */
export interface Wallet {
  readonly send: TxSender;
  readonly sent: PreparedTx[];
  fail: ((tx: PreparedTx, mine: () => TxReceiptLike) => Promise<TxReceiptLike>) | undefined;
}

export function wallet(r: VaultRig): Wallet {
  const w: Wallet = {
    sent: [],
    fail: undefined,
    send: async (tx, onBroadcast) => {
      const mine = (): TxReceiptLike => {
        w.sent.push(tx);
        return r.env.execute(tx);
      };
      const failing = w.fail;
      if (failing !== undefined) {
        w.fail = undefined;
        return failing(tx, mine);
      }
      const receipt = mine();
      await onBroadcast(receipt.transactionHash);
      return receipt;
    },
  };
  return w;
}

/** A session on the rig's vault, or on another one, with a verified backup. */
export async function sessionOn(r: VaultRig, vault: Vault = r.vault, verify = true): Promise<PrivacyPoolsSession> {
  const session = new PrivacyPoolsSession({ ...r.deps, vault });
  if (verify) await session.verifyBackup(await session.exportBackup(PASS), PASS);
  return session;
}

export interface Interrupted {
  readonly id: string;
  readonly req: RouteRequest;
  readonly quote: EntryQuote;
  readonly txs: readonly PreparedTx[];
  /** Mines the prepared transactions, as a wallet would after the page is gone. */
  mine(): TxReceiptLike;
}

/** A deposit journalled and then abandoned by the page, before or after it was mined. */
export async function journalledDeposit(r: VaultRig, asset: AssetId = 'native', vault: Vault = r.vault): Promise<Interrupted> {
  const req = { ...r.req, asset };
  const q = await r.adapter.quoteEntry(req);
  const txs = await r.adapter.prepareEntry(req, q);
  const precommitment = BigInt(q.adapterData['precommitment']!);
  const id = depositId(31337, precommitment);
  await beginAttempt(vault, id, 'deposit', 0, {
    chainId: 31337, asset, depositor: S1, scope: BigInt(q.adapterData['scope']!), index: Number(q.adapterData['index']), precommitment, amount: req.amount,
  });
  return {
    id,
    req,
    quote: q,
    txs,
    mine: () => txs.map((tx) => r.env.execute(tx)).at(-1)!,
  };
}

export async function storedNote(r: VaultRig): Promise<PoolNote> {
  const note = await r.enter();
  await r.vault.putNote(note);
  return note;
}

export const sendExit = async (r: VaultRig, note: PoolNote): Promise<void> => {
  await r.adapter.executeExit(note, await r.adapter.quoteExit(note, { destination: D1 }), r.transport);
};

/** Storage that stops working after `after` writes, like a page that dies. The data written before survives. */
export function dyingStorage(inner: VaultStorage, after: number): { storage: VaultStorage; dead: () => boolean } {
  let writes = 0;
  let dead = false;
  const check = (): void => {
    if (dead) throw new Error('the page is gone');
  };
  return {
    dead: () => dead,
    storage: {
      get: (k) => (check(), inner.get(k)),
      keys: () => (check(), inner.keys()),
      set: (k, v) => {
        check();
        if (writes === after) {
          dead = true;
          check();
        }
        writes += 1;
        return inner.set(k, v);
      },
      delete: (k) => (check(), inner.delete(k)),
    },
  };
}

