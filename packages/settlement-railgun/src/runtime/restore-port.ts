import {
  MAX_LOG_RANGE_BLOCKS, NULLIFIED_TOPIC, SHIELD_TOPIC, decodeNullifiedLog, decodeShieldLog, readLogs, readNullifierSpent, readReceipt, readTransaction, rpc,
} from '../chain.js';
import type { ChainLog, ChainReader } from '../port.js';
import { recoveryFail, type RailgunRestorePort } from '../recovery/index.js';
import type { Hex } from '../util.js';
import type { RuntimeClient } from './client.js';
import { RailgunRuntimeError } from './protocol.js';

/** Most log windows of {@link MAX_LOG_RANGE_BLOCKS} blocks one search reads. */
const MAX_WINDOWS = 10n;
const failed = (what: string): never => recoveryFail('CHAIN_READ_FAILED', what);

/**
 * Restore port over the isolated runtime. The runtime only derives the address, reports its own state and scans. Head,
 * nullifiers, receipts and shields come from `reader`, never from the worker, so a lying runtime cannot make a payment
 * look settled or unsent.
 *
 * The app imports the wallet with the creation block of the scan plan before it restores. After a scan that was
 * interrupted the runtime may be stopped. Wait until the attempt has rejected, because it still finishes its last write,
 * then start the runtime and load the wallet again before the next attempt.
 *
 * @param o.mnemonic A fresh copy of the words the user entered, as UTF-8. It is transferred to the worker or wiped.
 */
export function createRuntimeRestorePort(o: {
  readonly client: RuntimeClient; readonly reader: ChainReader; readonly proxy: Hex; readonly mnemonic: () => Uint8Array<ArrayBuffer>;
}): RailgunRestorePort {
  const { client, reader, proxy } = o;

  const onChain = async (chainId: number): Promise<void> => {
    if ((await rpc(() => reader.getChainId())) !== chainId) failed('chain reader is on another chain');
  };
  const head = (): Promise<bigint> => rpc(() => reader.getBlockNumber());

  /**
   * First proxy log from `from` that `match` accepts. A log that was found is evidence on its own; `null` means that
   * every block up to the head was read.
   */
  async function findLog(topic: Hex, from: bigint, match: (l: ChainLog) => boolean): Promise<ChainLog | null> {
    const last = await head();
    if (last < from) return failed('chain head is below the start of the search');
    const end = from + MAX_LOG_RANGE_BLOCKS * MAX_WINDOWS - 1n;
    let complete = last <= end;
    for (let a = from; a <= last && a <= end; a += MAX_LOG_RANGE_BLOCKS) {
      const b = a + MAX_LOG_RANGE_BLOCKS - 1n;
      const r = await readLogs(reader, proxy, a, b < last ? b : last, topic, match);
      if (r.logs[0] !== undefined) return r.logs[0];
      complete &&= r.complete;
    }
    return complete ? null : failed('log search is incomplete');
  }

  return {
    deriveRailgunAddress: () => client.wallet.derive(o.mnemonic()),
    readLocalState: (chainId) => client.localState(chainId),
    headBlock: async (chainId) => {
      await onChain(chainId);
      return Number(await head());
    },
    scan: async (chainId, fromBlock, checkpoint) => {
      try {
        return await client.scan(chainId, fromBlock, checkpoint);
      } catch (e) {
        if (e instanceof RailgunRuntimeError && e.code === 'wallet-mismatch') return recoveryFail('SCAN_INCOMPLETE', 'the engine wallet was created after the scan start', 'scan-starts-too-late');
        throw e;
      }
    },
    nullifierStatus: async (chainId, treeNumber, nullifier) => {
      await onChain(chainId);
      const own = nullifier.toLowerCase() as Hex;
      if (!(await readNullifierSpent(reader, proxy, BigInt(treeNumber), own))) return { spent: false };
      const l = await findLog(NULLIFIED_TOPIC, 0n, (x) => {
        const n = decodeNullifiedLog(x);
        return n !== null && n.tree === treeNumber && n.nullifiers.includes(own);
      });
      return l === null ? failed('spent nullifier without an event') : { spent: true, blockNumber: Number(l.blockNumber), txHash: l.transactionHash };
    },
    receipt: async (chainId, txHash) => {
      await onChain(chainId);
      const hash = txHash.toLowerCase() as Hex;
      const r = await readReceipt(reader, hash);
      if (r === null) return { status: 'not-found' };
      const tx = await readTransaction(reader, hash);
      if (r.transactionHash !== hash || tx?.hash !== hash) return failed('receipt and transaction do not belong together');
      return { status: r.status, blockNumber: Number(r.blockNumber), to: r.to, input: tx.input, logs: r.logs };
    },
    findShieldTransaction: async (chainId, npk, fromBlock) => {
      await onChain(chainId);
      const own = npk.toLowerCase();
      const l = await findLog(SHIELD_TOPIC, BigInt(fromBlock), (x) => decodeShieldLog(x)?.some((n) => n.npk === own) === true);
      return l?.transactionHash ?? null;
    },
  };
}
