import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Address, Hex } from '@ghostpay/chain-adapters';
import { deriveStealthPayment } from '@ghostpay/core-crypto';
import { getAddress, parseTransaction, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { KEYS, erc20AnvilAvailable, erc20AnvilRequired, startLocalChain, type LocalChain } from './erc20Anvil.testutil';
import { OP_STACK_FEE_RESERVE_MULTIPLIER, OP_STACK_GAS_PRICE_ORACLE } from './opStackFee';
import { clearSession, generateSession } from './session';
import { directSweep, readBalance, reconcileDirectSweep, reviewDirectSweep, type SweepTarget } from './sweep';

// The other local suites run with an L1 fee of zero. Here the node charges a real L1 data fee outside gas * price (anvil
// 1.8.5 prices it from the L1Block predeploy), and the stubbed oracle quotes the fee measured on this same node.
it('needs anvil and the compiled contracts when REQUIRE_ANVIL=1', () => {
  if (erc20AnvilRequired) expect(erc20AnvilAvailable, 'REQUIRE_ANVIL=1 needs anvil and packages/contracts/out (run forge build)').toBe(true);
});

const L1_BLOCK: Address = '0x4200000000000000000000000000000000000015';
const OPERATOR_FEE = 1_000_000_000_000n; // quoted only: this node charges none, so it only adds to the reserve
const word = (value: bigint): string => toHex(value, { size: 32 }).slice(2);
/** Runtime code that answers `getOperatorFee(uint256)` with `operator` and every other call with `l1`. */
const oracleCode = (l1: bigint, operator: bigint): Hex =>
  `0x60003560e01c63275aedd214603857${`7f${word(l1)}60005260206000f3`}5b${`7f${word(operator)}60005260206000f3`}`;
/** Seeds here must stay clear of the funded accounts in KEYS. */
const freshAccount = (seed: string): ReturnType<typeof privateKeyToAccount> => privateKeyToAccount(`0x${seed.repeat(32)}`);
interface Receipt { readonly status: Hex; readonly gasUsed: Hex; readonly effectiveGasPrice: Hex }

describe.skipIf(!erc20AnvilAvailable)('direct sweep of native coin against a real OP Stack L1 data fee', () => {
  let local: LocalChain;
  beforeAll(async () => { local = await startLocalChain({ chainId: 84532 }); }, 120_000);
  afterAll(() => { local?.stop(); });
  afterEach(() => { clearSession(); });

  const receiptOf = async (hash: Hex): Promise<Receipt | null> => await local.raw('eth_getTransactionReceipt', [hash]) as Receipt | null;
  const gasPaid = (receipt: Receipt): bigint => BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);

  it('keeps back enough for the fee the node takes, never pays more than the review said, and leaves the rest as dust', async () => {
    const setL1BaseFee = (wei: bigint): Promise<unknown> => local.raw('anvil_setStorageAt', [L1_BLOCK, toHex(1n, { size: 32 }), toHex(wei, { size: 32 })]);
    await setL1BaseFee(100n * 10n ** 9n);
    const payer = privateKeyToAccount(KEYS.payer).address;
    const payerBefore = await local.ethBalance(payer);
    const plain = await local.send(KEYS.payer, { to: freshAccount('c1').address, value: 1n });
    await local.mine(1);
    const l1Charge = payerBefore - await local.ethBalance(payer) - gasPaid((await receiptOf(plain))!) - 1n;
    const gasPrice = BigInt(await local.raw('eth_gasPrice') as Hex);
    // Larger than the unused gas price headroom, so only the L1 reserve can pay for it.
    expect(l1Charge).toBeGreaterThan(21_000n * gasPrice);

    // Control: a transfer that keeps back the gas alone is included while the L1 fee is zero, and not once it is due.
    const gasOnly = async (seed: string): Promise<Receipt | null> => {
      const signer = freshAccount(seed);
      await local.setBalance(signer.address, 10n ** 16n);
      const raw = await signer.signTransaction({ type: 'eip1559', chainId: 84532, nonce: 0, gas: 21_000n, maxFeePerGas: gasPrice * 2n,
        maxPriorityFeePerGas: gasPrice / 10n, to: freshAccount('c2').address, value: 10n ** 16n - 42_000n * gasPrice });
      let hash: Hex;
      try { hash = await local.raw('eth_sendRawTransaction', [raw]) as Hex; } catch { return null; }
      await local.mine(1);
      const receipt = await receiptOf(hash);
      if (receipt === null) await local.dropTransaction(hash);
      return receipt;
    };
    await setL1BaseFee(0n);
    expect((await gasOnly('c4'))?.status).toBe('0x1');
    await setL1BaseFee(100n * 10n ** 9n);
    expect((await gasOnly('c5'))?.status).not.toBe('0x1');

    await local.raw('anvil_setCode', [OP_STACK_GAS_PRICE_ORACLE, oracleCode(l1Charge, OPERATOR_FEE)]);
    const payment = deriveStealthPayment(generateSession().metaAddress);
    const owner = payment.stealthAddress;
    const target: SweepTarget = { chainId: 84532, token: 'native', owner, announcement: {
      schemeId: 1n, stealthAddress: owner, ephemeralPublicKey: toHex(payment.ephemeralPublicKey), metadata: toHex(payment.viewTag),
    } };
    await local.setBalance(owner, 10n ** 16n);
    const before = await readBalance(local.rpc, owner, 'native');
    const destination = getAddress(freshAccount('c3').address);
    const input = { target, manifest: local.manifest, destination, amount: before, rpc: local.rpc };

    const review = await reviewDirectSweep(input);
    const swept = await directSweep({ ...input, review });
    await local.mine(1);
    expect((await reconcileDirectSweep(local.rpc, swept.attempt)).status).toBe('included');
    const tx = parseTransaction(await local.raw('eth_getRawTransactionByHash', [swept.hash]) as Hex);
    expect(tx.gas).toBe(review.gas);
    expect(tx.maxFeePerGas).toBe(review.maxFeePerGas);
    expect(review.feeBudget).toBe(review.gas * review.maxFeePerGas + (l1Charge + OPERATOR_FEE) * OP_STACK_FEE_RESERVE_MULTIPLIER);
    expect(tx.value).toBe(before - review.feeBudget);
    expect(await local.ethBalance(destination)).toBe(review.sent);

    // The node's own balances decide what was paid: a real L1 fee, inside the reviewed budget, with the rest left behind.
    const receipt = (await receiptOf(swept.hash))!;
    const dust = await local.ethBalance(owner);
    const paid = before - review.sent - dust;
    expect(paid - gasPaid(receipt)).toBeGreaterThan(21_000n * gasPrice);
    expect(paid).toBeLessThanOrEqual(review.feeBudget);
    expect(dust).toBe(review.feeBudget - paid);
    expect(dust).toBeGreaterThan(0n);

    // That dust cannot pay for a second sweep at the same fees: it is refused before anything is signed.
    await expect(reviewDirectSweep({ ...input, amount: dust })).rejects.toThrow(/network fee/);
    expect(await local.nonce(owner)).toBe(1);
  }, 120_000);
});
