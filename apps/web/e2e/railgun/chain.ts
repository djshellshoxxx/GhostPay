import { createPublicClient, createWalletClient, erc20Abi, http, parseAbi, parseGwei, parseUnits, type Address, type Hash, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { loadTool } from './setup';

/** The parts of `railgun-local.json` that the specs read. The file goes to the app as it is. */
export interface LocalConfig {
  readonly deployment: { readonly proxy: Address; readonly implementationCodeHash: Hex; readonly provenance: readonly string[] };
  readonly assets: ReadonlyArray<{ readonly address: Address; readonly symbol: string; readonly decimals: number }>;
}
interface Stack {
  readonly url: string;
  readonly config: LocalConfig;
  readonly anvil: { rpc: (method: string, params: readonly unknown[]) => Promise<unknown> };
  readonly close: () => Promise<void>;
}

/** What a page asks its wallet to send. */
export interface TxRequest { readonly to: Address; readonly data?: Hex; readonly value?: Hex; readonly gas?: Hex }

/** A key of one test. It exists only in the memory of the test process and only on the local chain. */
export interface PublicAccount {
  readonly address: Address;
  readonly send: (tx: TxRequest) => Promise<Hash>;
  /** A speed-up: sends `tx`, and before a block is made the same again with twice the fee. Only `mined` gets on the chain. */
  readonly speedUp: (tx: TxRequest) => Promise<{ readonly named: Hash; readonly mined: Hash }>;
}

/** One anvil chain (31337) with the unchanged upstream RAILGUN contracts and a test token. */
export interface Chain {
  readonly rpc: string;
  readonly config: LocalConfig;
  readonly symbol: string;
  readonly mine: (blocks: number) => Promise<void>;
  readonly head: () => Promise<number>;
  /** Amount in base units of a text such as `9.975`. */
  readonly units: (amount: string) => bigint;
  readonly tokensOf: (address: Address) => Promise<bigint>;
  /** Whether the transaction is on the chain and did not fail. */
  readonly landed: (hash: Hash) => Promise<boolean>;
  /** A new account with 10 ETH and `tokens` test tokens. */
  readonly account: (tokens?: string) => Promise<PublicAccount>;
  readonly close: () => Promise<void>;
}

const MINT = parseAbi(['function mint(address to, uint256 amount)']);
const TEN_ETH = '0x8ac7230489e80000';

export async function startChain(): Promise<Chain> {
  const { startLocalStack } = await loadTool<{ startLocalStack: () => Promise<Stack> }>('railgun-runtime/serve/local-stack.mjs');
  const { url, config, anvil, close } = await startLocalStack();
  const [asset] = config.assets;
  if (asset === undefined) throw new Error('the local stack has no test token');
  const transport = http(url);
  const reader = createPublicClient({ chain: foundry, transport });
  const units = (amount: string): bigint => parseUnits(amount, asset.decimals);
  return {
    rpc: url, config, symbol: asset.symbol, units, close,
    mine: async (blocks) => { await anvil.rpc('anvil_mine', [`0x${blocks.toString(16)}`]); },
    head: async () => Number(await reader.getBlockNumber({ cacheTime: 0 })),
    tokensOf: (address) => reader.readContract({ address: asset.address, abi: erc20Abi, functionName: 'balanceOf', args: [address] }),
    landed: async (hash) => (await anvil.rpc('eth_getTransactionReceipt', [hash]) as { readonly status?: string } | null)?.status === '0x1',
    account: async (tokens = '0') => {
      const account = privateKeyToAccount(generatePrivateKey());
      const wallet = createWalletClient({ account, chain: foundry, transport });
      await anvil.rpc('anvil_setBalance', [account.address, TEN_ETH]);
      if (tokens !== '0') await reader.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: asset.address, abi: MINT, functionName: 'mint', args: [account.address, units(tokens)] }) });
      const request = ({ to, data, value, gas }: TxRequest) => ({ to, value: BigInt(value ?? 0), gas: BigInt(gas ?? 3_000_000), ...(data === undefined ? {} : { data }) });
      return {
        address: account.address,
        send: (tx) => wallet.sendTransaction(request(tx)),
        speedUp: async (tx) => {
          const nonce = await reader.getTransactionCount({ address: account.address });
          const pay = (gwei: number): Promise<Hash> => wallet.sendTransaction({ ...request(tx), nonce, maxFeePerGas: parseGwei(String(10 * gwei)), maxPriorityFeePerGas: parseGwei(String(gwei)) });
          await anvil.rpc('evm_setAutomine', [false]);
          try {
            const named = await pay(1);
            const mined = await pay(2);
            await anvil.rpc('anvil_mine', ['0x1']);
            return { named, mined };
          } finally {
            await anvil.rpc('evm_setAutomine', [true]);
          }
        },
      };
    },
  };
}
