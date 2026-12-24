import { buildLimitsTree, ZERO_ADDRESS, type Address } from '@ghostpay/policy-scheme';
import { beforeEach, describe, expect, it } from 'vitest';
import { verifyPolicyDeployment } from './chain';
import { fakeChain, account, accountCalls, accountLog, DEPLOYMENT, deploymentCalls, limitRows, LOCAL_POLICY_PROFILE, ROUTER, SEPOLIA } from './fixtures.testutil';
import { fetchAccountEvents } from './guard';
import { installPolicyTestLocks, withdrawalChain } from './withdrawal.testutil';
import { readWithdrawalSnapshot } from './withdrawalState';

const a = account('acct-001');
const reqId = `0x${'ab'.repeat(32)}`;
const reqId2 = `0x${'cd'.repeat(32)}`;
const chain = {
  chainId: SEPOLIA, name: 'Sepolia', shortName: 'sep', nativeSymbol: 'ETH',
  nativeDecimals: 18 as const, finalityDepth: 2, blockTimeMs: 12_000,
  testnet: true, enabled: true, getLogsMaxRange: 500, explorerTxBase: 'https://sepolia.etherscan.io/tx/',
};

function makeAccountLog(acct: Address, eventName: string, args: Record<string, unknown>, block: number, logIndex: string) {
  const base = accountLog(acct, eventName, args, block);
  return { ...base, logIndex };
}

describe('AUD-P3-08: withdrawalState hex quantity comparison & guard event ordering', () => {
  beforeEach(() => {
    installPolicyTestLocks();
  });

  it('matches receipt blockNumber and logIndex numerically across non-canonical hex formatting', async () => {
    const log = makeAccountLog(a.accountAddress, 'WithdrawRequested', {
      id: reqId, token: ZERO_ADDRESS, amount: 10n ** 17n, executeAfter: 1_800_086_400n,
    }, 200, '0x0');
    const txHash = `0x${'ef'.repeat(32)}`;
    const logs = [{ ...log, transactionHash: txHash }];

    const depCalls = deploymentCalls();
    const inner = withdrawalChain(SEPOLIA, {
      head: 1000,
      code: new Set([...depCalls.code, a.accountAddress.toLowerCase()]),
      calls: { ...depCalls.calls, ...accountCalls(a) },
      balances: { [`native@${a.accountAddress.toLowerCase()}`]: 10n ** 18n },
      logs,
    });
    const baseClient = {
      ...inner,
      get chainId() { return inner.chainId; },
      request: async (method: string, params: readonly unknown[] = []) => {
        const res = await inner.request(method, params);
        if (method === 'eth_getTransactionReceipt' && params[0] === txHash && res !== null && typeof res === 'object') {
          return {
            ...(res as Record<string, unknown>),
            blockNumber: '0x000C8',
            logs: [{ ...log, transactionHash: txHash, logIndex: '0x00' }],
          };
        }
        return res;
      },
      blockNumber: () => inner.blockNumber(),
      getBlock: (n: Parameters<typeof inner.getBlock>[0]) => inner.getBlock(n),
      getLogs: (f: Parameters<typeof inner.getLogs>[0]) => inner.getLogs(f),
    };

    const deployment = await verifyPolicyDeployment(baseClient, chain, { factory: DEPLOYMENT.factory, router: ROUTER }, LOCAL_POLICY_PROFILE);
    const limits = limitRows(a).map((r) => ({ token: r.token as Address, limit: BigInt(r.limit), windowSeconds: BigInt(r.windowSeconds) }));
    const tree = buildLimitsTree(limits);

    const snap = await readWithdrawalSnapshot({
      client: baseClient,
      chain,
      deployment,
      account: a.accountAddress,
      owner: a.ownerAddress,
      record: {
        metaAddress: a.metaAddress,
        policyHash: a.policyHash,
        policy: {
          destination: a.policy.destination,
          delaySeconds: BigInt(a.policy.delaySeconds),
          limitsRoot: tree.root,
        },
        limits,
        tree,
      },
      token: ZERO_ADDRESS,
      knownIds: new Set([reqId]),
      assertCurrent: () => {},
    });

    expect(snap.requests).toHaveLength(1);
    expect(snap.requests[0]!.id).toBe(reqId);
  });

  it('sorts fetchAccountEvents by ascending (blockNumber, numeric logIndex)', async () => {
    const l1 = makeAccountLog(a.accountAddress, 'WithdrawRequested', {
      id: reqId, token: ZERO_ADDRESS, amount: 1n, executeAfter: 10n,
    }, 200, '0x0a'); // index 10
    const l2 = makeAccountLog(a.accountAddress, 'WithdrawRequested', {
      id: reqId2, token: ZERO_ADDRESS, amount: 2n, executeAfter: 20n,
    }, 200, '0x2'); // index 2
    const l3 = makeAccountLog(a.accountAddress, 'WithdrawCancelled', {
      id: reqId2,
    }, 199, '0x0'); // earlier block 199

    const client = fakeChain(SEPOLIA, {
      head: 205,
      logs: [l1, l2, l3],
    });

    const { events, complete } = await fetchAccountEvents(client, chain, a.accountAddress, 190n, 205n);
    expect(complete).toBe(true);
    expect(events.map((e) => `${e.block.toString()}:${e.kind}:${e.id}`)).toEqual([
      `199:WithdrawCancelled:${reqId2}`,
      `200:WithdrawRequested:${reqId2}`,
      `200:WithdrawRequested:${reqId}`,
    ]);
  });
});
