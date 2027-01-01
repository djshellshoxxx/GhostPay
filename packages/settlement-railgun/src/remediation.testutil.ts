// Shared helpers of the third-pass regression tests and the model fuzz (synthetic data only, no key material).
import { SettlementError, createIntent, intentDigest, type JournalRecord, type Operation, type SettlementGuard, type SettlementIntent } from '@ghostpay/settlement-provider';
import type { Hex } from 'viem';
import { NULLIFIED_TOPIC, SHIELD_TOPIC } from './chain.js';
import { isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { ChainReceipt } from './port.js';
import type { AuthorizeContext, RailgunProviderOptions, SealContext } from './provider.js';
import {
  buildInventory, decodeInventory, encodeInventory, railgunWalletFingerprint, type InventoryChain, type InventoryIntent, type RailgunRestorePort, type VerifiedRailgunInventory,
} from './recovery/index.js';
import { DEPOSITOR, EXIT, FakeChain, NOW, PAYEE_0ZK, PAYER_0ZK, PROXY, SUBMITTER, TOKEN, authorizeReviewed, harness, lower, syntheticDeployment, type HarnessOptions } from './testkit.testutil.js';

export type Op = 'transfer' | 'withdrawal' | 'deposit';
const intent = (operation: Operation, amount: bigint, recipient: string): SettlementIntent => createIntent({
  providerId: 'railgun-v2', operation, submission: 'self-submission', chainId: 31337, asset: TOKEN, amount, recipient, createdAt: NOW, expiresAt: NOW + 600,
});
export const intentOf = (op: Op): SettlementIntent =>
  op === 'transfer' ? intent('private-transfer', 250_000n, PAYEE_0ZK) : op === 'withdrawal' ? intent('withdrawal', 100_000n, EXIT) : intent('deposit', 1_000_000n, PAYER_0ZK);
export const contextOf = (op: Op): AuthorizeContext => ({ from: op === 'deposit' ? DEPOSITOR : SUBMITTER });
export const captureOf = (op: Op) => (op === 'transfer' ? CAPTURE.transfer : op === 'withdrawal' ? CAPTURE.unshield : CAPTURE.shield);
export const hashOf = (op: Op): Hex => lower(captureOf(op).receipt.transactionHash);
export const h32 = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
/** A transaction the provider did not hand out. */
export const foreignTx = (hash: Hex, input: Hex = '0x12345678', from: Hex = EXIT, to: Hex = PROXY) => ({ hash, from, to, input });

/** The code (and reason) of a settlement error, or `accepted`. */
export async function err(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (isRailgunError(e)) return `${e.code}/${e.reason}`;
    return e instanceof SettlementError ? e.code : `non-settlement:${String(e)}`;
  }
  return 'accepted';
}

/** TEST-ONLY seal that binds the SealContext; `open` refuses any other context. Not encryption. */
const ctxText = (c: SealContext): string => JSON.stringify([c.intentDigest, c.version, c.state]);
const seal = (plain: Uint8Array, c: SealContext): Promise<Uint8Array> => Promise.resolve(new TextEncoder().encode(JSON.stringify([ctxText(c), [...plain]])));
const open = (bytes: Uint8Array, c: SealContext): Promise<Uint8Array> => {
  const [text, plain] = JSON.parse(new TextDecoder().decode(bytes)) as [string, number[]];
  return text === ctxText(c) ? Promise.resolve(new Uint8Array(plain)) : Promise.reject(new Error('seal context does not match'));
};
export const sealed = { seal, open } as const;
export const pinned: HarnessOptions = { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } };

export async function submitted(op: Op, h: HarnessOptions = {}) {
  const s = await harness({ ...h, over: { ...sealed, ...h.over }, ...(op === 'withdrawal' ? { wallet: 'payee' as const } : {}) });
  const i = intentOf(op);
  await authorizeReviewed(s, i, contextOf(op));
  return { ...s, op, i, d: await intentDigest(i) };
}
export type Submitted = Awaited<ReturnType<typeof submitted>>;
export const record = async (s: { readonly guard: SettlementGuard }, d: string): Promise<JournalRecord> => (await s.guard.records()).find((r) => r.intentDigest === d) as JournalRecord;

/** The inventory exported last by the harness of `a` (a verified one, as read back from the vault). */
export const vaultOf = async (a: { readonly options: RailgunProviderOptions }): Promise<VerifiedRailgunInventory> =>
  (await (a.options.recoveryState as NonNullable<RailgunProviderOptions['recoveryState']>)()).inventory;
/** Damages the stored payload of `a.d`: it does not open with any context. */
export async function damage(a: Pick<Submitted, 'guard' | 'journal' | 'd'>): Promise<void> {
  const cur = await record(a, a.d);
  await a.journal.compareAndSet(a.d, cur.version, { ...cur, version: cur.version + 1, payload: new Uint8Array([1, 2, 3]) });
}
/** `inv` with its intents or its chain record changed, encoded and decoded again. */
export async function variant(inv: VerifiedRailgunInventory, chain: Partial<InventoryChain>, intents: (i: InventoryIntent) => InventoryIntent = (i) => i): Promise<VerifiedRailgunInventory> {
  const next: Record<string, unknown> = { ...inv, intents: inv.intents.map(intents), chains: inv.chains.map((c) => ({ ...c, ...chain })) };
  delete next['backupVersion'];
  return decodeInventory(await encodeInventory(buildInventory(next as unknown as Parameters<typeof buildInventory>[0])));
}
/** An RPC that refuses `eth_getLogs` over more than `limit` blocks. */
export function limitRange(chain: FakeChain, limit: number): void {
  const base = chain.getLogs.bind(chain);
  chain.getLogs = (q) => (q.toBlock - q.fromBlock >= BigInt(limit) ? Promise.reject(new Error('block range too wide')) : base(q));
}

/** A recovery adapter over the fake chain: a synced engine for `wallet`, the receipts, and the transaction that spent a note. */
export async function restorePortOver(chain: FakeChain, wallet: string): Promise<RailgunRestorePort> {
  const fp = await railgunWalletFingerprint(wallet);
  const head = (): number => Number(chain.block);
  const withLog = (topic: string, text: string): ChainReceipt | undefined =>
    ([...chain.receipts.values()] as ChainReceipt[]).find((r) => r.status === 'success' && r.logs.some((l) => l.topics[0]?.toLowerCase() === topic && l.data.toLowerCase().includes(text.slice(2))));
  return {
    deriveRailgunAddress: () => Promise.resolve(wallet),
    readLocalState: () => Promise.resolve({ walletLoaded: true, scannedToBlock: head(), scannedAt: NOW, walletFingerprint: fp, scannedFromBlock: 0 }),
    headBlock: () => Promise.resolve(head()),
    scan: async (_c, _from, checkpoint) => {
      await checkpoint(head());
      return head();
    },
    nullifierStatus: (_c, tree, n) => {
      const by = chain.spent.has(`${String(tree)}:${n}`) ? withLog(NULLIFIED_TOPIC, n) : undefined;
      return Promise.resolve(by === undefined ? { spent: false } : { spent: true, blockNumber: Number(by.blockNumber), txHash: by.transactionHash });
    },
    receipt: async (_c, h) => {
      const [rc, tx] = [await chain.getTransactionReceipt(h as Hex), await chain.getTransaction(h as Hex)];
      return rc === null || tx === null ? { status: 'not-found' } : { status: rc.status, blockNumber: Number(rc.blockNumber), to: rc.to, input: tx.input, logs: rc.logs };
    },
    findShieldTransaction: (_c, npk) => Promise.resolve(withLog(SHIELD_TOPIC, npk)?.transactionHash ?? null),
  };
}
