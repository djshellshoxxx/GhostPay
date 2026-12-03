import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Address, type Hex, type RpcClient } from '@ghostpay/chain-adapters';
import { decodeFunctionData, getAddress, parseTransaction, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { stubJournalWindow } from '../test/locks';
import { KEYS, erc20AnvilAvailable, erc20AnvilRequired, startLocalChain, type LocalChain } from './erc20Anvil.testutil';
import { finalize, foreignRouterPayment, newSeller, scanSeller } from './erc20Flow.testutil';
import { OP_STACK_FEE_RESERVE_MULTIPLIER, OP_STACK_GAS_PRICE_ORACLE } from './opStackFee';
import { clearSession } from './session';
import { directSweep, readBalance, reconcileDirectSweep } from './sweep';

/** The documented safety margin (docs/user/sweep-and-gas-privacy.md: "twice the L1 data fee and operator fee"). */
const RESERVE_MULTIPLIER = 2n;

// Beta tracker row 9 (docs/beta/CORE_BETA_COMPLETION_TRACKER.md): a direct sweep on an OP Stack chain must reserve the
// L1 data fee and the operator fee that the chain charges outside gas * price. The other anvil suites stub the
// GasPriceOracle with zero, so the reservation path never carried a real number. Here the oracle answers NON-ZERO,
// distinct fees and the sweep runs on a real local chain (Base Sepolia id, so opStack = true).
//
// anvil 1.8.5 on chain id 84532 does charge an OP Stack L1 data fee outside gas * price, computed from the L1Block
// predeploy's storage (slot 1: L1 base fee; seeded with 1 gwei, ~1.6e12 wei per plain transfer), while the other suites
// stub the oracle with 0. The node accounts for that fee up front: with any non-zero L1 base fee a transfer that keeps
// back only gas * maxFee is not included, and with an L1 base fee of 0 the same transfer is (both are checked below).
// Here the L1 base fee is raised to make the charge large, the oracle reports the charge measured on this node, and the
// sweep must reserve it or the node refuses the transfer.
it('needs anvil and the compiled contracts when REQUIRE_ANVIL=1', () => {
  if (erc20AnvilRequired) expect(erc20AnvilAvailable, 'REQUIRE_ANVIL=1 needs anvil and packages/contracts/out (run forge build)').toBe(true);
});

const SEL_OPERATOR_FEE = '275aedd2';
const gasPriceOracleAbi = [
  { type: 'function', name: 'getL1Fee', stateMutability: 'view', inputs: [{ name: '_data', type: 'bytes' }], outputs: [{ name: '', type: 'uint256' }] },
  { type: 'function', name: 'getOperatorFee', stateMutability: 'view', inputs: [{ name: '_gasUsed', type: 'uint256' }], outputs: [{ name: '', type: 'uint256' }] },
] as const;

/**
 * Runtime code of a GasPriceOracle stand-in: `getOperatorFee(uint256)` answers `operator` (or reverts, as before Isthmus,
 * when `operator` is 'revert'); every other call, `getL1Fee(bytes)` included, answers `l1`.
 */
function oracleCode(l1: bigint, operator: bigint | 'revert'): Hex {
  const word = (v: bigint): string => toHex(v, { size: 32 }).slice(2);
  const opBranch = operator === 'revert' ? '5b60006000fd' : `5b7f${word(operator)}60005260206000f3`;
  // 0x00 PUSH1 0 CALLDATALOAD PUSH1 0xe0 SHR PUSH4 sel EQ PUSH1 0x38 JUMPI | 0x0f PUSH32 l1 MSTORE(0) RETURN(0,32) | 0x38 JUMPDEST …
  return `0x60003560e01c63${SEL_OPERATOR_FEE}14603857` + `7f${word(l1)}60005260206000f3` + opBranch as Hex;
}

/** Records every GasPriceOracle call the sweep makes through this client. */
function recorded(rpc: RpcClient): { readonly rpc: RpcClient; readonly oracleCalls: Hex[] } {
  const oracleCalls: Hex[] = [];
  return {
    oracleCalls,
    rpc: {
      ...rpc,
      request: (method, params) => {
        const call = params[0] as { to?: string; data?: Hex } | undefined;
        if (method === 'eth_call' && call?.to?.toLowerCase() === OP_STACK_GAS_PRICE_ORACLE.toLowerCase() && call.data !== undefined) oracleCalls.push(call.data);
        return rpc.request(method, params);
      },
    },
  };
}

let counter = 0;
const destination = (): Address => getAddress(privateKeyToAccount(`0x${(0xd900 + (counter += 1)).toString(16).padStart(64, '0')}`).address);

describe.skipIf(!erc20AnvilAvailable)('row 9: direct sweep with a non-zero OP Stack L1 data fee and operator fee', () => {
  let local: LocalChain;
  beforeAll(async () => { local = await startLocalChain({ chainId: 84532 }); }, 120_000);
  afterAll(() => { local?.stop(); });
  beforeEach(async () => {
    stubJournalWindow(vi.stubGlobal);
    newSeller();
    await local.raw('anvil_setStorageAt', ['0x4200000000000000000000000000000000000015', toHex(1n, { size: 32 }), toHex(10n ** 9n, { size: 32 })]);
  });
  afterEach(() => { clearSession(); vi.unstubAllGlobals(); });

  const setOracle = async (code: Hex): Promise<void> => { await local.raw('anvil_setCode', [OP_STACK_GAS_PRICE_ORACLE, code]); };
  const L1_BLOCK = '0x4200000000000000000000000000000000000015';
  /** Sets the L1 base fee the node prices L1 data with (L1Block slot 1). */
  const setL1BaseFee = async (wei: bigint): Promise<void> => {
    await local.raw('anvil_setStorageAt', [L1_BLOCK, toHex(1n, { size: 32 }), toHex(wei, { size: 32 })]);
  };
  /** The L1 data fee this node actually deducts for a plain native transfer: balance change beyond gas and value. */
  async function measuredL1Charge(): Promise<bigint> {
    const key: Hex = `0x${'c7'.repeat(32)}`;
    const from = privateKeyToAccount(key).address;
    await local.setBalance(from, 10n ** 18n);
    const before = await local.ethBalance(from);
    const hash = await local.send(key, { to: destination(), value: 1n });
    await local.mine(1);
    const r = (await local.raw('eth_getTransactionReceipt', [hash])) as { gasUsed: Hex; effectiveGasPrice: Hex };
    return before - (await local.ethBalance(from)) - BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice) - 1n;
  }

  /** A real native router payment to a fresh seller, found by the app's scan. */
  async function nativePayment(gross: bigint): Promise<{ readonly owner: Address; readonly target: Parameters<typeof directSweep>[0]['target'] }> {
    await foreignRouterPayment(local, KEYS.payer, 'native' as Address, gross);
    await finalize(local);
    const [match] = await scanSeller(local);
    expect(match).toBeDefined();
    const owner = match!.stealthAddress;
    return { owner, target: { chainId: local.chainId, token: 'native', owner, announcement: match!.announcement } };
  }

  it('reserves the L1 fee the chain really charges: included, L1 fee deducted, bounded dust; without it the node refuses', async () => {
    await setL1BaseFee(100n * 10n ** 9n); // 100 gwei: an L1 charge larger than the gas-price slack, so the reserve dominates the leftover
    const l1Charge = await measuredL1Charge();
    const gasPrice = BigInt((await local.raw('eth_gasPrice', [])) as Hex);
    const headroom = 21_000n * gasPrice; // gas * (2 * price) - gas * price: the unused gas slack of a 21 000 gas transfer
    expect(l1Charge).toBeGreaterThan(headroom);

    /** Signs, from a fresh key holding 1e16 wei, a transfer that keeps back exactly gas * maxFee and nothing for L1. */
    const gasOnlyTransfer = async (seed: string): Promise<{ readonly raw: Hex; readonly from: Address }> => {
      const signer = privateKeyToAccount(`0x${seed.repeat(32)}`);
      await local.setBalance(signer.address, 10n ** 16n);
      const maxFeePerGas = gasPrice * 2n;
      const raw = await signer.signTransaction({ type: 'eip1559', chainId: 84532, nonce: 0, gas: 21_000n, maxFeePerGas, maxPriorityFeePerGas: gasPrice / 10n, to: destination(), value: 10n ** 16n - 21_000n * maxFeePerGas });
      return { raw, from: signer.address };
    };

    // Positive control: with an L1 base fee of 0 the node includes that transfer (status 0x1)...
    await setL1BaseFee(0n);
    const ok = await gasOnlyTransfer('c9');
    const okHash = (await local.raw('eth_sendRawTransaction', [ok.raw])) as Hex;
    await local.mine(1);
    expect(((await local.raw('eth_getTransactionReceipt', [okHash])) as { status: Hex } | null)?.status).toBe('0x1');
    await setL1BaseFee(100n * 10n ** 9n);

    // ...negative control: with the L1 fee due, the same shape of transfer is never included successfully.
    const { raw, from: acctAddress } = await gasOnlyTransfer('c8');
    let refusedHash: Hex | undefined;
    try { refusedHash = (await local.raw('eth_sendRawTransaction', [raw])) as Hex; } catch { refusedHash = undefined; }
    if (refusedHash !== undefined) {
      // Accepted into the pool, but the node cannot execute it once the L1 fee is due: never included successfully.
      await local.mine(1);
      const r = (await local.raw('eth_getTransactionReceipt', [refusedHash])) as { status: Hex } | null;
      expect(r?.status ?? 'not included').not.toBe('0x1');
      await local.dropTransaction(refusedHash);
    }
    expect(await local.nonce(acctAddress)).toBe(0);

    const OPERATOR_FEE = 1_000_000_000_000n; // quoted by the oracle; this node charges none, so it only adds reserve
    await setOracle(oracleCode(l1Charge, OPERATOR_FEE));
    const { owner, target } = await nativePayment(10n ** 16n);
    const before = await local.ethBalance(owner);
    expect(await readBalance(local.rpc, owner, 'native')).toBe(before);
    const dest = destination();
    const { rpc, oracleCalls } = recorded(local.rpc);

    const swept = await directSweep({ target, manifest: local.manifest, destination: dest, amount: before, rpc });
    const tx = parseTransaction((await local.raw('eth_getRawTransactionByHash', [swept.hash])) as Hex);
    const gas = tx.gas!;
    const maxFee = tx.maxFeePerGas!;
    const reserve = (l1Charge + OPERATOR_FEE) * RESERVE_MULTIPLIER;
    expect(OP_STACK_FEE_RESERVE_MULTIPLIER).toBe(RESERVE_MULTIPLIER);

    // The authorized value is the balance minus the worst-case gas AND the L1/operator reserve, exactly.
    expect(tx.value).toBe(before - gas * maxFee - reserve);
    expect(swept.sent).toBe(tx.value);
    expect(tx.chainId).toBe(84532);
    expect(tx.nonce).toBe(0);
    expect(tx.to?.toLowerCase()).toBe(dest.toLowerCase());

    // The oracle was asked about this very transfer (unsigned EIP-1559 bytes to the destination) and its gas limit.
    const l1Calls = oracleCalls.filter((d) => !d.startsWith(`0x${SEL_OPERATOR_FEE}`));
    const opCalls = oracleCalls.filter((d) => d.startsWith(`0x${SEL_OPERATOR_FEE}`));
    expect(l1Calls.length).toBeGreaterThan(0);
    const priced = parseTransaction(decodeFunctionData({ abi: gasPriceOracleAbi, data: l1Calls.at(-1)! }).args[0] as Hex);
    expect(priced).toMatchObject({ chainId: 84532, nonce: 0, gas, maxFeePerGas: maxFee });
    expect(priced.data ?? '0x').toBe('0x');
    // Priced with the largest value the sweep could carry (the value only shrinks, so its encoding never grows).
    expect(priced.value).toBe(before - gas * maxFee);
    expect(priced.to?.toLowerCase()).toBe(dest.toLowerCase());
    expect(decodeFunctionData({ abi: gasPriceOracleAbi, data: opCalls.at(-1)! }).args[0]).toBe(gas);

    await local.mine(1);
    expect((await reconcileDirectSweep(local.rpc, swept.attempt)).status).toBe('included');
    const receipt = (await local.raw('eth_getTransactionReceipt', [swept.hash])) as { status: Hex; gasUsed: Hex; effectiveGasPrice: Hex };
    expect(receipt.status).toBe('0x1');
    expect(await local.ethBalance(dest)).toBe(tx.value);

    // The node deducted a real L1 data fee for the sweep, of the size it charges a plain transfer.
    const spentGas = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
    const dust = await local.ethBalance(owner);
    const chargedL1 = before - tx.value! - spentGas - dust;
    expect(chargedL1).toBeGreaterThan(headroom);
    expect(chargedL1).toBeLessThanOrEqual(l1Charge + l1Charge / 10n);
    // Leftover: the unused reserve plus unused gas headroom, and nothing else.
    expect(dust).toBe(before - tx.value! - spentGas - chargedL1);
    expect(dust).toBeGreaterThanOrEqual(reserve - chargedL1);
    expect(dust).toBeLessThanOrEqual(reserve - chargedL1 + gas * maxFee);
    // That dust cannot pay for another sweep with the same fees: refused, nothing sent.
    await expect(directSweep({ target, manifest: local.manifest, destination: dest, amount: dust, rpc: local.rpc })).rejects.toThrow();
    expect(await local.nonce(owner)).toBe(1);
  }, 120_000);

  it('a pre-Isthmus oracle without getOperatorFee reserves twice the L1 fee only', async () => {
    const L1_FEE = 5_000_000_000_000n;
    await setOracle(oracleCode(L1_FEE, 'revert'));
    const { owner, target } = await nativePayment(10n ** 16n);
    const before = await local.ethBalance(owner);
    const swept = await directSweep({ target, manifest: local.manifest, destination: destination(), amount: before, rpc: local.rpc });
    const tx = parseTransaction((await local.raw('eth_getRawTransactionByHash', [swept.hash])) as Hex);
    expect(tx.value).toBe(before - tx.gas! * tx.maxFeePerGas! - L1_FEE * RESERVE_MULTIPLIER);
    await local.mine(1);
    expect((await reconcileDirectSweep(local.rpc, swept.attempt)).status).toBe('included');
  }, 120_000);

  it('refuses before signing when the balance cannot cover gas plus the L1 reserve; nothing is sent', async () => {
    const { owner, target } = await nativePayment(10n ** 16n);
    const before = await local.ethBalance(owner);
    await setOracle(oracleCode(before, 0n)); // an L1 fee as large as the whole balance
    await expect(directSweep({ target, manifest: local.manifest, destination: destination(), amount: before, rpc: local.rpc }))
      .rejects.toThrow(/L1 data fee/);
    expect(await local.nonce(owner)).toBe(0);
    expect(await local.ethBalance(owner)).toBe(before);
  }, 120_000);

  it('refuses before signing when the fee oracle cannot be read; nothing is sent', async () => {
    const { owner, target } = await nativePayment(10n ** 16n);
    const before = await local.ethBalance(owner);
    await setOracle('0x60006000fd'); // reverts every call
    await expect(directSweep({ target, manifest: local.manifest, destination: destination(), amount: before, rpc: local.rpc }))
      .rejects.toThrow(/L1 data fee/);
    expect(await local.nonce(owner)).toBe(0);
  }, 120_000);
});
