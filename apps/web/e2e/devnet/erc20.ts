import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from '@playwright/test';
import { tokensForChain } from '@ghostpay/chain-adapters';
import {
  decodeFunctionResult, encodeDeployData, encodeFunctionData, getAddress, hashDomain, parseAbi,
  type Abi, type Address, type Hex,
} from 'viem';
import { Anvil, DevnetWallet, RpcError, type DevnetState } from './chain';

/** These mocks live only on the disposable loopback node. They are not issuer token deployments. */
type Erc20Mode = 'plain' | 'permit';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const OP_ORACLE: Address = '0x420000000000000000000000000000000000000F';
const ZERO_ORACLE_CODE: Hex = '0x60206000f3';
const STARTING_TOKENS = 1_000_000_000_000n;
const TOKEN_ABI = parseAbi([
  'function name() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function mint(address,uint256)',
  'function nonces(address) view returns (uint256)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
]);

interface Artifact {
  readonly abi: Abi;
  readonly bytecode: { readonly object: Hex };
  readonly deployedBytecode: {
    readonly object: Hex;
    readonly immutableReferences: Record<string, readonly { readonly start: number; readonly length: number }[]>;
  };
}

/** Validate the destination before any account funding, code installation or a transaction. */
async function requireLocalAnvil(anvil: Anvil, state: DevnetState): Promise<void> {
  const url = new URL(anvil.rpcUrl);
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname) || url.username !== '' || url.password !== ''
    || url.search !== '' || url.hash !== '' || url.href !== new URL(state.rpcUrl).href || state.chainId !== 84532) {
    throw new Error('ERC-20 fixture requires the declared loopback Anvil on chain 84532.');
  }
  const [client, chain] = await Promise.all([
    anvil.call<string>('web3_clientVersion'), anvil.call<Hex>('eth_chainId'),
  ]);
  if (!/^anvil\//i.test(client) || BigInt(chain) !== 84532n) {
    throw new Error('ERC-20 fixture refused a node that is not Anvil on chain 84532.');
  }
}

function loadArtifact(mode: Erc20Mode): Artifact {
  const name = mode === 'plain' ? 'MockERC20' : 'PermitToken';
  const stateFile = process.env['GHOSTPAY_DEVNET_STATE'];
  const roots = [
    ...(stateFile === undefined ? [] : [resolve(dirname(stateFile), 'forge-out')]),
    resolve(import.meta.dirname, '../../../../packages/contracts/out'),
  ];
  const path = roots.map((root) => resolve(root, `${name}.sol/${name}.json`)).find(existsSync);
  if (path === undefined) throw new Error(`Compiled ${name} is required; run forge build before the browser journey.`);
  const artifact = JSON.parse(readFileSync(path, 'utf8')) as Artifact;
  if (!/^0x[0-9a-f]+$/i.test(artifact.bytecode.object) || !/^0x[0-9a-f]+$/i.test(artifact.deployedBytecode.object)) {
    throw new Error(`Compiled ${name} has missing or unlinked bytecode.`);
  }
  return artifact;
}

/** Ignore only the compiler-declared constructor immutables when checking the local deployment. */
function normalizedRuntime(code: Hex, artifact: Artifact): string {
  const bytes = Buffer.from(code.slice(2), 'hex');
  for (const refs of Object.values(artifact.deployedBytecode.immutableReferences)) {
    for (const { start, length } of refs) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 1 || start + length > bytes.length) {
        throw new Error('Invalid immutable reference in the compiled test token.');
      }
      bytes.fill(0, start, start + length);
    }
  }
  return bytes.toString('hex');
}

async function included(anvil: Anvil, hash: Hex): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const receipt = await anvil.receipt(hash);
    if (receipt !== null) {
      if (BigInt(receipt.status) !== 1n) throw new Error('Local ERC-20 fixture transaction reverted.');
      return;
    }
    await delay(25);
  }
  throw new Error('Local ERC-20 fixture transaction was not included; fixture setup requires automining.');
}

interface Erc20Fixture {
  readonly usdc: Address;
  tokenBalance(owner: Address): Promise<bigint>;
  allowance(): Promise<bigint>;
  permitNonce(): Promise<bigint>;
  topUp(owner: Address, wei: bigint): Promise<Hex>;
}

/** Install an existing mock only in a vacant local slot. Never alter the production registry or any public network. */
export async function installErc20Fixture(anvil: Anvil, state: DevnetState, mode: Erc20Mode, payer: Address): Promise<Erc20Fixture> {
  await requireLocalAnvil(anvil, state);
  const listed = tokensForChain(state.chainId).find((token) => token.symbol === 'USDC');
  if (listed?.decimals !== 6) throw new Error('Expected the six-decimal USDC testnet allowlist entry.');
  const usdc = getAddress(listed.address);
  const unlocked = (await anvil.call<Address[]>('eth_accounts')).map((account) => getAddress(account));
  const faucet = unlocked[0];
  if (faucet === undefined || !unlocked.includes(getAddress(payer))) throw new Error('Expected unlocked public Anvil accounts.');
  if (await anvil.call<Hex>('eth_getCode', [usdc, 'latest']) !== '0x') throw new Error('Each mode requires a fresh chain without token code.');
  if (await anvil.call<Hex>('eth_getCode', [OP_ORACLE, 'latest']) !== ZERO_ORACLE_CODE) throw new Error('Expected the runner’s zero-fee oracle.');

  const artifact = loadArtifact(mode);
  const expected = normalizedRuntime(artifact.deployedBytecode.object, artifact);
  const data = encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode.object, args: mode === 'plain' ? ['LOCAL MOCK USDC', 'MOCK', 6] : [6] });
  const hash = await anvil.call<Hex>('eth_sendTransaction', [{ from: faucet, data }]);
  await included(anvil, hash);
  const receipt = await anvil.call<{ contractAddress: Address | null }>('eth_getTransactionReceipt', [hash]);
  if (receipt.contractAddress === null) throw new Error('Local test token deployment returned no address.');
  const template = receipt.contractAddress;
  const runtime = await anvil.call<Hex>('eth_getCode', [template, 'latest']);
  if (normalizedRuntime(runtime, artifact) !== expected) throw new Error('Local token deployment differs from its compiled artifact.');
  // OpenZeppelin ERC20 has balances, allowances and totalSupply in slots 0..2; name and symbol occupy slots 3 and 4.
  const nameSlot = await anvil.call<Hex>('eth_getStorageAt', [template, '0x3', 'latest']);
  const symbol = await anvil.call<Hex>('eth_getStorageAt', [template, '0x4', 'latest']);
  await anvil.call('anvil_setCode', [usdc, runtime]);
  await anvil.call('anvil_setStorageAt', [usdc, '0x3', nameSlot]);
  await anvil.call('anvil_setStorageAt', [usdc, '0x4', symbol]);
  const read = (data: Hex): Promise<Hex> => anvil.call<Hex>('eth_call', [{ to: usdc, data }, 'latest']);
  const decimals = decodeFunctionResult({ abi: TOKEN_ABI, functionName: 'decimals', data: await read(encodeFunctionData({ abi: TOKEN_ABI, functionName: 'decimals' })) });
  const name = decodeFunctionResult({ abi: TOKEN_ABI, functionName: 'name', data: await read(encodeFunctionData({ abi: TOKEN_ABI, functionName: 'name' })) });
  if (decimals !== 6 || name !== (mode === 'permit' ? 'PermitToken' : 'LOCAL MOCK USDC')) throw new Error('Local token constructor metadata is incorrect.');
  if (mode === 'permit') {
    const actual = await read(encodeFunctionData({ abi: TOKEN_ABI, functionName: 'DOMAIN_SEPARATOR' }));
    const domain = hashDomain({
      domain: { name, version: '1', chainId: BigInt(state.chainId), verifyingContract: usdc },
      types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }] },
    });
    if (actual.toLowerCase() !== domain.toLowerCase()) throw new Error('Local permit domain is not bound to the aliased token and chain.');
  }

  await requireLocalAnvil(anvil, state);
  const mint = encodeFunctionData({ abi: TOKEN_ABI, functionName: 'mint', args: [payer, STARTING_TOKENS] });
  await included(anvil, await anvil.call<Hex>('eth_sendTransaction', [{ from: faucet, to: usdc, data: mint }]));
  return {
    usdc,
    tokenBalance: async (owner) => BigInt(await read(encodeFunctionData({ abi: TOKEN_ABI, functionName: 'balanceOf', args: [owner] }))),
    allowance: async () => BigInt(await read(encodeFunctionData({ abi: TOKEN_ABI, functionName: 'allowance', args: [payer, state.router] }))),
    permitNonce: async () => BigInt(await read(encodeFunctionData({ abi: TOKEN_ABI, functionName: 'nonces', args: [payer] }))),
    topUp: async (owner, wei) => {
      await requireLocalAnvil(anvil, state);
      const funding = await anvil.call<Hex>('eth_sendTransaction', [{ from: faucet, to: owner, value: `0x${wei.toString(16)}` }]);
      await included(anvil, funding);
      return funding;
    },
  };
}

/** Manual disclosure approval. Only the disposable loopback node can sign a permit or broadcast. */
export class Erc20Wallet extends DevnetWallet {
  readonly signatures: Hex[] = [];

  public constructor(private readonly node: Anvil, private readonly state: DevnetState, account: Address) {
    super(node, account, 'ERC-20 Test Wallet');
  }

  override async handle(method: string, params: unknown[]): ReturnType<DevnetWallet['handle']> {
    if (method === 'eth_sendTransaction') await requireLocalAnvil(this.node, this.state);
    if (method !== 'eth_signTypedData_v4') return super.handle(method, params);
    this.requests.push(method);
    const [account, typedData] = params;
    if (typeof account !== 'string' || account.toLowerCase() !== this.account.toLowerCase()) {
      return { error: { code: 4100, message: 'Unknown account' } };
    }
    await requireLocalAnvil(this.node, this.state);
    try {
      const typed: unknown = typeof typedData === 'string' ? JSON.parse(typedData) : typedData;
      const signature = await this.node.call<Hex>('eth_signTypedData_v4', [account, typed]);
      this.signatures.push(signature);
      return { result: signature };
    } catch (error) {
      return { error: { code: error instanceof RpcError ? error.code : -32603, message: 'Local permit request failed.' } };
    }
  }

  override async inject(page: Page): Promise<void> {
    await requireLocalAnvil(this.node, this.state);
    await page.exposeFunction('__erc20Wallet', (method: string, params: unknown[]) => this.handle(method, params));
    await page.addInitScript(({ name }) => {
      const w = window as unknown as {
        __erc20Wallet: (method: string, params: unknown[]) => ReturnType<DevnetWallet['handle']>;
      };
      const provider = {
        on: (): void => undefined,
        removeListener: (): void => undefined,
        request: async ({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> => {
          const reply = await w.__erc20Wallet(method, params ?? []);
          if ('error' in reply) throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
          return reply.result;
        },
      };
      window.addEventListener('eip6963:requestProvider', () => {
        window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
          detail: { info: { uuid: 'erc20-devnet-wallet', name, icon: '', rdns: 'test.e2e.erc20' }, provider },
        }));
      });
    }, { name: this.name });
  }
}
