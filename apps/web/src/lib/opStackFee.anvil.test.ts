// Consistency of the local OP Stack devnet (W-E finding, beta row 9): the GasPriceOracle the anvil-backed suites stub
// must quote at least the L1 data fee the node actually deducts. Otherwise the app's 2x fee reserve can hide wrong fee
// math. Measured: balance delta - gasUsed * effectiveGasPrice - value, for a plain native transfer.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeFunctionData, getAddress, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { KEYS, erc20AnvilAvailable, erc20AnvilRequired, startLocalChain, type LocalChain } from './erc20Anvil.testutil';
import { OP_STACK_FEE_RESERVE_MULTIPLIER, OP_STACK_GAS_PRICE_ORACLE, sweepFeeFields, sweepFeeReserve } from './opStackFee';

const oracleAbi = parseAbi(['function getL1Fee(bytes _data) view returns (uint256)']);
const TO = getAddress('0x000000000000000000000000000000000000dEaD');

it('anvil is present when REQUIRE_ANVIL=1', () => {
  if (erc20AnvilRequired) expect(erc20AnvilAvailable, 'REQUIRE_ANVIL=1 needs anvil and packages/contracts/out (run forge build)').toBe(true);
});

describe.skipIf(!erc20AnvilAvailable)('local OP Stack devnet: stubbed fee oracle versus the fee the node charges', () => {
  let chain: LocalChain;
  beforeAll(async () => { chain = await startLocalChain(); }, 120_000);
  afterAll(() => { chain?.stop(); });

  it('the oracle quote bounds the L1 fee anvil deducts for a plain transfer (chain 84532)', async () => {
    expect(chain.chainId).toBe(84532);
    expect(chain.chain.opStack).toBe(true);
    const from = privateKeyToAccount(KEYS.payer).address;
    const gasPrice = BigInt(await chain.raw('eth_gasPrice') as Hex);
    const fields = { chainId: chain.chainId, nonce: await chain.nonce(from), ...sweepFeeFields(gasPrice), gas: 21_000n, to: TO, value: 1n, data: '0x' as Hex };
    const reserve = await sweepFeeReserve(chain.rpc, fields);
    const quoted = BigInt(await chain.raw('eth_call', [{ to: OP_STACK_GAS_PRICE_ORACLE, data: encodeFunctionData({ abi: oracleAbi, functionName: 'getL1Fee', args: ['0x'] }) }, 'latest']) as Hex);

    const before = await chain.ethBalance(from);
    const hash = await chain.send(KEYS.payer, { to: TO, value: 1n, gas: 21_000n });
    type Receipt = { gasUsed: Hex; effectiveGasPrice: Hex; status: Hex } | null;
    let receipt: Receipt = null;
    for (let i = 0; i < 100 && receipt === null; i++) {
      receipt = await chain.raw('eth_getTransactionReceipt', [hash]) as Receipt;
      if (receipt === null) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (receipt === null) throw new Error('transfer was not mined');
    expect(receipt.status).toBe('0x1');
    const after = await chain.ethBalance(from);
    const charged = before - after - BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice) - 1n;

    expect(charged).toBeGreaterThanOrEqual(0n);
    // The stub's quote must not understate what the node takes; the app reserves twice the quote.
    expect(quoted).toBeGreaterThanOrEqual(charged);
    expect(reserve).toBeGreaterThanOrEqual(charged * OP_STACK_FEE_RESERVE_MULTIPLIER);
  });
});
