import { isSupportedBlockHeight, parseQuantity, type Hex, type RpcClient } from '@ghostpay/chain-adapters';
import { addReplacement, attemptTxDigest, readAttempts, recordAttemptNonce, sameReplacementTarget, withAttemptJournal, type JournalAccess, type WalletAttempt } from './duplicateAttemptJournal';
import { UserFacingError } from './errors';
import { parseSeenTx, type SeenTx } from './wallet';

/** A mined receipt whose block is still canonical on the user's RPC. */
export interface MinedOutcome {
  readonly state: 'confirmed' | 'reverted';
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly confirmations: bigint;
}
export type MismatchField = 'hash' | 'from' | 'to' | 'chainId' | 'txDigest' | 'nonce' | 'replacement';
/**
 * What the user's RPC says now about a recorded wallet attempt. Nothing here is inferred from elapsed time, and only a
 * canonical receipt of the exact recorded call counts as mined. `not-found` is not proof that nothing was broadcast.
 */
export type AttemptResolution =
  | { readonly state: 'no-hash' }
  | { readonly state: 'not-found'; readonly reorged: boolean }
  | { readonly state: 'pending'; readonly reorged: boolean; readonly nonce: number }
  | (MinedOutcome & { readonly nonce: number })
  | { readonly state: 'mismatch'; readonly field: MismatchField }
  | {
    readonly state: 'replaced'; readonly hash: Hex;
    /** `unknown-call`: the record predates call digests, so a speed-up and a cancel cannot be told apart. */
    readonly kind: 'same-call' | 'different-call' | 'unknown-call';
    readonly outcome: MinedOutcome | { readonly state: 'pending' };
  }
  | { readonly state: 'nonce-consumed'; readonly nonce: number; readonly accountNonce: bigint }
  | { readonly state: 'rpc-error' };

const HASH = /^0x[0-9a-f]{64}$/;

/** Thrown internally for any RPC answer that cannot be trusted; it always ends as `rpc-error`. */
class UnusableRpcAnswer extends Error {}
const unusable = (): never => { throw new UnusableRpcAnswer('unusable RPC answer'); };

interface Observed extends SeenTx {
  readonly nonceNumber: number;
  readonly inclusion?: { readonly blockNumber: bigint; readonly blockHash: Hex };
}
// A cached client and a cached transaction may both name the expected chain after a network switch.
async function requireLiveChain(rpc: RpcClient, chainId: number): Promise<void> {
  if (parseQuantity(await rpc.request('eth_chainId', [])) !== BigInt(chainId)) return unusable();
}

async function fetchTx(rpc: RpcClient, hash: string): Promise<Observed | undefined> {
  const raw = await rpc.request('eth_getTransactionByHash', [hash]);
  let seen: SeenTx | undefined;
  try { seen = parseSeenTx(raw); } catch { return unusable(); }
  if (seen === undefined) return undefined;
  if (seen.hash !== hash) return { ...seen, nonceNumber: -1 };
  const nonce = seen.nonce;
  if (!/^0x(?:[0-9a-f]{2})*$/.test(seen.input) || nonce === undefined || nonce > BigInt(Number.MAX_SAFE_INTEGER)) return unusable();
  const fields = raw as Record<string, unknown>;
  const block = fields['blockNumber'];
  const blockHash = fields['blockHash'];
  if (block === null && blockHash === null) return { ...seen, nonceNumber: Number(nonce) };
  if (typeof blockHash !== 'string' || !HASH.test(blockHash.toLowerCase())) return unusable();
  return { ...seen, nonceNumber: Number(nonce), inclusion: { blockHash: blockHash.toLowerCase() as Hex, blockNumber: parseQuantity(block) } };
}

interface Receipt { readonly status: 'confirmed' | 'reverted'; readonly blockNumber: bigint; readonly blockHash: Hex }
interface ResolutionOptions {
  readonly access?: JournalAccess;
  /** A different tab may have superseded the reviewed row during the last header read. */
  readonly stillCurrent?: () => boolean;
  /** Inspect the original receipt synchronously. Only the final resolution establishes canonical inclusion. */
  readonly onReceipt?: (tx: SeenTx, receipt: unknown) => void;
}
async function fetchReceipt(rpc: RpcClient, hash: string, tx?: Observed, onReceipt?: ResolutionOptions['onReceipt']): Promise<Receipt | undefined> {
  const r = await rpc.request('eth_getTransactionReceipt', [hash]);
  if (r === null) return undefined;
  if (typeof r !== 'object' || Array.isArray(r)) return unusable();
  const o = r as Record<string, unknown>;
  const blockHash = o['blockHash'];
  if (typeof o['transactionHash'] !== 'string' || o['transactionHash'].toLowerCase() !== hash) return unusable();
  if (tx !== undefined) {
    const from = o['from'];
    if (from !== undefined && (typeof from !== 'string' || from.toLowerCase() !== tx.from.toLowerCase())) return unusable();
    const to = o['to'];
    if (tx.to === null ? to !== null : typeof to !== 'string' || to.toLowerCase() !== tx.to.toLowerCase()) return unusable();
  }
  if (typeof blockHash !== 'string' || !HASH.test(blockHash.toLowerCase())) return unusable();
  const status = parseQuantity(o['status']);
  if (status !== 0n && status !== 1n) return unusable();
  const receipt: Receipt = { status: status === 1n ? 'confirmed' : 'reverted', blockNumber: parseQuantity(o['blockNumber']), blockHash: blockHash.toLowerCase() as Hex };
  if (!isSupportedBlockHeight(receipt.blockNumber)) return unusable();
  if (tx?.inclusion !== undefined) {
    if (tx.inclusion.blockHash !== receipt.blockHash || tx.inclusion.blockNumber !== receipt.blockNumber) return unusable();
    onReceipt?.(tx, r);
  }
  return receipt;
}

/** A receipt counts only while its block hash is the canonical one at that height; `undefined` means reorged. */
async function canonicalOutcome(rpc: RpcClient, receipt: Receipt, tx?: Observed): Promise<MinedOutcome | undefined> {
  const readHash = async (): Promise<string | undefined> => {
    const block = await rpc.getBlock(receipt.blockNumber);
    if (block === null) return undefined;
    const hash = block.hash.toLowerCase();
    if (block.number !== receipt.blockNumber || !HASH.test(hash)) return unusable();
    return hash;
  };
  const first = await readHash();
  if (first !== receipt.blockHash) {
    // A single stale backend can misreport a reorg. Only a consistent absence or other hash stays unresolved.
    if (await readHash() !== first) return unusable();
    return undefined;
  }
  if (tx !== undefined && tx.inclusion === undefined) return unusable();
  const head = await rpc.blockNumber();
  if (!isSupportedBlockHeight(head) || head < receipt.blockNumber) return unusable();
  // The head read can cross a reorg. A changed or missing block now makes this observation inconsistent.
  if (await readHash() !== receipt.blockHash) return unusable();
  return { state: receipt.status, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, confirmations: head - receipt.blockNumber + 1n };
}

async function accountNonce(rpc: RpcClient, account: string): Promise<bigint> {
  return parseQuantity(await rpc.request('eth_getTransactionCount', [account, 'latest']));
}

function digestOf(tx: Observed, chainId: number): string | undefined {
  return tx.to === null ? undefined : attemptTxDigest(chainId, tx.from, tx.to, tx.input, tx.value);
}

/** Compares an observed transaction with the record; returns the first differing field. */
function mismatchOf(attempt: WalletAttempt, hash: string, tx: Observed): MismatchField | undefined {
  if (tx.hash !== hash) return 'hash';
  if (tx.from.toLowerCase() !== attempt.account) return 'from';
  if (tx.chainId !== undefined && tx.chainId !== BigInt(attempt.chainId)) return 'chainId';
  if (attempt.txDigest !== undefined) {
    const digest = digestOf(tx, attempt.chainId);
    if (digest === undefined) return 'to';
    if (digest !== attempt.txDigest) return 'txDigest';
  } else if (tx.to === null) return 'to';
  if (attempt.nonce !== undefined && tx.nonceNumber !== attempt.nonce) return 'nonce';
  return undefined;
}

/** Same sender, same nonce and same chain as the record: the only thing that makes a hash its replacement. */
function replaces(attempt: WalletAttempt, nonce: number, hash: string, tx: Observed): boolean {
  return tx.hash === hash && tx.from.toLowerCase() === attempt.account && tx.nonceNumber === nonce &&
    (tx.chainId === undefined || tx.chainId === BigInt(attempt.chainId));
}

/**
 * For a hash whose transaction the RPC does not return: a canonical receipt for it cannot be compared with the request,
 * so the whole answer is unusable. Returns whether a receipt exists in a block that is no longer canonical (reorged).
 */
async function receiptWithoutTx(rpc: RpcClient, hash: string): Promise<boolean> {
  const receipt = await fetchReceipt(rpc, hash);
  if (receipt === undefined) return false;
  if (await canonicalOutcome(rpc, receipt) !== undefined) return unusable();
  return true;
}

async function resolveReplacements(rpc: RpcClient, attempt: WalletAttempt, nonce: number): Promise<AttemptResolution | undefined> {
  let pending: AttemptResolution | undefined;
  for (const hash of attempt.replacements ?? []) {
    await requireLiveChain(rpc, attempt.chainId);
    const tx = await fetchTx(rpc, hash);
    await requireLiveChain(rpc, attempt.chainId);
    if (tx === undefined) {
      await receiptWithoutTx(rpc, hash);
      continue;
    }
    if (!replaces(attempt, nonce, hash, tx)) return { state: 'mismatch', field: 'replacement' };
    const kind = attempt.txDigest === undefined ? 'unknown-call' : digestOf(tx, attempt.chainId) === attempt.txDigest ? 'same-call' : 'different-call';
    const receipt = await fetchReceipt(rpc, hash, tx);
    const outcome = receipt === undefined ? undefined : await canonicalOutcome(rpc, receipt, tx);
    if (outcome !== undefined) return { state: 'replaced', hash: hash as Hex, kind, outcome };
    // Reported as mined but without a receipt: an inconsistent answer, not proof that an unknown transaction took the nonce.
    if (receipt === undefined && tx.inclusion !== undefined) return unusable();
    if (receipt !== undefined) continue;
    pending ??= { state: 'replaced', hash: hash as Hex, kind, outcome: { state: 'pending' } };
  }
  return pending;
}

async function resolveSubmitted(
  rpc: RpcClient, attempt: WalletAttempt, hash: string, tx: Observed | undefined, onReceipt: ResolutionOptions['onReceipt'],
): Promise<AttemptResolution> {
  let reorged = false;
  const nonce = tx?.nonceNumber ?? attempt.nonce;
  if (tx !== undefined) {
    const receipt = await fetchReceipt(rpc, hash, tx, onReceipt);
    if (receipt !== undefined) {
      const outcome = await canonicalOutcome(rpc, receipt, tx);
      if (outcome !== undefined) return { ...outcome, nonce: tx.nonceNumber };
      reorged = true;
    } else if (tx.inclusion !== undefined) return unusable();
  } else reorged = await receiptWithoutTx(rpc, hash);
  if (nonce === undefined) return { state: 'not-found', reorged };
  // A canonical linked receipt or a mismatching link is decisive even if the original is
  // still visible and the node cannot answer eth_getTransactionCount.
  const replaced = await resolveReplacements(rpc, attempt, nonce);
  if (replaced !== undefined && (tx === undefined || replaced.state !== 'replaced' || replaced.outcome.state !== 'pending')) return replaced;
  await requireLiveChain(rpc, attempt.chainId);
  const latest = await accountNonce(rpc, attempt.account);
  // A stale backend can still report the original mined in a noncanonical block. A higher nonce alone
  // cannot tell whether the original was re-included or replaced. Do not declare another transaction.
  if (latest > BigInt(nonce) && reorged && tx?.inclusion !== undefined) return unusable();
  // While two pending calls still compete for the same nonce, keep tracking the original.
  if (replaced !== undefined && latest > BigInt(nonce)) return replaced;
  if (latest > BigInt(nonce)) return { state: 'nonce-consumed', nonce, accountNonce: latest };
  return tx === undefined ? { state: 'not-found', reorged } : { state: 'pending', reorged, nonce };
}

/**
 * Asks the user's RPC (for the record's chain) what became of a recorded attempt. Read-only on the chain; it only saves
 * the observed nonce once into the journal. Any malformed, inconsistent or throwing answer is `rpc-error`.
 */
export async function resolveAttempt(rpc: RpcClient, attempt: WalletAttempt, opts: ResolutionOptions = {}): Promise<AttemptResolution> {
  const { hash } = attempt;
  if (hash === undefined) return { state: 'no-hash' };
  try {
    if (rpc.chainId !== attempt.chainId) return { state: 'rpc-error' };
    await requireLiveChain(rpc, attempt.chainId);
    const tx = await fetchTx(rpc, hash);
    await requireLiveChain(rpc, attempt.chainId);
    if (tx !== undefined) {
      const field = mismatchOf(attempt, hash, tx);
      if (field !== undefined) return { state: 'mismatch', field };
    }
    const result = await resolveSubmitted(rpc, attempt, hash, tx, opts.onReceipt);
    if (opts.stillCurrent?.() === false) return { state: 'rpc-error' };
    // Receipt, head, canonical header and account reads may all have crossed a network change.
    await requireLiveChain(rpc, attempt.chainId);
    if (tx !== undefined && attempt.nonce === undefined) {
      // Best effort only. Waiting for the journal lock may outlive the provider's network.
      try { await recordAttemptNonce(hash, tx.nonceNumber, attempt, opts.access); } catch { /* The result stands on its own. */ }
      if (opts.stillCurrent?.() === false) return { state: 'rpc-error' };
      await requireLiveChain(rpc, attempt.chainId);
    }
    return result;
  } catch {
    return { state: 'rpc-error' };
  }
}

const invalid = (): never => { throw new UserFacingError({ key: 'error.attemptStatus.replacementInvalid' }); };
const unverifiable = (): never => { throw new UserFacingError({ key: 'error.attemptStatus.replacementUnverifiable' }); };

/**
 * Links a hash the user copied from their wallet (speed-up or cancel) to a submitted record, only after the RPC shows it
 * from the same account, with the same nonce, on the same chain. The original's nonce is read first when not recorded.
 */
export async function linkReplacement(
  attemptId: string, replacementHash: string, rpc: RpcClient,
  access?: JournalAccess & { readonly assertCurrent?: () => void; readonly reviewed?: WalletAttempt },
): Promise<WalletAttempt> {
  const hash = typeof replacementHash === 'string' ? replacementHash.trim().toLowerCase() : '';
  if (!HASH.test(hash)) throw new UserFacingError({ key: 'error.attemptStatus.replacementHashFormat' });
  const record = readAttempts(access?.storage).find((a) => a.id === attemptId);
  const original = record?.hash;
  if (record === undefined || original === undefined || (access?.reviewed !== undefined && !sameReplacementTarget(record, access.reviewed))) {
    throw new UserFacingError({ key: 'error.attemptStatus.replacementRecordChanged' });
  }
  if (hash === original || rpc.chainId !== record.chainId) return invalid();
  let nonce = record.nonce;
  try {
    await requireLiveChain(rpc, record.chainId);
    if (nonce === undefined) {
      const tx = await fetchTx(rpc, original);
      await requireLiveChain(rpc, record.chainId);
      if (tx === undefined) return unverifiable();
      if (mismatchOf(record, original, tx) !== undefined) return invalid();
      nonce = tx.nonceNumber;
    }
    const replacement = await fetchTx(rpc, hash);
    await requireLiveChain(rpc, record.chainId);
    if (replacement === undefined) return unverifiable();
    if (!replaces(record, nonce, hash, replacement)) return invalid();
  } catch (e) {
    if (e instanceof UserFacingError) throw e;
    return unverifiable();
  }
  const verifiedNonce = nonce;
  return withAttemptJournal((store) => {
    // The lock may have been held by another tab after the last RPC response.
    access?.assertCurrent?.();
    return addReplacement(attemptId, original, verifiedNonce, hash, store, record);
  }, access);
}

// i18n-use: error.attemptStatus.replacementInvalid error.attemptStatus.replacementUnverifiable error.attemptStatus.replacementHashFormat error.attemptStatus.replacementRecordChanged
