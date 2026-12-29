import { encodeFunctionData, parseAbi, type Address } from 'viem';
import { encodeRouterPay } from '../routerTargets.js';
import type { Eip1193Like, ReviewedCall } from './index.js';

export const ACCOUNT: Address = '0x1111111111111111111111111111111111111111';
export const ROUTER: Address = '0x2222222222222222222222222222222222222222';
export const TOKEN: Address = '0x3333333333333333333333333333333333333333';
export const STEALTH: Address = '0x4444444444444444444444444444444444444444';
export const SEPOLIA = 11155111;
export const SEPOLIA_HEX = '0xaa36a7';
export const NOW = 1_800_000_000_000;
export const PM_URL = 'https://paymaster.example/rpc/v1?apikey=SECRET-KEY-123';

/** A realistic reviewed payment: ERC-20 approve to the router, then GhostPayRouter.payERC20. */
export const REVIEWED: readonly ReviewedCall[] = [
  {
    to: TOKEN,
    data: encodeFunctionData({ abi: parseAbi(['function approve(address,uint256)']), functionName: 'approve', args: [ROUTER, 1_000_000n] }),
    value: 0n,
  },
  {
    to: ROUTER,
    data: encodeRouterPay(
      { kind: 'ghostpay', address: ROUTER },
      {
        token: TOKEN,
        stealth: STEALTH,
        gross: 1_000_000n,
        minNet: 997_500n,
        deadline: 1_800_000_600n,
        ephemeralPubKey: `0x02${'ab'.repeat(32)}`,
        metadata: `0x7fa9059cbb${TOKEN.slice(2)}${(997_500n).toString(16).padStart(64, '0')}`,
      },
    ),
    value: 0n,
  },
];

export const rpcError = (code: number): Error => Object.assign(new Error('provider error'), { code });

export type Handler = (params: readonly unknown[] | undefined) => unknown;

/** Mock EIP-1193 wallet: records every request (JSON round trip, so non-JSON params would throw). */
export function mockWallet(handlers: Record<string, Handler>): { provider: Eip1193Like; requests: { method: string; params: unknown }[] } {
  const requests: { method: string; params: unknown }[] = [];
  const provider: Eip1193Like = {
    request: async ({ method, params }) => {
      requests.push({ method, params: params === undefined ? undefined : (JSON.parse(JSON.stringify(params)) as unknown) });
      const handler = handlers[method];
      if (handler === undefined) throw rpcError(-32601);
      return await Promise.resolve(handler(params));
    },
  };
  return { provider, requests };
}

