/** An in-memory Sepolia node and pool (the adapter package's fakes), plus the app context the view needs. */
import { MemoryVaultStorage, parseManifest, type PoolManifest } from '@ghostpay/external-pools';
import { decodeFunctionData, encodeAbiParameters, keccak256, parseTransaction, recoverTransactionAddress, toFunctionSelector, type Address, type Hex, type TransactionSerialized } from 'viem';
import { entrypointAbi, erc20Abi } from '@ghostpay/external-pools-privacypools';
import { render } from '@testing-library/react';
import {
  ENTRYPOINT, ENTRYPOINT_IMPL, ENTRY_CODE, IMPL_CODE, POOL, POOL_CODE, PoolEnv, TOKEN, TOKEN_POOL, TOKEN_POOL_CODE, relayerHandler, type RelayerOpts,
} from '../../../../../packages/external-pools-privacypools/src/fakes.testutil';
import { ServicesContext, type Services } from '../../lib/services';
import { AppContext, type AppState } from '../../state';
import { makeServices } from '../../test/render';
import { mockRpc } from '../../test/mockRpc';
import type { ScanMatch } from '../../lib/scanClient';
import { getSessionPublic } from '../../lib/session';
import PrivacyPoolsView from './PrivacyPoolsView';
import { PoolRuntimeContext, type PoolRuntime } from './runtime';
import { SEPOLIA, USDC_SEPOLIA } from './review';
import { anotherPayment, receivedPayment } from './depositor.testutil';

export const DIGESTS = Object.fromEntries(['commitment', 'withdraw'].flatMap((c) => ['wasm', 'zkey', 'vkey'].map((k) => [`${c}.${k}`, 'a'.repeat(64)])));

export function testManifest(over: Record<string, unknown> = {}): PoolManifest {
  return parseManifest({
    schema: 1, retrieved: '2026-12-30', entries: [{
      route: 'privacy-pools', chainId: SEPOLIA, status: 'verified',
      contracts: { entrypoint: ENTRYPOINT, entrypointImpl: ENTRYPOINT_IMPL, 'pool:native': POOL, [`pool:${TOKEN.toLowerCase()}`]: TOKEN_POOL },
      codeHashes: { entrypoint: keccak256(ENTRY_CODE), entrypointImpl: keccak256(IMPL_CODE), 'pool:native': keccak256(POOL_CODE), [`pool:${TOKEN.toLowerCase()}`]: keccak256(TOKEN_POOL_CODE) },
      artifactSha256: DIGESTS, relayers: ['https://testnet-relayer.privacypools.com'], deploymentBlock: 0, sources: ['test'], ...over,
    }],
  });
}

/** Faults a test can switch on while the view is open. */
export interface RpcFaults {
  gasPrice: Hex;
  /** Throws for these calls, as a broken or refusing node would. */
  fail?: (method: string, params: readonly unknown[]) => boolean;
}

/**
 * The fake pool knows its own token address. This stands the real Sepolia USDC in front of it and keeps the balances and
 * the allowance a token deposit moves.
 */
export interface TokenLedger {
  readonly balances: Map<string, bigint>;
}

const usdc = USDC_SEPOLIA.slice(2).toLowerCase();
const fake = TOKEN.slice(2).toLowerCase();
const toFake = (x: string): Hex => x.toLowerCase().replaceAll(usdc, fake) as Hex;
const toUsdc = (x: string): Hex => x.toLowerCase().replaceAll(fake, usdc) as Hex;

/** The test manifest with the pool listed under the real Sepolia USDC. */
export function usdcManifest(): PoolManifest {
  const key = `pool:${USDC_SEPOLIA.toLowerCase()}`;
  return testManifest({
    contracts: { entrypoint: ENTRYPOINT, entrypointImpl: ENTRYPOINT_IMPL, 'pool:native': POOL, [key]: TOKEN_POOL },
    codeHashes: { entrypoint: keccak256(ENTRY_CODE), entrypointImpl: keccak256(IMPL_CODE), 'pool:native': keccak256(POOL_CODE), [key]: keccak256(TOKEN_POOL_CODE) },
  });
}

export function envRpc(env: PoolEnv, faults: RpcFaults = { gasPrice: '0x1' }, token?: TokenLedger) {
  const receipts = new Map<string, unknown>();
  const counts = new Map<string, number>();
  const raws: Hex[] = [];
  const reader = env.reader();
  const hex = (n: bigint | number) => `0x${n.toString(16)}`;
  /** Transactions the relayer made never passed through this node's `eth_sendRawTransaction`. */
  const relayed = (hash: Hex) => {
    const logs = env.logs.filter((l) => l.transactionHash === hash);
    return logs.length === 0 ? null : {
      transactionHash: hash, status: '0x1', blockNumber: hex(env.block), from: ENTRYPOINT, to: ENTRYPOINT,
      logs: logs.map((l) => ({ ...l, logIndex: hex(l.logIndex), blockNumber: hex(env.block) })),
    };
  };
  const rpc = mockRpc(SEPOLIA, (method, params) => {
    const [a, b] = params as [never, never];
    if (faults.fail?.(method, params) === true) throw new Error('rpc fault');
    switch (method) {
      case 'eth_getCode': return reader.getCode(SEPOLIA, a);
      case 'eth_getStorageAt': return reader.getStorageAt(SEPOLIA, a, b);
      case 'eth_call': {
        const call = a as { to: Address; data: Hex; from?: Address };
        if (call.from !== undefined) return reader.callFrom(SEPOLIA, call.from, call.to, call.data);
        if (token === undefined) return reader.call(SEPOLIA, call.to, call.data);
        if (call.to.toLowerCase() === USDC_SEPOLIA.toLowerCase()) {
          if (call.data.startsWith(toFunctionSelector('balanceOf(address)'))) {
            const owner = `0x${call.data.slice(-40)}`.toLowerCase();
            return encodeAbiParameters([{ type: 'uint256' }], [token.balances.get(owner) ?? 0n]);
          }
        }
        return reader.call(SEPOLIA, toFake(call.to), toFake(call.data)).then(toUsdc);
      }
      case 'eth_blockNumber': return hex(env.block + 5n);
      case 'eth_getLogs': {
        const f = a as { address: Address; topics?: (Hex | null)[]; fromBlock: Hex; toBlock: Hex };
        return reader.getLogs(SEPOLIA, { address: f.address, ...(f.topics === undefined ? {} : { topics: f.topics }), fromBlock: BigInt(f.fromBlock), toBlock: BigInt(f.toBlock) })
          .then((logs) => logs.map((l) => ({ ...l, logIndex: hex(l.logIndex), blockNumber: hex(l.blockNumber!) })));
      }
      case 'eth_getBalance': return hex(env.balance(a));
      case 'eth_getTransactionCount': return hex(counts.get((a as string).toLowerCase()) ?? 0);
      case 'eth_estimateGas': return '0x30000';
      case 'eth_gasPrice': return faults.gasPrice;
      case 'eth_sendRawTransaction': {
        const raw = a as TransactionSerialized;
        raws.push(raw);
        return recoverTransactionAddress({ serializedTransaction: raw }).then((from) => {
          const tx = parseTransaction(raw);
          const hash = keccak256(raw);
          if (token !== undefined) moveToken(env, token, from, tx.to!, tx.data ?? '0x');
          const data = token === undefined ? (tx.data ?? '0x') : toFake(tx.data ?? '0x');
          const to = token === undefined ? tx.to! : toFake(tx.to!);
          const receipt = env.execute({ from, to, data, value: tx.value ?? 0n, chainId: SEPOLIA, description: '' });
          for (const log of receipt.logs) Object.assign(log, { transactionHash: hash });
          counts.set(from.toLowerCase(), (counts.get(from.toLowerCase()) ?? 0) + 1);
          receipts.set(hash, {
            transactionHash: hash, status: '0x1', blockNumber: hex(receipt.blockNumber), from, to: receipt.to,
            logs: receipt.logs.map((l) => ({ ...l, logIndex: hex(l.logIndex), blockNumber: hex(receipt.blockNumber) })),
          });
          return hash;
        });
      }
      case 'eth_getTransactionReceipt': return receipts.get(a) ?? relayed(a);
      default: throw new Error(`unexpected ${method}`);
    }
  });
  return { rpc, raws };
}

/** What USDC and the Entrypoint would do to the allowance and the balance. */
function moveToken(env: PoolEnv, token: TokenLedger, from: Address, to: Address, data: Hex): void {
  if (to.toLowerCase() === USDC_SEPOLIA.toLowerCase()) {
    // approve(spender, amount)
    env.allowance = decodeFunctionData({ abi: erc20Abi, data }).args[1] as bigint;
    return;
  }
  if (to.toLowerCase() !== ENTRYPOINT.toLowerCase()) return;
  const call = decodeFunctionData({ abi: entrypointAbi, data });
  if (call.functionName !== 'deposit' || (call.args as readonly unknown[]).length !== 3) return;
  const value = (call.args as readonly unknown[])[1] as bigint;
  const owner = from.toLowerCase();
  if (env.allowance < value || (token.balances.get(owner) ?? 0n) < value) throw new Error('TransferFromFailed');
  env.allowance -= value;
  token.balances.set(owner, token.balances.get(owner)! - value);
}

/** What a router payment carries that the local ledger matches an invoice on. */
export interface LedgerEvidence {
  readonly netAmount: bigint;
  readonly blockTimestamp: string;
}

function scanMatch({ announcement, owner }: ReturnType<typeof receivedPayment>, n: number, token?: Address, ledger?: LedgerEvidence): ScanMatch {
  return {
    chainId: SEPOLIA, stealthAddress: owner, viaRouter: ledger !== undefined, tagMatches: false, receipt: ledger === undefined ? 'claimed' : 'verified',
    metadata: { viewTag: 0, kind: token === undefined ? 'native' : 'erc20', token, netAmount: ledger?.netAmount ?? 10n ** 17n },
    announcement: { ...(ledger === undefined ? {} : { blockTimestamp: ledger.blockTimestamp }), ...announcement, transactionHash: `0x${String(n).repeat(64)}`, logIndex: 0, blockNumber: 1n, blockHash: `0x${'cd'.repeat(32)}`, caller: owner, id: `m${String(n)}` },
  } as unknown as ScanMatch;
}

export function setup(over: { rpc?: boolean; implementation?: Address; matches?: boolean; manifest?: PoolManifest; relayer?: RelayerOpts; second?: boolean; usdc?: boolean; ledger?: LedgerEvidence } = {}) {
  const first = receivedPayment();
  const { owner } = first;
  const second = over.second === true ? anotherPayment() : undefined;
  const env = new PoolEnv();
  env.crypto.digests = { ...DIGESTS };
  env.implementation = over.implementation ?? ENTRYPOINT_IMPL;
  env.fund(owner, 10n ** 18n);
  if (second !== undefined) env.fund(second.owner, 10n ** 18n);
  const faults: RpcFaults = { gasPrice: '0x1' };
  const token: TokenLedger | undefined = over.usdc === true ? { balances: new Map([[owner.toLowerCase(), 25_000_000n]]) } : undefined;
  const { rpc, raws } = envRpc(env, faults, token);
  const storage = new MemoryVaultStorage();
  const aside = new MemoryVaultStorage();
  const runtime: PoolRuntime = {
    aside: () => aside,
    manifest: over.manifest ?? (over.usdc === true ? usdcManifest() : testManifest()),
    createCrypto: () => Promise.resolve(env.crypto),
    storage: () => storage,
    kdf: { N: 1 << 14, r: 8, p: 1 },
    sources: () => ({ asp: env, stateSource: env, history: env }),
  };
  const found = [scanMatch(first, 1, over.usdc === true ? USDC_SEPOLIA : undefined, over.ledger), ...(second === undefined ? [] : [scanMatch(second, 2)])];
  const app = {
    view: 'privacypools', matches: over.matches === false ? [] : found, session: getSessionPublic(), settings: { rpcUrls: {}, rpcUrlsSecondary: {} },
    getRpc: () => Promise.resolve(over.rpc === false ? undefined : rpc), announce: () => undefined,
  } as unknown as AppState;
  const relayerCalls: string[] = [];
  const services: Services = makeServices({
    fetchFn: (url, init) => {
      relayerCalls.push(new URL(url).pathname);
      const handle = relayerHandler(env, () => services.nowMs(), over.relayer ?? {});
      return Promise.resolve(handle({ url, body: typeof init.body === 'string' ? init.body : undefined } as never));
    },
  });
  const view = () => render(
    <ServicesContext.Provider value={services}>
      <PoolRuntimeContext.Provider value={runtime}>
        <AppContext.Provider value={app}><PrivacyPoolsView /></AppContext.Provider>
      </PoolRuntimeContext.Provider>
    </ServicesContext.Provider>,
  );
  return { env, rpc, raws, faults, storage, aside, owner, other: second?.owner, app, runtime, services, relayerCalls, view };
}
