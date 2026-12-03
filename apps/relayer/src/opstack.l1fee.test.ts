/**
 * OP Stack L1 data fee (Base Sepolia, OP Sepolia) is part of what a relayed sweep costs (bug hunt round 2, R2-5).
 * Production wiring (buildRelayer + the viem ChainClient) runs against a scripted Base Sepolia JSON-RPC node that, like a
 * real OP Stack node, reports the L1 fee in the GasPriceOracle predeploy and in every receipt (`l1Fee`).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createPublicClient, createWalletClient, custom, defineChain, keccak256, toFunctionSelector, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { buildSweepTypedData, findChain } from '@ghostpay/chain-adapters';
import { createViemChainClient } from './chain.js';
import { createLogger } from './log.js';
import { buildRelayer, type Relayer } from './runtime.js';
import { RelayerError } from './errors.js';
import { DEST, NOW_MS, NOW_SEC, OWNER, OWNER_KEY, SWEEP_CONTRACT, testConfig } from './harness.testutil.js';

const BASE_SEPOLIA = 84532;
const USDC: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000f';
const GAS_PRICE = 1_000_000n; // 0.001 gwei
const GAS_USED = 150_000n;
const HOT_KEY = new Uint8Array(32).fill(3);
const SEL = {
  getL1Fee: toFunctionSelector('getL1Fee(bytes)'),
  getL1FeeUpperBound: toFunctionSelector('getL1FeeUpperBound(uint256)'),
  getOperatorFee: toFunctionSelector('getOperatorFee(uint256)'),
};
const word = (v: bigint): Hex => toHex(v, { size: 32 });
const H32: Hex = `0x${'cd'.repeat(32)}`;

interface Node {
  /** L1 data fee the node charges (oracle answer and receipt `l1Fee`), wei. */
  l1Fee: bigint;
  status: '0x1' | '0x0';
  readonly raw: Hex[];
  /** When true the oracle calls revert (an unreadable fee). */
  oracleDown?: boolean;
  /** When true receipts omit `l1Fee`. */
  noReceiptL1Fee?: boolean;
}

function opStackClient(node: Node) {
  const account = privateKeyToAccount(toHex(HOT_KEY));
  const chain = defineChain({
    id: BASE_SEPOLIA, name: 'Base Sepolia', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: ['http://unused.invalid'] } },
  });
  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    await Promise.resolve();
    const p = Array.isArray(params) ? (params as unknown[]) : [];
    switch (method) {
      case 'eth_chainId': return toHex(BASE_SEPOLIA);
      case 'eth_blockNumber': return '0x10';
      case 'eth_gasPrice': return toHex(GAS_PRICE);
      case 'eth_getBalance': return toHex(10n ** 18n);
      case 'eth_getTransactionCount': return toHex(7 + node.raw.length);
      case 'eth_estimateGas': return toHex(GAS_USED);
      case 'eth_call': {
        const { to, data = '0x' } = (p[0] ?? {}) as { to?: string; data?: string };
        if (to?.toLowerCase() === GAS_PRICE_ORACLE) {
          if (node.oracleDown === true) throw new Error('oracle unreachable');
          if (data.startsWith(SEL.getL1Fee) || data.startsWith(SEL.getL1FeeUpperBound)) return word(node.l1Fee);
          if (data.startsWith(SEL.getOperatorFee)) return word(0n);
          throw new Error('unmodelled GasPriceOracle call');
        }
        if (data.startsWith('0x70a08231') || data.startsWith('0xdd62ed3e')) return word(10n ** 30n); // balanceOf, allowance
        return word(0n); // nonceUsed false; sweep simulation returns nothing
      }
      case 'eth_sendRawTransaction': {
        const raw = p[0] as Hex;
        node.raw.push(raw);
        return keccak256(raw);
      }
      case 'eth_getTransactionReceipt': {
        const hash = String(p[0]).toLowerCase();
        if (!node.raw.some((r) => keccak256(r) === hash)) return null;
        // What an OP Stack node returns: execution gas plus the L1 data fee actually charged to the sender.
        return {
          blockHash: H32, blockNumber: '0x10', contractAddress: null, cumulativeGasUsed: toHex(GAS_USED),
          effectiveGasPrice: toHex(GAS_PRICE), from: account.address, gasUsed: toHex(GAS_USED), logs: [],
          logsBloom: `0x${'00'.repeat(256)}`, status: node.status, to: SWEEP_CONTRACT, transactionHash: hash,
          transactionIndex: '0x1', type: '0x0',
          ...(node.noReceiptL1Fee === true ? {} : { l1Fee: toHex(node.l1Fee), l1GasPrice: toHex(20_000_000_000n), l1GasUsed: toHex(6_400n), l1FeeScalar: null }),
        };
      }
      case 'eth_fillTransaction':
        throw Object.assign(new Error('the method eth_fillTransaction does not exist'), { code: -32601 });
      case 'eth_getBlockByNumber':
        return {
          number: '0x10', hash: H32, parentHash: H32, nonce: '0x0000000000000000', sha3Uncles: H32, logsBloom: `0x${'00'.repeat(256)}`,
          transactionsRoot: H32, stateRoot: H32, receiptsRoot: H32, miner: account.address, difficulty: '0x0', totalDifficulty: '0x0',
          extraData: '0x', size: '0x1', gasLimit: '0x1c9c380', gasUsed: '0x0', timestamp: '0x1', transactions: [], uncles: [], baseFeePerGas: '0x1',
        };
      default: throw new Error(`unexpected ${method}`);
    }
  };
  const transport = custom({ request: request as never }, { retryCount: 0 });
  const publicClient = createPublicClient({ chain, transport });
  const walletClient = createWalletClient({ chain, transport, account });
  return createViemChainClient({ publicClient, walletClient, account, chain, receiptPollMs: 5 });
}

let running: Relayer | undefined;
afterEach(async () => {
  await running?.server.close();
  running?.dispose();
  running = undefined;
});

async function startBaseSepolia(node: Node): Promise<{ relayer: Relayer; url: string }> {
  const base = testConfig();
  const chain = {
    ...(base.chains[0] as NonNullable<(typeof base.chains)[0]>),
    chainId: BASE_SEPOLIA,
    name: 'Base Sepolia',
    tokens: [{ address: USDC, symbol: 'USDC', decimals: 6, permit: true, usdStable: true }],
    nativeUsdMicro: 3_000_000_000n, // 3000 USD per ETH
    gasUnits: { sweep: 150_000n, sweepWithPermit: 200_000n },
    maxGasLimit: 500_000n,
    maxGasPriceWei: 5_000_000_000n,
    dailyBudgetWei: 5n * 10n ** 16n,
    minBalanceWei: 10n ** 16n,
  };
  const clock = { ms: NOW_MS };
  const relayer = await buildRelayer({
    config: testConfig({ chains: [chain] as never }),
    hotKey: HOT_KEY,
    quoteSecret: new Uint8Array(32).fill(9),
    logger: createLogger(() => undefined, () => clock.ms),
    clients: new Map([[BASE_SEPOLIA, opStackClient(node)]]),
    now: () => clock.ms,
  });
  running = relayer;
  const addr = await relayer.server.listen();
  return { relayer, url: `http://127.0.0.1:${String(addr.port)}` };
}

/** Quotes, signs and submits one sweep. Returns the refusal code, or 'broadcast'. */
async function quoteAndSweep(r: { relayer: Relayer; url: string }, amount: bigint, nonce: bigint): Promise<string> {
  let quote;
  try {
    quote = await r.relayer.service.quote({ chainId: BASE_SEPOLIA, token: USDC, owner: OWNER, destination: DEST, amount });
  } catch (e) {
    if (e instanceof RelayerError) return e.code;
    throw e;
  }
  const fee = BigInt(quote.fee);
  const deadline = BigInt(NOW_SEC + 600);
  const order = { token: USDC, owner: OWNER, destination: DEST, feeTo: quote.feeTo, amount, fee, deadline, nonce };
  const td = buildSweepTypedData(BASE_SEPOLIA, SWEEP_CONTRACT, order);
  const sweepSig = await privateKeyToAccount(OWNER_KEY).signTypedData({ domain: td.domain, types: td.types, primaryType: td.primaryType, message: td.message });
  const res = await fetch(`${r.url}/v1/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chainId: BASE_SEPOLIA,
      sweep: { token: USDC, owner: OWNER, destination: DEST, feeTo: quote.feeTo, amount: amount.toString(), fee: fee.toString(), deadline: deadline.toString(), nonce: nonce.toString() },
      sweepSig,
      quoteToken: quote.quoteToken,
    }),
  });
  const json = (await res.json()) as { error?: { code: string } };
  return res.status === 200 ? 'broadcast' : (json.error?.code ?? String(res.status));
}

async function receiptsSettled(relayer: Relayer, n: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if ((relayer.metrics.stats().counters['relayer_sweep_receipts_total'] ?? 0) >= n) return;
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error('receipt not settled');
}

describe('OP Stack L1 data fee is part of what a relayed sweep costs (R2-5)', () => {
  it('Base Sepolia is an OP Stack chain (premise)', () => {
    expect(findChain(BASE_SEPOLIA)?.opStack).toBe(true);
  });

  it('does not relay a sweep whose L1 data fee alone exceeds the highest fee the policy allows (DEVIATIONS #4)', async () => {
    // Control: same node, no L1 fee -> the 1 USDC sweep is relayed (the setup works end to end).
    const controlNode: Node = { l1Fee: 0n, status: '0x1', raw: [] };
    const control = await startBaseSepolia(controlNode);
    expect(await quoteAndSweep(control, 1_000_000n, 1n)).toBe('broadcast');
    expect(controlNode.raw).toHaveLength(1);
    await running?.server.close();
    running?.dispose();
    running = undefined;

    // L1 data fee 2e13 wei = 0.06 USD at 3000 USD/ETH, above the 300 bps cap of a 1 USDC sweep (0.03 USDC): no fee the
    // relayer may charge covers it, so it must refuse (amount_too_small at quote or fee_below_gas_cost in the lane).
    const node: Node = { l1Fee: 20_000_000_000_000n, status: '0x1', raw: [] };
    const r = await startBaseSepolia(node);
    const outcome = await quoteAndSweep(r, 1_000_000n, 2n);
    expect({ outcome, broadcastCount: node.raw.length }).toEqual({
      outcome: expect.stringMatching(/^(amount_too_small|fee_below_gas_cost)$/) as unknown,
      broadcastCount: 0,
    });
  });

  it('charges the receipt L1 fee to spend metrics, the daily budget and the loss budget', async () => {
    const L1 = 300_000_000_000n; // 3e11 wei: twice the L2 execution cost (150k gas x 0.001 gwei)
    const node: Node = { l1Fee: L1, status: '0x1', raw: [] };
    const r = await startBaseSepolia(node);
    const realCost = GAS_USED * GAS_PRICE + L1; // what the hot key actually paid per transaction

    // A 100 USDC sweep: its 0.5 USDC fee covers L2 + L1 many times over, so it is relayed with or without the fix.
    expect(await quoteAndSweep(r, 100_000_000n, 11n)).toBe('broadcast');
    await receiptsSettled(r.relayer, 1);
    const afterSuccess = r.relayer.metrics.stats();
    const budgetUsed = afterSuccess.gauges.find((g) => g.name === 'relayer_daily_budget_used_wei')?.value ?? -1;

    // Owner drains first: mined revert. The L1 data fee is still charged on a reverted OP Stack transaction.
    node.status = '0x0';
    expect(await quoteAndSweep(r, 100_000_000n, 12n)).toBe('broadcast');
    await receiptsSettled(r.relayer, 2);
    const afterRevert = r.relayer.metrics.stats();

    expect.soft(afterSuccess.integerCounters['relayer_gas_spent_wei_total'], 'gas spent after one success').toBe(realCost.toString());
    expect.soft(budgetUsed >= Number(realCost), `daily budget used ${String(budgetUsed)} must cover real spend ${realCost.toString()}`).toBe(true);
    expect.soft(afterRevert.integerCounters['relayer_loss_wei_total'], 'loss charged for the mined revert').toBe(realCost.toString());
    expect.soft(afterRevert.integerCounters['relayer_gas_spent_wei_total'], 'gas spent after both').toBe((2n * realCost).toString());
  });

  it('fails closed when the L1 fee cannot be read: it quotes and sends nothing', async () => {
    const node: Node = { l1Fee: 1n, status: '0x1', raw: [], oracleDown: true };
    const r = await startBaseSepolia(node);
    const outcome = await quoteAndSweep(r, 100_000_000n, 21n);
    expect({ outcome, broadcastCount: node.raw.length }).toEqual({ outcome: expect.not.stringMatching(/^broadcast$/) as unknown, broadcastCount: 0 });
  });

  it('keeps the whole reservation when a receipt on an OP Stack chain carries no L1 fee', async () => {
    const node: Node = { l1Fee: 300_000_000_000n, status: '0x1', raw: [], noReceiptL1Fee: true };
    const r = await startBaseSepolia(node);
    expect(await quoteAndSweep(r, 100_000_000n, 31n)).toBe('broadcast');
    await receiptsSettled(r.relayer, 1);
    const stats = r.relayer.metrics.stats();
    const used = stats.gauges.find((g) => g.name === 'relayer_daily_budget_used_wei')?.value ?? -1;
    // Unknown actual fee: nothing is handed back, so the budget stays above what execution gas alone would leave.
    expect(used).toBeGreaterThan(Number(GAS_USED * GAS_PRICE));
  });
});
