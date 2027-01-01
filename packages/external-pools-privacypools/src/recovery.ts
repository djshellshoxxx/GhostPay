import {
  assertChainAllowed, computeNoteId, fail, type AssetId, type LogLike, type ManifestEntry, type PoolNote, type ScanContext,
} from '@ghostpay/external-pools';
import type { SecretBox } from '@ghostpay/secret-box';
import { decodeEventLog, getAddress, isAddress, pad, toEventSelector, type Abi, type Address, type Hex } from 'viem';
import { entrypointAbi, poolAbi } from './abi.js';
import { withEntropy } from './derive.js';
import { buildNote, commitmentOf } from './note-build.js';
import type { AspDeposit, PpChainReader, PpDepositHistory, PrivacyPoolsCrypto } from './types.js';
import { SNARK_SCALAR_FIELD, assertFieldElement, assertNonZeroAddress } from './validate.js';

export const DEPOSITED_TOPIC = toEventSelector('Deposited(address indexed _depositor, uint256 _commitment, uint256 _label, uint256 _value, uint256 _precommitmentHash)');
const WITHDRAWN_TOPIC = toEventSelector('Withdrawn(address indexed _processooor, uint256 _value, uint256 _spentNullifier, uint256 _newCommitment)');
const RAGEQUIT_TOPIC = toEventSelector('Ragequit(address indexed _ragequitter, uint256 _commitment, uint256 _label, uint256 _value)');
/** Blocks per `eth_getLogs` request. */
export const SCAN_CHUNK = 10_000n;
/** Unused deposit indexes in a row after which recovery stops looking. */
export const GAP_LIMIT = 5;

/** What recovery borrows from the adapter. */
export interface RecoveryDeps {
  readonly crypto: PrivacyPoolsCrypto;
  /** Receipts of listed transactions. Log scans use `scan.chain`. */
  readonly chain: PpChainReader;
  readonly history: PpDepositHistory | undefined;
  entry(): ManifestEntry;
  read(to: Address, abi: Abi, functionName: string, args?: readonly unknown[]): Promise<unknown>;
  /** Verified state leaves; `current` demands the pool's latest root rather than any it still accepts. */
  stateLeaves(entry: ManifestEntry, pool: Address, scope: bigint, commitment: bigint, current?: boolean): Promise<readonly bigint[]>;
  isSpent(pool: Address, nullifierHash: bigint): Promise<boolean>;
  /** Told of each precommitment the chain says was used but whose note could not be rebuilt. */
  readonly unverified?: ((precommitment: bigint) => void) | undefined;
}

interface Deposit {
  readonly log: LogLike;
  readonly ev: { _depositor: Address; _commitment: bigint; _label: bigint; _value: bigint; _precommitmentHash: bigint };
}

interface PoolScan {
  readonly d: RecoveryDeps;
  readonly scan: ScanContext;
  readonly pool: Address;
  readonly entrypoint: Address;
  readonly scope: bigint;
  readonly mine: ReadonlySet<string>;
  readonly head: bigint;
}

interface Candidate {
  readonly label: bigint;
  readonly commitment: bigint;
  readonly nullifierHash: bigint;
  /** Commitment a full withdrawal of this note inserts into the state tree. */
  readonly change: () => bigint;
}

/** How deposits of one pool are found and how their fate is read. */
interface Locator {
  /** `miss`: the precommitment was never used. `undefined`: used, but not by one of the requested addresses. */
  find(precommitment: bigint): Promise<Deposit | 'miss' | undefined>;
  stateOf(c: Candidate): Promise<PoolNote['state']>;
}

const chunk = (from: bigint, to: bigint): bigint => (from + SCAN_CHUNK - 1n > to ? to : from + SCAN_CHUNK - 1n);

function decodeDeposit(log: LogLike): Deposit {
  try {
    return { log, ev: decodeEventLog({ abi: poolAbi, eventName: 'Deposited', data: log.data, topics: [...log.topics] as [Hex, Hex] }).args };
  } catch {
    return fail('STATE_UNAVAILABLE', 'undecodable Deposited log');
  }
}

function depositLogs(p: PoolScan, depositor: string, fromBlock: bigint, toBlock: bigint): Promise<readonly LogLike[]> {
  return p.scan.chain.getLogs(p.scan.chainId, { address: p.pool, topics: [DEPOSITED_TOPIC, pad(depositor as Hex, { size: 32 })], fromBlock, toBlock });
}

/** Chain logs alone: every deposit of the requested addresses, plus every withdrawal and ragequit of the pool. */
async function logLocator(p: PoolScan): Promise<Locator> {
  const { scan, pool, head } = p;
  const logs: LogLike[] = [];
  for (const depositor of p.mine) {
    for (let from = scan.fromBlock; from <= head; from += SCAN_CHUNK) logs.push(...(await depositLogs(p, depositor, from, chunk(from, head))));
  }
  const spent = new Set<bigint>();
  const quit = new Set<bigint>();
  for (let from = scan.fromBlock; from <= head; from += SCAN_CHUNK) {
    const range = { address: pool, fromBlock: from, toBlock: chunk(from, head) };
    for (const l of await scan.chain.getLogs(scan.chainId, { ...range, topics: [WITHDRAWN_TOPIC] })) {
      try {
        spent.add(decodeEventLog({ abi: poolAbi, eventName: 'Withdrawn', data: l.data, topics: [...l.topics] as [Hex, Hex] }).args._spentNullifier);
      } catch {
        return fail('STATE_UNAVAILABLE', 'undecodable Withdrawn log');
      }
    }
    for (const l of await scan.chain.getLogs(scan.chainId, { ...range, topics: [RAGEQUIT_TOPIC] })) {
      try {
        quit.add(decodeEventLog({ abi: poolAbi, eventName: 'Ragequit', data: l.data, topics: [...l.topics] as [Hex, Hex] }).args._label);
      } catch {
        return fail('STATE_UNAVAILABLE', 'undecodable Ragequit log');
      }
    }
  }
  const byPre = new Map<bigint, Deposit>();
  for (const log of logs) {
    const hit = decodeDeposit(log);
    const prev = byPre.get(hit.ev._precommitmentHash);
    const block = log.blockNumber ?? 0n;
    const prevBlock = prev?.log.blockNumber ?? 0n;
    if (prev === undefined || block < prevBlock || (block === prevBlock && log.logIndex < prev.log.logIndex)) byPre.set(hit.ev._precommitmentHash, hit);
  }
  return {
    async find(precommitment) {
      const hit = byPre.get(precommitment);
      if (hit !== undefined) return hit;
      // No log of the requested addresses: unused, or deposited by an address that was not asked for.
      return (await p.d.read(p.entrypoint, entrypointAbi, 'usedPrecommitments', [precommitment])) === true ? undefined : 'miss';
    },
    stateOf: (c) => Promise.resolve(quit.has(c.label) ? 'ragequit' : spent.has(c.nullifierHash) ? 'exited' : 'confirmed'),
  };
}

/**
 * The ASP's whole deposit list says which transaction to read; the receipt, the Entrypoint and the state tree say what
 * happened. A deposit the list lacks (or points to wrongly) is searched for in the logs, newest first.
 */
function historyLocator(p: PoolScan, history: readonly AspDeposit[]): Locator {
  const { d, scan, pool, head } = p;
  const listed = new Map(history.map((x) => [x.precommitment, x.txHash]));
  const isDepositOf = (log: LogLike, precommitment: bigint, allowMalformed = false): Deposit | undefined => {
    // The ASP chose the transaction: only an event of the pinned pool itself counts.
    if (log.address.toLowerCase() !== pool.toLowerCase() || log.topics[0]?.toLowerCase() !== DEPOSITED_TOPIC.toLowerCase()) return undefined;
    let hit: Deposit;
    if (allowMalformed) {
      try {
        hit = decodeDeposit(log);
      } catch {
        return undefined;
      }
    } else {
      hit = decodeDeposit(log);
    }
    return hit.ev._precommitmentHash === precommitment ? hit : undefined;
  };
  const wanted = (hit: Deposit): Deposit | undefined => {
    const block = hit.log.blockNumber ?? 0n;
    return p.mine.has(hit.ev._depositor.toLowerCase()) && block >= scan.fromBlock && block <= head ? hit : undefined;
  };
  const newestFirst = async (precommitment: bigint): Promise<Deposit | undefined> => {
    for (let to = head; to >= scan.fromBlock; to -= SCAN_CHUNK) {
      const from = to - SCAN_CHUNK + 1n > scan.fromBlock ? to - SCAN_CHUNK + 1n : scan.fromBlock;
      for (const depositor of p.mine) {
        for (const log of await depositLogs(p, depositor, from, to)) {
          const hit = isDepositOf(log, precommitment, false);
          if (hit !== undefined) return wanted(hit);
        }
      }
    }
    return undefined;
  };

  // One read of the state tree serves every note it contains.
  const cache: { listed?: readonly bigint[]; current?: readonly bigint[] } = {};
  const leaves = async (commitment: bigint, current: boolean): Promise<readonly bigint[]> => {
    const key = current ? 'current' : 'listed';
    const known = cache[key];
    if (known?.includes(commitment) === true) return known;
    const fresh = await d.stateLeaves(d.entry(), pool, p.scope, commitment, current);
    cache[key] = fresh;
    return fresh;
  };

  return {
    async find(precommitment) {
      const txHash = listed.get(precommitment);
      if (txHash !== undefined) {
        let txLogs: readonly LogLike[] = [];
        try {
          txLogs = await d.chain.getTransactionLogs(scan.chainId, txHash);
        } catch {
          // Pruned receipt or bad ASP txHash: fall through; usedPrecommitments below still fails closed on RPC outages.
          txLogs = [];
        }
        for (const log of txLogs) {
          const hit = isDepositOf(log, precommitment, true);
          if (hit !== undefined) return wanted(hit);
        }
      }
      if ((await d.read(p.entrypoint, entrypointAbi, 'usedPrecommitments', [precommitment])) !== true) return 'miss';
      return newestFirst(precommitment);
    },
    async stateOf(c) {
      // The change leaf is checked first: it settles `exited` without telling the RPC which nullifier is ours.
      const change = c.change();
      const seen = await leaves(c.commitment, false).catch(() => undefined);
      if (seen?.includes(change) === true) return 'exited';
      if (!(await d.isSpent(pool, c.nullifierHash))) return 'confirmed';
      // Spent without a change leaf is a ragequit only if the tree read is the latest one.
      return (await leaves(c.commitment, true)).includes(change) ? 'exited' : 'ragequit';
    },
  };
}

async function locator(p: PoolScan): Promise<Locator> {
  if (p.d.history !== undefined) {
    let history: readonly AspDeposit[] | undefined;
    try {
      history = await p.d.history.getDeposits(p.scan.chainId, p.scope);
    } catch {
      history = undefined; // the chain alone can still answer, on an RPC that serves the whole range
    }
    if (history !== undefined) return historyLocator(p, history);
  }
  return logLocator(p);
}

const inField = (v: bigint): boolean => v > 0n && v < SNARK_SCALAR_FIELD;

/** Rebuilds the notes of one seed from the pinned pools; see {@link Locator} for the two data paths. */
export async function* recoverPoolNotes(d: RecoveryDeps, seed: SecretBox, scan: ScanContext): AsyncGenerator<PoolNote> {
  assertChainAllowed(scan.chainId);
  if (typeof scan.fromBlock !== 'bigint' || scan.fromBlock < 0n) return fail('INVALID_INPUT', 'fromBlock must be non-negative');
  if (scan.toBlock !== undefined && (typeof scan.toBlock !== 'bigint' || scan.toBlock < scan.fromBlock)) {
    return fail('INVALID_INPUT', 'toBlock must be >= fromBlock');
  }
  const mine = new Set(scan.stealthAddresses.map((a) => assertNonZeroAddress(a, 'stealthAddress').toLowerCase()));
  const entry = d.entry();
  const head = scan.toBlock ?? (await scan.chain.getBlockNumber(scan.chainId));
  for (const [name, pool] of Object.entries(entry.contracts)) {
    if (!name.startsWith('pool:')) continue;
    const asset: AssetId = name === 'pool:native' ? 'native' : getAddress(name.slice(5));
    const entrypoint = entry.contracts['entrypoint'];
    if (entrypoint === undefined) return fail('MANIFEST_MISMATCH', 'manifest has no entrypoint');
    const scope = (await d.read(pool, poolAbi, 'SCOPE')) as bigint;
    assertFieldElement(scope, 'pool scope', 'STATE_UNAVAILABLE', true);
    const source = await locator({ d, scan, pool, entrypoint, scope, mine, head });
    let misses = 0;
    for (let i = 0; misses < GAP_LIMIT; i++) {
      const dep = withEntropy(seed, (e) => d.crypto.depositSecrets(e, scope, BigInt(i)));
      const hit = await source.find(dep.precommitment);
      if (hit === 'miss') {
        misses += 1;
        continue;
      }
      misses = 0;
      if (hit === undefined) {
        d.unverified?.(dep.precommitment);
        continue;
      }
      const { ev, log } = hit;
      const sane = inField(ev._value) && inField(ev._label) && inField(ev._commitment) && isAddress(ev._depositor, { strict: false });
      const c = sane ? commitmentOf(d.crypto, ev._value, ev._label, dep.nullifier, dep.secret) : undefined;
      if (c === undefined || c.hash !== ev._commitment) {
        d.unverified?.(dep.precommitment);
        continue;
      }
      const txHash = log.transactionHash;
      if (txHash === undefined) return fail('RECEIPT_INVALID', 'log without transaction hash');
      if (!Number.isSafeInteger(log.logIndex) || log.logIndex < 0) return fail('RECEIPT_INVALID', 'log with invalid index');
      const { note, change } = buildNote(d.crypto, seed, {
        noteId: computeNoteId('privacy-pools', scan.chainId, txHash, log.logIndex), chainId: scan.chainId, asset, entrypoint, pool, scope,
        index: i, value: ev._value, label: ev._label, nullifier: dep.nullifier, secret: dep.secret, depositor: ev._depositor,
        depositTx: txHash, depositBlock: log.blockNumber ?? 0n,
      });
      yield { ...note, state: await source.stateOf({ label: ev._label, commitment: c.hash, nullifierHash: c.nullifierHash, change }) };
    }
  }
}
