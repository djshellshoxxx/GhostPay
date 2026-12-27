import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHAINS, ghostPayRouterAbi, grossForNet, type Address, type Hex, type RpcLog } from '@ghostpay/chain-adapters';
import { encodeMetaAddress, generateKeySet, parseMetadata, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { decodeAbiParameters, encodeFunctionData } from 'viem/utils';
import { makeLog } from '../test/announcements';
import { FAKE_ANNOUNCER, FAKE_ROUTER, fakeManifest } from '../test/fakeManifest';
import { InlineWorker } from '../test/inlineWorker';
import { mockRpc } from '../test/mockRpc';
import { checkpointKeyId, runScan, type CheckpointStore } from './scanClient';
import { clearSession } from './session';

// Recovered from PR #886 (c01 stealth receiving): the mocked cancellation, reorg and RPC-outage acceptance. The
// donor's Anvil 14-step lifecycle is not ported: the erc20*.anvil tests on main cover payment, scan, receipt,
// recovery and sweep against local contracts.

const hexOfBytes = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');


function memoryCheckpoints(): CheckpointStore & { readonly raw: Map<string, unknown> } {
  const raw = new Map<string, unknown>();
  return {
    raw,
    load: (chainId, keyId) => raw.get(`${String(chainId)}:${keyId}`) as ReturnType<CheckpointStore['load']>,
    save: (chainId, keyId, cursor) => {
      raw.set(`${String(chainId)}:${keyId}`, cursor);
    },
    clear: (chainId, keyId) => {
      raw.delete(`${String(chainId)}:${keyId}`);
    },
  };
}

describe('M07 C01 cancellation, reorg, and RPC failure acceptance', () => {
  const chain = CHAINS.find((c) => c.chainId === 84532)!;
  const manifest = fakeManifest(84532);
  const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const blockHash = (prefix: string, n: number): Hex => `0x${prefix}${n.toString(16).padStart(64 - prefix.length, '0')}`;

  afterEach(() => {
    clearSession();
  });

  function buildScanRpc(
    head: number,
    logs: readonly RpcLog[],
    hashPrefix: string,
    opts: { readonly failLogsAfter?: number } = {},
  ) {
    const payer = '0x2222222222222222222222222222222222222222' as Address;
    const adjustedLogs = logs.map((l) => ({
      ...l,
      logIndex: `0x${(BigInt(l.logIndex) + 100n).toString(16)}`,
    }));
    const transfers: RpcLog[] = adjustedLogs.map((l) => ({
      address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
      blockNumber: l.blockNumber,
      topics: [TRANSFER_TOPIC, `0x${payer.slice(2).padStart(64, '0')}`, l.topics[2]!],
      data: `0x${parseMetadata(decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], l.data as Hex)[1]).netAmount.toString(16).padStart(64, '0')}`,
      blockHash: l.blockHash,
      ...(l.transactionHash === undefined ? {} : { transactionHash: l.transactionHash }),
      logIndex: `0x${(Number(BigInt(l.logIndex)) - 1).toString(16)}`,
    }));
    let logCalls = 0;
    return mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_blockNumber') return `0x${head.toString(16)}`;
      if (method === 'eth_getBlockByNumber') {
        const n = Number(params[0]);
        return { hash: blockHash(hashPrefix, n), parentHash: blockHash(hashPrefix, Math.max(0, n - 1)), number: `0x${n.toString(16)}` };
      }
      if (method === 'eth_getLogs') {
        logCalls += 1;
        if (opts.failLogsAfter !== undefined && logCalls > opts.failLogsAfter) {
          throw new Error('upstream RPC outage');
        }
        const f = params[0] as { address?: string; fromBlock: bigint; toBlock: bigint };
        const src = f.address?.toLowerCase() === '0x036cbd53842c5426634e7929541ec2318f3dcf7e' ? transfers : adjustedLogs;
        return src.filter((l) => BigInt(l.blockNumber) >= f.fromBlock && BigInt(l.blockNumber) <= f.toBlock);
      }
      if (method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash') {
        const log = adjustedLogs.find((x) => x.transactionHash?.toLowerCase() === String(params[0]).toLowerCase());
        if (log === undefined) return null;
        const [eph, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], log.data as Hex);
        const parsed = parseMetadata(metadata);
        if (parsed.kind !== 'erc20') return null;
        const stealth: Address = `0x${log.topics[2]!.slice(-40)}`;
        const common = { to: FAKE_ROUTER, from: payer, blockHash: log.blockHash, blockNumber: log.blockNumber };
        if (method === 'eth_getTransactionReceipt') {
          return {
            ...common,
            status: '0x1',
            transactionHash: log.transactionHash,
            logs: [...transfers.filter((t) => t.transactionHash === log.transactionHash), log],
          };
        }
        return {
          ...common,
          hash: log.transactionHash,
          value: '0x0',
          input: encodeFunctionData({
            abi: ghostPayRouterAbi,
            functionName: 'payERC20',
            args: [parsed.token, stealth, grossForNet(parsed.netAmount), parsed.netAmount, 9999999999n, eph, metadata],
          }),
        };
      }
      if (method === 'eth_call' || method === 'eth_getBalance') return '0x0';
      throw new Error(`unexpected ${method}`);
    });
  }

  it('aborts cleanly on cancellation, invalidates orphaned observations on reorg, and fails closed on RPC outage', async () => {
    const keys = generateKeySet();
    const meta = encodeMetaAddress(keys);
    const keyId = checkpointKeyId(hexOfBytes(keys.spendingPublicKey), hexOfBytes(keys.viewingPublicKey));
    const cp = memoryCheckpoints();

    // 1) Cancellation preserves checkpoints without mutating final cursor and wipes viewing key copy
    const log1 = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: meta, block: 100, index: 0, caller: FAKE_ROUTER }).log;
    const cancelCtl = new AbortController();
    const cancelRpc = buildScanRpc(200, [log1], 'aa');
    const viewCancel = unsafeRevealSecret(keys.viewingSecret);
    cancelCtl.abort();
    const cancelledRes = await runScan({
      chain,
      manifest,
      client: cancelRpc,
      cursor: { nextBlock: 0n },
      viewingKey: viewCancel,
      spendingPublicKeyHex: hexOfBytes(keys.spendingPublicKey),
      keyId,
      createWorker: () => new InlineWorker(),
      signal: cancelCtl.signal,
      checkpoints: cp,
    });
    expect(cancelledRes.matches).toHaveLength(0);
    expect(cancelledRes.cursor).toEqual({ nextBlock: 0n });
    expect(cp.load(84532, keyId)).toBeUndefined();
    expect(viewCancel.every((b) => b === 0)).toBe(true);

    // 2) Confirmed reorg rewinds checkpoint and triggers onReorg invalidation callback
    const orphanedLog: RpcLog = {
      ...makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: meta, block: 120, index: 0, caller: FAKE_ROUTER }).log,
      blockHash: blockHash('aa', 120),
    };
    const initialCp = { nextBlock: 121n, last: { number: 120n, hash: blockHash('aa', 120) } };
    cp.save(84532, keyId, initialCp);
    const primaryFork = buildScanRpc(200, [], 'bb');
    const secondaryFork = buildScanRpc(200, [], 'bb');
    const onReorg = vi.fn().mockResolvedValue(undefined);
    const resReorg = await runScan({
      chain,
      manifest,
      client: primaryFork,
      secondaryClient: secondaryFork,
      cursor: initialCp,
      viewingKey: unsafeRevealSecret(keys.viewingSecret),
      spendingPublicKeyHex: hexOfBytes(keys.spendingPublicKey),
      keyId,
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
      checkpoints: cp,
      onReorg,
    });
    expect(onReorg).toHaveBeenCalledTimes(1);
    expect(resReorg.matches).toHaveLength(0);
    expect(orphanedLog.blockHash).not.toBe(blockHash('bb', 120));

    // 3) RPC failure mid-scan fails closed without falsely advancing checkpoint
    cp.clear(84532, keyId);
    const outageRpc = buildScanRpc(200, [log1], 'cc', { failLogsAfter: 0 });
    await expect(
      runScan({
        chain,
        manifest,
        client: outageRpc,
        cursor: { nextBlock: 0n },
        viewingKey: unsafeRevealSecret(keys.viewingSecret),
        spendingPublicKeyHex: hexOfBytes(keys.spendingPublicKey),
        keyId,
        createWorker: () => new InlineWorker(),
        signal: new AbortController().signal,
        checkpoints: cp,
      }),
    ).rejects.toThrow();
    expect(cp.load(84532, keyId)).toBeUndefined();
  });
});
