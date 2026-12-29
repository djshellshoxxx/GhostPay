// Local fee controls adapted from Claude's ec9b0f9c2 and af949058e. Measure Anvil independently of the app and oracle.
import { expect, it } from 'vitest';
import { toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { KEYS, erc20AnvilAvailable, erc20AnvilRequired, startLocalChain } from './erc20Anvil.testutil';

const L1_BLOCK = '0x4200000000000000000000000000000000000015';
const BASE_FEE_SLOT = toHex(1n, { size: 32 });
const HIGH_BASE_FEE = 100n * 10n ** 9n;

it('anvil is present when REQUIRE_ANVIL=1', () => {
  if (erc20AnvilRequired) expect(erc20AnvilAvailable, 'REQUIRE_ANVIL=1 needs anvil and packages/contracts/out').toBe(true);
});

it.skipIf(!erc20AnvilAvailable)('OP Anvil charges an L1 fee above gas and refuses the same gas-only funding at 100 gwei', async () => {
  const chain = await startLocalChain({ chainId: 84532, fund: [] });
  try {
    await chain.automine(false);
    const payer = privateKeyToAccount(KEYS.payer);
    const to = privateKeyToAccount(KEYS.payer2).address;
    const gas = 21_000n;
    const value = 1n;
    const gasPrice = BigInt(await chain.raw('eth_gasPrice') as Hex);
    const maxFeePerGas = 2n * gasPrice;
    const gasOnly = value + gas * maxFeePerGas;
    const raw = await payer.signTransaction({
      type: 'eip1559', chainId: chain.chainId, nonce: 0, gas, maxFeePerGas, maxPriorityFeePerGas: gasPrice / 10n, to, value,
    });
    const submit = async (): Promise<string> => {
      const hash = await chain.raw('eth_sendRawTransaction', [raw]);
      if (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(hash)) throw new Error('Missing or invalid transaction hash');
      return hash;
    };
    const baseFee = async (): Promise<bigint> => BigInt(await chain.raw('eth_getStorageAt', [L1_BLOCK, BASE_FEE_SLOT, 'latest']) as Hex);
    const balancesAndNonce = async () => ({
      sender: await chain.ethBalance(payer.address),
      recipient: await chain.ethBalance(to),
      nonce: await chain.nonce(payer.address),
    });
    await chain.setBalance(payer.address, gasOnly);
    const initial = await balancesAndNonce();
    expect(initial.sender).toBe(gasOnly);
    expect(initial.nonce).toBe(0);

    // Rewind each successful inclusion so all three trials use the exact same transaction and starting block.
    const measure = async (funding: bigint) => {
      const snapshot = await chain.raw('evm_snapshot');
      await chain.setBalance(payer.address, funding);
      const before = await chain.ethBalance(payer.address);
      expect(before).toBe(funding);
      const hash = await submit();
      await chain.mine(1);
      const receipt = await chain.raw('eth_getTransactionReceipt', [hash]) as { status: Hex; gasUsed: Hex; effectiveGasPrice: Hex } | null;
      if (receipt === null) throw new Error('Funded transfer was not included');
      expect(receipt.status).toBe('0x1');
      expect(BigInt(receipt.gasUsed)).toBe(gas);
      const after = await balancesAndNonce();
      expect(after.recipient).toBe(initial.recipient + value);
      expect(after.nonce).toBe(1);
      const gasPaid = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
      const l1Charge = before - after.sender - value - gasPaid;
      expect(await chain.raw('evm_revert', [snapshot])).toBe(true);
      expect(await chain.raw('eth_getTransactionReceipt', [hash])).toBeNull();
      return { hash, gasPaid, l1Charge };
    };

    expect(await baseFee()).toBe(0n);
    const zero = await measure(gasOnly);
    expect(zero.l1Charge).toBe(0n);
    await chain.raw('anvil_setStorageAt', [L1_BLOCK, BASE_FEE_SLOT, toHex(HIGH_BASE_FEE, { size: 32 })]);
    const paid = await measure(gasOnly + 10n ** 18n);
    expect(paid.hash).toBe(zero.hash);
    expect(paid.l1Charge).toBeGreaterThan(0n);
    expect(value + paid.gasPaid + paid.l1Charge).toBeGreaterThan(gasOnly);

    // Anvil can refuse at submission or discard the underfunded transaction when mining.
    expect(await balancesAndNonce()).toEqual(initial);
    expect(await baseFee()).toBe(HIGH_BASE_FEE);
    let hash: string | undefined;
    try {
      hash = await submit();
    } catch (error) {
      if (!(error instanceof Error && /^anvil eth_sendRawTransaction: insufficient funds\b/i.test(error.message))) throw error;
    }
    if (hash !== undefined) {
      expect(hash).toBe(zero.hash);
      await chain.mine(1);
      expect(await chain.raw('eth_getTransactionReceipt', [hash])).toBeNull();
    }
    expect(await balancesAndNonce()).toEqual(initial);
    expect(await chain.nonce(payer.address, 'pending')).toBe(initial.nonce);
  } finally {
    chain.stop();
  }
}, 120_000);
