// Fork-side chain access: throwaway accounts, funding by cheatcode, and the `TxSender` a wallet would be. Keys are
// generated per run and never leave the process.
import { TxNotSentError } from '@ghostpay/external-pools-privacypools';
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  http,
  keccak256,
  parseAbi,
  parseEther,
  toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';

/** `balanceAndBlacklistStates` of Circle's FiatTokenV2_2: the balance in the low bits, the blacklist flag on top. */
const USDC_BALANCE_SLOT = 9n;
/** A receipt is only `confirmed` to GhostPay once blocks were mined on top of it. */
const CONFIRMATIONS = 3;

export const balanceAbi = parseAbi(['function balanceOf(address) view returns (uint256)']);

export function forkChain(url, recorder) {
  const transport = http(url, { timeout: 180_000 });
  const pub = createPublicClient({ chain: sepolia, transport, pollingInterval: 50 });
  const test = createTestClient({ chain: sepolia, mode: 'anvil', transport });
  const wallet = (account) => createWalletClient({ account, chain: sepolia, transport });

  /** A fresh key, funded with `ether` on the fork only. */
  async function newAccount(ether = '1') {
    const account = privateKeyToAccount(generatePrivateKey());
    await test.setBalance({ address: account.address, value: parseEther(ether) });
    return account;
  }

  async function fundUsdc(token, owner, amount) {
    const slot = keccak256(
      encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, USDC_BALANCE_SLOT]),
    );
    await test.setStorageAt({ address: token, index: slot, value: toHex(amount, { size: 32 }) });
    const balance = await pub.readContract({
      address: token,
      abi: balanceAbi,
      functionName: 'balanceOf',
      args: [owner],
    });
    if (balance !== amount) throw new Error('the token balance slot is not where the harness writes');
  }

  /**
   * Polls for the receipt itself. viem's waiter looks again only when the block number moves, and on an automining fork
   * no further block follows the one that holds the transaction, so it can wait forever.
   */
  async function receiptOf(hash) {
    for (let attempt = 0; attempt < 3600; attempt++) {
      const receipt = await pub.getTransactionReceipt({ hash }).catch(() => undefined);
      if (receipt !== undefined) return receipt;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`no receipt for ${hash}`);
  }

  /** Waits for the receipt, buries it and records it for the evidence file. */
  async function mined(hash, label) {
    const r = await receiptOf(hash);
    recorder.tx({
      label,
      hash,
      status: r.status,
      gasUsed: r.gasUsed,
      effectiveGasPrice: r.effectiveGasPrice,
      block: r.blockNumber,
    });
    await test.mine({ blocks: CONFIRMATIONS });
    return r;
  }

  const asReceipt = (r) => ({
    transactionHash: r.transactionHash,
    blockNumber: r.blockNumber,
    from: r.from,
    to: r.to ?? null,
    status: r.status,
    logs: r.logs.map((l) => ({
      address: l.address,
      topics: l.topics,
      data: l.data,
      logIndex: l.logIndex,
      blockNumber: l.blockNumber,
      transactionHash: l.transactionHash,
    })),
    confirmations: CONFIRMATIONS,
  });

  /**
   * GhostPay's `TxSender` for one throwaway key. `dieAfterBroadcast` reproduces a page that dies between sending and
   * the receipt: the transaction is mined, the caller never hears about it.
   */
  function sender(account, label, { dieAfterBroadcast = false } = {}) {
    return async (tx, onBroadcast) => {
      if (tx.from.toLowerCase() !== account.address.toLowerCase())
        throw new TxNotSentError('not this account');
      const request = { to: tx.to, data: tx.data, value: tx.value };
      // A wallet estimates before it signs: a refusal here means nothing was broadcast.
      const gas = await pub.estimateGas({ account, ...request }).catch(() => {
        throw new TxNotSentError('the transaction would revert');
      });
      const hash = await wallet(account).sendTransaction({ ...request, gas });
      await onBroadcast(hash);
      const receipt = await mined(hash, `${label}:${tx.kind}`);
      if (dieAfterBroadcast) throw new Error('harness: the page is gone');
      return asReceipt(receipt);
    };
  }

  return { pub, test, wallet, newAccount, fundUsdc, mined, sender };
}
