/**
 * The only origins the page may talk to besides its own, each answered inside the browser context: the RPC the user put
 * in Settings (forwarded to the local chain), the approval list and one public testnet relayer (local stand-ins of the
 * upstream HTTP shapes). Nothing is forwarded to a public service; any other origin is refused and recorded.
 */
import type { BrowserContext, Request, Route } from '@playwright/test';
import { DEFAULT_ASP_BASE_URL, NATIVE_ASSET, encodeRelayData, entrypointAbi, formatProof, poolAbi, readStateLeaves, createViemPpChainReader } from '@ghostpay/external-pools-privacypools';
import { encodeFunctionData, getAddress, type Address, type Hex } from 'viem';
import { SEPOLIA, type Chain } from './chain';
import { nodeCrypto } from './pool-fixture';

/** `.test` never resolves (RFC 6761), so a request that escaped the route could reach nothing. */
export const RPC_URL = 'https://rpc.qualification.test/';
export const RELAYER_URL = 'https://testnet-relayer.privacypools.com';
const FEE_RECEIVER: Address = '0x00000000000000000000000000000000000fee01';
const FEE_BPS = 50n;

export interface RelayRecord {
  readonly proofVerified: boolean;
  readonly recipient: Address;
  readonly txHash: Hex;
}

export interface Providers {
  /** Requests the page tried to make to any other origin. */
  readonly refused: string[];
  readonly rpcMethods: string[];
  /** Paths asked of the approval list and the relayer. */
  readonly serviceRequests: string[];
  readonly relayed: RelayRecord[];
  /** The id the RPC reports; change it to play a wrong-chain provider. */
  chainId: number;
  /** Makes the approval list answer in a shape the app refuses. */
  aspUnusable: boolean;
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'accept, content-type, x-pool-scope' };
const json = (route: Route, body: unknown): Promise<void> =>
  route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(body) });

interface RpcCall { readonly id: number; readonly method: string; readonly params?: unknown[] }

export async function routeProviders(context: BrowserContext, siteOrigin: string, chain: Chain): Promise<Providers> {
  const state: Providers = { refused: [], rpcMethods: [], serviceRequests: [], relayed: [], chainId: SEPOLIA, aspUnusable: false };
  const reader = createViemPpChainReader(() => chain.client);
  const crypto = await nodeCrypto();

  const rpc = async (call: RpcCall): Promise<unknown> => {
    state.rpcMethods.push(call.method);
    if (call.method === 'eth_chainId') return { jsonrpc: '2.0', id: call.id, result: `0x${state.chainId.toString(16)}` };
    const response = await fetch(chain.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) });
    const reply = (await response.json()) as { result?: unknown };
    // The app waits for two confirmations; anvil only mines when asked.
    if (call.method === 'eth_sendRawTransaction' && reply.result !== undefined) await chain.mine(2);
    return reply;
  };

  /** The list serves one pool per request, named by its scope. */
  const poolOf = async (scope: string | undefined): Promise<Address> => {
    for (const [name, address] of Object.entries(chain.entry.contracts)) {
      if (name.startsWith('pool:') && String(await chain.client.readContract({ address, abi: poolAbi, functionName: 'SCOPE' }).catch(() => '')) === scope) return address;
    }
    throw new Error('The approval list was asked about an unknown pool.');
  };

  const approvalList = async (route: Route, request: Request, url: URL): Promise<void> => {
    if (state.aspUnusable) return json(route, {});
    if (url.pathname.endsWith('/mt-leaves')) {
      const { leaves } = await readStateLeaves(reader, SEPOLIA, await poolOf(request.headers()['x-pool-scope']), 0n);
      return json(route, { aspLeaves: chain.approved().map(String), stateTreeLeaves: leaves.map(String) });
    }
    if (url.pathname.endsWith('/events')) return json(route, { page: 1, perPage: 500, total: 0, events: [] });
    return route.fulfill({ status: 404, headers: CORS });
  };

  const relayer = async (route: Route, request: Request, url: URL): Promise<void> => {
    if (url.pathname === '/relayer/details') {
      return json(route, { feeBPS: String(FEE_BPS), feeReceiverAddress: FEE_RECEIVER, chainId: SEPOLIA, assetAddress: NATIVE_ASSET, minWithdrawAmount: '1000', maxGasPrice: null });
    }
    const body = JSON.parse(request.postData() ?? '{}') as Record<string, unknown>;
    if (url.pathname === '/relayer/quote') {
      const { recipient, asset, amount } = body as { recipient: Address; asset: Address; amount: string };
      return json(route, {
        baseFeeBPS: String(FEE_BPS), feeBPS: String(FEE_BPS), gasPrice: '1',
        feeCommitment: { expiration: Date.now() + 10 * 60_000, withdrawalData: encodeRelayData(recipient, FEE_RECEIVER, FEE_BPS), asset, signedRelayerCommitment: `0x${'11'.repeat(65)}`, extraGas: false, amount },
      });
    }
    if (url.pathname !== '/relayer/request') return route.fulfill({ status: 404, headers: CORS });
    const { proof, publicSignals, withdrawal, scope } = body as {
      proof: unknown; publicSignals: string[]; withdrawal: { processooor: Address; data: Hex }; scope: string;
    };
    const bundle = { proof: proof as never, publicSignals };
    const proofVerified = await crypto.verifyWithdrawal(bundle);
    // The real verifier contract judges it again; a bad proof makes this send throw.
    const receipt = await chain.send(chain.relayer, {
      to: chain.entry.contracts['entrypoint']!,
      data: encodeFunctionData({ abi: entrypointAbi, functionName: 'relay', args: [withdrawal, formatProof(bundle, 8) as never, BigInt(scope)] }),
    });
    const [recipient] = decodeRecipient(withdrawal.data);
    state.relayed.push({ proofVerified, recipient, txHash: receipt.transactionHash });
    return json(route, { success: true, timestamp: Date.now(), requestId: 'qualification-1', txHash: receipt.transactionHash });
  };

  await context.route((url) => url.origin !== siteOrigin, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const known = [new URL(RPC_URL).origin, new URL(DEFAULT_ASP_BASE_URL).origin, RELAYER_URL].includes(url.origin);
    if (!known) {
      state.refused.push(request.url());
      return route.abort();
    }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    if (url.origin !== new URL(RPC_URL).origin) state.serviceRequests.push(`${url.origin}${url.pathname}`);
    if (url.origin === RELAYER_URL) return relayer(route, request, url);
    if (url.origin === new URL(DEFAULT_ASP_BASE_URL).origin) return approvalList(route, request, url);
    const calls = JSON.parse(request.postData() ?? 'null') as RpcCall | RpcCall[];
    return json(route, Array.isArray(calls) ? await Promise.all(calls.map(rpc)) : await rpc(calls));
  });
  await context.routeWebSocket(() => true, (socket) => {
    state.refused.push(socket.url());
    void socket.close();
  });
  return state;
}

/** `RelayData`'s first word is the recipient. */
function decodeRecipient(data: Hex): [Address] {
  return [getAddress(`0x${data.slice(26, 66)}`)];
}
